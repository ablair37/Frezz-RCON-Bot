/**
 * Banned-word matching that resists common evasion without flagging innocent words:
 * - case, accents and full-width letters are folded;
 * - leetspeak digits/symbols map to letters (`5h1t` -> `shit`);
 * - letters split by separators (`f.u.c.k`, `f u c k`) are joined;
 * - repeated letters are collapsed when comparing (`fuuuck`);
 * - matching is whole-word, so `class` never matches `ass`. An entry ending in `*` matches any
 *   word starting with it (`fuck*` also catches `fucking`).
 */

const LEET: Readonly<Record<string, string>> = {
  '0': 'o',
  '1': 'i',
  '3': 'e',
  '4': 'a',
  '5': 's',
  '7': 't',
  '8': 'b',
  '@': 'a',
  $: 's',
  '!': 'i',
  '|': 'i',
};

/** Lowercase, accent-free, leet-mapped text; anything that isn't a letter becomes a space. */
export function foldText(text: string): string {
  const folded = text
    .normalize('NFKD')
    .replace(/\p{M}+/gu, '')
    .toLowerCase();
  let out = '';
  for (const char of folded) {
    const mapped = LEET[char] ?? char;
    out += /\p{L}/u.test(mapped) ? mapped : ' ';
  }
  return out;
}

/** `fuuuuck` -> `fuck`. */
export function collapseRepeats(word: string): string {
  return word.replace(/(\p{L})\1+/gu, '$1');
}

/**
 * Words to check: every folded word, plus runs of single letters joined together
 * (`f u c k` -> `fuck`), so spacing out a word doesn't hide it.
 */
export function candidateWords(text: string): string[] {
  const tokens = foldText(text).split(/\s+/).filter(Boolean);
  const words = new Set(tokens);
  let run = '';
  for (const token of [...tokens, '']) {
    if (token.length === 1) {
      run += token;
      continue;
    }
    if (run.length >= 3) words.add(run);
    run = '';
  }
  return [...words];
}

export interface CompiledEntry {
  /** The entry as stored. */
  entry: string;
  /** Folded entry, e.g. `ass`. */
  stem: string;
  /** Folded entry with repeats collapsed, e.g. `as`. */
  collapsed: string;
  prefix: boolean;
}

/** Normalizes word-list entries; blank or symbol-only entries are dropped. */
export function compileWordList(entries: readonly string[]): CompiledEntry[] {
  const compiled: CompiledEntry[] = [];
  const seen = new Set<string>();
  for (const raw of entries) {
    const trimmed = raw.trim();
    const prefix = trimmed.endsWith('*');
    const stem = foldText(prefix ? trimmed.slice(0, -1) : trimmed).replace(/\s+/g, '');
    if (!stem) continue;
    const key = `${stem}${prefix ? '*' : ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    compiled.push({ entry: trimmed, stem, collapsed: collapseRepeats(stem), prefix });
  }
  return compiled;
}

function matches(word: string, item: CompiledEntry): boolean {
  if (item.prefix ? word.startsWith(item.stem) : word === item.stem) return true;
  // Stretched letters (`fuuuck`, `asss`): compare with repeats collapsed, but only for words at
  // least as long as the entry, so `as` never matches `ass`.
  if (word.length < item.stem.length) return false;
  const collapsed = collapseRepeats(word);
  return item.prefix ? collapsed.startsWith(item.collapsed) : collapsed === item.collapsed;
}

/** The word-list entries found in `text` (each at most once). */
export function findBannedWords(text: string, list: readonly CompiledEntry[]): string[] {
  if (list.length === 0 || !text) return [];
  const words = candidateWords(text);
  return list.filter((item) => words.some((word) => matches(word, item))).map((item) => item.entry);
}
