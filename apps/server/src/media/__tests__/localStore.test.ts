import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createLocalMediaStore } from '../localStore.js';
import type { MediaStore } from '../store.js';

const read = async (store: MediaStore, key: string, range?: { start: number; end?: number }) => {
  const file = await store.get(key, range);
  if (!file) return null;
  const chunks: Buffer[] = [];
  for await (const c of file.body) chunks.push(Buffer.from(c as Uint8Array));
  return { text: Buffer.concat(chunks).toString(), size: file.size, range: file.range };
};

describe('local media store', () => {
  let dir: string;
  let outside: string;
  let store: MediaStore;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'sa-media-'));
    outside = await mkdtemp(join(tmpdir(), 'sa-outside-'));
    await writeFile(join(outside, 'secret.txt'), 'not yours');
    store = createLocalMediaStore(join(dir, 'media'));
  });
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  });

  it('puts, gets (whole and a range), and deletes', async () => {
    await store.put('brand-1/abc.jpg', Buffer.from('0123456789'), 'image/jpeg');
    expect(await read(store, 'brand-1/abc.jpg')).toMatchObject({ text: '0123456789', size: 10 });
    expect(await read(store, 'brand-1/abc.jpg', { start: 2, end: 4 })).toEqual({
      text: '234',
      size: 10,
      range: { start: 2, end: 4 },
    });
    // Content-addressed: writing the same key again keeps the first copy.
    await store.put('brand-1/abc.jpg', Buffer.from('other'), 'image/jpeg');
    expect((await read(store, 'brand-1/abc.jpg'))?.text).toBe('0123456789');
    expect(await store.url('brand-1/abc.jpg')).toBeNull();
    await store.delete('brand-1/abc.jpg');
    expect(await store.get('brand-1/abc.jpg')).toBeNull();
    await store.delete('brand-1/abc.jpg'); // a missing file is not an error
  });

  it('refuses keys that could leave the store', async () => {
    for (const key of [
      '../secret.txt',
      'brand-1/../../secret.txt',
      '/etc/passwd',
      'brand-1//x.jpg',
      '..',
      '.',
      'brand-1\\..\\x',
      'brand-1/%2e%2e/x',
      'Brand/X.JPG',
      '',
    ]) {
      await expect(store.get(key), key).rejects.toThrow(/invalid media key|escapes/);
      await expect(store.put(key, Buffer.from('x'), 'image/jpeg'), key).rejects.toThrow();
    }
  });

  it('does not follow a link out of the store, and never lists a directory', async () => {
    await mkdir(join(dir, 'media', 'brand-2'), { recursive: true });
    await symlink(join(outside, 'secret.txt'), join(dir, 'media', 'brand-2', 'link.jpg'));
    await expect(store.get('brand-2/link.jpg')).rejects.toThrow(/outside the store/);
    await expect(store.delete('brand-2/link.jpg')).rejects.toThrow(/outside the store/);
    expect(await store.get('brand-2')).toBeNull();
  });

  it('needs an absolute root', () => {
    expect(() => createLocalMediaStore('data/media')).toThrow(/absolute/);
  });
});
