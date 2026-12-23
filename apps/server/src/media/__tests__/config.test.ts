import { describe, expect, it } from 'vitest';
import { loadConfig } from '../../config.js';
import { mediaStoreFromConfig, uploadLimitsFromConfig } from '../config.js';

const base = { DATABASE_URL: 'postgres://localhost/example' };

describe('media configuration', () => {
  it('defaults to local files under data/media, 25 MB images, 200 MB videos, 21 days', () => {
    const config = loadConfig(base);
    expect(config).toMatchObject({
      MEDIA_STORE: 'local',
      MEDIA_DIR: 'data/media',
      MEDIA_REUSE_DAYS: 21,
      S3_REGION: 'us-east-1',
      S3_PATH_STYLE: true,
    });
    expect(uploadLimitsFromConfig(config)).toMatchObject({
      maxImageBytes: 25 * 1024 * 1024,
      maxVideoBytes: 200 * 1024 * 1024,
    });
    const warnings: string[] = [];
    expect(mediaStoreFromConfig(config, {}, (m) => warnings.push(m)).kind).toBe('local');
    expect(warnings).toEqual([]);
  });

  it('refuses values it cannot read', () => {
    expect(() => loadConfig({ ...base, MEDIA_STORE: 'ftp' })).toThrow(/MEDIA_STORE/);
    expect(() => loadConfig({ ...base, MEDIA_REUSE_DAYS: '-1' })).toThrow(/MEDIA_REUSE_DAYS/);
    expect(() => loadConfig({ ...base, S3_ENDPOINT: 'not a url' })).toThrow(/S3_ENDPOINT/);
    // docker-compose passes unset settings as empty strings.
    expect(loadConfig({ ...base, S3_ENDPOINT: '', S3_BUCKET: '', S3_PREFIX: '' })).toMatchObject({
      S3_ENDPOINT: undefined,
      S3_BUCKET: undefined,
    });
  });

  it('S3 without its bucket or keys: the server starts, the library answers unavailable', async () => {
    const config = loadConfig({
      ...base,
      MEDIA_STORE: 's3',
      S3_ENDPOINT: 'https://s3.example.test',
    });
    const warnings: string[] = [];
    const store = mediaStoreFromConfig(config, { S3_ACCESS_KEY_ID: 'AKIDEXAMPLE' }, (m) =>
      warnings.push(m),
    );
    expect(warnings).toEqual([
      'media library unavailable: MEDIA_STORE=s3 needs S3_BUCKET, S3_SECRET_ACCESS_KEY',
    ]);
    await expect(store.get('brand/x.jpg')).rejects.toMatchObject({ name: 'MediaStoreError' });

    const ready = mediaStoreFromConfig(
      loadConfig({
        ...base,
        MEDIA_STORE: 's3',
        S3_ENDPOINT: 'https://s3.example.test',
        S3_BUCKET: 'acme-media',
      }),
      { S3_ACCESS_KEY_ID: 'AKIDEXAMPLE', S3_SECRET_ACCESS_KEY: 'example-secret' },
      () => undefined,
    );
    expect(ready.kind).toBe('s3');
  });
});
