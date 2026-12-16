import { sanitizeRconFreeText as rconText } from '../../rcon/text.js';
import type { Logger } from 'pino';
import type {
  ExpectedEchoInput,
  RecordPunishmentInput,
  RecordPunishmentResult,
} from '../../features/moderation/index.js';
import { RconTimeoutError, type SendOptions } from '../../rcon/index.js';
import type { ServerChatEvent, ServerLoginEvent } from '../../servers/index.js';
import { resolveStep, type LadderAction, type LadderStep, type ResolvedStep } from './ladder.js';
import { compileWordList, findBannedWords, type CompiledEntry } from './matcher.js';
import type { InfractionStore, WordListStore } from './store.js';

export const AUTOMOD_ADMIN = { source: 'automod' as const, name: 'AutoMod' };
/**
 * Mordhau attributes every RCON-issued punishment to `Admin RCON (RCON)` in its `Punishment:`
 * broadcast, so AutoMod's expected echoes correlate on that identity, not on "AutoMod".
 */
export const RCON_ECHO_ADMIN = { source: 'automod' as const, name: 'RCON' };
const NAME_KICK_REASON = 'Inappropriate name';
const DEFAULT_WARNING = 'watch your language.';

export class AutoModRefreshError extends Error {
  constructor() {
    super(
      'The word-list change was saved, but the live filter refresh could not be confirmed. Check the list and retry the edit to reload it.',
    );
    this.name = 'AutoModRefreshError';
  }
}

export interface AutoModSettings {
  adminsBypass: boolean;
  infiniteDurationScaling: boolean;
  infractionDecayDays: number;
  thresholds: readonly LadderStep[];
}

export interface AutoModServerConfig {
  id: string;
  name: string;
  /** Per-server switch; AutoMod does nothing on servers without it. */
  automod?: boolean;
  logChannels?: { automod?: string };
}

export interface AutoModConfig {
  automod: AutoModSettings;
  servers: readonly AutoModServerConfig[];
}

/** The `ServerManager` surface AutoMod uses; `ServerManager` satisfies it. */
export interface AutoModManager {
  on(event: 'chat', listener: (payload: ServerChatEvent) => void): unknown;
  on(event: 'login', listener: (payload: ServerLoginEvent) => void): unknown;
  off(event: 'chat', listener: (payload: ServerChatEvent) => void): unknown;
  off(event: 'login', listener: (payload: ServerLoginEvent) => void): unknown;
  /** `null` while the admin list is unknown. */
  isLiveAdmin(serverId: string, playFabId: string): boolean | null;
  send(serverId: string, command: string, options?: SendOptions): Promise<string>;
}

export interface AutoModPunishments {
  recordPunishment(input: RecordPunishmentInput): Promise<RecordPunishmentResult>;
  /** May return a cancel function; AutoMod calls it when the command definitively failed. */
  registerExpectedEcho(input: ExpectedEchoInput): (() => unknown) | void;
}

/** What a global fan-out did; `GlobalPunishmentService.apply`'s result satisfies it. */
export interface ApplyGlobalResult {
  /** Servers where the punishment was applied. */
  succeeded: number;
  /** Servers where it failed or timed out. */
  failed: number;
  /** Servers skipped (ignore globals, disconnected, longer punishment already active). */
  skipped: number;
  /** Whether the GLOBAL punishment row was written. */
  recorded: boolean;
}

/** Optional global fan-out (e.g. `GlobalPunishmentService.apply`). Without it, global steps act locally. */
export type ApplyGlobal = (input: {
  type: 'globalmute' | 'globalban';
  playFabId: string;
  playerName: string;
  durationMinutes: number;
  reason: string;
  admin: typeof AUTOMOD_ADMIN;
}) => Promise<ApplyGlobalResult>;

/** `partial`: a global step applied on some servers and failed on others. */
export type AutoModOutcome = 'applied' | 'partial' | 'failed' | 'none';

export interface AutoModAlert {
  kind: 'chat' | 'name';
  serverId: string;
  serverName: string;
  /** `logChannels.automod` of the server, when set. */
  channelId: string | null;
  playFabId: string;
  playerName: string;
  matchedWords: string[];
  /** Active infractions including this one; null when the count couldn't be read. */
  count: number | null;
  action: LadderAction | null;
  durationMinutes?: number;
  outcome: AutoModOutcome;
  /** Failure detail (RCON reply or error), when any. */
  detail?: string;
  /** The offending chat message (raw; escape before showing). */
  text?: string;
}

export type AutoModAlertSink = (alert: AutoModAlert) => void | Promise<void>;

export interface AutoModServiceOptions {
  config: AutoModConfig;
  manager: AutoModManager;
  words: WordListStore;
  infractions: InfractionStore;
  punishments: AutoModPunishments;
  applyGlobal?: ApplyGlobal;
  alertSink?: AutoModAlertSink;
  logger?: Logger;
  now?: () => number;
}

const FAILURE_RE =
  /\b(unknown\s+command|invalid|failed|failure|error|not\s+connected|denied|not\s+found|no\s+such|no\s+player)\b/i;

// Mordhau may leave say unacknowledged or echo the message. Punishments require a status line.
const PUNISHMENT_ACK = /^(?:(?:command|kick|mute|ban)(?: request)? )?processed successfully[.!]?$/i;

/** Alert outcome for a global fan-out: all, some or none of the attempted servers succeeded. */
function globalOutcome(result: ApplyGlobalResult): { outcome: AutoModOutcome; detail: string } {
  const counts = `${result.succeeded} applied, ${result.failed} failed, ${result.skipped} skipped`;
  if (result.succeeded > 0) {
    const detail = result.recorded ? counts : `${counts}; not recorded in the database`;
    return { outcome: result.failed > 0 ? 'partial' : 'applied', detail };
  }
  if (result.failed > 0) return { outcome: 'failed', detail: counts };
  return { outcome: 'none', detail: counts };
}

interface ServerRuntime {
  config: AutoModServerConfig;
  chain: Promise<void>;
}

/**
 * Profanity filter for chat and player names.
 *
 * - The banned-word list lives in the DB and is edited through `addWord`/`removeWord`; the
 *   compiled list is reloaded after each edit. A failed load keeps the last good list.
 * - Chat: each hit is recorded as an infraction that expires after `infractionDecayDays`, and
 *   the player's active count picks the step from the threshold ladder (message, mute, kick,
 *   ban, globalmute, globalban). Every RCON reply is checked, and mutes/kicks/bans are recorded
 *   through the punishment service as the "AutoMod" admin.
 * - Names: a banned word in a joining player's name is recorded and the player is kicked.
 * - Live admins are skipped when `adminsBypass` is on; while a server's admin list is unknown,
 *   hits are only reported, not enforced. Each server has its own queue, so one server's
 *   failures never hold up another.
 * - Expected punishment echoes correlate on Mordhau's `RCON (RCON)` attribution and are
 *   cancelled when the command definitively fails. Global steps report applied, partial or
 *   failed from the fan-out's per-server counts.
 */
export class AutoModService {
  private readonly config: AutoModConfig;
  private readonly manager: AutoModManager;
  private readonly words: WordListStore;
  private readonly infractions: InfractionStore;
  private readonly punishments: AutoModPunishments;
  private readonly applyGlobal: ApplyGlobal | undefined;
  private readonly alertSink: AutoModAlertSink | undefined;
  private readonly logger: Logger | undefined;
  private readonly now: () => number;
  private readonly servers = new Map<string, ServerRuntime>();
  private compiled: CompiledEntry[] = [];
  private loaded = false;
  private reloadRevision = 0;
  private latestReload: Promise<boolean> | undefined;
  private running = false;
  /** The start in progress, shared by concurrent `start()` calls. */
  private starting: Promise<void> | null = null;
  /** Bumped by `stop()`; a start that began under an older generation never attaches. */
  private generation = 0;

  private readonly onChat = (payload: ServerChatEvent): void => {
    this.enqueue(payload.serverId, () => this.handleChat(payload));
  };
  private readonly onLogin = (payload: ServerLoginEvent): void => {
    this.enqueue(payload.serverId, () => this.handleLogin(payload));
  };

  constructor(options: AutoModServiceOptions) {
    this.config = options.config;
    this.manager = options.manager;
    this.words = options.words;
    this.infractions = options.infractions;
    this.punishments = options.punishments;
    this.applyGlobal = options.applyGlobal;
    this.alertSink = options.alertSink;
    this.logger = options.logger?.child({ component: 'AutoMod' });
    this.now = options.now ?? (() => Date.now());
    for (const server of options.config.servers) {
      this.servers.set(server.id, { config: server, chain: Promise.resolve() });
    }
  }

  /** Loads the word list and starts listening. */
  start(): Promise<void> {
    if (this.running) return Promise.resolve();
    if (this.starting) return this.starting;
    const generation = this.generation;
    const starting = (async () => {
      await this.reloadWords();
      // stop() (or a later restart) happened during the load: this start is void.
      if (generation !== this.generation || this.running) return;
      this.manager.on('chat', this.onChat);
      this.manager.on('login', this.onLogin);
      this.running = true;
    })().finally(() => {
      if (this.starting === starting) this.starting = null;
    });
    this.starting = starting;
    return starting;
  }

  async stop(): Promise<void> {
    this.generation += 1;
    this.starting = null;
    if (this.running) {
      this.running = false;
      this.manager.off('chat', this.onChat);
      this.manager.off('login', this.onLogin);
    }
    await this.flush();
  }

  /** Resolves once every queued check has finished. */
  async flush(): Promise<void> {
    for (;;) {
      const chains = [...this.servers.values()].map((s) => s.chain);
      await Promise.all(chains);
      if ([...this.servers.values()].every((s, i) => s.chain === chains[i])) return;
    }
  }

  async listWords(): Promise<string[]> {
    return this.words.list();
  }

  async addWord(word: string, addedBy?: string): Promise<boolean> {
    const added = await this.words.add(word, addedBy);
    if (!(await this.reloadWords())) throw new AutoModRefreshError();
    return added;
  }

  async removeWord(word: string): Promise<boolean> {
    const removed = await this.words.remove(word);
    if (!(await this.reloadWords())) throw new AutoModRefreshError();
    return removed;
  }

  /** Only the newest refresh may publish; failed refreshes keep the last good list. */
  reloadWords(): Promise<boolean> {
    const revision = ++this.reloadRevision;
    const generation = this.generation;
    const reload = (async (): Promise<boolean> => {
      try {
        const words = await this.words.list();
        if (generation !== this.generation) return false;
        // A later refresh includes writes completed before this read. Await its outcome
        // so concurrent edits do not report success if that authoritative refresh failed.
        if (revision !== this.reloadRevision) return this.latestReload!;
        this.compiled = compileWordList(words);
        this.loaded = true;
        return true;
      } catch (error) {
        this.logger?.warn(
          { err: error },
          'Could not load the AutoMod word list; keeping the last one',
        );
        if (generation === this.generation && revision !== this.reloadRevision)
          return this.latestReload!;
        return false;
      }
    })();
    this.latestReload = reload;
    return reload;
  }

  /** Banned words in `text` according to the current list. */
  check(text: string): string[] {
    return findBannedWords(text, this.compiled);
  }

  private enqueue(serverId: string, task: () => Promise<void>): void {
    const state = this.servers.get(serverId);
    if (!state?.config.automod) return;
    state.chain = state.chain.then(task).catch((error: unknown) => {
      this.logger?.error({ err: error, serverId }, 'AutoMod check failed');
    });
  }

  /**
   * Whether to act on a player. With `adminsBypass`, an unknown admin list (e.g. right after a
   * reconnect, see `ServerRuntimeState.adminsKnown`) means "can't tell", so nothing is enforced.
   */
  private adminCheck(serverId: string, playFabId: string): 'enforce' | 'bypass' | 'unknown' {
    if (!this.config.automod.adminsBypass) return 'enforce';
    let live: boolean | null;
    try {
      live = this.manager.isLiveAdmin(serverId, playFabId);
    } catch {
      live = null;
    }
    if (live === null) return 'unknown';
    return live ? 'bypass' : 'enforce';
  }

  /** Reports a hit that wasn't acted on because the admin list is unknown. */
  private async alertUnknownAdmins(
    kind: 'chat' | 'name',
    server: AutoModServerConfig,
    playFabId: string,
    playerName: string,
    matchedWords: string[],
    text?: string,
  ): Promise<void> {
    this.logger?.info(
      { serverId: server.id, playFabId },
      'AutoMod hit not enforced: admin list unknown',
    );
    await this.alert({
      kind,
      serverId: server.id,
      serverName: server.name,
      channelId: server.logChannels?.automod ?? null,
      playFabId,
      playerName,
      matchedWords,
      count: null,
      action: null,
      outcome: 'none',
      detail: 'Admin list not known yet; not enforced',
      ...(text !== undefined ? { text } : {}),
    });
  }

  private async ensureWords(): Promise<void> {
    // A failed first load is retried on the next event instead of filtering nothing forever.
    if (!this.loaded) await this.reloadWords();
  }

  private supportedPlayer(id: string, serverId: string): boolean {
    if (/^[A-F0-9]{14,16}$/.test(id)) return true;
    this.logger?.warn(
      { serverId, playerId: id },
      'AutoMod skipped unsupported player ID; PlayFab identity required',
    );
    return false;
  }

  private async handleChat(payload: ServerChatEvent): Promise<void> {
    await this.ensureWords();
    const { event } = payload;
    const playFabId = event.playFabId.trim().toUpperCase();
    if (!this.supportedPlayer(playFabId, payload.serverId)) return;
    const matched = this.check(event.message);
    if (matched.length === 0) return;
    const server = this.servers.get(payload.serverId)!.config;
    const admin = this.adminCheck(server.id, playFabId);
    if (admin === 'bypass') return;
    if (admin === 'unknown') {
      await this.alertUnknownAdmins('chat', server, playFabId, event.name, matched, event.message);
      return;
    }

    const settings = this.config.automod;
    const nowDate = new Date(this.now());
    let count: number | null = null;
    try {
      count =
        (await this.infractions.countActive(playFabId, nowDate, settings.infractionDecayDays)) + 1;
    } catch (error) {
      this.logger?.warn({ err: error, serverId: server.id }, 'Could not count infractions');
    }
    const step =
      count === null
        ? null
        : resolveStep(settings.thresholds, count, settings.infiniteDurationScaling);

    await this.recordInfraction(
      server.id,
      playFabId,
      event.name,
      'chat',
      matched,
      step?.action,
      nowDate,
    );
    const result = step
      ? await this.act(server, playFabId, event.name, step)
      : { outcome: 'none' as const };

    await this.alert({
      kind: 'chat',
      serverId: server.id,
      serverName: server.name,
      channelId: server.logChannels?.automod ?? null,
      playFabId,
      playerName: event.name,
      matchedWords: matched,
      count,
      action: step?.action ?? null,
      ...(step?.durationMinutes !== undefined ? { durationMinutes: step.durationMinutes } : {}),
      outcome: result.outcome,
      ...(result.detail ? { detail: result.detail } : {}),
      text: event.message,
    });
  }

  private async handleLogin(payload: ServerLoginEvent): Promise<void> {
    await this.ensureWords();
    const name = payload.player.name || payload.event.name;
    const playFabId = (payload.player.playFabId || payload.event.playFabId).trim().toUpperCase();
    if (!this.supportedPlayer(playFabId, payload.serverId)) return;
    const matched = this.check(name);
    if (matched.length === 0) return;
    const server = this.servers.get(payload.serverId)!.config;
    const admin = this.adminCheck(server.id, playFabId);
    if (admin === 'bypass') return;
    if (admin === 'unknown') {
      await this.alertUnknownAdmins('name', server, playFabId, name, matched);
      return;
    }

    const nowDate = new Date(this.now());
    await this.recordInfraction(server.id, playFabId, name, 'name', matched, 'kick', nowDate);
    const result = await this.act(server, playFabId, name, {
      action: 'kick',
      at: 0,
      message: NAME_KICK_REASON,
    });
    await this.alert({
      kind: 'name',
      serverId: server.id,
      serverName: server.name,
      channelId: server.logChannels?.automod ?? null,
      playFabId,
      playerName: name,
      matchedWords: matched,
      count: null,
      action: 'kick',
      outcome: result.outcome,
      ...(result.detail ? { detail: result.detail } : {}),
    });
  }

  private async recordInfraction(
    serverId: string,
    playFabId: string,
    playerName: string,
    source: 'chat' | 'name',
    matchedWords: string[],
    actionTaken: LadderAction | undefined,
    now: Date,
  ): Promise<void> {
    try {
      await this.infractions.record({
        playFabId,
        playerName: playerName || playFabId,
        serverId,
        source,
        matchedWords,
        ...(actionTaken ? { actionTaken } : {}),
        createdAt: now,
        expiresAt: new Date(now.getTime() + this.config.automod.infractionDecayDays * 86_400_000),
      });
    } catch (error) {
      this.logger?.warn({ err: error, serverId }, 'Could not record AutoMod infraction');
    }
  }

  private async act(
    server: AutoModServerConfig,
    playFabId: string,
    playerName: string,
    step: ResolvedStep,
  ): Promise<{ outcome: AutoModOutcome; detail?: string }> {
    const reason = `AutoMod: ${step.message ? rconText(step.message, 120) : 'language'}`;
    const duration = step.durationMinutes ?? 0;

    if ((step.action === 'globalmute' || step.action === 'globalban') && this.applyGlobal) {
      try {
        const result = await this.applyGlobal({
          type: step.action,
          playFabId,
          playerName,
          durationMinutes: duration,
          reason,
          admin: AUTOMOD_ADMIN,
        });
        return globalOutcome(result);
      } catch (error) {
        return {
          outcome: 'failed',
          detail: error instanceof Error ? error.message : String(error),
        };
      }
    }

    let command: string;
    let type: 'mute' | 'kick' | 'ban' | null = null;
    switch (step.action) {
      case 'message': {
        const name = rconText(playerName, 32) || 'Player';
        command = `say AutoMod: ${name}, ${rconText(step.message ?? DEFAULT_WARNING, 150)}`;
        break;
      }
      case 'kick':
        command = `kick ${playFabId} ${reason}`;
        type = 'kick';
        break;
      case 'mute':
      case 'globalmute':
        command = `mute ${playFabId} ${duration}`;
        type = 'mute';
        break;
      case 'ban':
      case 'globalban':
        command = `ban ${playFabId} ${duration} ${reason}`;
        type = 'ban';
        break;
    }

    // Registered before sending: the broadcast can arrive before the command's reply.
    let cancelEcho: (() => unknown) | undefined;
    if (type) {
      try {
        cancelEcho =
          this.punishments.registerExpectedEcho({
            serverId: server.id,
            type,
            targetId: playFabId,
            admin: RCON_ECHO_ADMIN,
          }) ?? undefined;
      } catch (error) {
        this.logger?.warn({ err: error, serverId: server.id }, 'Could not register AutoMod echo');
      }
    }

    let reply: string;
    try {
      reply = await this.manager.send(server.id, command);
    } catch (error) {
      // A timed-out command may still have run, so its echo stays until the window ends.
      if (!(error instanceof RconTimeoutError)) cancelEcho?.();
      return { outcome: 'failed', detail: error instanceof Error ? error.message : String(error) };
    }
    const response = reply.replace(/\0+$/g, '').trim();
    const status = response.split(/\r?\n/, 1)[0]?.trim() ?? '';
    const accepted = type
      ? PUNISHMENT_ACK.test(status) ||
        (type === 'kick' && /^(?:kick )?succeeded[.!]?$/i.test(status))
      : !FAILURE_RE.test(response) || /processed\s+successfully/i.test(response);
    if (!accepted) {
      cancelEcho?.();
      return { outcome: 'failed', detail: response.slice(0, 300) || 'Empty RCON acknowledgment.' };
    }

    if (type) {
      try {
        await this.punishments.recordPunishment({
          playerId: playFabId,
          playerName: playerName || null,
          serverId: server.id,
          serverName: server.name,
          type,
          ...(type === 'kick' ? {} : { durationMinutes: duration }),
          reason,
          admin: AUTOMOD_ADMIN,
          date: new Date(this.now()),
        });
      } catch (error) {
        this.logger?.error(
          { err: error, serverId: server.id },
          'AutoMod action could not be recorded',
        );
      }
    }
    return { outcome: 'applied' };
  }

  private async alert(alert: AutoModAlert): Promise<void> {
    if (!this.alertSink) return;
    try {
      await this.alertSink(alert);
    } catch (error) {
      this.logger?.warn({ err: error, serverId: alert.serverId }, 'AutoMod alert delivery failed');
    }
  }
}
