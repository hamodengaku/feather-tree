import { describe, expect, it } from 'vitest';
import type { FeatherTreeBridge } from '@feathertree/ipc';
import { AppState } from '../src/lib/appState.svelte.js';
import { TabActivity } from '../src/lib/tabActivity.js';
import { FakeBridge, entry, installDocumentStub, stash } from './fakeBridge.js';

installDocumentStub();

async function load(bridge: FeatherTreeBridge): Promise<AppState> {
  const app = new AppState(bridge, { tabActivity: new TabActivity({ delayMs: 0, minMs: 0, graceMs: 0 }) });
  await app.initialize();
  return app;
}

async function boot(setup?: (bridge: FakeBridge) => void): Promise<{ app: AppState; bridge: FakeBridge }> {
  const bridge = new FakeBridge();
  setup?.(bridge);
  const app = await load(bridge.build());
  return { app, bridge };
}

/**
 * Stash 保存モードと解放モード（決定 31）の状態機械。
 *
 * 見たいのは「いつ git を呼ぶか／呼ばないか」と、
 * 「pop / drop で消えた stash を選んだままにしない」こと。
 */
describe('Stash 解放モード: 一覧の取得', () => {
  it('モードに入るまで #28 を打たない（見えていないもののために git を起動しない）', async () => {
    const { app, bridge } = await boot((b) => {
      b.stashes = [stash(0)];
    });

    // 起動しただけ・差分モードのまま
    expect(bridge.countOf('stashList')).toBe(0);

    await app.ensureStashes();
    expect(bridge.countOf('stashList')).toBe(1);
    expect(app.stashes).toHaveLength(1);
  });

  it('2 度目の ensureStashes では打ち直さない', async () => {
    const { app, bridge } = await boot((b) => {
      b.stashes = [stash(0)];
    });

    await app.ensureStashes();
    await app.ensureStashes();
    expect(bridge.countOf('stashList')).toBe(1);
  });

  /*
   * **0 件は普通の状態**。件数で「取得済みか」を判定すると、stash を 1 つも持たない
   * 利用者は解放モードを開くたびに git が走る。
   */
  it('0 件でも取得済みとして扱う', async () => {
    const { app, bridge } = await boot();

    await app.ensureStashes();
    await app.ensureStashes();

    expect(app.stashes).toHaveLength(0);
    expect(app.stashesLoaded).toBe(true);
    expect(bridge.countOf('stashList')).toBe(1);
  });

  it('解放モードで更新を押すと一覧も取り直す', async () => {
    const { app, bridge } = await boot((b) => {
      b.settings = { ...b.settings, viewMode: 'stash-list' };
      b.stashes = [stash(0)];
    });

    await app.ensureStashes();
    await app.refresh('full');

    expect(bridge.countOf('stashList')).toBe(2);
  });

  it('差分モードで更新を押しても一覧は取り直さない', async () => {
    const { app, bridge } = await boot((b) => {
      b.stashes = [stash(0)];
    });

    await app.ensureStashes();
    await app.refresh('full');

    expect(bridge.countOf('stashList')).toBe(1);
  });
});

describe('Stash 解放モード: 選択と詳細', () => {
  it('stash を選ぶと変更ファイルを 1 回だけ取り、ファイルを選ぶと diff を取る', async () => {
    const { app, bridge } = await boot((b) => {
      b.stashes = [stash(0), stash(1)];
      b.stashFiles = [{ status: 'M', path: 'a.txt', origPath: null }];
    });
    await app.ensureStashes();

    await app.selectStash('stash-oid-0');
    expect(bridge.countOf('stashGetFiles')).toBe(1);
    expect(app.stashFiles).toHaveLength(1);

    // 同じものを選び直しても増えない
    await app.selectStash('stash-oid-0');
    expect(bridge.countOf('stashGetFiles')).toBe(1);

    await app.selectStashPath('a.txt');
    expect(bridge.countOf('stashGetDiff')).toBe(1);
    expect(app.stashDiff?.path).toBe('a.txt');
    // stash からはステージできない
    expect(app.stashDiff?.hunkStageable).toBe(false);
  });

  it('別の stash へ移ると、前の stash のファイル選択と差分を捨てる', async () => {
    const { app } = await boot((b) => {
      b.stashes = [stash(0), stash(1)];
      b.stashFiles = [{ status: 'M', path: 'a.txt', origPath: null }];
    });
    await app.ensureStashes();
    await app.selectStash('stash-oid-0');
    await app.selectStashPath('a.txt');

    await app.selectStash('stash-oid-1');

    expect(app.selectedStashPath).toBeNull();
    expect(app.stashDiff).toBeNull();
  });

  it('一覧に無い oid は選べない（git も呼ばない）', async () => {
    const { app, bridge } = await boot((b) => {
      b.stashes = [stash(0)];
    });
    await app.ensureStashes();

    await app.selectStash('どこにも無い');

    expect(app.selectedStash).toBeNull();
    expect(bridge.countOf('stashGetFiles')).toBe(0);
  });
});

describe('Stash 保存モード: 保存', () => {
  it('変更とメッセージが揃って初めて保存できる', async () => {
    const { app } = await boot((b) => {
      b.staged = [entry('a.txt', { staged: 'M' })];
    });

    expect(app.canSaveStash).toBe(false);
    app.stashMessage = '退避のメモ';
    expect(app.canSaveStash).toBe(true);

    app.stashMessage = '   ';
    expect(app.canSaveStash).toBe(false);
  });

  /*
   * ステージの有無は関係ない（#27 は一覧のすべてを退避する）。
   * 未ステージだけ・未追跡だけでも押せる。
   */
  it('ステージしていなくても、未ステージや未追跡があれば保存できる', async () => {
    const { app } = await boot((b) => {
      b.changes = [entry('b.txt', { worktree: 'M' }), entry('new.txt', { kind: 'untracked' })];
    });
    app.stashMessage = '退避のメモ';
    expect(app.canSaveStash).toBe(true);
  });

  /*
   * 退避するものが無いと git は exit 0 のまま stash を作らない（#27 の実測表 2 行目）。
   * 押させると「保存できた」ように見えて何も起きないので、ここで止める。
   */
  it('変更が 1 件も無ければ保存できない', async () => {
    const { app } = await boot();
    app.stashMessage = '退避のメモ';
    expect(app.canSaveStash).toBe(false);
  });

  it('保存すると一覧に増え、メッセージ欄が空になり、status を取り直す', async () => {
    const { app, bridge } = await boot((b) => {
      b.staged = [entry('a.txt', { staged: 'M' })];
      b.changes = [entry('new.txt', { kind: 'untracked' })];
    });
    app.stashMessage = '退避のメモ';

    await app.saveStash();

    expect(bridge.countOf('stashSave')).toBe(1);
    // ステージ済みも未ステージ・未追跡も、すべて一覧から消える
    expect(app.summary?.counts.total).toBe(0);
    expect(app.stashes).toHaveLength(1);
    expect(app.stashes[0]?.message).toContain('退避のメモ');
    expect(app.stashMessage).toBe('');
    // 応答に載っている一覧をそのまま使うので、#28 は打ち直さない
    expect(bridge.countOf('stashList')).toBe(0);
    expect(bridge.countOf('statusGetSummary')).toBeGreaterThan(1);
  });

  /*
   * 失敗の理由を問わず、失敗の側でも status と一覧を取り直す
   * （画面を実際の状態へ合わせてから、利用者にエラーを読ませる）。
   */
  it('失敗しても status と一覧を取り直す', async () => {
    const { app, bridge } = await boot((b) => {
      b.staged = [entry('a.txt', { staged: 'M' })];
      b.stashSaveError = {
        kind: 'git-failed',
        message: 'まだコミットが 1 つもないため実行できません。先にコミットしてください。',
      };
    });
    app.stashMessage = '初回コミット前';
    const summaries = bridge.countOf('statusGetSummary');

    await app.saveStash();

    expect(app.error?.message).toContain('コミットが 1 つもない');
    expect(bridge.countOf('stashList')).toBe(1);
    expect(bridge.countOf('statusGetSummary')).toBeGreaterThan(summaries);
    // メッセージは消さない（もう一度やり直せるように）
    expect(app.stashMessage).toBe('初回コミット前');
  });
});

describe('stash の展開と破棄', () => {
  it('pop すると一覧から消え、選択も畳む', async () => {
    const { app } = await boot((b) => {
      b.stashes = [stash(0), stash(1)];
      b.stashFiles = [{ status: 'M', path: 'a.txt', origPath: null }];
    });
    await app.ensureStashes();
    await app.selectStash('stash-oid-0');
    await app.selectStashPath('a.txt');

    await app.applyStash({ index: 0, oid: 'stash-oid-0' }, true);

    expect(app.stashes).toHaveLength(1);
    // 消えた stash を選んだままにしない
    expect(app.selectedStash).toBeNull();
    expect(app.stashFiles).toHaveLength(0);
    expect(app.stashDiff).toBeNull();
  });

  it('apply では一覧も選択もそのまま', async () => {
    const { app } = await boot((b) => {
      b.stashes = [stash(0)];
      b.stashFiles = [{ status: 'M', path: 'a.txt', origPath: null }];
    });
    await app.ensureStashes();
    await app.selectStash('stash-oid-0');

    await app.applyStash({ index: 0, oid: 'stash-oid-0' }, false);

    expect(app.stashes).toHaveLength(1);
    expect(app.selectedStash).toBe('stash-oid-0');
  });

  it('破棄は main が確認を強制し、承認すると消える', async () => {
    const { app, bridge } = await boot((b) => {
      b.stashes = [stash(0)];
      b.requireConfirmation = 'stashDrop';
    });
    await app.ensureStashes();

    await app.dropStash({ index: 0, oid: 'stash-oid-0' });

    // まだ消えていない。確認を待っている
    expect(app.pendingConfirmation?.confirmation.action).toBe('stash-drop');
    expect(app.stashes).toHaveLength(1);

    await app.acceptConfirmation();

    expect(bridge.confirmedCalls).toContain('stashDrop');
    expect(app.stashes).toHaveLength(0);
  });

  it('展開が失敗しても、作業ツリーと一覧を取り直す', async () => {
    const { app, bridge } = await boot((b) => {
      b.stashes = [stash(0)];
    });
    await app.ensureStashes();

    // pop のコンフリクト（exit 1 でも作業ツリーは書き換わっている）を模す
    const failing = {
      ...bridge.build(),
      stashApply: () =>
        Promise.resolve({
          ok: false as const,
          error: { kind: 'git-failed' as const, message: 'コンフリクトが発生しました。' },
        }),
    };
    const app2 = await load(failing);
    await app2.ensureStashes();

    // 失敗した 1 回ぶんだけを数える
    const beforeApply = bridge.countOf('stashList');
    const statusBefore = bridge.countOf('statusGetSummary');
    await app2.applyStash({ index: 0, oid: 'stash-oid-0' }, true);

    expect(app2.error?.message).toContain('コンフリクト');
    expect(bridge.countOf('stashList')).toBe(beforeApply + 1);
    expect(bridge.countOf('statusGetSummary')).toBe(statusBefore + 1);
  });
});

describe('タブとの関係', () => {
  it('タブを切り替えても一覧を取り直さない（キャッシュから戻す）', async () => {
    const { app, bridge } = await boot((b) => {
      b.stashes = [stash(0)];
    });
    await app.ensureStashes();
    expect(bridge.countOf('stashList')).toBe(1);

    await app.activate('s2');
    // 別のタブは別のリポジトリ。まだ取っていない
    expect(app.stashesLoaded).toBe(false);
    await app.ensureStashes();
    expect(bridge.countOf('stashList')).toBe(2);

    await app.activate('s1');
    // 戻ってきたら取り直さない
    expect(app.stashesLoaded).toBe(true);
    expect(app.stashes).toHaveLength(1);
    expect(bridge.countOf('stashList')).toBe(2);
  });
});

/*
 * Stash 保存モードの一覧（決定 31 の 2026-11-01 追記）。1 つのファイルを上下 2 つの一覧に
 * 跨がらせないため、1 パス 1 行の一覧（'all'）から選び、差分は HEAD → 作業ツリーの 1 本（combined）。
 */
describe('Stash 保存モード: 1 パス 1 行の一覧', () => {
  /** ステージ済みかつ未ステージの変更もある a.txt（MM）と、未追跡の new.txt。 */
  function mixed(b: FakeBridge): void {
    b.settings = { ...b.settings, viewMode: 'stash' };
    b.staged = [entry('a.txt', { staged: 'M', worktree: '.' })];
    b.changes = [entry('a.txt', { worktree: 'M' }), entry('new.txt', { kind: 'untracked', worktree: '?' })];
  }

  it('ステージ済みかつ未ステージの変更もあるファイルは 1 行だけになる', async () => {
    const { app } = await boot(mixed);
    expect(app.all.entries.map((e) => e?.path)).toEqual(['a.txt', 'new.txt']);
  });

  it('一覧から選ぶと HEAD → 作業ツリーの diff を取る', async () => {
    const { app, bridge } = await boot(mixed);
    await app.select({ path: 'a.txt', side: 'combined' });
    expect(bridge.lastArgsOf('diffGet')).toEqual(['s1', 'a.txt', 'combined']);
  });

  it('一覧の行はダブルクリックしてもステージ操作を呼ばない', async () => {
    const { app, bridge } = await boot(mixed);
    await app.toggleStage({ path: 'a.txt', side: 'combined' });
    expect(bridge.countOf('stage')).toBe(0);
    expect(bridge.countOf('unstage')).toBe(0);
  });

  /*
   * モードを行き来しても同じファイルを選んだままにする。パスはそのままに、
   * どの一覧の行かだけを付け替えて、その一覧の diff を取り直す。
   */
  it('差分モードとの行き来で、同じファイルの選択を保ったまま一覧の側を付け替える', async () => {
    const { app, bridge } = await boot((b) => {
      mixed(b);
      b.settings = { ...b.settings, viewMode: 'diff' };
    });
    await app.select({ path: 'a.txt', side: 'staged' });

    await app.setViewMode('stash');
    expect(app.selected).toEqual({ path: 'a.txt', side: 'combined' });
    expect(bridge.lastArgsOf('diffGet')).toEqual(['s1', 'a.txt', 'combined']);

    // 戻るときは、未ステージの変更があれば「変更」の側へ置く
    await app.setViewMode('diff');
    expect(app.selected).toEqual({ path: 'a.txt', side: 'unstaged' });
    expect(bridge.lastArgsOf('diffGet')).toEqual(['s1', 'a.txt', 'unstaged']);
  });

  it('ステージ済みだけのファイルは、差分モードへ戻るとステージ済みの側に置く', async () => {
    const { app } = await boot((b) => {
      b.settings = { ...b.settings, viewMode: 'stash' };
      b.staged = [entry('only-staged.txt', { staged: 'M', worktree: '.' })];
    });
    await app.select({ path: 'only-staged.txt', side: 'combined' });

    await app.setViewMode('diff');
    expect(app.selected).toEqual({ path: 'only-staged.txt', side: 'staged' });
  });
});
