import { describe, expect, it } from 'vitest';
import { isLfsPointer, readMediaHeader, type ReadAt } from '../src/media/header.js';

const reader = (bytes: Uint8Array): ReadAt => (offset, length) => Promise.resolve(bytes.subarray(offset, offset + length));
const ascii = (text: string): number[] => [...text].map((c) => c.charCodeAt(0));
const header = (bytes: readonly number[]): ReturnType<typeof readMediaHeader> => readMediaHeader(reader(Uint8Array.from(bytes)));

const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, ...ascii('IHDR'), 0, 0, 1, 0, 0, 0, 0, 64, 8, 6, 0, 0, 0];
const SOF = [0xff, 0xc2, 0, 17, 8, 0, 100, 1, 44, 3];

describe('画像・音声の見分け（決定 37）', () => {
  it('PNG の寸法', async () => {
    expect(await header(PNG)).toEqual({ mime: 'image/png', width: 256, height: 64 });
  });

  it('JPEG は長い区画（EXIF）・詰め物・DHT を飛ばして寸法を見つける', async () => {
    const exif = [0xff, 0xe1, 0xff, 0xff, ...new Array<number>(0xffff - 2).fill(0xc0)];
    const dht = [0xff, 0xc4, 0, 4, 1, 1];
    expect(await header([0xff, 0xd8, ...exif, 0xff, ...dht, ...SOF])).toEqual({ mime: 'image/jpeg', width: 300, height: 100 });
  });

  it('音声 3 種（MP3 はタグつきとタグ無し）', async () => {
    const mimes = await Promise.all(
      [[...ascii('RIFF'), 0, 0, 0, 0, ...ascii('WAVE')], ascii('OggS'), ascii('ID3'), [0xff, 0xfb, 0x90, 0x64]].map(header),
    );
    expect(mimes.map((m) => m?.mime)).toEqual(['audio/wav', 'audio/ogg', 'audio/mpeg', 'audio/mpeg']);
  });

  it('壊れた入力では null（投げない・回り続けない）', async () => {
    const broken = [
      [],
      PNG.slice(0, 20),
      [...PNG.slice(0, 16), 0, 0, 0, 0, 0, 0, 0, 0],
      [0xff, 0xd8, 0xff],
      [0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0],
      [0xff, 0xd8, 0xff, 0xda, 0, 4, 0, 0],
      [0xff, 0xd8, ...new Array<number>(5000).fill(0xff)],
      ascii('RIFF....AVI '),
      [0xff, 0xff, 0xff, 0xff],
    ];
    for (const bytes of broken) expect(await header(bytes)).toBeNull();
  });

  it('LFS のポインタを見分ける', async () => {
    const bytes = Uint8Array.from(ascii('version https://git-lfs.github.com/spec/v1\n'));
    expect(await isLfsPointer(reader(bytes))).toBe(true);
    expect(await isLfsPointer(reader(Uint8Array.from(PNG)))).toBe(false);
  });
});
