/**
 * Appeal guards as database-unique keys. Every key in `Appeal.locks` is unique across the
 * `ban_appeals` collection (a unique multikey index), so each guard is decided by the insert
 * itself: concurrent requests and other bot instances cannot both pass a check and then both
 * write.
 *
 * - `ban:<banId>`: one undecided appeal per ban. An `unknown` approval keeps it, because the
 *   unban may have happened. A denial of the player's own linked account keeps it through the
 *   cooldown, so nobody can re-appeal that ban early.
 * - `cool:<banId>:<openerId>`: every appeal holds it, and a denial keeps it through the
 *   cooldown, so the denied account cannot re-appeal that ban early. Another account is not
 *   affected, so an unlinked account cannot lock the real player out by getting denied.
 * - `cap:<openerId>:<slot>`: one of `MAX_ACTIVE_APPEALS_PER_OPENER` slots per account, held
 *   until the appeal is decided.
 */
export const banLock = (banId: string) => `ban:${banId}`;
export const cooldownLock = (banId: string, openerId: string) => `cool:${banId}:${openerId}`;
export const capLock = (openerId: string, slot: number) => `cap:${openerId}:${slot}`;
export const isCapLock = (lock: string) => lock.startsWith('cap:');

/** `AppealStore.create` found another row holding `lock` (undefined: could not tell which). */
export class DuplicateLockError extends Error {
  constructor(readonly lock: string | undefined) {
    super(`Appeal lock already held: ${lock ?? 'unknown'}`);
  }
}
