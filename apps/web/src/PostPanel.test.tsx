import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { EditByHandButton, heldOnPlatform } from './PostPanel';

/** Issue #46: a post scheduled in the platform's own tool is not edited here. Fictional data. */
const elsewhere = {
  versionId: '00000000-0000-4000-8000-0000000000aa',
  scheduledFor: '2026-12-01T10:00:00.000Z',
  by: 'Ana',
  markedAt: '2026-12-01T08:00:00.000Z',
};
const render = (post: Parameters<typeof EditByHandButton>[0]['post']) =>
  renderToStaticMarkup(<EditByHandButton post={post} busy={false} onEdit={() => undefined} />);

describe('Edit by hand while a post is scheduled on the platform', () => {
  it('is disabled and says to undo or mark it as not posted first', () => {
    const post = {
      status: 'scheduled' as const,
      platform: 'linkedin' as const,
      scheduledElsewhere: elsewhere,
    };
    expect(heldOnPlatform(post)).toBe(true);
    const html = render(post);
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Edit by hand<\/button>/);
    expect(html).toContain('Scheduled on LinkedIn: it stays at that time.');
    expect(html).toContain('Undo &quot;scheduled&quot; or mark it as not posted');
    expect(html).toMatch(/aria-describedby="([^"]+)"[\s\S]*id="\1"/);
  });

  it('stays available on a post scheduled here, and off once published', () => {
    const here = {
      status: 'scheduled' as const,
      platform: 'linkedin' as const,
      scheduledElsewhere: null,
    };
    expect(heldOnPlatform(here)).toBe(false);
    expect(render(here)).not.toContain('disabled=""');
    expect(render(here)).not.toContain('stays at that time');
    // Confirmed as posted: published posts were never editable; no "held" text.
    const posted = { ...here, status: 'published' as const, scheduledElsewhere: elsewhere };
    expect(heldOnPlatform(posted)).toBe(false);
    expect(render(posted)).toContain('disabled=""');
    expect(render(posted)).not.toContain('stays at that time');
  });
});
