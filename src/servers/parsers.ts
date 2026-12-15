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
    const match = ADMIN_ID_RE.exec(line);
    if (!match?.groups) {
      continue;
    }
    if (match.groups.playfab) {
      admins.add(normalizePlayerId(match.groups.playfab));
    } else if (match.groups.steam) {
      const steamValue = BigInt(match.groups.steam);
      if (steamValue >= STEAM_ID64_MIN && steamValue <= STEAM_ID64_MAX) {
        admins.add(match.groups.steam);
      }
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
