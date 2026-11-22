import { describe, expect, it } from 'vitest';
import type { UnityNodeDetailDto } from '@feathertree/ipc';
import { AppState } from '../src/lib/appState.svelte.js';
import { TabActivity } from '../src/lib/tabActivity.js';
import { FakeBridge, entry, installDocumentStub } from './fakeBridge.js';

installDocumentStub();

/*
 * Unity モードの状態機械（Phase 12 M5 / M6）。
 *
 * 見るのは renderer の責務だけ——
 *   - モードに入るまで unity の IPC を 1 度も呼ばない
 *   - 読み込み中に他の操作をされたら**古い応答を捨てる**（要件 12）
 *   - ステージは既存の stageHunks / unstageHunks にそのまま流れる（新しい口を増やさない）
 */

async function boot(
  setup?: (bridge: FakeBridge) => void,
): Promise<{ app: AppState; bridge: FakeBridge }> {
  const bridge = new FakeBridge();
  bridge.changes = [entry('Assets/Player.prefab'), entry('Assets/Other.prefab')];
  setup?.(bridge);
  const app = new AppState(bridge.build(), {
    tabActivity: new TabActivity({ delayMs: 0, minMs: 0, graceMs: 0 }),
  });
  await app.initialize();
  return { app, bridge };
}

function detail(over: Partial<UnityNodeDetailDto> = {}): UnityNodeDetailDto {
  return {
    nodeId: '101',
    rows: [
      {
        key: 'm_LocalScale.x',
        before: '1',
        after: '2.5',
        state: 'changed',
        selection: [{ index: 0, header: '@@ -1,3 +1,3 @@', lineCount: 3, lines: [1, 2] }],
        alsoStages: 0,
      },
      {
        key: 'm_LocalScale.y',
        before: '1',
        after: '1',
        state: 'same',
        selection: null,
        alsoStages: 0,
      },
    ],
    selection: [{ index: 0, header: '@@ -1,3 +1,3 @@', lineCount: 3, lines: [1, 2] }],
    ...over,
  };
}

describe('モードに入るまで git を動かさない', () => {
  it('差分モードでファイルを選んでも unityGetView は呼ばれない', async () => {
    const { app, bridge } = await boot();
    await app.select({ path: 'Assets/Player.prefab', side: 'unstaged' });
    expect(bridge.calls.some((c) => c.name === 'unityGetView')).toBe(false);
    expect(bridge.calls.some((c) => c.name === 'diffGet')).toBe(true);
  });

  it('Unity モードで選ぶと unityGetView になり、diffGet は呼ばれない', async () => {
    const { app, bridge } = await boot((b) => {
      b.unityNodeDetails.set('101', detail());
    });
    await app.enterUnityMode();
    bridge.calls.length = 0;

    await app.select({ path: 'Assets/Player.prefab', side: 'unstaged' });
    expect(bridge.calls.some((c) => c.name === 'unityGetView')).toBe(true);
    expect(bridge.calls.some((c) => c.name === 'diffGet')).toBe(false);
  });

  /*
   * 2026-10-02 利用者報告: Unity で別のファイルを選んでから差分モードに戻ると、
   * 見出し（選択）と diff（前のファイル）が食い違っていた。
   */
  it('Unity で別のファイルを選んで差分モードに戻ると、食い違いを検出して 1 回だけ取り直す', async () => {
    const { app, bridge } = await boot((b) => {
      b.unityNodeDetails.set('101', detail());
    });
    await app.select({ path: 'Assets/Player.prefab', side: 'unstaged' });
    await app.enterUnityMode();
    await app.select({ path: 'Assets/Other.prefab', side: 'unstaged' });

    await app.setViewMode('diff');
    // 差分ペインが見えた瞬間の判定: 出ている diff は Player のもの＝選択と食い違っている
    expect(app.diffIsCurrent).toBe(false);
    bridge.calls.length = 0;

    await app.ensureDiff();
    expect(bridge.calls.filter((c) => c.name === 'diffGet')).toHaveLength(1);
    expect(app.diffIsCurrent).toBe(true);
    expect(app.diff?.path).toBe('Assets/Other.prefab');

    // 2 度目は何もしない（同じファイルなら git 0 回）
    await app.ensureDiff();
    expect(bridge.calls.filter((c) => c.name === 'diffGet')).toHaveLength(1);
  });

  it('Unity で同じファイルのまま差分モードに戻っても diff は取り直さない', async () => {
    const { app, bridge } = await boot((b) => {
      b.unityNodeDetails.set('101', detail());
    });
    await app.select({ path: 'Assets/Player.prefab', side: 'unstaged' });
    await app.enterUnityMode();
    await app.setViewMode('diff');
    bridge.calls.length = 0;

    await app.ensureDiff();
    expect(app.diffIsCurrent).toBe(true);
    expect(bridge.calls.some((c) => c.name === 'diffGet')).toBe(false);
  });

  it('モードに入るとブランチペインが畳まれる（設定の書き込みは 1 回）', async () => {
    const { app, bridge } = await boot();
    bridge.calls.length = 0;
    await app.enterUnityMode();

    expect(app.viewMode).toBe('unity');
    expect(app.settings?.branchPaneCollapsed).toBe(true);
    expect(bridge.calls.filter((c) => c.name === 'settingsUpdate')).toHaveLength(1);
  });

  it('モードを抜けても畳んだままにする（勝手に戻さない）', async () => {
    const { app } = await boot();
    await app.enterUnityMode();
    await app.setViewMode('diff');
    expect(app.settings?.branchPaneCollapsed).toBe(true);
  });
});

describe('ビューと表の取得', () => {
  it('ヒエラルキーを取ると、最初の変更ノードが選ばれて表も来る', async () => {
    const { app, bridge } = await boot((b) => {
      b.unityNodeDetails.set('100', detail({ nodeId: '100' }));
    });
    await app.enterUnityMode();
    await app.select({ path: 'Assets/Player.prefab', side: 'unstaged' });

    // FakeBridge の既定は Player(changed) → Transform(changed)
    expect(app.unitySelectedNode).toBe('100');
    expect(app.unityNode?.nodeId).toBe('100');
    expect(bridge.calls.filter((c) => c.name === 'unityGetNode')).toHaveLength(1);
  });

  it('コンポーネントは畳んで始まり、GameObject の名前のクリックで開き、選択中の再クリックで畳む', async () => {
    const { app } = await boot((b) => {
      b.unityNodeDetails.set('100', detail({ nodeId: '100' }));
    });
    await app.enterUnityMode();
    await app.select({ path: 'Assets/Player.prefab', side: 'unstaged' });
    // 自動で選ばれたのは GameObject（Player）なので、何も開かない
    expect(app.unityComponentsShown.size).toBe(0);

    await app.clickUnityNode('100', 'gameObject');
    expect(app.unityComponentsShown.has('100')).toBe(true);

    await app.clickUnityNode('100', 'gameObject');
    expect(app.unityComponentsShown.has('100')).toBe(false);
    expect(app.unitySelectedNode).toBe('100');
  });

  it('立方体の右の △ はコンポーネントだけを開閉し、選択は動かさない', async () => {
    const { app, bridge } = await boot((b) => {
      b.unityNodeDetails.set('100', detail({ nodeId: '100' }));
    });
    await app.enterUnityMode();
    await app.select({ path: 'Assets/Player.prefab', side: 'unstaged' });
    const before = bridge.calls.filter((c) => c.name === 'unityGetNode').length;

    app.toggleUnityComponents('100');
    expect(app.unityComponentsShown.has('100')).toBe(true);
    app.toggleUnityComponents('100');
    expect(app.unityComponentsShown.has('100')).toBe(false);
    expect(bridge.calls.filter((c) => c.name === 'unityGetNode')).toHaveLength(before);
  });

  it('自動で選ばれたのがコンポーネントなら、その持ち主のコンポーネントだけ開いておく', async () => {
    const { app } = await boot((b) => {
      b.unityHierarchy = b.unityHierarchy.map((n) => (n.id === '100' ? { ...n, mark: 'same' as const } : n));
    });
    await app.enterUnityMode();
    await app.select({ path: 'Assets/Player.prefab', side: 'unstaged' });

    expect(app.unitySelectedNode).toBe('101');
    expect([...app.unityComponentsShown]).toEqual(['100']);
  });

  it('変更のある節までの経路が開いた状態で始まる（要件 7）', async () => {
    const { app } = await boot();
    await app.enterUnityMode();
    await app.select({ path: 'Assets/Player.prefab', side: 'unstaged' });
    // Player は hasChangedDescendant なので開く。Transform は子が無いので開かない
    expect([...app.unityExpanded]).toEqual(['100']);
  });

  it('同じファイルを選び直しても取り直さない（ちらつかせない）', async () => {
    const { app, bridge } = await boot();
    await app.enterUnityMode();
    await app.select({ path: 'Assets/Player.prefab', side: 'unstaged' });
    const before = bridge.calls.filter((c) => c.name === 'unityGetView').length;

    await app.select({ path: 'Assets/Player.prefab', side: 'unstaged' });
    expect(bridge.calls.filter((c) => c.name === 'unityGetView')).toHaveLength(before);
  });

  it('別のノードを選ぶと表だけ取り直す', async () => {
    const { app, bridge } = await boot((b) => {
      b.unityNodeDetails.set('101', detail());
    });
    await app.enterUnityMode();
    await app.select({ path: 'Assets/Player.prefab', side: 'unstaged' });
    bridge.calls.length = 0;

    await app.selectUnityNode('101');
    expect(app.unityNode?.nodeId).toBe('101');
    expect(bridge.calls.filter((c) => c.name === 'unityGetView')).toHaveLength(0);
    expect(bridge.calls.filter((c) => c.name === 'unityGetNode')).toHaveLength(1);
  });

  it('展開の切り替えは IPC を増やさない', async () => {
    const { app, bridge } = await boot();
    await app.enterUnityMode();
    await app.select({ path: 'Assets/Player.prefab', side: 'unstaged' });
    const before = bridge.calls.length;

    app.toggleUnityNode('100');
    expect(app.unityExpanded.has('100')).toBe(false);
    app.toggleUnityNode('100');
    expect(app.unityExpanded.has('100')).toBe(true);
    expect(bridge.calls).toHaveLength(before);
  });
});

describe('読み込み中の破棄（要件 12）', () => {
  it('読み込み中に別のファイルを選んだら、古い応答を捨てる', async () => {
    const { app } = await boot((b) => {
      b.diffDelayMs = 20;
    });
    await app.enterUnityMode();

    // 1 件目は待たずに 2 件目を選ぶ
    const first = app.select({ path: 'Assets/Player.prefab', side: 'unstaged' });
    const second = app.select({ path: 'Assets/Other.prefab', side: 'unstaged' });
    await Promise.all([first, second]);

    // 後から来た 1 件目の応答で上書きされていない
    expect(app.unityView?.path).toBe('Assets/Other.prefab');
    expect(app.unityLoading).toBe(false);
  });

  it('ビューを取り直すと、前のノードの選択と表は捨てる', async () => {
    const { app, bridge } = await boot((b) => {
      b.unityNodeDetails.set('100', detail({ nodeId: '100' }));
    });
    await app.enterUnityMode();
    await app.select({ path: 'Assets/Player.prefab', side: 'unstaged' });
    expect(app.unityNode).not.toBeNull();

    // 次のファイルには表が無い状態にしておく
    bridge.unityNodeDetails.clear();
    await app.loadUnity({ path: 'Assets/Other.prefab', side: 'unstaged' });
    expect(app.unityNode).toBeNull();
  });

  it('モードを離れたら持ち物を手放す', async () => {
    const { app } = await boot();
    await app.enterUnityMode();
    await app.select({ path: 'Assets/Player.prefab', side: 'unstaged' });
    expect(app.unityView).not.toBeNull();

    app.releaseUnity();
    expect(app.unityView).toBeNull();
    expect(app.unitySelectedNode).toBeNull();
    expect(app.unityExpanded.size).toBe(0);
  });
});

describe('ステージ（要件 13）', () => {
  it('1 パラメータだけステージは、既存の stageHunks にそのまま流れる', async () => {
    const { app, bridge } = await boot((b) => {
      b.unityNodeDetails.set('100', detail({ nodeId: '100' }));
    });
    await app.enterUnityMode();
    await app.select({ path: 'Assets/Player.prefab', side: 'unstaged' });

    const row = app.unityNode?.rows.find((r) => r.key === 'm_LocalScale.x');
    bridge.calls.length = 0;
    await app.applyUnitySelection(row?.selection ?? null);

    const staged = bridge.calls.filter((c) => c.name === 'stageHunks');
    expect(staged).toHaveLength(1);
    expect(staged[0]?.args[1]).toMatchObject({
      path: 'Assets/Player.prefab',
      hunks: [{ index: 0, lines: [1, 2] }],
    });
    // 新しいステージ用のチャネルは増やしていない
    expect(bridge.calls.some((c) => c.name.startsWith('unityStage'))).toBe(false);
  });

  it('ステージした後はビューを取り直す（座標が古くならないように）', async () => {
    const { app, bridge } = await boot((b) => {
      b.unityNodeDetails.set('100', detail({ nodeId: '100' }));
    });
    await app.enterUnityMode();
    await app.select({ path: 'Assets/Player.prefab', side: 'unstaged' });

    const row = app.unityNode?.rows.find((r) => r.key === 'm_LocalScale.x');
    bridge.calls.length = 0;
    await app.applyUnitySelection(row?.selection ?? null);

    expect(bridge.calls.filter((c) => c.name === 'unityGetView')).toHaveLength(1);
  });

  it('ステージの取り直しで diff:get を呼ばない（見えていないもののために git を起動しない）', async () => {
    const { app, bridge } = await boot((b) => {
      b.unityNodeDetails.set('100', detail({ nodeId: '100' }));
    });
    await app.enterUnityMode();
    await app.select({ path: 'Assets/Player.prefab', side: 'unstaged' });

    const row = app.unityNode?.rows.find((r) => r.key === 'm_LocalScale.x');
    bridge.calls.length = 0;
    await app.applyUnitySelection(row?.selection ?? null);

    // 取り直しは unityGetView に一本化されていて、diff は 1 度も取らない
    expect(bridge.calls.filter((c) => c.name === 'diffGet')).toHaveLength(0);
    expect(bridge.calls.filter((c) => c.name === 'unityGetView')).toHaveLength(1);
  });

  it('更新（reloadActive）でも diff:get を呼ばない', async () => {
    const { app, bridge } = await boot();
    await app.enterUnityMode();
    await app.select({ path: 'Assets/Player.prefab', side: 'unstaged' });
    bridge.calls.length = 0;

    await app.reloadActive();
    expect(bridge.calls.filter((c) => c.name === 'diffGet')).toHaveLength(0);
    expect(bridge.calls.filter((c) => c.name === 'unityGetView')).toHaveLength(1);
  });

  it('ステージ済みを見ているときはアンステージになる', async () => {
    const { app, bridge } = await boot((b) => {
      b.staged = [entry('Assets/Player.prefab', { staged: 'M', worktree: '.' })];
      b.unityNodeDetails.set('100', detail({ nodeId: '100' }));
    });
    await app.enterUnityMode();
    await app.select({ path: 'Assets/Player.prefab', side: 'staged' });

    const row = app.unityNode?.rows.find((r) => r.key === 'm_LocalScale.x');
    bridge.calls.length = 0;
    await app.applyUnitySelection(row?.selection ?? null);

    expect(bridge.calls.filter((c) => c.name === 'unstageHunks')).toHaveLength(1);
    expect(bridge.calls.filter((c) => c.name === 'stageHunks')).toHaveLength(0);
  });

  it('未変更行には座標が無いので、押しても何も起きない', async () => {
    const { app, bridge } = await boot((b) => {
      b.unityNodeDetails.set('100', detail({ nodeId: '100' }));
    });
    await app.enterUnityMode();
    await app.select({ path: 'Assets/Player.prefab', side: 'unstaged' });

    const same = app.unityNode?.rows.find((r) => r.key === 'm_LocalScale.y');
    expect(same?.selection).toBeNull();
    bridge.calls.length = 0;
    await app.applyUnitySelection(same?.selection ?? null);
    expect(bridge.calls).toHaveLength(0);
  });
});

describe('展開できないファイル', () => {
  it('Prefab でなければ案内だけを持つ（通常の diff へは倒さない）', async () => {
    const { app, bridge } = await boot((b) => {
      b.unityFormat = 'not-prefab';
      b.unityStageable = false;
    });
    await app.enterUnityMode();
    await app.select({ path: 'Assets/Script.cs', side: 'unstaged' });

    expect(app.unityView?.format).toBe('not-prefab');
    expect(app.unityView?.nodes).toHaveLength(0);
    expect(bridge.calls.some((c) => c.name === 'diffGet')).toBe(false);
  });

  it('バイナリなら表もノードも取りに行かない', async () => {
    const { app, bridge } = await boot((b) => {
      b.unityFormat = 'binary';
      b.unityStageable = false;
      b.unityRefusal = 'binary';
    });
    await app.enterUnityMode();
    await app.select({ path: 'Assets/Bin.prefab', side: 'unstaged' });

    expect(app.unityView?.format).toBe('binary');
    expect(bridge.calls.some((c) => c.name === 'unityGetNode')).toBe(false);
  });
});

/*
 * 未マージの GameObject 単位の解消（2026-10-10）。
 *   - 選択は書き出し後の取り直しでも消えない／別のファイルへ移ったら捨てる
 *   - 書き出しは選んだ単位と合言葉だけを送る。上書きの確認は main が求めたときだけ
 *   - マージをキャンセルは確認を挟む
 */
describe('GameObject 単位の解消', () => {
  const conflictOf = (token: string) => ({
    ours: 'present' as const,
    theirs: 'present' as const,
    worktreeHasMarkers: true,
    resolvable: true,
    token,
    units: ['100'],
    entries: [{ id: '101', unit: '100', auto: null }],
  });

  it('選んだ単位と合言葉を送り、書き出し後の取り直しでも選択が残る', async () => {
    const { app, bridge } = await boot((b) => {
      b.unityConflict = conflictOf('t1');
      b.unityNodeDetails.set('101', detail());
    });
    await app.enterUnityMode();
    await app.select({ path: 'Assets/Player.prefab', side: 'unstaged' });

    app.chooseUnityUnit('100', 'theirs');
    await app.writeUnityResolution();
    const call = bridge.calls.find((c) => c.name === 'unityResolveConflict');
    expect(call?.args[1]).toEqual({
      path: 'Assets/Player.prefab',
      token: 't1',
      choices: [{ unit: '100', side: 'theirs' }],
    });
    expect(app.unityChoices.get('100')).toBe('theirs');
  });

  it('同じ側をもう一度押すと選択が外れる', async () => {
    const { app } = await boot((b) => {
      b.unityConflict = conflictOf('t1');
    });
    await app.enterUnityMode();
    await app.select({ path: 'Assets/Player.prefab', side: 'unstaged' });
    app.chooseUnityUnit('100', 'ours');
    app.chooseUnityUnit('100', 'ours');
    expect(app.unityChoices.has('100')).toBe(false);
  });

  it('別のファイルへ移ったら選択を捨てる', async () => {
    const { app } = await boot((b) => {
      b.unityConflict = conflictOf('t1');
    });
    await app.enterUnityMode();
    await app.select({ path: 'Assets/Player.prefab', side: 'unstaged' });
    app.chooseUnityUnit('100', 'ours');
    await app.select({ path: 'Assets/Other.prefab', side: 'unstaged' });
    expect(app.unityChoices.size).toBe(0);
  });

  it('手で編集した作業ツリーを上書きするときは確認してから送り直す', async () => {
    const { app, bridge } = await boot((b) => {
      b.unityConflict = conflictOf('t1');
      b.requireConfirmation = 'unityResolveConflict';
    });
    await app.enterUnityMode();
    await app.select({ path: 'Assets/Player.prefab', side: 'unstaged' });
    app.chooseUnityUnit('100', 'ours');
    await app.writeUnityResolution();
    expect(app.pendingConfirmation?.confirmation.action).toBe('overwrite-conflict-worktree');
    await app.acceptConfirmation();
    const calls = bridge.calls.filter((c) => c.name === 'unityResolveConflict');
    expect(calls.map((c) => c.args[2])).toEqual([undefined, true]);
  });

  it('マージをキャンセルは確認を挟む', async () => {
    const { app, bridge } = await boot((b) => {
      b.unityConflict = conflictOf('t1');
      b.requireConfirmation = 'mergeAbort';
    });
    await app.enterUnityMode();
    await app.select({ path: 'Assets/Player.prefab', side: 'unstaged' });
    await app.abortMerge();
    expect(app.pendingConfirmation?.confirmation.action).toBe('abort-merge');
    await app.acceptConfirmation();
    expect(bridge.calls.filter((c) => c.name === 'mergeAbort').map((c) => c.args[1])).toEqual([undefined, true]);
  });
});
