import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CommandContext } from '../../discord/commands/types.js';
import { CommandRegistry } from '../../discord/commands/registry.js';
import type { InGameCommandContext } from '../../ingame/router.js';
import { parseCommandArguments } from '../../ingame/parser.js';
import {
  createInGameWarnCommands,
  createWarnCommands,
  setDefaultWarnCommandOptions,
} from './commands.js';
import { commands } from '../../discord/commands/index.js';
import { WarnService } from './service.js';
import { InMemoryWarnStore } from './store.js';

const player = { id: '8DB047B901A3A6D0', name: 'Player @everyone' };
const adminId = '100000000000000001';
afterEach(() => setDefaultWarnCommandOptions(undefined));
function setup() {
  const store = new InMemoryWarnStore();
  const service = new WarnService({
    store,
    settings: { thresholds: [], resetAfterDays: 30, infiniteDurationScaling: false },
    execute: () => Promise.resolve({ success: true }),
  });
  const confirm = vi.fn().mockResolvedValue('confirmed');
  const options = { service, players: () => [player], confirm };
  const discord = createWarnCommands(options);
  const ingame = createInGameWarnCommands(options);
  return { service, store, confirm, discord, ingame };
}
function discordContext(query = player.id, userId = adminId) {
  const reply = vi.fn<CommandContext['reply']>().mockResolvedValue();
  const ctx = {
    interaction: {
      user: { id: userId, username: 'Admin' },
      options: {
        getString: (name: string) =>
          name === 'player' ? query : name === 'reason' ? 'Spam reason' : 'eu_1',
      },
    },
    server: { id: 'eu_1' },
    config: { discord: { ownerId: adminId } },
    reply,
  } as unknown as CommandContext;
  return { ctx, reply };
}
function ingameContext(args = `${player.id} --reason "Spam reason"`, isAdmin = true) {
  const reply = vi
    .fn<InGameCommandContext['reply']>()
    .mockResolvedValue({ sent: true, message: '' });
  const ctx: InGameCommandContext = {
    serverId: 'eu_1',
    playFabId: 'AABBCCDDEEFF0011',
    playerName: 'Admin',
    channel: 'all',
    args: [],
    parsed: parseCommandArguments(args),
    reply,
    isAdmin,
    rawLine: '',
    command: 'warn',
  };
  return { ctx, reply };
}

describe('warning command adapters', () => {
  it('resolves shared runtime services after registration and clears them on shutdown', async () => {
    const discord = new CommandRegistry(commands).get('warn')!;
    const ingame = createInGameWarnCommands()[0]!;
    const dc = discordContext();
    const ig = ingameContext();
    await discord.execute(dc.ctx);
    await ingame.handler(ig.ctx);
    expect(dc.reply).toHaveBeenLastCalledWith('Warning management is not available.');
    expect(ig.reply).toHaveBeenLastCalledWith('Warning management is not available.');
    const { service, store } = setup();
    setDefaultWarnCommandOptions({ service, players: () => [player] });
    await discord.execute(dc.ctx);
    await ingame.handler(ig.ctx);
    expect(store.rows).toHaveLength(2);
    expect(store.rows.map((row) => row.admin?.source)).toEqual(['discord', 'ingame']);
    setDefaultWarnCommandOptions(undefined);
    await discord.execute(dc.ctx);
    await ingame.handler(ig.ctx);
    expect(store.rows).toHaveLength(2);
    expect(dc.reply).toHaveBeenLastCalledWith('Warning management is not available.');
    expect(ig.reply).toHaveBeenLastCalledWith('Warning management is not available.');
  });
  it('provides restricted ephemeral Discord commands with server choices and reason input', () => {
    const { discord } = setup();
    expect(discord.map((command) => command.data.name)).toEqual([
      'warn',
      'unwarn',
      'resetwarnings',
    ]);
    for (const command of discord)
      expect(command).toMatchObject({
        access: 'restricted',
        visibility: 'ephemeral',
        serverOption: true,
      });
    const json = new CommandRegistry(discord).toJSON([{ id: 'eu_1', name: 'EU' }]);
    expect(json[0]?.options?.some((option) => option.name === 'reason')).toBe(true);
  });
  it('always replies for a warning without escalation, preserving reason and disabling mentions', async () => {
    const { discord, store } = setup();
    const { ctx, reply } = discordContext();
    await discord[0]!.execute(ctx);
    expect(store.rows[0]).toMatchObject({ reason: 'Spam reason', admin: { discordId: adminId } });
    expect(reply).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringContaining('Warning recorded') as unknown,
        allowedMentions: { parse: [] },
      }),
    );
    expect(JSON.stringify(reply.mock.calls)).not.toContain('Player @everyone');
  });
  it('reports unwarn at zero rather than silently returning a string', async () => {
    const { discord } = setup();
    const { ctx, reply } = discordContext();
    await discord[1]!.execute(ctx);
    expect(reply).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringContaining('No active warnings') as unknown,
      }),
    );
  });
  it('blocks a non-owner reset and cancellation leaves counts unchanged', async () => {
    const { discord, store, confirm } = setup();
    const owner = discordContext();
    await discord[0]!.execute(owner.ctx);
    const outsider = discordContext(player.id, '100000000000000002');
    await discord[2]!.execute(outsider.ctx);
    expect(outsider.reply).toHaveBeenCalledWith('Only the bot owner may reset warnings.');
    expect(confirm).not.toHaveBeenCalled();
    confirm.mockResolvedValueOnce('cancelled');
    await discord[2]!.execute(owner.ctx);
    expect(store.rows).toHaveLength(1);
    await discord[2]!.execute(owner.ctx);
    expect(owner.reply).toHaveBeenLastCalledWith(
      expect.objectContaining({
        content: expect.stringContaining('Previous warnings: 1') as unknown,
      }),
    );
    expect(store.rows).toHaveLength(0);
  });
  it('replies safely on missing server, unknown player, and store failure', async () => {
    const { discord, store } = setup();
    const missing = discordContext();
    missing.ctx.server = undefined;
    await discord[0]!.execute(missing.ctx);
    expect(missing.reply).toHaveBeenCalledWith('Select a valid server.');
    const unknown = discordContext('no-such-player');
    await discord[0]!.execute(unknown.ctx);
    expect(unknown.reply).toHaveBeenCalledWith('No matching player.');
    vi.spyOn(store, 'add').mockRejectedValueOnce(new Error('private database URL'));
    const failing = discordContext();
    await discord[0]!.execute(failing.ctx);
    expect(JSON.stringify(failing.reply.mock.calls)).toContain('Unable to complete');
    expect(JSON.stringify(failing.reply.mock.calls)).not.toContain('private database URL');
  });
  it('handles in-game reason and unwarn feedback and refuses non-admins or fuzzy targets', async () => {
    const { ingame, store } = setup();
    const denied = ingameContext(player.id, false);
    await ingame[0]!.handler(denied.ctx);
    expect(store.rows).toHaveLength(0);
    expect(denied.reply).toHaveBeenCalled();
    const fuzzy = ingameContext('Play');
    await ingame[0]!.handler(fuzzy.ctx);
    expect(fuzzy.reply).toHaveBeenCalledWith(
      'No exact player match. Use the full name or PlayFab ID.',
    );
    const warn = ingameContext();
    await ingame[0]!.handler(warn.ctx);
    expect(store.rows[0]?.reason).toBe('Spam reason');
    expect(warn.reply).toHaveBeenCalledWith(expect.stringContaining('Warning recorded'));
    await ingame[1]!.handler(warn.ctx);
    expect(warn.reply).toHaveBeenLastCalledWith(expect.stringContaining('Warning removed'));
  });
  it('answers invalid in-game arguments and a database failure', async () => {
    const { ingame, store } = setup();
    const empty = ingameContext('');
    await ingame[0]!.handler(empty.ctx);
    expect(empty.reply).toHaveBeenCalledWith(expect.stringContaining('Usage: warn'));
    vi.spyOn(store, 'add').mockRejectedValueOnce(new Error('DB private'));
    const failing = ingameContext();
    await ingame[0]!.handler(failing.ctx);
    expect(failing.reply).toHaveBeenCalledWith(expect.stringContaining('Unable to complete'));
  });
});
