import type { EscalationRequest, EscalationStore, MessageLocation } from './escalation-store.js';
import { escalationBound } from './escalation.js';

/** Durable cleanup never claims a pending, delivered request or dispatches RCON. */
export class EscalationDelivery {
  constructor(
    private readonly store: EscalationStore,
    private readonly update: (request: EscalationRequest) => Promise<void>,
    private readonly now: () => number,
  ) {}

  async flush(row: EscalationRequest): Promise<void> {
    if (row.status !== 'failed' || !row.deliveryFailed || !row.deliveryNeedsUpdate) return;
    try {
      if (row.notification) await escalationBound(this.update(row));
      await escalationBound(this.store.deliveryUpdated(row.id, row.notification));
    } catch {
      // The persistent flag is the retry queue, including after a process restart.
    }
  }

  async fail(id: string, notification?: MessageLocation): Promise<EscalationRequest | null> {
    await escalationBound(this.store.failDelivery(id, new Date(this.now()), true)).catch(
      () => null,
    );
    let row = await escalationBound(this.store.get(id)).catch(() => null);
    if (row?.status === 'failed' && row.deliveryFailed && notification) {
      row = await escalationBound(
        this.store.transition(id, 'failed', {
          notification,
          deliveryNeedsUpdate: true,
        }),
      ).catch(() => null);
    }
    if (row) await this.flush(row);
    return row;
  }

  async recover(banId?: string): Promise<EscalationRequest[]> {
    const now = new Date(this.now());
    const rows = await escalationBound(this.store.deliveryCandidates(now, banId));
    await Promise.allSettled(
      rows.map(async (candidate) => {
        const retired = await escalationBound(this.store.failDelivery(candidate.id, now));
        const current = retired ?? (await escalationBound(this.store.get(candidate.id)));
        if (current) await this.flush(current);
      }),
    );
    return rows;
  }
}
