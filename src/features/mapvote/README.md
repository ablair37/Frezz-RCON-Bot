# Map voting

The production bootstrap constructs one MapVoteService, registers `!votemap` (`!rtv`, `!mapvote`)
and admin-only `!cancelmapvote`, attaches server events and stops timers during cleanup.
Enable `mapVote` per server and include the commands in its in-game allow-list. Without a
service, the default commands reply unavailable.

Deferred winner announcements retain cancellation ownership per vote epoch. An old completion
cannot clear a newer vote's guard. Last-player departure also cancels a pending map change.
