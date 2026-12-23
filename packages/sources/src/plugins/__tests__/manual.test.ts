import { describe, expect, it } from 'vitest';
import { fakeTokens, noSleep } from '../../__tests__/helpers.js';
import { runSource } from '../../runSource.js';
import { manualSource } from '../manual.js';

const since = new Date('2026-12-14T00:00:00Z');
const until = new Date('2026-12-21T00:00:00Z');

describe('manual source', () => {
  it('turns team notes into signals keyed by the note id', async () => {
    const result = await runSource(manualSource, {
      config: {
        notes: [
          {
            id: 'note-1',
            text: 'We opened a second warehouse in Rosario.',
            observedAt: '2026-12-16T12:00:00-03:00',
            tags: ['operations'],
          },
          {
            id: 'note-2',
            text: 'Orders for blue mugs doubled this week.',
            observedAt: '2026-12-18T09:00:00Z',
            kind: 'aggregate',
          },
        ],
      },
      since,
      until,
      sleep: noSleep,
    });
    expect(result.signals).toEqual([
      {
        source: 'manual',
        externalKey: 'manual:note-1',
        kind: 'event',
        summary: 'We opened a second warehouse in Rosario.',
        observedAt: '2026-12-16T15:00:00.000Z',
        payload: {
          type: 'team_note',
          text: 'We opened a second warehouse in Rosario.',
          tags: ['operations'],
        },
      },
      expect.objectContaining({ externalKey: 'manual:note-2', kind: 'aggregate' }),
    ]);
    expect(result.costs).toEqual([]);
  });

  it('redacts contact details and secrets a person typed into a note', async () => {
    const result = await runSource(manualSource, {
      config: {
        notes: [
          {
            id: 'note-3',
            text: `New hire starts Monday, reach her at new.hire@example.com; wifi key ${fakeTokens.stripe}`,
            observedAt: '2026-12-15T10:00:00Z',
          },
        ],
      },
      since,
      until,
      sleep: noSleep,
    });
    const serialised = JSON.stringify(result.signals);
    expect(serialised).not.toContain('new.hire@example.com');
    expect(serialised).not.toContain(fakeTokens.stripe);
  });

  it('rejects a note without a date', async () => {
    await expect(
      runSource(manualSource, {
        config: { notes: [{ id: 'n', text: 'Undated' }] },
        since,
        until,
        sleep: noSleep,
      }),
    ).rejects.toThrow(/Invalid config/);
  });
});
