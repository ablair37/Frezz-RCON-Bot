import { describe, expect, it } from 'vitest';
import { isAliveFailureResponse, isListenFailureResponse, parseAdminList } from './parsers.js';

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
