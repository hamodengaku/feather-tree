import { describe, expect, it } from 'vitest';
import { CommandLog } from '@feathertree/base-core';
import type { GitRunEvent } from '@feathertree/git';
import { createGitObserver, type ObservedEnd } from '../src/diagnostics/gitObserver.js';

/*
 * 観測の口（diagnostics/gitObserver.ts）。git 層の spawn から届く開始・終了を、実行ログと通知に写す。
 * 実際の git を通した確かめは session.test.ts（実行ログの引数が実際の引数と一致する）にある。
 */
const META = { id: 22, kind: 'write', activity: 'state', label: ['fetch', 'origin'] } as const;
const ARGS = ['--no-pager', '-c', 'core.quotepath=false', 'fetch', '--progress', '--', 'origin'];

function start(runId: number): GitRunEvent {
  return { type: 'start', runId, meta: META, cwd: 'C:/repo', args: ARGS };
}

function end(runId: number, extra: Partial<Extract<GitRunEvent, { type: 'end' }>> = {}): GitRunEvent {
  return {
    type: 'end',
    runId,
    meta: META,
    cwd: 'C:/repo',
    args: ARGS,
    outcome: 'exited',
    exitCode: 0,
    benign: false,
    elapsedMs: 12,
    stderr: '',
    stdout: '',
    ...extra,
  };
}

describe('createGitObserver', () => {
  it('終了で実際の引数と見出しを記録し、開始と終了をそれぞれ通知する', () => {
    const commandLog = new CommandLog();
    const starts: (readonly string[])[] = [];
    const ends: ObservedEnd[] = [];
    const observe = createGitObserver({
      commandLog,
      scope: 's1',
      onStart: (_event, label) => starts.push(label),
      onEnd: (e) => ends.push(e),
    });

    observe(start(1));
    expect(starts).toEqual([['fetch', 'origin']]);
    expect(commandLog.size).toBe(0);

    observe(end(1, { stderr: 'From x\n' }));
    const [entry] = commandLog.recent(1);
    expect(entry).toMatchObject({ cwd: 'C:/repo', args: ARGS, label: ['fetch', 'origin'], exitCode: 0, elapsedMs: 12, scope: 's1' });
    // 成功の stderr は既定では残さない（セッションの実行ログは失敗のときだけ）
    expect(entry?.stderr).toBeUndefined();
    expect(ends.map((e) => e.runId)).toEqual([1]);
  });

  it('失敗・中止・タイムアウトは stderr を残す（前後の空白は落とす）', () => {
    const commandLog = new CommandLog();
    const observe = createGitObserver({ commandLog });
    observe(end(1, { exitCode: 128, stderr: '  fatal: boom\n' }));
    observe(end(2, { outcome: 'timeout', exitCode: -1, stderr: 'partial' }));
    expect(commandLog.recent(2).map((e) => [e.exitCode, e.stderr])).toEqual([
      [-1, 'partial'],
      [128, 'fatal: boom'],
    ]);
  });

  it('URL の資格情報は引数・見出し・stderr のすべてで伏せる', () => {
    const commandLog = new CommandLog();
    const starts: (readonly string[])[] = [];
    const observe = createGitObserver({ commandLog, onStart: (_e, label) => starts.push(label) });
    const url = 'https://user:TOKEN@host/repo.git';
    const meta = { id: 37, kind: 'write', activity: 'state', label: ['clone', url] } as const;
    const args = ['clone', '--progress', '--', url, 'D:/work/repo'];

    observe({ type: 'start', runId: 1, meta, cwd: 'D:/work', args });
    observe({
      type: 'end',
      runId: 1,
      meta,
      cwd: 'D:/work',
      args,
      outcome: 'exited',
      exitCode: 128,
      benign: false,
      elapsedMs: 1,
      stderr: `fatal: unable to access '${url}/': The requested URL returned error: 403`,
      stdout: '',
    });

    const [entry] = commandLog.recent(1);
    expect(JSON.stringify(entry)).not.toContain('TOKEN');
    expect(entry?.args).toContain('https://***@host/repo.git');
    expect(entry?.label).toEqual(['clone', 'https://***@host/repo.git']);
    expect(starts[0]).toEqual(['clone', 'https://***@host/repo.git']);
  });

  it('クローン向けの設定: 成功の stderr も残し、中止は決まった文で残す', () => {
    const commandLog = new CommandLog();
    const observe = createGitObserver({ commandLog, stderrOnSuccess: true, cancelledNote: '（利用者が中止）' });
    observe(end(1, { stderr: 'Receiving objects: 100%' }));
    observe(end(2, { outcome: 'cancelled', exitCode: -1, stderr: 'Receiving objects: 45%' }));
    expect(commandLog.recent(2).map((e) => e.stderr)).toEqual(['（利用者が中止）', 'Receiving objects: 100%']);
  });

  it('失敗の理由が stdout にしか無ければ、そちらを残す（merge / pull の競合）', () => {
    const commandLog = new CommandLog();
    createGitObserver({ commandLog })(
      end(1, { exitCode: 1, stderr: '', stdout: 'CONFLICT (content): Merge conflict in a.txt\nAutomatic merge failed\n' }),
    );
    expect(commandLog.recent(1)[0]?.stderr).toBe('CONFLICT (content): Merge conflict in a.txt\nAutomatic merge failed');
  });

  it('0 でない終了コードでも、答えの一部であるもの（benign）は失敗として残さない', () => {
    const commandLog = new CommandLog();
    createGitObserver({ commandLog })(
      end(1, { exitCode: 128, benign: true, stderr: "fatal: path 'new.txt' does not exist in 'HEAD'" }),
    );
    const [entry] = commandLog.recent(1);
    // 終了コードは実際の値のまま。失敗ではない印が付き、stderr は残さない
    expect(entry).toMatchObject({ exitCode: 128, benign: true });
    expect(entry?.stderr).toBeUndefined();
  });

  it('起動できなかった・時間切れで理由の文面が無ければ、そのことを 1 行で残す', () => {
    const commandLog = new CommandLog();
    const observe = createGitObserver({ commandLog });
    observe(end(1, { outcome: 'spawn-failed', exitCode: -1 }));
    observe(end(2, { outcome: 'timeout', exitCode: -1 }));
    expect(commandLog.recent(2).map((e) => e.stderr)).toEqual([
      '（応答が無いため打ち切りました）',
      '（git を起動できませんでした）',
    ]);
  });

  it('記述子を通らない実行（meta が null）は見出しの欄を持たない', () => {
    const commandLog = new CommandLog();
    createGitObserver({ commandLog })(end(1, { meta: null }));
    expect(commandLog.recent(1)[0]?.label).toBeUndefined();
  });
});
