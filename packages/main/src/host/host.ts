import { join } from 'node:path';
import {
  SessionOperations,
  assertConflictTarget,
  describeAction,
  requireUnmerged as coreRequireUnmerged,
  type ConflictTarget,
  gitInstallGuide,
  type AppSettings,
  type CommandLog,
  type DestructiveAction,
  type GitLocation,
  type GitVersionCheck,
  type InternalRecord,
  type Layout,
  type Preferences,
  type RepositorySession,
  type RepositorySettings,
  type SessionManager,
  type TerminalLaunch,
  type Workspace,
} from '@feathertree/core';
import { assertInsideRoot, assertRealPathInsideRoot } from '@feathertree/base-core';
import type { ConfirmationDto, PayloadOf } from '@feathertree/base-contract';
import type { AppInfoDto, Contract } from '@feathertree/ipc';
import { HandlerError } from '../errors.js';
import type { UpdateCheckDeps } from '../updateCheck.js';

/**
 * main の窓口が外から受け取るもの（docs/08-refactor-plan.md 4.3）。
 *
 * electron の型を含めないので、**Electron を起動せずにテストできる**。
 * 下回りへの登録（ipcMain）と、ここに注入する実物は `host/electron.ts` が持つ。
 */
export interface HostDeps {
  readonly appInfo: () => AppInfoDto;
  readonly git: () => GitLocation | null;
  readonly gitVersion: () => GitVersionCheck | null;
  /** GIT_SSH_COMMAND に埋める ssh の絶対パス（決定 13 の追記）。未検出なら null。 */
  readonly sshPath: () => string | null;
  /**
   * 設定の読み書き（docs/08-refactor-plan.md 4.9）。区分ごと・項目単位の口だけを持つ。
   * 実物は core の `AppSettingsStore`（そのまま満たす）。テストはファイルを使わない入れ物に差し替える。
   */
  readonly settings: SettingsPort;
  /**
   * 好みが書き換わった後に呼ぶ（OS が描くタイトルバーの塗り直しなど、Electron に触る後始末のため）。
   * 機能のハンドラを Electron 非依存に保つので、ここで注入する。
   */
  readonly afterPreferencesChange: (before: Preferences, after: Preferences) => void;
  readonly reloadGit: () => Promise<void>;
  readonly sessions: () => SessionManager | null;
  readonly commandLog: () => CommandLog;
  /** フォルダ選択。キャンセルなら null。 */
  readonly pickDirectory: () => Promise<string | null>;
  /** ファイル選択（設定画面の git.exe / SSH 秘密鍵）。キャンセルなら null。 */
  readonly pickFile: (kind: 'git-executable' | 'ssh-private-key') => Promise<string | null>;
  /** renderer への通知。名前と中身の型は契約（`contract.events`）から決まる。 */
  readonly emit: Emit;
  /** OS 既定のアプリでファイル／フォルダを開く。失敗時はエラー文字列を返す（throw しない）。 */
  readonly openPath: (absolutePath: string) => Promise<string>;
  /** エクスプローラでそのファイルを選択した状態で開く。 */
  readonly showItemInFolder: (absolutePath: string) => void;
  /**
   * そのリポジトリをどのターミナルで開くか（決定 26）。null なら開けるものが無い。
   * 判断は core の locateTerminal が持つ。ここで注入にしているのは、
   * 開発機に何が入っているかでテスト結果が変わらないようにするため。
   */
  readonly resolveTerminal: (cwd: string) => Promise<TerminalLaunch | null>;
  /** ターミナルを 1 つ起動する。起動の成否は待たない。 */
  readonly launchTerminal: (launch: TerminalLaunch, cwd: string) => void;
  /** 更新通知（決定 29）が外界に触れる口。 */
  readonly update: UpdateCheckDeps & {
    /** 既定のブラウザで開く。渡すのは main が組み立てた検証済みの URL だけ。 */
    readonly openExternal: (url: string) => Promise<void>;
  };
}

/** 設定の読み書きの口。core の `AppSettingsStore` が満たす形。 */
export interface SettingsPort {
  readonly current: AppSettings;
  readonly layout: Layout;
  updatePreferences(patch: Partial<Preferences>): Promise<Preferences>;
  updateLayout(patch: Partial<Layout>): Promise<Layout>;
  updateWorkspace(patch: Partial<Workspace>): Promise<Workspace>;
  updateRepository(root: string, patch: Partial<RepositorySettings>): Promise<AppSettings>;
  updateInternal(patch: Partial<InternalRecord>): Promise<InternalRecord>;
}

/** renderer への通知の口。 */
export type Emit = <K extends keyof Contract['events'] & string>(
  name: K,
  payload: PayloadOf<Contract['events'][K]>,
) => void;

/** ハンドラに渡る、呼び出し 1 回ぶんの文脈。 */
export interface Ctx {
  /** この呼び出しの中止の口。タブを閉じたとき・アプリの終了時に引かれる。 */
  readonly signal: AbortSignal;
  /** 確認を経た呼び出しか（`confirm(token)` から来たときだけ true）。 */
  readonly confirmed: boolean;
  /**
   * 確認を main 側で強制する（決定 16）。
   *
   * renderer が確認せずに呼んだら 'needs-confirmation' で断る。「表示するだけ」ではなく
   * ここで止めるので、UI の不具合で破壊操作が通ることがない。null なら確認は要らない。
   */
  requireConfirmed(action: DestructiveAction | null): void;
  /** `DestructiveAction` ではない確認（実行されうるファイルを開く、など）。 */
  requireConfirmation(confirmation: ConfirmationDto): void;
}

/** 機能のハンドラが共有する道具。セッションの引き当てと、入力の意味の検査。 */
export interface Host {
  readonly deps: HostDeps;
  /** git が見つかっていなければ git-not-found で断る。 */
  sessions(): SessionManager;
  /** そのタブが無ければ no-session で断る。 */
  session(id: string): RepositorySession;
  ops(id: string): SessionOperations;
  /** renderer 由来の相対パスがリポジトリ配下であることを確かめて、そのまま返す。 */
  inRoot(session: RepositorySession, path: string): string;
  /** リポジトリ配下であることを確かめて、絶対パスにして返す。 */
  absolute(session: RepositorySession, path: string): string;
  /**
   * **実体パス**もリポジトリ配下であることを確かめる（ジャンクション越えの禁止）。
   *
   * 文字列の検査だけでは、ワークツリー内のジャンクション（Windows では無権限で作れる）越しに
   * リポジトリ外の実ファイルを指されても素通りしてしまう。OS のファイルシステムをそのまま辿る操作
   * （shell 系・作業ツリーへの直接書き込み）の直前でだけ使う。
   */
  realInRoot(session: RepositorySession, path: string): Promise<string>;
  /**
   * そのパスが status のスナップショットで未マージと報告されているか。
   *
   * **画面がマーカー表示に切り替わる条件と、main が読み書きを許す条件を同じスナップショットから取る**
   * ことで、両者がずれない。
   */
  requireUnmerged(session: RepositorySession, path: string): void;
  /**
   * 未マージのファイルへ作業ツリーを直接書く操作（テキスト・Excel・Unity の採用。決定 30・32・34）の共通の門。
   * パス（文字列と実体）がリポジトリの中で、status のスナップショットで未マージと報告されていることを確かめる。
   * 中身は core の `assertConflictTarget`（全形式で同じ 1 つ）。通れば印を返し、core の書き戻しはその印しか受け付けない。
   *
   * 最後の条件が要。これが無いと、renderer の不具合や細工で**リポジトリ内の任意のファイル**を
   * 書き換えられてしまう（git 経由の操作と違い、git 自身の検証が働かないため）。
   */
  conflictTarget(session: RepositorySession, path: string): Promise<ConflictTarget>;
  /**
   * `-` 始まりの名前を拒否する（3-A / 3-B）。
   *
   * `.git/config` の `[remote "--upload-pack=..."]` のように、悪意あるリポジトリの設定は
   * git のリファレンス名検証を通らない文字列をリモート名・ブランチ名にできる。
   * 一覧照合だけでは「悪意あるリポジトリが作った一覧に載っている」ことしか保証しないので、
   * **一覧照合と先頭 `-` 拒否の二重防御**にする（git 層の `--` 区切りとも多重化）。
   */
  rejectLeadingDash(label: string, value: string): void;
  /** renderer が送ってきたリモート名を、main が持っている一覧と突き合わせる。 */
  knownRemote(session: RepositorySession, remote: string): string;
  /** 同じくローカルブランチ名。 */
  knownLocalBranch(session: RepositorySession, name: string): string;
  /** そのタブの走行中の呼び出しを全部止める。タブを閉じたときに呼ぶ。 */
  abortSession(id: string): void;
}

/** 走行中の呼び出しの中止口の台帳。鍵はセッション id（セッションに属さないものは GLOBAL）。 */
export class AbortRegistry {
  static readonly GLOBAL = '@global';
  readonly #buckets = new Map<string, Set<AbortController>>();

  /** 中止口を 1 つ発行する。`release` を必ず呼ぶこと。 */
  acquire(key: string): { readonly signal: AbortSignal; release(): void } {
    const controller = new AbortController();
    let bucket = this.#buckets.get(key);
    if (bucket === undefined) {
      bucket = new Set();
      this.#buckets.set(key, bucket);
    }
    bucket.add(controller);
    const owned = bucket;
    return {
      signal: controller.signal,
      release: () => {
        owned.delete(controller);
        if (owned.size === 0 && this.#buckets.get(key) === owned) this.#buckets.delete(key);
      },
    };
  }

  abort(key: string): void {
    const bucket = this.#buckets.get(key);
    if (bucket === undefined) return;
    this.#buckets.delete(key);
    for (const controller of bucket) controller.abort();
  }

  abortAll(): void {
    const buckets = [...this.#buckets.values()];
    this.#buckets.clear();
    for (const bucket of buckets) {
      for (const controller of bucket) controller.abort();
    }
  }
}

/** 文脈を作る（呼び出し 1 回ぶん）。 */
export function createCtx(signal: AbortSignal, confirmed: boolean): Ctx {
  const requireConfirmation = (confirmation: ConfirmationDto): void => {
    if (confirmed) return;
    throw new HandlerError({ kind: 'needs-confirmation', message: confirmation.title, confirmation });
  };
  return {
    signal,
    confirmed,
    requireConfirmation,
    requireConfirmed(action) {
      if (action === null) return;
      requireConfirmation({ action, ...describeAction(action) });
    },
  };
}

export function createHostTools(deps: HostDeps, aborts: AbortRegistry): Host {
  const sessions = (): SessionManager => {
    const manager = deps.sessions();
    if (manager === null) {
      throw new HandlerError({
        kind: 'git-not-found',
        message: 'git が見つかりません。' + gitInstallGuide().short,
      });
    }
    return manager;
  };

  const session = (id: string): RepositorySession => {
    const found = sessions().get(id);
    if (found === null) {
      throw new HandlerError({ kind: 'no-session', message: 'リポジトリのタブが見つかりません。' });
    }
    return found;
  };

  const inRoot = (target: RepositorySession, path: string): string => {
    assertInsideRoot(target.root, path);
    return path;
  };

  // 判定は core の門と同じもの（未マージでなければ NotUnmergedError。種別と文言は以前の 'internal' と同じ）
  const requireUnmerged = (target: RepositorySession, path: string): void => coreRequireUnmerged(target, path);

  const rejectLeadingDash = (label: string, value: string): void => {
    if (value.startsWith('-')) {
      throw new HandlerError({ kind: 'internal', message: label + '「' + value + '」は使用できません。' });
    }
  };

  return {
    deps,
    sessions,
    session,
    ops: (id) => new SessionOperations(session(id)),
    inRoot,
    absolute: (target, path) => join(target.root, inRoot(target, path)),
    realInRoot: (target, path) => assertRealPathInsideRoot(target.root, join(target.root, inRoot(target, path))),
    requireUnmerged,
    conflictTarget: (target, path) => assertConflictTarget(target, path),
    rejectLeadingDash,
    knownRemote(target, remote) {
      rejectLeadingDash('リモート名', remote);
      if (!target.remotes.includes(remote)) {
        throw new HandlerError({ kind: 'internal', message: 'リモート「' + remote + '」がありません。' });
      }
      return remote;
    },
    knownLocalBranch(target, name) {
      rejectLeadingDash('ブランチ名', name);
      const found = target.branches.some((b) => !b.isRemote && b.shortName === name);
      if (!found) {
        throw new HandlerError({ kind: 'internal', message: 'ブランチ「' + name + '」がありません。' });
      }
      return name;
    },
    abortSession: (id) => aborts.abort(id),
  };
}
