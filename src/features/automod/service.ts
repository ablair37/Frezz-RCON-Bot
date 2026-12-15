import type { Logger } from 'pino';
import type {
  ExpectedEchoInput,
  RecordPunishmentInput,
  RecordPunishmentResult,
} from '../../features/moderation/index.js';
import type { SendOptions } from '../../rcon/index.js';
import type { ServerChatEvent, ServerLoginEvent } from '../../servers/index.js';
import { resolveStep, type LadderAction, type LadderStep, type ResolvedStep } from './ladder.js';
import { compileWordList, findBannedWords, type CompiledEntry } from './matcher.js';
import type { InfractionStore, WordListStore } from './store.js';

export const AUTOMOD_ADMIN = { source: 'automod' as const, name: 'AutoMod' };
const NAME_KICK_REASON = 'Inappropriate name';
const DEFAULT_WARNING = 'watch your language.';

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
  registerExpectedEcho(input: ExpectedEchoInput): void;
}

/** Optional global fan-out (e.g. `GlobalPunishmentService.apply`). Without it, global steps act locally. */
export type ApplyGlobal = (input: {
  type: 'globalmute' | 'globalban';
  playFabId: string;
  playerName: string;
  durationMinutes: number;
  reason: string;
  admin: typeof AUTOMOD_ADMIN;
}) => Promise<unknown>;

export type AutoModOutcome = 'applied' | 'failed' | 'none';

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

function isFailureReply(reply: string): boolean {
  const trimmed = reply.replace(/\0+$/g, '').trim();
  return (
    trimmed.length > 0 && !/processed\s+successfully/i.test(trimmed) && FAILURE_RE.test(trimmed)
  );
}

/** One-line RCON-safe text. */
function rconText(value: string, max: number): string {
  let cleaned = '';
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    cleaned += code < 0x20 || code === 0x7f || (code >= 0x80 && code <= 0x9f) ? ' ' : char;
  }
  return cleaned.replace(/\s+/g, ' ').trim().slice(0, max).trim();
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
 * - Live admins are skipped when `adminsBypass` is on. Each server has its own queue, so one
 *   server's failures never hold up another.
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
  private running = false;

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
  async start(): Promise<void> {
    if (this.running) return;
    await this.reloadWords();
    this.manager.on('chat', this.onChat);
    this.manager.on('login', this.onLogin);
    this.running = true;
  }

  async stop(): Promise<void> {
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
    await this.reloadWords();
    return added;
  }

  async removeWord(word: string): Promise<boolean> {
    const removed = await this.words.remove(word);
    await this.reloadWords();
    return removed;
  }

  /** Reloads the compiled list; on failure the previous list stays in use. */
  async reloadWords(): Promise<void> {
    try {
      this.compiled = compileWordList(await this.words.list());
      this.loaded = true;
    } catch (error) {
      this.logger?.warn(
        { err: error },
        'Could not load the AutoMod word list; keeping the last one',
      );
    }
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

  private bypasses(serverId: string, playFabId: string): boolean {
    if (!this.config.automod.adminsBypass) return false;
    try {
      return this.manager.isLiveAdmin(serverId, playFabId) === true;
    } catch {
      return false;
    }
  }

  private async ensureWords(): Promise<void> {
    // A failed first load is retried on the next event instead of filtering nothing forever.
    if (!this.loaded) await this.reloadWords();
  }

  private async handleChat(payload: ServerChatEvent): Promise<void> {
    await this.ensureWords();
    const { event } = payload;
    const playFabId = event.playFabId.trim().toUpperCase();
    const matched = this.check(event.message);
    if (matched.length === 0 || this.bypasses(payload.serverId, playFabId)) return;

    const server = this.servers.get(payload.serverId)!.config;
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
    const matched = this.check(name);
    if (matched.length === 0 || this.bypasses(payload.serverId, playFabId)) return;

    const server = this.servers.get(payload.serverId)!.config;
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
        await this.applyGlobal({
          type: step.action,
          playFabId,
          playerName,
          durationMinutes: duration,
          reason,
          admin: AUTOMOD_ADMIN,
        });
        return { outcome: 'applied' };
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

    if (type) {
      try {
        this.punishments.registerExpectedEcho({
          serverId: server.id,
          type,
          targetId: playFabId,
          admin: AUTOMOD_ADMIN,
        });
      } catch (error) {
        this.logger?.warn({ err: error, serverId: server.id }, 'Could not register AutoMod echo');
      }
    }

    let reply: string;
    try {
      reply = await this.manager.send(server.id, command);
    } catch (error) {
      return { outcome: 'failed', detail: error instanceof Error ? error.message : String(error) };
    }
    if (isFailureReply(reply)) {
      return { outcome: 'failed', detail: reply.replace(/\0+$/g, '').trim().slice(0, 300) };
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
