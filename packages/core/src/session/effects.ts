/**
 * 操作の効果表（docs/08-refactor-plan.md 4.4）。**操作が終わったあとに古くなる断面を、ここ 1 か所で宣言する。**
 *
 * セッション（`RepositorySession.execute`）はこの表を見て、古くなった断面の世代を進め、
 * 中身を持っている断面（status / branches / remotes）だけを取り直す。
 * 操作の実装（operations.ts）は git を打つだけで、取り直しを自分では呼ばない。
 *
 * **この表が、`docs/02-git-command-map.md` の「複数プロセスを許可する例外」の実体**になる
 * （例: コミットの後の反映 #10 → #2 → #3 は、`commit` の行の `status` と `branches`）。
 *
 * 行を足す・変えるときの見方:
 *   - `onSuccess` … 成功したら古くなる断面
 *   - `onFailure` … **失敗しても**古くなる断面。git が作業ツリーや参照を変えたまま失敗する操作だけに書く
 *     （マージの競合、プルの競合、stash の展開の競合、など）。ここに書くと、失敗の後にも取り直す
 *
 * 断面の意味は slices.ts。`worktree` は status を取り直せば必ず進むので、`status` を書いた行には書かない。
 */
import type { SliceName } from './slices.js';

export interface OperationEffect {
  readonly onSuccess: readonly SliceName[];
  readonly onFailure: readonly SliceName[];
}

const NONE: readonly SliceName[] = [];

export const OPERATION_EFFECTS = {
  /* ---- ステージ（対応表 #5 / #6 / #33 / #34）。index だけが動く */
  stage: { onSuccess: ['status'], onFailure: NONE },
  unstage: { onSuccess: ['status'], onFailure: NONE },
  stageHunks: { onSuccess: ['status'], onFailure: NONE },
  unstageHunks: { onSuccess: ['status'], onFailure: NONE },

  /* ---- 破棄（#7 / #9）。作業ツリーが動く */
  discard: { onSuccess: ['status'], onFailure: NONE },
  deleteUntracked: { onSuccess: ['status'], onFailure: NONE },

  /*
   * ---- コミット（#10 / #11）。「コミット後の反映: #10 → #2 → #3」。
   * ahead が 1 進むのと、**HEAD の件名の出所が #3 しかない**（#2 は件名を持たない）ため、一覧も取り直す。
   */
  commit: { onSuccess: ['status', 'branches', 'log'], onFailure: NONE },

  /*
   * ---- ブランチ。
   * 切替（#12）は status だけ（「切替後の反映」）。一覧の中身は変わらない。
   * 取り出し（#47）と作成（#14）は**ローカル枝が 1 本増える**ので一覧も。
   */
  switchBranch: { onSuccess: ['status', 'log'], onFailure: NONE },
  switchToRemoteBranch: { onSuccess: ['status', 'branches', 'log'], onFailure: NONE },
  createBranch: { onSuccess: ['status', 'branches', 'log'], onFailure: NONE },
  /* 削除（#16）は作業ツリーも HEAD も動かない。「ブランチ削除後の反映: #16 → #3」 */
  deleteBranch: { onSuccess: ['branches', 'log'], onFailure: NONE },

  /*
   * ---- マージ（#35）。競合は**作業ツリーを変えたまま失敗する**ので、失敗しても status は取り直す
   * （取り直さないと、競合したファイルがどこにも出ないまま「失敗しました」とだけ言うことになる）。
   * 失敗ではブランチの先端は動いていないので、一覧は取り直さない。
   */
  mergeBranch: { onSuccess: ['status', 'branches', 'log'], onFailure: ['status'] },
  /* マージの取り消し（#51）。HEAD は動かない。失敗しても git が途中まで戻していることがある */
  abortMerge: { onSuccess: ['status'], onFailure: ['status'] },

  /*
   * ---- リモート（#22〜#25）。追跡ブランチが動けば ahead / behind が必ず変わる
   * （「フェッチ / プル / プッシュ後の反映」）。
   * プルは fetch + merge。競合で落ちても**fetch の分だけ追跡ブランチは進んでいる**ので、失敗でも一覧まで取り直す。
   */
  fetch: { onSuccess: ['status', 'branches', 'log'], onFailure: NONE },
  pull: { onSuccess: ['status', 'branches', 'log'], onFailure: ['status', 'branches', 'log'] },
  push: { onSuccess: ['status', 'branches', 'log'], onFailure: NONE },

  /*
   * ---- stash（決定 31。#27〜#31）。
   * 保存（#27）は、失敗しても画面を実際の状態へ合わせておく。
   * 展開（#29 / #30）は、競合で exit 1 になりつつ**作業ツリーだけは書き換える**（stash は残す）ので、
   * 失敗しても status を取り直す。一覧が変わるのは pop（成功したとき）だけ。
   * 破棄（#31）は reflog から 1 件外すだけで、index も作業ツリーも動かない。
   */
  saveStash: { onSuccess: ['status', 'stashes'], onFailure: ['status', 'stashes'] },
  applyStash: { onSuccess: ['status'], onFailure: ['status'] },
  popStash: { onSuccess: ['status', 'stashes'], onFailure: ['status', 'stashes'] },
  dropStash: { onSuccess: ['stashes'], onFailure: NONE },

  /*
   * ---- 未マージの解消の書き出し（テキスト・Unity・Excel。git は 0 プロセスで、index には触れない）。
   * status は変わらないので取り直さない。作業ツリーの世代だけを進める——これで、作業ツリーを読んで作った
   * キャッシュ（Unity のビュー・Excel の比較）は鍵が合わなくなり、次に見たときに作り直される。
   * 失敗でも進めるのは、書きかけで止まった可能性があるため（古い比較を残さない）。
   */
  writeWorktree: { onSuccess: ['worktree'], onFailure: ['worktree'] },
} as const satisfies Record<string, OperationEffect>;

export type OperationName = keyof typeof OPERATION_EFFECTS;
