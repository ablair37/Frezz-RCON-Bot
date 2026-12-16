import { afterEach, describe, expect, it, vi } from 'vitest';
import { InfractionModel } from '../../db/models/index.js';
import { AutomodWordModel, MongoInfractionStore, MongoWordListStore } from './store.js';

/**
 * The repo never talks to a real database in tests: model methods are mocked. These fakes
 * evaluate the filters the stores send against in-memory rows, so the query logic itself is
 * what's under test.
 */
type Doc = Record<string, unknown>;

function compare(value: unknown, op: string, operand: unknown): boolean {
  switch (op) {
    case '$exists':
      return (value !== undefined) === operand;
    case '$gt':
    case '$gte':
    case '$lt':
    case '$lte': {
      if (value === undefined || value === null) return false;
      const a = value instanceof Date ? value.getTime() : (value as number);
      const b = operand instanceof Date ? operand.getTime() : (operand as number);
      if (op === '$gt') return a > b;
      if (op === '$gte') return a >= b;
      if (op === '$lt') return a < b;
      return a <= b;
    }
    case '$in':
      return (operand as unknown[]).includes(value);
    case '$regex':
      return typeof value === 'string' && (operand as RegExp).test(value);
    default:
      throw new Error(`fake filter does not support ${op}`);
  }
}

function matchesFilter(doc: Doc, filter: Doc): boolean {
  return Object.entries(filter).every(([key, condition]) => {
    if (key === '$or') return (condition as Doc[]).some((sub) => matchesFilter(doc, sub));
    if (key === '$and') return (condition as Doc[]).every((sub) => matchesFilter(doc, sub));
    const value = doc[key];
    if (condition instanceof RegExp) return typeof value === 'string' && condition.test(value);
    if (condition instanceof Date) return value instanceof Date && +value === +condition;
    if (condition !== null && typeof condition === 'object') {
      const ops = condition as Doc;
      return Object.entries(ops).every(([op, operand]) => {
        if (op === '$options') return true;
        if (op === '$regex') {
          const regex =
            operand instanceof RegExp
              ? operand
              : new RegExp(operand as string, (ops.$options as string | undefined) ?? '');
          return compare(value, '$regex', regex);
        }
        return compare(value, op, operand);
      });
    }
    return value === condition;
  });
}

function runPipeline(rows: Doc[], pipeline: Doc[]): Doc[] {
  let current = rows;
  for (const stage of pipeline) {
    if (stage.$match) {
      current = current.filter((row) => matchesFilter(row, stage.$match as Doc));
    } else if (stage.$group) {
      const group = stage.$group as { _id: null; total: { $sum: string } };
      if (current.length === 0) return [];
      const field = group.total.$sum.slice(1);
      current = [
        { _id: null, total: current.reduce((sum, row) => sum + (row[field] as number), 0) },
      ];
    } else {
      throw new Error(`fake pipeline does not support ${Object.keys(stage).join(',')}`);
    }
  }
  return current;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('MongoWordListStore', () => {
  it('treats a concurrent duplicate-key upsert as an existing word', async () => {
    vi.spyOn(AutomodWordModel, 'updateOne').mockReturnValue({
      exec: () => Promise.reject(Object.assign(new Error('duplicate'), { code: 11000 })),
    } as never);
    expect(await new MongoWordListStore().add('bad word')).toBe(false);
  });
  function fakeWords() {
    const rows: Doc[] = [];
    vi.spyOn(AutomodWordModel, 'updateOne').mockImplementation(((
      filter: Doc,
      update: { $setOnInsert: Doc },
      options: { upsert?: boolean },
    ) => ({
      exec: () => {
        if (rows.some((row) => matchesFilter(row, filter))) {
          return Promise.resolve({ upsertedCount: 0, matchedCount: 1 });
        }
        if (!options.upsert) return Promise.resolve({ upsertedCount: 0, matchedCount: 0 });
        rows.push({ ...update.$setOnInsert });
        return Promise.resolve({ upsertedCount: 1, matchedCount: 0 });
      },
    })) as never);
    vi.spyOn(AutomodWordModel, 'deleteOne').mockImplementation(((filter: Doc) => ({
      exec: () => {
        const index = rows.findIndex((row) => matchesFilter(row, filter));
        if (index === -1) return Promise.resolve({ deletedCount: 0 });
        rows.splice(index, 1);
        return Promise.resolve({ deletedCount: 1 });
      },
    })) as never);
    vi.spyOn(AutomodWordModel, 'find').mockImplementation((() => ({
      sort: () => ({
        lean: () => ({
          exec: () =>
            Promise.resolve(
              [...rows]
                .sort((a, b) => String(a.word).localeCompare(String(b.word)))
                .map((row) => ({ word: row.word })),
            ),
        }),
      }),
    })) as never);
    return rows;
  }

  it('declares a unique index on the normalized word', () => {
    expect(AutomodWordModel.schema.indexes()).toContainEqual([
      { word: 1 },
      expect.objectContaining({ unique: true }),
    ]);
    expect(AutomodWordModel.schema.path('word').options).toMatchObject({
      lowercase: true,
      trim: true,
    });
  });

  it('adds a word once, case- and whitespace-insensitively, and removes it', async () => {
    const rows = fakeWords();
    const store = new MongoWordListStore();
    expect(await store.add('  BadWord ', 'admin#1')).toBe(true);
    expect(await store.add('badword')).toBe(false);
    expect(await store.add('BADWORD')).toBe(false);
    expect(await store.add('   ')).toBe(false);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ word: 'badword', addedBy: 'admin#1' });
    expect(await store.list()).toEqual(['badword']);

    expect(await store.remove(' BADWORD')).toBe(true);
    expect(await store.remove('badword')).toBe(false);
    expect(await store.list()).toEqual([]);
  });

  it('uses an upsert with $setOnInsert so concurrent adds cannot duplicate', async () => {
    fakeWords();
    const update = vi.spyOn(AutomodWordModel, 'updateOne');
    await new MongoWordListStore().add('Word*');
    expect(update).toHaveBeenCalledWith(
      { word: 'word*' },
      { $setOnInsert: expect.objectContaining({ word: 'word*' }) as unknown },
      { upsert: true },
    );
  });
});

describe('MongoInfractionStore.countActive', () => {
  const NOW = new Date('2026-12-15T12:00:00Z');
  const DAY = 86_400_000;
  const PF = 'AABBCCDDEEFF0011';

  function fakeInfractions(rows: Doc[]) {
    vi.spyOn(InfractionModel, 'aggregate').mockImplementation(((pipeline: Doc[]) => ({
      exec: () => Promise.resolve(runPipeline(rows, pipeline)),
    })) as never);
  }

  it('counts unexpired rows and treats expiresAt == now as expired', async () => {
    fakeInfractions([
      { playFabId: PF, count: 1, createdAt: new Date(+NOW - DAY), expiresAt: new Date(+NOW + 1) },
      { playFabId: PF, count: 1, createdAt: new Date(+NOW - DAY), expiresAt: NOW },
      { playFabId: PF, count: 1, createdAt: new Date(+NOW - DAY), expiresAt: new Date(+NOW - 1) },
      { playFabId: 'FFFFFFFFFFFFFFFF', count: 5, createdAt: NOW, expiresAt: new Date(+NOW + DAY) },
    ]);
    expect(await new MongoInfractionStore().countActive(PF, NOW, 30)).toBe(1);
  });

  it('decays legacy rows without expiresAt by age, weighting by count', async () => {
    fakeInfractions([
      // Just inside the window.
      { playFabId: PF, count: 3, legacy: true, createdAt: new Date(+NOW - 30 * DAY + 1) },
      // Exactly at the cutoff: decayed.
      { playFabId: PF, count: 4, legacy: true, createdAt: new Date(+NOW - 30 * DAY) },
      { playFabId: PF, count: 7, legacy: true, createdAt: new Date(+NOW - 90 * DAY) },
    ]);
    expect(await new MongoInfractionStore().countActive(PF, NOW, 30)).toBe(3);
  });

  it('counts legacy rows stored with lowercase or mixed-case PlayFab IDs', async () => {
    fakeInfractions([
      {
        playFabId: PF.toLowerCase(),
        count: 2,
        legacy: true,
        createdAt: new Date(+NOW - 30 * DAY + 1),
      },
      { playFabId: PF.toLowerCase(), count: 9, legacy: true, createdAt: new Date(+NOW - 30 * DAY) },
      { playFabId: 'aaBBccDDeeFF0011', count: 1, createdAt: NOW, expiresAt: new Date(+NOW + 1) },
      { playFabId: PF, count: 1, createdAt: NOW, expiresAt: new Date(+NOW + DAY) },
    ]);
    const store = new MongoInfractionStore();
    expect(await store.countActive(PF, NOW, 30)).toBe(4);
    expect(await store.countActive(PF.toLowerCase(), NOW, 30)).toBe(4);
  });

  it('returns 0 when nothing is active', async () => {
    fakeInfractions([]);
    expect(await new MongoInfractionStore().countActive(PF, NOW, 30)).toBe(0);
  });
});
