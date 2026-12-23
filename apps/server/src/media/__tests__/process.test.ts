import sharp from 'sharp';
import { describe, expect, it, vi } from 'vitest';
import { processMp4 } from '../mp4.js';
import { DEFAULT_UPLOAD_LIMITS, UploadRejected, processUpload } from '../process.js';
import { sniff } from '../sniff.js';
import {
  DEVICE,
  MAKE,
  PLACE,
  animatedWebp,
  apng,
  box,
  jpeg,
  jpegWithExif,
  mp4,
  png,
  webp,
} from './files.js';

// heic-decode needs a real HEIC, which only an HEVC encoder can make; the stub returns the
// pixels it would, so the rest of the HEIC path (to JPEG, nothing kept) is what is tested.
vi.mock('heic-decode', () => ({
  default: async () => ({
    width: 4,
    height: 2,
    data: new Uint8ClampedArray(4 * 2 * 4).fill(200),
  }),
}));

const rejection = async (promise: Promise<unknown>) => {
  try {
    await promise;
  } catch (error) {
    if (error instanceof UploadRejected) return { code: error.code, status: error.statusCode };
    throw error;
  }
  throw new Error('expected a rejection');
};

/** A HEIC header as an iPhone writes it (ftyp heic); the body is never decoded (mocked). */
const heicHeader = (brand = 'heic') =>
  Buffer.concat([
    Buffer.from([0, 0, 0, 0x18]),
    Buffer.from(`ftyp${brand}\0\0\0\0mif1heic`, 'latin1'),
    Buffer.alloc(32),
  ]);

describe('sniffing by magic bytes', () => {
  it('recognises the accepted formats from their bytes', async () => {
    expect(sniff(await jpeg())).toEqual({ kind: 'image', format: 'jpeg' });
    expect(sniff(await png())).toEqual({ kind: 'image', format: 'png' });
    expect(sniff(await webp())).toEqual({ kind: 'image', format: 'webp' });
    expect(sniff(heicHeader())).toEqual({ kind: 'image', format: 'heic' });
    expect(sniff(mp4())).toEqual({ kind: 'video', format: 'mp4' });
    expect(sniff(mp4({ brand: 'qt  ' }))).toEqual({ kind: 'video', format: 'mov' });
  });

  it('refuses everything else, whatever the file is called', async () => {
    const gif = Buffer.from('GIF89a\x01\0\x01\0\0\0\0;', 'latin1');
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script/></svg>');
    const html = Buffer.from('<!doctype html><html><script>alert(1)</script></html>');
    const avif = heicHeader('avif');
    for (const bytes of [gif, svg, html, avif, Buffer.from('%PDF-1.7\n...'), Buffer.alloc(4)]) {
      expect(sniff(bytes)).toBeNull();
      expect(await rejection(processUpload(bytes))).toEqual({
        code: 'unsupported_type',
        status: 415,
      });
    }
  });
});

describe('image uploads', () => {
  it('strips EXIF (GPS position, camera) and turns the picture upright', async () => {
    const input = await jpegWithExif(40, 20);
    const before = await sharp(input).metadata();
    expect(before.orientation).toBe(6);
    expect(before.exif?.includes(Buffer.from(MAKE))).toBe(true);
    expect(input.includes(Buffer.from('Exif\0\0', 'latin1'))).toBe(true);

    const out = await processUpload(input);
    expect(out).toMatchObject({ kind: 'image', mime: 'image/jpeg', ext: 'jpg' });
    // Orientation 6 means "rotate 90°": the stored picture is upright, 20 wide and 40 high.
    expect([out.width, out.height]).toEqual([20, 40]);
    const after = await sharp(out.bytes).metadata();
    expect(after.exif).toBeUndefined();
    expect(after.orientation).toBeUndefined();
    expect(after.xmp).toBeUndefined();
    expect(after.icc).toBeUndefined();
    expect(out.bytes.includes(Buffer.from('Exif\0\0', 'latin1'))).toBe(false);
    expect(out.bytes.includes(Buffer.from(MAKE))).toBe(false);
    expect(out.originalSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(out.storedSha256).not.toBe(out.originalSha256);
  });

  it('keeps PNG and WebP in their format, and makes a small WebP thumbnail', async () => {
    const big = await processUpload(await png(1200, 600));
    expect(big).toMatchObject({ mime: 'image/png', width: 1200, height: 600 });
    const thumb = await sharp(big.thumbnail ?? Buffer.alloc(0)).metadata();
    expect([thumb.format, thumb.width, thumb.height]).toEqual(['webp', 480, 240]);
    expect((await processUpload(await webp())).mime).toBe('image/webp');
  });

  it('converts HEIC to JPEG', async () => {
    const out = await processUpload(heicHeader());
    expect(out).toMatchObject({ kind: 'image', mime: 'image/jpeg', width: 4, height: 2 });
    expect((await sharp(out.bytes).metadata()).format).toBe('jpeg');
  });

  it('refuses animations, HEIF sequences, data after a PNG, and too many pixels', async () => {
    expect(await rejection(processUpload(await apng()))).toEqual({ code: 'animated', status: 422 });
    expect(await rejection(processUpload(await animatedWebp()))).toMatchObject({
      code: 'animated',
    });
    expect(await rejection(processUpload(heicHeader('hevc')))).toMatchObject({ code: 'animated' });
    const polyglot = Buffer.concat([await png(), Buffer.from('<html><script>x</script></html>')]);
    expect(await rejection(processUpload(polyglot))).toMatchObject({ code: 'corrupt' });
    expect(
      await rejection(
        processUpload(await png(200, 100), { ...DEFAULT_UPLOAD_LIMITS, maxPixels: 10_000 }),
      ),
    ).toMatchObject({ code: 'too_many_pixels' });
  });

  it('refuses a broken image and a file over the cap', async () => {
    const broken = Buffer.concat([(await jpeg()).subarray(0, 20), Buffer.alloc(50, 1)]);
    expect(await rejection(processUpload(broken))).toMatchObject({ code: 'corrupt' });
    const limits = { ...DEFAULT_UPLOAD_LIMITS, maxImageBytes: 10 };
    expect(await rejection(processUpload(await png(), limits))).toEqual({
      code: 'too_large',
      status: 413,
    });
  });
});

describe('video uploads', () => {
  it('reads duration and size, and empties every metadata box without moving offsets', async () => {
    const input = mp4();
    expect(input.includes(Buffer.from(PLACE))).toBe(true);
    const out = await processUpload(input);
    expect(out).toMatchObject({
      kind: 'video',
      mime: 'video/mp4',
      width: 320,
      height: 240,
      durationSeconds: 2.5,
      thumbnail: null,
    });
    expect(out.bytes.length).toBe(input.length);
    expect(out.bytes.includes(Buffer.from(PLACE))).toBe(false);
    expect(out.bytes.includes(Buffer.from(DEVICE))).toBe(false);
    expect(out.bytes.includes(Buffer.from('udta'))).toBe(false);
    // The media data is untouched.
    expect(out.bytes.subarray(-64)).toEqual(input.subarray(-64));
    expect(input.includes(Buffer.from(PLACE))).toBe(true); // the input is not modified
    expect((await processUpload(mp4({ brand: 'qt  ' }))).mime).toBe('video/quicktime');
  });

  it('refuses trailing bytes, unknown top-level boxes and files with no video', async () => {
    const trailing = mp4({ trailing: Buffer.from('<?php echo 1; ?>') });
    expect(await rejection(processUpload(trailing))).toMatchObject({ code: 'corrupt' });
    const html = mp4({ extraTop: box('html', Buffer.from('<script>x</script>')) });
    expect(await rejection(processUpload(html))).toMatchObject({ code: 'corrupt' });
    const noVideo = Buffer.from(mp4());
    noVideo.write('soun', noVideo.indexOf('vide'), 'latin1');
    expect(() => processMp4(noVideo)).toThrow(/no video track/);
    const limits = { ...DEFAULT_UPLOAD_LIMITS, maxVideoBytes: 100 };
    expect(await rejection(processUpload(mp4(), limits))).toMatchObject({ code: 'too_large' });
  });
});
