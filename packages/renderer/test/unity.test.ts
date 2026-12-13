import { describe, expect, it } from 'vitest';
import type { UnityAnimKeyDetailDto, UnityNodeDetailDto } from '@feathertree/ipc';
import { ANIM_ZOOM_MAX, ANIM_ZOOM_MIN } from '../src/state/unity.svelte.js';
import { boot, entry, settle, type FakeApi } from './fakeApi.js';

/*
 * Unity 差分モード（決定 32。state/unity.svelte.ts）。
 *   - モードが見えているときだけ取る（ほかのモードでは unity の取得を 1 度も呼ばない）
 *   - 読み込み中に選び直されたら古い応答を捨てる（要件 12）
 *   - ステージは既存の hunk のステージにそのまま流れる（新しい口を増やさない）
 */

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
      { key: 'm_LocalScale.y', before: '1', after: '1', state: 'same', selection: null, alsoStages: 0 },
    ],
    selection: [{ index: 0, header: '@@ -1,3 +1,3 @@', lineCount: 3, lines: [1, 2] }],
    ...over,
  };
}

/** Player / Other の 2 つの Prefab を変更に持つ。`unity` なら Unity モードで起動する。 */
async function bootUnity(setup?: (fake: FakeApi) => void, mode: 'unity' | 'diff' = 'unity') {
  return boot((f) => {
    f.layout = { ...f.layout, viewMode: mode };
    f.repo('s1').changes = [entry('Assets/Player.prefab'), entry('Assets/Other.prefab')];
    setup?.(f);
  });
}

describe('モードが見えているときだけ取る', () => {
  it('差分モードでファイルを選んでも unity.getView は呼ばれない', async () => {
    const { shell, fake } = await bootUnity(undefined, 'diff');
    await shell.repo.tree.select({ path: 'Assets/Player.prefab', side: 'unstaged' });
    expect(fake.count('unity.getView')).toBe(0);
    expect(fake.count('diff.get')).toBe(1);
  });

  it('Unity モードで選ぶと unity.getView になり、diff.get は呼ばれない', async () => {
    const { shell, fake } = await bootUnity();
    await shell.repo.tree.select({ path: 'Assets/Player.prefab', side: 'unstaged' });
    expect(fake.last('unity.getView')).toEqual({ session: 's1', path: 'Assets/Player.prefab', staged: false });
    expect(fake.count('diff.get')).toBe(0);
  });

  /*
   * 2026-10-02 利用者報告: Unity で別のファイルを選んでから差分モードに戻ると、見出し（選択）と diff（前のファイル）が
   * 食い違っていた。戻った瞬間は「出ている中身は選択のものでない」と分かり、1 回だけ取り直す。
   */
  it('Unity で別のファイルを選んで差分モードに戻ると、食い違いを検出して 1 回だけ取り直す', async () => {
    const { shell, fake } = await bootUnity(undefined, 'diff');
    await shell.repo.tree.select({ path: 'Assets/Player.prefab', side: 'unstaged' });
    await shell.setViewMode('unity');
    await shell.repo.tree.select({ path: 'Assets/Other.prefab', side: 'unstaged' });

    const slow = fake.gate('diff.get');
    const back = shell.setViewMode('diff');
    await settle();
    expect(shell.repo.tree.diffIsCurrent).toBe(false);
    expect(shell.repo.tree.diff).toBeNull();
    slow.resolve();
    await back;

    expect(fake.inputs('diff.get').map((i) => i.path)).toEqual(['Assets/Player.prefab', 'Assets/Other.prefab']);
    expect(shell.repo.tree.diffIsCurrent).toBe(true);
    expect(shell.repo.tree.diff?.path).toBe('Assets/Other.prefab');

    await shell.repo.sync();
    expect(fake.count('diff.get')).toBe(2);
  });

  it('同じファイルのまま差分モードに戻っても diff は取り直さない', async () => {
    const { shell, fake } = await bootUnity(undefined, 'diff');
    await shell.repo.tree.select({ path: 'Assets/Player.prefab', side: 'unstaged' });
    await shell.setViewMode('unity');
    await shell.setViewMode('diff');
    expect(shell.repo.tree.diffIsCurrent).toBe(true);
    expect(fake.count('diff.get')).toBe(1);
  });
});

describe('ビューと表の取得', () => {
  it('ヒエラルキーを取ると、最初の変更ノードが選ばれて表も来る', async () => {
    const { shell, fake } = await bootUnity((f) => f.repo('s1').unityDetails.set('100', detail({ nodeId: '100' })));
    await shell.repo.tree.select({ path: 'Assets/Player.prefab', side: 'unstaged' });
    expect(shell.repo.unity.selectedNode).toBe('100');
    expect(shell.repo.unity.node?.nodeId).toBe('100');
    expect(fake.count('unity.getNode')).toBe(1);
  });

  it('コンポーネントは畳んで始まり、GameObject の名前のクリックで開き、選択中の再クリックで畳む', async () => {
    const { shell } = await bootUnity((f) => f.repo('s1').unityDetails.set('100', detail({ nodeId: '100' })));
    await shell.repo.tree.select({ path: 'Assets/Player.prefab', side: 'unstaged' });
    const unity = shell.repo.unity;
    expect(unity.componentsShown.size).toBe(0);

    await unity.clickNode('100', 'gameObject');
    expect(unity.componentsShown.has('100')).toBe(true);
    await unity.clickNode('100', 'gameObject');
    expect(unity.componentsShown.has('100')).toBe(false);
    expect(unity.selectedNode).toBe('100');
  });

  it('立方体の右の △ はコンポーネントだけを開閉し、選択も取得も動かさない', async () => {
    const { shell, fake } = await bootUnity((f) => f.repo('s1').unityDetails.set('100', detail({ nodeId: '100' })));
    await shell.repo.tree.select({ path: 'Assets/Player.prefab', side: 'unstaged' });
    const mark = fake.mark();
    shell.repo.unity.toggleComponents('100');
    expect(shell.repo.unity.componentsShown.has('100')).toBe(true);
    shell.repo.unity.toggleComponents('100');
    expect(shell.repo.unity.componentsShown.has('100')).toBe(false);
    expect(fake.since(mark)).toEqual([]);
  });

  it('自動で選ばれたのがコンポーネントなら、その持ち主のコンポーネントだけ開いておく', async () => {
    const { shell } = await bootUnity((f) => {
      const repo = f.repo('s1');
      repo.unityNodes = repo.unityNodes.map((n) => (n.id === '100' ? { ...n, mark: 'same' as const } : n));
    });
    await shell.repo.tree.select({ path: 'Assets/Player.prefab', side: 'unstaged' });
    expect(shell.repo.unity.selectedNode).toBe('101');
    expect([...shell.repo.unity.componentsShown]).toEqual(['100']);
  });

  it('変更のある節までの経路が開いた状態で始まる（要件 7）。展開の切り替えは何も呼ばない', async () => {
    const { shell, fake } = await bootUnity();
    await shell.repo.tree.select({ path: 'Assets/Player.prefab', side: 'unstaged' });
    expect([...shell.repo.unity.expanded]).toEqual(['100']);

    const mark = fake.mark();
    shell.repo.unity.toggleNode('100');
    expect(shell.repo.unity.expanded.has('100')).toBe(false);
    shell.repo.unity.toggleNode('100');
    expect(shell.repo.unity.expanded.has('100')).toBe(true);
    expect(fake.since(mark)).toEqual([]);
  });

  it('同じファイルを選び直しても取り直さない。別のノードを選ぶと表だけ取る', async () => {
    const { shell, fake } = await bootUnity((f) => f.repo('s1').unityDetails.set('101', detail()));
    await shell.repo.tree.select({ path: 'Assets/Player.prefab', side: 'unstaged' });
    await shell.repo.tree.select({ path: 'Assets/Player.prefab', side: 'unstaged' });
    expect(fake.count('unity.getView')).toBe(1);

    const mark = fake.mark();
    await shell.repo.unity.selectNode('101');
    expect(shell.repo.unity.node?.nodeId).toBe('101');
    expect(fake.since(mark)).toEqual(['unity.getNode']);
  });

  it('別のファイルへ移ると、前のノードの選択と表は捨てる', async () => {
    const { shell, fake } = await bootUnity((f) => f.repo('s1').unityDetails.set('100', detail({ nodeId: '100' })));
    await shell.repo.tree.select({ path: 'Assets/Player.prefab', side: 'unstaged' });
    expect(shell.repo.unity.node).not.toBeNull();

    fake.repo('s1').unityDetails.clear();
    await shell.repo.tree.select({ path: 'Assets/Other.prefab', side: 'unstaged' });
    expect(shell.repo.unity.view?.path).toBe('Assets/Other.prefab');
    expect(shell.repo.unity.node).toBeNull();
  });

  it('読み込み中に別のファイルを選んだら、古い応答を捨てる（要件 12）', async () => {
    const { shell, fake } = await bootUnity();
    const slow = fake.gate('unity.getView');
    const first = shell.repo.tree.select({ path: 'Assets/Player.prefab', side: 'unstaged' });
    await shell.repo.tree.select({ path: 'Assets/Other.prefab', side: 'unstaged' });
    slow.resolve();
    await first;

    expect(shell.repo.unity.view?.path).toBe('Assets/Other.prefab');
    expect(shell.repo.unity.loading).toBe(false);
  });

  it('モードを離れたら持ち物を手放し、main にも手放させる', async () => {
    const { shell, fake } = await bootUnity();
    await shell.repo.tree.select({ path: 'Assets/Player.prefab', side: 'unstaged' });
    expect(shell.repo.unity.view).not.toBeNull();

    await shell.setViewMode('diff');
    expect(shell.repo.unity.view).toBeNull();
    expect(shell.repo.unity.selectedNode).toBeNull();
    expect(shell.repo.unity.expanded.size).toBe(0);
    expect(fake.count('unity.release')).toBe(1);
  });

  it('スクリプト名の索引は押したときだけ作り、作ったらビューを名前入りに取り直す', async () => {
    const { shell, fake } = await bootUnity();
    await shell.repo.tree.select({ path: 'Assets/Player.prefab', side: 'unstaged' });
    expect(fake.count('unity.indexScripts')).toBe(0);

    await shell.repo.unity.indexScripts();
    expect(fake.last('unity.indexScripts')).toEqual({ session: 's1' });
    expect(shell.repo.unity.scriptsResolved).toBe(3);
    expect(shell.repo.unity.scriptsIndexing).toBe(false);
    expect(fake.count('unity.getView')).toBe(2);
  });

  it('索引づくりに失敗したら error に出す', async () => {
    const { shell, fake } = await bootUnity();
    fake.fail('unity.indexScripts', { kind: 'internal', message: '索引を作れません' });
    await shell.repo.unity.indexScripts();
    expect(shell.repo.unity.error?.message).toBe('索引を作れません');
  });
});

describe('ステージ（要件 13）', () => {
  it('1 パラメータだけステージは、既存の worktree.stageHunks にそのまま流れる', async () => {
    const { shell, fake } = await bootUnity((f) => f.repo('s1').unityDetails.set('100', detail({ nodeId: '100' })));
    await shell.repo.tree.select({ path: 'Assets/Player.prefab', side: 'unstaged' });
    const row = shell.repo.unity.node?.rows.find((r) => r.key === 'm_LocalScale.x');
    const mark = fake.mark();

    await shell.repo.unity.applySelection(row?.selection ?? null);

    expect(fake.last('worktree.stageHunks')).toMatchObject({ path: 'Assets/Player.prefab', hunks: [{ index: 0, lines: [1, 2] }] });
    const after = fake.since(mark);
    expect(after.filter((n) => n === 'worktree.stageHunks')).toHaveLength(1);
    // ステージの後は、世代が進んだので見ているビューだけを 1 回取り直す（diff は取らない）
    expect(after.filter((n) => n === 'unity.getView')).toHaveLength(1);
    expect(after).not.toContain('diff.get');
  });

  it('更新でも diff.get を呼ばず、ビューを取り直す', async () => {
    const { shell, fake } = await bootUnity();
    await shell.repo.tree.select({ path: 'Assets/Player.prefab', side: 'unstaged' });
    const mark = fake.mark();
    await shell.refresh('status');
    const after = fake.since(mark);
    expect(after).not.toContain('diff.get');
    expect(after.filter((n) => n === 'unity.getView')).toHaveLength(1);
  });

  it('ステージ済みを見ているときはアンステージになる', async () => {
    const { shell, fake } = await bootUnity((f) => {
      f.repo('s1').staged = [entry('Assets/Player.prefab', { staged: 'M', worktree: '.' })];
      f.repo('s1').unityDetails.set('100', detail({ nodeId: '100' }));
    });
    await shell.repo.tree.select({ path: 'Assets/Player.prefab', side: 'staged' });
    expect(fake.last('unity.getView')).toEqual({ session: 's1', path: 'Assets/Player.prefab', staged: true });
    const row = shell.repo.unity.node?.rows.find((r) => r.key === 'm_LocalScale.x');

    await shell.repo.unity.applySelection(row?.selection ?? null);

    expect(fake.count('worktree.unstageHunks')).toBe(1);
    expect(fake.count('worktree.stageHunks')).toBe(0);
  });

  it('未変更行には座標が無いので、押しても何も起きない', async () => {
    const { shell, fake } = await bootUnity((f) => f.repo('s1').unityDetails.set('100', detail({ nodeId: '100' })));
    await shell.repo.tree.select({ path: 'Assets/Player.prefab', side: 'unstaged' });
    const same = shell.repo.unity.node?.rows.find((r) => r.key === 'm_LocalScale.y');
    expect(same?.selection).toBeNull();
    const mark = fake.mark();
    await shell.repo.unity.applySelection(same?.selection ?? null);
    expect(fake.since(mark)).toEqual([]);
  });
});

/*
 * `.anim` のドープシート（決定 32 の 2026-11-26 追記）。
 *   - ビューにはキーの時刻と印だけが来る。キーの表は選んだときに unity.getKey で取る
 *   - 最初の変わったキーを選んでおく
 *   - ステージの後の取り直しでも、選んでいるキーと畳みは残る
 */
function keyDetail(curveId: string, key: number): UnityAnimKeyDetailDto {
  return {
    curveId,
    key,
    time: '0.25',
    rows: [{ key: 'value.y', before: '1', after: '2', state: 'changed', selection: null, alsoStages: 0 }],
    selection: [{ index: 0, header: '@@ -1,3 +1,3 @@', lineCount: 3, lines: [1, 2] }],
    alsoStages: 1,
  };
}

async function bootAnim(setup?: (fake: FakeApi) => void) {
  return boot((f) => {
    f.layout = { ...f.layout, viewMode: 'unity' };
    f.repo('s1').changes = [entry('Assets/Run.anim'), entry('Assets/Walk.anim')];
    f.repo('s1').unityFormat = 'anim';
    f.repo('s1').unityKeyDetails.set('event@0', keyDetail('event', 0));
    f.repo('s1').unityKeyDetails.set('pos@1', keyDetail('pos', 1));
    setup?.(f);
  });
}

describe('.anim のドープシート', () => {
  it('最初の変わったキーを選び、そのキーの表だけを取る（getNode は呼ばない）', async () => {
    const { shell, fake } = await bootAnim();
    await shell.repo.tree.select({ path: 'Assets/Run.anim', side: 'unstaged' });
    const unity = shell.repo.unity;
    expect(unity.view?.anim?.curves.map((c) => c.id)).toEqual(['event', 'sprite', 'pos', 'rot', 'tail']);
    expect(unity.selectedKey).toEqual({ curveId: 'event', key: 0 });
    expect(unity.key?.curveId).toBe('event');
    expect(fake.last('unity.getKey')).toEqual({ session: 's1', path: 'Assets/Run.anim', staged: false, curveId: 'event', key: 0 });
    expect(fake.count('unity.getNode')).toBe(0);
  });

  it('キーを選ぶと、そのキーの表を取りに行く', async () => {
    const { shell, fake } = await bootAnim();
    await shell.repo.tree.select({ path: 'Assets/Run.anim', side: 'unstaged' });
    await shell.repo.unity.selectKey('pos', 1);
    expect(shell.repo.unity.key?.key).toBe(1);
    expect(fake.last('unity.getKey')).toMatchObject({ curveId: 'pos', key: 1 });
  });

  it('1 キーだけステージは既存の worktree.stageHunks に流れ、取り直しても選択と畳みが残る', async () => {
    const { shell, fake } = await bootAnim();
    await shell.repo.tree.select({ path: 'Assets/Run.anim', side: 'unstaged' });
    const unity = shell.repo.unity;
    await unity.selectKey('pos', 1);
    unity.togglePath('Root/Body');

    await unity.applySelection(unity.key?.selection ?? null);

    expect(fake.last('worktree.stageHunks')).toMatchObject({ path: 'Assets/Run.anim', hunks: [{ index: 0, lines: [1, 2] }] });
    expect(unity.selectedKey).toEqual({ curveId: 'pos', key: 1 });
    expect(unity.collapsedPaths.has('Root/Body')).toBe(true);
  });

  it('別の .anim へ移ると、畳みを捨てて最初の変わったキーを選び直す', async () => {
    const { shell } = await bootAnim();
    await shell.repo.tree.select({ path: 'Assets/Run.anim', side: 'unstaged' });
    const unity = shell.repo.unity;
    await unity.selectKey('pos', 1);
    unity.togglePath('Root/Body');
    await shell.repo.tree.select({ path: 'Assets/Walk.anim', side: 'unstaged' });
    expect(unity.selectedKey).toEqual({ curveId: 'event', key: 0 });
    expect(unity.collapsedPaths.size).toBe(0);
  });

  it('未マージの .anim（anim が null）はキーを取りに行かない', async () => {
    const { shell, fake } = await bootAnim((f) => {
      f.repo('s1').unityAnim = null;
      f.repo('s1').unityStageable = false;
      f.repo('s1').unityRefusal = 'conflict';
    });
    await shell.repo.tree.select({ path: 'Assets/Run.anim', side: 'unstaged' });
    expect(shell.repo.unity.view?.format).toBe('anim');
    expect(shell.repo.unity.selectedKey).toBeNull();
    expect(fake.count('unity.getKey')).toBe(0);
  });

  it('横の縮尺は範囲に収める', async () => {
    const { shell } = await bootAnim();
    const unity = shell.repo.unity;
    unity.setAnimZoom(1);
    expect(unity.animZoom).toBe(ANIM_ZOOM_MIN);
    unity.setAnimZoom(1_000_000);
    expect(unity.animZoom).toBe(ANIM_ZOOM_MAX);
  });
});

describe('展開できないファイル', () => {
  it('Prefab でなければ案内だけを持つ（通常の diff へは倒さない）', async () => {
    const { shell, fake } = await bootUnity((f) => {
      f.repo('s1').changes = [entry('Assets/Script.cs')];
      f.repo('s1').unityFormat = 'not-prefab';
      f.repo('s1').unityStageable = false;
    });
    await shell.repo.tree.select({ path: 'Assets/Script.cs', side: 'unstaged' });
    expect(shell.repo.unity.view?.format).toBe('not-prefab');
    expect(shell.repo.unity.view?.nodes).toHaveLength(0);
    expect(fake.count('diff.get')).toBe(0);
  });

  it('バイナリなら表もノードも取りに行かない', async () => {
    const { shell, fake } = await bootUnity((f) => {
      f.repo('s1').unityFormat = 'binary';
      f.repo('s1').unityStageable = false;
      f.repo('s1').unityRefusal = 'binary';
    });
    await shell.repo.tree.select({ path: 'Assets/Player.prefab', side: 'unstaged' });
    expect(shell.repo.unity.view?.format).toBe('binary');
    expect(fake.count('unity.getNode')).toBe(0);
  });
});

/*
 * 未マージの GameObject 単位の解消（2026-10-10）。
 *   - 選択は書き出し後の取り直しでも消えない／別のファイルへ移ったら捨てる
 *   - 書き出しは選んだ単位と合言葉だけを送る。上書きの確認は main が求めたときだけ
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
    const { shell, fake } = await bootUnity((f) => {
      f.repo('s1').unityConflict = conflictOf('t1');
      f.repo('s1').unityDetails.set('101', detail());
    });
    await shell.repo.tree.select({ path: 'Assets/Player.prefab', side: 'unstaged' });

    shell.repo.unity.chooseUnit('100', 'theirs');
    await shell.repo.unity.writeResolution();

    expect(fake.last('unity.resolveConflict')).toEqual({
      session: 's1',
      path: 'Assets/Player.prefab',
      token: 't1',
      choices: [{ unit: '100', side: 'theirs' }],
    });
    // 書き出しで作業ツリーの世代が進み、ビューは取り直された
    expect(fake.count('unity.getView')).toBe(2);
    expect(shell.repo.unity.choices.get('100')).toBe('theirs');
  });

  it('同じ側をもう一度押すと選択が外れる', async () => {
    const { shell } = await bootUnity((f) => {
      f.repo('s1').unityConflict = conflictOf('t1');
    });
    await shell.repo.tree.select({ path: 'Assets/Player.prefab', side: 'unstaged' });
    shell.repo.unity.chooseUnit('100', 'ours');
    shell.repo.unity.chooseUnit('100', 'ours');
    expect(shell.repo.unity.choices.has('100')).toBe(false);
  });

  it('別のファイルへ移ったら選択を捨てる', async () => {
    const { shell } = await bootUnity((f) => {
      f.repo('s1').unityConflict = conflictOf('t1');
    });
    await shell.repo.tree.select({ path: 'Assets/Player.prefab', side: 'unstaged' });
    shell.repo.unity.chooseUnit('100', 'ours');
    await shell.repo.tree.select({ path: 'Assets/Other.prefab', side: 'unstaged' });
    expect(shell.repo.unity.choices.size).toBe(0);
  });

  it('手で編集した作業ツリーを上書きするときは確認してから続きを実行する', async () => {
    const { shell, fake } = await bootUnity((f) => {
      f.repo('s1').unityConflict = conflictOf('t1');
      f.requireConfirmation('unity.resolveConflict', 'overwrite-conflict-worktree');
    });
    await shell.repo.tree.select({ path: 'Assets/Player.prefab', side: 'unstaged' });
    shell.repo.unity.chooseUnit('100', 'ours');
    await shell.repo.unity.writeResolution();
    expect(shell.pendingConfirmation?.confirmation.action).toBe('overwrite-conflict-worktree');

    await shell.acceptConfirmation();
    expect(fake.confirmed()).toEqual(['unity.resolveConflict']);
  });

  it('マージをキャンセルは確認を挟む', async () => {
    const { shell, fake } = await bootUnity((f) => {
      f.repo('s1').unityConflict = conflictOf('t1');
      f.requireConfirmation('branch.abortMerge', 'abort-merge');
    });
    await shell.repo.tree.select({ path: 'Assets/Player.prefab', side: 'unstaged' });
    await shell.repo.refs.abortMerge();
    expect(shell.pendingConfirmation?.confirmation.action).toBe('abort-merge');
    await shell.acceptConfirmation();
    expect(fake.confirmed()).toEqual(['branch.abortMerge']);
  });
});
