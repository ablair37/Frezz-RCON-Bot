import { describe, expect, it } from 'vitest';
import { parseBroadcast } from '../../rcon/index.js';
import { CHAT_FIXTURES } from '../../rcon/fixtures/mordhau-lines.js';
import {
  buildChatWebhookPayload,
  escapeDiscordText,
  formatChatChannel,
  formatChatMessage,
  sanitizeChatText,
} from './format.js';

function hasControlChar(value: string): boolean {
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0;
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) {
      return true;
    }
  }
  return false;
}

describe('sanitizeChatText', () => {
  it('strips ANSI, control, newline, and Unicode bidi/zero-width characters', () => {
    const raw = 'hello\t\nworld\u0007\u001b[31mRED\u001b[0m \u202Eevil\u200B\uFEFF  trailing  ';
    expect(sanitizeChatText(raw)).toBe('hello world RED evil trailing');
    expect(sanitizeChatText('   ')).toBe('');
  });
});

describe('escapeDiscordText', () => {
  it('renders masked links and headings literally', () => {
    expect(escapeDiscordText('[free admin](https://evil.example/x) # heading')).toBe(
      '\\[free admin\\]\\(https://evil.example/x\\) \\# heading',
    );
  });
  it('escapes markdown, backslashes, backticks, and neutralizes mentions', () => {
    const raw =
      '**bold** _italic_ ~~strike~~ `code` ||spoiler|| > quote | pipe \\slash ' +
      '@everyone @here <@123> <@&456> <#789>';
    const escaped = escapeDiscordText(raw);

    expect(escaped).not.toContain('@everyone');
    expect(escaped).not.toContain('@here');
    expect(escaped).not.toContain('<@');
    expect(escaped).not.toContain('<#');
    expect(escaped).toContain('\\*\\*bold\\*\\*');
    expect(escaped).toContain('\\_italic\\_');
    expect(escaped).toContain('\\~\\~strike\\~\\~');
    expect(escaped).toContain('\\`code\\`');
    expect(escaped).toContain('\\|\\|spoiler\\|\\|');
    expect(escaped).toContain('\\> quote');
    expect(escaped).toContain('\\| pipe');
    expect(escaped).toContain('\\\\slash');
    expect(escaped).toContain('@\u200Beveryone');
    expect(escaped).toContain('@\u200Bhere');
    expect(hasControlChar(escaped)).toBe(false);
  });

  it('strips control characters before escaping', () => {
    const escaped = escapeDiscordText('line1\r\nline2\t*hi*');
    expect(escaped).toBe('line1 line2 \\*hi\\*');
    expect(hasControlChar(escaped)).toBe(false);
  });
});

describe('formatChatChannel', () => {
  it('maps known Mordhau channels to readable labels', () => {
    expect(formatChatChannel('ALL')).toBe('say');
    expect(formatChatChannel('all')).toBe('say');
    expect(formatChatChannel('TEAM')).toBe('team');
    expect(formatChatChannel('LOCAL')).toBe('local');
    expect(formatChatChannel('SPECTATOR')).toBe('spectator');
    expect(formatChatChannel('ADMIN')).toBe('admin');
    expect(formatChatChannel('GLOBAL')).toBe('global');
  });

  it('falls back to sanitized lowercase for unknown or empty channels', () => {
    expect(formatChatChannel('WHISPER')).toBe('whisper');
    expect(formatChatChannel(' weird\nchannel ')).toBe('weird channel');
    expect(formatChatChannel('   ')).toBe('unknown');
  });
});

describe('formatChatMessage', () => {
  it('tags Admin/Player and includes channel, server name/id, and player name', () => {
    const parsed = parseBroadcast(CHAT_FIXTURES.allSimple);
    if (parsed.type !== 'chat') throw new Error('fixture must parse as chat');

    expect(
      formatChatMessage(parsed, {
        serverId: 'eu_1',
        serverName: "Fred's Fights EU #1",
        isAdmin: false,
      }),
    ).toBe("[Player] [say] Fred's Fights EU \\#1 (eu_1) Alice: hello everyone");

    const team = parseBroadcast(CHAT_FIXTURES.teamChannel);
    if (team.type !== 'chat') throw new Error('fixture must parse as chat');
    expect(
      formatChatMessage(team, {
        serverId: 'na_1',
        serverName: 'NA #1',
        isAdmin: true,
      }),
    ).toBe('[Admin] [team] NA \\#1 (na_1) Alice: flank left!');

    const admin = parseBroadcast(CHAT_FIXTURES.adminChannel);
    if (admin.type !== 'chat') throw new Error('fixture must parse as chat');
    expect(
      formatChatMessage(admin, {
        serverId: 'eu_1',
        serverName: 'EU #1',
        isAdmin: true,
      }),
    ).toContain('[Admin] [admin] EU \\#1 (eu_1) Alice:');
  });

  it('escapes markdown/mentions/control chars end to end from a parsed chat line', () => {
    const parsed = parseBroadcast(CHAT_FIXTURES.nastyNameAndMessage);
    if (parsed.type !== 'chat') throw new Error('fixture must parse as chat');

    const formatted = formatChatMessage(
      {
        ...parsed,
        name: '**@everyone** `x`',
        message: 'hi\t\n@here *bold* `code` <@&789> \u001b[31mred\u001b[0m',
      },
      {
        serverId: 'eu_1',
        serverName: 'EU #1',
        isAdmin: false,
      },
    );

    expect(formatted).toContain('[Player] [say] EU \\#1 (eu_1)');
    expect(formatted).toContain('\\*\\*@\u200Beveryone\\*\\*');
    expect(formatted).toContain('\\`x\\`');
    expect(formatted).toContain('@\u200Bhere');
    expect(formatted).toContain('\\*bold\\*');
    expect(formatted).toContain('\\`code\\`');
    expect(formatted).toContain('<\u200B@\u200B&789\\>');
    expect(formatted).not.toContain('@everyone');
    expect(formatted).not.toContain('@here');
    expect(formatted).not.toContain('<@');
    expect(formatted).not.toContain('<#');
    expect(hasControlChar(formatted)).toBe(false);
  });

  it('handles empty player names and messages safely', () => {
    const formatted = formatChatMessage(
      { name: '', channel: 'ALL', message: '' },
      { serverId: 'eu_1', serverName: 'EU #1', isAdmin: false },
    );
    expect(formatted).toBe('[Player] [say] EU \\#1 (eu_1) Unknown: ');
  });

  it('truncates long messages to the configured content limit with an ellipsis', () => {
    const maxLength = 120;
    const formatted = formatChatMessage(
      {
        name: 'Alice',
        channel: 'ALL',
        message: `${'*hello* '.repeat(50)}@everyone`,
      },
      {
        serverId: 'eu_1',
        serverName: 'EU #1',
        isAdmin: true,
        maxLength,
      },
    );

    expect(formatted.length).toBeLessThanOrEqual(maxLength);
    expect(formatted.endsWith('…')).toBe(true);
    expect(formatted.startsWith('[Admin] [say] EU \\#1 (eu_1) Alice: ')).toBe(true);
    expect(hasControlChar(formatted)).toBe(false);
  });

  it('stays length-safe even when the prefix alone exceeds a tiny limit', () => {
    const smallerThanPrefix = formatChatMessage(
      { name: 'Alice', channel: 'ALL', message: 'hello' },
      { serverId: 'eu_1', serverName: 'EU #1', isAdmin: false, maxLength: 12 },
    );
    expect(smallerThanPrefix.length).toBeLessThanOrEqual(12);
    expect(smallerThanPrefix.endsWith('…')).toBe(true);

    const singleChar = formatChatMessage(
      { name: 'Alice', channel: 'ALL', message: 'hello' },
      { serverId: 'eu_1', serverName: 'EU #1', isAdmin: false, maxLength: 1 },
    );
    expect(singleChar).toBe('…');
  });

  it('uses the default 2000-char Discord limit when maxLength is omitted', () => {
    const formatted = formatChatMessage(
      { name: 'Alice', channel: 'ALL', message: 'x'.repeat(5000) },
      { serverId: 'eu_1', serverName: 'EU #1', isAdmin: false },
    );
    expect(formatted.length).toBeLessThanOrEqual(2000);
    expect(formatted.endsWith('…')).toBe(true);
  });
});

describe('buildChatWebhookPayload', () => {
  it('disables all mention parsing', () => {
    const payload = buildChatWebhookPayload('hello');
    expect(payload).toEqual({
      content: 'hello',
      allowed_mentions: { parse: [] },
    });
  });
});
