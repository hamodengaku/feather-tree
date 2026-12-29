import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createRepo, GIT_PATH, logLabel, runGit, type TestRepo } from '@feathertree/testkit';
import {
  CommandLog,
  DEFAULT_SETTINGS,
  SessionManager,
  SessionOperations,
  localDocuments,
  type RepositorySession,
} from '../src/index.js';

/*
 * `.anim` を Unity モードで見せる（決定 32 の 2026-11-26 追記）。実 git で確かめる。
 *
 * 見るもの:
 *   - 打つ git は Prefab と同じ（#48 と作業ツリーの直接読み、#18 の diff）
 *   - 「1 キーだけステージ」で、狙ったキーと、同じ時刻のエディタ用カーブのキーだけが index に入る
 *   - 変わっていないキーには座標を出さない
 *   - 未マージの .anim は案内だけ（git を打たない）
 */

const LF = String.fromCharCode(10);

/** 小分けを継ぎ足して、ビュー全体を読む。 */
async function loadView(session: RepositorySession, path: string, staged = false) {
  const handle = await session.getUnityView(path, staged);
  const pages = await Promise.all(Array.from({ length: handle.head.pages }, (_, i) => handle.page(i)));
  return { handle, ...handle.head, nodes: pages.flatMap((p) => p.nodes), curves: pages.flatMap((p) => p.curves) };
}
type View = Awaited<ReturnType<typeof loadView>>;

function anim(y05: string, y1: string, editor05: string): string {
  const key = (t: string, y: string): string[] => [
    '      - serializedVersion: 3',
    '        time: ' + t,
    '        value: {x: 0, y: ' + y + ', z: 0}',
    '        inSlope: {x: 0, y: 0, z: 0}',
    '        outSlope: {x: 0, y: 0, z: 0}',
    '        tangentMode: 0',
  ];
  const floatKey = (t: string, v: string): string[] => [
    '      - serializedVersion: 3',
    '        time: ' + t,
    '        value: ' + v,
    '        inSlope: 0',
    '        outSlope: 0',
    '        tangentMode: 136',
  ];
  return [
    '%YAML 1.1',
    '%TAG !u! tag:unity3d.com,2011:',
    '--- !u!74 &7400000',
    'AnimationClip:',
    '  m_Name: Run',
    '  m_PositionCurves:',
    '  - curve:',
    '      serializedVersion: 2',
    '      m_Curve:',
    ...key('0', '0'),
    ...key('0.5', y05),
    ...key('1', y1),
    '      m_PreInfinity: 2',
    '      m_PostInfinity: 2',
    '    path: Root/Body',
    '  m_SampleRate: 30',
    '  m_AnimationClipSettings:',
    '    m_StartTime: 0',
    '    m_StopTime: 1',
    '    m_LoopTime: 1',
    '  m_EditorCurves:',
    '  - curve:',
    '      serializedVersion: 2',
    '      m_Curve:',
    ...floatKey('0', '0'),
    ...floatKey('0.5', editor05),
    ...floatKey('1', '0'),
    '      m_PreInfinity: 2',
    '      m_PostInfinity: 2',
    '    attribute: m_LocalPosition.y',
    '    path: Root/Body',
    '    classID: 4',
    '    script: {fileID: 0}',
    '  m_Events: []',
    '',
  ].join(LF);
}

describe('.anim の Unity モード（決定 32 の 2026-11-26 追記）', () => {
  let repo: TestRepo;
  let dir: string;
  let log: CommandLog;
  let manager: SessionManager;

  beforeEach(async () => {
    repo = await createRepo({ suite: 'core-unity-anim-tests' });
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

  async function commitThenEdit(base: string, edited: string): Promise<void> {
    await writeFile(join(dir, 'Run.anim'), base);
    await runGit(dir, ['add', '-A']);
    await runGit(dir, ['commit', '-m', 'init']);
    await writeFile(join(dir, 'Run.anim'), edited);
  }

  function keyIndex(view: View, time: number): number {
    return view.curves.find((c) => c.kind === 'position')?.times.indexOf(time) ?? -1;
  }

  function positionId(view: View): string {
    return view.curves.find((c) => c.kind === 'position')?.id ?? '';
  }

  it('ドープシートの材料を組み、打つ git は Prefab と同じ', async () => {
    await commitThenEdit(anim('1', '0', '1'), anim('2', '0', '2'));
    const session = await manager.open(dir);

    const before = log.size;
    const view = await loadView(session, 'Run.anim');
    const args = log.recent(log.size - before).reverse().map((e) => logLabel(e)[0] ?? '');
    expect(args).toEqual(['show', 'read-worktree', 'diff']);

    expect(view.format).toBe('anim');
    expect(view.nodes).toEqual([]);
    expect(view.stageable).toBe(true);
    const position = view.curves.find((c) => c.kind === 'position');
    expect(position?.marks).toBe('scs');
    // エディタ用の複製は一覧に出さない
    expect(view.curves.map((c) => c.kind)).toEqual(['position']);
  });

  it('1 キーだけステージすると、そのキーと同じ時刻のエディタ用カーブのキーだけが index に入る', async () => {
    await commitThenEdit(anim('1', '0', '1'), anim('2', '5', '2'));
    const session = await manager.open(dir);
    const ops = new SessionOperations(session);

    const view = await loadView(session, 'Run.anim');
    const detail = await view.handle.key(positionId(view), keyIndex(view, 0.5));
    expect(detail?.rows.find((r) => r.key === 'value.y')).toMatchObject({ before: '1', after: '2', state: 'changed' });
    expect(detail?.alsoStages).toBe(1);
    const selection = detail?.selection ?? null;
    expect(selection).not.toBeNull();
    if (selection === null) throw new Error('no selection');

    await ops.stageHunks('Run.anim', selection);

    const staged = await runGit(dir, ['diff', '--cached', '--', 'Run.anim']);
    const changed = staged.split(LF).filter((l) => (l.startsWith('+') || l.startsWith('-')) && !l.startsWith('+++') && !l.startsWith('---'));
    expect(changed).toEqual([
      '-        value: {x: 0, y: 1, z: 0}',
      '+        value: {x: 0, y: 2, z: 0}',
      '-        value: 1',
      '+        value: 2',
    ]);
    // 時刻 1 のキー（y: 5）はまだ作業ツリーにだけある
    const rest = await runGit(dir, ['diff', '--', 'Run.anim']);
    expect(rest).toContain('+        value: {x: 0, y: 5, z: 0}');
  });

  it('変わっていないキーには座標を出さない', async () => {
    await commitThenEdit(anim('1', '0', '1'), anim('2', '0', '2'));
    const session = await manager.open(dir);
    const view = await loadView(session, 'Run.anim');
    const detail = await view.handle.key(positionId(view), keyIndex(view, 0));
    expect(detail?.rows.length).toBeGreaterThan(0);
    expect(detail?.selection).toBeNull();
  });

  it('未マージの .anim は案内だけ（git を打たない）', async () => {
    await writeFile(join(dir, 'Run.anim'), anim('1', '0', '1'));
    await runGit(dir, ['add', '-A']);
    await runGit(dir, ['commit', '-m', 'base']);
    await runGit(dir, ['switch', '-c', 'topic']);
    await writeFile(join(dir, 'Run.anim'), anim('2', '0', '1'));
    await runGit(dir, ['commit', '-am', 'topic']);
    await runGit(dir, ['switch', 'main']);
    await writeFile(join(dir, 'Run.anim'), anim('3', '0', '1'));
    await runGit(dir, ['commit', '-am', 'main']);
    await runGit(dir, ['merge', 'topic']).catch(() => undefined);

    const session = await manager.open(dir);
    await session.refreshStatus();
    const before = log.size;
    const view = await loadView(session, 'Run.anim');
    expect(log.size).toBe(before);
    expect(view.format).toBe('anim');
    expect(view.anim).toBeNull();
    expect(view.refusal).toBe('conflict');
    expect(view.conflict).toBeNull();
  });
});
