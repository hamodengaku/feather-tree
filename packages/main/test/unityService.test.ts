import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createRepo, logLabel, runGit, type TestRepo } from '@feathertree/testkit';
import type { CommandLogEntryDto, UnityViewPageDto } from '@feathertree/ipc';
import { confirmed, createTestHost, failure, unwrap, type TestHost } from './testHost.js';

/*
 * Unity モードの窓口（Phase 12 M4 / 決定 32）。
 *
 * 見るのは main の責務だけ——**パスの検証**と、
 * 「展開できないときも落ちずに理由を返す」こと。
 * 中身の正しさは unity 層と core の unityStage.test.ts で確かめてある。
 */

const LF = String.fromCharCode(10);

function prefab(scale: string): string {
  return [
    '%YAML 1.1',
    '%TAG !u! tag:unity3d.com,2011:',
    '--- !u!1 &100',
    'GameObject:',
    '  m_Component:',
    '  - component: {fileID: 101}',
    '  m_Name: Player',
    '--- !u!4 &101',
    'Transform:',
    '  m_GameObject: {fileID: 100}',
    '  m_LocalScale: {x: ' + scale + ', y: 1, z: 1}',
    '  m_Children: []',
    '  m_Father: {fileID: 0}',
    '',
  ].join(LF);
}

describe('Unity モードの窓口', () => {
  let repo: TestRepo;
  let dir: string;
  let t: TestHost;

  beforeEach(async () => {
    repo = await createRepo({ suite: 'main-unity-tests' });
    dir = repo.dir;
    t = createTestHost(dir);
  });

  afterEach(async () => {
    t.host.abortAll();
    await repo.cleanup();
  });

  async function write(rel: string, content: string): Promise<void> {
    const target = join(dir, rel);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, content, 'utf8');
  }

  async function openWithEdit(): Promise<string> {
    await write('Assets/Player.prefab', prefab('1'));
    await write('Assets/Script.cs', 'class A {}' + LF);
    await runGit(dir, ['add', '-A']);
    await runGit(dir, ['commit', '-m', 'init']);
    await write('Assets/Player.prefab', prefab('2.5'));
    return t.open(dir);
  }

  /** 実行ログの新しい順。 */
  const recent = async (limit: number): Promise<readonly CommandLogEntryDto[]> =>
    unwrap(await t.api.diagnostics.commandLog({ limit }));

  /** 画面と同じく、小分けを継ぎ足して全体にする。 */
  const getView = async (id: string, path: string, staged: boolean) => {
    const { view, pages, conflict, anim, ...head } = unwrap(await t.api.unity.getView({ session: id, path, staged }));
    const parts: UnityViewPageDto[] = [];
    for (let page = 0; page < pages; page += 1) parts.push(unwrap(await t.api.unity.getPage({ session: id, view, page })));
    return {
      ...head,
      nodes: parts.flatMap((p) => p.nodes),
      conflict: conflict === null ? null : { ...conflict, entries: parts.flatMap((p) => p.entries) },
      anim: anim === null ? null : { ...anim, curves: parts.flatMap((p) => p.curves) },
    };
  };
  const getNode = async (id: string, path: string, staged: boolean, nodeId: string) =>
    unwrap(await t.api.unity.getNode({ session: id, path, staged, nodeId }));

  it('未マージなら自分側と相手側を比べ、conflict を載せてステージ不可で返す', async () => {
    await write('Assets/Player.prefab', prefab('1'));
    await runGit(dir, ['add', '-A']);
    await runGit(dir, ['commit', '-m', 'base']);
    await runGit(dir, ['switch', '-c', 'topic']);
    await write('Assets/Player.prefab', prefab('2'));
    await runGit(dir, ['commit', '-am', 'topic']);
    await runGit(dir, ['switch', 'main']);
    await write('Assets/Player.prefab', prefab('3'));
    await runGit(dir, ['commit', '-am', 'main']);
    await runGit(dir, ['merge', 'topic']).catch(() => undefined);
    const id = await t.open(dir);

    const view = await getView(id, 'Assets/Player.prefab', false);
    expect(view.format).toBe('yaml');
    expect(view.stageable).toBe(false);
    expect(view.refusal).toBe('conflict');
    expect(view.conflict).toMatchObject({
      ours: 'present',
      theirs: 'present',
      worktreeHasMarkers: true,
      resolvable: true,
      // Transform（101）だけを両側が変えた。単位は持ち主の GameObject（100）
      units: ['100'],
      entries: [{ id: '101', unit: '100', auto: null }],
    });

    const scale = (await getNode(id, 'Assets/Player.prefab', false, '101'))?.rows.find((r) => r.key === 'm_LocalScale.x');
    expect(scale).toMatchObject({ state: 'changed', before: '3', after: '2', selection: null });

    // 書き出し。計画に無い単位・古い合言葉は断る
    const token = view.conflict?.token ?? '';
    expect(
      (
        await t.api.unity.resolveConflict({
          session: id,
          path: 'Assets/Player.prefab',
          token,
          choices: [{ unit: '101', side: 'ours' }],
        })
      ).ok,
    ).toBe(false);
    expect(
      failure(
        await t.api.unity.resolveConflict({
          session: id,
          path: 'Assets/Player.prefab',
          token: 'stale',
          choices: [{ unit: '100', side: 'ours' }],
        }),
      ).kind,
    ).toBe('diff-stale');

    unwrap(
      await t.api.unity.resolveConflict({
        session: id,
        path: 'Assets/Player.prefab',
        token,
        choices: [{ unit: '100', side: 'theirs' }],
      }),
    );
    const after = await getView(id, 'Assets/Player.prefab', false);
    expect(after.conflict?.worktreeHasMarkers).toBe(false);
    expect(after.conflict?.token).not.toBe(token);
  });

  it('作業ツリーを手で編集していたら、書き出しは確認を求める', async () => {
    await write('Assets/Player.prefab', prefab('1'));
    await runGit(dir, ['add', '-A']);
    await runGit(dir, ['commit', '-m', 'base']);
    await runGit(dir, ['switch', '-c', 'topic']);
    await write('Assets/Player.prefab', prefab('2'));
    await runGit(dir, ['commit', '-am', 'topic']);
    await runGit(dir, ['switch', 'main']);
    await write('Assets/Player.prefab', prefab('3'));
    await runGit(dir, ['commit', '-am', 'main']);
    await runGit(dir, ['merge', 'topic']).catch(() => undefined);
    await write('Assets/Player.prefab', prefab('7'));
    const id = await t.open(dir);
    const view = await getView(id, 'Assets/Player.prefab', false);
    const req = {
      session: id,
      path: 'Assets/Player.prefab',
      token: view.conflict?.token ?? '',
      choices: [{ unit: '100', side: 'ours' as const }],
    };

    expect(failure(await t.api.unity.resolveConflict(req)).kind).toBe('needs-confirmation');
    unwrap(await confirmed(t.api, t.api.unity.resolveConflict(req)));
  });

  it('マージをキャンセルは確認を求め、承認すれば #51 を打つ', async () => {
    await write('Assets/Player.prefab', prefab('1'));
    await runGit(dir, ['add', '-A']);
    await runGit(dir, ['commit', '-m', 'base']);
    await runGit(dir, ['switch', '-c', 'topic']);
    await write('Assets/Player.prefab', prefab('2'));
    await runGit(dir, ['commit', '-am', 'topic']);
    await runGit(dir, ['switch', 'main']);
    await write('Assets/Player.prefab', prefab('3'));
    await runGit(dir, ['commit', '-am', 'main']);
    await runGit(dir, ['merge', 'topic']).catch(() => undefined);
    const id = await t.open(dir);

    expect(failure(await t.api.branch.abortMerge({ session: id })).kind).toBe('needs-confirmation');
    unwrap(await confirmed(t.api, t.api.branch.abortMerge({ session: id })));
    const ran = (await recent(50)).some((e) => logLabel(e)[0] === 'merge' && logLabel(e)[1] === '--abort');
    expect(ran).toBe(true);
  });

  it('ヒエラルキーを返す。プロパティの表は含めない（DTO を小さく保つ）', async () => {
    const id = await openWithEdit();
    const view = await getView(id, 'Assets/Player.prefab', false);

    expect(view.format).toBe('yaml');
    expect(view.stageable).toBe(true);
    expect(view.refusal).toBeNull();
    expect(view.nodes.map((n) => n.name)).toEqual(['Player', 'Transform']);
    expect(view.changedNodeCount).toBe(1);
    // 表は入っていない
    expect(JSON.stringify(view)).not.toContain('m_LocalScale');
  });

  it('変更のある節までの経路に hasChangedDescendant が立つ（要件 7 の自動展開）', async () => {
    const id = await openWithEdit();
    const view = await getView(id, 'Assets/Player.prefab', false);
    expect(view.nodes[0]).toMatchObject({ name: 'Player', hasChangedDescendant: true });
    expect(view.nodes[1]).toMatchObject({ name: 'Transform', mark: 'changed' });
  });

  it('選んだノードの表と、ステージの座標を返す', async () => {
    const id = await openWithEdit();
    const detail = await getNode(id, 'Assets/Player.prefab', false, '101');
    expect(detail).not.toBeNull();

    const scale = detail?.rows.find((r) => r.key === 'm_LocalScale.x');
    expect(scale).toMatchObject({ state: 'changed', before: '1', after: '2.5' });
    expect(scale?.selection).not.toBeNull();

    // 変わっていない行にはボタンを出さない（要件 13）
    const same = detail?.rows.find((r) => r.key === 'm_LocalScale.y');
    expect(same?.state).toBe('same');
    expect(same?.selection).toBeNull();

    // ノード全体（「コンポーネントをステージ」）の座標も付く
    expect(detail?.selection).not.toBeNull();
  });

  it('同じ行に乗る変更の数を添える（押す前に分かるように）', async () => {
    await write('Assets/Player.prefab', prefab('1'));
    await runGit(dir, ['add', '-A']);
    await runGit(dir, ['commit', '-m', 'init']);
    // x と y の両方を変える。1 行なので片方だけは入れられない
    await write('Assets/Player.prefab', prefab('1').replace('{x: 1, y: 1, z: 1}', '{x: 2, y: 3, z: 1}'));
    const id = await t.open(dir);

    const detail = await getNode(id, 'Assets/Player.prefab', false, '101');
    const x = detail?.rows.find((r) => r.key === 'm_LocalScale.x');
    expect(x?.state).toBe('changed');
    expect(x?.alsoStages).toBe(1);
  });

  it('知らないノード id には null を返す', async () => {
    const id = await openWithEdit();
    expect(await getNode(id, 'Assets/Player.prefab', false, '999')).toBeNull();
  });

  it('.anim はドープシートの材料（時刻と印だけ）を返し、getKey でキー 1 つの表と座標を返す', async () => {
    const clip = (y: string): string =>
      [
        '%YAML 1.1',
        '%TAG !u! tag:unity3d.com,2011:',
        '--- !u!74 &7400000',
        'AnimationClip:',
        '  m_Name: Run',
        '  m_PositionCurves:',
        '  - curve:',
        '      serializedVersion: 2',
        '      m_Curve:',
        '      - serializedVersion: 3',
        '        time: 0',
        '        value: {x: 0, y: 0, z: 0}',
        '      - serializedVersion: 3',
        '        time: 0.5',
        '        value: {x: 0, y: ' + y + ', z: 0}',
        '      m_PreInfinity: 2',
        '    path: Root/Body',
        '  m_SampleRate: 30',
        '',
      ].join(LF);
    await write('Assets/Run.anim', clip('1'));
    await runGit(dir, ['add', '-A']);
    await runGit(dir, ['commit', '-m', 'init']);
    await write('Assets/Run.anim', clip('2'));
    const id = await t.open(dir);

    const view = await getView(id, 'Assets/Run.anim', false);
    expect(view.format).toBe('anim');
    expect(view.nodes).toHaveLength(0);
    expect(view.anim?.summary.sampleRate).toEqual({ before: '30', after: '30' });
    const curve = view.anim?.curves[0];
    expect(curve).toMatchObject({ kind: 'position', path: 'Root/Body', mark: 'changed', times: [0, 0.5], marks: 'sc' });

    const key = unwrap(
      await t.api.unity.getKey({ session: id, path: 'Assets/Run.anim', staged: false, curveId: curve?.id ?? '', key: 1 }),
    );
    expect(key?.time).toBe('0.5');
    expect(key?.rows.find((r) => r.key === 'value.y')).toMatchObject({ before: '1', after: '2', state: 'changed', selection: null });
    expect(key?.selection).not.toBeNull();
    // 変わっていないキーには座標を出さない。知らないキーは null
    const same = unwrap(
      await t.api.unity.getKey({ session: id, path: 'Assets/Run.anim', staged: false, curveId: curve?.id ?? '', key: 0 }),
    );
    expect(same?.selection).toBeNull();
    expect(
      unwrap(await t.api.unity.getKey({ session: id, path: 'Assets/Run.anim', staged: false, curveId: 'nope', key: 0 })),
    ).toBeNull();
  });

  it('.prefab / .unity / .anim 以外は not-prefab（エラーにはしない）', async () => {
    const id = await openWithEdit();
    const view = await getView(id, 'Assets/Script.cs', false);
    expect(view.format).toBe('not-prefab');
    expect(view.nodes).toHaveLength(0);
    expect(view.stageable).toBe(false);
  });

  it('バイナリシリアライズの .prefab は binary（展開できません）', async () => {
    await write('Assets/Bin.prefab', 'UnityFS' + String.fromCharCode(0) + 'binary');
    await runGit(dir, ['add', '-A']);
    await runGit(dir, ['commit', '-m', 'init']);
    await write('Assets/Bin.prefab', 'UnityFS' + String.fromCharCode(0) + 'changed');
    const id = await t.open(dir);

    const view = await getView(id, 'Assets/Bin.prefab', false);
    expect(view.format).toBe('binary');
    expect(view.stageable).toBe(false);
  });

  it('LFS のポインタも binary に倒す（中身がファイル本体ではない）', async () => {
    const pointer = [
      'version https://git-lfs.github.com/spec/v1',
      'oid sha256:0000000000000000000000000000000000000000000000000000000000000000',
      'size 12345',
      '',
    ].join(LF);
    await write('Assets/Lfs.prefab', pointer);
    await runGit(dir, ['add', '-A']);
    await runGit(dir, ['commit', '-m', 'init']);
    await write('Assets/Lfs.prefab', pointer.replace('12345', '99999'));
    const id = await t.open(dir);

    expect((await getView(id, 'Assets/Lfs.prefab', false)).format).toBe('binary');
  });

  it('新規ファイル（未追跡）は表示できるがステージはできない', async () => {
    await write('Assets/Keep.txt', 'x');
    await runGit(dir, ['add', '-A']);
    await runGit(dir, ['commit', '-m', 'init']);
    await write('Assets/New.prefab', prefab('1'));
    const id = await t.open(dir);

    const view = await getView(id, 'Assets/New.prefab', false);
    expect(view.format).toBe('yaml');
    // 全ノードが追加として見える
    expect(view.nodes.every((n) => n.mark === 'added')).toBe(true);
    // 未追跡の合成 diff からはパッチを作れない（A-5）
    expect(view.stageable).toBe(false);
    expect(view.refusal).toBe('synthesized');
  });

  it('索引を作るとスクリプト名が名前に入る（要件 11。git は 0 プロセス）', async () => {
    const guid = 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6';
    const withScript = (enabled: string): string =>
      [
        '%YAML 1.1',
        '%TAG !u! tag:unity3d.com,2011:',
        '--- !u!1 &100',
        'GameObject:',
        '  m_Component:',
        '  - component: {fileID: 102}',
        '  m_Name: Player',
        '--- !u!114 &102',
        'MonoBehaviour:',
        '  m_GameObject: {fileID: 100}',
        '  m_Enabled: ' + enabled,
        '  m_Script: {fileID: 11500000, guid: ' + guid + ', type: 3}',
        '',
      ].join(LF);

    await write('Assets/Player.prefab', withScript('1'));
    await write('Assets/Scripts/WeaponController.cs', 'class A {}' + LF);
    await write('Assets/Scripts/WeaponController.cs.meta', ['fileFormatVersion: 2', 'guid: ' + guid, ''].join(LF));
    await runGit(dir, ['add', '-A']);
    await runGit(dir, ['commit', '-m', 'init']);
    await write('Assets/Player.prefab', withScript('0'));
    const id = await t.open(dir);

    // 索引を作る前は guid の先頭 8 桁
    const before = await getView(id, 'Assets/Player.prefab', false);
    expect(before.nodes.map((n) => n.name)).toContain('MonoBehaviour (a1b2c3d4)');

    const indexed = unwrap(await t.api.unity.indexScripts({ session: id }));
    expect(indexed.resolved).toBe(1);

    // 索引の後はスクリプト名（ビューは作り直される）
    const after = await getView(id, 'Assets/Player.prefab', false);
    expect(after.nodes.map((n) => n.name)).toContain('WeaponController');
  });

  it('押すたびに走査し直す（後から足したスクリプトを拾えるように）', async () => {
    const id = await openWithEdit();
    unwrap(await t.api.unity.indexScripts({ session: id }));
    const first = (await recent(50)).filter((e) => logLabel(e)[0] === 'scan-meta').length;
    unwrap(await t.api.unity.indexScripts({ session: id }));
    const second = (await recent(50)).filter((e) => logLabel(e)[0] === 'scan-meta').length;
    expect(first).toBe(1);
    expect(second).toBe(2);
  });

  it('commit があれば、そのコミットと親を比べる（決定 38）。元のパスもリポジトリの中かを確かめる', async () => {
    const id = await openWithEdit();
    await runGit(dir, ['commit', '-am', 'second']);
    const oid = (await runGit(dir, ['rev-parse', 'HEAD'])).trim();
    const input = { session: id, path: 'Assets/Player.prefab', staged: false };
    const commit = { oid, origPath: null };

    const head = unwrap(await t.api.unity.getView({ ...input, commit }));
    expect(head).toMatchObject({ format: 'yaml', stageable: false, conflict: null });
    const node = unwrap(await t.api.unity.getNode({ ...input, commit, nodeId: '101' }));
    expect(node?.selection).toBeNull();
    expect(node?.rows.filter((r) => r.state === 'changed').map((r) => [r.before, r.after])).toEqual([['1', '2.5']]);

    const outside = await t.api.unity.getView({ ...input, commit: { oid, origPath: '../x.prefab' } });
    expect(failure(outside).kind).toBe('invalid-path');
    expect((await t.api.unity.getView({ ...input, commit: { oid: 'HEAD~1', origPath: null } })).ok).toBe(false);
  });

  it('リポジトリ外のパスは拒否する', async () => {
    const id = await openWithEdit();
    const outside = '..' + String.fromCharCode(47) + 'outside.prefab';
    expect(failure(await t.api.unity.getView({ session: id, path: outside, staged: false })).kind).toBe('invalid-path');
    expect(failure(await t.api.unity.getNode({ session: id, path: outside, staged: false, nodeId: '100' })).kind).toBe(
      'invalid-path',
    );
    expect(
      failure(await t.api.unity.getKey({ session: id, path: outside, staged: false, curveId: 'x', key: 0 })).kind,
    ).toBe('invalid-path');
  });

  it('知らないセッションは拒否する', async () => {
    expect(failure(await t.api.unity.getView({ session: 'nope', path: 'Assets/Player.prefab', staged: false })).kind).toBe(
      'no-session',
    );
  });

  it('#48 と diff が実行ログに残る（実行ログに出ない git を作らない）', async () => {
    const id = await openWithEdit();
    await getView(id, 'Assets/Player.prefab', false);
    const logged = (await recent(50)).map((e) => logLabel(e).join(' '));
    expect(logged.some((a) => a.startsWith('show '))).toBe(true);
    expect(logged.some((a) => a.startsWith('read-worktree '))).toBe(true);
  });

  /*
   * 対応表「複数プロセスを許可する例外」の実測。
   * 未ステージは #48（index）→ #18 の **2 プロセス**（新側は fs 読みで git 0）。
   * ステージ済みは #48（HEAD）→ #48（index）→ #19 の **3 プロセス**。
   * ここが増えていたら、表に書いていない git がどこかで走っている。
   */
  it('ファイルを選ぶときの git プロセス数が対応表どおり', async () => {
    const id = await openWithEdit();
    const before = (await recent(200)).length;

    await getView(id, 'Assets/Player.prefab', false);
    const all = await recent(200);
    const unstaged = all.slice(0, all.length - before).map((e) => logLabel(e)[0]);

    // read-worktree は git を起動しない（ログには出るがプロセスではない）
    expect(unstaged.filter((a) => a !== 'read-worktree')).toEqual(['diff', 'show']);
  });

  it('ステージ済みを選ぶと #48 が 2 回（旧＝HEAD・新＝index）', async () => {
    await write('Assets/Player.prefab', prefab('1'));
    await runGit(dir, ['add', '-A']);
    await runGit(dir, ['commit', '-m', 'init']);
    await write('Assets/Player.prefab', prefab('2.5'));
    await runGit(dir, ['add', 'Assets/Player.prefab']);
    const id = await t.open(dir);
    const before = (await recent(200)).length;

    await getView(id, 'Assets/Player.prefab', true);
    const all = await recent(200);
    const staged = all.slice(0, all.length - before).map((e) => logLabel(e)[0]);

    expect(staged.filter((a) => a === 'show')).toHaveLength(2);
    expect(staged.filter((a) => a === 'diff')).toHaveLength(1);
    expect(staged).not.toContain('read-worktree');
  });

  it('同じファイルを選び直しても git を増やさない（キャッシュが効く）', async () => {
    const id = await openWithEdit();
    await getView(id, 'Assets/Player.prefab', false);
    const after = (await recent(200)).length;

    await getView(id, 'Assets/Player.prefab', false);
    await getNode(id, 'Assets/Player.prefab', false, '101');
    expect(await recent(200)).toHaveLength(after);
  });
});
