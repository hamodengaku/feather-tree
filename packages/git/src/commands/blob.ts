import { commandError } from '../execution/checked.js';
import { gitCommand, shortOid } from '../execution/descriptor.js';
import { GitCancelledError } from '../execution/errors.js';
import { classifyGitFailure } from '../execution/failure.js';
import { runGitStream } from '../execution/spawnGit.js';
import { readWorktreeFile, writeWorktreeFile, type WorktreeReadContext } from '../execution/worktreeFile.js';
import { looksBinary } from '../parsing/diff.js';
import type { GitContext } from './context.js';

/**
 * 対応表 #48: blob の全文取得（Unity 展開用。決定 32）。
 *
 * どの版を読むか。
 *   - `'HEAD'` … HEAD のその時点の内容（ステージ済みを見ているときの「変更前」）
 *   - `'index'`… インデックスの内容（未ステージの「変更前」／ステージ済みの「変更後」）
 *   - `'base'` / `'ours'` / `'theirs'` … 未マージのときの index の段 `:1:` / `:2:` / `:3:`
 *     （コンフリクト中の比較用。段が欠けていれば「その版に無い」で null）
 *   - `CommitRevision` … コミット 1 点か、その親（決定 38）
 *
 * **`--` を置けない**（`<rev>:<path>` は 1 トークンで、`show -- HEAD:x` はパス扱いになる）。
 * 代わりに**このトークンは必ず `HEAD:` か `:` か 16 進の文字で始まる**——`<rev>` はここにある固定文字列か、
 * `revisionSpec` が 16 進だけと確かめたコミット id なので、先頭が `-` になる余地が構造的に無い
 * （docs/02-git-command-map.md「名前渡しの規則」の注記）。
 */
export type BlobRevision = NamedRevision | CommitRevision;

type NamedRevision = 'HEAD' | 'index' | 'base' | 'ours' | 'theirs';

/** コミットの版（決定 38）。`parent` なら第 1 親。親が無ければ「その版に無い」になる。 */
export interface CommitRevision {
  readonly oid: string;
  readonly parent: boolean;
}

const OID = /^[0-9a-f]{4,64}$/i;

const REVISION_SPEC: Record<NamedRevision, string> = {
  HEAD: 'HEAD:',
  index: ':',
  base: ':1:',
  ours: ':2:',
  theirs: ':3:',
};

/**
 * 版のトークンの頭（`<rev>:<path>` の `<rev>:` 部分）。#48 の `show` と #49 の `cat-file --filters` で共有し、
 * 実行ログに出すトークンもここから作る（引数と同じ形）。固定表か 16 進のコミット id なので、先頭が `-` になる余地が無い。
 */
export function revisionSpec(revision: BlobRevision): string {
  if (typeof revision === 'string') return REVISION_SPEC[revision];
  if (!OID.test(revision.oid)) throw new RangeError('コミット id の形ではありません');
  return revision.oid + (revision.parent ? '^:' : ':');
}

/** 実行ログに出す頭。コミット id は短くする（ほかの履歴の行と揃える）。 */
function revisionLabel(revision: BlobRevision): string {
  return revisionSpec(typeof revision === 'string' ? revision : { ...revision, oid: shortOid(revision.oid) });
}

/*
 * #48 / #49 はどちらも 1 件ぶんの読み取りなので区分 `diff`（巨大なバイナリを引いたときの上限）。
 */

const SHOW_BLOB = gitCommand({
  rows: [
    {
      id: 48,
      title: 'blob の全文取得（Unity 展開用）',
      command:
        '`show HEAD:<path>` / `show :<path>` / `show :<n>:<path>`（n = 1 / 2 / 3。未マージのときだけ。決定 32） / `show <sha>:<path>` / `show <sha>^:<path>`（決定 38）',
    },
  ],
  kind: 'read',
  activity: 'view',
  timeout: 'diff',
  args: (revision: BlobRevision, path: string) => ['show', revisionSpec(revision) + path],
  // 見出しは以前の実行ログのまま（HEAD と index はパスだけ、index の段は段の印つき）
  label: (revision: BlobRevision, path: string) =>
    revision === 'HEAD' || revision === 'index' ? ['show', path] : ['show', revisionLabel(revision) + path],
  // その版に無い（新規ファイルなど）は失敗ではない。readBlobText が null を返す条件と同じ
  benign: (exit) => isMissingBlob(exit.stderr),
});

const CAT_FILE = gitCommand({
  rows: [
    {
      id: 49,
      title: 'HEAD 版・index の段・コミットの版の実体取得（Excel 差分用・smudge 済み）',
      command:
        '`cat-file --filters HEAD:<path>` / `cat-file --filters :<n>:<path>`（n = 2 / 3。未マージのときだけ。決定 34） / `cat-file --filters <sha>:<path>` / `cat-file --filters <sha>^:<path>`（決定 38）',
    },
  ],
  kind: 'read',
  activity: 'view',
  timeout: 'diff',
  args: (revision: FilteredRevision, path: string) => ['cat-file', '--filters', revisionSpec(revision) + path],
  label: (revision: FilteredRevision, path: string) => ['cat-file', revisionLabel(revision) + path],
  // その版に無いのは失敗ではない。readBlobFiltered が null を返す条件と同じ
  benign: (exit, revision) => isMissingIn(revision, exit.stderr),
});

/**
 * #48 の「その版にそのパスが無い」か（新規ファイル、HEAD が無いリポジトリ、削除済み）。
 * 文面の照合は execution/failure.ts（取りこぼしても GitCommandError になるだけで、誤って成功にはしない）。
 */
function isMissingBlob(stderr: string): boolean {
  return classifyGitFailure(stderr).includes('blob-path-missing');
}

export interface BlobText {
  /** バイナリ（先頭に NUL がある）なら null。LFS のポインタは「テキスト」として返る。 */
  readonly text: string | null;
  readonly bytes: number;
}

/**
 * blob を全文取得する。存在しなければ null（新規ファイル・削除済みなど）。
 *
 * **`runGitText` ではなく `runGitStream` を使う。** Unity のシーンは 100MB に
 * なりうるので、Buffer のまま集めて `looksBinary` を先に見る。バイナリなら
 * 文字列化せずに捨てる（一度 UTF-8 にしてから捨てるのは丸損。決定 32 / F-1）。
 */
export async function readBlobText(
  ctx: GitContext,
  revision: BlobRevision,
  path: string,
): Promise<BlobText | null> {
  const chunks: Buffer[] = [];
  const cmd = SHOW_BLOB.invoke(ctx, [revision, path]);

  const { exit, result } = await runGitStream(
    cmd,
    {
      push: (chunk: Buffer) => chunks.push(chunk),
      finish: () => Buffer.concat(chunks),
    },
    ctx.signal,
  );

  if (exit.code !== 0) {
    // その版にそのパスが無い。呼び出し側は「旧側が空」として扱えるので、ここでは失敗にしない
    if (isMissingBlob(exit.stderr)) return null;
    throw commandError(cmd, exit);
  }

  if (looksBinary(result)) return { text: null, bytes: result.length };
  return { text: result.toString('utf8'), bytes: result.length };
}

/**
 * 対応表 #48 を、**溜めずに**届いた分から渡す（決定 36。Unity の全文を作業スレッドへ流す）。
 * その版に無ければ false（`push` は 1 度も呼ばれない）。
 */
export async function streamBlob(
  ctx: GitContext,
  revision: BlobRevision,
  path: string,
  push: (chunk: Uint8Array) => Promise<void>,
): Promise<boolean> {
  const cmd = SHOW_BLOB.invoke(ctx, [revision, path]);
  const { exit } = await runGitStream(cmd, { push, finish: () => undefined }, ctx.signal);
  if (exit.code === 0) return true;
  if (isMissingBlob(exit.stderr)) return false;
  throw commandError(cmd, exit);
}

/**
 * #49 の「その版にそのパスが無い」か。コミット（HEAD を含む）と index の段で見る文面が違う（execution/failure.ts）。
 * どちらも、smudge の失敗の定型文は「無い」にしない（LFS の実体が取れないのを新規ファイルと取り違えない）。
 */
function isMissingIn(revision: FilteredRevision, stderr: string): boolean {
  const reasons = classifyGitFailure(stderr);
  if (reasons.includes('filter-failed')) return false;
  const committed = revision === 'HEAD' || typeof revision !== 'string';
  return reasons.includes(committed ? 'head-path-missing' : 'stage-path-missing');
}

/** 利用者が中止したか（await を挟むと変わるので、式の型の絞り込みに頼らず毎回読む）。 */
function userAborted(ctx: GitContext): boolean {
  return ctx.signal?.aborted === true;
}

/** バイト列の読み出しの結果。上限を超えたら中身を持たずに大きさだけを返す。 */
export type BlobBytes =
  | { readonly kind: 'ok'; readonly bytes: Buffer }
  | { readonly kind: 'too-large'; readonly bytes: number };

export interface BlobBytesOptions {
  /** これを超えたら読むのをやめる（git ならプロセスを落とす）。 */
  readonly maxBytes: number;
}

/**
 * 対応表 #49: HEAD 版の**実体**を読む（Excel 差分用。決定 33）。
 *
 * `show HEAD:<path>`（#48）は blob をそのまま返すので、Git LFS 管理のファイルではポインタしか
 * 得られない。`cat-file --filters` は smudge（git-lfs を含む）と改行変換を通すので、
 * チェックアウトしたときと同じバイト列になる。LFS でないバイナリはそのまま返る。
 *
 * **`--` を置けない理由は #48 と同じ。** トークンは必ず `HEAD:` で始まるので、先頭が `-` になる
 * 余地が無い（`<rev>` は固定文字列で renderer からは渡らない）。
 *
 * **上限を超えたらプロセスを落とす。** 呼び出し側の signal に連結した内側の AbortController を
 * 引き、`killTree` で孫の git-lfs まで止める（LFS の実体をダウンロードしている最中でも止まる）。
 *
 * HEAD にそのパスが無い（新規ファイル・コミットが無いリポジトリ）なら null。
 */
export function readHeadBlobFiltered(
  ctx: GitContext,
  path: string,
  options: BlobBytesOptions,
): Promise<BlobBytes | null> {
  return readBlobFiltered(ctx, 'HEAD', path, options);
}

/**
 * #49 が読む版。`HEAD` か、未マージのときの index の段（決定 34）か、コミットの版（決定 38）。
 *   - `ours`   … `:2:` 自分側
 *   - `theirs` … `:3:` 相手側
 * 共通祖先（`:1:`）は読まない（2026-10-09 に値バーの表示をやめた）。
 */
/** #49 で読む版（Excel は共通祖先を読まない。index の段 0 は作業ツリーと同じなので要らない）。 */
export type FilteredRevision = Extract<BlobRevision, 'HEAD' | 'ours' | 'theirs'> | CommitRevision;

/**
 * 対応表 #49 の本体。版ごとの違いはトークンの頭と「無い」の文面だけ。
 *
 * トークンの頭は `revisionSpec` が作る（固定表か、16 進だけと確かめたコミット id）ので、
 * 先頭が `-` になる余地が無い（`--` を置けない理由は #48 と同じ）。
 * その版にそのパスが無ければ null。
 */
export async function readBlobFiltered(
  ctx: GitContext,
  revision: FilteredRevision,
  path: string,
  options: BlobBytesOptions,
): Promise<BlobBytes | null> {
  const chunks: Uint8Array[] = [];
  const read = await streamBlobFiltered(ctx, revision, path, options, (chunk) => {
    chunks.push(chunk);
    return Promise.resolve();
  });
  if (read.kind === 'absent') return null;
  return read.kind === 'ok' ? { kind: 'ok', bytes: Buffer.concat(chunks) } : read;
}

/** `streamBlobFiltered` の結果。`absent` はその版にそのパスが無い。 */
export type BlobStreamed =
  | { readonly kind: 'ok' }
  | { readonly kind: 'absent' }
  | { readonly kind: 'too-large'; readonly bytes: number };

/**
 * 対応表 #49 を、**溜めずに**届いた分から渡す（決定 36。Excel のブックを作業スレッドへ流す）。
 * `push` が済むまで次を読まない。上限を超えたら、そこでプロセスを落として `too-large`
 * （それまでに渡した分は使わないこと）。
 */
export async function streamBlobFiltered(
  ctx: GitContext,
  revision: FilteredRevision,
  path: string,
  options: BlobBytesOptions,
  push: (chunk: Uint8Array) => Promise<void>,
): Promise<BlobStreamed> {
  if (ctx.signal?.aborted === true) throw new GitCancelledError();
  const inner = new AbortController();
  const relay = (): void => inner.abort();
  ctx.signal?.addEventListener('abort', relay, { once: true });

  let total = 0;
  let overflow = false;
  const cmd = CAT_FILE.invoke(ctx, [revision, path]);
  try {
    const { exit } = await runGitStream(
      cmd,
      {
        push: (chunk: Buffer) => {
          if (overflow) return undefined;
          total += chunk.length;
          if (total > options.maxBytes) {
            overflow = true;
            inner.abort();
            return undefined;
          }
          return push(chunk);
        },
        finish: () => undefined,
      },
      inner.signal,
    );
    if (overflow) return { kind: 'too-large', bytes: total };
    if (exit.code !== 0) {
      if (isMissingIn(revision, exit.stderr)) return { kind: 'absent' };
      throw commandError(cmd, exit);
    }
    return { kind: 'ok' };
  } catch (err) {
    // 上限で自分から止めたときの中断は「大きすぎる」。利用者の中止はそのまま投げる
    if (overflow && !userAborted(ctx)) return { kind: 'too-large', bytes: total };
    throw err;
  } finally {
    ctx.signal?.removeEventListener('abort', relay);
  }
}

const CAT_INDEX_FILE = gitCommand({
  rows: [
    {
      id: 53,
      title: '画像・音声のステージ済みの中身（smudge 済み。決定 37）',
      command: '`cat-file --filters :<path>`',
    },
  ],
  kind: 'read',
  activity: 'view',
  // LFS の大きな実体のダウンロードを途中で切らない。止めるのは選択の変更（signal）
  timeout: 'none',
  args: (path: string) => ['cat-file', '--filters', revisionSpec('index') + path],
  label: (path: string) => ['cat-file', revisionSpec('index') + path],
  benign: (exit) => isMissingInIndex(exit.stderr),
});

/** #53 の「index にそのパスが無い」か（ステージ済みの削除など）。 */
function isMissingInIndex(stderr: string): boolean {
  const reasons = classifyGitFailure(stderr);
  return !reasons.includes('filter-failed') && reasons.includes('stage-path-missing');
}

/**
 * 対応表 #53: index の中身（smudge 済み）を、**溜めずに**届いた分から渡す（決定 36・37）。
 * `push` が済むまで次を読まないので、大きなファイルでもメモリに積み上がらない。
 *
 * index にそのパスが無ければ false（`push` は 1 度も呼ばれない）。
 */
export async function streamIndexBlobFiltered(
  ctx: GitContext,
  path: string,
  push: (chunk: Uint8Array) => Promise<void>,
): Promise<boolean> {
  if (ctx.signal?.aborted === true) throw new GitCancelledError();
  const cmd = CAT_INDEX_FILE.invoke(ctx, [path]);
  const { exit } = await runGitStream(cmd, { push, finish: () => undefined }, ctx.signal);
  if (exit.code === 0) return true;
  if (isMissingInIndex(exit.stderr)) return false;
  throw commandError(cmd, exit);
}

/**
 * 作業ツリーのファイルをバイト列のまま読む（**git は 0 プロセス**。Excel 差分の新側。決定 33）。
 *
 * 先に大きさを見て、上限を超えていれば読まない。無ければ null（削除されたファイル）。
 * フォルダなど通常のファイルでないものも null。
 * Excel が読み取りも許さない形で開いている（EBUSY / EPERM）ときは `WorktreeFileLockedError`。
 */
export async function readWorktreeBytes(
  ctx: WorktreeReadContext,
  path: string,
  options: BlobBytesOptions,
): Promise<BlobBytes | null> {
  const read = await readWorktreeFile(ctx, path, { maxBytes: options.maxBytes, lockedError: true });
  if (read.kind === 'missing' || read.kind === 'not-a-file') return null;
  return read;
}

/**
 * 作業ツリーのファイルへバイト列をそのまま書く（**git は 0 プロセス**。Excel のコンフリクトの採用。決定 34）。
 *
 * インデックスには触れない（解決済みにするのは利用者のステージ）。未マージの解消の書き戻しはすべてここを通る
 * （core の `session/conflict/` の共通の骨格）。
 * Excel が開いていて書かせてくれない（EBUSY / EPERM）ときは `WorktreeFileLockedError`。
 */
export async function writeWorktreeBytes(ctx: GitContext, path: string, bytes: Uint8Array): Promise<void> {
  await writeWorktreeFile(ctx, path, bytes, { lockedError: true });
}

/**
 * 作業ツリーのファイルを全文で読む（**git は 0 プロセス**）。
 *
 * Unity モードの「新側」がこれ。`git show` と違って smudge フィルタも
 * 改行変換も通った後のバイト列、つまり**利用者がエディタで見ているそのもの**を返す。
 * 旧側（`readBlobText`）との食い違いは unity 層の `verifyAlignment` が検査する
 * （docs/02-git-command-map.md「Unity の YAML と blob の全文取得」）。
 *
 * 作業ツリーに無い（削除された）なら null。旧側だけで見せられるので失敗にはしない。
 * フォルダだった（EISDIR）ときは読みの失敗をそのまま投げる。
 */
export async function readWorktreeText(ctx: WorktreeReadContext, path: string): Promise<BlobText | null> {
  const read = await readWorktreeFile(ctx, path);
  if (read.kind === 'missing') return null;
  if (read.kind === 'not-a-file') throw read.cause;
  // 上限を渡していないので too-large にはならない（型の上で絞るためだけの枝）
  if (read.kind === 'too-large') throw new RangeError('上限を渡していない読みが too-large を返しました');
  const buf = read.bytes;

  if (looksBinary(buf)) return { text: null, bytes: buf.length };
  return { text: buf.toString('utf8'), bytes: buf.length };
}
