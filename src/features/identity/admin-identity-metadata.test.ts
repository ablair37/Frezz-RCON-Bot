import { afterEach, describe, expect, it, vi } from 'vitest';
import mongoose, { type ClientSession } from 'mongoose';
import { AdminActionModel, PunishmentModel, type AdminAction } from '../../db/index.js';
import { createAdminIdentityService } from './admin-identity-service.js';
import { createMongooseAdminAuditStore } from './admin-identity-store.js';
import type { AdminActionRecord } from './admin-identity-types.js';
import { createInMemoryAdminAuditStore } from './fixtures/in-memory-admin-audit-store.js';
import { createInMemoryPlayerLinkStore } from './fixtures/in-memory-store.js';
import { createPlayerLinkService } from './link-service.js';

const discordId = '100000000000000001';
const playFabId = '8DB047B901A3A6D0';
const earlier = new Date('2026-12-14T10:00:00Z');
const later = new Date('2026-12-14T12:00:00Z');

function action(overrides: Partial<AdminActionRecord> = {}): AdminActionRecord {
  return {
    id: 'action-1',
    serverId: 'eu_1',
    adminKey: `discord:${discordId}`,
    adminName: 'Test Admin',
    discordId,
    source: 'discord',
    command: 'rcon',
    date: '2026-12-14',
    count: 1,
    ...overrides,
  };
}

async function linkedService(records: AdminActionRecord[]) {
  const linkService = createPlayerLinkService({ store: createInMemoryPlayerLinkStore() });
  await linkService.bindAdmin({ playFabId, discordId, linkedBy: 'onboarding' });
  const auditStore = createInMemoryAdminAuditStore({ adminActions: records });
  return { auditStore, service: createAdminIdentityService({ linkService, auditStore }) };
}

afterEach(() => vi.restoreAllMocks());

describe('admin action audit metadata', () => {
  it.each([false, true])(
    'preserves lastSuccess=%s through the production adapter and repeated rebuild',
    async (lastSuccess) => {
      const metadata = {
        lastCommand: 'ListPlayers',
        lastTimestamp: later,
        lastSuccess,
        lastError: lastSuccess ? '' : 'synthetic timeout',
      };
      let documents: Array<AdminAction & { _id?: string }> = [
        { ...action(), _id: 'stored-action', ...metadata },
      ];
      const query = (read: () => unknown[]) => ({
        sort() {
          return this;
        },
        limit() {
          return this;
        },
        session() {
          return this;
        },
        lean() {
          return Promise.resolve(structuredClone(read()));
        },
      });
      vi.spyOn(PunishmentModel, 'find').mockReturnValue(query(() => []) as never);
      vi.spyOn(mongoose.connection, 'transaction').mockImplementation((operation) =>
        operation({} as ClientSession),
      );
      vi.spyOn(AdminActionModel, 'find').mockImplementation(() => query(() => documents) as never);
      vi.spyOn(AdminActionModel, 'deleteMany').mockImplementation(() => {
        const deletedCount = documents.length;
        documents = [];
        return Promise.resolve({ acknowledged: true, deletedCount }) as never;
      });
      vi.spyOn(AdminActionModel, 'insertMany').mockImplementation((entries) => {
        documents = structuredClone(entries as AdminAction[]);
        return Promise.resolve([]);
      });
      const auditStore = createMongooseAdminAuditStore();
      const service = createAdminIdentityService({
        auditStore,
        linkService: createPlayerLinkService({ store: createInMemoryPlayerLinkStore() }),
      });

      expect((await auditStore.findAdminActions({}))[0]).toMatchObject(metadata);
      for (let attempt = 0; attempt < 2; attempt += 1) {
        expect(await service.rebuildAdminActions()).toMatchObject({
          deleted: 1,
          inserted: 1,
          preservedNonPunishment: 1,
        });
        expect(documents).toHaveLength(1);
        expect(documents[0]).toMatchObject({ ...metadata, count: 1 });
      }
    },
  );

  it.each([false, true])(
    'keeps the latest linked invocation regardless of input order (reversed=%s)',
    async (reverse) => {
      const newest = {
        lastCommand: 'ListPlayers',
        lastTimestamp: later,
        lastSuccess: false,
        lastError: 'synthetic timeout',
      };
      const records = [
        action({
          id: 'older',
          count: 2,
          lastTimestamp: earlier,
          lastCommand: 'Info',
          lastSuccess: true,
        }),
        action({
          id: 'newer',
          adminKey: `playfab:${playFabId}`,
          discordId: undefined,
          playFabId,
          count: 3,
          ...newest,
        }),
        action({ id: 'legacy-without-metadata', count: 4 }),
      ];
      if (reverse) records.reverse();
      const { auditStore, service } = await linkedService(records);
      // Exercise the service independently of the fixture's default record ordering.
      const read = vi.spyOn(auditStore, 'findAdminActions').mockResolvedValueOnce(records);
      const rebuilt = await service.rebuildAdminActions();
      expect(rebuilt.entries).toEqual([
        expect.objectContaining({ adminKey: `playfab:${playFabId}`, count: 9, ...newest }),
      ]);
      read.mockRestore();
      expect((await service.rebuildAdminActions()).entries).toEqual(rebuilt.entries);
      expect(auditStore.adminActions[0]).toMatchObject(newest);
    },
  );

  it('does not carry an old failure into a newer successful invocation', async () => {
    const { service } = await linkedService([
      action({
        id: 'old',
        lastCommand: 'Info',
        lastTimestamp: earlier,
        lastSuccess: false,
        lastError: 'old error',
      }),
      action({
        id: 'new',
        adminKey: `playfab:${playFabId}`,
        playFabId,
        lastCommand: 'ListPlayers',
        lastTimestamp: later,
        lastSuccess: true,
      }),
    ]);
    const entry = (await service.rebuildAdminActions()).entries[0];
    expect(entry).toMatchObject({
      lastCommand: 'ListPlayers',
      lastTimestamp: later,
      lastSuccess: true,
    });
    expect(entry).not.toHaveProperty('lastError');
  });

  it.each([undefined, later])(
    'breaks timestamp ties consistently, including undated legacy metadata (%s)',
    async (lastTimestamp) => {
      const first = action({ id: 'a', lastCommand: 'Info', lastTimestamp, lastSuccess: true });
      const second = action({
        id: 'z',
        lastCommand: 'ListPlayers',
        lastTimestamp,
        lastSuccess: false,
      });
      const results = [];
      for (const records of [
        [first, second],
        [second, first],
      ]) {
        const { auditStore, service } = await linkedService(records);
        vi.spyOn(auditStore, 'findAdminActions').mockResolvedValueOnce(records);
        results.push((await service.rebuildAdminActions()).entries);
      }
      expect(results[0]).toEqual(results[1]);
      expect(results[0]?.[0]).toMatchObject({ lastCommand: 'ListPlayers', lastSuccess: false });
    },
  );

  it('keeps legacy rows without metadata optional', async () => {
    const { service } = await linkedService([action()]);
    const entry = (await service.rebuildAdminActions()).entries[0];
    for (const key of ['lastCommand', 'lastTimestamp', 'lastSuccess', 'lastError']) {
      expect(entry).not.toHaveProperty(key);
    }
  });
});
