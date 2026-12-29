import { describe, expect, it } from 'vitest';
import { sideLabel, sideNotice } from '../src/lib/excelText.js';
import { viewerKindOf } from '../src/lib/viewerKind.js';
import { boot, commit } from './fakeApi.js';

/*
 * コミットの「変更」タブの Unity / Excel 表示（決定 38。state/commitViewer.svelte.ts）。
 * 見るのは、見えているものの分だけ取ること・見せ方を覚えること・手放すこと。
 */

async function bootLog() {
  const booted = await boot((f) => {
    f.layout = { ...f.layout, viewMode: 'log' };
    f.repo('s1').commits = [commit('aaa1111'), commit('bbb2222')];
    f.repo('s1').commitFiles = [
      { status: 'M', path: 'src/a.ts', origPath: null },
      { status: 'M', path: 'Player.prefab', origPath: null },
      { status: 'R090', path: 'new.prefab', origPath: 'old.prefab' },
      { status: 'M', path: 'item.xlsx', origPath: null },
    ];
  });
  const { log } = booted.shell.repo;
  await log.select('aaa1111');
  return { ...booted, log };
}

describe('コミットの Unity / Excel 表示', () => {
  it('対象は拡張子で決める', () => {
    expect(['a.prefab', 'A.UNITY', 'a.anim'].map(viewerKindOf)).toEqual(['unity', 'unity', 'unity']);
    expect(['a.xlsx', 'a.xlsm', 'a.xltx', 'a.xltm', 'a.csv'].map(viewerKindOf)).toEqual(Array(5).fill('excel'));
    expect(['a.cs', 'a.xls', '~$a.xlsx', 'a.png'].map(viewerKindOf)).toEqual(Array(4).fill(null));
  });

  it('ほかのファイルは、これまでどおり diff だけを取る', async () => {
    const { log, fake } = await bootLog();
    await log.selectFile('src/a.ts');
    expect([log.viewer.kind, log.viewer.mode]).toEqual([null, 'plain']);
    expect(log.detail.diff?.path).toBe('src/a.ts');
    expect([fake.count('unity.getView'), fake.count('excel.getView')]).toEqual([0, 0]);
  });

  it('Prefab は最初から Unity で開き、diff は取らない。名前を変えたファイルは元のパスも渡す', async () => {
    const { log, fake } = await bootLog();
    await log.selectFile('Player.prefab');
    expect(log.viewer.mode).toBe('unity');
    expect(fake.last('unity.getView')).toEqual({
      session: 's1',
      path: 'Player.prefab',
      staged: false,
      commit: { oid: 'aaa1111', origPath: null },
    });
    expect(fake.last('unity.getNode')).toMatchObject({ commit: { oid: 'aaa1111', origPath: null } });
    expect(log.viewer.unity.view?.nodes.length).toBeGreaterThan(0);
    expect(fake.count('log.commitDiff')).toBe(0);

    await log.selectFile('new.prefab');
    expect(fake.last('unity.getView')).toMatchObject({ path: 'new.prefab', commit: { origPath: 'old.prefab' } });
  });

  it('プレーン表示に替えると diff を取って Unity を手放し、次の Prefab もプレーンで開く。Excel には効かない', async () => {
    const { log, fake } = await bootLog();
    await log.selectFile('Player.prefab');
    await log.setPlain(true);
    expect(log.viewer.mode).toBe('plain');
    expect(log.detail.diff?.path).toBe('Player.prefab');
    expect(fake.count('unity.release')).toBe(1);
    expect(log.viewer.unity.view).toBeNull();

    await log.selectFile('new.prefab');
    expect(log.viewer.mode).toBe('plain');
    expect(fake.count('unity.getView')).toBe(1);

    await log.selectFile('item.xlsx');
    expect(log.viewer.mode).toBe('excel');
    expect(fake.last('excel.getView')).toEqual({
      session: 's1',
      path: 'item.xlsx',
      commit: { oid: 'aaa1111', origPath: null },
    });
    expect(log.viewer.excel.view?.path).toBe('item.xlsx');
    expect(log.detail.diff).toBeNull();
    // 一覧は「変更」タブの左側。Excel の一覧は聞かない
    expect(fake.count('excel.listFiles')).toBe(0);
  });

  it('同じパスでも、コミットが違えば取り直す。コミットを替えた時点で前のものは手放す', async () => {
    const { log, fake } = await bootLog();
    await log.selectFile('item.xlsx');
    await log.selectFile('item.xlsx');
    expect(fake.count('excel.getView')).toBe(1);

    await log.select('bbb2222');
    expect(log.viewer.excel.view).toBeNull();
    expect(fake.count('excel.release')).toBe(1);
    await log.selectFile('item.xlsx');
    expect(fake.last('excel.getView')).toMatchObject({ commit: { oid: 'bbb2222' } });
  });

  it('モードを離れると手放し、戻ると同じファイルを取り直す。作業ツリーの Unity 差分とは混ざらない', async () => {
    const { shell, log, fake } = await bootLog();
    await log.selectFile('Player.prefab');
    await shell.setViewMode('diff');
    expect(fake.count('unity.release')).toBe(1);
    expect(log.viewer.unity.view).toBeNull();
    expect(shell.repo.unity.view).toBeNull();

    await shell.setViewMode('log');
    expect(fake.count('unity.getView')).toBe(2);
    expect(log.viewer.unity.view?.path).toBe('Player.prefab');
  });

  it('コミットの版では「HEAD」「作業ツリー」と言わない', () => {
    expect([sideLabel('old', false, 'commit'), sideLabel('new', false, 'commit')]).toEqual([
      '旧版（親コミット）',
      '新版（このコミット）',
    ]);
    for (const state of ['absent', 'lfs-pointer', 'lfs-failed', 'unavailable', 'too-large', 'broken', 'empty'] as const) {
      for (const side of ['old', 'new'] as const) {
        expect(sideNotice(side, state, 'commit')).not.toMatch(/HEAD|作業ツリー|「更新」/);
      }
    }
  });
});
