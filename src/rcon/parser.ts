/**
 * Mordhau RCON broadcast and command-response parsers.
 *
 * All parsers anchor on fixed structural tokens (IDs, trailing literals, or first
 * key separator) rather than splitting on punctuation, because Mordhau player names
 * and reasons may freely contain `(`, `)`, `,`, `:`, `"player"`, `"killed"`, and a
 * leading `-`.
 */

export type LoginAction = 'in' | 'out';

export interface LoginBroadcastEvent {
  type: 'login';
  action: LoginAction;
  playFabId: string;
  name: string;
  timestamp: string | null;
  raw: string;
}

export interface ChatBroadcastEvent {
  type: 'chat';
  playFabId: string;
  name: string;
  channel: string;
  message: string;
  raw: string;
}

export type PunishmentAction = 'ban' | 'unban' | 'kick' | 'mute' | 'unmute';

export interface PunishmentBroadcastEvent {
  type: 'punishment';
  action: PunishmentAction;
  adminName: string;
  adminId: string;
  targetId: string;
  targetName: string | null;
  /** Duration in minutes (`0` = permanent), or `null` when not applicable/present. */
  durationMinutes: number | null;
  reason: string | null;
  raw: string;
}

export type NormalizedMatchState =
  'waiting_to_start' | 'in_progress' | 'waiting_post_match' | 'leaving_map' | 'other';

export interface MatchStateBroadcastEvent {
  type: 'match_state';
  state: NormalizedMatchState;
  /** State label with the `"MatchState: "` prefix stripped. */
  rawState: string;
  raw: string;
}

export interface KillfeedBroadcastEvent {
  type: 'killfeed';
  suicide: boolean;
  killerName: string | null;
  killerId: string | null;
  victimName: string;
  victimId: string | null;
  timestamp: string | null;
  raw: string;
}

export interface UnknownBroadcastEvent {
  type: 'unknown';
  raw: string;
}

export type RconBroadcastEvent =
  | LoginBroadcastEvent
  | ChatBroadcastEvent
  | PunishmentBroadcastEvent
  | MatchStateBroadcastEvent
  | KillfeedBroadcastEvent
  | UnknownBroadcastEvent;

export interface PlayerListEntry {
  playFabId: string;
  name: string;
  ping: number | null;
  team: string | null;
}

export interface ServerInfo {
  serverName: string | null;
  map: string | null;
  gamemode: string | null;
  players: number | null;
  maxPlayers: number | null;
  raw: Record<string, string>;
}

export interface MatchDuration {
  totalSeconds: number;
  hours: number;
  minutes: number;
  seconds: number;
}

const TIMESTAMP_PATTERN =
  '(?:(?<timestamp>\\d{4}\\.\\d{2}\\.\\d{2}-\\d{2}\\.\\d{2}\\.\\d{2}):\\s*)?';
const ID_PATTERN = '[A-Za-z0-9]{8,24}';
/** PlayFab IDs (14–20 hex chars) or Steam64 IDs (17 digits). */
const HEX_OR_STEAM_ID_PATTERN = '(?:[0-9A-Fa-f]{14,20}|\\d{17})';

// Documented Mordhau/Schweppes Login layout: `<name> (<PlayFab/Steam ID>) logged in|out`.
// Anchoring on the trailing `(<ID>) logged (in|out)` handles empty names and names with parens/spaces/punctuation.
const LOGIN_RE = new RegExp(
  `^Login:\\s*${TIMESTAMP_PATTERN}(?:(?<name>.*)\\s+)?\\((?<playFabId>${HEX_OR_STEAM_ID_PATTERN})\\)\\s+logged\\s+(?<action>in|out)$`,
);

const CHAT_PREFIX_RE = new RegExp(`^Chat:\\s*(?<playFabId>${ID_PATTERN}),\\s+(?<rest>.*)$`);
const CHAT_KNOWN_CHANNEL_RE =
  /^(?<name>.*?),\s+\((?<channel>ALL|TEAM|LOCAL|SPECTATOR|ADMIN|GLOBAL)\)(?:\s(?<message>.*))?$/i;
const CHAT_FALLBACK_CHANNEL_RE =
  /^(?<name>.*?),\s+\((?<channel>[A-Za-z0-9_-]+)\)(?:\s(?<message>.*))?$/;

const PUNISHMENT_ADMIN_RE = new RegExp(
  `^Punishment:\\s*Admin\\s+(?<adminName>.+?)\\s+\\((?<adminId>[A-Za-z0-9]+)\\)\\s+(?<verb>banned|unbanned|kicked|muted|unmuted)\\s+player\\s+(?<targetId>${ID_PATTERN})(?:\\s+(?<rest>.*))?$`,
);

const PUNISHMENT_VERB_MAP: Record<string, PunishmentAction> = {
  banned: 'ban',
  unbanned: 'unban',
  kicked: 'kick',
  muted: 'mute',
  unmuted: 'unmute',
};

const MATCH_STATE_PREFIX_RE = /^MatchState:\s*(?<state>.+)$/;

// Documented Mordhau/Schweppes Killfeed layout is ID-first: `<ID> (<Name>) killed <ID> (<Name>)`
// and `<ID> (<Name>) committed suicide`. ID-first is always checked before name-first so a hex
// display name like `1A2B3C4D5E6F7A8B (AAAAAAAAAAAAAAAA)` never swaps ID and name.
const KILLFEED_SUICIDE_ID_FIRST_RE = new RegExp(
  `^Killfeed:\\s*${TIMESTAMP_PATTERN}(?<victimId>${HEX_OR_STEAM_ID_PATTERN})\\s+\\((?<victimName>.*)\\)\\s+committed\\s+suicide$`,
);
const KILLFEED_SUICIDE_NAME_FIRST_RE = new RegExp(
  `^Killfeed:\\s*${TIMESTAMP_PATTERN}(?:(?<victimName>.*?)\\s+)?\\((?<victimId>${HEX_OR_STEAM_ID_PATTERN})\\)\\s+committed\\s+suicide$`,
);
const KILLFEED_KILL_ID_FIRST_RE = new RegExp(
  `^Killfeed:\\s*${TIMESTAMP_PATTERN}(?<killerId>${HEX_OR_STEAM_ID_PATTERN})\\s+\\((?<killerName>.*)\\)\\s+killed\\s+(?<victimId>${HEX_OR_STEAM_ID_PATTERN})\\s+\\((?<victimName>.*)\\)$`,
);
const KILLFEED_KILL_NAME_FIRST_RE = new RegExp(
  `^Killfeed:\\s*${TIMESTAMP_PATTERN}(?:(?<killerName>.*?)\\s+)?\\((?<killerId>${HEX_OR_STEAM_ID_PATTERN})\\)\\s+killed\\s+(?:(?<victimName>.*?)\\s+)?\\((?<victimId>${HEX_OR_STEAM_ID_PATTERN})\\)$`,
);
// Bots have no ID: Mordhau leaves the ID slot empty but keeps its spacing, e.g.
// `<ID> (<Name>) killed  (<Bot>)` (captured live, #207). Either slot may be empty here.
// Tried only after every pattern above, so a line with both IDs parses exactly as before.
const KILLFEED_KILL_BOT_RE = new RegExp(
  `^Killfeed:\\s*${TIMESTAMP_PATTERN}(?:(?<killerId>${HEX_OR_STEAM_ID_PATTERN})\\s+)?\\((?<killerName>.*)\\)\\s+killed\\s+(?:(?<victimId>${HEX_OR_STEAM_ID_PATTERN})\\s+)?\\((?<victimName>.*)\\)$`,
);
const KILLFEED_SUICIDE_BOT_RE = new RegExp(
  `^Killfeed:\\s*${TIMESTAMP_PATTERN}\\((?<victimName>.*)\\)\\s+committed\\s+suicide$`,
);
const KILLFEED_SUICIDE_NO_ID_RE = new RegExp(
  `^Killfeed:\\s*${TIMESTAMP_PATTERN}(?<victimName>.+?)\\s+committed\\s+suicide$`,
);
const KILLFEED_KILL_NO_ID_RE = new RegExp(
  `^Killfeed:\\s*${TIMESTAMP_PATTERN}(?<killerName>.+?)\\s+killed\\s+(?<victimName>.+)$`,
);
const KILLFEED_HAS_PAREN_GROUP_RE = /\([^)]*\)/;

const PLAYERLIST_LINE_RE = new RegExp(
  `^(?<playFabId>${ID_PATTERN}),(?:\\s(?<name>.*))?,\\s+(?<ping>-?\\d+)\\s*(?:ms)?,\\s+(?<team>[^,]+)$`,
);
const PLAYERLIST_SIMPLE_LINE_RE = new RegExp(
  `^(?<playFabId>${HEX_OR_STEAM_ID_PATTERN}),(?:\\s(?<name>.*))?$`,
);

function normalizeLine(raw: string): string {
  return raw.replace(/\0+$/g, '').replace(/^[\r\n]+|[\r\n]+$/g, '');
}

export function parseLoginBroadcast(raw: string): LoginBroadcastEvent | null {
  const line = normalizeLine(raw);
  const match = LOGIN_RE.exec(line);
  if (!match?.groups) {
    return null;
  }
  const { playFabId, name, action, timestamp } = match.groups;
  if (!playFabId || (action !== 'in' && action !== 'out')) {
    return null;
  }
  return {
    type: 'login',
    action,
    playFabId,
    name: name ?? '',
    timestamp: timestamp ?? null,
    raw: line,
  };
}

export function parseChatBroadcast(raw: string): ChatBroadcastEvent | null {
  const line = normalizeLine(raw);
  const prefix = CHAT_PREFIX_RE.exec(line);
  if (!prefix?.groups) {
    return null;
  }
  const { playFabId, rest } = prefix.groups;
  if (!playFabId || rest === undefined) {
    return null;
  }

  const body = CHAT_KNOWN_CHANNEL_RE.exec(rest) ?? CHAT_FALLBACK_CHANNEL_RE.exec(rest);
  if (!body?.groups) {
    return null;
  }
  const { name, channel, message } = body.groups;
  if (name === undefined || !channel) {
    return null;
  }
  return {
    type: 'chat',
    playFabId,
    name,
    channel: channel.toUpperCase(),
    message: message ?? '',
    raw: line,
  };
}

function parsePunishmentDetails(rest: string | undefined): {
  targetName: string | null;
  durationMinutes: number | null;
  reason: string | null;
} {
  if (!rest) {
    return { targetName: null, durationMinutes: null, reason: null };
  }
  const trimmed = rest.trim();
  if (!trimmed) {
    return { targetName: null, durationMinutes: null, reason: null };
  }

  let targetName: string | null = null;
  let meta: string | null = null;

  const metaMatch = /^(?:\((?<targetName>.+)\)\s+)?\((?<meta>(?:Duration|Reason):.*)\)$/i.exec(
    trimmed,
  );
  if (metaMatch?.groups) {
    targetName = metaMatch.groups.targetName ?? null;
    meta = metaMatch.groups.meta ?? null;
  } else {
    const nameOnlyMatch = /^\((?<targetName>.+)\)$/.exec(trimmed);
    if (nameOnlyMatch?.groups?.targetName) {
      targetName = nameOnlyMatch.groups.targetName;
    }
  }

  let durationMinutes: number | null = null;
  let reason: string | null = null;

  if (meta) {
    const durationAndReason =
      /^Duration:\s*(?<duration>[^,]*?)(?:,\s*Reason:\s*(?<reason>.*))?$/i.exec(meta);
    if (durationAndReason?.groups) {
      const rawDuration = durationAndReason.groups.duration?.trim();
      if (rawDuration) {
        if (/^permanent$/i.test(rawDuration)) {
          durationMinutes = 0;
        } else {
          const numericDuration = /^(?<num>-?\d+(?:\.\d+)?)(?:\s*(?:minutes?|mins?|m))?$/i.exec(
            rawDuration,
          );
          if (numericDuration?.groups?.num) {
            durationMinutes = Number(numericDuration.groups.num);
          }
        }
      }
      if (durationAndReason.groups.reason !== undefined) {
        reason = durationAndReason.groups.reason.trim() || null;
      }
    } else {
      const reasonOnly = /^Reason:\s*(?<reason>.*)$/i.exec(meta);
      if (reasonOnly?.groups?.reason !== undefined) {
        reason = reasonOnly.groups.reason.trim() || null;
      }
    }
  } else {
    const proseDurationAndReason =
      /^(?:\((?<targetName>.+)\)\s+)?for\s+(?<duration>-?\d+(?:\.\d+)?)\s+(?:minutes?|mins?)(?:\s*\(\s*Reason:\s*(?<parenReason>.*)\)|\s*,?\s*Reason:\s*(?<reason>.*))?$/i.exec(
        trimmed,
      );
    if (proseDurationAndReason?.groups) {
      targetName = proseDurationAndReason.groups.targetName ?? targetName;
      if (proseDurationAndReason.groups.duration) {
        durationMinutes = Number(proseDurationAndReason.groups.duration);
      }
      const parsedReason =
        proseDurationAndReason.groups.parenReason ?? proseDurationAndReason.groups.reason;
      if (parsedReason !== undefined) {
        reason = parsedReason.trim() || null;
      }
    }
  }

  return { targetName, durationMinutes, reason };
}

/** An RCON punishment notification that carries no identity for the issuer. */
export interface ActorlessPunishment {
  action: PunishmentAction;
  targetId: string;
  durationMinutes: number | null;
  reason: string | null;
}

const ACTORLESS_KICK_RE =
  /^Punishment:\s*Kicked player .+? \((?<target>[0-9A-Fa-f]{14,16})\)(?:,\s*reason:\s*(?<reason>.+?))?\.?$/;
const ACTORLESS_APPLY_RE =
  /^Punishment:\s*(?<verb>Banned|Muted) PlayFab ID (?<target>[0-9A-Fa-f]{14,16}),\s*duration:\s*(?<duration>\d+)(?:,\s*reason\s+(?<reason>.+?))?\.?$/;
const ACTORLESS_REMOVE_RE =
  /^Punishment:\s*(?<verb>Unbanned|Unmuted) PlayFab ID (?<target>[0-9A-Fa-f]{14,16})\.?$/;

/** Parse only the observed actorless forms. This does not identify the sender. */
export function parseActorlessPunishment(raw: string): ActorlessPunishment | null {
  const line = normalizeLine(raw);
  const kick = ACTORLESS_KICK_RE.exec(line)?.groups;
  if (kick?.target) {
    return {
      action: 'kick',
      targetId: kick.target.toUpperCase(),
      durationMinutes: null,
      reason: kick.reason?.trim() || null,
    };
  }
  const apply = ACTORLESS_APPLY_RE.exec(line)?.groups;
  if (apply?.target && apply.duration !== undefined) {
    const durationMinutes = Number(apply.duration);
    if (!Number.isSafeInteger(durationMinutes)) return null;
    return {
      action: apply.verb === 'Banned' ? 'ban' : 'mute',
      targetId: apply.target.toUpperCase(),
      durationMinutes,
      reason: apply.reason?.trim() || null,
    };
  }
  const remove = ACTORLESS_REMOVE_RE.exec(line)?.groups;
  return remove?.target
    ? {
        action: remove.verb === 'Unbanned' ? 'unban' : 'unmute',
        targetId: remove.target.toUpperCase(),
        durationMinutes: null,
        reason: null,
      }
    : null;
}

export function parsePunishmentBroadcast(raw: string): PunishmentBroadcastEvent | null {
  const line = normalizeLine(raw);
  const match = PUNISHMENT_ADMIN_RE.exec(line);
  if (!match?.groups) {
    return null;
  }
  const { adminName, adminId, verb, targetId, rest } = match.groups;
  if (!adminName || !adminId || !verb || !targetId) {
    return null;
  }
  const action = PUNISHMENT_VERB_MAP[verb];
  if (!action) {
    return null;
  }

  const { targetName, durationMinutes, reason } = parsePunishmentDetails(rest);
  return {
    type: 'punishment',
    action,
    adminName,
    adminId,
    targetId,
    targetName,
    durationMinutes,
    reason,
    raw: line,
  };
}

export function parseMatchStateBroadcast(raw: string): MatchStateBroadcastEvent | null {
  const line = normalizeLine(raw);
  const match = MATCH_STATE_PREFIX_RE.exec(line);
  if (!match?.groups?.state) {
    return null;
  }
  const rawState = match.groups.state.trim();
  if (!rawState) {
    return null;
  }

  let state: NormalizedMatchState;
  switch (rawState.toLowerCase()) {
    case 'waiting to start':
      state = 'waiting_to_start';
      break;
    case 'in progress':
      state = 'in_progress';
      break;
    case 'waiting post match':
      state = 'waiting_post_match';
      break;
    case 'leaving map':
      state = 'leaving_map';
      break;
    default:
      state = 'other';
      break;
  }

  return {
    type: 'match_state',
    state,
    rawState,
    raw: line,
  };
}

export function parseKillfeedBroadcast(raw: string): KillfeedBroadcastEvent | null {
  const line = normalizeLine(raw);

  // Check documented Mordhau ID-first patterns before name-first fallbacks so a
  // hexadecimal display name can never swap killer/victim IDs and names.
  const killIdFirst = KILLFEED_KILL_ID_FIRST_RE.exec(line);
  if (killIdFirst?.groups) {
    const { killerId, killerName, victimId, victimName, timestamp } = killIdFirst.groups;
    if (killerId && killerName !== undefined && victimId && victimName !== undefined) {
      return {
        type: 'killfeed',
        suicide: false,
        killerName,
        killerId,
        victimName,
        victimId,
        timestamp: timestamp ?? null,
        raw: line,
      };
    }
  }

  const killNameFirst = KILLFEED_KILL_NAME_FIRST_RE.exec(line);
  if (killNameFirst?.groups) {
    const { killerName, killerId, victimName, victimId, timestamp } = killNameFirst.groups;
    if (killerId && victimId) {
      return {
        type: 'killfeed',
        suicide: false,
        killerName: killerName ?? '',
        killerId,
        victimName: victimName ?? '',
        victimId,
        timestamp: timestamp ?? null,
        raw: line,
      };
    }
  }

  const suicideIdFirst = KILLFEED_SUICIDE_ID_FIRST_RE.exec(line);
  if (suicideIdFirst?.groups) {
    const { victimId, victimName, timestamp } = suicideIdFirst.groups;
    if (victimId && victimName !== undefined) {
      return {
        type: 'killfeed',
        suicide: true,
        killerName: null,
        killerId: null,
        victimName,
        victimId,
        timestamp: timestamp ?? null,
        raw: line,
      };
    }
  }

  const suicideNameFirst = KILLFEED_SUICIDE_NAME_FIRST_RE.exec(line);
  if (suicideNameFirst?.groups) {
    const { victimName, victimId, timestamp } = suicideNameFirst.groups;
    if (victimId) {
      return {
        type: 'killfeed',
        suicide: true,
        killerName: null,
        killerId: null,
        victimName: victimName ?? '',
        victimId,
        timestamp: timestamp ?? null,
        raw: line,
      };
    }
  }

  // Bot (empty-ID) slots: a slot without an ID must still carry a name, or the line is malformed.
  const killBot = KILLFEED_KILL_BOT_RE.exec(line);
  if (killBot?.groups) {
    const { killerId, killerName = '', victimId, victimName = '', timestamp } = killBot.groups;
    if ((killerId || killerName.trim()) && (victimId || victimName.trim())) {
      return {
        type: 'killfeed',
        suicide: false,
        killerName,
        killerId: killerId ?? null,
        victimName,
        victimId: victimId ?? null,
        timestamp: timestamp ?? null,
        raw: line,
      };
    }
  }

  const suicideBot = KILLFEED_SUICIDE_BOT_RE.exec(line);
  if (suicideBot?.groups?.victimName?.trim()) {
    return {
      type: 'killfeed',
      suicide: true,
      killerName: null,
      killerId: null,
      victimName: suicideBot.groups.victimName,
      victimId: null,
      timestamp: suicideBot.groups.timestamp ?? null,
      raw: line,
    };
  }

  // Only allow the no-ID fallback when the line contains no parenthesized `(...)` groups;
  // otherwise a line with a malformed/short ID like `909275ECE8F (Name)` would silently
  // misparse the ID into the player name instead of returning unknown.
  if (KILLFEED_HAS_PAREN_GROUP_RE.test(line)) {
    return null;
  }

  // Fallback for killfeed lines without IDs (e.g. bots or older Mordhau servers).
  const suicideNoId = KILLFEED_SUICIDE_NO_ID_RE.exec(line);
  if (suicideNoId?.groups?.victimName) {
    return {
      type: 'killfeed',
      suicide: true,
      killerName: null,
      killerId: null,
      victimName: suicideNoId.groups.victimName,
      victimId: null,
      timestamp: suicideNoId.groups.timestamp ?? null,
      raw: line,
    };
  }

  const killNoId = KILLFEED_KILL_NO_ID_RE.exec(line);
  if (killNoId?.groups?.killerName && killNoId.groups.victimName) {
    return {
      type: 'killfeed',
      suicide: false,
      killerName: killNoId.groups.killerName,
      killerId: null,
      victimName: killNoId.groups.victimName,
      victimId: null,
      timestamp: killNoId.groups.timestamp ?? null,
      raw: line,
    };
  }

  return null;
}

/**
 * Parse a single Mordhau RCON broadcast line into a typed event.
 * Never throws; unrecognized or malformed lines return `{ type: 'unknown', raw }`.
 */
export function parseBroadcast(raw: string): RconBroadcastEvent {
  const line = normalizeLine(raw);
  if (line.startsWith('Login:')) {
    return parseLoginBroadcast(line) ?? { type: 'unknown', raw: line };
  }
  if (line.startsWith('Chat:')) {
    return parseChatBroadcast(line) ?? { type: 'unknown', raw: line };
  }
  if (line.startsWith('Punishment:')) {
    return parsePunishmentBroadcast(line) ?? { type: 'unknown', raw: line };
  }
  if (line.startsWith('MatchState:')) {
    return parseMatchStateBroadcast(line) ?? { type: 'unknown', raw: line };
  }
  if (line.startsWith('Killfeed:')) {
    return parseKillfeedBroadcast(line) ?? { type: 'unknown', raw: line };
  }
  return { type: 'unknown', raw: line };
}

/**
 * Parse the multi-line response of the RCON `playerlist` command.
 * Anchors on the leading PlayFab/Steam ID and trailing `, <ping> ms, <team>` so
 * names containing commas, colons, parentheses, or leading `-` are preserved intact.
 */
export function parsePlayerList(response: string): PlayerListEntry[] {
  const entries: PlayerListEntry[] = [];
  for (const rawLine of response.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) {
      continue;
    }
    const fullMatch = PLAYERLIST_LINE_RE.exec(line);
    if (fullMatch?.groups) {
      const { playFabId, name, ping, team } = fullMatch.groups;
      if (playFabId && ping && team) {
        entries.push({
          playFabId,
          name: name ?? '',
          ping: Number(ping),
          team: team.trim(),
        });
        continue;
      }
    }

    const simpleMatch = PLAYERLIST_SIMPLE_LINE_RE.exec(line);
    if (simpleMatch?.groups) {
      const { playFabId, name } = simpleMatch.groups;
      if (playFabId) {
        entries.push({
          playFabId,
          name: name ?? '',
          ping: null,
          team: null,
        });
      }
    }
  }
  return entries;
}

/**
 * Parse the multi-line key/value response of the RCON `info` command.
 * Splits on the first `:` per line (non-positional), so reordered keys and
 * server names containing `:` parse accurately.
 */
export function parseServerInfo(response: string): ServerInfo {
  const raw: Record<string, string> = {};
  for (const rawLine of response.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) {
      continue;
    }
    const colonIdx = line.indexOf(':');
    if (colonIdx <= 0) {
      continue;
    }
    const key = line.slice(0, colonIdx).trim();
    const value = line.slice(colonIdx + 1).trim();
    if (key) {
      raw[key] = value;
    }
  }

  const normalizedRaw = new Map<string, string>();
  for (const [k, v] of Object.entries(raw)) {
    const normalizedKey = k.toLowerCase().replace(/\s+/g, '');
    if (!normalizedRaw.has(normalizedKey)) {
      normalizedRaw.set(normalizedKey, v);
    }
  }

  const lookup = (candidates: string[]): string | null => {
    for (const candidate of candidates) {
      const value = normalizedRaw.get(candidate);
      if (value) {
        return value;
      }
    }
    return null;
  };

  const serverName = lookup(['servername', 'hostname', 'name']);
  const map = lookup(['map', 'currentmap']);
  const gamemode = lookup(['gamemode', 'mode']);

  let players: number | null = null;
  let maxPlayers: number | null = null;

  const playersValue = lookup(['players', 'playercount']);
  if (playersValue) {
    const ratio = /^(?<cur>\d+)\s*\/\s*(?<max>\d+)$/.exec(playersValue);
    if (ratio?.groups?.cur && ratio.groups.max) {
      players = Number(ratio.groups.cur);
      maxPlayers = Number(ratio.groups.max);
    } else if (/^\d+$/.test(playersValue)) {
      players = Number(playersValue);
    }
  }

  if (maxPlayers === null) {
    const maxValue = lookup(['maxplayers']);
    if (maxValue && /^\d+$/.test(maxValue)) {
      maxPlayers = Number(maxValue);
    }
  }

  return {
    serverName,
    map,
    gamemode,
    players,
    maxPlayers,
    raw,
  };
}

function buildDuration(totalSeconds: number): MatchDuration {
  const clamped = Math.max(0, Math.floor(totalSeconds));
  const hours = Math.floor(clamped / 3600);
  const minutes = Math.floor((clamped % 3600) / 60);
  const seconds = clamped % 60;
  return { totalSeconds: clamped, hours, minutes, seconds };
}

/**
 * Parse the response of the RCON `getmatchduration` command.
 * Returns `null` on unparseable or error responses instead of silently returning 0.
 */
const MATCH_DURATION_LABEL_PREFIX =
  '(?:(?:remaining\\s+)?match\\s+duration(?:\\s+remaining)?\\s*:\\s*)?';
const MATCH_DURATION_THERE_ARE_RE =
  /^There\s+are\s+(?<secs>\d+(?:\.\d+)?)\s+seconds?(?:\s+remaining)?(?:\s+left)?\.?$/i;
const MATCH_DURATION_HMS_RE = new RegExp(
  `^${MATCH_DURATION_LABEL_PREFIX}(?<h>\\d+):(?<m>\\d{1,2}):(?<s>\\d{1,2})$`,
  'i',
);
const MATCH_DURATION_MS_RE = new RegExp(
  `^${MATCH_DURATION_LABEL_PREFIX}(?<m>\\d+):(?<s>\\d{1,2})$`,
  'i',
);
const MATCH_DURATION_UNITS_RE = new RegExp(
  `^${MATCH_DURATION_LABEL_PREFIX}(?:(?<h>\\d+)\\s*h(?:\\s+|$))?(?:(?<m>\\d+)\\s*m(?:\\s+|$))?(?:(?<s>\\d+)\\s*s)?$`,
  'i',
);
const MATCH_DURATION_SECONDS_RE = new RegExp(
  `^${MATCH_DURATION_LABEL_PREFIX}(?<secs>\\d+(?:\\.\\d+)?)(?:\\s*(?:seconds?|secs?))?$`,
  'i',
);

export function parseMatchDuration(response: string): MatchDuration | null {
  const cleaned = response.replace(/\0+$/g, '');
  const firstNonEmptyLine = cleaned
    .split(/\r?\n/)
    .map((part) => part.trim())
    .find((part) => part.length > 0);
  if (!firstNonEmptyLine) {
    return null;
  }

  // Documented Mordhau `getmatchduration` response: "There are 754 seconds" / "There are 754 seconds remaining"
  const thereAre = MATCH_DURATION_THERE_ARE_RE.exec(firstNonEmptyLine);
  if (thereAre?.groups?.secs) {
    return buildDuration(Number(thereAre.groups.secs));
  }

  // Anchored HH:MM:SS or MM:SS (optionally prefixed with a match-duration label)
  const hms = MATCH_DURATION_HMS_RE.exec(firstNonEmptyLine);
  if (hms?.groups?.h && hms.groups.m && hms.groups.s) {
    const total = Number(hms.groups.h) * 3600 + Number(hms.groups.m) * 60 + Number(hms.groups.s);
    return buildDuration(total);
  }

  const ms = MATCH_DURATION_MS_RE.exec(firstNonEmptyLine);
  if (ms?.groups?.m && ms.groups.s) {
    const total = Number(ms.groups.m) * 60 + Number(ms.groups.s);
    return buildDuration(total);
  }

  // Anchored unit form: "1h 12m 34s", "12m 34s", "45s" (rejects unanchored strings like "Error 5s")
  const units = MATCH_DURATION_UNITS_RE.exec(firstNonEmptyLine);
  if (units?.groups && (units.groups.h || units.groups.m || units.groups.s)) {
    const total =
      Number(units.groups.h ?? 0) * 3600 +
      Number(units.groups.m ?? 0) * 60 +
      Number(units.groups.s ?? 0);
    return buildDuration(total);
  }

  // Plain or labelled seconds: "Match duration: 1234", "1234.5", "1234 seconds"
  const labelledSeconds = MATCH_DURATION_SECONDS_RE.exec(firstNonEmptyLine);
  if (labelledSeconds?.groups?.secs) {
    return buildDuration(Number(labelledSeconds.groups.secs));
  }

  return null;
}
