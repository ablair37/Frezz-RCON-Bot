import { escapeMarkdown, type SlashCommandBuilder } from 'discord.js';
import type { AppConfig, ServerConfig } from '../../../config/index.js';
import type { SendOptions } from '../../../rcon/index.js';
import type { OnlinePlayer, ServerChatEvent, ServerLiveState } from '../../../servers/index.js';
import { canUseCommand, memberRoleIds, type CommandAccess } from '../../permissions.js';
import type { CommandContext } from '../types.js';
import {
  InMemoryChatLogStore,
  captureChatEvents,
  type ChatEventSourceLike,
  type ChatLogStoreLike,
} from './store.js';

/** Minimal per-server surface the info commands need from `ServerConnection`. */
export interface InfoServerLike {
  readonly id: string;
  readonly name: string;
  getState?(): ServerLiveState;
  getOnlinePlayers?(): OnlinePlayer[];
  send?(command: string, options?: SendOptions): Promise<string>;
}

/** Minimal manager surface; satisfied by `ServerManager` and easy to fake in tests. */
export interface InfoServerManagerLike {
  getAllServers?(): readonly InfoServerLike[];
  getServer?(serverId: string): InfoServerLike | undefined;
  getServerState?(serverId: string): ServerLiveState | undefined;
  getOnlinePlayers?(serverId: string): OnlinePlayer[];
  send?(serverId: string, command: string, options?: SendOptions): Promise<string>;
  isLiveAdmin?(serverId: string, playFabId: string): boolean | null;
}

export interface InfoCommandOptions {
  manager?: InfoServerManagerLike;
  /** Clock in ms used by `/ping` latency measurements. Default: `Date.now`. */
  now?: () => number;
  /** Per-command RCON timeout for `/ping` probes in ms. Default: 3000. */
  rconTimeoutMs?: number;
}

export interface ServerTarget {
  id: string;
  name: string;
  config?: ServerConfig;
}

const DISCORD_MESSAGE_LIMIT = 2000;

let defaultServerManager: InfoServerManagerLike | undefined;
let defaultChatLogStore: ChatLogStoreLike = new InMemoryChatLogStore();
let detachChatCapture: (() => void) | undefined;

function chatEventSource(manager: InfoServerManagerLike): ChatEventSourceLike | null {
  const candidate = manager as unknown as Partial<ChatEventSourceLike>;
  return typeof candidate.on === 'function' ? (candidate as ChatEventSourceLike) : null;
}

function refreshDefaultChatCapture(): void {
  detachChatCapture?.();
  detachChatCapture = undefined;
  const manager = defaultServerManager;
  if (!manager || !defaultChatLogStore.record) return;
  const source = chatEventSource(manager);
  if (!source) return;
  detachChatCapture = captureChatEvents(source, defaultChatLogStore);
}

/** Composition-root hook: the shared live manager used by commands created without `manager`. */
export function setDefaultInfoServerManager(manager: InfoServerManagerLike | undefined): void {
  defaultServerManager = manager;
  refreshDefaultChatCapture();
}

export function getDefaultInfoServerManager(): InfoServerManagerLike | undefined {
  return defaultServerManager;
}

/** Composition-root hook: the chat store used by commands created without `store`. */
export function setDefaultChatLogStore(store: ChatLogStoreLike): void {
  defaultChatLogStore = store;
  refreshDefaultChatCapture();
}

export function getDefaultChatLogStore(): ChatLogStoreLike {
  return defaultChatLogStore;
}

/** Discord-safe one-line text: whitespace collapsed, markdown escaped, mentions neutralized. */
export function escapeDiscordText(value: string | null | undefined, fallback = 'unknown'): string {
  const text = (value ?? '').replace(/\s+/g, ' ').trim();
  if (!text) return fallback;
  return escapeMarkdown(text)
    .replace(/~/g, '\\~')
    .replace(/\|\|/g, '\\|\\|')
    .replace(/@(everyone|here)\b/gi, '@\u200b$1')
    .replace(/<(@[!&]?\d+)>/g, '<\u200b$1>');
}

/** Safe inline-code content for IDs (strips backticks and newlines). */
export function inlineCode(value: string | null | undefined, fallback = 'unknown'): string {
  const text = (value ?? '').replace(/[`\r\n]/g, ' ').trim();
  return `\`${text || fallback}\``;
}

export function fitDiscordMessage(text: string, limit = DISCORD_MESSAGE_LIMIT): string {
  if (text.length <= limit) return text;
  return `${text.slice(0, Math.max(0, limit - 1))}…`;
}

export function formatError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return escapeDiscordText(message.slice(0, 200), 'unknown error');
}

export function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () => reject(new Error(`${label} timed out after ${timeoutMs}ms`)),
      timeoutMs,
    );
  });
  return Promise.race([promise, timeout]).finally(() => {
    clearTimeout(timer);
  });
}

/** Sends one RCON command through whichever send surface the server/manager exposes. */
export async function sendCommandWithTimeout(
  manager: InfoServerManagerLike,
  server: Pick<InfoServerLike, 'id' | 'send'>,
  command: string,
  timeoutMs: number,
): Promise<string> {
  const invoke = server.send
    ? () => server.send!(command, { timeoutMs })
    : manager.send
      ? () => manager.send!(server.id, command, { timeoutMs })
      : undefined;
  if (!invoke) throw new Error('RCON send is not available');
  return withTimeout(Promise.resolve().then(invoke), timeoutMs, `RCON ${command}`);
}

export function isServerOnline(state: ServerLiveState): boolean {
  return state.connected && state.clientState === 'authenticated';
}

export function serverStatusLabel(state: ServerLiveState | undefined): string {
  if (!state) return 'offline (no live state available)';
  if (isServerOnline(state)) return 'online';
  const detail = state.clientState ? ` (${state.clientState})` : '';
  return `offline${detail}`;
}

export function playersFromState(state: ServerLiveState | undefined): OnlinePlayer[] {
  if (!state) return [];
  return Array.from(state.players.values());
}

export function formatUtcDate(value: Date | null | undefined): string | null {
  if (!value || Number.isNaN(value.getTime())) return null;
  return `${value.toISOString().slice(0, 19).replace('T', ' ')} UTC`;
}

export function formatChatTimestamp(value: Date | number | string | undefined): string | null {
  if (value === undefined || value === null) return null;
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) {
    return typeof value === 'string' ? escapeDiscordText(value, '') || null : null;
  }
  return date.toISOString().slice(11, 19);
}

export function findServerConfig(
  config: AppConfig | undefined,
  serverId: string,
): ServerConfig | undefined {
  const servers = config?.servers;
  if (!Array.isArray(servers)) return undefined;
  return servers.find((server) => server.id === serverId);
}

export function formatConnectInfo(config: ServerConfig | undefined): string {
  if (!config) return 'unknown';
  const status: { hideIpPort?: boolean } | undefined = config.status;
  if (status?.hideIpPort) return 'hidden';
  const rcon: { host?: string; port?: number } | undefined = config.rcon;
  if (!rcon?.host || typeof rcon.port !== 'number') return 'unknown';
  return `${escapeDiscordText(rcon.host, 'unknown')}:${rcon.port}`;
}

function isServerList(value: unknown): value is readonly InfoServerLike[] {
  return Array.isArray(value);
}

function safeAllServers(manager: InfoServerManagerLike | undefined): readonly InfoServerLike[] {
  if (!manager?.getAllServers) return [];
  try {
    const servers: unknown = manager.getAllServers();
    return isServerList(servers) ? servers : [];
  } catch {
    return [];
  }
}

export function findServerHandle(
  manager: InfoServerManagerLike | undefined,
  serverId: string,
  handles?: readonly InfoServerLike[],
): InfoServerLike | undefined {
  if (!manager) return undefined;
  try {
    const direct = manager.getServer?.(serverId);
    if (direct) return direct;
  } catch {
    // Fall through to the server list; callers isolate errors per server.
  }
  return (handles ?? safeAllServers(manager)).find((server) => server.id === serverId);
}

export function resolveServerTargets(
  ctx: CommandContext,
  manager: InfoServerManagerLike | undefined,
  selectedId: string | undefined,
): ServerTarget[] | null {
  const servers = Array.isArray(ctx.config?.servers) ? ctx.config.servers : [];
  const handles = safeAllServers(manager);

  if (selectedId !== undefined) {
    const config = servers.find((server) => server.id === selectedId);
    const handle = findServerHandle(manager, selectedId, handles);
    if (!config && !handle) return null;
    return [{ id: selectedId, name: config?.name ?? handle?.name ?? selectedId, config }];
  }

  const targets: ServerTarget[] = [];
  const seen = new Set<string>();
  for (const config of servers) {
    seen.add(config.id);
    const handle = handles.find((server) => server.id === config.id);
    targets.push({ id: config.id, name: config.name ?? handle?.name ?? config.id, config });
  }
  for (const handle of handles) {
    if (seen.has(handle.id)) continue;
    seen.add(handle.id);
    targets.push({ id: handle.id, name: handle.name ?? handle.id });
  }
  return targets;
}

export function readTargetState(
  manager: InfoServerManagerLike | undefined,
  target: ServerTarget,
): ServerLiveState | undefined {
  if (!manager) return undefined;
  const fromManager = manager.getServerState?.(target.id);
  if (fromManager) return fromManager;
  const handle = findServerHandle(manager, target.id);
  return handle?.getState?.();
}

export function commandAllowed(
  ctx: CommandContext,
  command: string,
  access: CommandAccess,
  serverId?: string,
): boolean {
  try {
    return canUseCommand({
      roles: ctx.config?.discord?.roles ?? [],
      memberRoleIds: memberRoleIds(ctx.interaction?.member ?? null),
      command,
      access,
      ...(serverId !== undefined ? { serverId } : {}),
    });
  } catch {
    return false;
  }
}

export function getSelectedServerId(ctx: CommandContext): string | undefined {
  if (ctx.server?.id) return ctx.server.id;
  const options = ctx.interaction.options as
    { getString?: (name: string) => string | null } | undefined;
  let raw: string | null | undefined;
  try {
    raw = options?.getString?.('server');
  } catch {
    raw = undefined;
  }
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  return trimmed ? trimmed : undefined;
}

export function getIntegerOption(ctx: CommandContext, name: string): number | undefined {
  const options = ctx.interaction.options as
    { getInteger?: (name: string) => number | null } | undefined;
  try {
    const value = options?.getInteger?.(name);
    return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

export function addOptionalServerOption<T extends Pick<SlashCommandBuilder, 'addStringOption'>>(
  builder: T,
): T {
  builder.addStringOption((option) =>
    option
      .setName('server')
      .setDescription('Server (all configured servers if omitted)')
      .setRequired(false)
      .setAutocomplete(true),
  );
  return builder;
}

export function serverAutocomplete(
  servers: readonly ServerConfig[],
  query: string,
): { name: string; value: string }[] {
  const needle = query.trim().toLowerCase();
  return servers
    .filter(
      (server) =>
        needle === '' ||
        server.id.toLowerCase().includes(needle) ||
        server.name.toLowerCase().includes(needle),
    )
    .slice(0, 25)
    .map((server) => ({ name: server.name.slice(0, 100), value: server.id }));
}

export function focusedValue(interaction: { options?: { getFocused?: () => string } }): string {
  try {
    const value = interaction.options?.getFocused?.();
    return typeof value === 'string' ? value : '';
  } catch {
    return '';
  }
}

export type { ServerChatEvent };
