/**
 * Mordhau RCON broadcast lines and command responses used by parser tests.
 *
 * Lines marked "documented (legacy Schweppes)" come from the legacy bot's source comments
 * (`schweppes-rcon/src/structures/Rcon.ts`); lines marked "synthetic / unverified" exercise
 * alternative or defensive layouts until replaced with live server captures.
 *
 * Includes "nasty" player names and reasons containing `(`, `)`, `,`, `:`, `"player"`,
 * `"killed"`, and leading `-` characters to guard against old-bot parser bugs.
 */

export const PLAYFAB_ID_A = '8DB047B901A3A6D0'; // 16-char PlayFab ID
export const PLAYFAB_ID_B = '7443E1C34D59DDEC'; // 16-char PlayFab ID
export const PLAYFAB_ID_15 = '909275ECE8FEDDB'; // 15-char PlayFab ID (documented legacy)
export const STEAM_ID_C = '76561198012345678'; // 17-digit Steam64 ID
export const PLAYFAB_ID_CAPTURED = '3FAE9A315322BDE9'; // From a live killfeed capture (#207)

export const NASTY_NAME_ALL = '-evil (admin), player: killed';
export const NASTY_NAME_PARENS = 'Sir (The) Knight, Jr.';
export const NASTY_NAME_DASH = '-leading-dash: player';
export const NASTY_NAME_KILLED = 'I killed the player (twice), really: yes';

export const LOGIN_FIXTURES = {
  // Documented (legacy Schweppes Rcon.ts:1729): `<name> (<ID>) logged in|out`
  joinDocumented: `Login: 2023.01.01-12.00.00: Rebus34 (${PLAYFAB_ID_A}) logged in`,
  leaveDocumented: `Login: 2023.01.01-12.15.42: SirGalahad (${PLAYFAB_ID_A}) logged out`,
  join15CharPlayFab: `Login: 2023.01.01-12.01.00: [NFD] Schweppes (${PLAYFAB_ID_15}) logged in`,
  joinSteamId: `Login: Charlie (${STEAM_ID_C}) logged in`,
  joinWithoutTimestamp: `Login: Bob (${PLAYFAB_ID_B}) logged in`,
  joinParensName: `Login: 2026.12.14-18.30.00: ${NASTY_NAME_PARENS} (${PLAYFAB_ID_A}) logged in`,
  joinNastyName: `Login: 2026.12.14-18.31.00: ${NASTY_NAME_ALL} (${PLAYFAB_ID_A}) logged in`,
  leaveNastyName: `Login: 2026.12.14-18.32.00: ${NASTY_NAME_KILLED} (${PLAYFAB_ID_B}) logged out`,
  joinNameTrailingSpaces: `Login: 2026.12.14-18.30.01: Foo (Bar) (${PLAYFAB_ID_A}) logged in`,
  joinEmptyName: `Login: 2026.12.14-18.33.00: (${PLAYFAB_ID_A}) logged in`,
  joinEmptyNameExtraSpace: `Login: 2026.12.14-18.33.01:  (${PLAYFAB_ID_A}) logged in`,
  // Malformed / short ID should not parse
  malformedShortId: 'Login: 2023.01.01-12.00.00: Rebus34 (12345) logged in',
  malformed: 'Login: something completely unexpected',
} as const;

export const CHAT_FIXTURES = {
  allSimple: `Chat: ${PLAYFAB_ID_A}, Alice, (ALL) hello everyone`,
  teamChannel: `Chat: ${PLAYFAB_ID_A}, Alice, (TEAM) flank left!`,
  localChannel: `Chat: ${PLAYFAB_ID_A}, Alice, (LOCAL) duel?`,
  spectatorChannel: `Chat: ${PLAYFAB_ID_A}, Alice, (SPECTATOR) nice parry`,
  adminChannel: `Chat: ${PLAYFAB_ID_A}, Alice, (ADMIN) watch ${PLAYFAB_ID_B}`,
  multipleColonsAndCommas: `Chat: ${PLAYFAB_ID_A}, Alice, (ALL) time: 12:30:00, score: 10, 20: gg`,
  nastyNameAndMessage: `Chat: ${PLAYFAB_ID_A}, ${NASTY_NAME_ALL}, (ALL) -ban (fake): player, killed (TEAM) ok`,
  nastyParensInName: `Chat: ${PLAYFAB_ID_B}, ${NASTY_NAME_PARENS}, (TEAM) hold the gate`,
  emptyName: `Chat: ${PLAYFAB_ID_A}, , (ALL) hi`,
  emptyMessage: `Chat: ${PLAYFAB_ID_A}, Alice, (ALL) `,
  commandMessage: `Chat: ${PLAYFAB_ID_A}, ${NASTY_NAME_DASH}, (ALL) -votemap 2`,
  // Known format ambiguity: `, (TEAM) ` inside a player name cannot be distinguished from the channel delimiter.
  ambiguousChannelInName: `Chat: ${PLAYFAB_ID_A}, Bob, (TEAM) fake, (ALL) real message`,
  malformed: 'Chat: not-enough-fields',
} as const;

export const PUNISHMENT_FIXTURES = {
  banWithDurationAndReason: `Punishment: Admin Alice (${PLAYFAB_ID_A}) banned player ${PLAYFAB_ID_B} (Duration: 60, Reason: RDM in duel yard)`,
  banDecimalDuration: `Punishment: Admin Alice (${PLAYFAB_ID_A}) banned player ${PLAYFAB_ID_B} (Duration: 1.5, Reason: RDM)`,
  banDecimalProseDuration: `Punishment: Admin Alice (${PLAYFAB_ID_A}) banned player ${PLAYFAB_ID_B} for 10.5 minutes (Reason: Teamkilling)`,
  banDecimalProseUnparenReason: `Punishment: Admin Alice (${PLAYFAB_ID_A}) banned player ${PLAYFAB_ID_B} for 10.5 minutes Reason: Griefing`,
  banInvalidDurationWithReason: `Punishment: Admin Alice (${PLAYFAB_ID_A}) banned player ${PLAYFAB_ID_B} (Duration: unknown, Reason: Still keep reason)`,
  banPermanentZero: `Punishment: Admin Alice (${PLAYFAB_ID_A}) banned player ${PLAYFAB_ID_B} (Duration: 0, Reason: Cheating)`,
  banPermanentWord: `Punishment: Admin Alice (${PLAYFAB_ID_A}) banned player ${PLAYFAB_ID_B} (Duration: Permanent, Reason: Repeat offender)`,
  banWithTargetName: `Punishment: Admin Alice (${PLAYFAB_ID_A}) banned player ${PLAYFAB_ID_B} (${NASTY_NAME_PARENS}) (Duration: 120, Reason: Griefing)`,
  banNastyAdminAndReason: `Punishment: Admin ${NASTY_NAME_ALL} (${PLAYFAB_ID_A}) banned player ${PLAYFAB_ID_B} (Duration: 30, Reason: killed player (foo): bad, behavior -warn)`,
  unban: `Punishment: Admin Alice (${PLAYFAB_ID_A}) unbanned player ${PLAYFAB_ID_B}`,
  unbanWithTargetName: `Punishment: Admin Alice (${PLAYFAB_ID_A}) unbanned player ${PLAYFAB_ID_B} (${NASTY_NAME_ALL})`,
  kickWithReason: `Punishment: Admin Alice (${PLAYFAB_ID_A}) kicked player ${PLAYFAB_ID_B} (Reason: Vote kick.)`,
  muteWithDuration: `Punishment: Admin Alice (${PLAYFAB_ID_A}) muted player ${PLAYFAB_ID_B} (Duration: 15)`,
  muteWithReason: `Punishment: Admin Alice (${PLAYFAB_ID_A}) muted player ${PLAYFAB_ID_B} (Duration: 0, Reason: Slurs: repeated, (ALL))`,
  unmute: `Punishment: Admin Alice (${PLAYFAB_ID_A}) unmuted player ${PLAYFAB_ID_B}`,
  rconAdmin: `Punishment: Admin RCON (RCON) kicked player ${PLAYFAB_ID_B} (Reason: AutoMod)`,
  // Documented legacy server-side unban (Rcon.ts:1801) — not an Admin punishment, currently returns unknown.
  serverSideUnban: `Punishment: Unbanned PlayFab ID ${PLAYFAB_ID_B}`,
  malformed: 'Punishment: Player was votekicked without admin',
} as const;

export const MATCH_STATE_FIXTURES = {
  waitingToStart: 'MatchState: Waiting to start',
  inProgress: 'MatchState: In progress',
  waitingPostMatch: 'MatchState: Waiting post match',
  leavingMap: 'MatchState: Leaving map',
  customState: 'MatchState: Aborted',
  emptyState: 'MatchState:   ',
} as const;

export const KILLFEED_FIXTURES = {
  // Documented (legacy Schweppes Rcon.ts:2026, 2077): ID-first `<ID> (<Name>) killed <ID> (<Name>)`
  killDocumentedLegacy: `Killfeed: 2023.01.01-12.05.00: ${PLAYFAB_ID_15} ([NFD] Schweppes) killed ${PLAYFAB_ID_B} (]ppp[ Rift)`,
  killIdFirst: `Killfeed: 2026.12.14-18.35.01: ${PLAYFAB_ID_A} (SirGalahad) killed ${PLAYFAB_ID_B} (KnightBob)`,
  killIdFirstHexDisplayNames:
    'Killfeed: 2026.12.14-18.35.00: 1A2B3C4D5E6F7A8B (AAAAAAAAAAAAAAAA) killed 9F8E7D6C5B4A3210 (BBBBBBBBBBBBBBBB)',
  killIdFirstNastyNames: `Killfeed: 2026.12.14-18.35.02: ${PLAYFAB_ID_A} (${NASTY_NAME_KILLED}) killed ${PLAYFAB_ID_B} (${NASTY_NAME_ALL})`,
  suicideIdFirst: `Killfeed: 2026.12.14-18.35.04: ${PLAYFAB_ID_A} (${NASTY_NAME_PARENS}) committed suicide`,
  suicideIdFirstHexDisplayName:
    'Killfeed: 2026.12.14-18.35.04: 1A2B3C4D5E6F7A8B (AAAAAAAAAAAAAAAA) committed suicide',
  // Synthetic / unverified name-first fallback
  killNameFirst: `Killfeed: 2026.12.14-18.35.00: SirGalahad (${PLAYFAB_ID_A}) killed KnightBob (${PLAYFAB_ID_B})`,
  killNameFirstNastyNames: `Killfeed: 2026.12.14-18.35.02: ${NASTY_NAME_KILLED} (${PLAYFAB_ID_A}) killed ${NASTY_NAME_ALL} (${PLAYFAB_ID_B})`,
  suicideNameFirst: `Killfeed: 2026.12.14-18.35.03: ${NASTY_NAME_ALL} (${PLAYFAB_ID_A}) committed suicide`,
  // Bots have no ID: Mordhau leaves the ID slot empty, so the name follows a double space.
  // Live capture (test run #1, #207, packet id 54323): a player kills the "Poobah Jr" bot.
  killBotVictimCaptured: `Killfeed: 2026.12.18-22.13.19: ${PLAYFAB_ID_CAPTURED} (Fred Flintstone) killed  (Poobah Jr)`,
  // Same empty-slot layout as the capture, for the other bot positions
  killBotKiller: `Killfeed: 2026.12.18-22.14.02:  (Poobah Jr) killed ${PLAYFAB_ID_CAPTURED} (Fred Flintstone)`,
  killBotKillsBot: 'Killfeed: 2026.12.18-22.14.30:  (Poobah Jr) killed  (Poobah Sr)',
  suicideBot: 'Killfeed: 2026.12.18-22.15.00:  (Poobah Jr) committed suicide',
  // A bot slot needs a name, and a present ID must still be a full ID
  malformedBotEmptyName: `Killfeed: 2026.12.18-22.15.10: ${PLAYFAB_ID_CAPTURED} (Fred Flintstone) killed  ()`,
  malformedBotSuicideEmptyName: 'Killfeed: 2026.12.18-22.15.11:  () committed suicide',
  malformedBotKillerShortVictimId:
    'Killfeed: 2026.12.18-22.15.12:  (Poobah Jr) killed 3FAE9A3153 (Fred Flintstone)',
  // No-ID lines (bots / unverified)
  killNoIds: 'Killfeed: 2026.12.14-18.35.05: BotArcher killed Peasant',
  suicideNoIds: 'Killfeed: Peasant committed suicide',
  // Malformed / short parenthesized IDs must return unknown rather than falling through to no-ID regexes
  malformedShortIdSuicide:
    'Killfeed: 2026.12.14-18.35.06: 909275ECE8F ([NFD] Schweppes) committed suicide',
  malformedShortIdKill:
    'Killfeed: 2026.12.14-18.35.07: 909275ECE8F ([NFD] Schweppes) killed 7443E1C34D5 (]ppp[ Rift)',
  malformed: 'Killfeed: something broke',
} as const;

export const PLAYERLIST_FIXTURES = {
  // Synthetic / unverified 4-column playerlist format
  multiPlayerWithNastyNames: [
    `${PLAYFAB_ID_A}, Alice, 42 ms, Team 1`,
    `${PLAYFAB_ID_B}, ${NASTY_NAME_ALL}, 108 ms, Spectator`,
    `${STEAM_ID_C}, Bob, 99 ms, fake, 15ms, Team 0`,
    `${PLAYFAB_ID_15}, , 20 ms, Team 1`,
    '',
  ].join('\n'),
  // 2-column `ID, name` fallback format
  simpleIdAndName: [`${PLAYFAB_ID_A}, Bob`, `${PLAYFAB_ID_15}, `, ''].join('\n'),
  empty: 'There are no players currently connected.\n',
} as const;

export const SERVER_INFO_FIXTURES = {
  // Synthetic / unverified key-value format; live Mordhau `info` layout should be confirmed against a real server
  standard: [
    "Server Name: Fred's Fights EU #1: Duels (24/7)",
    'Map: Contraband',
    'Gamemode: Skirmish',
    'Players: 14 / 32',
    'Server Version: 1.0.29',
  ].join('\n'),
  reorderedAndSplitCounts: [
    'Gamemode: Deathmatch',
    'Max Players: 48',
    'Players: 22',
    'Current Map: Tourney',
    'Hostname: NA #1 - FFA: No Rules',
  ].join('\n'),
  candidatePriority: [
    'Name: Fallback Name',
    'Server Name: Preferred Server Name',
    'Current Map: FallbackMap',
    'Map: PreferredMap',
  ].join('\n'),
  empty: '',
} as const;

export const MATCH_DURATION_FIXTURES = {
  // Documented (legacy Schweppes Rcon.ts:441-444): first line `There are <N> seconds`
  documentedThereAre: 'There are 754 seconds',
  documentedThereAreRemaining: 'There are 754 seconds remaining',
  documentedThereAreDecimal: 'There are 754.82 seconds remaining',
  documentedMultiline: '\n  \nThere are 754 seconds remaining\nError 5s\nExtra trailing output',
  // Synthetic / alternative formats
  labelledSeconds: 'Match duration: 1234',
  labelledFloatSeconds: 'Match duration: 754.82',
  bareSeconds: '90',
  withUnitSeconds: 'Remaining match duration: 3661 seconds',
  mmss: 'Match duration: 12:34',
  hhmmss: 'Match duration: 1:05:09',
  humanUnits: '1h 12m 34s',
  humanUnitsSecondsOnly: '45s',
  // Error / unparseable responses that must return null
  unparseableErrorWithUnit: 'Error 5s',
  unparseableErrorWithTime: 'Failed at 12:34',
  unparseableFirstLineGarbage: 'Error: failed to read\nThere are 754 seconds remaining',
  unparseableNoMatch: 'No active match',
  unparseableGarbage: 'Error: unknown command',
  empty: '   ',
} as const;

export const ADMINLIST_FIXTURES = {
  // Documented real Mordhau empty reply (confirmed in review): `No admins found in admin list`
  emptyMordhau: 'No admins found in admin list\n',
  emptyBlank: '',
  // Documented bare PlayFab IDs (16-char and 15-char)
  populatedBareIds: `${PLAYFAB_ID_A}\n${PLAYFAB_ID_B}\n${PLAYFAB_ID_15}\n`,
  // Alternative `ID, Name` and Steam64 formats, including nasty names and error keywords
  populatedWithNames: [
    `${PLAYFAB_ID_A}, Alice`,
    `${PLAYFAB_ID_B}, ${NASTY_NAME_ALL}`,
    `${STEAM_ID_C}, Charlie`,
  ].join('\n'),
  populatedWithErrorWordNames: [`${PLAYFAB_ID_A}, Error`, `${PLAYFAB_ID_B}, Invalid Knight`].join(
    '\n',
  ),
  // Ambiguous / error / truncated replies that must be rejected
  ambiguousStartupEmpty: 'No admins loaded yet, server still starting',
  errorNotAuthenticated: 'Error: not authenticated',
  errorUnknownCommand: 'Unknown command: adminlist',
  truncatedShortFragment: `${PLAYFAB_ID_A}\n0123456789ABC`,
  truncatedSplitUtf8: `${PLAYFAB_ID_A}, Alice\n${PLAYFAB_ID_B}, Bob\uFFFD`,
} as const;
