# Admin roster persistence failures

`AdminService` waits up to five seconds for each roster upsert or deletion. Tests and service
integrations can set the positive `persistenceTimeoutMs` constructor option. A timeout enters
the same failure/compensation path as a rejected database write, so a stalled roster request
does not indefinitely hold the per-target mutation queue introduced by #136.

A confirmed `removeadmin` immediately revokes the live cached permission. Only a confirmed
inverse `addadmin` restores it if persistence fails. Rejected or uncertain rollback replies,
including `Command not processed successfully`, leave cached access revoked.

The staff command receives a failed result describing the persistence failure and possible
database/game mismatch. The existing single-server and global Discord formatters include that
error in their replies. Structured logs also emit `admin_roster_persistence_failed` with the
server, player, action, and rollback outcome.

The deadline bounds the wait; it cannot cancel an arbitrary store promise. A timed-out write
may still commit later. Its completion cannot grant cached permissions or change the failed
result. Staff must reconcile the durable roster with the game's admin list after such a
failure, even when the RCON rollback was confirmed. This does not automatically retry a
mutation with an uncertain outcome.

The limit applies to roster writes. RCON retains its transport command deadline, and activity
tracking retains its existing persistence behavior. Run this follow-up together with #136's
serialization to preserve the ordering of overlapping admin requests.
