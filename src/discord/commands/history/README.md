# Punishment history commands

`historyCommands` registers `/history`, `/banned`, `/deletehistory` and `/deletepunishment` in the default Discord command list. Set the shared live manager with the existing `setDefaultInfoServerManager(manager)` composition hook. The commands read it at invocation time, so initialization after import and manager replacement work. Without an available RCON sender, `/banned` reports status unknown; exact-ID history queries remain available through the database.

For custom composition or tests, `createHistoryCommands({ manager, players })` still accepts an injected manager and a synchronous `players(serverId)` view of its current player cache. Default persistence uses PunishmentModel; admin resolution uses the existing unified identity service. Importing the defaults performs no database or RCON requests. Application startup still owns connecting the database, setting the shared manager and starting Discord.

These commands are bot-wide, restricted and ephemeral. The existing router requires a configured command role without a server scope. Both delete commands additionally require the configured owner and an invoker-only confirmation. Add command names to the appropriate role allow-list when enabling them.

## Source comparison

Compared with `ablair37/RCON-BOT-`:

- `src/commands/discord/admin/history.ts`: player and admin punishment history, including source, target, admin IDs, server, reason, duration and actual record ID. Admin selectors accept a Discord ID/mention, linked Discord username or PlayFab ID. The linked IDs are queried with one exact `$or`, including pre-link records with only one ID. Results are paged, with full entries attached. Untimed/missing durations never render NaN or invent a permanent punishment.
- `src/commands/discord/admin/banned.ts` and `src/structures/Rcon.ts`: resolve the name first, then parse each server's `banlist` as `PlayFabID, minutes`. Permanent zero is retained; an empty list is valid. Unknown nonempty responses, disconnects and timeouts report unavailable, never a false clean result. Fan-out has bounded concurrency/timeouts.
- `src/commands/discord/owner/deletehistory.ts` and `deletepunishment.ts`: previews contain exact database IDs. Only those IDs and the resolved subject reach the final deletion query; typed names and regexes never reach deletion. Records created while confirmation is pending are retained. Missing IDs, other subjects' IDs, cancellation and timeout do not delete anything; replies use the actual deleted count.

Bulk previews are bounded to 100 records. For larger histories, use `/history` and `/deletepunishment` in explicit batches. Deletion removes historical punishment rows only: it does not lift live bans/mutes, remove warnings, or erase admin audit counters. The existing identity rebuild can reconcile punishment-derived aggregates after deliberate history maintenance. Each completed deletion logs actor, resolved subject, exact record IDs and actual deleted count through the application's structured logger.

All tests use stubbed database/RCON I/O and the real identity service with an in-memory link store. Live banlist variants, Discord attachments and confirmation delivery still require deployment verification.
