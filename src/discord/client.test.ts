import { pino } from 'pino';
import { afterEach, describe, expect, it } from 'vitest';
import type { AppConfig } from '../config/index.js';
import { createDiscordBot } from './client.js';
import {
  getDefaultModerationAuditSink,
  setDefaultModerationAuditSink,
} from './commands/moderation/index.js';
import { getDefaultRconAuditSink, setDefaultRconAuditSink } from './commands/owner/index.js';

// Never logs in: creating the bot only builds the client and wires defaults.
const config = {
  env: { DISCORD_TOKEN: 'test-token-not-real', DISCORD_APP_ID: '100000000000000009' },
  discord: { guildId: '100000000000000001', roles: [] },
  servers: [],
} as unknown as AppConfig;

afterEach(() => {
  setDefaultModerationAuditSink(undefined);
  setDefaultRconAuditSink(undefined);
});

describe('createDiscordBot', () => {
  it('wires the production audit sinks for /rcon and the moderation commands', async () => {
    expect(getDefaultModerationAuditSink()).toBeUndefined();
    const bot = createDiscordBot({ config, logger: pino({ level: 'silent' }), commands: [] });
    try {
      expect(getDefaultRconAuditSink()).toBeTypeOf('function');
      expect(getDefaultModerationAuditSink()).toBeTypeOf('function');
    } finally {
      await bot.stop();
    }
  });
});
