/**
 * Parses the RCON `adminlist` command response into a set of PlayFab/Steam IDs.
 *
 * Mordhau's `adminlist` output is newline-delimited and may contain bare IDs
 * (`909275ECE8F12345`), comma-delimited entries (`909275ECE8F12345, Name`),
 * or human-readable lines like `No admins` / `There are no admins`.
 *
 * Anchors strictly on PlayFab IDs (14–20 hex chars) or Steam64 IDs (17 digits)
 * so empty/informational responses return an empty set and never inject garbage.
 */

const ADMIN_ID_RE = /^(?<id>[0-9A-Fa-f]{14,20}|\d{17})(?:\s*[,:\s].*)?$/;

export function parseAdminList(response: string): Set<string> {
  const admins = new Set<string>();
  const cleaned = response.replace(/\0+$/g, '');

  for (const rawLine of cleaned.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) {
      continue;
    }
    const match = ADMIN_ID_RE.exec(line);
    if (match?.groups?.id) {
      admins.add(match.groups.id);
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
