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
  PLAYFAB_ID_15,
  PLAYFAB_ID_A,
  PLAYFAB_ID_B,
  PLAYFAB_ID_CAPTURED,
  PLAYERLIST_FIXTURES,
  PUNISHMENT_FIXTURES,
  SERVER_INFO_FIXTURES,
  STEAM_ID_C,
} from './fixtures/mordhau-lines.js';
import {
  parseActorlessPunishment,
  parseBroadcast,
  parseMatchDuration,
  parsePlayerList,
  parseServerInfo,
} from './parser.js';

describe('parseBroadcast — Login', () => {
  it('parses documented name-first join and leave lines without swapping alphanumeric names for IDs', () => {
    expect(parseBroadcast(LOGIN_FIXTURES.joinDocumented)).toEqual({
      type: 'login',
      action: 'in',
      playFabId: PLAYFAB_ID_A,
      name: 'Rebus34',
      timestamp: '2023.01.01-12.00.00',
      raw: LOGIN_FIXTURES.joinDocumented,
    });

    expect(parseBroadcast(LOGIN_FIXTURES.leaveDocumented)).toEqual({
      type: 'login',
      action: 'out',
      playFabId: PLAYFAB_ID_A,
      name: 'SirGalahad',
      timestamp: '2023.01.01-12.15.42',
      raw: LOGIN_FIXTURES.leaveDocumented,
    });
  });

  it('accepts 15-char PlayFab IDs, 17-digit Steam64 IDs, and lines without timestamps', () => {
    expect(parseBroadcast(LOGIN_FIXTURES.join15CharPlayFab)).toMatchObject({
      type: 'login',
      action: 'in',
      playFabId: PLAYFAB_ID_15,
      name: '[NFD] Schweppes',
      timestamp: '2023.01.01-12.01.00',
    });

    expect(parseBroadcast(LOGIN_FIXTURES.joinSteamId)).toMatchObject({
      type: 'login',
      action: 'in',
      playFabId: STEAM_ID_C,
      name: 'Charlie',
      timestamp: null,
    });

    expect(parseBroadcast(LOGIN_FIXTURES.joinWithoutTimestamp)).toMatchObject({
      type: 'login',
      action: 'in',
      playFabId: PLAYFAB_ID_B,
      name: 'Bob',
      timestamp: null,
    });
  });

  it('handles names with parentheses, nasty characters, and empty player names', () => {
    expect(parseBroadcast(LOGIN_FIXTURES.joinParensName)).toMatchObject({
      type: 'login',
      action: 'in',
      playFabId: PLAYFAB_ID_A,
      name: NASTY_NAME_PARENS,
    });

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

    expect(parseBroadcast(LOGIN_FIXTURES.joinNameTrailingSpaces)).toMatchObject({
      type: 'login',
      action: 'in',
      playFabId: PLAYFAB_ID_A,
      name: 'Foo (Bar)',
    });

    expect(parseBroadcast(LOGIN_FIXTURES.joinEmptyName)).toMatchObject({
      type: 'login',
      action: 'in',
      playFabId: PLAYFAB_ID_A,
      name: '',
    });

    expect(parseBroadcast(LOGIN_FIXTURES.joinEmptyNameExtraSpace)).toMatchObject({
      type: 'login',
      action: 'in',
      playFabId: PLAYFAB_ID_A,
      name: '',
    });
  });

  it('returns unknown on malformed Login lines or invalid IDs without throwing', () => {
    expect(parseBroadcast(LOGIN_FIXTURES.malformedShortId)).toEqual({
      type: 'unknown',
      raw: LOGIN_FIXTURES.malformedShortId,
    });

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

  it('handles empty player names, empty chat messages, known ambiguity, and malformed lines', () => {
    expect(parseBroadcast(CHAT_FIXTURES.emptyName)).toEqual({
      type: 'chat',
      playFabId: PLAYFAB_ID_A,
      name: '',
      channel: 'ALL',
      message: 'hi',
      raw: CHAT_FIXTURES.emptyName,
    });

    expect(parseBroadcast(CHAT_FIXTURES.emptyMessage)).toMatchObject({
      type: 'chat',
      channel: 'ALL',
      message: '',
    });

    // Documented protocol ambiguity: a name containing `, (TEAM) ` splits at the first known channel token.
    expect(parseBroadcast(CHAT_FIXTURES.ambiguousChannelInName)).toMatchObject({
      type: 'chat',
      playFabId: PLAYFAB_ID_A,
      name: 'Bob',
      channel: 'TEAM',
      message: 'fake, (ALL) real message',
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

    expect(parseBroadcast(PUNISHMENT_FIXTURES.banDecimalDuration)).toMatchObject({
      type: 'punishment',
      action: 'ban',
      durationMinutes: 1.5,
      reason: 'RDM',
    });

    expect(parseBroadcast(PUNISHMENT_FIXTURES.banDecimalProseDuration)).toMatchObject({
      type: 'punishment',
      action: 'ban',
      durationMinutes: 10.5,
      reason: 'Teamkilling',
    });

    expect(parseBroadcast(PUNISHMENT_FIXTURES.banDecimalProseUnparenReason)).toMatchObject({
      type: 'punishment',
      action: 'ban',
      durationMinutes: 10.5,
      reason: 'Griefing',
    });

    expect(parseBroadcast(PUNISHMENT_FIXTURES.banInvalidDurationWithReason)).toMatchObject({
      type: 'punishment',
      action: 'ban',
      durationMinutes: null,
      reason: 'Still keep reason',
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
      reason: 'Vote kick.',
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

  it('returns unknown without throwing on non-admin or malformed punishment lines', () => {
    expect(parseBroadcast(PUNISHMENT_FIXTURES.serverSideUnban)).toEqual({
      type: 'unknown',
      raw: PUNISHMENT_FIXTURES.serverSideUnban,
    });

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
  it('parses documented ID-first lines (including 15-char PlayFab IDs and hex display names without swapping)', () => {
    expect(parseBroadcast(KILLFEED_FIXTURES.killDocumentedLegacy)).toEqual({
      type: 'killfeed',
      suicide: false,
      killerId: PLAYFAB_ID_15,
      killerName: '[NFD] Schweppes',
      victimId: PLAYFAB_ID_B,
      victimName: ']ppp[ Rift',
      timestamp: '2023.01.01-12.05.00',
      raw: KILLFEED_FIXTURES.killDocumentedLegacy,
    });

    expect(parseBroadcast(KILLFEED_FIXTURES.killIdFirstHexDisplayNames)).toEqual({
      type: 'killfeed',
      suicide: false,
      killerId: '1A2B3C4D5E6F7A8B',
      killerName: 'AAAAAAAAAAAAAAAA',
      victimId: '9F8E7D6C5B4A3210',
      victimName: 'BBBBBBBBBBBBBBBB',
      timestamp: '2026.12.14-18.35.00',
      raw: KILLFEED_FIXTURES.killIdFirstHexDisplayNames,
    });

    expect(parseBroadcast(KILLFEED_FIXTURES.suicideIdFirstHexDisplayName)).toEqual({
      type: 'killfeed',
      suicide: true,
      killerId: null,
      killerName: null,
      victimId: '1A2B3C4D5E6F7A8B',
      victimName: 'AAAAAAAAAAAAAAAA',
      timestamp: '2026.12.14-18.35.04',
      raw: KILLFEED_FIXTURES.suicideIdFirstHexDisplayName,
    });
  });

  it('parses ID-first and name-first kills with nasty names containing "killed", "( )", ":", "," and "-"', () => {
    expect(parseBroadcast(KILLFEED_FIXTURES.killIdFirst)).toMatchObject({
      type: 'killfeed',
      suicide: false,
      killerName: 'SirGalahad',
      killerId: PLAYFAB_ID_A,
      victimName: 'KnightBob',
      victimId: PLAYFAB_ID_B,
    });

    expect(parseBroadcast(KILLFEED_FIXTURES.killIdFirstNastyNames)).toMatchObject({
      type: 'killfeed',
      suicide: false,
      killerId: PLAYFAB_ID_A,
      killerName: NASTY_NAME_KILLED,
      victimId: PLAYFAB_ID_B,
      victimName: NASTY_NAME_ALL,
    });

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

    expect(parseBroadcast(KILLFEED_FIXTURES.killNameFirstNastyNames)).toMatchObject({
      type: 'killfeed',
      suicide: false,
      killerName: NASTY_NAME_KILLED,
      killerId: PLAYFAB_ID_A,
      victimName: NASTY_NAME_ALL,
      victimId: PLAYFAB_ID_B,
    });
  });

  it('parses suicides with IDs, no-ID bot lines, and rejects malformed/short parenthesized IDs', () => {
    expect(parseBroadcast(KILLFEED_FIXTURES.suicideIdFirst)).toMatchObject({
      type: 'killfeed',
      suicide: true,
      victimName: NASTY_NAME_PARENS,
      victimId: PLAYFAB_ID_A,
    });

    expect(parseBroadcast(KILLFEED_FIXTURES.suicideNameFirst)).toMatchObject({
      type: 'killfeed',
      suicide: true,
      killerName: null,
      killerId: null,
      victimName: NASTY_NAME_ALL,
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

    expect(parseBroadcast(KILLFEED_FIXTURES.malformedShortIdSuicide)).toEqual({
      type: 'unknown',
      raw: KILLFEED_FIXTURES.malformedShortIdSuicide,
    });

    expect(parseBroadcast(KILLFEED_FIXTURES.malformedShortIdKill)).toEqual({
      type: 'unknown',
      raw: KILLFEED_FIXTURES.malformedShortIdKill,
    });

    expect(parseBroadcast(KILLFEED_FIXTURES.malformed)).toEqual({
      type: 'unknown',
      raw: KILLFEED_FIXTURES.malformed,
    });
  });

  it('parses bot (empty ID) killers, victims and suicides with a null ID and the name kept', () => {
    expect(parseBroadcast(KILLFEED_FIXTURES.killBotVictimCaptured)).toEqual({
      type: 'killfeed',
      suicide: false,
      killerId: PLAYFAB_ID_CAPTURED,
      killerName: 'Fred Flintstone',
      victimId: null,
      victimName: 'Poobah Jr',
      timestamp: '2026.12.18-22.13.19',
      raw: KILLFEED_FIXTURES.killBotVictimCaptured,
    });

    expect(parseBroadcast(KILLFEED_FIXTURES.killBotKiller)).toEqual({
      type: 'killfeed',
      suicide: false,
      killerId: null,
      killerName: 'Poobah Jr',
      victimId: PLAYFAB_ID_CAPTURED,
      victimName: 'Fred Flintstone',
      timestamp: '2026.12.18-22.14.02',
      raw: KILLFEED_FIXTURES.killBotKiller,
    });

    expect(parseBroadcast(KILLFEED_FIXTURES.killBotKillsBot)).toEqual({
      type: 'killfeed',
      suicide: false,
      killerId: null,
      killerName: 'Poobah Jr',
      victimId: null,
      victimName: 'Poobah Sr',
      timestamp: '2026.12.18-22.14.30',
      raw: KILLFEED_FIXTURES.killBotKillsBot,
    });

    expect(parseBroadcast(KILLFEED_FIXTURES.suicideBot)).toEqual({
      type: 'killfeed',
      suicide: true,
      killerId: null,
      killerName: null,
      victimId: null,
      victimName: 'Poobah Jr',
      timestamp: '2026.12.18-22.15.00',
      raw: KILLFEED_FIXTURES.suicideBot,
    });
  });

  it('rejects bot lines with an empty name or a short ID in the other slot', () => {
    for (const raw of [
      KILLFEED_FIXTURES.malformedBotEmptyName,
      KILLFEED_FIXTURES.malformedBotSuicideEmptyName,
      KILLFEED_FIXTURES.malformedBotKillerShortVictimId,
    ]) {
      expect(parseBroadcast(raw)).toEqual({ type: 'unknown', raw });
    }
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
  it('parses players anchored on ID and trailing ping/team including nasty and empty names', () => {
    expect(parsePlayerList(PLAYERLIST_FIXTURES.multiPlayerWithNastyNames)).toEqual([
      { playFabId: PLAYFAB_ID_A, name: 'Alice', ping: 42, team: 'Team 1' },
      { playFabId: PLAYFAB_ID_B, name: NASTY_NAME_ALL, ping: 108, team: 'Spectator' },
      { playFabId: STEAM_ID_C, name: 'Bob, 99 ms, fake', ping: 15, team: 'Team 0' },
      { playFabId: PLAYFAB_ID_15, name: '', ping: 20, team: 'Team 1' },
    ]);
  });

  it('falls back to 2-column "ID, name" lines when ping/team are absent', () => {
    expect(parsePlayerList(PLAYERLIST_FIXTURES.simpleIdAndName)).toEqual([
      { playFabId: PLAYFAB_ID_A, name: 'Bob', ping: null, team: null },
      { playFabId: PLAYFAB_ID_15, name: '', ping: null, team: null },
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

    expect(parseServerInfo(SERVER_INFO_FIXTURES.candidatePriority)).toMatchObject({
      serverName: 'Preferred Server Name',
      map: 'PreferredMap',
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
  it('parses documented Mordhau "There are N seconds" responses from the first non-empty line', () => {
    expect(parseMatchDuration(MATCH_DURATION_FIXTURES.documentedThereAre)).toEqual({
      totalSeconds: 754,
      hours: 0,
      minutes: 12,
      seconds: 34,
    });
    expect(parseMatchDuration(MATCH_DURATION_FIXTURES.documentedThereAreRemaining)).toEqual({
      totalSeconds: 754,
      hours: 0,
      minutes: 12,
      seconds: 34,
    });
    expect(parseMatchDuration(MATCH_DURATION_FIXTURES.documentedThereAreDecimal)).toEqual({
      totalSeconds: 754,
      hours: 0,
      minutes: 12,
      seconds: 34,
    });
    expect(parseMatchDuration(MATCH_DURATION_FIXTURES.documentedMultiline)).toEqual({
      totalSeconds: 754,
      hours: 0,
      minutes: 12,
      seconds: 34,
    });
  });

  it('parses anchored seconds, MM:SS, HH:MM:SS, and unit formats', () => {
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
    expect(parseMatchDuration(MATCH_DURATION_FIXTURES.humanUnitsSecondsOnly)).toEqual({
      totalSeconds: 45,
      hours: 0,
      minutes: 0,
      seconds: 45,
    });
  });

  it('rejects error strings, unanchored text, and unparseable first lines (audit 02 B timeleft)', () => {
    expect(parseMatchDuration(MATCH_DURATION_FIXTURES.unparseableErrorWithUnit)).toBeNull();
    expect(parseMatchDuration(MATCH_DURATION_FIXTURES.unparseableErrorWithTime)).toBeNull();
    expect(parseMatchDuration(MATCH_DURATION_FIXTURES.unparseableFirstLineGarbage)).toBeNull();
    expect(parseMatchDuration(MATCH_DURATION_FIXTURES.unparseableNoMatch)).toBeNull();
    expect(parseMatchDuration(MATCH_DURATION_FIXTURES.unparseableGarbage)).toBeNull();
    expect(parseMatchDuration(MATCH_DURATION_FIXTURES.empty)).toBeNull();
  });
});

describe('parseActorlessPunishment', () => {
  it.each([
    ['Banned', 'ban', ', duration: 1, reason test: one, two.', 1, 'test: one, two'],
    ['Muted', 'mute', ', duration: 1.', 1, null],
    ['Unbanned', 'unban', '', null, null],
    ['Unmuted', 'unmute', '.', null, null],
  ])('parses %s without inventing an actor', (verb, action, suffix, durationMinutes, reason) => {
    expect(
      parseActorlessPunishment('Punishment: ' + verb + ' PlayFab ID ' + PLAYFAB_ID_B + suffix),
    ).toEqual({ action, targetId: PLAYFAB_ID_B, durationMinutes, reason });
  });

  it('parses an actorless kick with punctuation in the player name', () => {
    expect(
      parseActorlessPunishment(
        'Punishment: Kicked player Fred (Jr) (' + PLAYFAB_ID_B + '), reason: offline check.',
      ),
    ).toEqual({
      action: 'kick',
      targetId: PLAYFAB_ID_B,
      durationMinutes: null,
      reason: 'offline check',
    });
  });

  it('leaves named actors and uncaptured formats to other parsers', () => {
    expect(parseActorlessPunishment(PUNISHMENT_FIXTURES.rconAdmin)).toBeNull();
    expect(parseActorlessPunishment('Punishment: Kicked PlayFab ID ' + PLAYFAB_ID_B)).toBeNull();
    expect(parseActorlessPunishment('Punishment: Muted PlayFab ID ' + PLAYFAB_ID_B)).toBeNull();
  });
});
