import { EventEmitter } from 'node:events';
import { pino } from 'pino';
import { afterEach, describe, expect, it } from 'vitest';
import type { CommandContext } from '../../discord/commands/index.js';
import type { OnlinePlayer, ServerLiveState } from '../../servers/index.js';
import {
  ANNOUNCEMENTS_ACTION_OPTION,
  ANNOUNCEMENTS_COMMAND_NAME,
  ANNOUNCEMENTS_INDEX_OPTION,
  ANNOUNCEMENTS_MESSAGE_OPTION,
  ANNOUNCEMENTS_TO_OPTION,
  AnnouncementService,
  InMemoryAnnouncementStore,
  MAX_ANNOUNCEMENT_LENGTH,
  createAnnouncementsCommand,
  setDefaultAnnouncementsService,
  type AnnouncementServerConfig,
  type AnnouncementsManagerLike,
} from './index.js';

const EU = 'eu_1';

class FakeManager extends EventEmitter implements AnnouncementsManagerLike {
  getServerState(): ServerLiveState | undefined {
    return undefined;
  }
  getOnlinePlayers(): OnlinePlayer[] {
    return [];
  }
  send(): Promise<string> {
    return Promise.resolve('OK');
  }
}

function makeHarness(servers?: AnnouncementServerConfig[]) {
  const store = new InMemoryAnnouncementStore();
  const service = new AnnouncementService({
    servers: servers ?? [
      {
        id: EU,
        name: 'EU #1',
        announcements: {
          enabled: true,
          intervalMinutes: 10,
          order: 'sequential',
          messages: ['Welcome!', 'Join Discord'],
          sendWhenEmpty: false,
        },
      },
    ],
    manager: new FakeManager(),
    store,
    logger: pino({ level: 'silent' }),
  });
  return { store, service, command: createAnnouncementsCommand(service) };
}

interface FakeCtxOpts {
  action: string;
  message?: string;
  index?: number;
  to?: number;
  server?: { id: string; name: string } | undefined;
}

function makeContext(opts: FakeCtxOpts): { ctx: CommandContext; replies: string[] } {
  const replies: string[] = [];
  const interaction = {
    user: { id: '100000000000000099', username: 'Owner' },
    options: {
      getString(name: string): string | null {
        if (name === ANNOUNCEMENTS_ACTION_OPTION) return opts.action;
        if (name === ANNOUNCEMENTS_MESSAGE_OPTION) return opts.message ?? null;
        return null;
      },
      getInteger(name: string): number | null {
        if (name === ANNOUNCEMENTS_INDEX_OPTION) return opts.index ?? null;
        if (name === ANNOUNCEMENTS_TO_OPTION) return opts.to ?? null;
        return null;
      },
    },
  };
  const ctx: CommandContext = {
    interaction: interaction as unknown as CommandContext['interaction'],
    config: {} as CommandContext['config'],
    logger: pino({ level: 'silent' }),
    server: (opts.server === undefined
      ? { id: EU, name: 'EU #1' }
      : opts.server) as CommandContext['server'],
    reply: (payload) => {
      replies.push(typeof payload === 'string' ? payload : (payload.content ?? ''));
      return Promise.resolve();
    },
  };
  return { ctx, replies };
}

describe('/announcements slash command', () => {
  afterEach(() => {
    setDefaultAnnouncementsService(undefined);
  });

  it('declares server option, ephemeral visibility, and restricted access', () => {
    const { command } = makeHarness();
    expect(command.data.name).toBe(ANNOUNCEMENTS_COMMAND_NAME);
    expect(command.serverOption).toBe(true);
    expect(command.visibility).toBe('ephemeral');
    expect(command.access ?? 'restricted').toBe('restricted');
  });

  it('lists, adds, reorders, and removes messages per server live', async () => {
    const { command, service } = makeHarness();
    await service.start();

    const list1 = makeContext({ action: 'list' });
    await command.execute(list1.ctx);
    expect(list1.replies[0]).toContain('1. Welcome!');
    expect(list1.replies[0]).toContain('2. Join Discord');

    const add = makeContext({ action: 'add', message: 'Be respectful*' });
    await command.execute(add.ctx);
    expect(add.replies[0]).toContain('Added announcement #3');
    expect(add.replies[0]).toContain('Be respectful\\*');

    const reorder = makeContext({ action: 'reorder', index: 3, to: 1 });
    await command.execute(reorder.ctx);
    expect(reorder.replies[0]).toContain('Moved announcement #3 to #1');
    expect(await service.listMessages(EU)).toEqual(['Be respectful*', 'Welcome!', 'Join Discord']);

    const remove = makeContext({ action: 'remove', index: 2 });
    await command.execute(remove.ctx);
    expect(remove.replies[0]).toContain('Removed announcement #2');
    expect(await service.listMessages(EU)).toEqual(['Be respectful*', 'Join Discord']);

    await service.stop();
  });

  it('rejects over-length messages, unsupported-only characters, and invalid indices clearly', async () => {
    const { command, service } = makeHarness();
    await service.start();

    const tooLong = makeContext({
      action: 'add',
      message: 'a'.repeat(MAX_ANNOUNCEMENT_LENGTH + 1),
    });
    await command.execute(tooLong.ctx);
    expect(tooLong.replies[0]).toContain(`${MAX_ANNOUNCEMENT_LENGTH}`);
    expect(await service.listMessages(EU)).toEqual(['Welcome!', 'Join Discord']);

    const emptyAfterSanitize = makeContext({ action: 'add', message: ';|"\\' });
    await command.execute(emptyAfterSanitize.ctx);
    expect(emptyAfterSanitize.replies[0]).toContain('cannot be empty');

    const badRemove = makeContext({ action: 'remove', index: 99 });
    await command.execute(badRemove.ctx);
    expect(badRemove.replies[0]).toContain('between 1 and 2');

    const missingTo = makeContext({ action: 'reorder', index: 1 });
    await command.execute(missingTo.ctx);
    expect(missingTo.replies[0]).toContain('Both `index` and `to`');

    await service.stop();
  });

  it('uses the default service setter cleanly', async () => {
    const command = createAnnouncementsCommand();
    const unavailable = makeContext({ action: 'list' });
    await command.execute(unavailable.ctx);
    expect(unavailable.replies[0]).toBe('Announcements management is not available.');

    const { service } = makeHarness();
    await service.start();
    setDefaultAnnouncementsService(service);
    const available = makeContext({ action: 'list' });
    await command.execute(available.ctx);
    expect(available.replies[0]).toContain('1. Welcome!');
    await service.stop();
  });
});
