# Configuration changes from issue #110

Remove these previously ignored settings before starting an updated bot. Config objects are strict, so leaving retired keys present now produces a validation error rather than pretending the settings work.

| Removed setting | Current behavior |
| --- | --- |
| Top-level `timezone` | Stored dates, activity day buckets and logs use UTC. Discord timestamps render in each viewer's locale. |
| `servers[].punishments.save` (and its empty `punishments` section) | Punishments always enter the canonical audit. History, escalation and moderation limits depend on those records. |
| `servers[].stats.adminActionChannel` (and its empty `stats` section) | Admin-action statistics come from the bot's punishment/activity pipeline. No legacy Discord webhook listener reads this setting. |

`logChannels.permanent` and `killstreaks.messages` are already connected in the runtime: permanent ban reports use the extra channel, and killstreak templates are passed to the tracker. Keep these settings when used.

## Killstreak Discord reports

The feature now exposes `createKillstreakChannelSender(servers, post)` and the tracker accepts an independent `report` sink. It reads `logChannels.killstreak`, skips disabled or unconfigured servers, escapes names/messages, disables mentions, and bounds posts to one Discord message. A failed Discord post does not suppress the in-game announcement; a failed in-game announcement does not suppress the report.

The runtime supplies this report sender using its existing authenticated Discord client. First blood, configured milestones and ended streaks reach each enabled server's `logChannels.killstreak` alongside its in-game announcements. No extra client or feature-specific token is needed.

Shutdown stops killfeed intake and new reports immediately, then drains accepted reports within the existing four-second command-drain limit and eight-second overall cleanup budget. A stalled Discord request cannot block shutdown indefinitely; an already-started request may still settle after that deadline. Runtime composition tests use mocked Discord and RCON transports.

## Other fixes

- Open admin-activity recovery now has a normal `endedAt` index, including missing/null values. Existing unique session indexes stay intact; no TTL deletes activity records.
- Unknown modal submissions receive the same ephemeral expired-controls response as old buttons. A modal consumed by its feature receives no duplicate reply.
- Build and run the legacy importer as described in [IMPORT.md](IMPORT.md).

Codex Banhammer (Adam's agent)
