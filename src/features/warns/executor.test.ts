import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRconWarnExecutor, type WarnExecutorOptions } from './executor.js';
import type { WarnAction } from './types.js';

const action: WarnAction = {
  eventId: 'event',
  playerId: '8DB047B901A3A6D0',
  playerName: 'Player',
  serverId: 'eu_1',
  admin: { source: 'discord', name: 'Admin', discordId: '100000000000000001' },
  count: 1,
  action: 'ban',
  durationMinutes: 0,
  message: 'warning',
  reason: 'reason; quit|\n"command"\\',
};
function ports() {
  const send = vi
    .fn<WarnExecutorOptions['manager']['send']>()
    .mockResolvedValue('Command processed successfully');
  const recordPunishment = vi
    .fn<WarnExecutorOptions['punishments']['recordPunishment']>()
    .mockResolvedValue({} as never);
  const registerExpectedEcho = vi.fn<WarnExecutorOptions['punishments']['registerExpectedEcho']>();
  const execute = createRconWarnExecutor({
    manager: { send },
    punishments: { recordPunishment, registerExpectedEcho },
    servers: [
      { id: 'eu_1', ignoreGlobalPunishments: false },
      { id: 'na_1', ignoreGlobalPunishments: false },
      { id: 'private', ignoreGlobalPunishments: true },
    ],
    timeoutMs: 20,
  });
  return { execute, send, recordPunishment, registerExpectedEcho };
}
afterEach(() => vi.useRealTimers());
describe('warning escalation RCON adapter', () => {
  it('keeps permanent zero, sanitizes command text, checks responses, and audits success', async () => {
    const { execute, send, recordPunishment } = ports();
    expect(await execute(action)).toMatchObject({ success: true });
    expect(send).toHaveBeenCalledWith('eu_1', 'ban 8DB047B901A3A6D0 0 reason quit command');
    expect(recordPunishment).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'ban',
        durationMinutes: 0,
        admin: action.admin,
        idempotencyKey: 'warn:event:eu_1:ban',
      }),
    );
  });
  it.each(['', 'error: denied', 'failed but processed successfully', 'unrecognized response'])(
    'rejects unchecked response %s without logging success',
    async (reply) => {
      const { execute, send, recordPunishment } = ports();
      send.mockResolvedValue(reply);
      expect((await execute(action)).success).toBe(false);
      expect(recordPunishment).not.toHaveBeenCalled();
    },
  );
  it('fans global escalation out independently and skips opted-out servers', async () => {
    const { execute, send, recordPunishment } = ports();
    send.mockImplementation((serverId) =>
      serverId === 'eu_1' ? Promise.reject(new Error('down')) : Promise.resolve('succeeded'),
    );
    expect((await execute({ ...action, action: 'globalmute', durationMinutes: 5 })).success).toBe(
      false,
    );
    expect(send.mock.calls).toEqual([
      ['eu_1', 'mute 8DB047B901A3A6D0 5'],
      ['na_1', 'mute 8DB047B901A3A6D0 5'],
      ['na_1', 'say warning'],
    ]);
    expect(recordPunishment).toHaveBeenCalledTimes(1);
    expect(recordPunishment).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'globalmute', serverId: 'GLOBAL' }),
    );
  });
  it('bounds a hung server and still dispatches the other server', async () => {
    vi.useFakeTimers();
    const { execute, send, recordPunishment } = ports();
    send.mockImplementation((serverId) =>
      serverId === 'eu_1' ? new Promise(() => {}) : Promise.resolve('succeeded'),
    );
    const pending = execute({ ...action, action: 'globalban' });
    await vi.advanceTimersByTimeAsync(20);
    expect((await pending).success).toBe(false);
    expect(recordPunishment).toHaveBeenCalledTimes(1);
  });
  it('messages have no punishment duration and malformed durations never reach RCON', async () => {
    const { execute, send, recordPunishment } = ports();
    expect(
      (
        await execute({
          ...action,
          action: 'message',
          durationMinutes: undefined,
          message: 'hello;\nbye',
        })
      ).success,
    ).toBe(true);
    expect(send).toHaveBeenCalledWith('eu_1', 'say hello bye');
    expect(recordPunishment).not.toHaveBeenCalled();
    send.mockClear();
    await expect(execute({ ...action, durationMinutes: -1 })).rejects.toThrow();
    expect(send).not.toHaveBeenCalled();
  });

  it.each(['', 'hello world', 'Command processed successfully\0'])(
    'accepts the Mordhau say acknowledgement %j',
    async (reply) => {
      const { execute, send } = ports();
      send.mockResolvedValue(reply);
      expect(
        await execute({ ...action, action: 'message', durationMinutes: undefined }),
      ).toMatchObject({ success: true });
    },
  );
  it.each(['Error: denied', 'Not authenticated', 'Unknown command say', 'Permission denied'])(
    'rejects the say failure %j',
    async (reply) => {
      const { execute, send } = ports();
      send.mockResolvedValue(reply);
      expect(
        await execute({ ...action, action: 'message', durationMinutes: undefined }),
      ).toMatchObject({ success: false });
    },
  );
  it('reports message failure separately after applying a punishment', async () => {
    const { execute, send } = ports();
    send.mockResolvedValueOnce('succeeded').mockResolvedValueOnce('error: say denied');
    expect(await execute(action)).toMatchObject({
      success: true,
      applied: ['eu_1'],
      messageFailed: ['eu_1'],
    });
  });
  it('uses each server command timeout instead of a fixed timeout', async () => {
    vi.useFakeTimers();
    const { recordPunishment, registerExpectedEcho } = ports();
    const send = vi
      .fn<WarnExecutorOptions['manager']['send']>()
      .mockImplementation(() => new Promise(() => {}));
    const execute = createRconWarnExecutor({
      manager: { send },
      punishments: { recordPunishment, registerExpectedEcho },
      servers: [{ id: 'eu_1', ignoreGlobalPunishments: false, rcon: { commandTimeoutMs: 75 } }],
    });
    const settled = vi.fn();
    const pending = execute(action).then((result) => {
      settled();
      return result;
    });
    await vi.advanceTimersByTimeAsync(74);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(await pending).toMatchObject({ success: false, failed: ['eu_1'] });
  });
});
