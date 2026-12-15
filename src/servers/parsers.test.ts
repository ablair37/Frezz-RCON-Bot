import { describe, expect, it } from 'vitest';
import {
  isAliveFailureResponse,
  isListenFailureResponse,
  normalizePlayerId,
  parseAdminList,
} from './parsers.js';

describe('parseAdminList', () => {
  it('parses newline-delimited PlayFab and Steam64 IDs', () => {
    const raw = [
      '909275ECE8F12345',
      'AABBCCDDEEFF0011, AdminOne',
      '76561198012345678',
      '76561198087654321: AdminTwo',
      '',
    ].join('\n');

    const admins = parseAdminList(raw);
    expect([...admins]).toEqual([
      '909275ECE8F12345',
      'AABBCCDDEEFF0011',
      '76561198012345678',
      '76561198087654321',
    ]);
  });

  it('normalizes lowercase and mixed-case PlayFab IDs to uppercase', () => {
    const raw = ['aabbccddeeff0011', '909275eCe8fEdDb, MixedAdmin', '11223344556677'].join('\n');
    const admins = parseAdminList(raw);
    expect(admins).toEqual(new Set(['AABBCCDDEEFF0011', '909275ECE8FEDDB', '11223344556677']));
    expect(admins.has('AABBCCDDEEFF0011')).toBe(true);
    expect(normalizePlayerId('  aabbccddeeff0011 ')).toBe('AABBCCDDEEFF0011');
  });

  it('rejects 17–20 digit Discord snowflakes, out-of-range SteamID64s, and invalid hex lengths', () => {
    const invalidLines = [
      '100000000000000001', // 18-digit Discord snowflake
      '10000000000000000001', // 20-digit Discord snowflake
      '10000000000000001', // 17-digit non-SteamID64 numeric string
      '76560000000000000', // 17-digit below SteamID64 public individual min
      '76569999999999999', // 17-digit above SteamID64 public individual max
      'AABBCCDDEEFF00112', // 17-char hex (too long for PlayFab)
      'AABBCCDDEEFF00112233', // 20-char hex (too long for PlayFab)
      'AABBCCDDEEFF0', // 13-char hex (too short for PlayFab)
      '100000000000000001, FakeAdmin', // snowflake with trailing name
    ].join('\n');

    expect(parseAdminList(invalidLines)).toEqual(new Set());
    expect(parseAdminList('100000000000000001')).toEqual(new Set());
    expect(parseAdminList('10000000000000000001')).toEqual(new Set());
  });

  it('ignores informational responses and blank/NUL lines', () => {
    expect(parseAdminList('')).toEqual(new Set());
    expect(parseAdminList('No admins\n\0')).toEqual(new Set());
    expect(parseAdminList('There are no admins currently configured.\r\n')).toEqual(new Set());
    expect(parseAdminList('short123\nnot-an-id\n')).toEqual(new Set());
  });
});

describe('isListenFailureResponse', () => {
  it('treats empty or acknowledgement strings as success', () => {
    expect(isListenFailureResponse('')).toBe(false);
    expect(isListenFailureResponse('Listening to chat')).toBe(false);
    expect(isListenFailureResponse('Already listening to login')).toBe(false);
  });

  it('flags unknown command, invalid, failed, error, and not connected replies', () => {
    expect(isListenFailureResponse('Unknown command: listen')).toBe(true);
    expect(isListenFailureResponse('Invalid channel')).toBe(true);
    expect(isListenFailureResponse('Failed to subscribe')).toBe(true);
    expect(isListenFailureResponse('Error: permission denied')).toBe(true);
    expect(isListenFailureResponse('Not connected')).toBe(true);
  });
});

describe('isAliveFailureResponse', () => {
  it('detects Not connected replies', () => {
    expect(isAliveFailureResponse('Not connected')).toBe(true);
    expect(isAliveFailureResponse('not connected to server')).toBe(true);
    expect(isAliveFailureResponse('Alive')).toBe(false);
    expect(isAliveFailureResponse('')).toBe(false);
  });
});
