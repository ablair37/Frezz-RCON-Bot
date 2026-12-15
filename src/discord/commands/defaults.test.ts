import { EventEmitter } from 'node:events';
import { pino } from 'pino';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MemoryWhitelistStore,
  WhitelistService,
  setDefaultWhitelistService,
} from '../../features/whitelist/index.js';
import { commands } from './index.js';
import { CommandRegistry } from './registry.js';
import { setDefaultKillstreaksSource } from './killstreaks.js';
import type { CommandContext } from './types.js';

afterEach(() => {
  setDefaultKillstreaksSource(undefined);
  setDefaultWhitelistService(undefined);
});
function context(): CommandContext {
  return {
    interaction: {
      options: { getString: () => 'list', getBoolean: () => null },
    } as unknown as CommandContext['interaction'],
    config: {} as CommandContext['config'],
    server: { id: 'eu', name: 'Europe' } as CommandContext['server'],
    logger: pino({ level: 'silent' }),
    reply: vi.fn().mockResolvedValue(undefined),
  };
}
describe('default Discord feature registrations', () => {
  it('registers public killstreaks and restricted ephemeral whitelist with server options', () => {
    const registry = new CommandRegistry(commands);
    expect(registry.get('killstreaks')).toMatchObject({ access: 'public', serverOption: true });
    expect(registry.get('whitelist')).toMatchObject({
      visibility: 'ephemeral',
      serverOption: true,
    });
    expect(registry.get('whitelist')?.access ?? 'restricted').toBe('restricted');
  });
  it('resolves the live tracker after registration and clears it on teardown', async () => {
    const command = new CommandRegistry(commands).get('killstreaks')!;
    const ctx = context();
    await command.execute(ctx);
    expect(ctx.reply).toHaveBeenLastCalledWith('Killstreak tracking is not available.');
    const getServerSnapshot = vi.fn().mockReturnValue(null);
    setDefaultKillstreaksSource({ getServerSnapshot, getAllSnapshots: () => [] });
    await command.execute(ctx);
    expect(getServerSnapshot).toHaveBeenCalledWith('eu');
    setDefaultKillstreaksSource(undefined);
    await command.execute(ctx);
    expect(ctx.reply).toHaveBeenLastCalledWith('Killstreak tracking is not available.');
  });
  it('uses the shared whitelist service instead of creating a separate stateful service', async () => {
    const events = new EventEmitter();
    const service = new WhitelistService({
      store: new MemoryWhitelistStore(),
      servers: [{ id: 'eu' }],
      manager: {
        send: () => Promise.resolve('OK'),
        getOnlinePlayers: () => [],
        isLiveAdmin: () => false,
        on: (event, listener) => events.on(event, listener),
        off: (event, listener) => events.off(event, listener),
      },
    });
    await service.addPlayer('eu', 'AABBCCDDEEFF0011');
    const ctx = context();
    const command = new CommandRegistry(commands).get('whitelist')!;
    await command.execute(ctx);
    expect(ctx.reply).toHaveBeenLastCalledWith('Whitelist management is not available.');
    setDefaultWhitelistService(service);
    await command.execute(ctx);
    expect(ctx.reply).toHaveBeenLastCalledWith(expect.stringContaining('AABBCCDDEEFF0011'));
    setDefaultWhitelistService(undefined);
    await command.execute(ctx);
    expect(ctx.reply).toHaveBeenLastCalledWith('Whitelist management is not available.');
  });
});
