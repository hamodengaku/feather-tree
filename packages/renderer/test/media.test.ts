import { describe, expect, it } from 'vitest';
import { formatBytes } from '../src/lib/format.js';
import { boot, entry, settle } from './fakeApi.js';

/* 画像・音声のプレビューの取得と手放し（決定 37）。state/tree.svelte.ts。 */

async function start(sessions?: Parameters<typeof boot>[0]) {
  return boot((f) => {
    f.repo('s1').changes = [entry('a.png'), entry('b.wav'), entry('c.txt')];
    sessions?.(f);
  });
}

describe('画像・音声のプレビュー', () => {
  it('行の差分（diff.get）は取らず、選んだ側の中身を取る', async () => {
    const { shell, fake } = await start();
    await shell.repo.tree.select({ path: 'a.png', side: 'unstaged' });
    expect(fake.last('diff.getMedia')).toEqual({ session: 's1', path: 'a.png', side: 'unstaged' });
    expect(fake.count('diff.get')).toBe(0);
    expect(shell.repo.tree.media?.path).toBe('a.png');
  });

  it('ほかの形式へ移ると手放す。画像・音声どうしなら main に任せる', async () => {
    const { shell, fake } = await start();
    await shell.repo.tree.select({ path: 'a.png', side: 'unstaged' });
    await shell.repo.tree.select({ path: 'b.wav', side: 'unstaged' });
    expect(fake.count('diff.releaseMedia')).toBe(0);
    await shell.repo.tree.select({ path: 'c.txt', side: 'unstaged' });
    expect(fake.count('diff.releaseMedia')).toBe(1);
    expect(shell.repo.tree.media).toBeNull();
    expect(shell.repo.tree.diff?.path).toBe('c.txt');
  });

  it('モードを替えると手放し、戻ると取り直す', async () => {
    const { shell, fake } = await start();
    await shell.repo.tree.select({ path: 'a.png', side: 'unstaged' });
    await shell.setViewMode('log');
    expect(fake.count('diff.releaseMedia')).toBe(1);
    await shell.setViewMode('diff');
    await settle();
    expect(fake.count('diff.getMedia')).toBe(2);
    expect(shell.repo.tree.media?.path).toBe('a.png');
  });

  it('未マージの画像は、これまでどおりコンフリクトの案内', async () => {
    const { shell, fake } = await start((f) => {
      f.repo('s1').changes = [entry('a.png', { kind: 'unmerged' })];
    });
    await shell.repo.tree.select({ path: 'a.png', side: 'unstaged' });
    expect(fake.count('diff.getMedia')).toBe(0);
    expect(shell.repo.tree.selectedUnmerged).toBe(true);
  });

  it('大きさの表記', () => {
    expect([0, 1023, 1024, 1536, 400 * 1024 * 1024, 5 * 1024 ** 4].map(formatBytes)).toEqual([
      '0 B',
      '1023 B',
      '1.0 KB',
      '1.5 KB',
      '400.0 MB',
      '5120.0 GB',
    ]);
  });
});
