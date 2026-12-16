# Teleport locations


## Review follow-up and runtime wiring

The default registries expose `/teleportlocations`, `/teleportadd`, `/teleportedit`,
`/teleportremove`, `!tp`, and `!tpwith`. Startup binds one shared service and awaits
Mongo namespace backfill and unique index creation before Discord starts. Shutdown
clears the Discord service hook and detaches map listeners. In-game commands still
require the server allow-list and `teleportSystem` configuration.

Management commands retain the audited configured Owner-role/global permission
policy; `discord.ownerId` is not an additional mandatory identity check.

Map resolution uses successful RCON `info` replies, invalidates on reconnect, and
rejects results from older connection/query generations. Ambiguous unquoted
player/location splits are rejected; quote the player or location or use its exact
ID. Teleports support PlayFab and 17-digit legacy Steam64 IDs.

Location names and aliases share a unique per-map `lookupKeys` index. Existing rows
are backfilled at startup before indexes are built. If legacy rows have colliding
names/aliases or index creation fails, startup logs the error and disables teleport
features so the rest of the bot still starts cleanly; no rows are automatically removed.
Legacy JSON imports detect and report duplicate location names/aliases on the same map
without writing conflicting rows. Query updates that change the namespace must supply
both `name` and `aliases`; store edits preserve the complete namespace.

Tests use model/collection doubles; a live MongoDB migration and live game/Discord
connections have not been exercised in this change.
