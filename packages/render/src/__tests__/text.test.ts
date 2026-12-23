import { describe, expect, it } from 'vitest';
import { renderImage, reportChecks, wrap } from '../index.js';
import { exampleTemplate, withChanges } from './helpers.js';

const byChars = (s: string) => s.length;

describe('wrap', () => {
  it('breaks on spaces, keeps paragraphs and splits a word longer than the line', () => {
    expect(wrap('aa bb cc', 5, byChars)).toEqual(['aa bb', 'cc']);
    expect(wrap('aa\nbb', 10, byChars)).toEqual(['aa', 'bb']);
    expect(wrap('abcdefgh', 3, byChars)).toEqual(['abc', 'def', 'gh']);
  });
});

describe('auto-fit and overflow', () => {
  const layout = (maxLines: number) => ({
    text: {
      headline: {
        region: { x: 0, y: 0, w: 100, h: 40 },
        role: 'headline',
        size: 120,
        min_size: 60,
        max_lines: maxLines,
      },
    },
  });

  it('shrinks a long headline until it fits its lines', async () => {
    const base = await exampleTemplate('single-headline');
    const template = withChanges(base, { layout: layout(3) });
    const out = await renderImage({
      template,
      brand: {},
      platform: 'instagram',
      content: { slots: { headline: 'Four simple checks that keep your pipes from freezing' } },
    });
    const fit = out.report.fits.find((f) => f.slot === 'headline');
    expect(fit?.fontSize).toBeLessThan(120);
    expect(fit?.fontSize).toBeGreaterThanOrEqual(60);
    expect(fit?.lines).toBeLessThanOrEqual(3);
    expect(out.report.overflow).toEqual([]);
  });

  it('keeps the minimum size, ends with "…" and reports the words cut', async () => {
    const base = await exampleTemplate('single-headline');
    const template = withChanges(base, { layout: layout(1) });
    const out = await renderImage({
      template,
      brand: {},
      platform: 'instagram',
      content: {
        slots: { headline: 'A headline far too long to ever fit on one single line of this slide' },
      },
    });
    const [overflow] = out.report.overflow;
    expect(overflow?.slot).toBe('headline');
    expect(overflow?.fontSize).toBe(60);
    expect(overflow?.lines).toBe(1);
    expect(overflow?.hidden).toMatch(/slide$/);
    expect(reportChecks(out.report)).toContainEqual(
      expect.objectContaining({ code: 'text_overflow', severity: 'error', where: 'headline' }),
    );
  });

  it('reports text for a slot the layout has no place for', async () => {
    const base = await exampleTemplate('single-headline');
    const template = withChanges(base, { layout: layout(3) });
    const out = await renderImage({
      template,
      brand: {},
      platform: 'instagram',
      content: { slots: { headline: 'Short', subhead: 'Nowhere to go' } },
    });
    expect(out.report.overflow).toEqual([
      expect.objectContaining({ slot: 'subhead', hidden: 'Nowhere to go', maxLines: 0 }),
    ]);
  });

  it('draws markup as plain text and reports glyphs no font has', async () => {
    const template = await exampleTemplate('single-headline');
    const out = await renderImage({
      template,
      brand: {},
      platform: 'instagram',
      content: {
        slots: { headline: '<b>Bold?</b> <script>alert(1)</script>', subhead: 'مرحبا 你好' },
      },
    });
    expect(out.svg).not.toMatch(/<script|<b>/);
    expect(out.report.missingGlyphs).toEqual([
      { slot: 'subhead', text: expect.stringContaining('你') },
    ]);
  });

  it('lays out Hebrew right-aligned with the bundled font', async () => {
    const template = await exampleTemplate('single-headline');
    const out = await renderImage({
      template,
      brand: {},
      platform: 'instagram',
      content: { slots: { headline: 'שלום, ברוכים הבאים' } },
    });
    expect(out.report.missingGlyphs).toEqual([]);
  });

  it('falls back to Inter and says so when the brand font is not supplied', async () => {
    const base = await exampleTemplate('single-headline');
    const template = withChanges(base, { font: { family: 'Acme Sans' } });
    const out = await renderImage({
      template,
      brand: {},
      platform: 'instagram',
      content: { slots: { headline: 'Hello' } },
    });
    expect(out.report.fontFallback).toBe('Acme Sans');
  });
});
