/**
 * In-game command argument parsing: shell-style quoted tokens and duration values.
 *
 * Tokenization rules:
 * - Whitespace separates bare words.
 * - Single and double quotes group text (including whitespace) into one token.
 * - A backslash escapes the next character outside quotes. Inside quotes it escapes the matching
 *   quote and a backslash; any other backslash is kept literally.
 * - Empty quoted strings (`""` or `''`) produce an empty token.
 */

export type ArgumentParseErrorCode = 'unterminated_quote' | 'trailing_escape';

export class ArgumentParseError extends Error {
  readonly code: ArgumentParseErrorCode;
  readonly input: string;
  readonly position: number;

  constructor(code: ArgumentParseErrorCode, message: string, input: string, position: number) {
    super(message);
    this.name = 'ArgumentParseError';
    this.code = code;
    this.input = input;
    this.position = position;
  }
}

export function parseArguments(input: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let inToken = false;
  let quote: '"' | "'" | null = null;
  let quoteStart = -1;

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]!;

    if (quote === "'") {
      if (ch === '\\') {
        const next = input[i + 1];
        if (next === "'" || next === '\\') {
          current += next;
          i += 1;
        } else {
          current += ch;
        }
      } else if (ch === "'") {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }

    if (quote === '"') {
      if (ch === '\\') {
        const next = input[i + 1];
        if (next === undefined) {
          throw new ArgumentParseError(
            'unterminated_quote',
            `Unterminated double quote at position ${quoteStart}`,
            input,
            quoteStart,
          );
        }
        if (next === '"' || next === '\\') {
          current += next;
          i += 1;
        } else {
          current += ch;
        }
      } else if (ch === '"') {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }

    if (/\s/.test(ch)) {
      if (inToken) {
        tokens.push(current);
        current = '';
        inToken = false;
      }
      continue;
    }

    if (ch === '"' || ch === "'") {
      quote = ch;
      quoteStart = i;
      inToken = true;
      continue;
    }

    if (ch === '\\') {
      const next = input[i + 1];
      if (next === undefined) {
        throw new ArgumentParseError(
          'trailing_escape',
          `Trailing backslash at position ${i}`,
          input,
          i,
        );
      }
      current += next;
      i += 1;
      inToken = true;
      continue;
    }

    current += ch;
    inToken = true;
  }

  if (quote !== null) {
    const label = quote === '"' ? 'double' : 'single';
    throw new ArgumentParseError(
      'unterminated_quote',
      `Unterminated ${label} quote at position ${quoteStart}`,
      input,
      quoteStart,
    );
  }

  if (inToken) {
    tokens.push(current);
  }
  return tokens;
}

export interface ParsedArguments {
  /** Original argument text after the command name. */
  readonly raw: string;
  /** All parsed tokens in order. */
  readonly tokens: readonly string[];
  /** Non-option tokens in order. */
  readonly positional: readonly string[];
  /** `-x` / `--name` options; value is the following token, `--name=value`, or `true`. */
  readonly options: Readonly<Record<string, string | true>>;
}

const LONG_OPTION_RE = /^--(?<name>[A-Za-z][A-Za-z0-9_-]*)(?:=(?<value>.*))?$/;
const SHORT_OPTION_RE = /^-(?<name>[A-Za-z])(?:=(?<value>.*))?$/;

/**
 * Tokenizes a command's argument string and separates positional values from `-d`/`--reason`
 * style options. `--` ends option parsing. Option names are normalized to lowercase.
 */
export function parseCommandArguments(input: string): ParsedArguments {
  const tokens = parseArguments(input);
  const positional: string[] = [];
  const options: Record<string, string | true> = {};

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    if (token === '--') {
      positional.push(...tokens.slice(i + 1));
      break;
    }

    const match = LONG_OPTION_RE.exec(token) ?? SHORT_OPTION_RE.exec(token);
    if (!match?.groups) {
      positional.push(token);
      continue;
    }

    const name = match.groups.name!.toLowerCase();
    if (match.groups.value !== undefined) {
      options[name] = match.groups.value;
      continue;
    }

    const next = tokens[i + 1];
    if (
      next !== undefined &&
      next !== '--' &&
      !LONG_OPTION_RE.test(next) &&
      !SHORT_OPTION_RE.test(next)
    ) {
      options[name] = next;
      i += 1;
    } else {
      options[name] = true;
    }
  }

  return {
    raw: input,
    tokens,
    positional,
    options,
  };
}

export type DurationParseErrorCode = 'negative_duration' | 'invalid_duration';

export class DurationParseError extends Error {
  readonly code: DurationParseErrorCode;
  readonly input: string;

  constructor(code: DurationParseErrorCode, message: string, input: string) {
    super(message);
    this.name = 'DurationParseError';
    this.code = code;
    this.input = input;
  }
}

export interface ParsedDuration {
  /** Trimmed original input. */
  readonly raw: string;
  /** Total duration in seconds. Zero means permanent. */
  readonly totalSeconds: number;
  /** Total duration in minutes (`totalSeconds / 60`). Zero means permanent. */
  readonly minutes: number;
  /** True when the input denotes a permanent duration (numeric value 0). */
  readonly permanent: boolean;
}

const BARE_DURATION_RE = /^\d+(?:\.\d+)?$/;
const COMPOUND_DURATION_RE = /^(?:\d+(?:\.\d+)?[smhdw])+$/i;
const COMPOUND_COMPONENT_RE = /(\d+(?:\.\d+)?)([smhdw])/gi;
const PERMANENT_RE = /^(?:permanent|perm)$/i;

const DURATION_UNIT_SECONDS: Readonly<Record<string, number>> = {
  s: 1,
  m: 60,
  h: 3600,
  d: 86400,
  w: 604800,
};

/**
 * Parses a duration into seconds and minutes.
 *
 * - Bare numbers are minutes (`15` => 15 minutes), matching the old bot's `-d <min>`.
 * - Units: `s`, `m`, `h`, `d`, `w`. Compound values such as `1h30m` are supported.
 * - `0`, `0m`, zero-valued compounds, and `permanent`/`perm` mean permanent (`permanent: true`).
 * - Negative values throw `DurationParseError` with code `negative_duration`.
 * - Malformed or overflowing values throw `DurationParseError` with code `invalid_duration`.
 */
export function parseDuration(input: string): ParsedDuration {
  const raw = input.trim();
  if (raw === '') {
    throw new DurationParseError('invalid_duration', 'Duration must not be empty', input);
  }
  if (raw.includes('-')) {
    throw new DurationParseError(
      'negative_duration',
      `Duration must not be negative: "${raw}"`,
      input,
    );
  }
  if (PERMANENT_RE.test(raw)) {
    return { raw, totalSeconds: 0, minutes: 0, permanent: true };
  }

  let totalSeconds = 0;
  if (BARE_DURATION_RE.test(raw)) {
    totalSeconds = Number(raw) * 60;
  } else if (COMPOUND_DURATION_RE.test(raw)) {
    for (const component of raw.matchAll(COMPOUND_COMPONENT_RE)) {
      const amount = Number(component[1]!);
      const unit = component[2]!.toLowerCase();
      const multiplier = DURATION_UNIT_SECONDS[unit];
      if (multiplier === undefined || !Number.isFinite(amount)) {
        throw new DurationParseError('invalid_duration', `Invalid duration: "${raw}"`, input);
      }
      totalSeconds += amount * multiplier;
    }
  } else {
    throw new DurationParseError('invalid_duration', `Invalid duration: "${raw}"`, input);
  }

  if (!Number.isFinite(totalSeconds) || totalSeconds > Number.MAX_SAFE_INTEGER) {
    throw new DurationParseError('invalid_duration', `Duration is too large: "${raw}"`, input);
  }

  const permanent = totalSeconds === 0;
  return {
    raw,
    totalSeconds,
    minutes: totalSeconds / 60,
    permanent,
  };
}
