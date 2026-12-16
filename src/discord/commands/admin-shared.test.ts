import { describe, expect, it } from 'vitest';
import type { ServerAdminResult } from '../../features/admins/index.js';
import { formatGlobalAdminResult, formatServerAdminResult } from './admin-shared.js';

describe('admin reply bounds', () => {
  const failure: ServerAdminResult = {
    serverId: 'eu_1',
    serverName: 'EU #1',
    action: 'remove',
    playFabId: '8DB047B901A3A6D0',
    ok: false,
    rolledBack: false,
    error:
      'Admin roster persistence failed after RCON success: Admin roster write timed out after 5000ms; its database outcome is unknown. Database and game may disagree; reconcile the admin roster; cached admin access remains revoked.',
  };
  it.each([10, 100])('fits %s failures while retaining the reconciliation warning', (count) => {
    const results = Array.from({ length: count }, (_, index) => ({
      ...failure,
      serverId: `server-${index}`,
      serverName: `Server ${index}`,
    }));
    const text = formatGlobalAdminResult({
      action: 'remove',
      playFabId: failure.playFabId,
      ok: false,
      results,
      succeeded: [],
      failed: results,
    });
    expect(text.length).toBeLessThanOrEqual(2000);
    expect(text).toMatch(/database.*game.*disagree.*reconcile/i);
    expect(text).toContain(`${count} failed`);
    expect(text).toMatch(/details.*logs/i);
  });
  it('bounds arbitrary single-server errors and avoids double punctuation', () => {
    expect(
      formatServerAdminResult({ ...failure, error: `${'error '.repeat(1000)}.` }).length,
    ).toBeLessThanOrEqual(2000);
    expect(formatServerAdminResult({ ...failure, error: 'Database rejected.' })).not.toContain(
      '..',
    );
  });

  it('keeps a failed identity link visible when global details are shortened', () => {
    const results = Array.from({ length: 10 }, () => ({ ...failure }));
    const text = formatGlobalAdminResult({
      action: 'remove',
      playFabId: failure.playFabId,
      ok: false,
      results,
      succeeded: [],
      failed: results,
      identityLink: {
        ok: false,
        playFabId: failure.playFabId,
        discordId: '100000000000000001',
        code: 'DISCORD_CONFLICT',
        error: 'Existing link preserved',
      },
    });
    expect(text).toContain('Identity link failed');
    expect(text.length).toBeLessThanOrEqual(2000);
  });

  it('does not repeat the mismatch warning in a short single-server failure', () => {
    expect(formatServerAdminResult(failure).match(/Database and game may disagree/g)).toHaveLength(
      1,
    );
  });
});
