import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import {
  choose,
  confirm,
  isExpiredPrompt,
  isPromptComponent,
  type ComponentLike,
} from './prompt.js';

const OWNER_ID = '300000000000000001';
const OTHER_ID = '300000000000000002';

class FakeCollector extends EventEmitter {
  stopped?: string;
  stop(reason?: string): void {
    this.stopped = reason;
    this.emit('end');
  }
}

interface Rendered {
  components?: { toJSON(): { components: { custom_id?: string }[] } }[];
}

function setup() {
  const collector = new FakeCollector();
  const edits: unknown[] = [];
  const owner = {
    user: { id: OWNER_ID },
    editReply: vi.fn((options: unknown) => {
      edits.push(options);
      return Promise.resolve({ createMessageComponentCollector: () => collector });
    }),
  };
  /** The custom ids of the components the prompt rendered first. */
  const ids = () =>
    ((edits[0] as Rendered).components ?? []).flatMap((row) =>
      row.toJSON().components.map((c) => c.custom_id ?? ''),
    );
  const click = (customId: string, userId = OWNER_ID, values?: string[]) => {
    const reply = vi.fn(() => Promise.resolve());
    const update = vi.fn(() => Promise.resolve());
    const component: ComponentLike = { customId, user: { id: userId }, values, reply, update };
    collector.emit('collect', component);
    return { reply, update };
  };
  return { owner, collector, edits, ids, click };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

describe('confirm', () => {
  it('confirms when the command user clicks Confirm', async () => {
    const { owner, ids, click } = setup();
    const result = confirm(owner, { prompt: 'Ban Bob?' });
    await flush();
    const [yes] = ids();
    expect(isPromptComponent(yes ?? '')).toBe(true);
    expect(isExpiredPrompt(yes ?? '')).toBe(false);
    const button = click(yes ?? '');
    await expect(result).resolves.toBe('confirmed');
    expect(button.update).toHaveBeenCalledWith(expect.objectContaining({ components: [] }));
    expect(isExpiredPrompt(yes ?? '')).toBe(true);
  });

  it('cancels on Cancel', async () => {
    const { owner, ids, click } = setup();
    const result = confirm(owner, { prompt: 'Ban Bob?' });
    await flush();
    click(ids()[1] ?? '');
    await expect(result).resolves.toBe('cancelled');
  });

  it('ignores and answers clicks from other users', async () => {
    const { owner, ids, click } = setup();
    const result = confirm(owner, { prompt: 'Ban Bob?' });
    await flush();
    const intruder = click(ids()[0] ?? '', OTHER_ID);
    expect(intruder.reply).toHaveBeenCalledWith(
      expect.objectContaining({ allowedMentions: { parse: [] } }),
    );
    expect(intruder.update).not.toHaveBeenCalled();
    click(ids()[1] ?? '');
    await expect(result).resolves.toBe('cancelled');
  });

  it('times out, removes the buttons and does nothing', async () => {
    const { owner, collector, edits } = setup();
    const result = confirm(owner, { prompt: 'Ban Bob?', timeoutMs: 10 });
    await flush();
    collector.emit('end');
    await expect(result).resolves.toBe('timeout');
    expect(edits.at(-1)).toEqual(
      expect.objectContaining({
        components: [],
        content: expect.stringContaining('Timed out') as unknown,
      }),
    );
  });

  it('still resolves when the timeout edit fails', async () => {
    const { owner, collector } = setup();
    const result = confirm(owner, { prompt: 'Ban Bob?' });
    await flush();
    owner.editReply.mockRejectedValueOnce(new Error('Unknown Message'));
    collector.emit('end');
    await expect(result).resolves.toBe('timeout');
  });

  it('ignores clicks after it has settled', async () => {
    const { owner, ids, click } = setup();
    const result = confirm(owner, { prompt: 'Ban Bob?' });
    await flush();
    click(ids()[0] ?? '');
    const late = click(ids()[1] ?? '');
    await expect(result).resolves.toBe('confirmed');
    expect(late.update).not.toHaveBeenCalled();
  });
});

describe('choose', () => {
  const choices = [
    { label: 'Bob', value: 'A' },
    { label: 'Bobby', value: 'B' },
  ];

  it('returns the picked value', async () => {
    const { owner, ids, click } = setup();
    const result = choose(owner, { prompt: 'Which?', choices });
    await flush();
    click(ids()[0] ?? '', OWNER_ID, ['B']);
    await expect(result).resolves.toEqual({ kind: 'chosen', value: 'B' });
  });

  it('can be cancelled', async () => {
    const { owner, ids, click } = setup();
    const result = choose(owner, { prompt: 'Which?', choices });
    await flush();
    click(ids()[1] ?? '');
    await expect(result).resolves.toEqual({ kind: 'cancelled' });
  });

  it('needs 1-25 choices', async () => {
    const { owner } = setup();
    await expect(choose(owner, { prompt: 'Which?', choices: [] })).rejects.toThrow(RangeError);
  });
});

describe('isExpiredPrompt', () => {
  it('only concerns prompt components', () => {
    expect(isExpiredPrompt('status:refresh')).toBe(false);
    expect(isExpiredPrompt('prompt:gone:yes')).toBe(true);
  });
});
