import type { Logger } from 'pino';
import { describe, expect, it, vi } from 'vitest';
import { ThrottledSay, sanitizeSayMessage, type SaySender } from './say.js';

function makeSender(responder: SaySender['send'] = () => Promise.resolve('OK')) {
  const send = vi.fn(responder);
  return { sender: { send }, send };
}

describe('sanitizeSayMessage', () => {
  it('removes control characters/newlines and collapses whitespace', () => {
    expect(sanitizeSayMessage('  hello\nworld\t!\u0000 ')).toBe('hello world !');
    expect(sanitizeSayMessage('\r\n \t\u0000')).toBe('');
  });

  it('truncates to a code-point limit and adds an ellipsis', () => {
    expect(sanitizeSayMessage('abcdefghij', 5)).toBe('abcd…');
    expect(sanitizeSayMessage('abcdefghij', 10)).toBe('abcdefghij');
    expect(sanitizeSayMessage('😀😀😀😀😀', 3)).toBe('😀😀…');
    expect(Array.from(sanitizeSayMessage('😀😀😀😀😀', 3))).toHaveLength(3);
    expect(sanitizeSayMessage('abcdef', 1)).toBe('…');
  });

  it('rejects invalid max lengths', () => {
    expect(() => sanitizeSayMessage('hi', 0)).toThrow(RangeError);
    expect(() => sanitizeSayMessage('hi', 1.5)).toThrow(RangeError);
  });
});

describe('ThrottledSay', () => {
  it('sends sanitized and truncated say commands', async () => {
    const { sender, send } = makeSender();
    let now = 0;
    const say = new ThrottledSay(sender, {
      maxLength: 8,
      burst: 5,
      refillIntervalMs: 1000,
      now: () => now,
    });

    const result = await say.say('eu_1', 'hello\nworld this is long');
    expect(result).toEqual({
      sent: true,
      message: 'hello w…',
      command: 'say hello w…',
    });
    expect(send).toHaveBeenCalledWith('eu_1', 'say hello w…');
    now += 1;
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('drops blank messages without consuming a token or sending', async () => {
    const { sender, send } = makeSender();
    const say = new ThrottledSay(sender);
    const result = await say.say('eu_1', ' \n\t\0 ');
    expect(result).toMatchObject({ sent: false, message: '', reason: 'empty' });
    expect(send).not.toHaveBeenCalled();
  });

  it('throttles each server independently with a token bucket', async () => {
    const { sender, send } = makeSender();
    let now = 0;
    const say = new ThrottledSay(sender, {
      burst: 2,
      refillIntervalMs: 1000,
      now: () => now,
    });

    await expect(say.say('eu_1', 'one')).resolves.toMatchObject({ sent: true });
    await expect(say.say('eu_1', 'two')).resolves.toMatchObject({ sent: true });
    await expect(say.say('eu_1', 'three')).resolves.toMatchObject({
      sent: false,
      reason: 'throttled',
    });
    // Another server has its own bucket.
    await expect(say.say('na_1', 'other server')).resolves.toMatchObject({ sent: true });
    expect(send).toHaveBeenCalledTimes(3);

    now += 999;
    await expect(say.say('eu_1', 'still early')).resolves.toMatchObject({
      sent: false,
      reason: 'throttled',
    });
    now += 1;
    await expect(say.say('eu_1', 'refilled')).resolves.toMatchObject({ sent: true });
    expect(send).toHaveBeenCalledTimes(4);
    expect(send).toHaveBeenLastCalledWith('eu_1', 'say refilled');
  });

  it('contains send failures and returns a typed failure result', async () => {
    const send = vi.fn((serverId: string, command: string) => {
      if (serverId === 'bad') {
        return Promise.reject(new Error(`rcon down (${command})`));
      }
      return Promise.resolve('OK');
    });
    const logger = { error: vi.fn() };
    const say = new ThrottledSay(
      { send },
      {
        burst: 5,
        refillIntervalMs: 1000,
        now: () => 0,
        // pino logger shape is not required for this test
        logger: logger as unknown as Logger,
      },
    );

    const failed = await say.say('bad', 'hello');
    expect(failed).toMatchObject({ sent: false, reason: 'send_failed', message: 'hello' });
    expect(failed.error?.message).toBe('rcon down (say hello)');
    expect(logger.error).toHaveBeenCalledTimes(1);

    await expect(say.say('good', 'ok')).resolves.toMatchObject({ sent: true });
  });

  it('validates throttle options up front', () => {
    const { sender } = makeSender();
    expect(() => new ThrottledSay(sender, { burst: 0 })).toThrow(RangeError);
    expect(() => new ThrottledSay(sender, { refillIntervalMs: 0 })).toThrow(RangeError);
    expect(() => new ThrottledSay(sender, { maxLength: 0 })).toThrow(RangeError);
  });

  it.each([
    'Unknown command',
    '  unknown command: say\r\n\0\0',
    'Invalid command',
    'Not connected',
    'Not authenticated',
    'Permission denied',
    'Access denied',
    'Error: command rejected',
    'Failed to execute command',
    'Unauthorized',
  ])('reports a resolved RCON rejection as a send failure: %s', async (response) => {
    const { sender, send } = makeSender(() => Promise.resolve(response));
    const logger = { error: vi.fn() };
    const say = new ThrottledSay(sender, { logger: logger as unknown as Logger });
    const result = await say.say('eu_1', 'hello');
    expect(result).toMatchObject({
      sent: false,
      reason: 'send_failed',
      message: 'hello',
      command: 'say hello',
    });
    expect(result.error).toBeInstanceOf(Error);
    expect(result.error?.message).toContain('RCON rejected say');
    expect(logger.error).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it.each([
    '',
    '\r\n\0',
    'OK',
    'Command processed successfully',
    'Message sent: error reported by player',
  ])('preserves successful or empty acknowledgements: %s', async (response) => {
    const { sender } = makeSender(() => Promise.resolve(response));
    await expect(new ThrottledSay(sender).say('eu_1', 'hello')).resolves.toMatchObject({
      sent: true,
      command: 'say hello',
    });
  });

  it('keeps failed attempts throttled without affecting other servers or replaying', async () => {
    let now = 0;
    const { sender, send } = makeSender((serverId) =>
      Promise.resolve(serverId === 'eu_1' ? 'Unknown command' : 'OK'),
    );
    const say = new ThrottledSay(sender, { burst: 1, now: () => now });
    await expect(say.say('eu_1', 'hello')).resolves.toMatchObject({ reason: 'send_failed' });
    await expect(say.say('eu_1', 'hello')).resolves.toMatchObject({ reason: 'throttled' });
    await expect(say.say('na_1', 'hello')).resolves.toMatchObject({ sent: true });
    now += 1000;
    await expect(say.say('eu_1', 'new message')).resolves.toMatchObject({ reason: 'send_failed' });
    expect(send.mock.calls).toEqual([
      ['eu_1', 'say hello'],
      ['na_1', 'say hello'],
      ['eu_1', 'say new message'],
    ]);
  });
});
