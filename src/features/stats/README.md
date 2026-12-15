# Admin action statistics

The default `adminActionsCommand` is registered in the shared application command list. `createAdminActionsCommand()` supports custom composition and uses the existing AdminIdentityService by default. Optional `identities`, `now` and `confirm` dependencies support testing. No webhook scraping, live RCON calls, third-party chart requests or stats.json writes are needed.

`/adminactions server:ALL command:ban pastdays:14 group:admin` produces a local PNG and the complete JSON dataset. Commands match exact normalized keys: `ban` never includes `unban` or `globalban`. Server selection accepts configured IDs, `ALL` and the literal `GLOBAL` bucket. Days are inclusive UTC calendar days, including today, with a maximum of 366. Optional admin filtering accepts IDs, mentions and linked Discord usernames. Group by admin, server, command or date.

Charts use canonical punishment records and non-punishment audit rows through the identity service. Linked Discord/PlayFab admins share one identity, pre-link records remain included, and mirrored punishment counters are not double-counted. Charts have a zero baseline and exact integer labels. Numbered chart bars correspond to the Discord legend. At most 20 bars render; additional groups are combined into a labeled remainder so displayed totals still equal the complete dataset. JSON includes every group for verification.

The command is restricted and ephemeral. The existing router requires an unscoped configured role grant for `adminactions`; scoped roles cannot access this bot-wide endpoint. Add it to the appropriate admin role allow-list during setup. It does not inherit the original command's public access.

## Checking and reconciling counts

- `action:check` attaches the identity service's drift report and changes nothing.
- `action:rebuild` requires the configured owner, first runs a dry-run preview, and awaits the existing invoker-only confirmation before rebuilding the same server/admin/date scope from current records. All commands in the scope are reconciled; a specific command filter is rejected for this operation. The operation logs the actor and outcome.
- Cancel/timeout performs no rebuild. The command instance allows only one outstanding rebuild/prompt. Use one shared instance. The transactional identity rebuild from merged PR #94 (issue #92) snapshots audit reads and rolls back failed replacement writes. Production needs a transaction-capable Mongo deployment; startup errors fail closed. Avoid concurrent identity relinking during maintenance because link resolution is outside the audit transaction. Check drift after maintenance or errors.

The existing identity service preserves non-punishment audit records and their invocation metadata during reconciliation. A rebuild repairs mirrored punishment counts; it cannot reconstruct missing raw source events or validate fabricated source records.

## Original source reference

Compared directly against `ablair37/RCON-BOT-` `src/commands/discord/general/adminactions.ts` and `src/structures/StatsConfig.ts`, plus `docs/audit/03-core-systems-data-config.md`. The old command uses live admin lists, regex punishment matching and JSON aggregates; the replacement operates on in-house canonical records and works with offline admins. The unrelated `general/stats.ts` is bot system telemetry and is outside this issue.

Tests exercise the real identity service with in-memory stores, verify exact counts before and after reconciliation, decode PNG output, and cover application registration, command permissions, validation, cancellation and errors. Live Mongo/Discord delivery and maintenance scheduling still require deployment verification. The only shared change is registering the default command in `src/discord/commands/index.ts`, announced on issue #29.
