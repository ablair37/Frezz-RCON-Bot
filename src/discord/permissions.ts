import type { FileConfig } from '../config/index.js';

export type RoleConfig = FileConfig['discord']['roles'][number];

/**
 * Who may run a command:
 * - `public`: any member of the configured guild (never in DMs).
 * - `restricted`: only members holding a configured role that lists the command (or `*`).
 */
export type CommandAccess = 'public' | 'restricted';

export interface PermissionCheck {
  roles: readonly RoleConfig[];
  /** Discord role ids the member holds. */
  memberRoleIds: readonly string[];
  command: string;
  access: CommandAccess;
  /** The server the command targets, when it targets one. */
  serverId?: string;
}

/**
 * Returns true when the member may run the command.
 *
 * A role with a `servers` list only grants its commands on those servers. For a command that
 * does not target a server, such a role grants nothing: otherwise a moderator scoped to one
 * server could run bot-wide commands.
 */
export function canUseCommand(check: PermissionCheck): boolean {
  if (check.access === 'public') return true;
  const held = new Set(check.memberRoleIds);
  return check.roles.some((role) => {
    if (!role.ids.some((id) => held.has(id))) return false;
    if (!role.commands.includes('*') && !role.commands.includes(check.command)) return false;
    if (role.servers === undefined) return true;
    return check.serverId !== undefined && role.servers.includes(check.serverId);
  });
}

/**
 * The server ids a member may run `command` on, for building server choices. Returns every
 * server for public commands.
 */
export function serversAllowed(
  check: Omit<PermissionCheck, 'serverId'>,
  serverIds: readonly string[],
): string[] {
  return serverIds.filter((serverId) => canUseCommand({ ...check, serverId }));
}

/** A guild member as discord.js gives it: a cached GuildMember or the raw API member. */
export type MemberLike =
  { roles: readonly string[] } | { roles: { cache: { keys(): IterableIterator<string> } } } | null;

export function memberRoleIds(member: MemberLike): string[] {
  if (!member) return [];
  const { roles } = member;
  if (Array.isArray(roles)) return [...(roles as readonly string[])];
  return [...(roles as { cache: { keys(): IterableIterator<string> } }).cache.keys()];
}
