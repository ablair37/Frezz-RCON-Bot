import { setDefaultTeleportService } from './commands.js';
import { EventEmitter } from 'node:events';
import { pino } from 'pino';
import { describe, expect, it, vi } from 'vitest';
import type { AutocompleteContext, CommandContext } from '../../discord/commands/index.js';
import type { ComponentLike } from '../../discord/components/prompt.js';
import {
  MemoryTeleportStore,
  TeleportService,
  createTeleportAddCommand,
  createTeleportCommands,
  createTeleportEditCommand,
  createTeleportLocationsCommand,
  createTeleportRemoveCommand,
} from './index.js';

const OWNER_USER_ID = '100000000000000001';
const OTHER_USER_ID = '100000000000000002';
const OWNER_ROLE_ID = '200000000000000001';
const PUBLIC_ROLE_ID = '200000000000000002';
const FIXED_NOW = new Date('2026-12-14T18:00:00.000Z');

class FakeCollector extends EventEmitter {
  stop(): void {
    this.emit('end');
  }
}

interface RenderedPrompt {
  content?: string;
  components?: { toJSON(): { components: { custom_id?: string }[] } }[];
}

interface CommandTestOptions {
  userId?: string;
  roleIds?: string[] | null;
  strings?: Record<string, string | null>;
  numbers?: Record<string, number | null>;
  booleans?: Record<string, boolean | null>;
}

function makeConfig() {
  return {
    discord: {
      guildId: '100000000000000099',
      roles: [
        {
          name: 'Owner',
          ids: [OWNER_ROLE_ID],
          commands: ['*'],
          receiveMentions: true,
        },
        {
          name: 'Member',
          ids: [PUBLIC_ROLE_ID],
          commands: ['ping'],
          receiveMentions: false,
        },
      ],
    },
  } as unknown as CommandContext['config'];
}

function makeCommandContext(opts: CommandTestOptions = {}) {
  const replies: unknown[] = [];
  const collector = new FakeCollector();
  const promptEdits: unknown[] = [];
  const userId = opts.userId ?? OWNER_USER_ID;
  const roleIds = opts.roleIds === undefined ? [OWNER_ROLE_ID] : opts.roleIds;

  const interaction = {
    user: { id: userId, username: 'Adam' },
    member: roleIds === null ? null : { roles: roleIds },
    options: {
      getString(name: string): string | null {
        return opts.strings?.[name] ?? null;
      },
      getNumber(name: string): number | null {
        return opts.numbers?.[name] ?? null;
      },
      getBoolean(name: string): boolean | null {
        return opts.booleans?.[name] ?? null;
      },
    },
    editReply: vi.fn((payload: unknown) => {
      promptEdits.push(payload);
      return Promise.resolve({ createMessageComponentCollector: () => collector });
    }),
  };

  const ctx: CommandContext = {
    interaction: interaction as unknown as CommandContext['interaction'],
    config: makeConfig(),
    logger: pino({ level: 'silent' }),
    reply: (payload) => {
      replies.push(payload);
      return Promise.resolve();
    },
  };

  const buttonIds = (): string[] =>
    ((promptEdits[0] as RenderedPrompt | undefined)?.components ?? []).flatMap((row) =>
      row.toJSON().components.map((c) => c.custom_id ?? ''),
    );

  const click = (customId: string, clickerId = userId) => {
    const reply = vi.fn<(options: unknown) => Promise<void>>(() => Promise.resolve());
    const update = vi.fn<(options: unknown) => Promise<void>>(() => Promise.resolve());
    const component: ComponentLike = {
      customId,
      user: { id: clickerId },
      reply,
      update,
    };
    collector.emit('collect', component);
    return { reply, update };
  };

  return { ctx, replies, collector, promptEdits, buttonIds, click };
}

function makeAutocompleteContext(
  focusedName: string,
  focusedValue: string,
  strings: Record<string, string | null> = {},
): AutocompleteContext {
  const interaction = {
    options: {
      getFocused() {
        return { name: focusedName, value: focusedValue };
      },
      getString(name: string): string | null {
        return strings[name] ?? null;
      },
    },
  };
  return {
    interaction: interaction as unknown as AutocompleteContext['interaction'],
    config: makeConfig(),
    logger: pino({ level: 'silent' }),
    servers: [],
  };
}

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

describe('teleport Discord slash commands', () => {
  it('uses the installed runtime service and becomes unavailable after cleanup', async () => {
    const service = new TeleportService({ store: new MemoryTeleportStore() });
    const command = createTeleportLocationsCommand();
    setDefaultTeleportService(service);
    try {
      await service.addLocation({ map: 'Grad', name: 'Tower', coordinates: { x: 1, y: 2, z: 3 } });
      const ctx = makeCommandContext({ roleIds: null });
      await command.execute(ctx.ctx);
      expect(String(ctx.replies[0])).toContain('Grad');
    } finally {
      setDefaultTeleportService(undefined);
    }
    const stopped = makeCommandContext({ roleIds: null });
    await command.execute(stopped.ctx);
    expect(stopped.replies[0]).toContain('not available');
    expect(await command.autocomplete?.(makeAutocompleteContext('map', ''))).toEqual([]);
  });

  it('registers all 4 commands with expected access and visibility', () => {
    const service = new TeleportService({ store: new MemoryTeleportStore() });
    const cmds = createTeleportCommands(service);
    expect(cmds.map((c) => c.data.name)).toEqual([
      'teleportlocations',
      'teleportadd',
      'teleportedit',
      'teleportremove',
    ]);
    expect(cmds[0]?.access).toBe('public');
    expect(cmds[0]?.visibility).toBe('public');
    for (const ownerCmd of cmds.slice(1)) {
      expect(ownerCmd.access).toBe('restricted');
      expect(ownerCmd.visibility).toBe('ephemeral');
    }
  });

  it('/teleportlocations works safely without guild member (DM-safe), handles empty DB, and attaches files when long', async () => {
    const store = new MemoryTeleportStore();
    const service = new TeleportService({ store, now: () => FIXED_NOW });
    const cmd = createTeleportLocationsCommand(service);

    // Empty DB: autocomplete returns [] and execute reports empty cleanly
    expect(await cmd.autocomplete?.(makeAutocompleteContext('map', ''))).toEqual([]);
    const emptyCtx = makeCommandContext({ roleIds: null });
    await cmd.execute(emptyCtx.ctx);
    expect(emptyCtx.replies[0]).toContain('No teleport locations have been configured yet');

    // Add dotted + spaced + mention-containing location
    await store.create(
      {
        map: 'Map.v1 Test',
        name: "St. George's @everyone",
        aliases: ['Tower.1'],
        coordinates: { x: 1.25, y: -2.5, z: 300.75 },
      },
      FIXED_NOW,
    );

    const listMapsCtx = makeCommandContext({ roleIds: null });
    await cmd.execute(listMapsCtx.ctx);
    expect(listMapsCtx.replies[0]).toContain('Map.v1 Test');

    const mapCtx = makeCommandContext({
      roleIds: null,
      strings: { map: 'map.v1 test' },
    });
    await cmd.execute(mapCtx.ctx);
    const reply = String(mapCtx.replies[0]);
    expect(reply).toContain('X=1.25, Y=-2.5, Z=300.75');
    expect(reply).toContain('@\u200beveryone');

    // Many locations trigger file attachment rather than dropping history
    for (let i = 0; i < 35; i += 1) {
      await store.create(
        {
          map: 'BigMap',
          name: `Location Number ${i} With Extra Description`,
          aliases: [`Alias_${i}_A`, `Alias_${i}_B`],
          coordinates: { x: i + 0.5, y: i + 1.25, z: i + 2.75 },
        },
        FIXED_NOW,
      );
    }
    const longCtx = makeCommandContext({ strings: { map: 'BigMap' } });
    await cmd.execute(longCtx.ctx);
    const longReply = longCtx.replies[0] as { content?: string; files?: unknown[] };
    expect(longReply.content).toContain('see attached file');
    expect(longReply.files).toHaveLength(1);
  });

  it('/teleportadd enforces role permission, creates locations with floats & aliases, and rejects collisions', async () => {
    const store = new MemoryTeleportStore();
    const service = new TeleportService({ store, now: () => FIXED_NOW });
    const cmd = createTeleportAddCommand(service);

    const denied = makeCommandContext({
      roleIds: [PUBLIC_ROLE_ID],
      strings: { map: 'Contraband', name: 'Tower' },
      numbers: { x: 1, y: 2, z: 3 },
    });
    await cmd.execute(denied.ctx);
    expect(denied.replies[0]).toContain('do not have permission');
    expect(await store.listMaps()).toEqual([]);

    const addOk = makeCommandContext({
      strings: {
        map: 'Contraband',
        name: "St. George's Tower v2.5",
        aliases: 'Tower 1 | Mid.Roof | tower 1',
      },
      numbers: { x: -12.5, y: 0.25, z: 450.75 },
    });
    await cmd.execute(addOk.ctx);
    expect(addOk.replies[0]).toContain('Added teleport location');
    expect(addOk.replies[0]).toContain('X=-12.5, Y=0.25, Z=450.75');

    const saved = await store.findByName('contraband', "st. george's tower v2.5");
    expect(saved?.aliases).toEqual(['Tower 1', 'Mid.Roof']);

    const dup = makeCommandContext({
      strings: { map: 'Contraband', name: 'Mid.Roof' },
      numbers: { x: 1, y: 2, z: 3 },
    });
    await cmd.execute(dup.ctx);
    expect(dup.replies[0]).toContain('already uses that name or alias');
  });

  it('/teleportedit uses owner-only confirm, avoids self-collision, supports partial coords & clear_aliases, and updates live autocomplete', async () => {
    const store = new MemoryTeleportStore();
    const service = new TeleportService({ store, now: () => FIXED_NOW });
    await store.create(
      {
        map: 'Contraband',
        name: 'Tower.One',
        aliases: ['Roof'],
        coordinates: { x: 1.5, y: 2.5, z: 3.5 },
      },
      FIXED_NOW,
    );
    await store.create(
      {
        map: 'Contraband',
        name: 'Arena',
        coordinates: { x: 10, y: 20, z: 30 },
      },
      FIXED_NOW,
    );

    const cmd = createTeleportEditCommand(service);

    // Live autocomplete for map and name
    expect(await cmd.autocomplete?.(makeAutocompleteContext('map', 'con'))).toEqual([
      { name: 'Contraband', value: 'Contraband' },
    ]);
    expect(
      await cmd.autocomplete?.(makeAutocompleteContext('name', 'roof', { map: 'Contraband' })),
    ).toEqual([{ name: 'Tower.One (Roof)', value: 'Tower.One' }]);

    // Another user clicking Confirm is rejected; only the command owner can confirm
    const editRun = makeCommandContext({
      strings: { map: 'Contraband', name: 'Tower.One' },
      numbers: { z: 99.75 },
    });
    const pending = cmd.execute(editRun.ctx);
    await flush();

    const [yesId] = editRun.buttonIds();
    const intruder = editRun.click(yesId ?? '', OTHER_USER_ID);
    const intruderReplyArg = intruder.reply.mock.calls[0]?.[0] as { content?: string } | undefined;
    expect(intruderReplyArg?.content).toContain('Only');
    expect(intruder.update).not.toHaveBeenCalled();

    // Owner confirms -> partial coordinate edit succeeds without colliding with Tower.One itself!
    const ownerClick = editRun.click(yesId ?? '', OWNER_USER_ID);
    await pending;
    expect(ownerClick.update).toHaveBeenCalled();

    expect(editRun.replies[0]).toContain('Updated teleport location');
    expect(editRun.replies[0]).toContain('X=1.5, Y=2.5, Z=99.75');

    const updated = await store.findByName('Contraband', 'Tower.One');
    expect(updated?.coordinates).toEqual({ x: 1.5, y: 2.5, z: 99.75 });
    expect(updated?.aliases).toEqual(['Roof']);

    // Cancel leaves DB untouched
    const cancelRun = makeCommandContext({
      strings: { map: 'Contraband', name: 'Tower.One' },
      booleans: { clear_aliases: true },
    });
    const pendingCancel = cmd.execute(cancelRun.ctx);
    await flush();
    cancelRun.click(cancelRun.buttonIds()[1] ?? '', OWNER_USER_ID);
    await pendingCancel;
    expect((await store.findByName('Contraband', 'Tower.One'))?.aliases).toEqual(['Roof']);
  });

  it('/teleportremove requires owner confirmation, displays correct X/Y/Z, and updates autocomplete immediately', async () => {
    const store = new MemoryTeleportStore();
    const service = new TeleportService({ store, now: () => FIXED_NOW });
    await store.create(
      {
        map: 'Grad',
        name: 'Castle Wall',
        aliases: ['Wall'],
        coordinates: { x: 11.5, y: 22.5, z: 33.5 },
      },
      FIXED_NOW,
    );

    const cmd = createTeleportRemoveCommand(service);

    // Timeout leaves record intact
    const timeoutRun = makeCommandContext({
      strings: { map: 'Grad', name: 'castle wall' },
    });
    const pendingTimeout = cmd.execute(timeoutRun.ctx);
    await flush();
    timeoutRun.collector.emit('end');
    await pendingTimeout;
    expect(await store.findByName('Grad', 'Castle Wall')).not.toBeNull();

    // Intruder click ignored, owner confirm deletes and prints accurate Z (regression for legacy Z=y typo)
    const removeRun = makeCommandContext({
      strings: { map: 'Grad', name: 'castle wall' },
    });
    const pendingRemove = cmd.execute(removeRun.ctx);
    await flush();
    const [yesId] = removeRun.buttonIds();
    const intruder = removeRun.click(yesId ?? '', OTHER_USER_ID);
    expect(intruder.update).not.toHaveBeenCalled();

    removeRun.click(yesId ?? '', OWNER_USER_ID);
    await pendingRemove;

    expect(removeRun.replies[0]).toContain('Deleted teleport location');
    expect(removeRun.replies[0]).toContain('X=11.5, Y=22.5, Z=33.5');
    expect(await store.findByName('Grad', 'Castle Wall')).toBeNull();
    // Autocomplete does not go stale or crash when 0 maps remain
    expect(await cmd.autocomplete?.(makeAutocompleteContext('map', ''))).toEqual([]);
  });
});
