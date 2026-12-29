import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createRepo, GIT_PATH, logLabel, runGit, type TestRepo } from '@feathertree/testkit';
import {
  CommandLog,
  ConflictUnsupportedError,
  DEFAULT_SETTINGS,
  SessionManager,
  SessionOperations,
  StaleDiffError,
  assertConflictTarget,
  type RepositorySession,
  localDocuments,
  type UnityHandle,
} from '../src/index.js';

/*
 * Unity モードの未マージ表示（Phase 12 M8）。実 git でマージを衝突させて確かめる。
 *
 * 見るもの:
 *   - 旧 = 自分側（:2:）・新 = 相手側（:3:）で比べる。作業ツリーのマーカーを読み込まない
 *   - 打つ git は #48 だけ（自分側・相手側・共通祖先。結合 diff の #18 は打たない）
 *   - GameObject 単位の書き出し: 選び残しは書かない、作業ツリーが動いていたら書かない、index は触らない
 *   - #51（マージをキャンセル）
 *   - ステージ不可（refusal: conflict）で、表の行に座標が付かない
 *   - 削除との衝突は欠けた側を absent にする
 *   - index には触れない（未マージのまま）
 */

const LF = String.fromCharCode(10);

/** 小分けを継ぎ足して、ビュー全体を読む。 */
async function loadView(session: RepositorySession, path: string, staged = false) {
  const handle = await session.getUnityView(path, staged);
  const pages = await Promise.all(Array.from({ length: handle.head.pages }, (_, i) => handle.page(i)));
  return { handle, ...handle.head, nodes: pages.flatMap((p) => p.nodes), curves: pages.flatMap((p) => p.curves) };
}

/** GameObject + Transform の Prefab。名前と拡大率を差し替えて「編集」を作る。 */
function prefab(name: string, scale: string): string {
  return [
    '%YAML 1.1',
    '%TAG !u! tag:unity3d.com,2011:',
    '--- !u!1 &100',
    'GameObject:',
    '  m_Component:',
    '  - component: {fileID: 101}',
    '  m_Name: ' + name,
    '  m_IsActive: 1',
    '--- !u!4 &101',
    'Transform:',
    '  m_GameObject: {fileID: 100}',
    '  m_LocalPosition: {x: 0, y: 0, z: 0}',
    '  m_LocalScale: {x: ' + scale + ', y: 1, z: 1}',
    '  m_Children: []',
    '  m_Father: {fileID: 0}',
    '',
  ].join(LF);
}

describe('Unity モードの未マージ表示（決定 32 / M8）', () => {
  let repo: TestRepo;
  let dir: string;
  let log: CommandLog;
  let manager: SessionManager;

  beforeEach(async () => {
    repo = await createRepo({ suite: 'core-unity-conflict-tests' });
    dir = repo.dir;
    log = new CommandLog();
    manager = new SessionManager({
      gitPath: GIT_PATH,
      tempDir: join(dir, '.ft-tmp'),
      commandLog: log,
      settings: () => DEFAULT_SETTINGS,
      openDocument: localDocuments,
    });
  });

  afterEach(async () => {
    await repo.cleanup();
  });

  /** base → topic（相手側）と main（自分側）で書き換えて、マージで衝突させる。null はその側で削除。 */
  async function conflict(rel: string, base: string, theirs: string | null, ours: string | null): Promise<void> {
    await writeFile(join(dir, rel), base);
    await runGit(dir, ['add', '-A']);
    await runGit(dir, ['commit', '-m', 'base']);
    await runGit(dir, ['switch', '-c', 'topic']);
    if (theirs === null) await runGit(dir, ['rm', '-q', rel]);
    else await writeFile(join(dir, rel), theirs);
    await runGit(dir, ['commit', '-am', 'topic']);
    await runGit(dir, ['switch', 'main']);
    if (ours === null) await runGit(dir, ['rm', '-q', rel]);
    else await writeFile(join(dir, rel), ours);
    await runGit(dir, ['commit', '-am', 'main']);
    await runGit(dir, ['merge', 'topic']).catch(() => undefined);
  }

  async function logged<T>(f: () => Promise<T>): Promise<{ value: T; args: string[] }> {
    const before = log.size;
    const value = await f();
    const count = log.size - before;
    const added = count === 0 ? [] : log.recent(count).reverse();
    return { value, args: added.map((e) => logLabel(e)[0] ?? '') };
  }

  /** main の窓口と同じ順で書き出す: 共通の門 → （確認）→ 骨格。思わぬ確認は落とす。 */
  async function resolve(
    session: RepositorySession,
    { handle: view }: { readonly handle: UnityHandle },
    choices: ReadonlyMap<string, 'ours' | 'theirs'>,
    confirm: (action: string) => void = (action) => {
      throw new Error('思わぬ確認: ' + action);
    },
  ): Promise<void> {
    const target = await assertConflictTarget(session, view.path);
    await session.resolveUnityConflict(target, view, choices, { confirm });
  }

  async function unmerged(session: RepositorySession, path: string): Promise<boolean> {
    await session.refreshStatus();
    return session.snapshot?.entries.find((e) => e.path === path)?.kind === 'unmerged';
  }

  it('自分側と相手側を比べ、#48 だけを打ち、ステージは不可', async () => {
    await conflict('P.prefab', prefab('Player', '1'), prefab('Hero', '2'), prefab('Avatar', '3'));
    const session = await manager.open(dir);
    expect(await unmerged(session, 'P.prefab')).toBe(true);

    const { value: view, args } = await logged(() => loadView(session, 'P.prefab'));
    expect(args).toEqual(['show', 'show', 'read-worktree', 'show']);
    expect(view.format).toBe('yaml');
    expect(view.stageable).toBe(false);
    expect(view.refusal).toBe('conflict');
    expect(view.conflict).toMatchObject({ ours: 'present', theirs: 'present', worktreeHasMarkers: true, worktree: 'markers' });
    // GameObject と Transform の両方を両側が変えた → GameObject（100）だけが選ぶ単位
    expect(view.conflict?.units).toEqual(['100']);

    // マーカー入りの作業ツリーではなく、両側の YAML から組んでいる（追加だけにならない）
    expect(view.nodes.map((n) => n.id)).toEqual(['100', '101']);
    const go = (await view.handle.node('100'))?.rows ?? [];
    const name = go.find((r) => r.row.key === 'm_Name');
    expect(name?.row.before).toBe('Avatar');
    expect(name?.row.after).toBe('Hero');
    expect(go.every((r) => r.selection === null)).toBe(true);

    const scale = (await view.handle.node('101'))?.rows.find((r) => r.row.key === 'm_LocalScale.x');
    expect([scale?.row.before, scale?.row.after]).toEqual(['3', '2']);

    // index には触れていない
    expect(await unmerged(session, 'P.prefab')).toBe(true);
  });

  it('相手側で削除された衝突は、相手側を absent にして全ノード削除として見せる', async () => {
    await conflict('P.prefab', prefab('Player', '1'), null, prefab('Avatar', '3'));
    const session = await manager.open(dir);
    expect(await unmerged(session, 'P.prefab')).toBe(true);

    const view = await loadView(session, 'P.prefab');
    expect(view.conflict).toMatchObject({ ours: 'present', theirs: 'absent', worktreeHasMarkers: false });
    // 片側で削除された衝突は GameObject 単位では解消できない
    expect(view.conflict?.resolvable).toBe(false);
    expect(view.refusal).toBe('conflict');
    expect(view.nodes.every((n) => n.mark === 'removed')).toBe(true);
  });

  it('作業ツリーのマーカーを解消した後も、ステージするまでは自分側と相手側を見せる', async () => {
    await conflict('P.prefab', prefab('Player', '1'), prefab('Hero', '2'), prefab('Avatar', '3'));
    await writeFile(join(dir, 'P.prefab'), prefab('Hero', '2'));
    const session = await manager.open(dir);

    const view = await loadView(session, 'P.prefab');
    expect(view.conflict?.worktreeHasMarkers).toBe(false);
    const rows = (await view.handle.node('100'))?.rows;
    expect(rows?.find((r) => r.row.key === 'm_Name')?.row.before).toBe('Avatar');
  });

  it('書き出し: 選んだ側で組み立てて作業ツリーへ書き、index は未マージのまま', async () => {
    await conflict('P.prefab', prefab('Player', '1'), prefab('Hero', '2'), prefab('Avatar', '3'));
    const session = await manager.open(dir);
    const view = await loadView(session, 'P.prefab');

    const { args } = await logged(() => resolve(session, view,new Map([['100', 'theirs']])));
    // 読み直し（指紋の照合）と書き込みだけ。git は 0 プロセス
    expect(args).toEqual(['read-worktree', 'write-conflict']);
    const written = await readFile(join(dir, 'P.prefab'), 'utf8');
    expect(written).toBe(prefab('Hero', '2'));
    expect(await unmerged(session, 'P.prefab')).toBe(true);

    // 書いた後はビューを作り直し、作業ツリーは「相手側と同じ」になる。前回の書き出しとして覚えている
    const again = await loadView(session, 'P.prefab');
    expect(again.conflict?.worktree).toBe('theirs');
    expect(session.conflictWrites.isOwn('P.prefab', again.conflict?.fingerprint ?? '')).toBe(true);
  });

  it('上書きの確認: 手で編集した作業ツリーには確認を求め、前回の自分の書き出しなら求めない', async () => {
    await conflict('P.prefab', prefab('Player', '1'), prefab('Hero', '2'), prefab('Avatar', '3'));
    await writeFile(join(dir, 'P.prefab'), prefab('ByHand', '9'));
    const session = await manager.open(dir);
    const edited = await loadView(session, 'P.prefab');
    expect(edited.conflict?.worktree).toBe('neither');
    const asked: string[] = [];
    await resolve(session, edited, new Map([['100', 'ours']]), (action) => asked.push(action));
    expect(asked).toEqual(['overwrite-conflict-worktree']);

    // 書いたもの（自分側と同じ）からもう一度書くときは確認しない
    const mine = await loadView(session, 'P.prefab');
    expect(mine.conflict?.worktree).toBe('ours');
    await resolve(session, mine, new Map([['100', 'theirs']]));
  });

  it('書き出し: 選び残しがあれば何も書かない', async () => {
    await conflict('P.prefab', prefab('Player', '1'), prefab('Hero', '2'), prefab('Avatar', '3'));
    const session = await manager.open(dir);
    const view = await loadView(session, 'P.prefab');
    const before = await readFile(join(dir, 'P.prefab'), 'utf8');

    await expect(resolve(session, view,new Map())).rejects.toBeInstanceOf(ConflictUnsupportedError);
    expect(await readFile(join(dir, 'P.prefab'), 'utf8')).toBe(before);
  });

  it('書き出し: ビューを作った後に作業ツリーが動いていたら書かない', async () => {
    await conflict('P.prefab', prefab('Player', '1'), prefab('Hero', '2'), prefab('Avatar', '3'));
    const session = await manager.open(dir);
    const view = await loadView(session, 'P.prefab');
    await writeFile(join(dir, 'P.prefab'), prefab('Edited', '5'));

    await expect(resolve(session, view,new Map([['100', 'ours']]))).rejects.toBeInstanceOf(StaleDiffError);
    expect(await readFile(join(dir, 'P.prefab'), 'utf8')).toBe(prefab('Edited', '5'));
  });

  it('マージをキャンセル（#51）: 確認が要り、マージ前に戻る', async () => {
    await conflict('P.prefab', prefab('Player', '1'), prefab('Hero', '2'), prefab('Avatar', '3'));
    const session = await manager.open(dir);
    expect(SessionOperations.confirmationFor('abortMerge')).toBe('abort-merge');

    await new SessionOperations(session).abortMerge();
    expect(await unmerged(session, 'P.prefab')).toBe(false);
    expect(await readFile(join(dir, 'P.prefab'), 'utf8')).toBe(prefab('Avatar', '3'));
  });

  it('マージをキャンセル（#51）: マージ中でなければ git が断る', async () => {
    await writeFile(join(dir, 'P.prefab'), prefab('Player', '1'));
    await runGit(dir, ['add', '-A']);
    await runGit(dir, ['commit', '-m', 'base']);
    const session = await manager.open(dir);
    await expect(new SessionOperations(session).abortMerge()).rejects.toThrow();
  });
});
