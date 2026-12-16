/**
 * Normalizes a PlayFab/Steam player or admin ID for consistent case-insensitive storage and lookup.
 * PlayFab hex IDs are canonicalized to uppercase; numeric Steam64 IDs are unchanged.
 */
export function normalizePlayerId(id: string): string {
  return id.trim().toUpperCase();
}

/**
 * Valid SteamID64 range for public individual desktop accounts
 * (`0x0110000100000000` .. `0x01100001FFFFFFFF`).
 */
const STEAM_ID64_MIN = 76561197960265728n;
const STEAM_ID64_MAX = 76561202255233023n;

/**
 * Matches either a 14–16 character hexadecimal PlayFab ID or a 17-digit SteamID64 candidate
 * (`7656...`) at the start of an `adminlist` line. Naturally excludes 17–20 digit Discord
 * snowflakes and 17–20 character hex strings.
 */
const ADMIN_ID_RE = /^(?:(?<playfab>[0-9A-Fa-f]{14,16})|(?<steam>7656\d{13}))(?:\s*[,:\s].*)?$/;

export type AdminListParseFailureReason = 'error_response' | 'malformed_response';

export type AdminListParseResult =
  | { ok: true; admins: Set<string> }
  | { ok: false; reason: AdminListParseFailureReason; error: string };

/** Explicit RCON / transport / authorization error lines that must never parse as a valid admin list. */
const ADMIN_LIST_FAILURE_RE =
  /\b(?:not\s+authenticated|not\s+connected|unknown\s+command|command\s+not\s+(?:found|recognized|processed)|not\s+processed|permission\s+denied|access\s+denied|unauthorized|forbidden|failed|failure|error|invalid|unable\s+to|could\s+not|cannot|timed?\s*out|rejected|denied)\b/i;

/** Legitimate human-readable empty-list replies returned by Mordhau when no admins exist. */
const EMPTY_ADMIN_LIST_RE =
  /^(?:(?:there\s+are\s+)?no\s+admins(?:\b.*)?|admin\s*list\s*(?:is\s+)?empty\.?)$/i;

/** Optional benign header line preceding admin entries (never valid by itself). */
const ADMIN_LIST_HEADER_RE = /^(?:admins?|admin\s*list)\s*:?$/i;

function parseAdminIdLine(line: string): string | null {
  const match = ADMIN_ID_RE.exec(line);
  if (!match?.groups) {
    return null;
  }
  if (match.groups.playfab) {
    return normalizePlayerId(match.groups.playfab);
  }
  if (match.groups.steam) {
    const steamValue = BigInt(match.groups.steam);
    if (steamValue >= STEAM_ID64_MIN && steamValue <= STEAM_ID64_MAX) {
      return match.groups.steam;
    }
  }
  return null;
}

/**
 * Validates and parses an RCON `adminlist` response, distinguishing legitimate empty or
 * populated admin lists from explicit error replies and malformed/unusable output.
 *
 * Valid empty responses include `""`, whitespace/NUL-only output, and explicit notices such
 * as `"No admins"` or `"There are no admins currently configured."`. Any explicit error line
 * (e.g. `"Error: not authenticated"`, `"Not connected"`, `"Unknown command"`) or unrecognized
 * / malformed line causes `{ ok: false }` so callers never mistake a failed RCON reply for an
 * empty admin list.
 */
export function parseAdminListResponse(response: string): AdminListParseResult {
  const admins = new Set<string>();
  const cleaned = response.replace(/\0+$/g, '');
  const lines = cleaned
    .split(/\r?\n/)
    .map((rawLine) => rawLine.trim())
    .filter((line) => line.length > 0);

  if (lines.length === 0) {
    return { ok: true, admins };
  }

  let sawEmptyNotice = false;
  let sawHeader = false;
  const unrecognizedLines: string[] = [];

  for (const line of lines) {
    const parsedId = parseAdminIdLine(line);
    if (parsedId !== null) {
      admins.add(parsedId);
      continue;
    }
    if (ADMIN_LIST_FAILURE_RE.test(line)) {
      return {
        ok: false,
        reason: 'error_response',
        error: `adminlist failed: ${line.slice(0, 200)}`,
      };
    }
    if (EMPTY_ADMIN_LIST_RE.test(line)) {
      sawEmptyNotice = true;
      continue;
    }
    if (ADMIN_LIST_HEADER_RE.test(line)) {
      sawHeader = true;
      continue;
    }
    unrecognizedLines.push(line);
  }

  if (unrecognizedLines.length > 0) {
    const sample = unrecognizedLines[0]!.slice(0, 200);
    return {
      ok: false,
      reason: 'malformed_response',
      error: `adminlist returned malformed output: ${sample}`,
    };
  }

  if (sawEmptyNotice && admins.size > 0) {
    return {
      ok: false,
      reason: 'malformed_response',
      error: 'adminlist returned both admin entries and an empty-list notice',
    };
  }

  if (sawHeader && admins.size === 0 && !sawEmptyNotice) {
    return {
      ok: false,
      reason: 'malformed_response',
      error: 'adminlist returned header without entries or empty-list notice',
    };
  }

  return { ok: true, admins };
}

/**
 * Parses the RCON `adminlist` command response into a normalized (uppercase) set of
 * PlayFab or SteamID64 identifiers.
 *
 * Mordhau's `adminlist` output is newline-delimited and may contain bare IDs
 * (`909275ECE8F12345`), comma-delimited entries (`909275ECE8F12345, Name`),
 * or human-readable lines like `No admins` / `There are no admins`.
 *
 * Anchors strictly on 14–16 hex PlayFab IDs or validated 17-digit SteamID64 values
 * so Discord snowflakes, malformed hex lengths, and informational lines are rejected.
 */
export function parseAdminList(response: string): Set<string> {
  const admins = new Set<string>();
  const cleaned = response.replace(/\0+$/g, '');

  for (const rawLine of cleaned.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) {
      continue;
    }
    const parsedId = parseAdminIdLine(line);
    if (parsedId !== null) {
      admins.add(parsedId);
    }
  }

  return admins;
}

/**
 * Checks whether a response to `listen <channel>` indicates failure.
 * Mordhau typically replies with `"Already listening..."`, `"Listening..."`,
 * or an empty string on success, and `"Unknown command"` / `"Invalid..."` / `"Not connected"`
 * on failure.
 */
const LISTEN_FAILURE_RE = /\b(unknown\s+command|invalid|failed|error|not\s+connected)\b/i;

export function isListenFailureResponse(response: string): boolean {
  const trimmed = response.trim();
  if (!trimmed) {
    return false;
  }
  return LISTEN_FAILURE_RE.test(trimmed);
}

/**
 * Checks whether a response to the `alive` keepalive command indicates a broken session.
 */
const ALIVE_FAILURE_RE = /\bnot\s+connected\b/i;

export function isAliveFailureResponse(response: string): boolean {
  return ALIVE_FAILURE_RE.test(response);
}
