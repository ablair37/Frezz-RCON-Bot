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
// Include these in the existing CommandRegistry before syncing Discord commands.
const discordCommands = createWarnCommands(options);
registerInGameWarnCommands(ingameRouter, options);
```

`postToWarnsWebhook(serverId, payload)` sends the supplied mention-disabled payload once to that server's configured `logChannels.warns` webhook. Supply the existing webhook transport; do not store credentials in this module. The reporter saves immutable warning history through PunishmentService, and logs unwarn/reset operations in admin_actions. Warning counters may expire or reset without erasing that separate history.

Discord commands use the existing guild/role/server checks and ephemeral replies. Reset additionally verifies the configured owner and requires a confirmation owned by the invoking user. In-game `warn` and `unwarn` require live admin permission; names must match exactly or the caller must supply an exact PlayFab ID. Use `warn "Player Name" --reason "Reason text"` for multiword arguments. Add command names to the normal role and in-game allow-lists when enabling them.

## Preserved source behavior and fixes

Compared directly with `ablair37/RCON-BOT-`:

- `src/commands/rcon/admin/warn.ts` and `src/commands/discord/admin/warn.ts`: counts are per player across servers. Each new warning refreshes the expiry of still-active warnings. Expired rows never count, even before TTL cleanup.
- Finite ladders reset the count after a successful highest-threshold action. Infinite ladders repeat at integer cycle positions and multiply timed durations by the cycle number. Permanent duration `0` remains zero; message/kick have no duration. Empty/gapped ladders still produce a reply.
- `src/commands/rcon/admin/unwarn.ts`, `src/commands/discord/admin/unwarn.ts`, and `src/commands/discord/owner/resetwarnings.ts`: unwarn removes one weighted warning, never goes negative, and always replies. Reset reports the exact previous count and emits one report.
- `src/structures/Rcon.ts`: ban/mute/kick command forms and success acknowledgements follow the original protocol. Text is sanitized, each response is checked, global targets are dispatched independently, and no failed action is automatically retried. Opted-out global servers are skipped.

Run one shared WarnService per bot process so its per-player queue serializes command mutations. It does not provide a distributed lock across multiple bot processes. A failed escalation leaves the warning recorded; a failed audit/report is returned explicitly. Network actions and reporting are bounded, and unrelated players can proceed while one action stalls. A timed-out network command may have executed; inspect history/server state before retrying.

All tests use in-memory stores or stubbed model/network I/O. Live server command behavior and webhook delivery still require deployment verification.
