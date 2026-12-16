import { describe, expect, it } from 'vitest';
import {
  isAliveFailureResponse,
  isListenFailureResponse,
  normalizePlayerId,
  parseAdminList,
  parseAdminListResponse,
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

describe('parseAdminListResponse', () => {
  it('accepts populated lists, including admin names containing error keywords and optional headers', () => {
    const raw = [
      'Admins:',
      '909275ECE8F12345, Error404',
      'aabbccddeeff0011, InvalidKnight',
      '76561198012345678',
    ].join('\n');

    expect(parseAdminListResponse(raw)).toEqual({
      ok: true,
      admins: new Set(['909275ECE8F12345', 'AABBCCDDEEFF0011', '76561198012345678']),
    });
  });

  it('accepts legitimate empty admin lists', () => {
    for (const empty of [
      '',
      '   \r\n\0',
      'No admins\n\0',
      'There are no admins\r\n',
      'There are no admins currently configured.\r\n',
      'Admin list is empty.',
    ]) {
      expect(parseAdminListResponse(empty)).toEqual({ ok: true, admins: new Set() });
    }
  });

  it('rejects explicit RCON error responses, even if mixed with IDs or empty notices', () => {
    for (const errReply of [
      'Error: not authenticated',
      'Not connected',
      'Unknown command: adminlist',
      'Command not processed successfully',
      'Permission denied',
      '909275ECE8F12345\nError: connection lost',
      'No admins: Error: not authenticated',
    ]) {
      expect(parseAdminListResponse(errReply)).toMatchObject({
        ok: false,
        reason: 'error_response',
      });
    }
  });

  it('rejects malformed, unrecognized, or contradictory adminlist responses', () => {
    for (const malformed of [
      '100000000000000001',
      'short123\nnot-an-id\n',
      'Admins:',
      '909275ECE8F12345\nNo admins',
      '909275ECE8F12345\n100000000000000001',
      '<html>502 Bad Gateway</html>',
    ]) {
      expect(parseAdminListResponse(malformed)).toMatchObject({
        ok: false,
        reason: 'malformed_response',
      });
    }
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
