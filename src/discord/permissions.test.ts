import { describe, expect, it } from 'vitest';
import { canUseCommand, memberRoleIds, serversAllowed, type RoleConfig } from './permissions.js';

const OWNER = '100000000000000002';
const MOD = '100000000000000003';
const EU_MOD = '100000000000000004';

const roles: RoleConfig[] = [
  { name: 'Owner', ids: [OWNER], commands: ['*'], receiveMentions: true },
  { name: 'Moderator', ids: [MOD], commands: ['ban', 'kick'], receiveMentions: false },
  { name: 'EU mod', ids: [EU_MOD], commands: ['kick'], receiveMentions: false, servers: ['eu_1'] },
];

const check = (memberRoleIds: string[], command: string, serverId?: string) =>
  canUseCommand({ roles, memberRoleIds, command, access: 'restricted', serverId });

describe('canUseCommand', () => {
  it('lets anyone in the guild run public commands', () => {
    expect(canUseCommand({ roles, memberRoleIds: [], command: 'ping', access: 'public' })).toBe(
      true,
    );
  });

  it('refuses restricted commands to members without a role', () => {
    expect(check([], 'kick', 'eu_1')).toBe(false);
  });

  it('grants listed commands and "*"', () => {
    expect(check([MOD], 'ban', 'na_1')).toBe(true);
    expect(check([MOD], 'rcon', 'na_1')).toBe(false);
    expect(check([OWNER], 'rcon', 'na_1')).toBe(true);
    expect(check([OWNER], 'deletehistory')).toBe(true);
  });

  it('limits server-scoped roles to their servers', () => {
    expect(check([EU_MOD], 'kick', 'eu_1')).toBe(true);
    expect(check([EU_MOD], 'kick', 'na_1')).toBe(false);
  });

  it('gives server-scoped roles nothing for commands without a server', () => {
    expect(check([EU_MOD], 'kick')).toBe(false);
  });

  it('combines roles', () => {
    expect(check([EU_MOD, MOD], 'kick', 'na_1')).toBe(true);
  });
});

describe('serversAllowed', () => {
  it('lists the servers a member may use a command on', () => {
    expect(
      serversAllowed({ roles, memberRoleIds: [EU_MOD], command: 'kick', access: 'restricted' }, [
        'eu_1',
        'na_1',
      ]),
    ).toEqual(['eu_1']);
  });
});

describe('memberRoleIds', () => {
  it('reads raw API members, cached members and missing members', () => {
    expect(memberRoleIds({ roles: ['1', '2'] })).toEqual(['1', '2']);
    expect(memberRoleIds({ roles: { cache: new Map([['3', {}]]) } })).toEqual(['3']);
    expect(memberRoleIds(null)).toEqual([]);
  });
});
