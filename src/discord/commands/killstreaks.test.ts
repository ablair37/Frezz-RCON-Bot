import { ApplicationCommandOptionType } from 'discord.js';
import { pino } from 'pino';
import { describe, expect, it, vi } from 'vitest';
import type { KillstreakServerSnapshot } from '../../features/killstreaks/index.js';
import type { CommandContext } from './types.js';
import { createInteractionHandler } from '../router.js';
import { CommandRegistry } from './registry.js';
import { createKillstreaksCommand, type KillstreaksCommandSource } from './killstreaks.js';

function snapshot(
  serverId: string,
  serverName: string,
  overrides: Partial<KillstreakServerSnapshot> = {},
): KillstreakServerSnapshot {
  return {
    serverId,
    serverName,
    enabled: true,
    countBotKills: false,
    players: [],
    top: null,
    matchKills: 0,
    ...overrides,
  };
}

function context(server?: { id: string; name: string }) {
  const reply = vi.fn(() => Promise.resolve());
  const ctx: CommandContext = {
    interaction: {} as CommandContext['interaction'],
    config: {} as CommandContext['config'],
    logger: { child: () => ({}) } as unknown as CommandContext['logger'],
    server: server as CommandContext['server'],
    reply,
  };
  return { ctx, reply };
}

describe('/killstreaks command definition', () => {
  it('registers publicly with an optional server option whose choices come from config', () => {
    const source: KillstreaksCommandSource = {
      getServerSnapshot: () => null,
      getAllSnapshots: () => [],
    };
    const command = createKillstreaksCommand(source);
    expect(command.data.name).toBe('killstreaks');
    expect(command.access).toBe('public');
    expect(command.serverOption).toBe(true);
    const option = command.data.options?.find((o) => o.name === 'server');
    expect(option?.type).toBe(ApplicationCommandOptionType.String);
    expect(option && 'required' in option ? option.required : undefined).toBe(false);

    const registry = new CommandRegistry([command]);
    const [registered] = registry.toJSON([
      { id: 'eu_1', name: 'EU #1' },
      { id: 'na_1', name: 'NA #1' },
    ]);
    const serverOption = registered?.options?.find((o) => o.name === 'server');
    expect(serverOption && 'choices' in serverOption ? serverOption.choices : undefined).toEqual([
      { name: 'EU #1', value: 'eu_1' },
      { name: 'NA #1', value: 'na_1' },
    ]);
  });
});

describe('/killstreaks execute', () => {
  it('replies with one selected server top and current streaks', async () => {
    const source: KillstreaksCommandSource = {
      getServerSnapshot: vi.fn((id: string) =>
        id === 'eu_1'
          ? snapshot('eu_1', 'EU #1', {
              top: { playFabId: 'A', name: 'Alice', streak: 5, achievedAt: 1 },
              players: [
                { playFabId: 'B', name: 'Bob', streak: 3, bestStreak: 3, updatedAt: 1 },
                { playFabId: 'A', name: 'Alice', streak: 1, bestStreak: 5, updatedAt: 1 },
              ],
            })
          : null,
      ),
      getAllSnapshots: () => [],
    };
    const { ctx, reply } = context({ id: 'eu_1', name: 'EU #1' });
    await createKillstreaksCommand(source).execute(ctx);

    expect(reply).toHaveBeenCalledWith(
      [
        '**EU #1**',
        'Top streak: Alice — 5 kills',
        'Current streaks:',
        '1. Bob — 3 kills',
        '2. Alice — 1 kill',
      ].join('\n'),
    );
  });

  it('replies with all servers when no server is selected', async () => {
    const source: KillstreaksCommandSource = {
      getServerSnapshot: () => null,
      getAllSnapshots: () => [
        snapshot('eu_1', 'EU #1', {
          top: { playFabId: 'A', name: 'Alice', streak: 2, achievedAt: 1 },
          players: [{ playFabId: 'A', name: 'Alice', streak: 2, bestStreak: 2, updatedAt: 1 }],
        }),
        snapshot('na_1', 'NA #1', {
          top: { playFabId: 'B', name: 'Bob', streak: 1, achievedAt: 1 },
        }),
      ],
    };
    const { ctx, reply } = context();
    await createKillstreaksCommand(source).execute(ctx);

    expect(reply).toHaveBeenCalledWith(
      [
        '**EU #1**',
        'Top streak: Alice — 2 kills',
        'Current streaks:',
        '1. Alice — 2 kills',
        '',
        '**NA #1**',
        'Top streak: Bob — 1 kill',
        'No active killstreaks.',
      ].join('\n'),
    );
  });

  it('shows disabled and empty states and escapes markdown in names', async () => {
    const source: KillstreaksCommandSource = {
      getServerSnapshot: () => snapshot('eu_1', 'EU #1', { enabled: false }),
      getAllSnapshots: () => [
        snapshot('eu_1', 'EU #1', {
          top: { playFabId: 'A', name: '*Alice*', streak: 1, achievedAt: 1 },
        }),
      ],
    };
    const disabled = context({ id: 'eu_1', name: 'EU #1' });
    await createKillstreaksCommand(source).execute(disabled.ctx);
    expect(disabled.reply).toHaveBeenCalledWith('Killstreaks are disabled on EU #1.');

    const all = context();
    await createKillstreaksCommand(source).execute(all.ctx);
    expect(all.reply).toHaveBeenCalledWith(
      ['**EU #1**', 'Top streak: \\*Alice\\* — 1 kill', 'No active killstreaks.'].join('\n'),
    );
  });

  it('answers when the selected server is unknown to the tracker', async () => {
    const source: KillstreaksCommandSource = {
      getServerSnapshot: () => null,
      getAllSnapshots: () => [],
    };
    const { ctx, reply } = context({ id: 'xx_9', name: 'XX' });
    await createKillstreaksCommand(source).execute(ctx);
    expect(reply).toHaveBeenCalledWith('Killstreak tracking is not available for that server.');
  });
});

describe('/killstreaks through the interaction router', () => {
  it('runs without a server option and with a selected server', async () => {
    const source: KillstreaksCommandSource = {
      getServerSnapshot: (id) =>
        snapshot(id, id.toUpperCase(), {
          top: { playFabId: 'A', name: 'Alice', streak: 3, achievedAt: 1 },
        }),
      getAllSnapshots: () => [
        snapshot('eu_1', 'EU #1', {
          top: { playFabId: 'A', name: 'Alice', streak: 3, achievedAt: 1 },
        }),
      ],
    };
    const command = createKillstreaksCommand(source);
    const config = {
      discord: { guildId: '100000000000000001', roles: [] },
      servers: [
        { id: 'eu_1', name: 'EU #1' },
        { id: 'na_1', name: 'NA #1' },
      ],
    } as unknown as CommandContext['config'];
    const handler = createInteractionHandler({
      registry: new CommandRegistry([command]),
      config,
      logger: pino({ level: 'silent' }),
    });

    for (const selected of [null, 'eu_1']) {
      const edits: unknown[] = [];
      const interaction = {
        id: 'i1',
        commandName: 'killstreaks',
        guildId: '100000000000000001',
        user: { id: 'u1' },
        member: { roles: [] },
        options: { getString: () => selected },
        inGuild: () => true,
        replied: false,
        deferred: false,
        isChatInputCommand: () => true,
        isAutocomplete: () => false,
        isMessageComponent: () => false,
        reply: vi.fn(() => Promise.resolve()),
        deferReply: vi.fn(() => {
          interaction.deferred = true;
          return Promise.resolve();
        }),
        editReply: vi.fn((payload: unknown) => {
          interaction.replied = true;
          edits.push(payload);
          return Promise.resolve();
        }),
      };
      await handler(interaction as never);
      expect(edits).toHaveLength(1);
    }
  });
});
