export type PunishmentResponseAction = 'ban' | 'kick' | 'mute' | 'unban' | 'unmute' | 'kill';

/** Exact direct acknowledgments used in actorless mode. Broadcasts are never replies. */
export function isActorlessPunishmentAcknowledged(
  action: Exclude<PunishmentResponseAction, 'kill'>,
  response: string,
): boolean {
  const reply = response.replace(/\0+$/g, '').trim().replace(/[.!]$/, '').toLowerCase();
  return (
    reply === action + ' processed successfully' ||
    (action === 'kick' && (reply === 'kick succeeded' || reply === 'command succeeded'))
  );
}

/** Legacy Rcon.ts acknowledgements. Unknown timed replies never imply success. */
export function isConfirmedPunishmentResponse(
  action: PunishmentResponseAction,
  response: string,
): boolean {
  const first = response.replace(/\0+$/g, '').trim().split(/\r?\n/)[0]?.trim() ?? '';
  if (
    /\b(error|failed|failure|invalid|unknown|denied|not|unable|cannot|no\s+(?:such|player)|unsuccessful)\b/i.test(
      first,
    )
  )
    return false;
  if (action === 'kill' && first === '') return true; // killplayer's legacy void acknowledgement.
  if (action === 'kick' || action === 'kill')
    return /\b(?:succeeded|processed successfully)[.!]?$/i.test(first);
  return /\bprocessed successfully[.!]?$/i.test(first);
}
