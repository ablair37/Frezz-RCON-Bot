import { createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import {
  MATCH_DURATION_FIXTURES,
  PLAYFAB_ID_A,
  PLAYFAB_ID_B,
  SERVER_INFO_FIXTURES,
} from '../../rcon/fixtures/mordhau-lines.js';
import {
  BROADCAST_PACKET_ID,
  encodePacket,
  PacketDecoder,
  PacketType,
  type RconPacket,
} from '../../rcon/index.js';

export interface FakeMordhauServerOptions {
  password: string;
  actorlessPunishments?: boolean;
  /** Initial `info` command reply. Defaults to `SERVER_INFO_FIXTURES.standard`. */
  infoResponse?: string;
  /** Initial `getmatchduration` reply. Defaults to `MATCH_DURATION_FIXTURES.documentedThereAreRemaining`. */
  matchDurationResponse?: string;
  /** Initial online players returned by `playerlist`. */
  initialPlayers?: Array<{ playFabId: string; name: string; ping?: number; team?: string }>;
  /** Initial trusted admin PlayFab IDs returned by `adminlist`. */
  initialAdmins?: string[];
}

/**
 * Local TCP fake Mordhau RCON server speaking the real length-prefixed RCON wire protocol.
 * Used by the end-to-end startup smoke test to verify real `RconClient` / `ServerManager`
 * authentication, `listen` subscriptions, state refresh, broadcasts, and command round-trips.
 */
export class FakeMordhauRconServer {
  private readonly server: Server;
  private readonly sockets = new Set<Socket>();
  private readonly players = new Map<string, { name: string; ping: number; team: string }>();
  private readonly admins = new Set<string>();
  private readonly listenedChannels = new Set<string>();
  private readonly infoResponse: string;
  private readonly matchDurationResponse: string;
  private readonly password: string;
  private readonly actorlessPunishments: boolean;

  public port = 0;
  public authCount = 0;
  public readonly receivedCommands: string[] = [];
  public readonly sayMessages: string[] = [];

  constructor(options: FakeMordhauServerOptions) {
    this.password = options.password;
    this.actorlessPunishments = options.actorlessPunishments ?? false;
    this.infoResponse = options.infoResponse ?? SERVER_INFO_FIXTURES.standard;
    this.matchDurationResponse =
      options.matchDurationResponse ?? MATCH_DURATION_FIXTURES.documentedThereAreRemaining;

    for (const player of options.initialPlayers ?? [
      { playFabId: PLAYFAB_ID_B, name: 'Bob', ping: 42, team: 'Team 1' },
    ]) {
      this.players.set(player.playFabId.toUpperCase(), {
        name: player.name,
        ping: player.ping ?? 42,
        team: player.team ?? 'Team 1',
      });
    }
    for (const adminId of options.initialAdmins ?? [PLAYFAB_ID_A]) {
      this.admins.add(adminId.toUpperCase());
    }

    this.server = createServer((socket) => {
      this.sockets.add(socket);
      const decoder = new PacketDecoder();

      socket.on('data', (chunk: Buffer) => {
        for (const packet of decoder.push(chunk)) {
          this.handlePacket(packet, socket);
        }
      });

      socket.on('error', () => {
        this.sockets.delete(socket);
      });

      socket.on('close', () => {
        this.sockets.delete(socket);
      });
    });
  }

  get activeSocketCount(): number {
    return this.sockets.size;
  }

  get subscribedChannels(): ReadonlySet<string> {
    return this.listenedChannels;
  }

  async start(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(0, '127.0.0.1', () => {
        this.server.off('error', reject);
        this.port = (this.server.address() as AddressInfo).port;
        resolve();
      });
    });
  }

  async stop(): Promise<void> {
    for (const socket of this.sockets) {
      socket.destroy();
    }
    this.sockets.clear();
    if (!this.server.listening) {
      return;
    }
    await new Promise<void>((resolve) => {
      this.server.close(() => resolve());
    });
  }

  addPlayer(playFabId: string, name: string, ping = 35, team = 'Team 1'): void {
    this.players.set(playFabId.toUpperCase(), { name, ping, team });
  }

  removePlayer(playFabId: string): void {
    this.players.delete(playFabId.toUpperCase());
  }

  /** Sends a `listen` broadcast in the real Release 26 wire shape: ResponseValue, id 54330 (#203). */
  broadcast(line: string): void {
    const frame = encodePacket(BROADCAST_PACKET_ID, PacketType.ResponseValue, line);
    for (const socket of this.sockets) {
      if (!socket.destroyed) {
        socket.write(frame);
      }
    }
  }

  private formatPlayerList(): string {
    if (this.players.size === 0) {
      return 'There are no players currently connected.\n';
    }
    const lines: string[] = [];
    for (const [id, info] of this.players.entries()) {
      lines.push(`${id}, ${info.name}, ${info.ping} ms, ${info.team}`);
    }
    return `${lines.join('\n')}\n`;
  }

  private formatAdminList(): string {
    if (this.admins.size === 0) {
      return 'There are no admins\n';
    }
    return `${[...this.admins].join('\n')}\n`;
  }

  private handlePacket(packet: RconPacket, socket: Socket): void {
    const body = packet.body.toString('utf8');

    if (packet.type === PacketType.Auth) {
      const ok = body === this.password;
      if (ok) {
        this.authCount += 1;
      }
      socket.write(encodePacket(ok ? packet.id : -1, PacketType.AuthResponse, ''));
      return;
    }

    if (packet.type === PacketType.ExecCommand) {
      this.receivedCommands.push(body);
      const reply = this.executeCommand(body);
      socket.write(encodePacket(packet.id, PacketType.ResponseValue, reply));
      return;
    }

    // Echo multi-packet Source RCON terminator packets if requested.
    if (packet.type === PacketType.ResponseValue && packet.body.length === 0) {
      socket.write(encodePacket(packet.id, PacketType.ResponseValue, ''));
      socket.write(
        encodePacket(packet.id, PacketType.ResponseValue, Buffer.from([0x00, 0x01, 0x00, 0x00])),
      );
    }
  }

  private executeCommand(command: string): string {
    const trimmed = command.trim();
    const lower = trimmed.toLowerCase();

    if (lower === 'alive') {
      return 'Alive';
    }
    if (lower === 'listenstatus') {
      if (this.listenedChannels.size === 0) {
        return 'Not listening to any channels.';
      }
      return `Listening to: ${[...this.listenedChannels].join(', ')}`;
    }
    if (lower.startsWith('listen ')) {
      const channel = lower.slice('listen '.length).trim();
      if (channel) {
        this.listenedChannels.add(channel);
      }
      return `Listening to ${channel}`;
    }
    if (lower === 'info') {
      return this.infoResponse;
    }
    if (lower === 'playerlist') {
      return this.formatPlayerList();
    }
    if (lower === 'adminlist') {
      return this.formatAdminList();
    }
    if (lower === 'getmatchduration') {
      return this.matchDurationResponse;
    }
    if (lower.startsWith('say ')) {
      this.sayMessages.push(trimmed.slice(4));
      return 'OK';
    }
    if (lower.startsWith('kick ')) {
      const rest = trimmed.slice(5).trim();
      const spaceIdx = rest.indexOf(' ');
      const targetId = (spaceIdx === -1 ? rest : rest.slice(0, spaceIdx)).toUpperCase();
      const reason = spaceIdx === -1 ? '' : rest.slice(spaceIdx + 1).trim();
      const targetName = this.players.get(targetId)?.name ?? 'Fixture player';
      this.players.delete(targetId);
      if (this.actorlessPunishments) {
        const reasonPart = reason ? ', reason: ' + reason : '';
        queueMicrotask(() => {
          this.broadcast(
            'Punishment: Kicked player ' + targetName + ' (' + targetId + ')' + reasonPart + '.',
          );
        });
        return 'Kick succeeded.';
      }

      // Emit the real Mordhau RCON punishment broadcast echo asynchronously after the reply.
      const reasonPart = reason ? ` (Reason: ${reason})` : '';
      queueMicrotask(() => {
        this.broadcast(`Punishment: Admin RCON (RCON) kicked player ${targetId}${reasonPart}`);
      });
      return `Kicked player ${targetId}`;
    }
    if (lower.startsWith('addadmin ')) {
      const id = trimmed.slice('addadmin '.length).trim().toUpperCase();
      this.admins.add(id);
      return `Added admin ${id}`;
    }
    if (lower.startsWith('removeadmin ')) {
      const id = trimmed.slice('removeadmin '.length).trim().toUpperCase();
      this.admins.delete(id);
      return `Removed admin ${id}`;
    }

    return 'OK';
  }
}
