import { describe, expect, it } from 'vitest';
import { RconProtocolError } from './errors.js';
import { MIN_PACKET_LENGTH, PacketDecoder, PacketType, encodePacket } from './packet.js';

describe('packet encoding and decoding', () => {
  it('round-trips a standard packet including UTF-8 characters', () => {
    const encoded = encodePacket(42, PacketType.ExecCommand, 'say "Héllo — 日本語"');
    const decoder = new PacketDecoder();

    const packets = decoder.push(encoded);
    expect(packets).toEqual([
      { id: 42, type: PacketType.ExecCommand, body: Buffer.from('say "Héllo — 日本語"', 'utf8') },
    ]);
  });

  it('decodes a packet split across arbitrary single-byte TCP chunks', () => {
    const encoded = encodePacket(7, PacketType.Broadcast, 'Chat: 123, Player, (All) hi');
    const decoder = new PacketDecoder();

    const received = [];
    for (let i = 0; i < encoded.length; i++) {
      received.push(...decoder.push(encoded.subarray(i, i + 1)));
    }

    expect(received).toEqual([
      {
        id: 7,
        type: PacketType.Broadcast,
        body: Buffer.from('Chat: 123, Player, (All) hi', 'utf8'),
      },
    ]);
  });

  it('decodes multiple coalesced packets in a single TCP chunk', () => {
    const a = encodePacket(1, PacketType.ResponseValue, 'first');
    const b = encodePacket(2, PacketType.Broadcast, 'second');
    const c = encodePacket(3, PacketType.ResponseValue, '');
    const decoder = new PacketDecoder();

    expect(decoder.push(Buffer.concat([a, b, c]))).toEqual([
      { id: 1, type: PacketType.ResponseValue, body: Buffer.from('first', 'utf8') },
      { id: 2, type: PacketType.Broadcast, body: Buffer.from('second', 'utf8') },
      { id: 3, type: PacketType.ResponseValue, body: Buffer.alloc(0) },
    ]);
  });

  it('preserves raw split UTF-8 bytes without U+FFFD corruption across frames', () => {
    // U+0141 ('Ł') is UTF-8 bytes [0xC5, 0x81].
    const part1 = encodePacket(10, PacketType.ResponseValue, Buffer.from([0xc5]));
    const part2 = encodePacket(10, PacketType.ResponseValue, Buffer.from([0x81]));
    const decoder = new PacketDecoder();

    const packets = decoder.push(Buffer.concat([part1, part2]));
    expect(packets).toHaveLength(2);
    expect(Buffer.concat(packets.map((p) => p.body)).toString('utf8')).toBe('Ł');
  });

  it('rejects string payloads containing NUL bytes', () => {
    expect(() => encodePacket(1, PacketType.ExecCommand, 'say hi\0extra')).toThrow(
      RconProtocolError,
    );
  });

  it('rejects packets shorter than MIN_PACKET_LENGTH', () => {
    const bad = Buffer.alloc(8);
    bad.writeInt32LE(MIN_PACKET_LENGTH - 1, 0);
    const decoder = new PacketDecoder();

    expect(() => decoder.push(bad)).toThrow(RconProtocolError);
  });

  it('rejects negative or oversized packet lengths to prevent unbounded buffering', () => {
    const negative = Buffer.alloc(8);
    negative.writeInt32LE(-5, 0);
    const decoder = new PacketDecoder(128);
    expect(() => decoder.push(negative)).toThrow(RconProtocolError);

    const oversized = Buffer.alloc(8);
    oversized.writeInt32LE(129, 0);
    expect(() => decoder.push(oversized)).toThrow(RconProtocolError);
  });

  it('resets partial buffer state after reset()', () => {
    const partial = encodePacket(1, PacketType.ResponseValue, 'hello').subarray(0, 6);
    const full = encodePacket(2, PacketType.ResponseValue, 'world');
    const decoder = new PacketDecoder();

    expect(decoder.push(partial)).toEqual([]);
    decoder.reset();
    expect(decoder.push(full)).toEqual([
      { id: 2, type: PacketType.ResponseValue, body: Buffer.from('world', 'utf8') },
    ]);
  });
});
