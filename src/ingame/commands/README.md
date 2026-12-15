# In-game utility commands

`timeleft` sends `getmatchduration` through the manager and reports hours, minutes,
and seconds. Failed or unparseable responses produce an explicit failure reply.
Extra words are ignored, matching the legacy command.

`requestadmin [message]` sends an admin-call webhook with the current server,
player name, PlayFab ID, and optional message. Legacy aliases are `requestadmins`,
`reqadmins`, `reqadmin`, and `admincall`.
The message uses the router's opt-in raw argument mode: apostrophes, quotes, and
backslashes are literal text. Controls and excess whitespace are normalized only
for display, and Discord markdown (including masked links) is escaped.

## Registration

Call `registerUtilityCommands(router, manager, options)` once per router. Its
`options.config` accepts the existing application config. Supply
`resolveWebhookUrl(server, signal)` to resolve `server.logChannels.adminCalls`
(a channel ID) to a Discord webhook URL. The resolver should honor the abort signal.
No webhook URL or token belongs in `config.json`. A missing channel or a failed
resolution produces an in-game failure reply; it is not cached by this command.

Both commands are public, subject to the router's per-server `ingameCommands`
allow-list. All replies use the router's sanitized, throttled server-wide `say`.
The application entrypoint currently does not wire services; these exports are
ready for that composition step, without starting Discord or RCON on import.

## Delivery and cooldowns

- Successful admin calls impose a **60-second server-wide cooldown**, shared by
  all players and aliases. Override it with `cooldownMs` in the factory options.
- A **five-minute per-player cooldown** (`playerCooldownMs`) also follows successful
  delivery, so one player cannot repeatedly take the server's one-minute slot.
  Player keys include the server and canonical PlayFab ID; expired entries are pruned.
- An in-flight request reserves that server until delivery finishes or times out.
  Other servers remain independent.
- Both commands have a five-second **per-player** invocation throttle in the router.
  One player's invocation does not silently discard a second player's command. Failed
  admin-call delivery can be retried after this throttle; it does not start the
  longer success cooldown.
- Default router and delivery cooldown clocks use monotonic `performance.now()`;
  wall-clock corrections do not extend cooldowns.
- Resolution and HTTP delivery share a five-second deadline (`requestTimeoutMs`).
  Requests use Discord's `wait=true`; only a successful HTTP response produces
  `Requested admins.` Response-body cleanup is best-effort and cannot undo an
  accepted delivery. There are no automatic retries. A network timeout can have
  an unknown delivery outcome, which the failure message explicitly acknowledges.
- Roles with `receiveMentions: true` are pinged only on their configured servers
  (omitting `servers` applies globally; an empty array applies nowhere). No opted-in
  roles means no ping. IDs are validated/deduplicated, with at most 50 per message.
  Player text cannot introduce user/role/everyone mentions. Embed fields are escaped
  and bounded; only configured roles appear in `allowed_mentions`.

Cooldowns live in memory and reset when the process restarts. Tests use fake RCON
and HTTP transports; a live Mordhau/Discord smoke test remains a deployment step.
