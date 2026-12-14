import { EventEmitter } from 'node:events';
import { pino } from 'pino';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { installProcessHandlers, type ShutdownHandler } from './index.js';

afterEach(() => vi.useRealTimers());

function setup(shutdownHandlers: ShutdownHandler[] = [], closeLogger = vi.fn(async () => {})) {
  const host = Object.assign(new EventEmitter(), { exit: vi.fn<(code: number) => void>() });
  const lines: string[] = [];
  const logger = pino({ name: 'test' }, { write: (line) => lines.push(line) });
  const emergency = vi.fn();
  const handlers = installProcessHandlers({
    host,
    logger,
    closeLogger,
    shutdownHandlers,
    timeoutMs: 100,
    emergency,
  });
  return { host, lines, closeLogger, emergency, ...handlers };
}

describe('process lifecycle', () => {
  it.each(['SIGINT', 'SIGTERM'])(
    'cleans up and closes logs exactly once for repeated %s',
    async (signal) => {
      const order: string[] = [];
      const state = setup(
        [
          {
            name: 'service',
            stop: () => {
              order.push('service');
            },
          },
        ],
        vi.fn(() => {
          order.push('logs');
          return Promise.resolve();
        }),
      );
      state.host.emit(signal);
      state.host.emit(signal);
      await state.shutdown('again');
      expect(order).toEqual(['service', 'logs']);
      expect(state.host.exit).toHaveBeenCalledExactlyOnceWith(0);
      expect(state.closeLogger).toHaveBeenCalledOnce();
      expect(state.host.eventNames()).toEqual([]);
    },
  );

  it('attempts all cleanup handlers even when one throws and exits nonzero', async () => {
    const working = vi.fn();
    const state = setup([
      {
        name: 'broken',
        stop: () => {
          throw new Error('cleanup failed');
        },
      },
      { name: 'working', stop: working },
    ]);
    await state.shutdown('test');
    expect(working).toHaveBeenCalledOnce();
    expect(state.closeLogger).toHaveBeenCalledOnce();
    expect(state.lines.join('')).toContain('cleanup failed');
    expect(state.host.exit).toHaveBeenCalledExactlyOnceWith(1);
  });

  it.each(['unhandledRejection', 'uncaughtException'])(
    'logs %s and upgrades an in-flight shutdown to failure',
    async (event) => {
      const state = setup();
      state.host.emit('SIGTERM');
      state.host.emit(event, new Error('fatal test failure'));
      await state.shutdown('again');
      expect(state.lines.join('')).toContain('fatal test failure');
      expect(state.lines.join('')).toContain(event);
      expect(state.host.exit).toHaveBeenCalledExactlyOnceWith(1);
    },
  );

  it('logs warnings without stopping and preserves beforeExit failure codes', async () => {
    const state = setup();
    state.host.emit('warning', new Error('recoverable warning'));
    expect(state.lines.join('')).toContain('recoverable warning');
    expect(state.host.exit).not.toHaveBeenCalled();
    expect(state.closeLogger).not.toHaveBeenCalled();
    state.host.emit('beforeExit', 7);
    await state.shutdown('again');
    expect(state.host.exit).toHaveBeenCalledExactlyOnceWith(7);
  });

  it('forces a failure exit when cleanup hangs without blocking other cleanup', async () => {
    vi.useFakeTimers();
    const working = vi.fn();
    const state = setup([
      { name: 'hanging', stop: () => new Promise<void>(() => {}) },
      { name: 'working', stop: working },
    ]);
    void state.shutdown('test');
    await vi.advanceTimersByTimeAsync(101);
    expect(working).toHaveBeenCalledOnce();
    expect(state.emergency).toHaveBeenCalledWith('Shutdown timed out after 100ms');
    expect(state.host.exit).toHaveBeenCalledExactlyOnceWith(1);
  });

  it('also bounds a hanging logger close', async () => {
    vi.useFakeTimers();
    const state = setup(
      [],
      vi.fn(() => new Promise<void>(() => {})),
    );
    void state.shutdown('test');
    await vi.advanceTimersByTimeAsync(101);
    expect(state.host.exit).toHaveBeenCalledExactlyOnceWith(1);
  });

  it('falls back to stderr when closing logs fails', async () => {
    const error = new Error('disk failure');
    const state = setup(
      [],
      vi.fn(() => Promise.reject(error)),
    );
    await state.shutdown('test');
    expect(state.emergency).toHaveBeenCalledWith('Failed to complete shutdown', error);
    expect(state.host.exit).toHaveBeenCalledExactlyOnceWith(1);
  });

  it('removes only its own process listeners', () => {
    const state = setup();
    const otherListener = vi.fn();
    state.host.on('SIGTERM', otherListener);
    state.dispose();
    state.host.emit('SIGTERM');
    expect(otherListener).toHaveBeenCalledOnce();
    expect(state.host.exit).not.toHaveBeenCalled();
  });
});
