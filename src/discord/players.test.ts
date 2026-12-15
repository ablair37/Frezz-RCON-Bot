import { describe, expect, it } from 'vitest';
import { matchPlayers, pickPlayer, playerChoices, playerLabel, resolvePlayer } from './players.js';

const bob = { id: 'AAAA111122223333', name: 'Bob' };
const bobby = { id: 'BBBB111122223333', name: 'Bobby' };
const robert = { id: 'CCCC111122223333', name: 'Robert the Bob' };
const twinA = { id: 'DDDD111122223333', name: 'Twin' };
const twinB = { id: 'EEEE111122223333', name: 'twin' };
const players = [robert, bobby, bob, twinA, twinB];

describe('matchPlayers', () => {
  it('ranks exact, prefix, then contains', () => {
    expect(matchPlayers('bob', players)).toEqual([bob, bobby, robert]);
  });

  it('matches ids by prefix', () => {
    expect(matchPlayers('cccc', players)).toEqual([robert]);
  });

  it('returns everyone, sorted, for an empty query', () => {
    expect(matchPlayers('  ', players)).toHaveLength(players.length);
  });
});

describe('playerChoices', () => {
  it('uses the PlayFab id as the value and caps at 25', () => {
    const many = Array.from({ length: 30 }, (_, i) => ({
      id: `${i}`.padStart(16, '0'),
      name: `P${i}`,
    }));
    const choices = playerChoices('', many);
    expect(choices).toHaveLength(25);
    expect(playerChoices('bobby', players)).toEqual([
      { name: 'Bobby (BBBB111122223333)', value: 'BBBB111122223333' },
    ]);
  });

  it('truncates names to Discord’s 100 characters', () => {
    const [choice] = playerChoices('', [{ id: '1'.repeat(16), name: 'x'.repeat(200) }]);
    expect(choice?.name).toHaveLength(100);
  });
});

describe('resolvePlayer', () => {
  it('is exact for an id (any case) or a unique exact name', () => {
    expect(resolvePlayer('aaaa111122223333', players)).toEqual({ kind: 'exact', player: bob });
    expect(resolvePlayer('BOB', players)).toEqual({ kind: 'exact', player: bob });
  });

  it('asks when several players share an exact name', () => {
    expect(resolvePlayer('twin', players)).toEqual({
      kind: 'ambiguous',
      candidates: [twinA, twinB],
    });
  });

  it('needs confirmation for a single partial match', () => {
    expect(resolvePlayer('robert', players)).toEqual({ kind: 'fuzzy', player: robert });
  });

  it('asks when several players partly match', () => {
    expect(resolvePlayer('bo', players)).toEqual({
      kind: 'ambiguous',
      candidates: [bob, bobby, robert],
    });
  });

  it('passes unknown PlayFab ids through for an offline lookup', () => {
    expect(resolvePlayer('ffff111122223333', players)).toEqual({
      kind: 'id',
      id: 'FFFF111122223333',
    });
  });

  it('never resolves an offline id to a player whose name is that id', () => {
    const offline = 'AAAAAAAAAAAAAAAA';
    const impostor = { id: 'BBBBBBBBBBBBBBBB', name: offline };
    const lookalike = { id: 'CCCCCCCCCCCCCCCC', name: `${offline} fan` };
    // Typed, any case, and as an autocomplete value whose player has since left.
    for (const input of [offline, offline.toLowerCase(), ` ${offline} `]) {
      expect(resolvePlayer(input, [impostor, lookalike])).toEqual({ kind: 'id', id: offline });
    }
    // 15-character ids (as in the old bot's logs) are ids too.
    expect(
      resolvePlayer('909275ECE8FEDDB', [{ id: 'B'.repeat(16), name: '909275ECE8FEDDB' }]),
    ).toEqual({ kind: 'id', id: '909275ECE8FEDDB' });
  });

  it('pickPlayer hands the offline id back instead of acting on the impostor', async () => {
    const impostor = { id: 'BBBBBBBBBBBBBBBB', name: 'AAAAAAAAAAAAAAAA' };
    // No prompt may run on this path: an empty owner would throw if one did.
    await expect(pickPlayer({} as never, 'AAAAAAAAAAAAAAAA', [impostor])).resolves.toEqual({
      kind: 'id',
      id: 'AAAAAAAAAAAAAAAA',
    });
  });

  it('still prefers an online player whose id matches over a name collision', () => {
    const real = { id: 'AAAAAAAAAAAAAAAA', name: 'Real' };
    const impostor = { id: 'BBBBBBBBBBBBBBBB', name: 'AAAAAAAAAAAAAAAA' };
    expect(resolvePlayer('AAAAAAAAAAAAAAAA', [impostor, real])).toEqual({
      kind: 'exact',
      player: real,
    });
  });

  it('finds nothing for unknown names or empty input', () => {
    expect(resolvePlayer('zed', players)).toEqual({ kind: 'none' });
    expect(resolvePlayer('', players)).toEqual({ kind: 'none' });
  });
});

describe('playerLabel', () => {
  it('escapes markdown in names', () => {
    expect(playerLabel({ id: 'X', name: '**bold**' })).toBe('\\*\\*bold\\*\\* (X)');
  });
});
