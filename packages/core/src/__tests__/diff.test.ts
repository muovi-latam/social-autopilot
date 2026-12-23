import { describe, expect, it } from 'vitest';
import { diffContent, diffWords } from '../diff.js';

describe('proposal diff', () => {
  it('marks the words removed and added', () => {
    expect(diffWords('Wrap the pipes tonight.', 'Wrap the outside pipes tonight.')).toEqual([
      { op: 'same', text: 'Wrap the ' },
      { op: 'add', text: 'outside ' },
      { op: 'same', text: 'pipes tonight.' },
    ]);
    expect(diffWords('a b', 'a b')).toEqual([{ op: 'same', text: 'a b' }]);
    expect(diffWords('', 'new')).toEqual([{ op: 'add', text: 'new' }]);
  });

  it('compares a post field by field and says which changed', () => {
    const before = {
      text: 'Three signs a pipe will freeze.',
      media: [],
      hashtags: [],
      slides: [
        { headline: 'Cold walls', body: 'Pipes by outside walls freeze first.' },
        { headline: 'Drafts', body: 'Seal the gaps.' },
      ],
    };
    const after = {
      ...before,
      slides: [
        { headline: 'Cold walls', body: 'Pipes by outside walls freeze first.' },
        { headline: 'Drafts', body: 'Seal the gaps under the sink.' },
      ],
    };
    const diff = diffContent(before, after);
    expect(diff.filter((d) => d.changed).map((d) => d.label)).toEqual(['Slide 2 body']);
    const parts = diff.find((d) => d.label === 'Slide 2 body')?.parts ?? [];
    expect(parts).toEqual([
      { op: 'same', text: 'Seal the ' },
      { op: 'del', text: 'gaps.' },
      { op: 'add', text: 'gaps under the sink.' },
    ]);
  });
});
