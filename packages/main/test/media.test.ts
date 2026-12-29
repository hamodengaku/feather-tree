import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { MediaContent } from '@feathertree/core';
import { createRepo, type TestRepo } from '@feathertree/testkit';
import { mediaResponse, mediaUrlOf, parseRange } from '../src/media/mediaResponse.js';
import { createTestHost, failure, unwrap, type TestHost } from './testHost.js';

const DATA = Uint8Array.from({ length: 2_500_000 }, (_, i) => (i * 17) % 256);

describe('ft-media: の応答（決定 37）', () => {
  let repo: TestRepo;
  let held: MediaContent | null;
  const ask = (range?: string, id = 'abc'): Response =>
    mediaResponse(new Request(mediaUrlOf(id), range === undefined ? {} : { headers: { Range: range } }), (wanted) =>
      held !== null && wanted === held.id ? held : null,
    );

  beforeEach(async () => {
    repo = await createRepo({ suite: 'main-media-tests' });
    const file = join(repo.dir, 'a.wav');
    await writeFile(file, DATA);
    held = { id: 'abc', file, temporary: false, mime: 'audio/wav', bytes: DATA.length, width: null, height: null, fingerprint: '' };
  });
  afterEach(async () => {
    await repo.cleanup();
  });

  it('全体と、範囲だけを返す', async () => {
    const whole = ask();
    expect([whole.status, whole.headers.get('Content-Type'), whole.headers.get('Content-Length')]).toEqual([200, 'audio/wav', '2500000']);
    expect(Buffer.compare(Buffer.from(await whole.arrayBuffer()), Buffer.from(DATA))).toBe(0);

    const part = ask('bytes=1000000-2200000');
    expect([part.status, part.headers.get('Content-Range')]).toEqual([206, 'bytes 1000000-2200000/2500000']);
    expect(Buffer.compare(Buffer.from(await part.arrayBuffer()), Buffer.from(DATA.subarray(1_000_000, 2_200_001)))).toBe(0);
  });

  it('知らない番号は 404、範囲の外は 416', () => {
    expect(ask(undefined, 'other').status).toBe(404);
    expect(ask('bytes=2500000-').status).toBe(416);
  });

  it('手放した後は、続きを読まない', async () => {
    const reader = ask().body?.getReader();
    expect((await reader?.read())?.value?.length).toBe(1024 * 1024);
    held = null;
    await expect(reader?.read()).rejects.toThrow('手放されました');
  });

  it('範囲の指定の読み方', () => {
    expect(parseRange('bytes=0-', 10)).toEqual({ start: 0, end: 9 });
    expect(parseRange('bytes=-3', 10)).toEqual({ start: 7, end: 9 });
    expect(parseRange('bytes=5-99', 10)).toEqual({ start: 5, end: 9 });
    expect(parseRange('bytes=7-3', 10)).toBeNull();
    expect(parseRange('bytes=0-1,3-4', 10)).toBeNull();
    expect(parseRange('bytes=10-', 10)).toBe('unsatisfiable');
  });
});

describe('diff.getMedia', () => {
  let repo: TestRepo;
  let t: TestHost;

  beforeEach(async () => {
    repo = await createRepo({ suite: 'main-media-tests' });
    t = createTestHost(repo.dir);
  });
  afterEach(async () => {
    t.host.abortAll();
    await repo.cleanup();
  });

  it('URL だけを返し、ファイルの場所は載せない。手放すと番号が無効になる', async () => {
    await repo.write('a.ogg', 'OggS....');
    const session = await t.open(repo.dir);
    const dto = unwrap(await t.api.diff.getMedia({ session, path: 'a.ogg', side: 'unstaged' }));
    expect(dto).toEqual({
      path: 'a.ogg',
      kind: 'audio',
      state: 'ok',
      url: expect.stringMatching(/^ft-media:\/\/preview\/[0-9a-f-]{36}$/) as string,
      bytes: 8,
      width: null,
      height: null,
      detail: null,
    });
    unwrap(await t.api.diff.releaseMedia({ session }));
    const again = unwrap(await t.api.diff.getMedia({ session, path: 'a.ogg', side: 'unstaged' }));
    expect(again.url).not.toBe(dto.url);
  });

  it('リポジトリの外と、対象でない形式は断る', async () => {
    const session = await t.open(repo.dir);
    expect(failure(await t.api.diff.getMedia({ session, path: '../a.png', side: 'unstaged' })).kind).toBe('invalid-path');
    expect(failure(await t.api.diff.getMedia({ session, path: 'a.txt', side: 'unstaged' })).kind).toBe('internal');
  });
});
