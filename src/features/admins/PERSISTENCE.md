# Admin mutation failures and deadlines

Single-server and global mutations share a queue per server and normalized PlayFab ID.
`persistenceTimeoutMs` (default five seconds) bounds each roster write, optional onboarding
identity link, and activity update. RCON retains its transport command deadline. Different
targets proceed independently. A deadline releases the caller; it does not cancel an arbitrary
database promise or prove that the write failed to commit.

## Compensation and cache

The service snapshots known live membership before dispatch. If persistence fails after a
confirmed command, it sends an inverse only when the command changed that known membership.
A redundant add must not remove an existing admin, and a redundant remove must not grant admin.
If prior membership was unknown, the result explicitly says that rollback was skipped.

A confirmed removal revokes cached permission before any database wait. Both directions of
confirmed compensation synchronize the cache with the inverse command. A rejected or uncertain
inverse add (including `Command not processed successfully`) cannot restore revoked access.
`rolledBack` is only present when an inverse was actually attempted.

The pre-dispatch snapshot is the bot's known live list, not a lock against administrators making
out-of-band game changes. A stale false snapshot can still mistake an existing game admin for a
new addition and attempt inverse removal on failure. Persistence failures still require staff attention. Replies distinguish
a reported write error from a timeout with unknown outcome; both warn that database and game may
disagree. Logs include `admin_roster_persistence_failed`. Long Discord replies retain that warning
and the global success/failure counts before shortening details to fit 2,000 characters.

## Late roster writes

An old upsert can resurrect a row after a newer removal; an old delete can erase a newer addition.
While any write is unresolved, the service retains the latest confirmed desired roster operation
for that target. A timed-out write's eventual settlement emits `admin_roster_late_settlement`
and queues a bounded roster repair behind current mutations. It uses the latest decision at
execution time, never the old command. It does not send RCON, alter permission cache, or change
the already-returned failure result.

A repair that itself lands late is reconciled again if a newer decision intervened. Failed
repairs are not retried indefinitely. A subsequent uncertain game response invalidates the
repair target: the service logs `admin_roster_reconciliation_failed` and requires manual
reconciliation rather than guessing game membership. The same event reports a repair error or
deadline. Repaired membership uses the most recent command's available roster metadata; it
cannot recover metadata already erased by a late delete.

This is in-process reconciliation, not a durable transaction across Mongo and RCON. An unresolved
write can remain pending forever, a process can exit before repair, and a repair can fail. A late
write can temporarily overwrite a newer decision before repair runs. Staff must inspect the game
and roster after a reported mismatch, particularly after a restart. No automatic RCON retry is
performed. Retained state is released once writes and queued work settle.

## Activity and onboarding

Activity errors/timeouts are logged and non-fatal to a confirmed admin change. A close detaches
its active session before awaiting an opening write, allowing a newer add/login to start its own
session. When the old opening settles, its close writes only the old session's segments and
cannot delete the replacement session. An unresolved or failed activity write may still need
reporting/recovery attention; it cannot indefinitely prevent later admin commands.

An onboarding link (`discord_user`) shares the deadline. On timeout, a not-yet-started bind is
cancelled; an in-flight write can still commit. `LINK_TIMEOUT` reports an unknown outcome and the
roster is written without Discord fields. Staff should verify the link before retrying. A global
add binds once, and every server's turn waits on that same bounded result. A successful add can
wait up to three persistence deadlines: identity, roster, then activity.

## Unconfirmed removal policy

A transport timeout may mean removal applied or did not apply. In either case this service
preserves the last confirmed cache and guard baseline, reports **removal is unconfirmed**, and
asks staff to verify the game admin list before retrying. Explicit rejections preserve the prior
state too. Confirmed commands and authoritative polling remain the sources of membership truth.

This policy does not fail closed during that uncertainty window: previously granted cached
permission may remain until reconciliation. Calling the current `setLiveAdmin(false)` as a
temporary permission hold would also change AdminGuard's trusted baseline through its bootstrap
wrapper, and could misclassify a legitimate admin as an unauthorized addition. A future fail-closed
policy needs a separate temporary permission hold, distinct alert wording, and the bootstrap
owner's queue slot to integrate it. This change deliberately does not edit `src/bootstrap.ts`.

The separate permission-hold design is tracked in [#181](https://github.com/ablair37/Frezz-RCON-Bot/issues/181).

The existing bootstrap wrapper can cancel an authorization reservation after a transport
timeout, causing AdminGuard to mistake the applied change for an unauthorized one and reverse
it. [#184](https://github.com/ablair37/Frezz-RCON-Bot/issues/184) tracks that separate composition
bug and its bootstrap queue slot. Preserving the last confirmed cache here does not fix it.
