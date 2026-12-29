/**
 * 複数の機能で使い回す入力の部品（docs/08-refactor-plan.md 4.3）。
 *
 * ここで見るのは**形だけ**。「そのセッションが開いているか」「そのパスがリポジトリの中か」
 * 「その名前が一覧にあるか」は、受ける側（main）がセッションを引いてから確かめる。
 */
import { array, int, nullable, object, oneOf, optional, refine, string, tagged } from '@feathertree/base-contract';

/** タブのセッション id。 */
export const session = string({ min: 1, max: 128 });

/** リポジトリのルートからの相対パス（git の表記）。リポジトリの中かどうかは main が確かめる。 */
export const repoPath = string({ min: 1, max: 4096 });

/** OS の絶対パス（保存先・実行ファイル・鍵）。絶対パスかどうかは main が確かめる。 */
export const filePath = string({ max: 4096 });

/**
 * コミット id。16 進 4〜64 文字だけを通す。
 * `HEAD~3` や `--upload-pack=...` のような「rev として解釈される任意の文字列」を git に渡す口を塞ぐ。
 */
export const oid = refine(string({ max: 64 }), (value) => /^[0-9a-f]{4,64}$/i.test(value), 'コミット id の形ではありません');

/** コミットの中のファイルを、親と比べて見るときの指定（決定 38）。`origPath` は名前を変えたファイルの元のパス。 */
export const commitFile = object({ oid, origPath: nullable(repoPath) });

/** ブランチ名・リモート名。一覧との照合と先頭 `-` の拒否は main が行う。 */
export const refName = string({ max: 1024 });

/** どの stash か。番号は `stash@{n}` の n、oid は「一覧に出していたものと同じか」の指紋。 */
export const stashRef = object({
  index: int({ min: 0, max: 100_000 }),
  oid,
});

export const statusGroup = oneOf('staged', 'unstaged', 'untracked', 'unmerged', 'changes', 'all');

export const statusFilter = object({
  group: optional(statusGroup),
  query: optional(string({ max: 1024 })),
});

/**
 * 操作対象の指定。10 万件のパス配列を renderer から送り返させないため、
 * `all` / `filtered` は main 側のスナップショットから解決する。
 * `paths` の件数の上限（明示指定は数十件の想定）は core が見て、専用のエラーで断る。
 */
export const operationTarget = tagged('kind', {
  all: {},
  filtered: { filter: statusFilter },
  paths: { paths: array(repoPath, { max: 100_000 }) },
});

/** hunk / 行の指定。header と lineCount は「表示していたものと同じか」の指紋。 */
export const hunkSelection = object({
  index: int({ min: 0 }),
  header: string({ max: 8192 }),
  lineCount: int({ min: 0 }),
  /** hunk.lines のインデックス。null なら hunk 全体。 */
  lines: nullable(array(int({ min: 0 }), { max: 1_000_000 })),
});

export const diffSide = oneOf('unstaged', 'staged', 'combined');

export const conflictSide = oneOf('ours', 'theirs');
