/**
 * Banned-word matching that resists common evasion without flagging innocent words:
 * - case, accents and full-width letters are folded;
 * - leetspeak digits/symbols inside a word map to letters (`5h1t`, `$hit`, `sh!t` -> `shit`), but
 *   `!` and `|` at a word's edge are punctuation (`shit!`), and number-only tokens stay numbers;
 * - letters split by separators (`f.u.c.k`, `f u c k`) are joined, also when the spaced word sits
 *   next to a one-letter word (`I s h i t`);
 * - stretched letters are tolerated (`fuuuck`, `asssss`), but an entry's own doubled letters are
 *   required (`ass*` matches `asshole`, never `ask`);
 * - matching is whole-word, so `class` never matches `ass`. An entry ending in `*` matches any
 *   word starting with it (`fuck*` also catches `fucking`);
 * - an entry with spaces is a phrase (`bad word`), matched as consecutive words or joined
 *   (`badword`). A trailing `*` applies to the last word.
 */

/** Leet characters that are always part of a word when they touch a letter. */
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
};

/** Leet characters that are also common punctuation: letters only between two letter-like characters. */
const AMBIGUOUS_LEET: Readonly<Record<string, string>> = {
  '!': 'i',
  '|': 'i',
};

const LETTER_RE = /\p{L}/u;

function prepare(text: string): string[] {
  return [
    ...text
      .normalize('NFKD')
      .replace(/\p{M}+/gu, '')
      .toLowerCase(),
  ];
}

function isLetterLike(char: string | undefined): boolean {
  return char !== undefined && (LETTER_RE.test(char) || char in LEET || char in AMBIGUOUS_LEET);
}

/**
 * Lowercase, accent-free, leet-mapped text; anything that isn't part of a word becomes a space.
 * With `ambiguousAsLetters`, a `!`/`|` between two letter-like characters becomes `i`
 * (`sh!t`); by default it separates words (`hello!world`).
 */
export function foldText(text: string, ambiguousAsLetters = false): string {
  const chars = prepare(text);
  const out: string[] = chars.map(() => ' ');
  // Split into runs of letter-like characters; map leet only in runs that contain a real letter.
  let start = 0;
  while (start < chars.length) {
    if (!isLetterLike(chars[start])) {
      start += 1;
      continue;
    }
    let end = start;
    while (end < chars.length && isLetterLike(chars[end])) end += 1;
    const run = chars.slice(start, end);
    if (run.some((char) => LETTER_RE.test(char))) {
      run.forEach((char, offset) => {
        const index = start + offset;
        if (LETTER_RE.test(char)) {
          out[index] = char;
        } else if (char in LEET) {
          out[index] = LEET[char] ?? ' ';
        } else if (
          ambiguousAsLetters &&
          offset > 0 &&
          offset < run.length - 1 &&
          run.slice(0, offset).some((c) => !(c in AMBIGUOUS_LEET)) &&
          run.slice(offset + 1).some((c) => !(c in AMBIGUOUS_LEET))
        ) {
          out[index] = AMBIGUOUS_LEET[char] ?? ' ';
        }
      });
    }
    start = end;
  }
  return out.join('');
}

/** `fuuuuck` -> `fuck`. */
export function collapseRepeats(word: string): string {
  return word.replace(/(\p{L})\1+/gu, '$1');
}

function tokenize(folded: string): string[] {
  return folded.split(/\s+/).filter(Boolean);
}

/** Single letters that are also words, so a spaced-out word next to them is still found. */
const ONE_LETTER_WORDS = new Set(['a', 'i']);

/** Joined forms of a run of single letters, with standalone `a`/`i` trimmed off either end. */
function joinedRuns(run: string[], words: Set<string>): void {
  let lead = 0;
  while (lead < run.length && ONE_LETTER_WORDS.has(run[lead] ?? '')) lead += 1;
  let trail = 0;
  while (trail < run.length && ONE_LETTER_WORDS.has(run[run.length - 1 - trail] ?? '')) trail += 1;
  for (let from = 0; from <= lead; from += 1) {
    for (let cut = 0; cut <= trail; cut += 1) {
      const joined = run.slice(from, run.length - cut).join('');
      if (joined.length >= 3) words.add(joined);
    }
  }
}

function addCandidates(tokens: string[], words: Set<string>): void {
  for (const token of tokens) words.add(token);
  let run: string[] = [];
  for (const token of [...tokens, '']) {
    if (token.length === 1) {
      run.push(token);
      continue;
    }
    if (run.length >= 3) joinedRuns(run, words);
    run = [];
  }
}

/** Token sequences to check: `!`/`|` read as separators, and read as letters. */
function tokenVariants(text: string): string[][] {
  const plain = tokenize(foldText(text));
  const lettered = tokenize(foldText(text, true));
  return plain.join(' ') === lettered.join(' ') ? [plain] : [plain, lettered];
}

/**
 * Words to check: every folded word, plus runs of single letters joined together
 * (`f u c k` -> `fuck`), so spacing out a word doesn't hide it.
 */
export function candidateWords(text: string): string[] {
  const words = new Set<string>();
  for (const tokens of tokenVariants(text)) addCandidates(tokens, words);
  return [...words];
}

export interface CompiledEntry {
  /** The entry as stored. */
  entry: string;
  /** Folded entry with spaces removed, e.g. `ass`, `badword`. */
  stem: string;
  /** Folded words of the entry; more than one for a phrase. */
  words: string[];
  prefix: boolean;
  /** Matches a whole candidate word against the joined stem. */
  joinedPattern: RegExp;
  /** One pattern per phrase word (the last honours `prefix`). */
  wordPatterns: RegExp[];
}

/**
 * `ass` -> `^a+s{2,}$`: every letter may be stretched, but the entry's own repeats must be there,
 * so stretched words match and shorter look-alikes (`as`, `ask` for `ass*`) don't.
 */
function stretchPattern(stem: string, prefix: boolean): RegExp {
  let source = '^';
  for (const match of stem.matchAll(/(\p{L})\1*/gu)) {
    const letter = match[1] ?? '';
    const count = match[0].length;
    source += count === 1 ? `${letter}+` : `${letter}{${count},}`;
  }
  return new RegExp(prefix ? source : `${source}$`, 'u');
}

/** Normalizes word-list entries; blank or symbol-only entries are dropped. */
export function compileWordList(entries: readonly string[]): CompiledEntry[] {
  const compiled: CompiledEntry[] = [];
  const seen = new Set<string>();
  for (const raw of entries) {
    const trimmed = raw.trim();
    const prefix = trimmed.endsWith('*');
    const words = tokenize(foldText(prefix ? trimmed.slice(0, -1) : trimmed, true));
    const stem = words.join('');
    if (!stem) continue;
    const key = `${words.join(' ')}${prefix ? '*' : ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    compiled.push({
      entry: trimmed,
      stem,
      words,
      prefix,
      joinedPattern: stretchPattern(stem, prefix),
      wordPatterns: words.map((word, index) =>
        stretchPattern(word, prefix && index === words.length - 1),
      ),
    });
  }
  return compiled;
}

function phraseIn(tokens: readonly string[], item: CompiledEntry): boolean {
  const size = item.wordPatterns.length;
  for (let start = 0; start + size <= tokens.length; start += 1) {
    if (item.wordPatterns.every((pattern, offset) => pattern.test(tokens[start + offset] ?? ''))) {
      return true;
    }
  }
  return false;
}

/** The word-list entries found in `text` (each at most once). */
export function findBannedWords(text: string, list: readonly CompiledEntry[]): string[] {
  if (list.length === 0 || !text) return [];
  const words = candidateWords(text);
  const variants = list.some((item) => item.words.length > 1) ? tokenVariants(text) : [];
  return list
    .filter(
      (item) =>
        words.some((word) => item.joinedPattern.test(word)) ||
        (item.words.length > 1 && variants.some((tokens) => phraseIn(tokens, item))),
    )
    .map((item) => item.entry);
}
