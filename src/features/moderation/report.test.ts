import { describe, expect, it } from 'vitest';
import type { PersistedPunishment } from './types.js';
import {
  MAX_EMBED_FIELD_VALUE,
  buildPunishmentReport,
  escapeDiscordText,
  formatDuration,
} from './report.js';

const PLAYER_ID = '8DB047B901A3A6D0';
const PLAYFAB_ADMIN = 'A1B2C3D4E5F60718';
const DISCORD_ADMIN = '100000000000000001';

function makePunishment(overrides: Partial<PersistedPunishment> = {}): PersistedPunishment {
  return {
    playFabId: PLAYER_ID,
    playerName: 'Bob',
    platformIds: [],
    serverId: 'eu_1',
    serverName: 'EU #1',
    type: 'ban',
    durationMinutes: 60,
    reason: 'RDM',
    admin: {
      source: 'discord',
      name: 'Admin Alice',
      discordId: DISCORD_ADMIN,
      playFabId: PLAYFAB_ADMIN,
    },
    date: new Date('2026-12-14T12:00:00.000Z'),
    idempotencyKey: 'key-1',
    ...overrides,
  };
}

describe('escapeDiscordText', () => {
  it('escapes markdown and neutralizes @everyone, @here, and mention tokens', () => {
    const escaped = escapeDiscordText(
      '**bold** _italic_ `code` [x](https://e.test) @everyone @here <@123> <@!456> <@&789> <#999>',
    );
    expect(escaped).not.toContain('**bold**');
    expect(escaped).toContain('\\*\\*bold\\*\\*');
    expect(escaped).toContain('@\u200beveryone');
    expect(escaped).toContain('@\u200bhere');
    expect(escaped).toContain('<@\u200b123>');
    expect(escaped).toContain('<@!\u200b456>');
    expect(escaped).toContain('<@&\u200b789>');
    expect(escaped).toContain('<#\u200b999>');
    expect(escaped).not.toMatch(/<@!?\d+>/);
  });

  it('neutralizes masked links, headings and list markers in player-controlled text', () => {
    const link = escapeDiscordText('[free nitro](https://evil.example)');
    expect(link).not.toMatch(/(^|[^\\])\[[^\]]*\]\(/);
    expect(link).toContain('\\[free nitro');
    expect(link).toContain(']\\(');
    expect(escapeDiscordText('# big')).toBe('\\# big');
    expect(escapeDiscordText('- item')).toBe('\\- item');
  });
});

describe('formatDuration', () => {
  it('labels permanent, timed, and untimed durations', () => {
    expect(formatDuration('ban', 0)).toBe('Permanent');
    expect(formatDuration('ban', undefined)).toBe('Unknown');
    expect(formatDuration('ban', 1)).toBe('1 minute');
    expect(formatDuration('ban', 60)).toBe('60 minutes');
    expect(formatDuration('kick', null)).toBe('Not applicable');
    expect(formatDuration('mute', 0)).toBe('Permanent');
  });
});

describe('buildPunishmentReport', () => {
  it('builds a Discord-safe embed with markdown/mention escaping and no mention parsing', () => {
    const payload = buildPunishmentReport({
      punishment: makePunishment({
        playerName: '**Bob** <@123>',
        reason: '_RDM_ @everyone <@&456>',
        admin: {
          source: 'discord',
          name: 'Alice *mod*',
          discordId: DISCORD_ADMIN,
          playFabId: PLAYFAB_ADMIN,
        },
      }),
      history: [],
    });
    expect(payload.allowed_mentions).toEqual({ parse: [] });
    expect(payload.files).toBeUndefined();
    expect(payload.embeds).toHaveLength(1);
    const embed = payload.embeds[0];
    expect(embed?.timestamp).toBe('2026-12-14T12:00:00.000Z');
    expect(embed?.title).toBe('Punishment BAN');
    expect(embed?.fields.find((f) => f.name === 'Target')?.value).toContain('\\*\\*Bob\\*\\*');
    expect(embed?.fields.find((f) => f.name === 'Target')?.value).toContain('<@\u200b123>');
    const reason = embed?.fields.find((f) => f.name === 'Reason')?.value ?? '';
    expect(reason).toContain('\\_RDM\\_');
    expect(reason).toContain('@\u200beveryone');
    expect(reason).not.toContain('@everyone');
    const admin = embed?.fields.find((f) => f.name === 'Admin')?.value ?? '';
    expect(admin).toContain('Alice \\*mod\\* (discord)');
    expect(admin).toContain(DISCORD_ADMIN);
    expect(admin).toContain(PLAYFAB_ADMIN);
    expect(embed?.fields.find((f) => f.name === 'Source')?.value).toBe('discord');
    expect(embed?.fields.find((f) => f.name === 'Server')?.value).toBe('EU #1 (eu\\_1)');
    expect(embed?.fields.find((f) => f.name === 'Timestamp')?.value).toBe(
      '2026-12-14T12:00:00.000Z',
    );
  });

  it('escapes server IDs consistently in embeds and attached history files', () => {
    const payload = buildPunishmentReport({
      punishment: makePunishment({
        serverId: 'eu_*1* @everyone',
        serverName: '**EU**',
        durationMinutes: 0,
      }),
      history: [
        makePunishment({
          serverId: 'old_<@456>',
          serverName: 'Old',
          reason: `${'y'.repeat(1200)}`,
        }),
      ],
    });
    const serverValue =
      payload.embeds[0]?.fields.find((field) => field.name === 'Server')?.value ?? '';
    expect(serverValue).toContain('\\*\\*EU\\*\\*');
    expect(serverValue).toContain('eu');
    expect(serverValue).toContain('@\u200beveryone');
    expect(serverValue).not.toContain('@everyone');
    expect(payload.files).toHaveLength(1);
    const fileText = payload.files?.[0]?.data.toString('utf8') ?? '';
    expect(fileText).toContain('<@\u200b456>');
    expect(fileText).not.toContain('<@456>');
  });

  it('keeps short history inline and title permanent bans', () => {
    const current = makePunishment({ durationMinutes: 0, type: 'ban' });
    const prior = makePunishment({
      type: 'mute',
      durationMinutes: 15,
      date: new Date('2026-12-13T12:00:00.000Z'),
      reason: 'Spam',
    });
    const payload = buildPunishmentReport({ punishment: current, history: [current, prior] });
    expect(payload.files).toBeUndefined();
    const embed = payload.embeds[0];
    expect(embed?.title).toBe('Punishment BAN (Permanent)');
    expect(embed?.color).toBe(0xed4245);
    const historyValue = embed?.fields.find((f) => f.name === 'History')?.value ?? '';
    expect(historyValue).toContain('2026-12-14T12:00:00.000Z');
    expect(historyValue).toContain('2026-12-13T12:00:00.000Z');
    expect(historyValue).toContain('Spam');
  });

  it('attaches a full markdown history file when history exceeds entry or 1024-char limits', () => {
    const current = makePunishment({ reason: 'current' });
    const many: PersistedPunishment[] = Array.from({ length: 12 }, (_, index) =>
      makePunishment({
        reason: `entry-${index}`,
        date: new Date(Date.UTC(2026, 11, 14, 12, 0, index)),
      }),
    );
    const payload = buildPunishmentReport({
      punishment: current,
      history: many,
      historyTotal: 42,
    });
    expect(payload.allowed_mentions).toEqual({ parse: [] });
    expect(payload.files).toHaveLength(1);
    const file = payload.files?.[0];
    expect(file?.name).toBe(`history-${PLAYER_ID}.md`);
    expect(file?.contentType).toBe('text/markdown');
    const fileText = file?.data.toString('utf8') ?? '';
    for (let index = 0; index < 12; index += 1) {
      expect(fileText).toContain(`entry-${index}`);
    }
    expect(fileText).toContain('Total entries: 12');
    const historyField = payload.embeds[0]?.fields.find((f) => f.name === 'History')?.value ?? '';
    expect(historyField.length).toBeLessThanOrEqual(MAX_EMBED_FIELD_VALUE);
    expect(historyField).toContain('12 entries');
    expect(historyField).toContain('of 42 total');
    expect(historyField).toContain(`history-${PLAYER_ID}.md`);

    // 3 long entries exceed 1024 chars without exceeding the entry count threshold.
    const longEntries = Array.from({ length: 3 }, (_, index) =>
      makePunishment({ reason: `${'x'.repeat(400)}-${index}` }),
    );
    const longPayload = buildPunishmentReport({ punishment: current, history: longEntries });
    expect(longPayload.files).toHaveLength(1);
    const longField = longPayload.embeds[0]?.fields.find((f) => f.name === 'History')?.value ?? '';
    expect(longField.length).toBeLessThanOrEqual(MAX_EMBED_FIELD_VALUE);
    expect(longPayload.files?.[0]?.data.toString('utf8')).toContain('x'.repeat(400));
  });
});
