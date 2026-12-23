import type { RenderReport } from './types.js';

/** A report item in the shape the server shows as a check on the post. */
export interface RenderCheck {
  code:
    | 'text_overflow'
    | 'image_upscaled'
    | 'low_contrast'
    | 'missing_image'
    | 'missing_glyph'
    | 'font_fallback';
  /** `error`: must be fixed before posting. `warning`: a person decides. */
  severity: 'error' | 'warning';
  where: string;
  message: string;
}

/** Turns a render report into checks; an empty list means the render raised nothing. */
export function reportChecks(report: RenderReport): RenderCheck[] {
  const checks: RenderCheck[] = [];
  for (const o of report.overflow) {
    checks.push({
      code: 'text_overflow',
      severity: 'error',
      where: o.slot,
      message:
        o.maxLines === 0
          ? 'the template has no place for this text'
          : `does not fit in ${o.maxLines} line(s) even at ${Math.round(o.minSize)} px; cut: "${o.hidden}"`,
    });
  }
  for (const m of report.missingImages) {
    checks.push({
      code: 'missing_image',
      severity: 'error',
      where: m.slot,
      message: m.reason === 'not provided' ? 'picture missing' : 'picture is not a PNG or JPEG',
    });
  }
  for (const c of report.contrast) {
    if (c.pass) continue;
    checks.push({
      code: 'low_contrast',
      severity: 'warning',
      where: c.slot,
      message: `contrast ${c.ratio}:1, needs ${c.required}:1 for ${c.large ? 'large' : 'body'} text`,
    });
  }
  for (const u of report.upscaled) {
    checks.push({
      code: 'image_upscaled',
      severity: 'warning',
      where: u.slot,
      message: `picture enlarged ${u.factor}x; it will look soft`,
    });
  }
  for (const g of report.missingGlyphs) {
    checks.push({
      code: 'missing_glyph',
      severity: 'warning',
      where: g.slot,
      message: `no font has "${g.text}"; it shows as empty boxes`,
    });
  }
  if (report.fontFallback) {
    checks.push({
      code: 'font_fallback',
      severity: 'warning',
      where: 'font',
      message: `font "${report.fontFallback}" was not supplied; Inter was used`,
    });
  }
  return checks;
}
