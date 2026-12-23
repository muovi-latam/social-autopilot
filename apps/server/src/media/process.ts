import { createHash } from 'node:crypto';
import sharp from 'sharp';
import type { Metadata, OutputInfo, Sharp } from 'sharp';
import type { MediaKind, MediaMime } from '@social-autopilot/core';
import { Mp4Error, processMp4 } from './mp4.js';
import type { SniffedType } from './sniff.js';
import { sniff } from './sniff.js';

/**
 * Turns an upload into what the library stores. The type comes from the bytes (sniff.ts), never
 * from the name or the declared type. Images are decoded and encoded again with sharp, which
 * drops every piece of metadata (EXIF with the GPS position and the device, XMP, IPTC, comments,
 * ICC profiles after converting to sRGB) and anything appended to the file, and turns the
 * picture upright first, so the EXIF orientation is no longer needed. HEIC is decoded with
 * heic-decode (sharp's prebuilt libvips has no HEVC decoder) and stored as JPEG. Videos keep
 * their encoded frames: their metadata boxes are emptied (mp4.ts).
 */

export type UploadRejectionCode =
  'unsupported_type' | 'too_large' | 'animated' | 'corrupt' | 'too_many_pixels';

const STATUS: Record<UploadRejectionCode, number> = {
  unsupported_type: 415,
  too_large: 413,
  animated: 422,
  corrupt: 422,
  too_many_pixels: 422,
};

export class UploadRejected extends Error {
  readonly statusCode: number;
  constructor(
    readonly code: UploadRejectionCode,
    message: string,
  ) {
    super(message);
    this.name = 'UploadRejected';
    this.statusCode = STATUS[code];
  }
}

export interface UploadLimits {
  maxImageBytes: number;
  maxVideoBytes: number;
  /** Width × height above which an image is refused before it is decoded. */
  maxPixels: number;
}

export const DEFAULT_UPLOAD_LIMITS: UploadLimits = {
  maxImageBytes: 25 * 1024 * 1024,
  maxVideoBytes: 200 * 1024 * 1024,
  maxPixels: 100_000_000,
};

export interface ProcessedUpload {
  kind: MediaKind;
  mime: MediaMime;
  ext: 'jpg' | 'png' | 'webp' | 'mp4' | 'mov';
  /** What is stored: the re-encoded image, or the video with its metadata emptied. */
  bytes: Buffer;
  width: number | null;
  height: number | null;
  durationSeconds: number | null;
  /** A small WebP of an image; null for videos (no decoder on the server). */
  thumbnail: Buffer | null;
  /** SHA-256 of the bytes as uploaded: the same file uploaded twice is found by it. */
  originalSha256: string;
  /** SHA-256 of `bytes`: the stored file's address. */
  storedSha256: string;
}

export const THUMBNAIL_SIZE = 480;
const HEIC_SEQUENCE_BRANDS = new Set(['hevc', 'hevx', 'msf1']);

const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

const mb = (bytes: number) => `${Math.round((bytes / 1024 / 1024) * 10) / 10} MB`;

/** PNG chunks, in order; refuses an APNG and anything after IEND. */
function checkPng(bytes: Buffer): void {
  let at = 8;
  while (at + 8 <= bytes.length) {
    const length = bytes.readUInt32BE(at);
    const type = bytes.toString('latin1', at + 4, at + 8);
    if (type === 'acTL') throw new UploadRejected('animated', 'animated PNGs are not accepted');
    at += 12 + length;
    if (type === 'IEND') {
      if (at < bytes.length) {
        throw new UploadRejected('corrupt', 'the PNG has data after its end (IEND)');
      }
      return;
    }
  }
  throw new UploadRejected('corrupt', 'the PNG has no end (IEND)');
}

async function decodeHeic(bytes: Buffer): Promise<Sharp> {
  if (HEIC_SEQUENCE_BRANDS.has(bytes.toString('latin1', 8, 12))) {
    throw new UploadRejected('animated', 'HEIF image sequences are not accepted');
  }
  const { default: decode } = await import('heic-decode');
  let image: { width: number; height: number; data: Uint8ClampedArray };
  try {
    image = await decode({ buffer: bytes });
  } catch (error) {
    throw new UploadRejected(
      'corrupt',
      `could not decode the HEIC image: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return sharp(Buffer.from(image.data.buffer, image.data.byteOffset, image.data.byteLength), {
    raw: { width: image.width, height: image.height, channels: 4 },
  });
}

async function processImage(
  bytes: Buffer,
  type: Extract<SniffedType, { kind: 'image' }>,
  limits: UploadLimits,
): Promise<Omit<ProcessedUpload, 'originalSha256' | 'storedSha256'>> {
  if (type.format === 'png') checkPng(bytes);
  let pipeline: Sharp;
  if (type.format === 'heic') {
    pipeline = await decodeHeic(bytes);
  } else {
    let meta: Metadata;
    try {
      meta = await sharp(bytes, { failOn: 'error' }).metadata();
    } catch (error) {
      throw new UploadRejected(
        'corrupt',
        `could not read the image: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if ((meta.pages ?? 1) > 1) {
      throw new UploadRejected('animated', 'animated images are not accepted');
    }
    if ((meta.width ?? 0) * (meta.height ?? 0) > limits.maxPixels) {
      throw new UploadRejected(
        'too_many_pixels',
        `the image is ${meta.width}×${meta.height}, over ${limits.maxPixels} pixels`,
      );
    }
    pipeline = sharp(bytes, { failOn: 'error', limitInputPixels: limits.maxPixels });
  }

  // autoOrient applies the EXIF orientation to the pixels; no metadata is copied to the
  // output (sharp keeps none unless asked with keepMetadata/keepExif/withExif).
  pipeline = pipeline.autoOrient();
  const out =
    type.format === 'png'
      ? {
          mime: 'image/png' as const,
          ext: 'png' as const,
          encoded: pipeline.png({ compressionLevel: 9 }),
        }
      : type.format === 'webp'
        ? {
            mime: 'image/webp' as const,
            ext: 'webp' as const,
            encoded: pipeline.webp({ quality: 88 }),
          }
        : {
            mime: 'image/jpeg' as const,
            ext: 'jpg' as const,
            encoded: pipeline.jpeg({ quality: 88, mozjpeg: true }),
          };
  let data: Buffer;
  let info: OutputInfo;
  try {
    ({ data, info } = await out.encoded.toBuffer({ resolveWithObject: true }));
  } catch (error) {
    if (error instanceof UploadRejected) throw error;
    throw new UploadRejected(
      'corrupt',
      `could not decode the image: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (info.width * info.height > limits.maxPixels) {
    throw new UploadRejected('too_many_pixels', `the image is over ${limits.maxPixels} pixels`);
  }
  const thumbnail = await sharp(data)
    .resize(THUMBNAIL_SIZE, THUMBNAIL_SIZE, { fit: 'inside', withoutEnlargement: true })
    .webp({ quality: 75 })
    .toBuffer();
  return {
    kind: 'image',
    mime: out.mime,
    ext: out.ext,
    bytes: data,
    width: info.width,
    height: info.height,
    durationSeconds: null,
    thumbnail,
  };
}

function processVideo(
  bytes: Buffer,
  type: Extract<SniffedType, { kind: 'video' }>,
): Omit<ProcessedUpload, 'originalSha256' | 'storedSha256'> {
  try {
    const { bytes: stored, info } = processMp4(bytes);
    return {
      kind: 'video',
      mime: type.format === 'mov' ? 'video/quicktime' : 'video/mp4',
      ext: type.format,
      bytes: stored,
      width: info.width,
      height: info.height,
      durationSeconds:
        info.durationSeconds === null ? null : Math.round(info.durationSeconds * 1000) / 1000,
      thumbnail: null,
    };
  } catch (error) {
    if (error instanceof Mp4Error)
      throw new UploadRejected('corrupt', `not a usable video: ${error.message}`);
    throw error;
  }
}

export async function processUpload(
  input: Buffer,
  limits: UploadLimits = DEFAULT_UPLOAD_LIMITS,
): Promise<ProcessedUpload> {
  const type = sniff(input);
  if (!type) {
    throw new UploadRejected(
      'unsupported_type',
      'not a supported file: JPEG, PNG, WebP or HEIC images and MP4 or MOV videos only ' +
        '(the type is read from the file, not its name)',
    );
  }
  const max = type.kind === 'image' ? limits.maxImageBytes : limits.maxVideoBytes;
  if (input.length > max) {
    throw new UploadRejected('too_large', `${type.kind}s are limited to ${mb(max)}`);
  }
  const processed =
    type.kind === 'image' ? await processImage(input, type, limits) : processVideo(input, type);
  return { ...processed, originalSha256: sha256(input), storedSha256: sha256(processed.bytes) };
}
