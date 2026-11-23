import {
  abortMerge as gitAbortMerge,
  applyHunks,
  applyStash as gitApplyStash,
  canBuildPatch,
  commit as gitCommit,
  createBranch as gitCreateBranch,
  deleteBranch as gitDeleteBranch,
  discardWorktree,
  dropStash as gitDropStash,
  fetchRemote,
  mergeBranch as gitMergeBranch,
  pullCurrent,
  pushBranch,
  pushStash,
  removeUntracked,
  stagePaths,
  switchBranch as gitSwitchBranch,
  switchToRemoteBranch as gitSwitchToRemoteBranch,
  unstagePaths,
  PatchBuildError,
  type ConflictChoice,
  type PatchDirection,
  type StashEntry,
} from '@feathertree/git';
import type { DestructiveAction } from '@feathertree/domain';
import {
  ConflictUnsupportedError,
  NoSnapshotError,
  NotUnmergedError,
  StaleDiffError,
  StaleStashError,
  TooManyPathsError,
} from './sessionErrors.js';
import type { RepositorySession } from './repositorySession.js';
import type { Revisions } from './slices.js';
import type { ConflictTarget } from './conflict/gate.js';
import { textConflictWrite, type ConflictSelection } from './conflict/text.js';
import {
  MAX_EXPLICIT_PATHS,
  filterEntries,
  partitionPaths,
  resolveTarget,
  type OperationTarget,
} from './statusView.js';

// エラーは sessionErrors.ts に置いてある（循環を避けるため）。従来どおりここからも出す
export { ConflictUnsupportedError, NoSnapshotError, NotUnmergedError, StaleDiffError, StaleStashError, TooManyPathsError };

/** 操作の結果に必ず載るもの。後始末（取り直し）まで済んだ時点の、断面ごとの世代。 */
export interface RevisedOutcome {
  readonly revs: Revisions;
}

export interface OperationOutcome extends RevisedOutcome {
  readonly affected: number;
}

/** renderer から届く「どの stash か」。oid は「一覧に出していたものと同じか」の指紋。 */
export interface StashSelection {
  /** `stash@{n}` の n。 */
  readonly index: number;
  readonly oid: string;
}

/**
 * stash を動かす操作の結果。
 *
 * **取り直した一覧をそのまま返す**のは、renderer に往復をもう 1 回させないため
 * （どの操作でも一覧は必ず取り直すので、返さないと必ず 2 回目の IPC が要る）。
 */
export interface StashOutcome extends RevisedOutcome {
  readonly stashes: readonly StashEntry[];
}

// renderer から届く「どの衝突か」の型は、テキストの形式（conflict/text.ts）に置いてある。従来どおりここからも出す
export type { ConflictSelection };

/** renderer から届く hunk / 行の指定。header と lineCount はズレ検出用の指紋。 */
export interface HunkSelection {
  readonly index: number;
  readonly header: string;
  readonly lineCount: number;
  /** hunk.lines のインデックス。null なら hunk 全体。 */
  readonly lines: readonly number[] | null;
}

/**
 * 書き込み操作。
 *
 * 重要な設計（docs/01-architecture.md 5・6 章）:
 *  - 対象は「範囲指定」で受け取り、パス一覧は**この層で**スナップショットから組み立てる。
 *    renderer が 10 万件のパス配列を送り返す必要がない。
 *  - **ここには取り直しを書かない。** どの操作もセッションの `execute` を通し、操作の後に何を取り直すかは
 *    効果表（effects.ts）が決める。操作はセッションごとに 1 つずつ順に走る。
 *  - 手続きの途中で最新の状態が要る操作（コミットの oid、stash の展開の揃え直し）だけが、
 *    `execute` が渡す口（`step.refresh`）で途中の取り直しを頼む。
 */
export class SessionOperations {
  readonly #session: RepositorySession;

  constructor(session: RepositorySession) {
    this.#session = session;
  }

  /**
   * 対応表 #5。確認不要。
   *
   * 追跡済み（競合中を含む）は `add -u`、未追跡は素の `add` に分けて打つ。
   * 素の `add` に ignore にかかる追跡済みのパスが混ざると全体が失敗するため
   * （`stagePaths` の注記）。両方が混ざるときだけ 2 プロセスになる
   * （docs/02-git-command-map.md「複数プロセスを許可する例外」）。
   */
  async stage(target: OperationTarget, signal?: AbortSignal): Promise<OperationOutcome> {
    const { value, revs } = await this.#session.execute(
      'stage',
      async () => {
        const paths = this.#resolve(target);
        const parts = partitionPaths(this.#snapshot(), paths);
        const tracked = [...parts.tracked, ...parts.unmerged];
        const untracked = parts.untracked;
        // スナップショットに無いパス（一覧が古い）は渡さない。消えたパスが 1 つ混ざるだけで
        // `add` は「pathspec did not match」で全体を失敗させるため
        if (tracked.length > 0) {
          await stagePaths(this.#session.context(signal), tracked, { trackedOnly: true });
        }
        if (untracked.length > 0) {
          await stagePaths(this.#session.context(signal), untracked);
        }
        return tracked.length + untracked.length;
      },
      signal,
    );
    return { affected: value, revs };
  }

  /** 対応表 #6。確認不要。 */
  async unstage(target: OperationTarget, signal?: AbortSignal): Promise<OperationOutcome> {
    const { value, revs } = await this.#session.execute(
      'unstage',
      async () => {
        const paths = this.#resolve(target);
        await unstagePaths(this.#session.context(signal), paths);
        return paths.length;
      },
      signal,
    );
    return { affected: value, revs };
  }

  /**
   * 対応表 #33: 選択された hunk / 行だけを index に入れる。確認不要
   * （`apply --cached` は作業ツリーに触れないので不可逆ではない）。
   */
  stageHunks(
    path: string,
    hunks: readonly HunkSelection[],
    signal?: AbortSignal,
  ): Promise<OperationOutcome> {
    return this.#applyHunks(path, hunks, 'stage', signal);
  }

  /** 対応表 #34: 選択された hunk / 行だけを index から戻す。確認不要。 */
  unstageHunks(
    path: string,
    hunks: readonly HunkSelection[],
    signal?: AbortSignal,
  ): Promise<OperationOutcome> {
    return this.#applyHunks(path, hunks, 'unstage', signal);
  }

  /**
   * 適用の直前に diff を取り直し、View が見ていたものと同じ形か確かめてから当てる
   * （docs/02-git-command-map.md「複数プロセスを許可する例外」）。
   *
   * パッチは**取り直した側**から作る。View が送ってくるのは座標と指紋だけで、
   * パッチ本体は送らせない（送らせると対象ファイルを renderer が決められてしまい、
   * パスの検証を迂回できる。docs/00-decisions.md「やらないこと」）。
   */
  async #applyHunks(
    path: string,
    hunks: readonly HunkSelection[],
    direction: PatchDirection,
    signal?: AbortSignal,
  ): Promise<OperationOutcome> {
    if (hunks.length === 0) throw new PatchBuildError('empty-selection');

    const { value, revs } = await this.#session.execute(
      direction === 'stage' ? 'stageHunks' : 'unstageHunks',
      async () => {
        const staged = direction === 'unstage';
        // バイトのままの写しも付けて取り直す（パッチはそこから組む。UTF-8 でないファイルの本文を壊さない）
        const fresh = await this.#session.getDiffForPatch(path, staged, signal, { bytewise: true });
        if (fresh === null) throw new StaleDiffError();

        // git を起動する前に、そもそも hunk 単位で扱える diff かを見る。
        // 判定は DTO の hunkStageable と同じ関数なので、UI の出し分けとずれない
        const refusal = canBuildPatch(fresh);
        if (refusal !== null) throw new PatchBuildError(refusal);

        for (const request of hunks) {
          const target = fresh.hunks[request.index];
          // ヘッダには開始行・両側の行数・関数名が入っているので、編集されればまず変わる
          if (
            target === undefined ||
            target.header !== request.header ||
            target.lines.length !== request.lineCount
          ) {
            throw new StaleDiffError();
          }
        }

        const contextLines = this.#session.diffContextLines;
        const picks = hunks.map((h) => ({ index: h.index, lines: h.lines }));
        return applyHunks(this.#session.context(signal), fresh, picks, direction, { contextLines });
      },
      signal,
    );
    return { affected: value, revs };
  }

  /**
   * 衝突 1 件を採用して作業ツリーへ書き戻す（対応表の対象外。**git は 0 プロセス**）。
   *
   * hunk の適用（#33 / #34）と同じ手順を踏む:
   *   1. 書く直前にファイルを読み直す
   *   2. 表示していたものと同じ形か照合する（違えば StaleDiffError）
   *   3. **読み直した側**から新しい本文を作る（元の行のバイト範囲の継ぎ合わせ。文字コード・改行・BOM を保つ）
   *
   * renderer から本文を受け取らないのは hunk と同じ理由（決定「やらないこと」の
   * 「パッチ文字列を renderer で組み立てない」）。届くのは座標と指紋だけ。
   *
   * インデックスには触れないので status は変わらない。**`git status` を打ち直さない**
   * （変わらないと分かっているものを取り直すのは、決定「やらないこと」に反する）。
   * 進むのは作業ツリーの世代だけ（効果表の `writeWorktree`）。
   *
   * @returns このファイルに残っている衝突の数。
   */
  async resolveConflict(
    target: ConflictTarget,
    selection: ConflictSelection,
    choice: ConflictChoice,
    signal?: AbortSignal,
  ): Promise<{ readonly remaining: number } & RevisedOutcome> {
    // 門・読み直し・照合・バイト列での書き込み・自分の書き出しの記録は、全形式で共通の骨格（conflict/writer.ts）
    const { value, revs } = await this.#session.writeConflict(textConflictWrite(target, selection, choice), { signal });
    return { remaining: value.remaining, revs };
  }

  /**
   * 対応表 #7（選択に未追跡が混ざれば → #9）。**不可逆なので確認必須。**
   *
   * **インデックスには触れない**（2026-09-19 改定、決定 16 の追記）。
   * `restore --worktree` はインデックスから作業ツリーを復元するので、ステージ済みの内容は残る。
   *
   * 以前はステージ済みの変更があると #8（`restore --staged --worktree`）へ自動で切り替えて
   * いたが、作業ツリーペインの「未ステージ」グループには**一部をステージした後さらに編集した
   * ファイル**（`staged != .` かつ `worktree != .`）も入るため、「未ステージ分を捨てる」つもりの
   * 操作がインデックスまで HEAD に戻していた。#8 は廃止（対応表では欠番）。
   * HEAD まで戻したいときは #6（ステージから戻す）→ #7（破棄）の 2 段階を踏む。
   */
  async discard(target: OperationTarget, signal?: AbortSignal): Promise<OperationOutcome> {
    const { value, revs } = await this.#session.execute(
      'discard',
      async (step) => {
        const parts = partitionPaths(this.#snapshot(), this.#resolve(target));
        // 未追跡は #7 に渡すと「pathspec did not match」、競合中は「path is unmerged」で
        // **全体が**失敗する。未追跡は #9 で消し（対応表の例外「追跡済みと未追跡が混在」）、
        // 競合中は破棄の対象にしない（解決の途中経過を黙って捨てない）。一覧に無いパスも触らない
        const tracked = parts.tracked;
        const untracked = parts.untracked;
        if (tracked.length === 0 && untracked.length === 0) {
          step.unchanged();
          return 0;
        }

        if (tracked.length > 0) {
          await discardWorktree(this.#session.context(signal), tracked);
        }
        if (untracked.length > 0) {
          await removeUntracked(this.#session.context(signal), untracked);
        }
        return tracked.length + untracked.length;
      },
      signal,
    );
    return { affected: value, revs };
  }

  /** 対応表 #9。**不可逆なので確認必須。** */
  async deleteUntracked(target: OperationTarget, signal?: AbortSignal): Promise<OperationOutcome> {
    const { value, revs } = await this.#session.execute(
      'deleteUntracked',
      async (step) => {
        const snapshot = this.#snapshot();
        const requested = new Set(this.#resolve(target));
        // 未追跡以外を誤って消さないよう、この操作は未追跡エントリだけに絞る
        const paths = filterEntries(snapshot, { group: 'untracked' })
          .map((e) => e.path)
          .filter((p) => requested.has(p));

        if (paths.length === 0) {
          step.unchanged();
          return 0;
        }

        await removeUntracked(this.#session.context(signal), paths);
        return paths.length;
      },
      signal,
    );
    return { affected: value, revs };
  }

  /** 対応表 #10 / #11。amend は確認対象。 */
  async commit(
    message: string,
    options: { readonly amend?: boolean } = {},
    signal?: AbortSignal,
  ): Promise<{ readonly oid: string | null } & RevisedOutcome> {
    const { value, revs } = await this.#session.execute(
      'commit',
      async (step) => {
        await gitCommit(this.#session.context(signal), message, options);
        /*
         * 作ったコミットの oid は、直後に取り直した status の `branch.oid` から読む。
         * 以前はコミットの後に `rev-parse HEAD` を打っていたが、対応表では #10 は 1 プロセスで、
         * #2 はどのみち打つので同じ値が手に入る（git が 1 本減る）。
         * ブランチ一覧（#3）は効果表に従って、この後にセッションが取り直す。
         */
        await step.refresh(['status']);
        return this.#session.snapshot?.head.oid ?? null;
      },
      signal,
    );
    return { oid: value, revs };
  }

  /**
   * 対応表 #12。確認不要（決定: ブランチ移動は無確認で即実行する）。
   * 未コミットの変更で上書きが発生する場合は git 自身が失敗させる（エラーメッセージで案内）。
   * 切替後は status のみ再取得する（docs/02-git-command-map.md「切替後の反映」）。
   */
  async switchBranch(branchName: string, signal?: AbortSignal): Promise<RevisedOutcome> {
    const { revs } = await this.#session.execute(
      'switchBranch',
      () => gitSwitchBranch(this.#session.context(signal), branchName),
      signal,
    );
    return { revs };
  }

  /**
   * 対応表 #47。リモートブランチ（`<remote>/<branch>`）をローカルへ取り出して切り替える。
   * リモートペインのダブルクリックの実体。確認不要（#12 と同じ扱い）。
   *
   * 切替と違い、**ローカル追跡ブランチが 1 本増える**ので一覧も取り直す。
   * 取り直さないとローカル側にその枝が出ず、現在位置の印もどこにも付かない
   * （対応表の例外「リモートブランチの取り出し後の反映: #47 → #2 → #3」）。
   */
  async switchToRemoteBranch(remoteBranch: string, signal?: AbortSignal): Promise<RevisedOutcome> {
    const { revs } = await this.#session.execute(
      'switchToRemoteBranch',
      () => gitSwitchToRemoteBranch(this.#session.context(signal), remoteBranch),
      signal,
    );
    return { revs };
  }

  /**
   * 対応表 #14。確認不要。作成して切替までを 1 git プロセスで行う（`switch -c`）。
   * push は行わない。
   *
   * 切替（#12）と違い、**ローカル枝が 1 本増える**のでブランチ一覧も取り直す（#47 と同じ理由）。
   * **作ったブランチは #3 の結果にしか現れない**ので、取り直さないとブランチペインに
   * 出ないまま現在ブランチの印だけが消える
   * （対応表の例外「ブランチ作成（作成して切替）後の反映: #14 → #2 → #3」）。
   */
  async createBranch(name: string, startPoint: string, signal?: AbortSignal): Promise<RevisedOutcome> {
    const { revs } = await this.#session.execute(
      'createBranch',
      () => gitCreateBranch(this.#session.context(signal), name, startPoint),
      signal,
    );
    return { revs };
  }

  /**
   * 対応表 #35。現在のブランチへ <branchName> を取り込む。確認が必要（決定 16）。
   *
   * 切替・作成と違い、ブランチ一覧も取り直す。マージで HEAD が進むと
   * 一覧側の ahead/behind が実際とずれるため（docs/02-git-command-map.md「マージ後の反映」）。
   * コンフリクトは git が exit != 0 で返し、競合ファイルは作業ツリーに残る
   * （失敗しても status は取り直す。効果表の `mergeBranch`）。
   * 自動 abort はしない（利用者が外部ツールで解決するか、自分で abort する）。
   */
  async mergeBranch(branchName: string, signal?: AbortSignal): Promise<RevisedOutcome> {
    const { revs } = await this.#session.execute(
      'mergeBranch',
      () => gitMergeBranch(this.#session.context(signal), branchName),
      signal,
    );
    return { revs };
  }

  /**
   * 対応表 #51: 試行中のマージを取り消す（Unity モード・Excel 差分モードの「マージをキャンセル」。決定 32・34）。
   * **確認必須**（解消の途中経過とマージで入った変更が消える）。
   *
   * 作業ツリーと index がマージ前に戻るので status は取り直す（#51 → #2）。HEAD は動かないので #3 は打たない。
   * 抱えている未マージの比較（Excel・Unity）は、status を取り直した時点で作業ツリーの世代が進むので作り直される。
   */
  async abortMerge(signal?: AbortSignal): Promise<RevisedOutcome> {
    const { revs } = await this.#session.execute(
      'abortMerge',
      async () => {
        await gitAbortMerge(this.#session.context(signal));
        // マージ前に戻ったので、「前回の自分の書き出しと同じ」の記録も意味を失う
        this.#session.forgetOwnWrites();
      },
      signal,
    );
    return { revs };
  }

  /**
   * 対応表 #16。ローカルブランチだけを消す（リモートには触れない）。
   *
   * `force` が偽なら `-d`。未マージで断られたら git の `BranchNotMergedError` をそのまま投げ、
   * main が確認（delete-unmerged-branch）に読み替える。確認を経たら `force` で `-D`。
   * 作業ツリーも HEAD も動かないので **status は取り直さない**。一覧からは 1 本消えるので #3 は取り直す
   * （対応表の例外「ブランチ削除後の反映: #16 → #3」）。
   */
  async deleteBranch(branchName: string, force: boolean, signal?: AbortSignal): Promise<RevisedOutcome> {
    const { revs } = await this.#session.execute(
      'deleteBranch',
      () => gitDeleteBranch(this.#session.context(signal), branchName, force),
      signal,
    );
    return { revs };
  }

  /*
   * リモート操作（対応表 #22〜#25）。3 つとも確認は不要（決定 16 — 確認が要るのは
   * 強制プッシュだけで、それは未実装）。
   *
   * 3 つとも実行後に status とブランチ一覧を取り直す。リモート追跡ブランチが動けば
   * ahead/behind が必ず変わり、取り直さないとブランチペインの数字が嘘になるため
   * （docs/02-git-command-map.md「フェッチ / プル / プッシュ後の反映」）。
   */

  /** 対応表 #22。作業ツリーは動かないが、追跡ブランチが動くので一覧は取り直す。 */
  async fetch(remote: string, signal?: AbortSignal): Promise<RevisedOutcome> {
    const { revs } = await this.#session.execute(
      'fetch',
      () => fetchRemote(this.#session.context(signal), remote),
      signal,
    );
    return { revs };
  }

  /**
   * 対応表 #23。上流が無ければ git 自身が失敗する（先回りして判定しない）。
   * 競合で落ちても status と一覧は取り直す（効果表の `pull`）。
   */
  async pull(signal?: AbortSignal): Promise<RevisedOutcome> {
    const { revs } = await this.#session.execute('pull', () => pullCurrent(this.#session.context(signal)), signal);
    return { revs };
  }

  /** 対応表 #24 / #25。setUpstream が真なら --set-upstream を付ける。 */
  async push(remote: string, branch: string, setUpstream: boolean, signal?: AbortSignal): Promise<RevisedOutcome> {
    const { revs } = await this.#session.execute(
      'push',
      () => pushBranch(this.#session.context(signal), remote, branch, setUpstream),
      signal,
    );
    return { revs };
  }

  /* ---------------------------------------------------------------- stash（決定 31） */

  /**
   * 対応表 #27: 追跡済みの変更と未追跡ファイルを**すべて** stash に退避する（決定 31。
   * 2026-11-01 改訂）。確認不要（退避した内容は stash に残るので不可逆ではない）。
   *
   * 失敗しても #2 は取り直す（効果表の `saveStash`。失敗の理由を確かめる前に、画面を実際の状態へ合わせておく）。
   * 失敗時の #28 は呼び出し側が打つ——例外で返る経路に一覧を載せられないため。
   *
   * メッセージの検証（制御文字・長さ）は main が済ませている前提
   * （domain の `stashMessage.ts`。`git config` の値と同じで、ここが実質の唯一の防壁）。
   */
  async saveStash(message: string, signal?: AbortSignal): Promise<StashOutcome> {
    const { value, revs } = await this.#session.execute(
      'saveStash',
      async (step) => {
        await pushStash(this.#session.context(signal), message);
        // #27 → #2 → #28 の順を保つ
        await step.refresh(['status']);
        return this.#session.listStashes(signal);
      },
      signal,
    );
    return { revs, stashes: value };
  }

  /**
   * 対応表 #29 / #30: stash をブランチへ展開する。確認不要。
   *
   * `drop` が真なら `pop`（展開して一覧から消す）、偽なら `apply`（展開して残す）。
   * **どちらも `--index` は付けない**（理由は決定 31 と git 層の `applyStash` のコメント）。
   * そのうえで**新しくステージ済みになったパスだけを未ステージへ戻す**——素の git は新規ファイルだけを
   * ステージ済みで戻すので、そこだけ食い違うため（下の `#unstageRestored`）。
   *
   * 展開すると作業ツリーが動くので #2 は必須。一覧が変わるのは `pop` のときだけなので、
   * `apply` では #28 を打ち直さず**照合で取った一覧をそのまま返す**
   * （「変わらないと分かっているものを取り直さない」）。
   */
  async applyStash(
    selection: StashSelection,
    drop: boolean,
    signal?: AbortSignal,
  ): Promise<StashOutcome> {
    const { value, revs } = await this.#session.execute(
      drop ? 'popStash' : 'applyStash',
      async (step) => {
        const verified = await this.#verifyStash(selection, signal);
        // 揃え直す対象を決めるには、展開の**前**のステージ済み集合が要る
        const stagedBefore = this.#stagedPaths();

        await gitApplyStash(this.#session.context(signal), selection.index, drop);

        // 揃え直す対象は、展開の**後**の status からしか分からない
        await step.refresh(['status']);
        if (await this.#unstageRestored(stagedBefore, signal)) await step.refresh(['status']);

        return drop ? this.#session.listStashes(signal) : verified;
      },
      signal,
    );
    return { revs, stashes: value };
  }

  /**
   * 展開で**新しくステージ済みになったパスだけ**を未ステージへ戻す（決定 31 の追記）。
   *
   * 素の `stash pop` / `apply` は、変更（`M`）と削除（`D`）は未ステージで戻すが、
   * **新規ファイル（`A`）だけはステージ済みで戻す**（index に載せないと「新規ファイルがある」ことを
   * 表現できないという git の都合。実測は docs/02-git-command-map.md の表）。
   * そのままだと「退避したものが、解放すると新規ファイルだけステージ済みで返る」
   * という食い違いになるので、#6 を 1 回だけ打って揃える。
   *
   * **全ステージ済みを対象にしてはいけない。** 展開の前から利用者が自分でステージしていた分は
   * pop を跨いでもそのまま残る（実測）ので、まとめて戻すと**他人の作業を巻き戻す**ことになる。
   * 前後の差を取って、増えた分だけに絞る。
   *
   * 増えていなければ git は 1 プロセスも増えない（変更だけの stash が該当する）。
   *
   * @returns 戻したか（戻したなら、呼び出し側が status を取り直す）。
   */
  async #unstageRestored(stagedBefore: ReadonlySet<string>, signal?: AbortSignal): Promise<boolean> {
    const restored = [...this.#stagedPaths()].filter((p) => !stagedBefore.has(p));
    if (restored.length === 0) return false;
    await unstagePaths(this.#session.context(signal), restored);
    return true;
  }

  /**
   * いまステージ済みのパス。
   *
   * 判定は `ordinary` / `renamed` で `staged !== '.'`。
   * 未追跡・無視・未マージは「ステージ済み」の対象にしない——未追跡はそもそも index に無く、
   * 未マージは `restore --staged` の相手として意味が違う（解決は利用者の仕事。決定 30）。
   */
  #stagedPaths(): ReadonlySet<string> {
    const snapshot = this.#session.snapshot;
    if (snapshot === null) return new Set();
    return new Set(
      snapshot.entries
        .filter((e) => (e.kind === 'ordinary' || e.kind === 'renamed') && e.staged !== '.')
        .map((e) => e.path),
    );
  }

  /**
   * 対応表 #31: stash を破棄。**不可逆なので確認必須。**
   *
   * **#2 は打たない。** `drop` は reflog から 1 件外すだけで、index も作業ツリーも動かない
   * （取り直しても同じ status が返る）。一覧からは消えるので #28 だけ取り直す。
   */
  async dropStash(selection: StashSelection, signal?: AbortSignal): Promise<StashOutcome> {
    const { value, revs } = await this.#session.execute(
      'dropStash',
      async () => {
        await this.#verifyStash(selection, signal);
        await gitDropStash(this.#session.context(signal), selection.index);
        return this.#session.listStashes(signal);
      },
      signal,
    );
    return { revs, stashes: value };
  }

  /**
   * 打つ直前に #28 を取り直し、renderer が指した `stash@{n}` が本当にその stash かを確かめる。
   *
   * hunk 適用の前に diff を取り直すのと同じ手順だが、**こちらは外さないと不可逆**である点が違う。
   * 決定 14 によりファイル監視もポーリングもしないので、手元の一覧は
   * 「別のターミナルで stash を積んだ／落とした」だけで簡単に古くなる。
   * 番号はそのたびにずれるので、番号だけを信じると**別の stash を pop / drop する**。
   *
   * @returns 取り直した一覧（呼び出し側が結果として使い回せる）。
   */
  async #verifyStash(
    selection: StashSelection,
    signal?: AbortSignal,
  ): Promise<readonly StashEntry[]> {
    if (!Number.isSafeInteger(selection.index) || selection.index < 0) {
      throw new StaleStashError('stash の指定が不正です。');
    }

    const stashes = await this.#session.listStashes(signal);
    const found = stashes.find((s) => s.index === selection.index);
    if (found === undefined || found.oid !== selection.oid) throw new StaleStashError();
    return stashes;
  }

  /**
   * この操作に必要な確認の種類。null なら確認不要。
   * 破棄の確認は 1 種類だけ（2026-09-19、#8 の廃止に伴う）。
   */
  static confirmationFor(
    operation:
      | 'stage'
      | 'unstage'
      | 'discard'
      | 'deleteUntracked'
      | 'commit'
      | 'merge'
      | 'abortMerge'
      | 'deleteBranch'
      | 'stashSave'
      | 'stashApply'
      | 'stashDrop',
    context: { readonly amend?: boolean } = {},
  ): DestructiveAction | null {
    switch (operation) {
      case 'discard':
        return 'discard-changes';
      case 'deleteUntracked':
        return 'delete-untracked';
      case 'commit':
        return context.amend === true ? 'amend-pushed-commit' : null;
      case 'merge':
        return 'merge-branch';
      case 'abortMerge':
        return 'abort-merge';
      // 呼ぶのは `-d` が未マージで断ったときだけ（マージ済みの削除は確認しない。対応表 #16）
      case 'deleteBranch':
        return 'delete-unmerged-branch';
      /*
       * stash（決定 31）。確認が要るのは破棄だけ。
       * 保存は内容が stash に残り、展開は作業ツリーへ足すだけなので、どちらも不可逆ではない
       * （決定 16 —「不可逆なもの、および履歴が動くもののみ確認する」）。
       */
      case 'stashDrop':
        return 'stash-drop';
      case 'stashSave':
      case 'stashApply':
      case 'stage':
      case 'unstage':
        return null;
    }
  }

  #snapshot() {
    const snapshot = this.#session.snapshot;
    if (snapshot === null) throw new NoSnapshotError();
    return snapshot;
  }

  #resolve(target: OperationTarget): readonly string[] {
    if (target.kind === 'paths' && target.paths.length > MAX_EXPLICIT_PATHS) {
      throw new TooManyPathsError(target.paths.length, MAX_EXPLICIT_PATHS);
    }
    return resolveTarget(this.#snapshot(), target);
  }
}
