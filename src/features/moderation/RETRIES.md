# Punishment count retries

`recordPunishment` retains the punishment even when counting fails. Retry the same occurrence
with its original `idempotencyKey`; a new key describes a new occurrence. Count attribution
(server, admin, command and UTC day) always comes from the saved punishment.

The Mongo store uses the existing `adminActionPending` field as three states:

- `true`: the count is pending. A transaction changes this to `false` and increments the
  canonical AdminAction bucket together. An abort/crash before commit leaves both unchanged.
- `false`: the count committed, and a report has not yet been claimed. A retry after a lost
  commit acknowledgement skips the increment and can still claim the report.
- Absent: already handled, including legacy/imported rows. Retries do not recount these rows.

This requires a transaction-capable Mongo deployment (a replica set, such as the configured
Atlas deployment). Unsupported deployments fail without a nontransactional fallback. Initialize
the canonical punishment/action indexes before accepting events. Operations in a transaction
are sequential and share the session. The driver retries transient transactions; an aborted
duplicate-key bucket upsert gets one additional whole-transaction retry.

Reports retain the service's best-effort delivery contract. An atomic claim prevents concurrent
callers from scheduling duplicate reports. A crash or lost acknowledgement after the report claim,
or a webhook failure, can still lose delivery; this is not a durable Discord outbox or an
exactly-once webhook guarantee. The saved punishment and committed count remain intact.

Recovery requires a caller to retry the original key; there is no background pending-row scanner.
Rows already damaged by the old pre-increment claim cannot be distinguished from completed legacy
rows and are not automatically recounted. Reconciliation requires separate evidence.

Adapters/test doubles implement `recordAdminAction(key, input)` as an atomic idempotent count
transition and `claimReport(key)` as a separate one-shot claim. These replace the unsafe
`claimAdminAction` / `incrementAdminAction` / `releaseAdminAction` sequence.
