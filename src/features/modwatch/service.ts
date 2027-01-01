import type { GameServerListing } from '../../services/index.js';

/** How often the server listing is checked. */
export const DEFAULT_MOD_WATCH_INTERVAL_MS = 5 * 60_000;
/** Consecutive short listings needed before alerting, so a server still starting is not flagged. */
export const DEFAULT_MOD_WATCH_CONFIRM_CHECKS = 2;

/** One game server whose mod list is watched. */
export interface ModWatchTarget {
  serverId: string;
  serverName: string;
  /** Game (not RCON) public IPv4 address, as the server browser lists it. */
  host: string;
  port: number;
  /** Alert when the listing shows fewer mods than this. */
  expectedMods: number;
  channelId: string;
  pingRoleIds: readonly string[];
}

export interface ModWatchAlert {
  serverId: string;
  serverName: string;
  expectedMods: number;
  foundMods: number;
  channelId: string;
  pingRoleIds: readonly string[];
}

export interface ModWatchLogger {
  debug?(obj: Record<string, unknown>, msg?: string): void;
  warn(obj: Record<string, unknown>, msg?: string): void;
}

export interface ModWatchOptions {
  targets: readonly ModWatchTarget[];
  /** Reads the live server listing (`PlayFabService.listGameServers`). */
  listServers: () => Promise<GameServerListing[]>;
  /** Delivers an alert. A rejection is logged and the alert is retried on the next check. */
  notify: (alert: ModWatchAlert) => Promise<void>;
  logger?: ModWatchLogger;
  intervalMs?: number;
  confirmChecks?: number;
}

interface TargetState {
  shortStreak: number;
  alerted: boolean;
  lastRunTime: number | null;
}

/**
 * Watches Mordhau's server listing for a server that came up without its mods (#212).
 *
 * A Mordhau server downloads its mods once, at boot. When that download fails the server runs
 * without them until someone restarts it, and nothing on RCON says so; the server listing does,
 * because it carries each server's mod IDs.
 *
 * Alerts once per boot: after an alert the server stays quiet until its listing is healthy again
 * or its `RunTime` drops (a restart). A failed listing read, or a server missing from the listing,
 * changes nothing and is only logged, so a PlayFab outage cannot raise a false alarm.
 */
export class ModWatchService {
  private readonly targets: readonly ModWatchTarget[];
  private readonly listServers: () => Promise<GameServerListing[]>;
  private readonly notify: (alert: ModWatchAlert) => Promise<void>;
  private readonly logger: ModWatchLogger | undefined;
  private readonly intervalMs: number;
  private readonly confirmChecks: number;
  private readonly states = new Map<string, TargetState>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private running: Promise<void> | null = null;
  private stopped = false;
  private signalStop: () => void = () => undefined;
  /** Resolves when `stop()` is called, so a check never holds shutdown up on a slow read. */
  private readonly stopSignal = new Promise<void>((resolve) => {
    this.signalStop = resolve;
  });

  constructor(options: ModWatchOptions) {
    this.targets = options.targets;
    this.listServers = options.listServers;
    this.notify = options.notify;
    this.logger = options.logger;
    this.intervalMs = options.intervalMs ?? DEFAULT_MOD_WATCH_INTERVAL_MS;
    this.confirmChecks = options.confirmChecks ?? DEFAULT_MOD_WATCH_CONFIRM_CHECKS;
    if (!Number.isFinite(this.intervalMs) || this.intervalMs <= 0)
      throw new RangeError('intervalMs must be a positive number');
    if (!Number.isInteger(this.confirmChecks) || this.confirmChecks < 1)
      throw new RangeError('confirmChecks must be a positive integer');
  }

  /** Starts the periodic check. Does nothing when there are no targets. */
  start(): void {
    if (this.timer !== null || this.stopped || this.targets.length === 0) return;
    this.timer = setInterval(() => void this.checkNow(), this.intervalMs);
    this.timer.unref();
    void this.checkNow();
  }

  /**
   * Stops the periodic check. A check that is waiting on the server listing is abandoned at once,
   * and no alert is sent after this is called, so a slow PlayFab read cannot use up the shutdown
   * budget that later cleanup steps need.
   */
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.signalStop();
    // Resolves promptly: the listing wait is raced against the stop signal, and an alert that is
    // already being delivered is not waited for either.
    await Promise.race([this.running, this.stopSignal]);
  }

  /** Runs one check. Joins the check already running instead of starting a second one. */
  checkNow(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    this.running ??= this.check().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  private async check(): Promise<void> {
    let listings: GameServerListing[] | undefined;
    try {
      const read = this.listServers();
      // If stop() wins the race the read is abandoned; its late failure must not go unhandled.
      read.catch(() => undefined);
      listings = await Promise.race([read, this.stopSignal.then(() => undefined)]);
    } catch (err) {
      if (this.stopped) return;
      this.logger?.warn({ err }, 'Mod watch: server listing read failed; skipping this check');
      return;
    }
    // Stopped while the read was in flight: judge nothing and alert nobody.
    if (this.stopped || listings === undefined) return;
    // One server's alert failure must not stop the others from being checked.
    await Promise.all(this.targets.map((target) => this.checkTarget(target, listings)));
  }

  private async checkTarget(
    target: ModWatchTarget,
    listings: readonly GameServerListing[],
  ): Promise<void> {
    const host = target.host.trim().toLowerCase();
    const listing = listings.find(
      (entry) => entry.port === target.port && entry.host.trim().toLowerCase() === host,
    );
    if (!listing) {
      // Offline, still booting or delisted: `serverDown` covers outages, so say nothing here.
      this.logger?.debug?.(
        { serverId: target.serverId, host: target.host, port: target.port },
        'Mod watch: server is not in the listing',
      );
      return;
    }

    const state = this.states.get(target.serverId) ?? {
      shortStreak: 0,
      alerted: false,
      lastRunTime: null,
    };
    this.states.set(target.serverId, state);

    if (
      listing.runTime !== null &&
      state.lastRunTime !== null &&
      listing.runTime < state.lastRunTime
    ) {
      // The session clock went backwards: the server restarted.
      state.shortStreak = 0;
      state.alerted = false;
    }
    state.lastRunTime = listing.runTime ?? state.lastRunTime;

    if (listing.modIds === null) {
      // The listing entry did not say what mods it runs: unknown is not "no mods".
      this.logger?.debug?.(
        { serverId: target.serverId },
        'Mod watch: listing entry has no readable mod list; skipping',
      );
      return;
    }

    const foundMods = listing.modIds.length;
    if (foundMods >= target.expectedMods) {
      state.shortStreak = 0;
      state.alerted = false;
      return;
    }

    state.shortStreak += 1;
    if (state.alerted || state.shortStreak < this.confirmChecks || this.stopped) return;

    state.alerted = true;
    const alert: ModWatchAlert = {
      serverId: target.serverId,
      serverName: target.serverName,
      expectedMods: target.expectedMods,
      foundMods,
      channelId: target.channelId,
      pingRoleIds: target.pingRoleIds,
    };
    this.logger?.warn(
      {
        event: 'mod_watch_alert',
        serverId: alert.serverId,
        expectedMods: alert.expectedMods,
        foundMods,
      },
      'Mod watch: server is running with fewer mods than expected',
    );
    try {
      await this.notify(alert);
    } catch (err) {
      // Not delivered: try again on the next check instead of going quiet for the whole boot.
      state.alerted = false;
      this.logger?.warn({ err, serverId: alert.serverId }, 'Mod watch: alert delivery failed');
    }
  }
}
