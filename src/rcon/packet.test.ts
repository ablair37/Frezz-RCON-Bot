import { describe, expect, it } from 'vitest';
import { RconProtocolError } from './errors.js';
import { MIN_PACKET_LENGTH, PacketDecoder, PacketType, encodePacket } from './packet.js';

describe('packet encoding and decoding', () => {
  it('round-trips a standard packet including UTF-8 characters', () => {
    const encoded = encodePacket(42, PacketType.ExecCommand, 'say "Héllo — 日本語"');
    const decoder = new PacketDecoder();

    const packets = decoder.push(encoded);
    expect(packets).toEqual([
      { id: 42, type: PacketType.ExecCommand, body: 'say "Héllo — 日本語"' },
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
      { id: 7, type: PacketType.Broadcast, body: 'Chat: 123, Player, (All) hi' },
    ]);
  });

  it('decodes multiple coalesced packets in a single TCP chunk', () => {
    const a = encodePacket(1, PacketType.ResponseValue, 'first');
    const b = encodePacket(2, PacketType.Broadcast, 'second');
    const c = encodePacket(3, PacketType.ResponseValue, '');
    const decoder = new PacketDecoder();

    expect(decoder.push(Buffer.concat([a, b, c]))).toEqual([
      { id: 1, type: PacketType.ResponseValue, body: 'first' },
      { id: 2, type: PacketType.Broadcast, body: 'second' },
      { id: 3, type: PacketType.ResponseValue, body: '' },
    ]);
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
    expect(decoder.push(full)).toEqual([{ id: 2, type: PacketType.ResponseValue, body: 'world' }]);
  });
});
