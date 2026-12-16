# In-game moderation

Register once with `registerInGameModerationCommands(router, options)`. The router
enforces the prefix, server `ingameCommands` allow-list, and live admin membership.
Handlers also re-check live membership immediately before sending RCON.

## Commands

```text
ban <exact online name or PlayFab ID> -d <duration> [-r reason]
mute <exact online name or PlayFab ID> -d <duration> [-r reason]
kick <exact online name or PlayFab ID> [-r reason]
kill <exact online name or PlayFab ID> [-r reason]
unban <exact online name or PlayFab ID> [-r reason]
unmute <exact online name or PlayFab ID> [-r reason]
```

- Durations are whole minutes, including `0` for permanent. Unit notation such as
  `1h30m` is accepted when it converts to whole minutes. Negative, fractional-minute,
  missing, duplicate, or overflowing durations are refused before RCON.
- Use `-d`/`--duration` and `-r`/`--reason`; `--duration=15` also works. The reason
  consumes the remainder, so put it last. Multi-word names and reasons work;
  quoting is supported by the router. For a name beginning with a dash, put
  options first and terminate them: `ban -d 15 -- "-Player Name"`.
- Partial/ambiguous matches never execute. The reply asks for an exact name or ID.
  A full ID is always that identity, even if another player uses it as their name.
- Kick and kill require the target online on the selected server. Ban, mute,
  unban, and unmute also accept a full offline PlayFab ID without a profile lookup.
- The audit service requires PlayFab IDs for both target and requesting admin.
  SteamID64 identities receive an explicit unsupported-identity reply before any
  action; no Steam-to-PlayFab mapping is guessed. Unrelated Steam players in the
  online list do not block commands for supported identities.
- Only IDs enter target arguments. Reasons have controls and console separators
  removed and are bounded to 200 code points. Ban/kick send the reason to RCON;
  other actions retain it in the audit only. A missing reason is omitted.

## Composition

Supply the live manager, one shared `PunishmentService`, and the application config.
`getEchoAdmin(serverId)` must return the **actual bot/RCON actor from that server's
Punishment broadcast**. Do not substitute the requesting human. The human's
PlayFab identity is recorded separately with `source: ingame`. Configure this from
a verified server broadcast; no assumed console identity is hard-coded here.
Registering an expected echo now returns an idempotent cancellation function;
failed sends/acknowledgements cancel their reservation so a later real action is
not suppressed. This return value is backward-compatible for existing callers.

Pass `checkLimits: createInGameBanLimitCheck(checker)` with the shared
`BanLimitChecker` from #37. The adapter matches its published #80 interface and
does not grant exemptions. A policy adapter for #45 can replace this callback
when explicit override authorization is available. When effective global/server
`banLimits.enabled` is true and no checker is supplied, bans/mutes fail closed.
Checker failures also fail closed; rejection messages name the limit hit.

The existing startup does not yet wire live services. Its composition must also
connect punishment broadcasts to this shared service and wire AdminGuard's
bot-punishment notification before RCON as appropriate for the deployment.
Global synchronization/fan-out remains #16; these commands target their own
server and do not silently convert a local request into a global action.

## Results and failures

The original `Rcon.ts` requires `processed successfully` for ban/mute/unban/unmute
and `succeeded` for kick. These checks are retained with explicit error rejection;
unknown/empty responses do not become success. Kill uses `killplayer`, including
its legacy empty acknowledgement; its live reply behavior needs a deployment
smoke test. Every confirmed action, including kill, enters the punishment/audit
service. No automatic retry is performed after a send or timeout.

Timeout/disconnect replies acknowledge that the action may already have run.
If RCON succeeds but persistence fails, the admin is told not to repeat the action
and the failure is logged for an owner. A pending action blocks another operation
on the same server/target until it finishes; other targets/servers proceed.
These in-process reservations do not replace distributed atomic limit enforcement.

Sources compared: Schweppes `src/commands/rcon/admin/{ban,kick,mute,unban,unmute,kill}.ts`,
`src/structures/Rcon.ts`, and Frezz audits 01/02. Tests use fake RCON and stores;
no production server, Discord, or MongoDB action is needed to run them.
