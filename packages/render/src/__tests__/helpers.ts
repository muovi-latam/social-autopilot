import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Resvg } from '@resvg/resvg-js';
import type { Template } from '@social-autopilot/core';
import { loadBrandKit } from '@social-autopilot/core/node';
import { templateSchema } from '@social-autopilot/core';

const BRAND_DIR = fileURLToPath(new URL('../../../../brands/example/', import.meta.url));

export async function exampleTemplate(id: string): Promise<Template> {
  const kit = await loadBrandKit(BRAND_DIR);
  const template = kit.templates.find((t) => t.id === id);
  if (!template) throw new Error(`no example template ${id}`);
  return template;
}

/** A template built from an example one with overrides, validated like a brand kit file. */
export const withChanges = (base: Template, changes: Record<string, unknown>): Template =>
  templateSchema.parse({ ...base, ...changes });

export const sha = (bytes: Uint8Array | string) =>
  createHash('sha256').update(bytes).digest('hex').slice(0, 16);

const enc = new TextEncoder();

/** A fictional logo: paths only, so it needs no font. */
export const LOGO = enc.encode(
  '<svg xmlns="http://www.w3.org/2000/svg" width="240" height="80" viewBox="0 0 240 80">' +
    '<rect width="240" height="80" rx="16" fill="#F2B134"/>' +
    '<path d="M30 60 L50 20 L70 60 Z M90 20 h40 v10 h-30 v10 h25 v10 h-25 v10 h30 v10 h-40 Z" fill="#0B3D5C"/>' +
    '</svg>',
);

/** A PNG made with resvg from an SVG: two colour bands, so crops can be told apart. */
export function testPng(
  width: number,
  height: number,
  top = '#3A7D44',
  bottom = '#C8553D',
): Uint8Array {
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">` +
    `<rect width="${width}" height="${height / 2}" fill="${top}"/>` +
    `<rect y="${height / 2}" width="${width}" height="${height / 2}" fill="${bottom}"/></svg>`;
  return new Uint8Array(new Resvg(svg, { font: { loadSystemFonts: false } }).render().asPng());
}

/** RGBA of one pixel of a PNG, decoded by resvg (wrapped in an SVG image). */
export function pixelAt(png: Uint8Array, width: number, height: number, x: number, y: number) {
  const uri = `data:image/png;base64,${Buffer.from(png).toString('base64')}`;
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${width}" height="${height}">` +
    `<image width="${width}" height="${height}" xlink:href="${uri}"/></svg>`;
  const img = new Resvg(svg, { font: { loadSystemFonts: false } }).render();
  const i = (y * width + x) * 4;
  return [...img.pixels.subarray(i, i + 4)];
}

/** A mono 16-bit WAV of a sine wave: a stand-in voice track. */
export function sineWav(seconds: number, hz = 220, rate = 48_000): Uint8Array {
  const samples = Math.round(seconds * rate);
  const buf = Buffer.alloc(44 + samples * 2);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + samples * 2, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(rate, 24);
  buf.writeUInt32LE(rate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(samples * 2, 40);
  for (let i = 0; i < samples; i++) {
    buf.writeInt16LE(Math.round(Math.sin((2 * Math.PI * hz * i) / rate) * 0.3 * 32767), 44 + i * 2);
  }
  return new Uint8Array(buf);
}
