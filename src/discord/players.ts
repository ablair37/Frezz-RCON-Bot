import { escapeMarkdown } from 'discord.js';
import { choose, confirm, type PromptOwner } from './components/prompt.js';

/** A player as the picker needs one. `id` is the PlayFab id. */
export interface PlayerRef {
  id: string;
  name: string;
}

const MAX_CHOICES = 25;
/** PlayFab ids are 14-16 hex characters. */
const PLAYFAB_ID = /^[0-9a-f]{14,16}$/i;

enum Rank {
  ExactId,
  ExactName,
  NamePrefix,
  IdPrefix,
  NameContains,
}

/** Discord-safe one-line label: markdown escaped, so names cannot format or ping. */
export function playerLabel(player: PlayerRef): string {
  return `${escapeMarkdown(player.name)} (${player.id})`;
}

function rank(query: string, player: PlayerRef): Rank | undefined {
  const id = player.id.toLowerCase();
  const name = player.name.toLowerCase();
  if (id === query) return Rank.ExactId;
  if (name === query) return Rank.ExactName;
  if (name.startsWith(query)) return Rank.NamePrefix;
  if (id.startsWith(query)) return Rank.IdPrefix;
  if (name.includes(query)) return Rank.NameContains;
  return undefined;
}

/** Players matching `query` by id or name, best first. An empty query matches everyone. */
export function matchPlayers(query: string, players: readonly PlayerRef[]): PlayerRef[] {
  const q = query.trim().toLowerCase();
  const ranked: { player: PlayerRef; rank: Rank }[] = [];
  for (const player of players) {
    const r = q === '' ? Rank.NameContains : rank(q, player);
    if (r !== undefined) ranked.push({ player, rank: r });
  }
  ranked.sort((a, b) => a.rank - b.rank || a.player.name.localeCompare(b.player.name));
  return ranked.map((entry) => entry.player);
}

/** Autocomplete choices: the value is always the PlayFab id, so a picked entry is exact. */
export function playerChoices(
  query: string,
  players: readonly PlayerRef[],
): { name: string; value: string }[] {
  return matchPlayers(query, players)
    .slice(0, MAX_CHOICES)
    .map((p) => ({ name: `${p.name} (${p.id})`.slice(0, 100), value: p.id }));
}

export type Resolution =
  /** An exact id, or the only player with exactly this name. Safe to act on. */
  | { kind: 'exact'; player: PlayerRef }
  /** One partial match: confirm before acting. */
  | { kind: 'fuzzy'; player: PlayerRef }
  /** Several matches (at most 25, best first): ask which. */
  | { kind: 'ambiguous'; candidates: PlayerRef[] }
  /** Looks like a PlayFab id but is not in the list (e.g. offline): look it up elsewhere. */
  | { kind: 'id'; id: string }
  | { kind: 'none' };

/** Resolves typed or autocompleted input against a player list, without guessing. */
export function resolvePlayer(input: string, players: readonly PlayerRef[]): Resolution {
  const query = input.trim();
  if (query === '') return { kind: 'none' };
  const lower = query.toLowerCase();
  const byId = players.find((p) => p.id.toLowerCase() === lower);
  if (byId) return { kind: 'exact', player: byId };
  // A full id that is not online means that (offline) player, never someone whose name equals
  // it: names are free text, so a player could otherwise name themselves after another's id.
  // An autocompleted id whose player has since left lands here too.
  if (PLAYFAB_ID.test(query)) return { kind: 'id', id: query.toUpperCase() };

  const exactNames = players.filter((p) => p.name.toLowerCase() === lower);
  if (exactNames.length === 1 && exactNames[0]) return { kind: 'exact', player: exactNames[0] };
  if (exactNames.length > 1) {
    return { kind: 'ambiguous', candidates: exactNames.slice(0, MAX_CHOICES) };
  }

  const matches = matchPlayers(query, players);
  if (matches.length === 1 && matches[0]) return { kind: 'fuzzy', player: matches[0] };
  if (matches.length > 1) return { kind: 'ambiguous', candidates: matches.slice(0, MAX_CHOICES) };
  return { kind: 'none' };
}

export type PickResult =
  | { kind: 'player'; player: PlayerRef }
  | { kind: 'id'; id: string }
  | { kind: 'notFound' }
  | { kind: 'cancelled' }
  | { kind: 'timeout' };

/**
 * Turns player input into one player, asking the command's user when it is not exact:
 * a single partial match needs a confirm click, several matches show a picker.
 */
export async function pickPlayer(
  owner: PromptOwner,
  input: string,
  players: readonly PlayerRef[],
): Promise<PickResult> {
  const resolution = resolvePlayer(input, players);
  switch (resolution.kind) {
    case 'exact':
      return { kind: 'player', player: resolution.player };
    case 'id':
      return { kind: 'id', id: resolution.id };
    case 'none':
      return { kind: 'notFound' };
    case 'fuzzy': {
      const answer = await confirm(owner, {
        prompt: `Did you mean ${playerLabel(resolution.player)}?`,
        confirmLabel: 'Yes',
        danger: false,
      });
      if (answer === 'confirmed') return { kind: 'player', player: resolution.player };
      return { kind: answer };
    }
    case 'ambiguous': {
      const answer = await choose(owner, {
        prompt: `Several players match "${escapeMarkdown(input.trim())}". Which one?`,
        choices: resolution.candidates.map((p) => ({
          label: p.name,
          value: p.id,
          description: p.id,
        })),
      });
      if (answer.kind !== 'chosen') return answer;
      const player = resolution.candidates.find((p) => p.id === answer.value);
      return player ? { kind: 'player', player } : { kind: 'notFound' };
    }
  }
}
