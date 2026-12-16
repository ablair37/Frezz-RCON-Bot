import mongoose from 'mongoose';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { destinationState, type DestinationReceipt } from './destination-state.js';

const model = mongoose.model<DestinationReceipt>('PunishmentDestination');
afterEach(() => vi.restoreAllMocks());

describe('destination delivery evidence', () => {
  it('settles the observed attempt without removing a newer retry', async () => {
    const save = vi.spyOn(destinationState, 'save').mockResolvedValue();
    const remove = vi
      .spyOn(model, 'deleteMany')
      .mockReturnValue({ exec: () => Promise.resolve({ deletedCount: 1 }) } as never);
    const receipt: DestinationReceipt = {
      operationId: 'op',
      serverId: 'eu1',
      playFabId: 'AABBCCDDEEFF0011',
      kind: 'ban',
      action: 'ban',
      date: new Date(1000),
      uncertain: true,
    };
    await destinationState.settle(receipt, true);
    expect(save).toHaveBeenCalledWith([{ ...receipt, uncertain: false }]);
    expect(remove).toHaveBeenCalledWith({
      operationId: 'op',
      serverId: 'eu1',
      uncertain: true,
      date: { $lte: new Date(1000) },
    });
    save.mockClear();
    await destinationState.settle(receipt, false);
    expect(save).not.toHaveBeenCalled();
  });

  it('upserts repeat observations without letting an uncertain release advance a confirmed release', async () => {
    const write = vi.spyOn(model, 'bulkWrite').mockResolvedValue({} as never);
    const receipt: DestinationReceipt = {
      operationId: 'same-admission',
      serverId: 'eu1',
      playFabId: 'AABBCCDDEEFF0011',
      kind: 'mute',
      action: 'unmute',
      date: new Date(1000),
      uncertain: false,
    };
    await destinationState.save([receipt, { ...receipt, date: new Date(2000), uncertain: true }]);
    const ops = write.mock.calls[0]?.[0];
    expect(ops).toEqual(
      [false, true].map((uncertain) => ({
        updateOne: {
          filter: { operationId: receipt.operationId, serverId: receipt.serverId, uncertain },
          update: {
            $setOnInsert: { playFabId: receipt.playFabId, kind: 'mute', action: 'unmute' },
            $max: { date: new Date(uncertain ? 2000 : 1000) },
          },
          upsert: true,
        },
      })),
    );
  });
});
