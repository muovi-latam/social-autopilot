# @social-autopilot/render

Renders a brand's templates on the server: single images, carousels and vertical short videos. Images go through [Satori](https://github.com/vercel/satori) (layout, glyphs to SVG paths) and [resvg](https://github.com/thx/resvg-js) (SVG to PNG); videos through the `ffmpeg` binary. No browser, no database, no network. Why this engine: [docs/design.md §8](../../docs/design.md#8-rendering-engine-decided).

```ts
import { renderCarousel, renderImage, renderVideo, reportChecks } from '@social-autopilot/render';

const { png, width, height, report } = await renderImage({
  template, // a Template from the brand kit
  brand: { logo, aiLabel: 'Image generated with AI' },
  platform: 'instagram',
  content: { slots: { headline: 'Three signs your water heater needs a check-up' }, mediaPlan },
  images: { image: { data: photoBytes, focal: { x: 0.3, y: 0.5 } } },
});

const { slides } = await renderCarousel({ template, brand, platform: 'instagram', slides: post.slides });

const video = await renderVideo({
  template, brand, platform: 'instagram',
  beats: [{ text: 'Your boiler is louder than last winter.', onScreen: 'Noisy boiler?', duration: 2 }],
  voice: voiceBytes, // optional; silence otherwise
  fps: 30,
}); // { path, duration, width, height, fps, report } — the caller moves or deletes the MP4

const checks = reportChecks(report); // [{ code, severity, where, message }]
```

## Rules

- **Plain text only.** Content is drawn as written; markup is never interpreted. Control characters are dropped.
- **AI badge.** Drawn whenever a picture or clip is generated: a media-plan slot with `source: generate`, an image with `aiGenerated: true`, or any clip (clips count as generated unless `aiGenerated: false`). There is no option to turn it off. Its words come from `brand.aiLabel` (use the brand's `ai_image` disclosure), default `AI-generated`.
- **No silent clipping.** Text shrinks from the layout's `size` to `min_size`; if it still does not fit `max_lines` or its region, the last shown line ends with "…" and the cut words are reported.
- **Deterministic.** Only the fonts given (and the bundled ones) are used, never system fonts, so the same input gives the same PNG bytes on every machine. The tests snapshot PNG and SVG hashes.
- **ffmpeg** is called with `execFile` and an argument array; every input is a file the renderer wrote to its own temporary directory.

## The report

| Field | What it says | Check from `reportChecks` |
|---|---|---|
| `overflow` | Text that did not fit at the minimum size (or has no place in the layout) and the words cut | `text_overflow`, error |
| `missingImages` | A picture the template requires or the media plan expects, not supplied or not PNG/JPEG | `missing_image`, error |
| `contrast` | WCAG ratio of every text slot against the pixels behind its lines (5th percentile), large text judged at the size shown on a 390-pt phone; fails below 4.5:1 (body) or 3:1 (large) | `low_contrast`, warning |
| `upscaled` | Pictures enlarged more than 1.5× | `image_upscaled`, warning |
| `missingGlyphs` | Characters no font has (they show as boxes) | `missing_glyph`, warning |
| `fontFallback` | The template's font family was not supplied; Inter was used | `font_fallback`, warning |
| `fits`, `aiBadge` | The size and line count each slot got; whether the badge was drawn | |

Videos add `overDuration` (the beats run past the template's `max_duration_seconds`). Contrast is not measured over a video clip, whose pixels are not known before encoding; captions and cards sit on a dark translucent box by default.

## Layout

A template without `layout` gets a default for its format: a single image stacks its text slots (the first as the headline) with an optional full-bleed `image`; a carousel slide has `headline` and `body` and its slide number; a video has an `on_screen` card in the upper half and `caption` at the bottom, both on a translucent box. A template can set its own in `layout` (validated by `@social-autopilot/core`):

```json
"layout": {
  "text": {
    "headline": { "region": { "x": 0, "y": 10, "w": 100, "h": 50 }, "role": "headline",
                  "size": 96, "min_size": 56, "max_lines": 3, "valign": "bottom" }
  },
  "images": [{ "id": "image", "region": { "x": 0, "y": 0, "w": 100, "h": 100 }, "bleed": true, "overlay": 0.5 }],
  "safe_areas": { "instagram": { "top": 5, "right": 6, "bottom": 5, "left": 6 } }
}
```

- Regions are percentages of the **safe box** (the canvas minus the platform's safe area); an image with `bleed` is relative to the whole canvas.
- Font sizes are pixels for a canvas whose short side is 1080 px; they scale with the size.
- Text keys are the template's text slot ids; carousels use `headline` and `body`, videos `on_screen` and `caption`.
- Text: `align` (`start` follows the text direction), `valign`, `role` (`headline` or `body` weight), `line_height`, `color` and `panel` (`background`, `accent`, `text` or `scrim`).
- Images: `fit` (`cover` crops around the image's focal point, `contain` letterboxes), `required`, `overlay` (0 to 1 darkening).
- Default safe areas are not published by the platforms: they are the bands the apps cover (a Reel's caption and action rail, the grid's crop of a 4:5 post), rounded up. Override them per platform.

Image slots by name: `image` in the default single-image layout; `slide-N` (and `cover` for slide 1) in a carousel, or `slide-N-<id>` for a template with several image slots; `beat-N` in a video's media plan.

## Fonts

Bundled, all under the SIL Open Font License 1.1 (the licence files are next to them):

| File | Source |
|---|---|
| `Inter-Regular.ttf`, `-Medium`, `-SemiBold`, `-ExtraBold` | [Inter 4.1](https://github.com/rsms/inter/releases/tag/v4.1), `extras/ttf/` |
| `NotoEmoji-Regular.ttf` | Noto Emoji (monochrome), the static weight-400 instance served by Google Fonts (v65) |
| `NotoSansHebrew-Regular.ttf` | [notofonts/hebrew](https://github.com/notofonts/hebrew), hinted TTF |

```
40d692fce188e4471e2b3cba937be967878f631ad3ebbbdcd587687c7ebe0c82  Inter-Regular.ttf
97ad806f526e41546d46365bb3a393145f75b7b1568913db74549ad8b8dba872  Inter-Medium.ttf
78a843fade9d4612a5567302fb595b56976eb5fcebf4fea5a5912d638bafcde3  Inter-SemiBold.ttf
e6756ad5690b77606aa62249a7b420d9902d45cae4b0048a24911fd4324b0a22  Inter-ExtraBold.ttf
988621dc5c9a75eb6144f28faae30317a8e3421b68b28740747b3d739e2326b8  NotoEmoji-Regular.ttf
cdefaf8efd47045f6820928eba84db5bed7557539328952b5f828315485e02ee  NotoSansHebrew-Regular.ttf
```

They are committed rather than downloaded at build time so tests and builds work offline and give the same bytes everywhere. A brand adds its own with `brand.fonts` (TTF, OTF or WOFF; not WOFF2; static instances, not variable fonts). An SVG logo is drawn without fonts: convert its text to outlines. It may not reference anything outside itself.

## Video

Each beat is a still (the beat's picture cropped to its focal point, or the template colour) zooming in slowly, or a clip scaled and cropped to the frame; on top, transparent overlays with the beat's card, its captions (the spoken line split into chunks that fit `caption.max_lines`, each shown for a share of the beat proportional to its length), the logo and the AI badge. Beats without a duration get one from their words at 165 per minute. Output: H.264 (yuv420p) and AAC at 48 kHz, `+faststart`. Uses `FFMPEG_PATH` when set, else the ffmpeg bundled through the optional dependency [ffmpeg-static](https://github.com/eugeneware/ffmpeg-static) (macOS arm64 and x64, Windows x64, Linux x64; a GPL build with libx264, see [THIRD_PARTY_NOTICES.md](../../THIRD_PARTY_NOTICES.md)), else `ffmpeg` on `PATH`; it needs libx264 and AAC. The Docker image uses Alpine's ffmpeg (`FFMPEG_PATH`). The real-render test is skipped with a message when no ffmpeg answers, and fails instead with `FFMPEG_REQUIRED=bundled` (CI), which also checks the bundled binary is the one used.
