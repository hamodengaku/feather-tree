import { mkdir, readFile, readdir, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { GitCancelledError } from '@feathertree/git';
import { createRepo, removeDir, tempDirFor, type TestRepo } from '@feathertree/testkit';
import { localDocuments } from '../src/document/localPort.js';
import { MediaPreviews, removeOrphanedMedia, type MediaPreview } from '../src/session/mediaPreview.js';

/* 画像・音声のプレビュー（決定 37）。実 git と、同じスレッドの中の受け付け（localDocuments）を使う。 */

function png(width: number, height: number, tail = 0): Uint8Array {
  const bytes = new Uint8Array(64 + tail);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  const view = new DataView(bytes.buffer);
  view.setUint32(16, width);
  view.setUint32(20, height);
  return bytes;
}

function contentOf(preview: MediaPreview) {
  if (preview.state !== 'ok') throw new Error('表示できるはずが ' + preview.state);
  return preview.content;
}

describe('画像・音声のプレビュー', () => {
  let fx: TestRepo;
  let media: MediaPreviews;

  beforeEach(async () => {
    fx = await createRepo({ suite: 'media-tests' });
    media = new MediaPreviews(
      {
        root: fx.dir,
        context: (signal) => (signal === undefined ? fx.ctx : { ...fx.ctx, signal }),
        activity: (_args, run) => run(),
      },
      localDocuments,
    );
  });

  afterEach(async () => {
    await media.release();
    await fx.cleanup();
  });

  const spools = async (): Promise<string[]> =>
    (await readdir(fx.ctx.tempDir).catch(() => [] as string[])).filter((name) => name.startsWith('media-'));

  it('作業ツリーはファイルをそのまま指す（一時ファイルを作らない）', async () => {
    await fx.writeBytes('a.png', png(20, 10));
    const content = contentOf(await media.open('a.png', 'unstaged'));
    expect(content).toMatchObject({ mime: 'image/png', width: 20, height: 10, bytes: 64, temporary: false });
    expect(media.find(content.id)).toBe(content);
    expect(await spools()).toEqual([]);
  });

  it('ステージ済みはステージした時点の中身を一時ファイルに出し、手放すと消す', async () => {
    await fx.writeBytes('a.png', png(20, 10, 200_000));
    await fx.run('add', 'a.png');
    await fx.writeBytes('a.png', png(99, 99));
    const content = contentOf(await media.open('a.png', 'staged'));
    expect(content).toMatchObject({ width: 20, temporary: true });
    expect(Buffer.compare(await readFile(content.file), Buffer.from(png(20, 10, 200_000)))).toBe(0);

    await media.release();
    expect(media.find(content.id)).toBeNull();
    expect(await spools()).toEqual([]);
  });

  it('同じ中身の読み直しでは番号を替えず、中身が変われば替える', async () => {
    await fx.writeBytes('a.png', png(20, 10));
    await fx.run('add', 'a.png');
    const first = contentOf(await media.open('a.png', 'staged'));
    const again = contentOf(await media.open('a.png', 'staged'));
    expect(again.id).toBe(first.id);
    await fx.writeBytes('a.png', png(30, 10));
    await fx.run('add', 'a.png');
    const changed = contentOf(await media.open('a.png', 'staged'));
    expect(changed.id).not.toBe(first.id);
    expect(media.find(first.id)).toBeNull();
  });

  it('次の要求が前の要求を止める（前の一時ファイルも残さない）', async () => {
    await fx.writeBytes('big.png', png(20, 10, 5_000_000));
    await fx.run('add', 'big.png');
    await fx.writeBytes('b.png', png(5, 5));
    const first = media.open('big.png', 'staged');
    const rejected = expect(first).rejects.toBeInstanceOf(GitCancelledError);
    const second = contentOf(await media.open('b.png', 'unstaged'));
    await rejected;
    expect(second.width).toBe(5);
    expect(media.find(second.id)).not.toBeNull();
    expect(await spools()).toEqual([]);
  });

  it('手放すと、走っている読み取りも止まる', async () => {
    await fx.writeBytes('big.png', png(20, 10, 5_000_000));
    await fx.run('add', 'big.png');
    const rejected = expect(media.open('big.png', 'staged')).rejects.toBeInstanceOf(GitCancelledError);
    await media.release();
    await rejected;
    expect(await spools()).toEqual([]);
  });

  it('表示できない理由を見分ける', async () => {
    await fx.write('broken.png', 'テキスト');
    await fx.write('empty.wav', '');
    await fx.write('pointer.png', 'version https://git-lfs.github.com/spec/v1\noid sha256:0\nsize 1\n');
    await fx.writeBytes('huge.png', png(20_000, 20_000));
    await fx.writeBytes('image.wav', png(1, 1));
    const state = async (path: string): Promise<string> => (await media.open(path, 'unstaged')).state;
    expect(await state('broken.png')).toBe('unrecognized');
    expect(await state('empty.wav')).toBe('unrecognized');
    expect(await state('image.wav')).toBe('unrecognized');
    expect(await state('pointer.png')).toBe('lfs-pointer');
    expect(await state('huge.png')).toBe('too-many-pixels');
    expect(await state('gone.png')).toBe('absent');
    expect((await media.open('gone.png', 'staged')).state).toBe('absent');
    expect(await spools()).toEqual([]);
  });

  it('LFS の実体を取り出せなければ、その理由を返す', async () => {
    await fx.writeBytes('a.png', png(1, 1));
    await fx.run('add', 'a.png');
    await fx.run('config', 'filter.lfs.smudge', 'git-lfs-does-not-exist %f');
    await fx.run('config', 'filter.lfs.process', '');
    await fx.run('config', 'filter.lfs.required', 'true');
    await fx.write('.gitattributes', '*.png filter=lfs\n');
    const preview = await media.open('a.png', 'staged');
    expect(preview.state).toBe('lfs-failed');
    expect(await spools()).toEqual([]);
  });

  it('リポジトリの外を指すリンクと、外のパスは断る', async () => {
    const outside = tempDirFor('media-outside');
    await mkdir(outside, { recursive: true });
    await writeFile(join(outside, 'secret.png'), png(1, 1));
    await symlink(outside, join(fx.dir, 'link'), 'junction');
    await expect(media.open('link/secret.png', 'unstaged')).rejects.toThrow('許可された範囲外');
    await expect(media.open('../secret.png', 'staged')).rejects.toThrow('許可された範囲外');
    await removeDir(outside);
  });

  it('起動時の片付けは、書いたプロセスが居ないものだけを消す', async () => {
    const dir = fx.ctx.tempDir;
    await mkdir(dir, { recursive: true });
    const mine = `media-${String(process.pid)}-ab.bin`;
    for (const name of [mine, 'media-4194303-cd.bin', 'patch-ef.patch']) await writeFile(join(dir, name), 'x');
    await removeOrphanedMedia(dir);
    expect((await readdir(dir)).sort()).toEqual([mine, 'patch-ef.patch']);
  });
});
