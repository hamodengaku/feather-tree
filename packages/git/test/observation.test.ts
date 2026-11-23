import { describe, expect, it } from 'vitest';
import {
  GitCancelledError,
  GitNotFoundError,
  GitTimeoutError,
  runGitText,
  type GitCommand,
  type GitRunEvent,
} from '../src/index.js';
import { buildGitEnv } from '../src/execution/gitEnvironment.js';

/*
 * 実行器（spawnGit.ts）の観測の口と stderr の保持の検証（docs/08-refactor-plan.md 4.8）。
 *
 * 失敗・中止・タイムアウト・大量の stderr を git で確実に起こすのは難しいので、
 * **git の代わりに node を起動する**（実行器は gitPath を起動するだけで、中身が git かは問わない）。
 */
const NODE = process.execPath;
const CWD = import.meta.dirname;

function nodeCommand(script: string, extra: Partial<GitCommand> = {}): GitCommand {
  return { gitPath: NODE, cwd: CWD, args: ['-e', script], ...extra };
}

function recorder(): { events: GitRunEvent[]; observe: (e: GitRunEvent) => void } {
  const events: GitRunEvent[] = [];
  return { events, observe: (e) => events.push(e) };
}

const META = { id: 2, kind: 'read', activity: 'state', label: ['status'] } as const;

describe('観測の口', () => {
  it('実際に渡した引数そのもの（前置を含む完全な列）と meta が、開始と終了の両方に届く', async () => {
    const { events, observe } = recorder();
    const cmd = nodeCommand('process.exit(0)', { observe, meta: META });
    await runGitText(cmd);

    expect(events.map((e) => e.type)).toEqual(['start', 'end']);
    for (const event of events) {
      expect(event.args).toEqual(['-e', 'process.exit(0)']);
      expect(event.meta).toEqual(META);
      expect(event.cwd).toBe(CWD);
    }
    const [start, end] = events;
    expect(start?.runId).toBe(end?.runId);
    expect(end).toMatchObject({ type: 'end', outcome: 'exited', exitCode: 0 });
  });

  it('終了コードが 0 でなくても終了が届き、stderr が載る', async () => {
    const { events, observe } = recorder();
    const { exit } = await runGitText(nodeCommand("process.stderr.write('fatal: boom'); process.exit(3)", { observe }));

    expect(exit.code).toBe(3);
    expect(events.map((e) => e.type)).toEqual(['start', 'end']);
    expect(events[1]).toMatchObject({ outcome: 'exited', exitCode: 3, stderr: 'fatal: boom', meta: null });
  });

  it('中止でも終了が届く（outcome は cancelled、終了コードは -1）', async () => {
    const { events, observe } = recorder();
    const controller = new AbortController();
    const promise = runGitText(nodeCommand('setTimeout(() => {}, 20000)', { observe }), controller.signal);
    controller.abort();

    await expect(promise).rejects.toBeInstanceOf(GitCancelledError);
    expect(events.map((e) => e.type)).toEqual(['start', 'end']);
    expect(events[1]).toMatchObject({ outcome: 'cancelled', exitCode: -1 });
  });

  it('タイムアウトでも終了が届く（outcome は timeout）', async () => {
    const { events, observe } = recorder();
    const promise = runGitText(nodeCommand('setTimeout(() => {}, 20000)', { observe, timeoutMs: 200 }));

    await expect(promise).rejects.toBeInstanceOf(GitTimeoutError);
    expect(events.map((e) => e.type)).toEqual(['start', 'end']);
    expect(events[1]).toMatchObject({ outcome: 'timeout', exitCode: -1 });
  });

  it('起動できなくても終了が届く（outcome は spawn-failed）', async () => {
    const { events, observe } = recorder();
    const promise = runGitText({ gitPath: 'no-such-git-binary-xyz', cwd: CWD, args: ['--version'], observe });

    await expect(promise).rejects.toBeInstanceOf(GitNotFoundError);
    expect(events.map((e) => e.type)).toEqual(['start', 'end']);
    expect(events[1]).toMatchObject({ outcome: 'spawn-failed', exitCode: -1 });
  });

  it('失敗したときは stdout の先頭も届く（理由が stdout にしか出ないコマンドのため）', async () => {
    const { events, observe } = recorder();
    await runGitText(nodeCommand("process.stdout.write('CONFLICT (content): a.txt'); process.exit(1)", { observe }));
    expect(events[1]).toMatchObject({ outcome: 'exited', exitCode: 1, stdout: 'CONFLICT (content): a.txt', benign: false });
  });

  it('成功した実行の stdout は観測に載せない（本文を二重に持たない）', async () => {
    const { events, observe } = recorder();
    const { stdout } = await runGitText(nodeCommand("process.stdout.write('body')", { observe }));
    expect(stdout).toBe('body');
    expect(events[1]).toMatchObject({ exitCode: 0, stdout: '' });
  });

  it('失敗時の stdout がバイナリなら載せない', async () => {
    const { events, observe } = recorder();
    await runGitText(nodeCommand('process.stdout.write(Buffer.from([0x50, 0x4b, 0x00, 0x01])); process.exit(1)', { observe }));
    expect(events[1]).toMatchObject({ exitCode: 1, stdout: '' });
  });

  it('0 でない終了コードが「失敗ではない答え」かどうかを、記述子の判定で伝える', async () => {
    const { events, observe } = recorder();
    const benignExit = (code: number, stderr: string): boolean => code === 1 && stderr.includes('no match');
    await runGitText(nodeCommand("process.stderr.write('no match'); process.exit(1)", { observe, benignExit }));
    await runGitText(nodeCommand("process.stderr.write('fatal: boom'); process.exit(1)", { observe, benignExit }));
    await runGitText(nodeCommand('process.exit(0)', { observe, benignExit }));

    const ends = events.filter((e) => e.type === 'end');
    expect(ends.map((e) => e.benign)).toEqual([true, false, false]);
    // 失敗ではない実行は、stdout も載せない
    expect(ends[0]).toMatchObject({ exitCode: 1, stdout: '' });
  });

  it('観測の口が投げても git の実行は壊れない', async () => {
    const observe = (): void => {
      throw new Error('記録の不具合');
    };
    const { exit } = await runGitText(nodeCommand('process.exit(0)', { observe }));
    expect(exit.code).toBe(0);
  });
});

describe('stderr の保持', () => {
  it('上限（先頭 32KB + 末尾 32KB）を超えたら、先頭と末尾を残して途中を捨てる', async () => {
    // 先頭に HEAD、途中に 200KB の進捗、最後に失敗の理由
    const script =
      "process.stderr.write('HEAD-MARK\\n' + 'x'.repeat(200 * 1024) + '\\nfatal: the real reason');" +
      'process.exitCode = 128;';
    const { exit } = await runGitText(nodeCommand(script));

    expect(exit.code).toBe(128);
    expect(exit.stderr.startsWith('HEAD-MARK')).toBe(true);
    expect(exit.stderr.endsWith('fatal: the real reason')).toBe(true);
    expect(exit.stderr).toContain('途中の出力を省略');
    // 残すのは 64KB と省略の印だけ
    expect(exit.stderr.length).toBeLessThan(64 * 1024 + 100);
  });

  it('上限以内なら全部を残し、省略の印を入れない', async () => {
    const { exit } = await runGitText(nodeCommand("process.stderr.write('a'.repeat(40 * 1024) + 'END')"));
    expect(exit.stderr).toBe('a'.repeat(40 * 1024) + 'END');
  });
});

describe('buildGitEnv', () => {
  it('メッセージの言語を英語に固定する（LC_MESSAGES=C / LANGUAGE=en）', () => {
    const env = buildGitEnv({ LANG: 'ja_JP.UTF-8', LC_MESSAGES: 'ja_JP.UTF-8', LANGUAGE: 'ja' });
    expect(env.LC_MESSAGES).toBe('C');
    expect(env.LANGUAGE).toBe('en');
    // 文字の区分には触れない
    expect(env.LANG).toBe('ja_JP.UTF-8');
  });

  it('利用者の LC_ALL があっても上書きしない（LC_ALL 自体は触らない）', () => {
    expect(buildGitEnv({ LC_ALL: 'ja_JP.UTF-8' }).LC_ALL).toBe('ja_JP.UTF-8');
    expect('LC_ALL' in buildGitEnv({})).toBe(false);
  });

  it('コマンド固有の env でも固定値は上書きできない', () => {
    const env = buildGitEnv({}, { LANGUAGE: 'ja', GIT_TERMINAL_PROMPT: '1', GIT_LFS_SKIP_SMUDGE: '1' });
    expect(env.LANGUAGE).toBe('en');
    expect(env.GIT_TERMINAL_PROMPT).toBe('0');
    expect(env.GIT_LFS_SKIP_SMUDGE).toBe('1');
  });
});
