import { expect, it } from 'vitest';
import {
  isActorlessPunishmentAcknowledged,
  isConfirmedPunishmentResponse,
} from './punishment-response.js';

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

it.each([
  ['ban', 'Ban processed successfully', true],
  ['mute', 'Mute processed successfully.\0', true],
  ['unban', 'Unban processed successfully.', true],
  ['unmute', 'Unmute processed successfully.', true],
  ['kick', 'Kick succeeded.', true],
  ['kick', 'Command succeeded.', true],
  ['ban', 'Mute processed successfully.', false],
  ['mute', '', false],
  ['unmute', 'OK', false],
] as const)('requires an explicit actorless-mode %s reply (%j): %s', (action, reply, expected) => {
  expect(isActorlessPunishmentAcknowledged(action, reply)).toBe(expected);
});
