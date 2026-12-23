import { crc32 } from 'node:zlib';
import sharp from 'sharp';

/**
 * Tiny synthetic files for the media tests, made here: no real photo is committed (the
 * repository is public). Colours and boxes only; the "GPS position" is a made-up point.
 */

export const png = (width = 8, height = 6, background = '#3366aa') =>
  sharp({ create: { width, height, channels: 3, background } })
    .png()
    .toBuffer();

export const jpeg = (width = 8, height = 6, background = '#aa6633') =>
  sharp({ create: { width, height, channels: 3, background } })
    .jpeg()
    .toBuffer();

export const webp = (width = 8, height = 6) =>
  sharp({ create: { width, height, channels: 3, background: '#33aa66' } })
    .webp()
    .toBuffer();

export async function animatedWebp(): Promise<Buffer> {
  const frame = (background: string) =>
    sharp({ create: { width: 8, height: 8, channels: 3, background } })
      .png()
      .toBuffer();
  return sharp([await frame('#ff0000'), await frame('#0000ff')], { join: { animated: true } })
    .webp()
    .toBuffer();
}

export const MAKE = 'AcmeCam';
export const GPS_LATITUDE = [40, 42, 3045] as const; // 40° 42' 30.45", fictional

/**
 * A JPEG with an EXIF segment holding the camera make, an orientation (6: rotate 90° to show
 * upright) and a GPS position, written by hand (big-endian TIFF) so the test does not depend on
 * an EXIF writer.
 */
export async function jpegWithExif(width = 40, height = 20): Promise<Buffer> {
  const tiff = Buffer.alloc(112);
  tiff.write('MM', 0, 'latin1');
  tiff.writeUInt16BE(42, 2);
  tiff.writeUInt32BE(8, 4);
  // IFD0 at 8: Make, Orientation, GPS IFD pointer.
  tiff.writeUInt16BE(3, 8);
  const entry = (at: number, tag: number, type: number, count: number, value: number) => {
    tiff.writeUInt16BE(tag, at);
    tiff.writeUInt16BE(type, at + 2);
    tiff.writeUInt32BE(count, at + 4);
    tiff.writeUInt32BE(value, at + 8);
  };
  entry(10, 0x010f, 2, MAKE.length + 1, 50); // Make, ASCII, at 50
  tiff.writeUInt16BE(0x0112, 22); // Orientation, SHORT, inline value 6
  tiff.writeUInt16BE(3, 24);
  tiff.writeUInt32BE(1, 26);
  tiff.writeUInt16BE(6, 30);
  entry(34, 0x8825, 4, 1, 58); // GPS IFD at 58
  tiff.writeUInt32BE(0, 46); // no next IFD
  tiff.write(`${MAKE}\0`, 50, 'latin1');
  // GPS IFD at 58: GPSLatitudeRef "N", GPSLatitude 3 rationals at 88.
  tiff.writeUInt16BE(2, 58);
  tiff.writeUInt16BE(0x0001, 60);
  tiff.writeUInt16BE(2, 62);
  tiff.writeUInt32BE(2, 64);
  tiff.write('N\0', 68, 'latin1');
  entry(72, 0x0002, 5, 3, 88);
  tiff.writeUInt32BE(0, 84);
  tiff.writeUInt32BE(GPS_LATITUDE[0], 88);
  tiff.writeUInt32BE(1, 92);
  tiff.writeUInt32BE(GPS_LATITUDE[1], 96);
  tiff.writeUInt32BE(1, 100);
  tiff.writeUInt32BE(GPS_LATITUDE[2], 104);
  tiff.writeUInt32BE(100, 108);

  const header = Buffer.from('Exif\0\0', 'latin1');
  const app1 = Buffer.alloc(4);
  app1.writeUInt16BE(0xffe1, 0);
  app1.writeUInt16BE(2 + header.length + tiff.length, 2);
  const base = await jpeg(width, height);
  return Buffer.concat([base.subarray(0, 2), app1, header, tiff, base.subarray(2)]);
}

const chunk = (type: string, data: Buffer) => {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, crc]);
};

/** A PNG with an animation control chunk (APNG) right after IHDR. */
export async function apng(): Promise<Buffer> {
  const base = await png();
  const ihdrEnd = 8 + 12 + base.readUInt32BE(8);
  const actl = Buffer.alloc(8);
  actl.writeUInt32BE(1, 0);
  actl.writeUInt32BE(0, 4);
  return Buffer.concat([base.subarray(0, ihdrEnd), chunk('acTL', actl), base.subarray(ihdrEnd)]);
}

// --- MP4 ---------------------------------------------------------------------------

export const box = (type: string, ...payload: Buffer[]) => {
  const body = Buffer.concat(payload);
  const header = Buffer.alloc(8);
  header.writeUInt32BE(8 + body.length, 0);
  header.write(type, 4, 'latin1');
  return Buffer.concat([header, body]);
};

export const PLACE = '+40.7128-074.0060/'; // a made-up ISO 6709 point
export const DEVICE = 'AcmePhone 9';

/**
 * A minimal MP4: ftyp, moov (mvhd 2.5 s, one video track 320×240, udta with a location and a
 * device name, meta), mdat. Not playable; the structure is what the library reads.
 */
export function mp4(options: { brand?: string; trailing?: Buffer; extraTop?: Buffer } = {}) {
  const ftyp = box(
    'ftyp',
    Buffer.from(`${options.brand ?? 'isom'}\0\0\x02\0isomiso2mp41`, 'latin1'),
  );
  const mvhd = Buffer.alloc(100);
  mvhd.writeUInt32BE(1000, 12); // timescale
  mvhd.writeUInt32BE(2500, 16); // duration
  const tkhd = Buffer.alloc(84);
  tkhd.writeUInt32BE(320 * 65536, 76);
  tkhd.writeUInt32BE(240 * 65536, 80);
  const hdlr = Buffer.alloc(24);
  hdlr.write('vide', 8, 'latin1');
  const trak = box(
    'trak',
    box('tkhd', tkhd),
    box('mdia', box('hdlr', hdlr)),
    box('udta', box('name', Buffer.from(DEVICE, 'latin1'))),
  );
  const udta = box(
    'udta',
    box('\xa9xyz', Buffer.from(`\0\x12\x15\xc7${PLACE}`, 'latin1')),
    box('\xa9mak', Buffer.from(DEVICE, 'latin1')),
  );
  const meta = box('meta', Buffer.from('com.apple.quicktime.location.ISO6709' + PLACE, 'latin1'));
  const moov = box('moov', box('mvhd', mvhd), trak, udta, meta);
  const mdat = box('mdat', Buffer.alloc(64, 7));
  return Buffer.concat([
    ftyp,
    moov,
    ...(options.extraTop ? [options.extraTop] : []),
    mdat,
    ...(options.trailing ? [options.trailing] : []),
  ]);
}
