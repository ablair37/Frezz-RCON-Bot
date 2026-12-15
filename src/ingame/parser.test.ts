import { describe, expect, it } from 'vitest';
import {
  ArgumentParseError,
  DurationParseError,
  parseArguments,
  parseCommandArguments,
  parseDuration,
} from './parser.js';

describe('parseArguments', () => {
  it('splits bare words on whitespace', () => {
    expect(parseArguments('  kick   Bob  -d 15m \n')).toEqual(['kick', 'Bob', '-d', '15m']);
    expect(parseArguments('')).toEqual([]);
    expect(parseArguments('   \t ')).toEqual([]);
  });

  it('keeps quoted multi-word arguments in one token', () => {
    expect(parseArguments('ban Bob -d 15m -r "team killing"')).toEqual([
      'ban',
      'Bob',
      '-d',
      '15m',
      '-r',
      'team killing',
    ]);
    expect(parseArguments("warn Bob -r 'spawn camping again'")).toEqual([
      'warn',
      'Bob',
      '-r',
      'spawn camping again',
    ]);
  });

  it('supports escaped quotes and backslashes in both quote styles', () => {
    expect(parseArguments('kick Bob -r "he said \\"sorry\\""')).toEqual([
      'kick',
      'Bob',
      '-r',
      'he said "sorry"',
    ]);
    expect(parseArguments("kick Bob -r 'don\\'t do that'")).toEqual([
      'kick',
      'Bob',
      '-r',
      "don't do that",
    ]);
    expect(parseArguments('echo "a\\\\b"')).toEqual(['echo', 'a\\b']);
    expect(parseArguments("echo 'C:\\temp'")).toEqual(['echo', 'C:\\temp']);
  });

  it('supports backslash escapes and quote concatenation outside quotes', () => {
    expect(parseArguments('hello\\ world')).toEqual(['hello world']);
    expect(parseArguments('foo"bar baz"qux')).toEqual(['foobar bazqux']);
    expect(parseArguments("a''b")).toEqual(['ab']);
    expect(parseArguments('"" \'\'')).toEqual(['', '']);
  });

  it('throws typed errors for unterminated quotes and trailing escapes', () => {
    let caught: unknown;
    try {
      parseArguments('kick "unterminated');
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(ArgumentParseError);
    expect((caught as ArgumentParseError).code).toBe('unterminated_quote');
    expect((caught as ArgumentParseError).position).toBe(5);

    caught = undefined;
    try {
      parseArguments("kick 'unterminated");
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(ArgumentParseError);
    expect((caught as ArgumentParseError).code).toBe('unterminated_quote');

    caught = undefined;
    try {
      parseArguments('kick trailing\\');
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(ArgumentParseError);
    expect((caught as ArgumentParseError).code).toBe('trailing_escape');

    caught = undefined;
    try {
      parseArguments('"broken\\');
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(ArgumentParseError);
    expect((caught as ArgumentParseError).code).toBe('unterminated_quote');
  });
});

describe('parseCommandArguments', () => {
  it('separates positional values and short options with quoted values', () => {
    const parsed = parseCommandArguments('Bob -d 15m -r "team killing" extra');
    expect(parsed.raw).toBe('Bob -d 15m -r "team killing" extra');
    expect(parsed.tokens).toEqual(['Bob', '-d', '15m', '-r', 'team killing', 'extra']);
    expect(parsed.positional).toEqual(['Bob', 'extra']);
    expect(parsed.options).toEqual({ d: '15m', r: 'team killing' });
  });

  it('supports long options, inline values, boolean flags, and lowercase names', () => {
    expect(parseCommandArguments('--reason="some reason" -D 0')).toEqual({
      raw: '--reason="some reason" -D 0',
      tokens: ['--reason=some reason', '-D', '0'],
      positional: [],
      options: { reason: 'some reason', d: '0' },
    });
    expect(parseCommandArguments('kick Bob -v --force')).toEqual({
      raw: 'kick Bob -v --force',
      tokens: ['kick', 'Bob', '-v', '--force'],
      positional: ['kick', 'Bob'],
      options: { v: true, force: true },
    });
  });

  it('treats negative numbers and unknown dashed tokens as positional values', () => {
    expect(parseCommandArguments('ban Bob -d -5 -rfoo')).toEqual({
      raw: 'ban Bob -d -5 -rfoo',
      tokens: ['ban', 'Bob', '-d', '-5', '-rfoo'],
      positional: ['ban', 'Bob', '-rfoo'],
      options: { d: '-5' },
    });
  });

  it('stops option parsing after --', () => {
    expect(parseCommandArguments('say -- -d 15m --reason')).toEqual({
      raw: 'say -- -d 15m --reason',
      tokens: ['say', '--', '-d', '15m', '--reason'],
      positional: ['say', '-d', '15m', '--reason'],
      options: {},
    });
  });

  it('does not consume a following option as another option value', () => {
    expect(parseCommandArguments('-v -d 5m')).toEqual({
      raw: '-v -d 5m',
      tokens: ['-v', '-d', '5m'],
      positional: [],
      options: { v: true, d: '5m' },
    });
  });
});

describe('parseDuration', () => {
  it('parses standard units into seconds and minutes', () => {
    expect(parseDuration('30s')).toMatchObject({
      totalSeconds: 30,
      minutes: 0.5,
      permanent: false,
    });
    expect(parseDuration('15m')).toMatchObject({
      totalSeconds: 900,
      minutes: 15,
      permanent: false,
    });
    expect(parseDuration('1h')).toMatchObject({
      totalSeconds: 3600,
      minutes: 60,
      permanent: false,
    });
    expect(parseDuration('7d')).toMatchObject({
      totalSeconds: 604800,
      minutes: 10080,
      permanent: false,
    });
    expect(parseDuration('2w')).toMatchObject({
      totalSeconds: 1209600,
      minutes: 20160,
      permanent: false,
    });
  });

  it('treats bare numbers as minutes and accepts compounds/decimals/case', () => {
    expect(parseDuration('15')).toMatchObject({ totalSeconds: 900, minutes: 15 });
    expect(parseDuration(' 1.5H ')).toMatchObject({
      raw: '1.5H',
      totalSeconds: 5400,
      minutes: 90,
    });
    expect(parseDuration('1h30m')).toMatchObject({
      totalSeconds: 5400,
      minutes: 90,
      permanent: false,
    });
    expect(parseDuration('1d2h')).toMatchObject({ totalSeconds: 93600, minutes: 1560 });
  });

  it('recognizes permanent durations (zero)', () => {
    for (const input of ['0', '0m', '0s', '0d', '00', 'permanent', 'PERM']) {
      const parsed = parseDuration(input);
      expect(parsed.permanent).toBe(true);
      expect(parsed.totalSeconds).toBe(0);
      expect(parsed.minutes).toBe(0);
    }
    expect(parseDuration('0h30m').permanent).toBe(false);
  });

  it('rejects negative durations with a typed error', () => {
    for (const input of ['-5', '-15m', '1h-30m']) {
      let caught: unknown;
      try {
        parseDuration(input);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(DurationParseError);
      expect((caught as DurationParseError).code).toBe('negative_duration');
      expect((caught as DurationParseError).input).toBe(input);
      expect((caught as DurationParseError).name).toBe('DurationParseError');
    }
  });

  it('rejects invalid and overflowing durations with a typed error', () => {
    for (const input of ['', 'abc', '15x', '1h30', '.5h', '1..5m', 'h', '9'.repeat(400)]) {
      let caught: unknown;
      try {
        parseDuration(input);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(DurationParseError);
      expect((caught as DurationParseError).code).toBe('invalid_duration');
    }
  });
});
