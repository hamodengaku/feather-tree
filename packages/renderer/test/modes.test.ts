import { describe, expect, it } from 'vitest';
import { VIEW_MODES } from '@feathertree/domain';
import { MODES, modeOf, type ViewMode } from '../src/state/modes.js';
import { boot, entry } from './fakeApi.js';

/*
 * モードの登録表（state/modes.ts）。モードごとの違い（一覧の作り・入るときのレイアウト・離れるときに手放すもの・
 * 取りに行くもの）はここに集まっている。
 */

describe('登録表', () => {
  it('すべてのモードが定義を 1 つずつ持つ', () => {
    expect(MODES.map((m) => m.id).sort()).toEqual([...VIEW_MODES].sort());
    for (const id of VIEW_MODES) {
      const mode = modeOf(id);
      expect(mode.id).toBe(id);
      expect(mode.title.length).toBeGreaterThan(0);
    }
  });

  it('知らないモードは投げる', () => {
    expect(() => modeOf('nope' as ViewMode)).toThrow('知らないモード');
  });

  it('一覧の作りとペインの作り', () => {
    expect(Object.fromEntries(MODES.map((m) => [m.id, [m.frame, m.lists]]))).toEqual({
      diff: ['worktree', 'two'],
      log: ['stacked', 'none'],
      stash: ['worktree', 'combined'],
      'stash-list': ['stacked', 'none'],
      unity: ['worktree', 'two'],
      excel: ['excel', 'none'],
    });
  });

  it('縦帯に出すモードは登録表そのもの', async () => {
    const { shell } = await boot();
    expect(shell.modes).toBe(MODES);
    expect(shell.mode.id).toBe('diff');
  });
});

describe('入るときのレイアウト', () => {
  it('Unity モードに入ると、モードとブランチペインの畳みを 1 回で書く', async () => {
    const { shell, fake } = await boot();
    const mark = fake.mark();
    await shell.setViewMode('unity');
    expect(fake.calls.slice(mark).filter((c) => c.name === 'layout.update').map((c) => c.input)).toEqual([
      { patch: { viewMode: 'unity', branchPaneCollapsed: true } },
    ]);
    expect(shell.layout?.branchPaneCollapsed).toBe(true);
  });

  it('Unity モードを抜けても畳んだままにする（勝手に戻さない）', async () => {
    const { shell } = await boot();
    await shell.setViewMode('unity');
    await shell.setViewMode('diff');
    expect(shell.layout?.branchPaneCollapsed).toBe(true);
  });

  it('ほかのモードはモードだけを書く', async () => {
    const { shell, fake } = await boot();
    for (const id of ['log', 'stash', 'stash-list', 'excel', 'diff'] as const) {
      await shell.setViewMode(id);
      expect(fake.last('layout.update')).toEqual({ patch: { viewMode: id } });
    }
  });

  it('同じモードを選び直しても何も呼ばない', async () => {
    const { shell, fake } = await boot();
    const mark = fake.mark();
    await shell.setViewMode('diff');
    expect(fake.since(mark)).toEqual([]);
  });
});

/*
 * main が抱えているものを手放す合図。いつ手放すかを決めるのは renderer（main は画面のモードを読まない）。
 * Excel の比較は差分モード（行単位の比較）と Excel 差分モードの両方が使うので、その間の行き来では手放さない。
 */
describe('main への手放しの合図', () => {
  const cases: readonly { from: ViewMode; to: ViewMode; unity: number; excel: number }[] = [
    { from: 'diff', to: 'unity', unity: 0, excel: 1 },
    { from: 'unity', to: 'diff', unity: 1, excel: 0 },
    { from: 'unity', to: 'excel', unity: 1, excel: 0 },
    { from: 'excel', to: 'diff', unity: 0, excel: 0 },
    { from: 'diff', to: 'excel', unity: 0, excel: 0 },
    { from: 'excel', to: 'log', unity: 0, excel: 1 },
    { from: 'diff', to: 'stash', unity: 0, excel: 1 },
    { from: 'log', to: 'stash-list', unity: 0, excel: 0 },
    { from: 'stash', to: 'diff', unity: 0, excel: 0 },
  ];

  for (const c of cases) {
    it(`${c.from} → ${c.to}: unity.release ${String(c.unity)} 回・excel.release ${String(c.excel)} 回`, async () => {
      const { shell, fake } = await boot((f) => {
        f.layout = { ...f.layout, viewMode: c.from };
      });
      await shell.setViewMode(c.to);
      expect(fake.count('unity.release')).toBe(c.unity);
      expect(fake.count('excel.release')).toBe(c.excel);
    });
  }
});

describe('離れるときに手放す（leave）', () => {
  it('Unity モードを離れると、見えていないタブの分も手放す', async () => {
    const { shell } = await boot((f) => {
      f.layout = { ...f.layout, viewMode: 'unity' };
      f.repo('s1').changes = [entry('Assets/P.prefab')];
    });
    await shell.repo.tree.select({ path: 'Assets/P.prefab', side: 'unstaged' });
    expect(shell.repo.unity.view).not.toBeNull();
    await shell.activate('s2');

    await shell.setViewMode('diff');

    expect(shell.repoOf('s1')?.unity.view).toBeNull();
    expect(shell.repoOf('s1')?.unity.expanded.size).toBe(0);
  });

  it('Excel 差分モードを離れると、重いものを手放し、選んでいたファイルは残す', async () => {
    const { shell } = await boot((f) => {
      f.layout = { ...f.layout, viewMode: 'excel' };
    });
    expect(shell.repo.excel.view?.path).toBe('data/item.xlsx');
    await shell.setViewMode('log');
    expect(shell.repo.excel.view).toBeNull();
    expect(shell.repo.excel.layout).toBeNull();
    expect(shell.repo.excel.filesLoaded).toBe(false);
    expect(shell.repo.excel.selectedPath).toBe('data/item.xlsx');
  });
});

describe('入ったモードが出すものだけを取る（sync）', () => {
  const fetchesOf = (names: readonly string[]) =>
    names.filter((n) =>
      ['diff.get', 'log.getPage', 'stash.list', 'unity.getView', 'excel.listFiles'].includes(n),
    );

  const expected: Record<ViewMode, readonly string[]> = {
    diff: ['diff.get'],
    stash: ['diff.get'],
    log: ['log.getPage'],
    'stash-list': ['stash.list'],
    unity: ['unity.getView'],
    excel: ['excel.listFiles'],
  };

  for (const id of VIEW_MODES) {
    it(`${id} モードで起動すると、そのモードのものだけを取る`, async () => {
      const { shell, fake } = await boot((f) => {
        f.layout = { ...f.layout, viewMode: id };
        f.repo('s1').changes = [entry('a.prefab')];
      });
      // 選択に伴って取るもの（差分・Unity）は、選んでから
      await shell.repo.tree.select({ path: 'a.prefab', side: 'unstaged' });
      expect([...new Set(fetchesOf(fake.calls.map((c) => c.name)))]).toEqual(expected[id]);
    });
  }
});
