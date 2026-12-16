import { MongoAppealStore } from '../../../features/appeals/store.js';
import { getDefaultInfoServerManager } from '../info/shared.js';
import { createHistoryCommands } from './commands.js';

/** Use the same live manager as the info commands, resolving it only when invoked. */
export const historyCommands = createHistoryCommands({
  appeals: new MongoAppealStore(),
  players(serverId) {
    const manager = getDefaultInfoServerManager();
    const players = manager?.getOnlinePlayers?.(serverId) ?? [
      ...(manager?.getServerState?.(serverId)?.players.values() ?? []),
    ];
    return players.map((player) => ({ id: player.playFabId, name: player.name }));
  },
  manager: {
    async send(serverId, command) {
      const manager = getDefaultInfoServerManager();
      if (!manager?.send) throw new Error('Server manager is unavailable');
      return manager.send(serverId, command);
    },
  },
});
