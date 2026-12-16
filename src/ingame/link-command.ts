import { sanitizeRconFreeText } from '../rcon/text.js';
import {
  LinkServiceError,
  defaultPlayerLinkService,
  type PlayerLinkService,
} from '../features/identity/index.js';

export interface InGameLinkCommandInput {
  playFabId: string;
  playerName?: string;
  serverId?: string;
  ttlMs?: number;
}

export interface InGameLinkCommandOptions {
  service?: PlayerLinkService;
}

export interface InGameLinkCommandResult {
  ok: boolean;
  message: string;
  code?: string;
  playFabId?: string;
  expiresAt?: Date;
  errorCode?: string;
}

/**
 * Strips all Unicode control characters (C0/DEL/C1, including NUL, ESC, CR, LF, TAB) and collapses
 * whitespace so player names or other text interpolated into Mordhau RCON replies can never fail
 * NUL-byte wire validation or inject control sequences / command separators.
 */
function sanitizeRconText(value: string): string {
  return sanitizeRconFreeText(value, Number.MAX_SAFE_INTEGER);
}

function formatExpiryMinutes(ttlMs: number): string {
  const minutes = Math.max(1, Math.round(ttlMs / 60_000));
  return `${minutes} minute${minutes === 1 ? '' : 's'}`;
}

/**
 * Handles the in-game `!link` command for admins initiating self-service Discord linking.
 * Generates a short-lived, single-use verification code tied to the caller's PlayFab ID and
 * returns a sanitized in-game reply message.
 *
 * Security note for `#17`/`#18` wiring: the reply contains the single-use verification code, so
 * the in-game router must gate `!link` to authorized admins and deliver the reply privately
 * (whisper/private admin feedback) rather than broadcasting it to public server chat.
 */
export async function handleInGameLinkCommand(
  input: InGameLinkCommandInput,
  options: InGameLinkCommandOptions = {},
): Promise<InGameLinkCommandResult> {
  const service = options.service ?? defaultPlayerLinkService;

  try {
    const issued = await service.createVerificationCode({
      playFabId: input.playFabId,
      ...(input.playerName !== undefined ? { playerName: input.playerName } : {}),
      ...(input.serverId !== undefined ? { serverId: input.serverId } : {}),
      ...(input.ttlMs !== undefined ? { ttlMs: input.ttlMs } : {}),
    });

    const safeName = issued.playerName ? sanitizeRconText(issued.playerName) : undefined;
    const prefix = safeName ? `${safeName}, your` : 'Your';
    const expiryLabel = formatExpiryMinutes(issued.ttlMs);

    return {
      ok: true,
      code: issued.code,
      playFabId: issued.playFabId,
      expiresAt: issued.expiresAt,
      message: `${prefix} Discord link code is ${issued.code} (valid for ${expiryLabel}, single-use). Run /link verify code:${issued.code} in Discord.`,
    };
  } catch (error) {
    if (error instanceof LinkServiceError) {
      return {
        ok: false,
        errorCode: error.code,
        message: `Could not generate a link code: ${sanitizeRconText(error.message)}`,
      };
    }
    throw error;
  }
}
