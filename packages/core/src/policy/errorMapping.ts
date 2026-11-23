import { PathOutsideRootError } from '@feathertree/base-core';
import type { AppErrorKind } from '@feathertree/domain';
import {
  GitCancelledError,
  GitCommandError,
  GitNotFoundError,
  GitTimeoutError,
  PatchBuildError,
  classifyGitText,
  type GitFailureReason,
} from '@feathertree/git';
import {
  ConflictUnsupportedError,
  NoSnapshotError,
  NotUnmergedError,
  StaleDiffError,
  StaleStashError,
  TooManyPathsError,
} from '../session/sessionErrors.js';
import { gitInstallGuide } from './gitInstallGuide.js';

/**
 * core が例外から写しうる種別。FeatherTree 固有の種別の定義は domain にある（ipc と同じものを使う）。
 * `no-session` はセッションの引き当てに失敗したときに main が返すもので、core の例外からは作らない。
 */
export type FtErrorKind = Exclude<AppErrorKind, 'no-session'> | 'invalid-path' | 'cancelled' | 'internal';

export interface MappedError {
  readonly kind: FtErrorKind;
  /** UI にそのまま出せる日本語。 */
  readonly message: string;
  /** git の stderr 原文。折りたたみ表示に使う。 */
  readonly detail?: string;
  readonly exitCode?: number;
}

interface Rule {
  /** どれか 1 つでも当たれば、この行の文言にする。 */
  readonly reasons: readonly GitFailureReason[];
  readonly message: string;
}

/**
 * git の失敗の理由を日本語メッセージへ写す（docs/02-git-command-map.md エラーマッピング）。
 * 原文は必ず detail として残す。訳して情報を失わせない。
 *
 * **英語の文面の照合は git 層の execution/failure.ts だけが持つ。** ここは「理由 → 文言」の表で、
 * 上から順に見て最初に当たった行が勝つ（行の順番に意味がある）。
 */
const RULES: readonly Rule[] = [
  {
    reasons: ['auth-no-username', 'auth-failed', 'ssh-publickey-only-denied', 'auth-fatal'],
    message: '認証に失敗しました。Git Credential Manager / SSH エージェントの設定を確認してください。',
  },
  {
    reasons: ['push-rejected'],
    message: 'リモートに新しいコミットがあります。先に取得（fetch / pull）してください。',
  },
  {
    /*
     * 切替（#12）だけでなく **stash の展開（#29 / #30）でも出る**ので、
     * 文言から「切り替え」を外した（2026-09-20、決定 31）。
     * どちらの操作でも打つ手は同じ（先にコミットするか、退避してから再実行する）。
     */
    reasons: ['local-changes-overwritten'],
    message:
      '未コミットの変更が上書きされるため実行できません。先にコミットするか、退避してからやり直してください。',
  },
  /*
   * stash（決定 31 / 対応表 #27〜#31）。
   *
   * **`CONFLICT` の行より前に置く**。`pop` がコンフリクトした場合は
   * 既存の CONFLICT の文言で足りるが、下の 3 つはそれぞれ別の手を打つ必要があり、
   * 「git の実行に失敗しました。」では何をすればよいか分からない。
   */
  {
    // #27 の実測表 6 行目。**途中まで戻っていて stash も残る**ので、そう書かないと
    // 押し直して追跡済みの変更を二重に当ててしまう
    reasons: ['stash-untracked-exists'],
    message:
      'stash の未追跡ファイルと同じ名前のファイルが作業ツリーにあるため、そのファイルを戻せませんでした。' +
      'それ以外の変更は戻っており、stash は残っています。同名のファイルを確認してください。',
  },
  {
    reasons: ['no-initial-commit'],
    message: 'まだコミットが 1 つもないため実行できません。先にコミットしてください。',
  },
  {
    reasons: ['stash-not-found'],
    message: 'その stash が見つかりません。一覧を更新してからやり直してください。',
  },
  {
    reasons: ['index-locked'],
    message: '他の git プロセスが実行中です。少し待ってからやり直してください。',
  },
  {
    // 対応表 #51（merge --abort）で、取り消せるマージが無い。CONFLICT の行より前に置く
    // （stderr に "merge" を含むため、下の行に吸われないように）
    reasons: ['no-merge-to-abort'],
    message: '取り消せるマージがありません（リベースや stash の適用で起きた衝突は、マージの取り消しでは戻せません）。',
  },
  {
    reasons: ['conflict'],
    message: 'コンフリクトが発生しました。競合を解決してください。',
  },
  {
    reasons: ['lfs-smudge-failed', 'git-lfs-not-found', 'lfs-external-filter-failed'],
    message: 'Git LFS の処理に失敗しました。Git LFS が導入されているか確認してください。',
  },
  {
    reasons: ['not-a-repository'],
    message: 'git リポジトリではありません。',
  },
  {
    reasons: ['pathspec-no-match'],
    message: '指定されたパスが見つかりません。一覧を更新してください。',
  },
  {
    reasons: ['branch-exists'],
    message: '同名のブランチが既に存在します。',
  },
  {
    reasons: ['invalid-ref'],
    message: 'ブランチ元またはブランチ名が正しくありません。',
  },
  {
    reasons: ['destination-exists'],
    message: '保存先に同名のフォルダがあり、空ではありません。フォルダ名を変えてください。',
  },
  {
    reasons: ['repository-not-found', 'not-a-git-remote', 'host-unresolved'],
    message: 'リポジトリが見つかりません。URL を確認してください。',
  },
];

export function mapGitStderr(stderr: string, exitCode: number): MappedError {
  return mapGitOutput(stderr, '', exitCode);
}

/**
 * stderr と stdout の両方を見て写す。
 *
 * **`merge` / `pull` の競合は stdout に出る**（`CONFLICT (content): ...` /
 * `Automatic merge failed`。stderr は空。実測は docs/02-git-command-map.md）。
 * stderr しか見ないと、競合したのに「git の実行に失敗しました」としか言えない。
 *
 * 判定は stderr を先に見る。pull の stderr には fetch の進捗しか入らないことがあり、
 * その進捗を detail に出しても利用者の役に立たないので、**当たった側の原文だけ**を
 * detail に残す（どちらも当たらなければ、中身のある方を残す）。
 */
export function mapGitOutput(stderr: string, stdout: string, exitCode: number): MappedError {
  const err = stderr.trim();
  const out = stdout.trim();

  for (const source of [err, out]) {
    if (source.length === 0) continue;
    const reasons = new Set(classifyGitText(source));
    for (const rule of RULES) {
      if (!rule.reasons.some((reason) => reasons.has(reason))) continue;
      const kind: FtErrorKind = reasons.has('not-a-repository') ? 'not-a-repository' : 'git-failed';
      return { kind, message: rule.message, detail: source, exitCode };
    }
  }

  const detail = err.length > 0 ? err : out;
  return {
    kind: 'git-failed',
    message: 'git の実行に失敗しました。',
    ...(detail.length > 0 ? { detail } : {}),
    exitCode,
  };
}

/**
 * 意味を持ったエラー（文言がそのまま利用者に見せられるもの）と、UI へ返す種別の対応。
 *
 * **型で見分ける。** 以前は main が `err.name === 'StaleDiffError'` のように名前の文字列で振り分けていて、
 * クラスの名前を変えても型検査が何も言わなかった（docs/08-refactor-plan.md 2 章 C）。
 */
const KNOWN_ERRORS: readonly (readonly [new (...args: never[]) => Error, FtErrorKind])[] = [
  [TooManyPathsError, 'too-many-paths'],
  [StaleDiffError, 'diff-stale'],
  /*
   * stash の一覧が古い（決定 31）。**種別は StaleDiffError と同じ 'diff-stale' を使う**
   * ——どちらも「表示していたものと実物が食い違っているので、取り直してからやり直せ」という同じ意味で、
   * renderer も種別で枝分かれしない（出すのは message）。専用の種別を足すと、扱いの差が無いのに語彙だけが増える。
   */
  [StaleStashError, 'diff-stale'],
  [PatchBuildError, 'internal'],
  [NoSnapshotError, 'internal'],
  [ConflictUnsupportedError, 'internal'],
  // 以前は main の門が同じ文言の 'internal' を返していた（門を core へ移しても、画面に届く種別と文言は同じ）
  [NotUnmergedError, 'internal'],
  [PathOutsideRootError, 'invalid-path'],
];

function mapKnownError(err: unknown): MappedError | null {
  for (const [type, kind] of KNOWN_ERRORS) {
    if (err instanceof type) return { kind, message: err.message };
  }
  return null;
}

/**
 * 例外を UI 向けの構造へ写す。core が Result への変換点を持つ。
 *
 * セッション（repositorySession.ts）とクローン（cloneRunner.ts）の両方が使うので、
 * どちらにも属さないここに置く（以前は session に置いていて、clone が session を読んでいた）。
 */
export function toMappedError(err: unknown, platform: NodeJS.Platform = process.platform): MappedError {
  const known = mapKnownError(err);
  if (known !== null) return known;
  if (err instanceof GitNotFoundError) {
    return {
      kind: 'git-not-found',
      message: 'git を実行できませんでした。' + gitInstallGuide(platform).short,
      detail: err.gitPath,
    };
  }
  if (err instanceof GitCancelledError) {
    return { kind: 'cancelled', message: '操作を中断しました。' };
  }
  if (err instanceof GitTimeoutError) {
    // 返らない git を打ち切った（読み取り系だけに上限がある。spawnGit.ts）。内部の不具合ではないので専用の文言にする
    return {
      kind: 'git-failed',
      message: 'git の応答がありませんでした（' + String(Math.round(err.timeoutMs / 1000)) + ' 秒）。',
      detail: err.message,
    };
  }
  if (err instanceof GitCommandError) {
    // stdout も渡す（merge / pull の競合は stdout にしか出ない）
    return mapGitOutput(err.stderr, err.stdout, err.exitCode);
  }
  if (err instanceof Error) {
    return { kind: 'internal', message: '内部エラーが発生しました。', detail: err.message };
  }
  return { kind: 'internal', message: '内部エラーが発生しました。' };
}
