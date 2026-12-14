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

export interface RconPacket {
  id: number;
  type: number;
  body: string;
}

/** 4 bytes id + 4 bytes type + 2 NUL terminator bytes. */
export const MIN_PACKET_LENGTH = 10;

/** 1 MiB safety cap against corrupt length prefixes exhausting memory. */
export const DEFAULT_MAX_PACKET_LENGTH = 1024 * 1024;

/** Encodes an RCON packet into its length-prefixed little-endian wire format. */
export function encodePacket(id: number, type: number, body: string): Buffer {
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
      // Body sits between byte 12 and the two trailing NUL terminators.
      const bodyEnd = offset + frameSize - 2;
      const body = this.buffer
        .subarray(offset + 12, bodyEnd)
        .toString('utf8')
        .replace(/\0+$/, '');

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
