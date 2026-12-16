import type { Logger } from 'pino';
import type { ServerConfig } from '../../config/index.js';
import type { ServerLiveState, TimerScheduler } from '../../servers/index.js';
import { countryFlag } from './country.js';
import type { StatusDiscordApi } from './discord.js';
import { buildStatusPayload } from './embed.js';
import type { StatusMessageStore } from './store.js';

export const DEFAULT_MAX_EDIT_FAILURES = 5;

export interface StatusStateProvider {
  getServerState(serverId: string): ServerLiveState | undefined;
}

export interface StatusUpdaterOptions {
  servers: readonly ServerConfig[];
  manager: StatusStateProvider;
  discord: StatusDiscordApi;
  store: StatusMessageStore;
  logger?: Logger;
  /** Injectable clock/timers for deterministic tests. */
  timers?: TimerScheduler;
  /** Consecutive edit failures before this server's status message is re-posted. Default: 5. */
  maxEditFailures?: number;
}

interface ServerMessageState {
  initialized: boolean;
  messageId: string | null;
  persisted: boolean;
  lookupAttempted: boolean;
  editFailures: number;
}

const DEFAULT_TIMERS: TimerScheduler = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => clearTimeout(handle),
  setInterval: (fn, ms) => setInterval(fn, ms),
  clearInterval: (handle) => clearInterval(handle),
};

function recordKey(serverId: string, channelId: string): string {
  return `${serverId}\u0000${channelId}`;
}

/**
 * Maintains one live status embed per configured server.
 *
 * - Each server has its own timer, message state, persisted message ID, and edit-failure counter.
 * - A missing channel, Discord API failure, or store failure on one server never affects another.
 * - Posts once, then edits the same message in place. Startup reuses the persisted message ID
 *   (or finds our own existing message once if the ID is missing) and never deletes channel history.
 * - Re-posts only after `maxEditFailures` consecutive edit failures for that server.
 */
export class StatusUpdater {
  private readonly servers: readonly ServerConfig[];
  private readonly manager: StatusStateProvider;
  private readonly discord: StatusDiscordApi;
  private readonly store: StatusMessageStore;
  private readonly logger: Logger | undefined;
  private readonly timers: TimerScheduler;
  private readonly maxEditFailures: number;

  private readonly records = new Map<string, ServerMessageState>();
  private readonly intervals = new Map<string, NodeJS.Timeout>();
  private readonly inFlight = new Map<string, Promise<void>>();
  private started = false;

  constructor(options: StatusUpdaterOptions) {
    const maxEditFailures = options.maxEditFailures ?? DEFAULT_MAX_EDIT_FAILURES;
    if (!Number.isInteger(maxEditFailures) || maxEditFailures < 1) {
      throw new RangeError('maxEditFailures must be a positive integer');
    }
    this.servers = options.servers;
    this.manager = options.manager;
    this.discord = options.discord;
    this.store = options.store;
    this.logger = options.logger;
    this.timers = options.timers ?? DEFAULT_TIMERS;
    this.maxEditFailures = maxEditFailures;
  }

  /** Posts/edits all configured status messages once, then arms each server's own interval. */
  async start(): Promise<void> {
    if (this.started) {
      return;
    }
    this.started = true;

    for (const server of this.servers) {
      const country = server.status.country;
      if (country !== undefined && countryFlag(country) === null) {
        this.logger?.warn(
          { serverId: server.id, country },
          'Invalid status.country: expected an ISO 3166-1 alpha-2 country code; no flag will be shown',
        );
      }
    }

    const initial: Promise<void>[] = [];
    for (const server of this.servers) {
      const channelId = server.status.channel;
      if (!channelId) {
        // No channel means status is disabled for this server only; never return/skip siblings.
        continue;
      }
      const key = recordKey(server.id, channelId);
      initial.push(this.runUpdate(server, channelId, key));

      const intervalMs = server.status.updateIntervalSeconds * 1000;
      const handle = this.timers.setInterval(() => {
        if (!this.started) {
          return;
        }
        void this.runUpdate(server, channelId, key);
      }, intervalMs);
      this.intervals.set(key, handle);
    }

    // Every runUpdate promise resolves (errors are logged per server), so one failure can't abort others.
    await Promise.all(initial);
  }

  /** Clears all timers and waits for in-flight updates to settle. Safe to call repeatedly. */
  async stop(): Promise<void> {
    this.started = false;
    for (const handle of this.intervals.values()) {
      this.timers.clearInterval(handle);
    }
    this.intervals.clear();
    await Promise.all([...this.inFlight.values()]);
  }

  private runUpdate(server: ServerConfig, channelId: string, key: string): Promise<void> {
    const existing = this.inFlight.get(key);
    if (existing) {
      return existing;
    }
    const task = this.updateServer(server, channelId, key)
      .catch((error: unknown) => {
        this.logger?.error(
          { err: error, serverId: server.id, channelId },
          'Status embed update failed',
        );
      })
      .finally(() => {
        this.inFlight.delete(key);
      });
    this.inFlight.set(key, task);
    return task;
  }

  private async updateServer(server: ServerConfig, channelId: string, key: string): Promise<void> {
    let record = this.records.get(key);
    if (!record) {
      record = {
        initialized: false,
        messageId: null,
        persisted: false,
        lookupAttempted: false,
        editFailures: 0,
      };
      this.records.set(key, record);
    }

    if (!record.initialized) {
      record.messageId = await this.store.get(server.id, channelId);
      record.persisted = record.messageId !== null;
      record.initialized = true;
    }

    if (!record.messageId && !record.lookupAttempted) {
      if (this.discord.findOwnMessage) {
        const found = await this.discord.findOwnMessage(channelId, server.id);
        record.lookupAttempted = true;
        if (found) {
          record.messageId = found.id;
          record.persisted = false;
          await this.persistIfNeeded(server.id, channelId, record);
        }
      } else {
        record.lookupAttempted = true;
      }
    }

    const state = this.manager.getServerState(server.id);
    const payload = buildStatusPayload(server, state, { now: this.timers.now() });

    if (record.messageId) {
      try {
        await this.discord.editMessage(channelId, record.messageId, payload);
        record.editFailures = 0;
        await this.persistIfNeeded(server.id, channelId, record);
        return;
      } catch (error) {
        record.editFailures += 1;
        this.logger?.warn(
          {
            err: error,
            serverId: server.id,
            channelId,
            messageId: record.messageId,
            editFailures: record.editFailures,
          },
          'Status embed edit failed',
        );
        if (record.editFailures < this.maxEditFailures) {
          return;
        }
        this.logger?.error(
          {
            serverId: server.id,
            channelId,
            messageId: record.messageId,
            editFailures: record.editFailures,
          },
          'Status embed edit failed repeatedly; reposting status message',
        );
        record.editFailures = 0;
      }
    }

    const sent = await this.discord.sendMessage(channelId, payload);
    record.messageId = sent.id;
    record.persisted = false;
    await this.persistIfNeeded(server.id, channelId, record);
  }

  private async persistIfNeeded(
    serverId: string,
    channelId: string,
    record: ServerMessageState,
  ): Promise<void> {
    if (!record.messageId || record.persisted) {
      return;
    }
    try {
      await this.store.set({ serverId, channelId, messageId: record.messageId });
      record.persisted = true;
    } catch (error) {
      this.logger?.error(
        { err: error, serverId, channelId, messageId: record.messageId },
        'Failed to persist status message ID',
      );
    }
  }
}
