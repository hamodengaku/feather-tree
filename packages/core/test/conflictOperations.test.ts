import { readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createRepo, GIT_PATH, logLabel, runGit, type TestRepo } from '@feathertree/testkit';
import {
  CommandLog,
  ConflictUnsupportedError,
  DEFAULT_SETTINGS,
  NotUnmergedError,
  SessionManager,
  SessionOperations,
  StaleDiffError,
  assertConflictTarget,
  type ConflictSelection,
  type ConflictTarget,
  type RepositorySession,
} from '../src/index.js';

const LF = String.fromCharCode(10);

/**
 * コンフリクトの採用（対応表の対象外 — **git を 1 プロセスも起動しない**）。
 *
 * ここで見るのは 3 点。
 *   1. 作業ツリーのファイルだけが変わり、インデックスは未マージのまま
 *   2. 表示していたものと形が違えば書かずに断る（hunk 適用と同じ指紋の照合）
 *   3. git が走らない（`status` の取り直しもしない）
 */
describe('SessionOperations.resolveConflict', () => {
  let repo: TestRepo;
  let dir: string;
  let manager: SessionManager;
  let commandLog: CommandLog;

  beforeEach(async () => {
    repo = await createRepo({ suite: 'core-conflict-tests' });
    dir = repo.dir;

    commandLog = new CommandLog();
    manager = new SessionManager({
      gitPath: GIT_PATH,
      tempDir: join(dir, '.ft-tmp'),
      commandLog,
      settings: () => DEFAULT_SETTINGS,
    });
  });

  afterEach(async () => {
    await repo.cleanup();
  });

  const write = (rel: string, content: string): Promise<void> =>
    writeFile(join(dir, rel), content, 'utf8');

  const read = (rel: string): Promise<string> => readFile(join(dir, rel), 'utf8');

  /** 1 箇所だけ衝突するリポジトリを作る。 */
  async function makeConflict(): Promise<RepositorySession> {
    await write('f.txt', ['a', 'b', 'c'].join(LF) + LF);
    await runGit(dir, ['add', '-A']);
    await runGit(dir, ['commit', '-m', 'base']);
    await runGit(dir, ['switch', '-c', 'feature']);
    await write('f.txt', ['a', 'THEIRS', 'c'].join(LF) + LF);
    await runGit(dir, ['commit', '-am', 'theirs']);
    await runGit(dir, ['switch', 'main']);
    await write('f.txt', ['a', 'OURS', 'c'].join(LF) + LF);
    await runGit(dir, ['commit', '-am', 'ours']);
    // 衝突するので exit != 0。ここでは失敗が期待値
    await runGit(dir, ['merge', 'feature']).catch(() => undefined);
    return manager.open(dir);
  }

  /** 共通の門（main の窓口が書き込みの前に必ず通す）。 */
  const gate = (session: RepositorySession): Promise<ConflictTarget> => assertConflictTarget(session, 'f.txt');

  /** 表示側が送ってくる指定を、今のファイルの状態から組み立てる。 */
  async function selectionOf(session: RepositorySession, index = 0): Promise<ConflictSelection> {
    const file = await session.getConflict('f.txt');
    const section = file?.sections[index];
    if (section === undefined) throw new Error('衝突が見つからない');
    return {
      index: section.index,
      startLine: section.startLine,
      endLine: section.endLine,
      ourCount: section.ourCount,
      theirCount: section.theirCount,
    };
  }

  it('採用しても git は 1 プロセスも走らず、作業ツリーだけが変わる', async () => {
    const session = await makeConflict();
    const ops = new SessionOperations(session);
    const selection = await selectionOf(session);
    const before = commandLog.size;

    const outcome = await ops.resolveConflict(await gate(session), selection, 'ours');

    expect(outcome.remaining).toBe(0);
    expect(await read('f.txt')).toBe(['a', 'OURS', 'c'].join(LF) + LF);

    // 記録されるのはファイルの読み書きだけ（git のサブコマンドは 1 つも無い）
    const added = commandLog.recent(20).slice(0, commandLog.size - before);
    expect(added.map((e) => logLabel(e)[0]).sort()).toEqual(['read-conflict', 'write-conflict']);
  });

  it('インデックスは未マージのまま（解決済みにするのは利用者のステージ）', async () => {
    const session = await makeConflict();
    const ops = new SessionOperations(session);

    await ops.resolveConflict(await gate(session), await selectionOf(session), 'theirs');

    // status は取り直していないので、保持しているスナップショットも未マージのまま
    expect(session.getStatusSummary().counts.unmerged).toBe(1);

    // 取り直しても未マージ（書いたのは作業ツリーだけ）
    await session.refreshStatus();
    expect(session.getStatusSummary().counts.unmerged).toBe(1);

    // ステージして初めて解決済みになる
    await ops.stage({ kind: 'paths', paths: ['f.txt'] });
    expect(session.getStatusSummary().counts.unmerged).toBe(0);
    expect(session.getStatusSummary().counts.staged).toBe(1);
  });

  it('両方を残す 2 つは順序だけが違う', async () => {
    const session = await makeConflict();
    const ops = new SessionOperations(session);

    await ops.resolveConflict(await gate(session), await selectionOf(session), 'theirs-ours');
    expect(await read('f.txt')).toBe(['a', 'THEIRS', 'OURS', 'c'].join(LF) + LF);
  });

  it('表示していたものと形が違えば、何も書かずに断る', async () => {
    const session = await makeConflict();
    const ops = new SessionOperations(session);
    const selection = await selectionOf(session);
    const stale: ConflictSelection = { ...selection, ourCount: selection.ourCount + 1 };
    const before = await read('f.txt');

    await expect(ops.resolveConflict(await gate(session), stale, 'ours')).rejects.toBeInstanceOf(StaleDiffError);
    expect(await read('f.txt')).toBe(before);
  });

  it('マーカーの対応が取れないファイルは書き換えない', async () => {
    const session = await makeConflict();
    const ops = new SessionOperations(session);
    const selection = await selectionOf(session);

    // 表示した後に誰かが壊した状態（閉じていないマーカー）
    const broken = ['<<<<<<< HEAD', 'x'].join(LF) + LF;
    await write('f.txt', broken);

    await expect(ops.resolveConflict(await gate(session), selection, 'ours')).rejects.toBeInstanceOf(
      ConflictUnsupportedError,
    );
    expect(await read('f.txt')).toBe(broken);
  });

  it('ファイルが消えていれば古くなったものとして断る', async () => {
    const session = await makeConflict();
    const ops = new SessionOperations(session);
    const selection = await selectionOf(session);
    await rm(join(dir, 'f.txt'));

    await expect(ops.resolveConflict(await gate(session), selection, 'ours')).rejects.toBeInstanceOf(
      StaleDiffError,
    );
  });

  it('共通の門: 未マージでないファイルは書き込みの印を出さない', async () => {
    const session = await makeConflict();
    await write('other.txt', 'x' + LF);
    await expect(assertConflictTarget(session, 'other.txt')).rejects.toBeInstanceOf(NotUnmergedError);
  });

  it('Shift_JIS・CRLF・BOM のファイルで、採用の前後で選ばなかった部分のバイト列が一致する', async () => {
    const bytes = (...parts: (string | number[])[]): Buffer =>
      Buffer.from(parts.flatMap((p) => (typeof p === 'string' ? [...Buffer.from(p, 'latin1')] : p)));
    const CRLF = String.fromCharCode(13) + LF;
    const BOM = [0xef, 0xbb, 0xbf];
    // 「表」（0x95 0x5C）・「ポ」（0x83 0x7C）・「あ」（0x82 0xA0）。UTF-8 として読めない並び
    const HYOU = [0x95, 0x5c];
    const PO = [0x83, 0x7c];
    const A = [0x82, 0xa0];
    const file = (middle: number[]): Buffer => bytes(BOM, HYOU, CRLF, 'b' + CRLF, middle, CRLF, 'd' + CRLF, PO, CRLF);
    await writeFile(join(dir, 'f.txt'), file([0x63]));
    await runGit(dir, ['add', '-A']);
    await runGit(dir, ['commit', '-m', 'base']);
    await runGit(dir, ['switch', '-c', 'feature']);
    await writeFile(join(dir, 'f.txt'), file([...PO, ...HYOU]));
    await runGit(dir, ['commit', '-am', 'theirs']);
    await runGit(dir, ['switch', 'main']);
    await writeFile(join(dir, 'f.txt'), file(A));
    await runGit(dir, ['commit', '-am', 'ours']);
    await runGit(dir, ['merge', 'feature']).catch(() => undefined);
    const session = await manager.open(dir);
    const ops = new SessionOperations(session);

    const before = await readFile(join(dir, 'f.txt'));
    const selection = await selectionOf(session);
    await ops.resolveConflict(await gate(session), selection, 'theirs');

    const after = await readFile(join(dir, 'f.txt'));
    // 相手側を採った結果は、相手側のファイルそのもの（BOM・CRLF・Shift_JIS がそのまま）
    expect(Buffer.compare(after, file([...PO, ...HYOU]))).toBe(0);
    // マーカーより前（BOM と 1〜2 行目）と後ろ（4〜5 行目）は、採用の前と同じバイト列
    const head = bytes(BOM, HYOU, CRLF, 'b' + CRLF);
    const tail = bytes('d' + CRLF, PO, CRLF);
    expect(Buffer.compare(before.subarray(0, head.length), head)).toBe(0);
    expect(Buffer.compare(after.subarray(0, head.length), head)).toBe(0);
    expect(Buffer.compare(before.subarray(before.length - tail.length), tail)).toBe(0);
    expect(Buffer.compare(after.subarray(after.length - tail.length), tail)).toBe(0);
  });
});
