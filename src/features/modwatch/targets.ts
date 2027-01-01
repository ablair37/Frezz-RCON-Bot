import type { ServerFileConfig } from '../../config/index.js';
import type { ModWatchAlert, ModWatchTarget } from './service.js';

type ModWatchServerConfig = Pick<ServerFileConfig, 'id' | 'name' | 'modWatch' | 'serverDown'>;

/** Builds the watch list from config: one target per server with `modWatch.enabled`. */
export function buildModWatchTargets(servers: readonly ModWatchServerConfig[]): ModWatchTarget[] {
  const targets: ModWatchTarget[] = [];
  for (const server of servers) {
    const watch = server.modWatch;
    const channelId = server.serverDown.channel;
    // Absent means off. The schema requires all of these when enabled; the check also narrows
    // the types and keeps a server that cannot be matched or alerted on off the watch list.
    if (
      !watch?.enabled ||
      watch.gameHost === undefined ||
      watch.gamePort === undefined ||
      watch.expectedMods === undefined ||
      !channelId
    )
      continue;
    targets.push({
      serverId: server.id,
      serverName: server.name,
      host: watch.gameHost,
      port: watch.gamePort,
      expectedMods: watch.expectedMods,
      channelId,
      pingRoleIds: [...server.serverDown.pingRoles],
    });
  }
  return targets;
}

/**
 * Alert text. `escape` is applied to the server name (pass discord.js `escapeMarkdown`); role
 * pings are left for the caller's `allowedMentions`.
 */
export function formatModWatchAlert(
  alert: ModWatchAlert,
  escape: (text: string) => string = (text) => text,
): string {
  const pings = alert.pingRoleIds.map((id) => `<@&${id}>`).join(' ');
  const found = alert.foundMods === 0 ? 'no mods' : `${alert.foundMods} mods`;
  const body = `${escape(alert.serverName)} is running with ${found} (expected at least ${alert.expectedMods}). It probably failed to download its mods at startup; restart it to bring them back.`;
  return pings ? `${pings}\n${body}` : body;
}
