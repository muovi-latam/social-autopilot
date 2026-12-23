import { describe, expect, it } from 'vitest';
import { hexContrast, isLargeText, renderImage, reportChecks } from '../index.js';
import { exampleTemplate, testPng, withChanges } from './helpers.js';

describe('WCAG contrast', () => {
  it('matches the reference ratios', () => {
    expect(hexContrast('#000000', '#FFFFFF')).toBeCloseTo(21, 5);
    expect(hexContrast('#767676', '#FFFFFF')).toBeCloseTo(4.54, 2);
    expect(hexContrast('#FFFFFF', '#FFFFFF')).toBe(1);
  });

  it('judges large text at the size shown on a phone', () => {
    // 1080 px wide shown 390 pt wide: 67 px is 24.2 pt.
    expect(isLargeText(67, 400, 1080)).toBe(true);
    expect(isLargeText(60, 400, 1080)).toBe(false);
    expect(isLargeText(52, 700, 1080)).toBe(true);
    expect(isLargeText(52, 600, 1080)).toBe(false);
  });

  it('passes the example template and flags pale text on white', async () => {
    const base = await exampleTemplate('single-headline');
    const ok = await renderImage({
      template: base,
      brand: {},
      platform: 'instagram',
      content: { slots: { headline: 'Readable', subhead: 'Also readable' } },
    });
    expect(ok.report.contrast.every((c) => c.pass)).toBe(true);

    const pale = withChanges(base, {
      colors: { background: '#FFFFFF', text: '#A0A0A0', accent: '#F2B134' },
    });
    const out = await renderImage({
      template: pale,
      brand: {},
      platform: 'instagram',
      content: { slots: { headline: 'Big pale headline', subhead: 'Small pale body text' } },
    });
    const body = out.report.contrast.find((c) => c.slot === 'subhead');
    expect(body).toMatchObject({ large: false, required: 4.5, pass: false });
    expect(body?.ratio).toBeCloseTo(2.6, 1);
    const head = out.report.contrast.find((c) => c.slot === 'headline');
    expect(head).toMatchObject({ large: true, required: 3, pass: false });
    expect(reportChecks(out.report).filter((c) => c.code === 'low_contrast')).toHaveLength(2);
  });

  it('measures text over a photo against the pixels behind it', async () => {
    const base = await exampleTemplate('single-headline');
    // A light photo, no darkening layer: white text on it is unreadable.
    const template = withChanges(base, {
      layout: {
        text: {
          headline: {
            region: { x: 0, y: 0, w: 100, h: 50 },
            role: 'headline',
            size: 96,
            min_size: 60,
            max_lines: 3,
          },
        },
        images: [{ id: 'image', region: { x: 0, y: 0, w: 100, h: 100 }, bleed: true, overlay: 0 }],
      },
    });
    const light = testPng(1080, 1350, '#F4F1E8', '#F4F1E8');
    const out = await renderImage({
      template,
      brand: {},
      platform: 'instagram',
      content: { slots: { headline: 'White on cream' } },
      images: { image: { data: light } },
    });
    expect(out.report.contrast[0]?.pass).toBe(false);
    expect(out.report.contrast[0]?.ratio).toBeLessThan(1.2);
  });
});
