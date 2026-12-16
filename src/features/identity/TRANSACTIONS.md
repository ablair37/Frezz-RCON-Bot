# Audit rebuild transactions

Production `rebuildAdminActions` now runs its punishment/action reads and replacement writes inside one Mongo transaction, with snapshot read concern and majority write concern. Reads within the session are sequential because the driver does not support parallel operations in a transaction. The driver's transaction runner may retry the entire callback after transient conflicts; the replacement is recomputed on each attempt. A direct `replaceAdminActions` call also wraps its delete/insert pair in a transaction.

Insertion/validation/commit failures abort the replacement instead of leaving deleted non-punishment audit data behind. A deployment that cannot start transactions fails without falling back to destructive nontransactional writes. Use a Mongo deployment that supports transactions (such as the configured Atlas replica set). No live rebuild is performed by installing this code.

Dry runs remain read-only and do not start write transactions. In-memory/test stores may omit `runInTransaction`; production storage adapters should implement it. A callback receives a session-bound store without another transaction runner, preventing nested transactions. `inTransaction` also instructs the service to sequence database reads.

Identity-link lookups use the existing link service and are not part of the audit snapshot. Avoid relinking admins during reconciliation. The transaction guarantees audit replacement atomicity, not recovery of source events that were never recorded.

Tests stub the Mongo transaction boundary and session-bound model operations, verify callback retry, rollback propagation, dry-run behavior and metadata preservation. Real Mongo rollback/write-conflict behavior remains a deployment integration check; no live database is changed by the test suite.

# Identity link transactions

Production `PlayerLinkStore` reads conflicts, conditionally deletes the exact conflicting mappings, upserts the replacement, and deletes obsolete unused codes inside one Mongo transaction with snapshot read concern and majority write concern. `bindAdmin` and the self-verify binding phase sequence reads because the driver forbids parallel session operations. Concurrent contention (a conditional delete that no longer matches or a duplicate-key race) aborts the transaction and retries with fresh conflict reads.

The in-memory fixture implements serializable transactions with rollback and injectable operation failures (`failNext`/`failAfter`), so tests cover failures at each replacement stage. The default suite stubs the Mongoose transaction boundary and asserts every model operation carries the active session; `link-transactions.integration.test.ts` is opt-in via `MONGODB_TRANSACTION_TEST_URI` because MongoDB transactions require a replica set CI does not provide.
