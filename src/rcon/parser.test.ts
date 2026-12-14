import { describe, expect, it } from 'vitest';
import {
  CHAT_FIXTURES,
  KILLFEED_FIXTURES,
  LOGIN_FIXTURES,
  MATCH_DURATION_FIXTURES,
  MATCH_STATE_FIXTURES,
  NASTY_NAME_ALL,
  NASTY_NAME_DASH,
  NASTY_NAME_KILLED,
  NASTY_NAME_PARENS,
  PLAYFAB_ID_A,
  PLAYFAB_ID_B,
  PLAYERLIST_FIXTURES,
  PUNISHMENT_FIXTURES,
  SERVER_INFO_FIXTURES,
  STEAM_ID_C,
} from './fixtures/mordhau-lines.js';
import { parseBroadcast, parseMatchDuration, parsePlayerList, parseServerInfo } from './parser.js';

describe('parseBroadcast — Login', () => {
  it('parses join and leave lines with timestamps', () => {
    expect(parseBroadcast(LOGIN_FIXTURES.joinWithTimestamp)).toEqual({
      type: 'login',
      action: 'in',
      playFabId: PLAYFAB_ID_A,
      name: 'Alice',
      timestamp: '2026.12.14-18.30.00',
      raw: LOGIN_FIXTURES.joinWithTimestamp,
    });

    expect(parseBroadcast(LOGIN_FIXTURES.leaveWithTimestamp)).toEqual({
      type: 'login',
      action: 'out',
      playFabId: PLAYFAB_ID_A,
      name: 'Alice',
      timestamp: '2026.12.14-18.45.12',
      raw: LOGIN_FIXTURES.leaveWithTimestamp,
    });
  });

  it('parses login lines without timestamp or "Player" keyword', () => {
    expect(parseBroadcast(LOGIN_FIXTURES.joinWithoutTimestamp)).toMatchObject({
      type: 'login',
      action: 'in',
      playFabId: PLAYFAB_ID_B,
      name: 'Bob',
      timestamp: null,
    });

    expect(parseBroadcast(LOGIN_FIXTURES.joinWithoutPlayerWord)).toMatchObject({
      type: 'login',
      action: 'in',
      playFabId: STEAM_ID_C,
      name: 'Charlie',
      timestamp: null,
    });
  });

  it('handles nasty names containing ( ) , : "player" "killed" and leading "-"', () => {
    expect(parseBroadcast(LOGIN_FIXTURES.joinNastyName)).toMatchObject({
      type: 'login',
      action: 'in',
      playFabId: PLAYFAB_ID_A,
      name: NASTY_NAME_ALL,
    });

    expect(parseBroadcast(LOGIN_FIXTURES.leaveNastyName)).toMatchObject({
      type: 'login',
      action: 'out',
      playFabId: PLAYFAB_ID_B,
      name: NASTY_NAME_KILLED,
    });
  });

  it('returns unknown on malformed Login line without throwing', () => {
    expect(parseBroadcast(LOGIN_FIXTURES.malformed)).toEqual({
      type: 'unknown',
      raw: LOGIN_FIXTURES.malformed,
    });
  });
});

describe('parseBroadcast — Chat', () => {
  it('preserves channel (ALL, TEAM, LOCAL, SPECTATOR, ADMIN)', () => {
    expect(parseBroadcast(CHAT_FIXTURES.allSimple)).toEqual({
      type: 'chat',
      playFabId: PLAYFAB_ID_A,
      name: 'Alice',
      channel: 'ALL',
      message: 'hello everyone',
      raw: CHAT_FIXTURES.allSimple,
    });
    expect(parseBroadcast(CHAT_FIXTURES.teamChannel)).toMatchObject({
      type: 'chat',
      channel: 'TEAM',
      message: 'flank left!',
    });
    expect(parseBroadcast(CHAT_FIXTURES.localChannel)).toMatchObject({
      type: 'chat',
      channel: 'LOCAL',
      message: 'duel?',
    });
    expect(parseBroadcast(CHAT_FIXTURES.spectatorChannel)).toMatchObject({
      type: 'chat',
      channel: 'SPECTATOR',
      message: 'nice parry',
    });
    expect(parseBroadcast(CHAT_FIXTURES.adminChannel)).toMatchObject({
      type: 'chat',
      channel: 'ADMIN',
      message: `watch ${PLAYFAB_ID_B}`,
    });
  });

  it('does not truncate after a second ": " or replace commas (audit 02 A.8)', () => {
    expect(parseBroadcast(CHAT_FIXTURES.multipleColonsAndCommas)).toMatchObject({
      type: 'chat',
      playFabId: PLAYFAB_ID_A,
      name: 'Alice',
      channel: 'ALL',
      message: 'time: 12:30:00, score: 10, 20: gg',
    });
  });

  it('handles nasty names with commas, parens, colons, leading "-" and channel-like text in message', () => {
    expect(parseBroadcast(CHAT_FIXTURES.nastyNameAndMessage)).toMatchObject({
      type: 'chat',
      playFabId: PLAYFAB_ID_A,
      name: NASTY_NAME_ALL,
      channel: 'ALL',
      message: '-ban (fake): player, killed (TEAM) ok',
    });

    expect(parseBroadcast(CHAT_FIXTURES.nastyParensInName)).toMatchObject({
      type: 'chat',
      playFabId: PLAYFAB_ID_B,
      name: NASTY_NAME_PARENS,
      channel: 'TEAM',
      message: 'hold the gate',
    });

    expect(parseBroadcast(CHAT_FIXTURES.commandMessage)).toMatchObject({
      type: 'chat',
      playFabId: PLAYFAB_ID_A,
      name: NASTY_NAME_DASH,
      channel: 'ALL',
      message: '-votemap 2',
    });
  });

  it('handles empty chat message and malformed chat lines', () => {
    expect(parseBroadcast(CHAT_FIXTURES.emptyMessage)).toMatchObject({
      type: 'chat',
      channel: 'ALL',
      message: '',
    });
    expect(parseBroadcast(CHAT_FIXTURES.malformed)).toEqual({
      type: 'unknown',
      raw: CHAT_FIXTURES.malformed,
    });
  });
});

describe('parseBroadcast — Punishment', () => {
  it('parses ban with numeric, zero, and "Permanent" durations', () => {
    expect(parseBroadcast(PUNISHMENT_FIXTURES.banWithDurationAndReason)).toEqual({
      type: 'punishment',
      action: 'ban',
      adminName: 'Alice',
      adminId: PLAYFAB_ID_A,
      targetId: PLAYFAB_ID_B,
      targetName: null,
      durationMinutes: 60,
      reason: 'RDM in duel yard',
      raw: PUNISHMENT_FIXTURES.banWithDurationAndReason,
    });

    expect(parseBroadcast(PUNISHMENT_FIXTURES.banPermanentZero)).toMatchObject({
      type: 'punishment',
      action: 'ban',
      durationMinutes: 0,
      reason: 'Cheating',
    });

    expect(parseBroadcast(PUNISHMENT_FIXTURES.banPermanentWord)).toMatchObject({
      type: 'punishment',
      action: 'ban',
      durationMinutes: 0,
      reason: 'Repeat offender',
    });
  });

  it('parses optional target name and nasty admin/reason containing "player" (audit 02 A.9)', () => {
    expect(parseBroadcast(PUNISHMENT_FIXTURES.banWithTargetName)).toMatchObject({
      type: 'punishment',
      action: 'ban',
      targetId: PLAYFAB_ID_B,
      targetName: NASTY_NAME_PARENS,
      durationMinutes: 120,
      reason: 'Griefing',
    });

    expect(parseBroadcast(PUNISHMENT_FIXTURES.banNastyAdminAndReason)).toMatchObject({
      type: 'punishment',
      action: 'ban',
      adminName: NASTY_NAME_ALL,
      adminId: PLAYFAB_ID_A,
      targetId: PLAYFAB_ID_B,
      durationMinutes: 30,
      reason: 'killed player (foo): bad, behavior -warn',
    });
  });

  it('parses unban, kick, mute, unmute, and RCON admin lines', () => {
    expect(parseBroadcast(PUNISHMENT_FIXTURES.unban)).toMatchObject({
      type: 'punishment',
      action: 'unban',
      adminId: PLAYFAB_ID_A,
      targetId: PLAYFAB_ID_B,
      targetName: null,
      durationMinutes: null,
      reason: null,
    });

    expect(parseBroadcast(PUNISHMENT_FIXTURES.unbanWithTargetName)).toMatchObject({
      type: 'punishment',
      action: 'unban',
      targetName: NASTY_NAME_ALL,
    });

    expect(parseBroadcast(PUNISHMENT_FIXTURES.kickWithReason)).toMatchObject({
      type: 'punishment',
      action: 'kick',
      durationMinutes: null,
      reason: 'Votekick',
    });

    expect(parseBroadcast(PUNISHMENT_FIXTURES.muteWithDuration)).toMatchObject({
      type: 'punishment',
      action: 'mute',
      durationMinutes: 15,
      reason: null,
    });

    expect(parseBroadcast(PUNISHMENT_FIXTURES.muteWithReason)).toMatchObject({
      type: 'punishment',
      action: 'mute',
      durationMinutes: 0,
      reason: 'Slurs: repeated, (ALL)',
    });

    expect(parseBroadcast(PUNISHMENT_FIXTURES.unmute)).toMatchObject({
      type: 'punishment',
      action: 'unmute',
      targetId: PLAYFAB_ID_B,
    });

    expect(parseBroadcast(PUNISHMENT_FIXTURES.rconAdmin)).toMatchObject({
      type: 'punishment',
      action: 'kick',
      adminName: 'RCON',
      adminId: 'RCON',
      reason: 'AutoMod',
    });
  });

  it('returns unknown without throwing on non-matching punishment lines', () => {
    expect(parseBroadcast(PUNISHMENT_FIXTURES.malformed)).toEqual({
      type: 'unknown',
      raw: PUNISHMENT_FIXTURES.malformed,
    });
  });
});

describe('parseBroadcast — MatchState', () => {
  it('strips the "MatchState: " prefix and normalizes known states (audit 02 A.7)', () => {
    expect(parseBroadcast(MATCH_STATE_FIXTURES.waitingToStart)).toEqual({
      type: 'match_state',
      state: 'waiting_to_start',
      rawState: 'Waiting to start',
      raw: MATCH_STATE_FIXTURES.waitingToStart,
    });

    expect(parseBroadcast(MATCH_STATE_FIXTURES.inProgress)).toMatchObject({
      type: 'match_state',
      state: 'in_progress',
      rawState: 'In progress',
    });

    expect(parseBroadcast(MATCH_STATE_FIXTURES.waitingPostMatch)).toMatchObject({
      type: 'match_state',
      state: 'waiting_post_match',
      rawState: 'Waiting post match',
    });

    expect(parseBroadcast(MATCH_STATE_FIXTURES.leavingMap)).toMatchObject({
      type: 'match_state',
      state: 'leaving_map',
      rawState: 'Leaving map',
    });

    expect(parseBroadcast(MATCH_STATE_FIXTURES.customState)).toMatchObject({
      type: 'match_state',
      state: 'other',
      rawState: 'Aborted',
    });

    expect(parseBroadcast(MATCH_STATE_FIXTURES.emptyState)).toEqual({
      type: 'unknown',
      raw: MATCH_STATE_FIXTURES.emptyState,
    });
  });
});

describe('parseBroadcast — Killfeed', () => {
  it('parses <Name> (<ID>) kills without confusing alphanumeric names for IDs', () => {
    expect(parseBroadcast(KILLFEED_FIXTURES.killNameFirst)).toEqual({
      type: 'killfeed',
      suicide: false,
      killerName: 'SirGalahad',
      killerId: PLAYFAB_ID_A,
      victimName: 'KnightBob',
      victimId: PLAYFAB_ID_B,
      timestamp: '2026.12.14-18.35.00',
      raw: KILLFEED_FIXTURES.killNameFirst,
    });
  });

  it('parses <ID> (<Name>) kills and nasty names containing "killed", "( )", ":", "," and "-"', () => {
    expect(parseBroadcast(KILLFEED_FIXTURES.killIdFirst)).toMatchObject({
      type: 'killfeed',
      suicide: false,
      killerName: 'SirGalahad',
      killerId: PLAYFAB_ID_A,
      victimName: 'KnightBob',
      victimId: PLAYFAB_ID_B,
    });

    expect(parseBroadcast(KILLFEED_FIXTURES.killNastyNames)).toMatchObject({
      type: 'killfeed',
      suicide: false,
      killerName: NASTY_NAME_KILLED,
      killerId: PLAYFAB_ID_A,
      victimName: NASTY_NAME_ALL,
      victimId: PLAYFAB_ID_B,
    });
  });

  it('parses suicides with IDs and fallback lines without IDs', () => {
    expect(parseBroadcast(KILLFEED_FIXTURES.suicideNameFirst)).toMatchObject({
      type: 'killfeed',
      suicide: true,
      killerName: null,
      killerId: null,
      victimName: NASTY_NAME_ALL,
      victimId: PLAYFAB_ID_A,
    });

    expect(parseBroadcast(KILLFEED_FIXTURES.suicideIdFirst)).toMatchObject({
      type: 'killfeed',
      suicide: true,
      victimName: NASTY_NAME_PARENS,
      victimId: PLAYFAB_ID_A,
    });

    expect(parseBroadcast(KILLFEED_FIXTURES.killNoIds)).toMatchObject({
      type: 'killfeed',
      suicide: false,
      killerName: 'BotArcher',
      killerId: null,
      victimName: 'Peasant',
      victimId: null,
    });

    expect(parseBroadcast(KILLFEED_FIXTURES.suicideNoIds)).toMatchObject({
      type: 'killfeed',
      suicide: true,
      victimName: 'Peasant',
      victimId: null,
    });

    expect(parseBroadcast(KILLFEED_FIXTURES.malformed)).toEqual({
      type: 'unknown',
      raw: KILLFEED_FIXTURES.malformed,
    });
  });

  it('handles trailing CR/LF/NULs and unrecognized prefixes safely', () => {
    expect(parseBroadcast(`${MATCH_STATE_FIXTURES.inProgress}\r\n\0`)).toMatchObject({
      type: 'match_state',
      state: 'in_progress',
      rawState: 'In progress',
    });

    expect(parseBroadcast('Scorefeed: something')).toEqual({
      type: 'unknown',
      raw: 'Scorefeed: something',
    });
  });
});

describe('parsePlayerList', () => {
  it('parses players anchored on ID and trailing ping/team even with commas/fake pings in names', () => {
    expect(parsePlayerList(PLAYERLIST_FIXTURES.multiPlayerWithNastyNames)).toEqual([
      { playFabId: PLAYFAB_ID_A, name: 'Alice', ping: 42, team: 'Team 1' },
      { playFabId: PLAYFAB_ID_B, name: NASTY_NAME_ALL, ping: 108, team: 'Spectator' },
      { playFabId: STEAM_ID_C, name: 'Bob, 99 ms, fake', ping: 15, team: 'Team 0' },
    ]);
  });

  it('returns empty array on empty / no-players response', () => {
    expect(parsePlayerList(PLAYERLIST_FIXTURES.empty)).toEqual([]);
    expect(parsePlayerList('')).toEqual([]);
  });
});

describe('parseServerInfo', () => {
  it('parses by key name (non-positional) and preserves colons in server name (audit 02 A.16)', () => {
    expect(parseServerInfo(SERVER_INFO_FIXTURES.standard)).toEqual({
      serverName: "Fred's Fights EU #1: Duels (24/7)",
      map: 'Contraband',
      gamemode: 'Skirmish',
      players: 14,
      maxPlayers: 32,
      raw: {
        'Server Name': "Fred's Fights EU #1: Duels (24/7)",
        Map: 'Contraband',
        Gamemode: 'Skirmish',
        Players: '14 / 32',
        'Server Version': '1.0.29',
      },
    });
  });

  it('handles reordered keys and separate Players / Max Players lines', () => {
    expect(parseServerInfo(SERVER_INFO_FIXTURES.reorderedAndSplitCounts)).toMatchObject({
      serverName: 'NA #1 - FFA: No Rules',
      map: 'Tourney',
      gamemode: 'Deathmatch',
      players: 22,
      maxPlayers: 48,
    });

    expect(parseServerInfo(SERVER_INFO_FIXTURES.empty)).toEqual({
      serverName: null,
      map: null,
      gamemode: null,
      players: null,
      maxPlayers: null,
      raw: {},
    });
  });
});

describe('parseMatchDuration', () => {
  it('parses seconds, MM:SS, HH:MM:SS, and unit formats', () => {
    expect(parseMatchDuration(MATCH_DURATION_FIXTURES.labelledSeconds)).toEqual({
      totalSeconds: 1234,
      hours: 0,
      minutes: 20,
      seconds: 34,
    });
    expect(parseMatchDuration(MATCH_DURATION_FIXTURES.labelledFloatSeconds)).toEqual({
      totalSeconds: 754,
      hours: 0,
      minutes: 12,
      seconds: 34,
    });
    expect(parseMatchDuration(MATCH_DURATION_FIXTURES.bareSeconds)).toEqual({
      totalSeconds: 90,
      hours: 0,
      minutes: 1,
      seconds: 30,
    });
    expect(parseMatchDuration(MATCH_DURATION_FIXTURES.withUnitSeconds)).toEqual({
      totalSeconds: 3661,
      hours: 1,
      minutes: 1,
      seconds: 1,
    });
    expect(parseMatchDuration(MATCH_DURATION_FIXTURES.mmss)).toEqual({
      totalSeconds: 754,
      hours: 0,
      minutes: 12,
      seconds: 34,
    });
    expect(parseMatchDuration(MATCH_DURATION_FIXTURES.hhmmss)).toEqual({
      totalSeconds: 3909,
      hours: 1,
      minutes: 5,
      seconds: 9,
    });
    expect(parseMatchDuration(MATCH_DURATION_FIXTURES.humanUnits)).toEqual({
      totalSeconds: 4354,
      hours: 1,
      minutes: 12,
      seconds: 34,
    });
  });

  it('returns null on unparseable responses instead of 0 (audit 02 B timeleft)', () => {
    expect(parseMatchDuration(MATCH_DURATION_FIXTURES.unparseableNoMatch)).toBeNull();
    expect(parseMatchDuration(MATCH_DURATION_FIXTURES.unparseableGarbage)).toBeNull();
    expect(parseMatchDuration(MATCH_DURATION_FIXTURES.empty)).toBeNull();
  });
});
