# Warning system

This feature supplies warning persistence, escalation, reporting, and Discord/in-game command factories. Application composition passes the existing ServerManager and PunishmentService instances; it does not create a second connection or subscribe to broadcasts itself.

## Wiring

```ts
const service = new WarnService({
  settings: config.warns,
  store: new MongoWarnStore(),
  execute: createRconWarnExecutor({ servers: config.servers, manager, punishments }),
  report: createWarnReporter({ punishments, post: postToWarnsWebhook }),
});
const options = {
  service,
  players: (serverId: string) => [...(manager.getServerState(serverId)?.players.values() ?? [])]
    .map((player) => ({ id: player.playFabId, name: player.name })),
};
// Default registries already include the warning commands; do not register them twice.
setDefaultWarnCommandOptions(options);
// During shutdown, stop accepting commands, drain service.flush(), then clear the hook.
setDefaultWarnCommandOptions(undefined);
```

`postToWarnsWebhook(serverId, payload)` sends the supplied mention-disabled payload once to that server's configured `logChannels.warns` destination. Production bootstrap uses the authenticated Discord client to post to that channel and passes its shared punishment adapter, which correlates echoes with the configured `rcon.punishmentActor`. Do not substitute the invoking human for that RCON actor. The reporter saves immutable warning history through PunishmentService with `suppressReport: true`, leaving only the warns report, and logs unwarn/reset operations in admin_actions. A no-op unwarn does not count or post an adjustment. Warning counters may expire or reset without erasing that separate history.

Discord commands use the existing guild/role/server checks and ephemeral replies. Reset additionally verifies the configured owner and requires a confirmation owned by the invoking user. In-game `warn` and `unwarn` require live admin permission; names must match exactly or the caller must supply an exact PlayFab ID. Use `warn "Player Name" --reason "Reason text"` for multiword arguments. Add command names to the normal role and in-game allow-lists when enabling them.

## Preserved source behavior and fixes

Compared directly with `ablair37/RCON-BOT-`:

- `src/commands/rcon/admin/warn.ts` and `src/commands/discord/admin/warn.ts`: counts are per player across servers. Each new warning refreshes the expiry of still-active warnings. Expired rows never count, even before TTL cleanup.
- Finite ladders reset the count after a highest-threshold action applies on at least one server, including partial global results, to avoid reapplying the same cycle on successful servers. Failures on other servers remain explicit. Infinite ladders repeat at integer cycle positions and multiply timed durations by the cycle number. Permanent duration `0` remains zero; message/kick have no duration. Empty/gapped ladders still produce a reply.
- `src/commands/rcon/admin/unwarn.ts`, `src/commands/discord/admin/unwarn.ts`, and `src/commands/discord/owner/resetwarnings.ts`: unwarn removes one weighted warning, never goes negative, and always replies. Reset reports the exact previous count and emits one report.
- `src/structures/Rcon.ts`: ban/mute/kick command forms and success acknowledgements follow the original protocol. Text is sanitized, each response is checked, global targets are dispatched independently, and no failed action is automatically retried. Opted-out global servers are excluded; disconnected/unauthenticated targets are skipped when the manager supplies its live state. Global escalation records one `globalban`/`globalmute` audit under `GLOBAL`, not one local record per server.
- Every applied punishment is followed by the configured player message. Empty/echoed `say` acknowledgements are accepted; explicit error prefixes fail. Punishment application, audit failure, and message failure are reported separately. Each server's configured RCON timeout is respected.
- Echo registration uses structured `RCON` attribution and is cancelled on rejected/failed dispatch. The punishment audit retains the invoking human identity. Integration tests exercise the real PunishmentService, including duplicate-report suppression.

Run one shared WarnService per bot process so its per-player queue serializes command mutations. It does not provide a distributed lock across multiple bot processes. A wholly failed escalation leaves the warning recorded; a failed audit/report or cycle reset is returned explicitly. The saved count is derived from the serialized mutation, so a second count read cannot interrupt escalation/reporting after a successful write. Network actions and reporting are bounded, and unrelated players can proceed while one action stalls. A timed-out network command may have executed; inspect history/server state before retrying. The outer effect timeout defaults to 30 seconds; configure it above the longest server timeout plus follow-up audit/message wait.

The configured warning ladder is server-owner policy: a scoped moderator permitted to warn can trigger a configured global threshold, matching the original bot. The adapter does not issue a blind unban/unmute before replacement; existing-punishment reconciliation belongs to the shared moderation pipeline (#16/#47). A rejected replacement is surfaced without lifting existing protection.

All tests use in-memory stores or stubbed model/network I/O. Live server command behavior and webhook delivery still require deployment verification.
