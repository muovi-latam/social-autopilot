import type { Config } from '../config.js';
import { resolveConfigPath } from '../config.js';
import { createLocalMediaStore } from './localStore.js';
import type { UploadLimits } from './process.js';
import { DEFAULT_UPLOAD_LIMITS } from './process.js';
import { createS3MediaStore } from './s3Store.js';
import type { MediaStore } from './store.js';
import { MediaStoreError } from './store.js';

/**
 * The media store the configuration asks for. A store that cannot be built (S3 without its
 * bucket or keys) is replaced by one that refuses every call with the reason, so the server
 * still starts and only the library's routes answer 503.
 */
export function mediaStoreFromConfig(
  config: Config,
  env: Record<string, string | undefined>,
  warn: (message: string) => void,
): MediaStore {
  try {
    if (config.MEDIA_STORE === 'local')
      return createLocalMediaStore(resolveConfigPath(config.MEDIA_DIR));
    const missing = [
      ['S3_ENDPOINT', config.S3_ENDPOINT],
      ['S3_BUCKET', config.S3_BUCKET],
      ['S3_ACCESS_KEY_ID', env.S3_ACCESS_KEY_ID],
      ['S3_SECRET_ACCESS_KEY', env.S3_SECRET_ACCESS_KEY],
    ]
      .filter(([, value]) => !value)
      .map(([name]) => name);
    if (missing.length > 0) {
      throw new MediaStoreError(`MEDIA_STORE=s3 needs ${missing.join(', ')}`);
    }
    return createS3MediaStore({
      endpoint: config.S3_ENDPOINT as string,
      bucket: config.S3_BUCKET as string,
      region: config.S3_REGION,
      pathStyle: config.S3_PATH_STYLE,
      ...(config.S3_PREFIX ? { prefix: config.S3_PREFIX } : {}),
      credentials: {
        accessKeyId: env.S3_ACCESS_KEY_ID as string,
        secretAccessKey: env.S3_SECRET_ACCESS_KEY as string,
        ...(env.S3_SESSION_TOKEN ? { sessionToken: env.S3_SESSION_TOKEN } : {}),
      },
    });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    warn(`media library unavailable: ${reason}`);
    const refuse = () =>
      Promise.reject(new MediaStoreError(`media library unavailable: ${reason}`));
    return { kind: config.MEDIA_STORE, put: refuse, get: refuse, delete: refuse, url: refuse };
  }
}

export function uploadLimitsFromConfig(config: Config): UploadLimits {
  return {
    ...DEFAULT_UPLOAD_LIMITS,
    maxImageBytes: Math.round(config.MEDIA_MAX_IMAGE_MB * 1024 * 1024),
    maxVideoBytes: Math.round(config.MEDIA_MAX_VIDEO_MB * 1024 * 1024),
  };
}
