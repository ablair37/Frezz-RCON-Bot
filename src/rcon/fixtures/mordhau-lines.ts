/**
 * Realistic Mordhau RCON broadcast lines and command responses used by parser tests.
 * Includes "nasty" player names and reasons containing `(`, `)`, `,`, `:`, `"player"`,
 * `"killed"`, and leading `-` characters to guard against old-bot parser bugs.
 */

export const PLAYFAB_ID_A = '1A2B3C4D5E6F7A8B';
export const PLAYFAB_ID_B = '9F8E7D6C5B4A3210';
export const STEAM_ID_C = '76561198012345678';

export const NASTY_NAME_ALL = '-evil (admin), player: killed';
export const NASTY_NAME_PARENS = 'Sir (The) Knight, Jr.';
export const NASTY_NAME_DASH = '-leading-dash: player';
export const NASTY_NAME_KILLED = 'I killed the player (twice), really: yes';

export const LOGIN_FIXTURES = {
  joinWithTimestamp: `Login: 2026.12.14-18.30.00: Player ${PLAYFAB_ID_A} (Alice) logged in`,
  leaveWithTimestamp: `Login: 2026.12.14-18.45.12: Player ${PLAYFAB_ID_A} (Alice) logged out`,
  joinWithoutTimestamp: `Login: Player ${PLAYFAB_ID_B} (Bob) logged in`,
  joinWithoutPlayerWord: `Login: ${STEAM_ID_C} (Charlie) logged in`,
  joinNastyName: `Login: 2026.12.14-18.31.00: Player ${PLAYFAB_ID_A} (${NASTY_NAME_ALL}) logged in`,
  leaveNastyName: `Login: 2026.12.14-18.32.00: Player ${PLAYFAB_ID_B} (${NASTY_NAME_KILLED}) logged out`,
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
  emptyMessage: `Chat: ${PLAYFAB_ID_A}, Alice, (ALL) `,
  commandMessage: `Chat: ${PLAYFAB_ID_A}, ${NASTY_NAME_DASH}, (ALL) -votemap 2`,
  malformed: 'Chat: not-enough-fields',
} as const;

export const PUNISHMENT_FIXTURES = {
  banWithDurationAndReason: `Punishment: Admin Alice (${PLAYFAB_ID_A}) banned player ${PLAYFAB_ID_B} (Duration: 60, Reason: RDM in duel yard)`,
  banPermanentZero: `Punishment: Admin Alice (${PLAYFAB_ID_A}) banned player ${PLAYFAB_ID_B} (Duration: 0, Reason: Cheating)`,
  banPermanentWord: `Punishment: Admin Alice (${PLAYFAB_ID_A}) banned player ${PLAYFAB_ID_B} (Duration: Permanent, Reason: Repeat offender)`,
  banWithTargetName: `Punishment: Admin Alice (${PLAYFAB_ID_A}) banned player ${PLAYFAB_ID_B} (${NASTY_NAME_PARENS}) (Duration: 120, Reason: Griefing)`,
  banNastyAdminAndReason: `Punishment: Admin ${NASTY_NAME_ALL} (${PLAYFAB_ID_A}) banned player ${PLAYFAB_ID_B} (Duration: 30, Reason: killed player (foo): bad, behavior -warn)`,
  unban: `Punishment: Admin Alice (${PLAYFAB_ID_A}) unbanned player ${PLAYFAB_ID_B}`,
  unbanWithTargetName: `Punishment: Admin Alice (${PLAYFAB_ID_A}) unbanned player ${PLAYFAB_ID_B} (${NASTY_NAME_ALL})`,
  kickWithReason: `Punishment: Admin Alice (${PLAYFAB_ID_A}) kicked player ${PLAYFAB_ID_B} (Reason: Votekick)`,
  muteWithDuration: `Punishment: Admin Alice (${PLAYFAB_ID_A}) muted player ${PLAYFAB_ID_B} (Duration: 15)`,
  muteWithReason: `Punishment: Admin Alice (${PLAYFAB_ID_A}) muted player ${PLAYFAB_ID_B} (Duration: 0, Reason: Slurs: repeated, (ALL))`,
  unmute: `Punishment: Admin Alice (${PLAYFAB_ID_A}) unmuted player ${PLAYFAB_ID_B}`,
  rconAdmin: `Punishment: Admin RCON (RCON) kicked player ${PLAYFAB_ID_B} (Reason: AutoMod)`,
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
  killNameFirst: `Killfeed: 2026.12.14-18.35.00: SirGalahad (${PLAYFAB_ID_A}) killed KnightBob (${PLAYFAB_ID_B})`,
  killIdFirst: `Killfeed: 2026.12.14-18.35.01: ${PLAYFAB_ID_A} (SirGalahad) killed ${PLAYFAB_ID_B} (KnightBob)`,
  killNastyNames: `Killfeed: 2026.12.14-18.35.02: ${NASTY_NAME_KILLED} (${PLAYFAB_ID_A}) killed ${NASTY_NAME_ALL} (${PLAYFAB_ID_B})`,
  suicideNameFirst: `Killfeed: 2026.12.14-18.35.03: ${NASTY_NAME_ALL} (${PLAYFAB_ID_A}) committed suicide`,
  suicideIdFirst: `Killfeed: 2026.12.14-18.35.04: ${PLAYFAB_ID_A} (${NASTY_NAME_PARENS}) committed suicide`,
  killNoIds: 'Killfeed: 2026.12.14-18.35.05: BotArcher killed Peasant',
  suicideNoIds: 'Killfeed: Peasant committed suicide',
  malformed: 'Killfeed: something broke',
} as const;

export const PLAYERLIST_FIXTURES = {
  multiPlayerWithNastyNames: [
    `${PLAYFAB_ID_A}, Alice, 42 ms, Team 1`,
    `${PLAYFAB_ID_B}, ${NASTY_NAME_ALL}, 108 ms, Spectator`,
    `${STEAM_ID_C}, Bob, 99 ms, fake, 15ms, Team 0`,
    '',
  ].join('\n'),
  empty: 'There are no players currently connected.\n',
} as const;

export const SERVER_INFO_FIXTURES = {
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
  empty: '',
} as const;

export const MATCH_DURATION_FIXTURES = {
  labelledSeconds: 'Match duration: 1234',
  labelledFloatSeconds: 'Match duration: 754.82',
  bareSeconds: '90',
  withUnitSeconds: 'Remaining match duration: 3661 seconds',
  mmss: 'Match duration: 12:34',
  hhmmss: 'Match duration: 1:05:09',
  humanUnits: '1h 12m 34s',
  unparseableNoMatch: 'No active match',
  unparseableGarbage: 'Error: unknown command',
  empty: '   ',
} as const;
