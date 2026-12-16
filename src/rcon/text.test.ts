import { describe, expect, it } from 'vitest';
import { sanitizeRconFreeText } from './text.js';
import { safeText, sanitizeRconText } from '../discord/commands/moderation/shared.js';
import { safeWarnRconText } from '../features/warns/executor.js';

describe('free-text boundaries', () => {
  it('removes Unicode formatting controls and preserves complete code points at the limit', () => {
    expect(sanitizeRconFreeText('name\u202E\u200B;quit', 100)).toBe('name quit');
    expect(sanitizeRconFreeText('a'.repeat(9) + '😀z', 10)).toBe('a'.repeat(9) + '😀');
  });
  it('removes command delimiters and controls consistently across callers', () => {
    const input = '  reason;quit|say "hello"\\next\n\0\u0085 end  ';
    for (const clean of [
      sanitizeRconFreeText(input, 500),
      sanitizeRconText(input, 500),
      safeWarnRconText(input),
    ]) {
      expect(clean).toBe('reason quit say hello next end');
    }
    expect(sanitizeRconFreeText('  café player  ', 8)).toBe('café pla');
    expect(sanitizeRconFreeText(null, 5)).toBe('');
  });
  it('neutralizes masked links and mentions in Discord moderation text', () => {
    const text = safeText('[Free Nitro](https://evil.example) @everyone <@123456789012345678>');
    expect(text).not.toContain('[Free Nitro](https://evil.example)');
    expect(text).not.toContain('](');
    expect(text).not.toContain('@everyone');
    expect(text).not.toContain('<@123456789012345678>');
  });
});
