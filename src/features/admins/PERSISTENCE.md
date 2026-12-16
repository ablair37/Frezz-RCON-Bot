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

The same `persistenceTimeoutMs` deadline bounds the optional onboarding identity link
(`discord_user` on `/addadmin` and `/globaladdadmin`), which runs inside the same mutation turn.
A link that times out is cancelled before it starts writing, but a write already in flight may
still commit, so the result reports `LINK_TIMEOUT` ("Identity link not confirmed") with an
unknown outcome and the roster row is written without Discord fields. Staff should check the
player's link before retrying. An add with `discord_user` can therefore hold its turn for up to
two deadlines: one for the link and one for the roster write. A global add binds once and every
server's turn waits on that single bounded link.

The limit applies to roster writes and the onboarding link. RCON retains its transport command deadline, and activity
tracking retains its existing persistence behavior. Run this follow-up together with #136's
serialization to preserve the ordering of overlapping admin requests.
