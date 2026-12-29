import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { GitCancelledError, runningGitCount } from '@feathertree/git';
import { createRepo, GIT_PATH, runGit, type TestRepo } from '@feathertree/testkit';
import {
  assertConflictTarget,
  CommandLog,
  DEFAULT_SETTINGS,
  localDocuments,
  SessionManager,
  type OpenDocumentPort,
} from '../src/index.js';

/*
 * Unity のビューの受け渡し（決定 36）。中身の正しさは unityAnim / unityConflict / unityStage で見るので、
 * ここで見るのは、いつ読み・いつ止め・いつ手放すか。
 */

const LF = String.fromCharCode(10);

/** GameObject を `count` 個並べた Prefab。 */
function prefab(count: number, name = 'Item'): string {
  const out = ['%YAML 1.1', '%TAG !u! tag:unity3d.com,2011:'];
  for (let i = 1; i <= count; i += 1) {
    out.push(`--- !u!1 &${String(i)}`, 'GameObject:', `  m_Name: ${name}${String(i)}`);
  }
  return [...out, ''].join(LF);
}

describe('Unity のビューの受け渡し（決定 36）', () => {
  let repo: TestRepo;
  let manager: SessionManager;
  /** 立てた作業スレッドの数と、まだ止めていない数。 */
  let opened: number;
  let alive: number;

  const counted: OpenDocumentPort = () => {
    const port = localDocuments();
    opened += 1;
    alive += 1;
    let stopped = false;
    return {
      ...port,
      terminate: () => {
        if (!stopped) alive -= 1;
        stopped = true;
        return port.terminate();
      },
    };
  };

  beforeEach(async () => {
    opened = 0;
    alive = 0;
    repo = await createRepo({ suite: 'core-unity-view-tests' });
    manager = new SessionManager({
      gitPath: GIT_PATH,
      tempDir: join(repo.dir, '.ft-tmp'),
      commandLog: new CommandLog(),
      settings: () => DEFAULT_SETTINGS,
      openDocument: counted,
    });
    await repo.write('a.prefab', prefab(9000));
    await repo.write('b.prefab', prefab(2));
    await repo.run('add', '-A');
    await repo.run('commit', '-m', 'first');
    await repo.write('a.prefab', prefab(9001));
    await repo.write('b.prefab', prefab(3));
  });

  afterEach(async () => {
    await repo.cleanup();
  });

  it('ヒエラルキーを小分けに返し、継ぎ足すと順番どおり全体になる', async () => {
    const session = await manager.open(repo.dir);
    const view = await session.getUnityView('a.prefab', false);
    expect(view.head.pages).toBe(3);
    const pages = await Promise.all([0, 1, 2].map((i) => view.page(i)));
    expect(pages.map((p) => p.nodes.length)).toEqual([4000, 4000, 1001]);
    expect(pages.flatMap((p) => p.nodes).map((n) => n.id)).toEqual(Array.from({ length: 9001 }, (_, i) => String(i + 1)));
    expect((await view.page(99)).nodes).toEqual([]);
  });

  it('同じものを同時に求めても 1 回しか読まない', async () => {
    const session = await manager.open(repo.dir);
    const [a, b] = await Promise.all([session.getUnityView('b.prefab', false), session.getUnityView('b.prefab', false)]);
    expect(a).toBe(b);
    expect(opened).toBe(1);
  });

  it('別のファイルを求めると、前の読み取りを git と作業スレッドごと止める', async () => {
    const session = await manager.open(repo.dir);
    const first = expect(session.getUnityView('a.prefab', false)).rejects.toBeInstanceOf(GitCancelledError);
    const second = await session.getUnityView('b.prefab', false);
    await first;
    expect(second.head.changedNodeCount).toBe(1);
    expect(session.unityViewById(second.id)).toBe(second);
    expect(alive).toBe(1);
    expect(runningGitCount()).toBe(0);
  });

  it('手放す・作業ツリーの世代が進む・タブを閉じると、作業スレッドが残らない', async () => {
    const session = await manager.open(repo.dir);
    const view = await session.getUnityView('b.prefab', false);
    session.releaseUnityView();
    expect(alive).toBe(0);
    expect(session.unityViewById(view.id)).toBeNull();

    await session.getUnityView('b.prefab', false);
    await session.refreshStatus();
    expect(alive).toBe(0);

    await session.getUnityView('b.prefab', false);
    manager.close(session.id);
    expect(alive).toBe(0);
  });

  it('展開できないファイルでは、作業スレッドを持ち続けない', async () => {
    await repo.write('b.prefab', 'テキスト');
    const session = await manager.open(repo.dir);
    const view = await session.getUnityView('b.prefab', false);
    expect(view.head.format).toBe('binary');
    expect(await view.node('1')).toBeNull();
    expect(alive).toBe(0);
  });

  it('採用を書き出している間に手放されても、最後まで書く', async () => {
    const path = join(repo.dir, 'c.prefab');
    const commit = async (name: string): Promise<void> => {
      await writeFile(path, prefab(1, name));
      await runGit(repo.dir, ['add', 'c.prefab']);
      await runGit(repo.dir, ['commit', '-m', name]);
    };
    await commit('Base');
    await runGit(repo.dir, ['switch', '-c', 'topic']);
    await commit('Theirs');
    await runGit(repo.dir, ['switch', 'main']);
    await commit('Ours');
    await runGit(repo.dir, ['merge', 'topic']).catch(() => undefined);

    const session = await manager.open(repo.dir);
    const view = await session.getUnityView('c.prefab', false);
    const target = await assertConflictTarget(session, 'c.prefab');
    const writing = session.resolveUnityConflict(target, view, new Map([['1', 'theirs']]));
    session.releaseUnityView();
    await writing;
    expect(await readFile(path, 'utf8')).toBe(prefab(1, 'Theirs'));
    expect(alive).toBe(0);
  });
});
