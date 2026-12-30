import { RconProtocolError } from './errors.js';

/**
 * Source RCON packet types plus Mordhau's broadcast type.
 * Note: SERVERDATA_EXECCOMMAND (client -> server) and SERVERDATA_AUTH_RESPONSE (server -> client)
 * both use numeric value 2 in the Source RCON specification.
 */
export const PacketType = {
  ResponseValue: 0,
  ExecCommand: 2,
  AuthResponse: 2,
  Auth: 3,
  Broadcast: 54325,
} as const;

export type PacketTypeValue = (typeof PacketType)[keyof typeof PacketType];

/**
 * Packet ids a real Mordhau server (Release 26) puts on `listen` broadcasts. They arrive as
 * ResponseValue (type 0) packets, not with `PacketType.Broadcast`, and each `listen` channel
 * has its own id. Captured so far: matchstate 54321, killfeed 54323, chat 54325, login 54326,
 * punishment 54330.
 * Command ids must never fall in this range.
 */
export const BROADCAST_PACKET_ID_MIN = 54321;
export const BROADCAST_PACKET_ID_MAX = 54330;
/** Id captured on punishment broadcasts. */
export const BROADCAST_PACKET_ID = 54330;

export function isBroadcastPacketId(id: number): boolean {
  return id >= BROADCAST_PACKET_ID_MIN && id <= BROADCAST_PACKET_ID_MAX;
}

/**
 * True for a Mordhau broadcast: a ResponseValue packet with a broadcast-range id (real wire
 * shape), or the Broadcast type. Other packet types keep their own handling whatever their id.
 */
export function isBroadcastPacket(packet: Pick<RconPacket, 'id' | 'type'>): boolean {
  return (
    packet.type === PacketType.Broadcast ||
    (packet.type === PacketType.ResponseValue && isBroadcastPacketId(packet.id))
  );
}

export interface RconPacket {
  id: number;
  type: number;
  /** Raw UTF-8 payload bytes (trailing NUL padding stripped). Decode after joining multi-packet chunks. */
  body: Buffer;
}

/** 4 bytes id + 4 bytes type + 2 NUL terminator bytes. */
export const MIN_PACKET_LENGTH = 10;

/** 1 MiB safety cap against corrupt length prefixes exhausting memory. */
export const DEFAULT_MAX_PACKET_LENGTH = 1024 * 1024;

/**
 * Encodes an RCON packet into its length-prefixed little-endian wire format.
 * String payloads containing NUL bytes are rejected because Source RCON bodies are NUL-terminated.
 */
export function encodePacket(id: number, type: number, body: string | Buffer): Buffer {
  if (typeof body === 'string') {
    if (body.includes('\0')) {
      throw new RconProtocolError('RCON packet payload must not contain NUL bytes');
    }
    const bodyBytes = Buffer.byteLength(body, 'utf8');
    const length = MIN_PACKET_LENGTH + bodyBytes;
    const buf = Buffer.allocUnsafe(4 + length);

    buf.writeInt32LE(length, 0);
    buf.writeInt32LE(id, 4);
    buf.writeInt32LE(type, 8);
    buf.write(body, 12, bodyBytes, 'utf8');
    buf[12 + bodyBytes] = 0;
    buf[13 + bodyBytes] = 0;

    return buf;
  }

  const bodyBytes = body.length;
  const length = MIN_PACKET_LENGTH + bodyBytes;
  const buf = Buffer.allocUnsafe(4 + length);

  buf.writeInt32LE(length, 0);
  buf.writeInt32LE(id, 4);
  buf.writeInt32LE(type, 8);
  body.copy(buf, 12);
  buf[12 + bodyBytes] = 0;
  buf[13 + bodyBytes] = 0;

  return buf;
}

/**
 * Incremental Source RCON frame decoder.
 * Accumulates arbitrary TCP chunks and yields complete packets while enforcing length bounds.
 */
export class PacketDecoder {
  private buffer: Buffer = Buffer.alloc(0);
  private readonly maxPacketLength: number;

  constructor(maxPacketLength = DEFAULT_MAX_PACKET_LENGTH) {
    if (!Number.isInteger(maxPacketLength) || maxPacketLength < MIN_PACKET_LENGTH) {
      throw new RangeError(`maxPacketLength must be an integer >= ${MIN_PACKET_LENGTH}`);
    }
    this.maxPacketLength = maxPacketLength;
  }

  /** Clears any buffered partial frame (e.g. on disconnect). */
  reset(): void {
    this.buffer = Buffer.alloc(0);
  }

  /** Appends a raw TCP chunk and returns every complete packet decoded from it. */
  push(chunk: Buffer): RconPacket[] {
    if (chunk.length === 0) return [];
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);

    const packets: RconPacket[] = [];
    let offset = 0;

    while (this.buffer.length - offset >= 4) {
      const length = this.buffer.readInt32LE(offset);

      if (length < MIN_PACKET_LENGTH || length > this.maxPacketLength) {
        this.reset();
        throw new RconProtocolError(
          `Invalid RCON packet length ${length} (expected ${MIN_PACKET_LENGTH}..${this.maxPacketLength})`,
        );
      }

      const frameSize = 4 + length;
      if (this.buffer.length - offset < frameSize) {
        break;
      }

      const id = this.buffer.readInt32LE(offset + 4);
      const type = this.buffer.readInt32LE(offset + 8);
      // Body sits between byte 12 and the two trailing NUL terminators; strip extra trailing NUL padding.
      // Safe for UTF-8 because 0x00 never appears inside any multi-byte UTF-8 sequence.
      let bodyEnd = offset + frameSize - 2;
      while (bodyEnd > offset + 12 && this.buffer[bodyEnd - 1] === 0) {
        bodyEnd -= 1;
      }
      const body = Buffer.from(this.buffer.subarray(offset + 12, bodyEnd));

      packets.push({ id, type, body });

      offset += frameSize;
    }

    if (offset > 0) {
      this.buffer =
        offset === this.buffer.length ? Buffer.alloc(0) : Buffer.from(this.buffer.subarray(offset));
    }

    return packets;
  }
}
