/** Sanitize trailing RCON text before interpolation into a single command. */
export function sanitizeRconFreeText(value: string | null | undefined, maxLength: number): string {
  const cleaned = (value ?? '')
    .replace(/[\p{Cc}\p{Cf};|"\\]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return Array.from(cleaned).slice(0, maxLength).join('').trim();
}
