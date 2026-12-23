import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { detail, entry } from './calendarFixtures';
import { FeedPreview } from './FeedPreview';
import { PlatformIcon, PostCover, PostThumb, entryLabel } from './PostThumb';
import { PostViewer } from './PostViewer';

describe('PostThumb', () => {
  it('shows a placeholder with the render status when nothing is rendered', () => {
    const e = entry({ status: 'draft' });
    const html = renderToStaticMarkup(
      <PostThumb
        entry={e}
        detail={detail(e, { render: { status: 'rendering' } })}
        time="09:00"
        selected={false}
        statusClass=""
      />,
    );
    expect(html).toContain('data-testid="cover-placeholder"');
    expect(html).toContain('Rendering…');
    expect(html).toContain('draft');
    expect(html).not.toContain('<img');
  });

  it('says "Not rendered yet" without a render, and "Loading…" before the detail arrives', () => {
    const e = entry();
    expect(renderToStaticMarkup(<PostCover entry={e} detail={detail(e)} />)).toContain(
      'Not rendered yet',
    );
    expect(renderToStaticMarkup(<PostCover entry={e} detail={undefined} />)).toContain('Loading…');
  });

  it('shows a text post’s first line', () => {
    const e = entry({ platform: 'x', format: 'text', excerpt: 'Starters like routine.' });
    const html = renderToStaticMarkup(
      <PostCover entry={e} detail={detail(e, { templated: false })} />,
    );
    expect(html).toContain('Starters like routine.');
  });

  it('shows the first slide from the render files, with the slide count', () => {
    const e = entry();
    const d = detail(e, {
      render: {
        status: 'done',
        files: [
          { kind: 'image', index: 1 },
          { kind: 'image', index: 0 },
        ],
      },
    });
    const first = d.renders[0]?.files.find((f) => f.index === 0);
    const html = renderToStaticMarkup(<PostCover entry={e} detail={d} />);
    expect(html).toContain(`src="/api/renders/${first?.id}/file"`);
    expect(html).toContain('1/2');
  });

  it('shows a video’s first frame, muted, without controls', () => {
    const e = entry({ format: 'video' });
    const d = detail(e, { render: { status: 'done', files: [{ kind: 'video', index: 0 }] } });
    const html = renderToStaticMarkup(<PostCover entry={e} detail={d} />);
    expect(html).toContain('data-testid="cover-video"');
    expect(html).toContain('#t=0.1');
    expect(html).not.toContain('controls');
  });

  it('labels the platform badge with the platform’s written name', () => {
    expect(renderToStaticMarkup(<PlatformIcon platform="linkedin" />)).toContain(
      'aria-label="LinkedIn"',
    );
    expect(
      entryLabel(entry({ platform: 'youtube', format: 'video', status: 'scheduled' }), '10:30'),
    ).toMatch(/^YouTube video, scheduled at 10:30: /);
  });
});

describe('FeedPreview', () => {
  it('lists the posts in the order given, three to a row', () => {
    const posts = [entry({ status: 'scheduled' }), entry({ status: 'approved' })];
    const html = renderToStaticMarkup(
      <FeedPreview
        entries={posts}
        details={new Map()}
        brandName="Crumb & Co"
        monthLabel="December 2026"
        onOpen={() => {}}
      />,
    );
    expect(html).toContain('grid-cols-3');
    expect(html.indexOf('Post 1 of 2, scheduled')).toBeLessThan(
      html.indexOf('Post 2 of 2, approved'),
    );
  });

  it('says so when there is nothing for the grid', () => {
    const html = renderToStaticMarkup(
      <FeedPreview
        entries={[]}
        details={new Map()}
        brandName="Crumb & Co"
        monthLabel="December 2026"
        onOpen={() => {}}
      />,
    );
    expect(html).toContain('No approved Instagram posts this month yet.');
  });
});

describe('PostViewer', () => {
  it('is a modal dialog showing slide 1 of the carousel with next and previous buttons', () => {
    const e = entry();
    const d = detail(e, {
      render: {
        status: 'done',
        files: [0, 1, 2].map((index) => ({ kind: 'image' as const, index })),
      },
    });
    const html = renderToStaticMarkup(
      <PostViewer
        posts={[{ entry: e, detail: d }]}
        initialPostId={e.post.id}
        onClose={() => {}}
        onReview={() => {}}
      />,
    );
    expect(html).toContain('role="dialog"');
    expect(html).toContain('aria-modal="true"');
    expect(html).toContain('Slide 1 of 3');
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*aria-label="Previous slide"/);
    expect(html).toContain('aria-label="Next slide"');
  });

  it('plays the Reel with controls and sound, never autoplaying', () => {
    const e = entry({ format: 'video' });
    const d = detail(e, { render: { status: 'done', files: [{ kind: 'video', index: 0 }] } });
    const html = renderToStaticMarkup(
      <PostViewer
        posts={[{ entry: e, detail: d }]}
        initialPostId={e.post.id}
        onClose={() => {}}
        onReview={() => {}}
      />,
    );
    expect(html).toMatch(/<video[^>]*controls/);
    expect(html).not.toContain('autoplay');
    expect(html).not.toContain('muted');
  });

  it('shows the opened post’s text and a button for each platform of the topic', () => {
    const topicId = '00000000-0000-4000-8000-00000000cccc';
    const ig = entry({ platform: 'instagram', topicId });
    const li = entry({ platform: 'linkedin', topicId });
    const html = renderToStaticMarkup(
      <PostViewer
        posts={[
          { entry: ig, detail: detail(ig, { text: 'Instagram words #bread' }) },
          { entry: li, detail: detail(li, { text: 'LinkedIn words' }) },
        ]}
        initialPostId={li.post.id}
        onClose={() => {}}
        onReview={() => {}}
      />,
    );
    expect(html).toContain('LinkedIn words');
    expect(html).not.toContain('Instagram words');
    expect(html).toMatch(/aria-pressed="true"[^>]*>.*LinkedIn/);
    expect(html).toContain('aria-label="Platform"');
  });
});
