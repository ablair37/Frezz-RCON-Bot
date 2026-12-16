import { expect, it } from 'vitest';
import { isConfirmedPunishmentResponse } from './punishment-response.js';

it.each([
  ['kick', 'Command succeeded.', true],
  ['kick', 'Kick succeeded.\0', true],
  ['ban', 'Request processed successfully.', true],
  ['mute', 'Command processed successfully.\0', true],
  ['unban', 'processed successfully', true],
  ['unmute', 'processed successfully!', true],
  ['kill', '', true],
  ['kill', 'Command succeeded.', true],
  ['kick', '', false],
  ['ban', 'Command succeeded.', false],
  ['mute', 'OK', false],
  ['ban', 'Command not processed successfully.', false],
  ['kick', 'Permission denied\nCommand succeeded.', false],
  ['ban', 'Unknown command\nRequest processed successfully.', false],
] as const)('classifies %s reply %j as confirmed=%s', (action, reply, expected) => {
  expect(isConfirmedPunishmentResponse(action, reply)).toBe(expected);
});
