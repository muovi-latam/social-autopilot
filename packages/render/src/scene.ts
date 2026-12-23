import { Resvg } from '@resvg/resvg-js';
import satori from 'satori';
import type { FontBook } from './fonts.js';
import type { Box, Placement } from './images.js';
import type { Rect } from './contrast.js';

/**
 * A frame with everything already measured and placed, in canvas pixels. Building the Satori
 * tree from it is mechanical: every element is absolutely positioned and every text line is
 * its own non-wrapping element, so what was measured is what is drawn.
 */
export interface PlacedImage {
  box: Box;
  uri: string;
  place: Placement;
  /** Darkening layer, 0 to 1. */
  overlay: number;
  /** Colour of the bands around a `contain` picture. */
  letterbox: string;
}

export interface PlacedText {
  /** Name used in the report. */
  slot: string;
  box: Box;
  lines: string[];
  widths: number[];
  size: number;
  lineHeight: number;
  weight: number;
  color: string;
  panel: string | null;
  align: 'left' | 'center' | 'right';
  valign: 'top' | 'middle' | 'bottom';
  /** Left out of the contrast report (the slide counter). */
  decorative?: boolean;
}

export interface Scene {
  width: number;
  height: number;
  /** Null for a transparent frame (a video overlay). */
  background: string | null;
  family: string;
  images: PlacedImage[];
  texts: PlacedText[];
  logo?: { box: Box; uri: string };
  badge?: { box: Box; label: string; size: number };
}

interface Node {
  type: string;
  props: Record<string, unknown> & { style?: Record<string, unknown>; children?: unknown };
}

const div = (style: Record<string, unknown>, children?: Node[] | string): Node => ({
  type: 'div',
  props: { style: { display: 'flex', ...style }, children },
});

const abs = (box: Box) => ({
  position: 'absolute',
  left: box.x,
  top: box.y,
  width: box.w,
  height: box.h,
});

const FLEX = { left: 'flex-start', center: 'center', right: 'flex-end' } as const;
const JUSTIFY = { top: 'flex-start', middle: 'center', bottom: 'flex-end' } as const;

export const panelPadding = (size: number) => ({ x: size * 0.45, y: size * 0.2 });

/** The rectangle each line of a placed text covers, for the contrast check. */
export function lineRects(t: PlacedText): Rect[] {
  const pad = t.panel ? panelPadding(t.size) : { x: 0, y: 0 };
  const inner = Math.max(0, ...t.widths);
  const blockW = inner + 2 * pad.x;
  const blockH = t.lines.length * t.lineHeight + 2 * pad.y;
  const offset = (room: number, w: number) =>
    t.align === 'left' ? 0 : t.align === 'center' ? (room - w) / 2 : room - w;
  const top =
    t.valign === 'top'
      ? t.box.y
      : t.valign === 'middle'
        ? t.box.y + (t.box.h - blockH) / 2
        : t.box.y + t.box.h - blockH;
  const blockX = t.box.x + offset(t.box.w, blockW);
  return t.lines.map((_, i) => {
    const w = t.widths[i] ?? 0;
    return {
      x: blockX + pad.x + offset(inner, w),
      y: top + pad.y + i * t.lineHeight,
      w,
      h: t.lineHeight,
    };
  });
}

function textNode(t: PlacedText, hideText: boolean): Node {
  const lines = t.lines.map((line) =>
    div(
      {
        fontSize: t.size,
        fontWeight: t.weight,
        lineHeight: `${t.lineHeight}px`,
        height: t.lineHeight,
        color: hideText ? 'transparent' : t.color,
        whiteSpace: 'pre',
      },
      line === '' ? ' ' : line,
    ),
  );
  const column = { flexDirection: 'column', alignItems: FLEX[t.align] };
  const pad = panelPadding(t.size);
  const content = t.panel
    ? [
        div(
          {
            ...column,
            backgroundColor: t.panel,
            padding: `${pad.y}px ${pad.x}px`,
            borderRadius: t.size * 0.18,
          },
          lines,
        ),
      ]
    : lines;
  return div({ ...abs(t.box), ...column, justifyContent: JUSTIFY[t.valign] }, content);
}

function imageNode(image: PlacedImage): Node {
  const children: Node[] = [
    {
      type: 'img',
      props: {
        src: image.uri,
        width: image.place.width,
        height: image.place.height,
        style: {
          position: 'absolute',
          left: image.place.left,
          top: image.place.top,
          width: image.place.width,
          height: image.place.height,
        },
      },
    },
  ];
  if (image.overlay > 0) {
    children.push(
      div({
        position: 'absolute',
        left: 0,
        top: 0,
        width: image.box.w,
        height: image.box.h,
        backgroundColor: `rgba(0,0,0,${image.overlay})`,
      }),
    );
  }
  return div({ ...abs(image.box), overflow: 'hidden', backgroundColor: image.letterbox }, children);
}

export function sceneTree(scene: Scene, hideText = false): Node {
  const children: Node[] = scene.images.map(imageNode);
  for (const t of scene.texts) children.push(textNode(t, hideText));
  if (scene.logo) {
    children.push({
      type: 'img',
      props: {
        src: scene.logo.uri,
        width: scene.logo.box.w,
        height: scene.logo.box.h,
        style: abs(scene.logo.box),
      },
    });
  }
  if (scene.badge) {
    const { box, label, size } = scene.badge;
    children.push(
      div(
        {
          ...abs(box),
          alignItems: 'center',
          justifyContent: 'center',
          backgroundColor: 'rgba(0,0,0,0.72)',
          borderRadius: box.h / 2,
          color: '#FFFFFF',
          fontSize: size,
          fontWeight: 600,
          whiteSpace: 'pre',
        },
        label,
      ),
    );
  }
  return div(
    {
      position: 'relative',
      width: scene.width,
      height: scene.height,
      fontFamily: scene.family,
      ...(scene.background ? { backgroundColor: scene.background } : {}),
    },
    children,
  );
}

export interface Raster {
  svg: string;
  png: Uint8Array;
  pixels: Uint8Array;
}

export async function rasterise(scene: Scene, book: FontBook, hideText = false): Promise<Raster> {
  const svg = await satori(sceneTree(scene, hideText) as unknown as Parameters<typeof satori>[0], {
    width: scene.width,
    height: scene.height,
    fonts: book.satoriFonts(),
    // Characters no font has are reported from the FontBook; nothing is fetched.
    loadAdditionalAsset: async () => [],
  });
  const image = new Resvg(svg, {
    fitTo: { mode: 'original' },
    font: { loadSystemFonts: false },
  }).render();
  return { svg, png: new Uint8Array(image.asPng()), pixels: new Uint8Array(image.pixels) };
}
