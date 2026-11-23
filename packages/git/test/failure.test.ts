import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  GitCommandError,
  classifyGitFailure,
  classifyGitText,
  deleteBranch,
  fetchRemote,
  switchBranch,
} from '../src/index.js';
import { commitAll, createRepo, type TestRepo } from '@feathertree/testkit';

/*
 * 失敗の分類（execution/failure.ts）。利用者に見せる文言の対応は core の errorMapping / cloneHints のテストが見る。
 * ここでは「どの文面がどの理由になるか」と、照合が英語の原文を前提にしていることを確かめる。
 */
describe('classifyGitText', () => {
  it('git の定型文から理由を読む', () => {
    expect(classifyGitText("error: the branch 'topic' is not fully merged.")).toContain('branch-not-fully-merged');
    expect(classifyGitText("fatal: your current branch 'main' does not have any commits yet")).toContain('no-commits-yet');
    expect(classifyGitText('fatal: not a git repository (or any of the parent directories): .git')).toContain(
      'not-a-repository',
    );
    expect(classifyGitText('CONFLICT (content): Merge conflict in a.txt')).toContain('conflict');
    expect(classifyGitText('Clone succeeded, but checkout failed.')).toContain('checkout-failed-after-clone');
  });

  it('範囲の違う理由は別々に当たる（publickey の閉じ括弧の有無）', () => {
    expect(classifyGitText('git@host: Permission denied (publickey).')).toEqual(
      expect.arrayContaining(['ssh-publickey-only-denied', 'ssh-publickey-denied']),
    );
    const mixed = classifyGitText('git@host: Permission denied (publickey,password).');
    expect(mixed).toContain('ssh-publickey-denied');
    expect(mixed).not.toContain('ssh-publickey-only-denied');
  });

  it('smudge の失敗は「その版に無い」と別の理由になる（#49 が取り違えない）', () => {
    const reasons = classifyGitText('book.xlsx: smudge filter lfs failed');
    expect(reasons).toContain('filter-failed');
    expect(reasons).not.toContain('head-path-missing');
  });

  it('空の文面には何も当たらない', () => {
    expect(classifyGitText('')).toEqual([]);
  });

  /*
   * 照合は英語の原文が前提（gitEnvironment.ts が LC_MESSAGES / LANGUAGE を固定する理由）。
   * 翻訳の入った git が出しうる文面（日本語の例）では、同じ失敗でも何も当たらない。
   */
  it('翻訳された文面には当たらない（英語に固定して実行するのが前提）', () => {
    expect(classifyGitText('致命的: git リポジトリではありません (またはいずれかの親ディレクトリ): .git')).toEqual([]);
    expect(classifyGitText("エラー: ブランチ 'topic' は完全にはマージされていません。")).toEqual([]);
    expect(classifyGitText('自動マージに失敗しました。衝突を修正してから結果をコミットしてください。')).toEqual([]);
  });
});

describe('classifyGitFailure', () => {
  it('stderr と stdout の両方を見る（stderr の理由が先、重複は除く）', () => {
    expect(
      classifyGitFailure('fatal: Unable to create index.lock', 'CONFLICT (content): x\nAutomatic merge failed'),
    ).toEqual(['index-locked', 'conflict']);
    expect(classifyGitFailure('CONFLICT', 'CONFLICT')).toEqual(['conflict']);
  });
});

describe('GitCommandError の見出しは記述子の見出し', () => {
  let fx: TestRepo;

  beforeEach(async () => {
    fx = await createRepo();
    await fx.write('a.txt', 'x');
    await commitAll(fx, 'init');
  });

  afterEach(async () => {
    await fx.cleanup();
  });

  it('実行ログと同じ見出しで失敗を返す', async () => {
    const caught = async (p: Promise<unknown>): Promise<GitCommandError> => {
      const err: unknown = await p.then(() => null, (e: unknown) => e);
      expect(err).toBeInstanceOf(GitCommandError);
      return err as GitCommandError;
    };
    expect((await caught(switchBranch(fx.ctx, 'no-such'))).args).toEqual(['switch']);
    expect((await caught(deleteBranch(fx.ctx, 'no-such', true))).args).toEqual(['branch', '-D']);
    expect((await caught(fetchRemote(fx.ctx, 'no-such-remote'))).args).toEqual(['fetch', 'no-such-remote']);
  });
});
