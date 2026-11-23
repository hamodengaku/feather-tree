import { runGitChecked } from '../execution/checked.js';
import { gitCommand } from '../execution/descriptor.js';
import type { GitContext } from './context.js';

/*
 * リモートとのやり取り（対応表 #22〜#25）。
 *
 * `--progress` は対応表どおり必ず付けるが、**stderr は読んでいない**。
 * 進捗の中身（Receiving objects: 45%）を出すのは未実装で、
 * 今は「何を実行中か」だけをコマンドバーに出している（docs/01-architecture.md 6 章）。
 * 進捗を出す段になったら runGitText を runGitWithProgress に差し替える。
 *
 * 認証はすべて OS に委譲する（決定 13）。GIT_TERMINAL_PROMPT=0 は全実行で効いているので、
 * 資格情報が無ければハングせず異常終了し、stderr がエラー表へ写される。
 * 通信系なのでタイムアウトは付けない（区分 `none`。人が待つと決めた操作）。
 */

const FETCH = gitCommand({
  rows: [{ id: 22, title: 'fetch', command: '`fetch --progress -- <remote>`' }],
  kind: 'write',
  timeout: 'none',
  args: (remote: string) => ['fetch', '--progress', '--', remote],
  label: (remote: string) => ['fetch', remote],
});

const PULL = gitCommand({
  rows: [{ id: 23, title: 'pull', command: '`pull --progress`' }],
  kind: 'write',
  timeout: 'none',
  args: () => ['pull', '--progress'],
});

const PUSH = gitCommand({
  rows: [
    { id: 24, title: 'push', command: '`push --progress -- <remote> <branch>`' },
    { id: 25, title: 'push（上流設定つき）', command: '`push --progress --set-upstream -- <remote> <branch>`' },
  ],
  kind: 'write',
  timeout: 'none',
  args: (remote: string, branch: string, setUpstream: boolean) =>
    setUpstream
      ? ['push', '--progress', '--set-upstream', '--', remote, branch]
      : ['push', '--progress', '--', remote, branch],
  label: (remote: string, branch: string, setUpstream: boolean) =>
    setUpstream ? ['push', '--set-upstream', remote, branch] : ['push', remote, branch],
});

/**
 * 対応表 #22: 指定したリモートを取得する。追跡ブランチだけが動き、作業ツリーは触らない。
 *
 * `remote` の直前に `--` を置く（3-A）。`.git/config` の `[remote "--upload-pack=..."]` のように
 * リモート名は git のリファレンス名検証を通らない文字列にできるため、`--` が無いと
 * `--upload-pack=<任意コマンド>` をオプションとして解釈させられる（RCE）。main 側の一覧照合
 * （knownRemote）と多重防御にする。
 */
export async function fetchRemote(ctx: GitContext, remote: string): Promise<void> {
  await runGitChecked(FETCH.invoke(ctx, [remote]), ctx.signal);
}

/**
 * 対応表 #23: 現在のブランチを上流から取り込む。
 *
 * リモート名もブランチ名も渡さない。**どこから取るかは git の設定に委ねる**
 * （上流が無ければ git 自身がそう言って失敗する。アプリ側で先回りして判定しない）。
 */
export async function pullCurrent(ctx: GitContext): Promise<void> {
  // merge と同じ理由で stdout も渡す。pull の stderr には fetch の進捗しか入らない
  await runGitChecked(PULL.invoke(ctx, []), ctx.signal, { withStdout: true });
}

/**
 * 対応表 #24 / #25: ブランチを 1 本プッシュする。
 *
 * setUpstream が真なら #25（`--set-upstream`）。上流がまだ無いブランチに対して使い、
 * 以後 pull / push が引数なしで通るようにする。
 * 強制プッシュ（#26）はここに無い。確認ダイアログを伴うので別の記述子として足すこと。
 *
 * `remote` / `branch` の直前に `--` を置く（3-A）。fetch と同じ理由で、リモート名・ブランチ名に
 * `--receive-pack=<任意コマンド>` のような文字列が来てもオプションとして解釈させない。
 * `--set-upstream` はオプションなので `--` より前に置く（`--` の後ろは全て位置引数）。
 */
export async function pushBranch(
  ctx: GitContext,
  remote: string,
  branch: string,
  setUpstream: boolean,
): Promise<void> {
  await runGitChecked(PUSH.invoke(ctx, [remote, branch, setUpstream]), ctx.signal);
}
