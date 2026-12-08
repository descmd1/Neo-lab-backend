import { mkdtemp, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { convertQuantity, formatDecimal, parseDecimal, toBase } from './domain/convert.js';
import { decodeDataUrl, sniffPhotoType } from './photo.js';
import { decodeCursor, encodeCursor, escapeLike } from './search.js';
import { LocalDiskStorage } from './storage/local-disk-storage.js';
import { DisabledStorage, MemoryStorage } from './storage/object-storage.js';

const dec = (s: string): bigint => {
  const v = parseDecimal(s);
  if (v === undefined) throw new Error(`bad decimal ${s}`);
  return v;
};

describe('decimal conversion', () => {
  it('parses and formats exactly', () => {
    expect(parseDecimal('50')).toBe(50_000_000n);
    expect(parseDecimal('0.000001')).toBe(1n);
    expect(parseDecimal(' 1.5 ')).toBe(1_500_000n);
    for (const bad of ['', '-1', '1.', '.5', '1e3', '1,5', '1.1234567', 'abc', '1'.repeat(15)])
      expect(parseDecimal(bad), bad).toBeUndefined();
    expect(formatDecimal(200_000_000n)).toBe('200');
    expect(formatDecimal(5_000n)).toBe('0.005');
    expect(formatDecimal(1n)).toBe('0.000001');
    expect(formatDecimal(0n)).toBe('0');
    expect(formatDecimal(dec('12.340000'))).toBe('12.34');
  });

  it('converts a 50 kg bag to cups of 0.25 kg and back, with no float error', () => {
    const bag = dec('50');
    const cup = dec('0.25');
    expect(formatDecimal(convertQuantity(dec('1'), bag, cup))).toBe('200');
    expect(formatDecimal(convertQuantity(dec('200'), cup, bag))).toBe('1');
    expect(formatDecimal(convertQuantity(dec('1'), cup, bag))).toBe('0.005');
    // 0.1 + 0.2 style traps: ten tenths are exactly one
    const tenth = dec('0.1');
    expect(formatDecimal(convertQuantity(dec('10'), tenth, dec('1')))).toBe('1');
    expect(formatDecimal(toBase(dec('3'), dec('0.333333')))).toBe('0.999999');
  });

  it('rounds half-up at six places and round-trips whole quantities', () => {
    expect(formatDecimal(convertQuantity(dec('1'), dec('1'), dec('7')))).toBe('0.142857');
    expect(formatDecimal(convertQuantity(dec('2'), dec('1'), dec('3')))).toBe('0.666667');
    expect(formatDecimal(convertQuantity(dec('0.000001'), dec('7'), dec('1')))).toBe('0.000007');
    expect(formatDecimal(convertQuantity(dec('0.000001'), dec('1'), dec('2')))).toBe('0.000001'); // 0.5 rounds up
    // whole quantities survive a trip through any unit whose factor divides evenly
    for (const [q, f] of [
      ['7', '0.25'],
      ['13', '0.5'],
      ['100', '4'],
      ['3', '50'],
    ] as const) {
      const there = convertQuantity(dec(q), dec(f), dec('1'));
      expect(formatDecimal(convertQuantity(there, dec('1'), dec(f)))).toBe(q);
    }
  });

  it('refuses to divide by a zero factor', () => {
    expect(() => convertQuantity(1n, 1n, 0n)).toThrow(RangeError);
  });
});

describe('photo signatures', () => {
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0]);
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0]);
  const webp = Buffer.concat([
    Buffer.from('RIFF'),
    Buffer.from([9, 0, 0, 0]),
    Buffer.from('WEBPVP8 '),
  ]);

  it('recognises JPEG, PNG and WebP by their bytes, and nothing else', () => {
    expect(sniffPhotoType(jpeg)).toBe('image/jpeg');
    expect(sniffPhotoType(png)).toBe('image/png');
    expect(sniffPhotoType(webp)).toBe('image/webp');
    for (const other of [
      Buffer.from('GIF89a'),
      Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'),
      Buffer.from('<html></html>'),
      Buffer.from('RIFF....WAVEfmt '), // RIFF but not WebP
      Buffer.from([0xff, 0xd8]), // too short
      Buffer.alloc(0),
    ])
      expect(sniffPhotoType(other)).toBeUndefined();
  });

  it('decodes a data URL only when the bytes are a real image', () => {
    const good = `data:image/jpeg;base64,${jpeg.toString('base64')}`;
    expect(decodeDataUrl(good)?.type).toBe('image/jpeg');
    expect(decodeDataUrl(`data:image/png;base64,${jpeg.toString('base64')}`)?.type).toBe(
      'image/jpeg',
    ); // bytes win
    expect(decodeDataUrl('data:image/jpeg;base64,AAAA')).toBeUndefined();
    expect(decodeDataUrl('data:text/html;base64,PGh0bWw+')).toBeUndefined();
    expect(decodeDataUrl('https://example.com/a.jpg')).toBeUndefined();
  });
});

describe('search helpers', () => {
  it('escapes LIKE wildcards and the escape character itself', () => {
    expect(escapeLike('100%')).toBe('100\\%');
    expect(escapeLike('a_b')).toBe('a\\_b');
    expect(escapeLike('a\\b')).toBe('a\\\\b');
    expect(escapeLike('plain')).toBe('plain');
  });

  it('round-trips a cursor and refuses anything else', () => {
    const c = { r: 1, n: 'garri (white)', i: '3f2b8c1e-0d4a-4b7e-9c55-1a2b3c4d5e6f' };
    expect(decodeCursor(encodeCursor(c))).toEqual(c);
    const forge = (v: unknown): string => Buffer.from(JSON.stringify(v)).toString('base64url');
    for (const bad of [
      'x',
      '',
      forge(null),
      forge([]),
      forge({ r: 3, n: 'a', i: c.i }),
      forge({ r: 0, n: 5, i: c.i }),
      forge({ r: 0, n: 'a', i: "x'; drop table product; --" }),
      forge({ r: 0, n: 'a'.repeat(401), i: c.i }),
      'A'.repeat(601),
    ])
      expect(decodeCursor(bad), bad.slice(0, 30)).toBeUndefined();
  });
});

describe('storage adapters', () => {
  it('local disk: stores, reads back with the right type, overwrites and deletes', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'afro-store-'));
    try {
      const store = new LocalDiskStorage(dir);
      const key = 'biz-1/products/p-1/abc123.png';
      expect(await store.get(key)).toBeUndefined();
      await store.put(key, Buffer.from('one'));
      await store.put(key, Buffer.from('two'));
      const got = await store.get(key);
      expect(got?.data.toString()).toBe('two');
      expect(got?.contentType).toBe('image/png');
      expect(await readdir(path.join(dir, 'biz-1', 'products', 'p-1'))).toEqual(['abc123.png']); // no temp files left
      await store.delete(key);
      await store.delete(key); // deleting twice is fine
      expect(await store.get(key)).toBeUndefined();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('local disk: keys that could leave the directory are refused', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'afro-store-'));
    try {
      const store = new LocalDiskStorage(dir);
      for (const key of [
        '../escape.png',
        'a/../../escape.png',
        '/etc/passwd',
        'a//b.png',
        'a/./b.png',
        '.hidden',
        'a\\b.png',
        'C:\\x.png',
        'a/b.png/',
        '',
        'x'.repeat(513),
        'a b.png',
        'a\0b.png',
      ]) {
        await expect(store.put(key, Buffer.from('x')), JSON.stringify(key)).rejects.toThrow(
          RangeError,
        );
        await expect(store.get(key)).rejects.toThrow(RangeError);
        await expect(store.delete(key)).rejects.toThrow(RangeError);
      }
      expect(await readdir(dir)).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('memory and disabled adapters behave as the port says', async () => {
    const mem = new MemoryStorage();
    await mem.put('a/b.jpg', Buffer.from('x'), 'image/jpeg');
    expect((await mem.get('a/b.jpg'))?.contentType).toBe('image/jpeg');
    await mem.delete('a/b.jpg');
    expect(await mem.get('a/b.jpg')).toBeUndefined();
    const off = new DisabledStorage();
    await expect(off.put()).rejects.toMatchObject({ status: 503 });
    await expect(off.get()).rejects.toMatchObject({ status: 503 });
    await expect(off.delete()).rejects.toMatchObject({ status: 503 });
  });
});

/**
 * What every ObjectStorage adapter must do (D-052, D-056). The S3-compatible adapter, when a
 * provider is approved, has to pass this same suite before it can be selected.
 */
describe.each([
  ['memory', () => Promise.resolve({ store: new MemoryStorage(), done: () => Promise.resolve() })],
  [
    'local disk',
    async () => {
      const dir = await mkdtemp(path.join(os.tmpdir(), 'afro-contract-'));
      return {
        store: new LocalDiskStorage(dir),
        done: () => rm(dir, { recursive: true, force: true }),
      };
    },
  ],
] as const)('ObjectStorage contract: %s adapter', (_name, make) => {
  it('returns exactly the bytes it was given, with the type implied by the key', async () => {
    const { store, done } = await make();
    try {
      const bytes = Buffer.from(Array.from({ length: 256 }, (_, i) => i)); // every byte value
      await store.put('b/products/p/one.webp', bytes, 'image/webp');
      const got = await store.get('b/products/p/one.webp');
      expect(got?.data.equals(bytes)).toBe(true);
      expect(got?.contentType).toBe('image/webp');
    } finally {
      await done();
    }
  });

  it('answers undefined for a missing key, replaces on a second put, and deletes idempotently', async () => {
    const { store, done } = await make();
    try {
      expect(await store.get('b/products/p/none.jpg')).toBeUndefined();
      await store.put('b/products/p/a.jpg', Buffer.from('first'), 'image/jpeg');
      await store.put('b/products/p/a.jpg', Buffer.from('second'), 'image/jpeg');
      expect((await store.get('b/products/p/a.jpg'))?.data.toString()).toBe('second');
      await store.delete('b/products/p/a.jpg');
      await store.delete('b/products/p/a.jpg');
      expect(await store.get('b/products/p/a.jpg')).toBeUndefined();
    } finally {
      await done();
    }
  });

  it('keeps keys apart: one business key never reads another', async () => {
    const { store, done } = await make();
    try {
      await store.put('biz-a/products/p/x.png', Buffer.from('A'), 'image/png');
      await store.put('biz-b/products/p/x.png', Buffer.from('B'), 'image/png');
      expect((await store.get('biz-a/products/p/x.png'))?.data.toString()).toBe('A');
      expect((await store.get('biz-b/products/p/x.png'))?.data.toString()).toBe('B');
      await store.delete('biz-a/products/p/x.png');
      expect((await store.get('biz-b/products/p/x.png'))?.data.toString()).toBe('B');
    } finally {
      await done();
    }
  });
});
