import type { CommitFileChangeDto, FileDiffDto, FtErrorDto, Result } from '@feathertree/ipc';
import { Resource } from '../lib/resource.svelte.js';

const EMPTY_FILES: readonly CommitFileChangeDto[] = [];

export interface ChangeSetOptions<S> {
  /** 対象の同一性（コミットなら oid）。 */
  readonly keyOf: (subject: S) => string;
  /** 対象の変更ファイル一覧を取る。 */
  readonly files: (subject: S) => Promise<Result<readonly CommitFileChangeDto[]>>;
  /** 対象の中の 1 ファイルの diff を取る。 */
  readonly diff: (subject: S, path: string) => Promise<Result<FileDiffDto | null>>;
  /** そのファイルの diff が要るか（ほかの見せ方をしている間は取らない。決定 38）。省けば常に要る。 */
  readonly wantsDiff?: (path: string) => boolean;
  /** 取得の失敗を知らせる先。 */
  readonly onError: (error: FtErrorDto) => void;
}

/**
 * 「変更ファイルの一覧 + 選んだ 1 ファイルの diff」（docs/08-refactor-plan.md 4.5）。
 *
 * コミットの詳細と stash の詳細は、対象（コミットか stash か）が違うだけで同じ形をしている。
 * 以前は同じ流れ（対象を選ぶ → 一覧を取る → ファイルを選ぶ → diff を取る、追い越された応答は捨てる）を
 * 2 回書いていた。
 */
export class ChangeSet<S> {
  readonly #keyOf: (subject: S) => string;
  readonly #wantsDiff: (path: string) => boolean;
  readonly #files: Resource<S, readonly CommitFileChangeDto[]>;
  readonly #diff: Resource<{ readonly subject: S; readonly path: string }, FileDiffDto | null>;

  /** いま見ている対象。 */
  #subject = $state<S | null>(null);
  /** 選択中のファイル。 */
  selectedPath = $state<string | null>(null);

  constructor(options: ChangeSetOptions<S>) {
    this.#keyOf = options.keyOf;
    this.#wantsDiff = options.wantsDiff ?? (() => true);
    this.#files = new Resource({
      fetch: (subject) => options.files(subject),
      keyOf: options.keyOf,
      onError: options.onError,
    });
    this.#diff = new Resource({
      fetch: ({ subject, path }) => options.diff(subject, path),
      keyOf: ({ subject, path }) => options.keyOf(subject) + '\n' + path,
      onError: options.onError,
    });
  }

  get subject(): S | null {
    return this.#subject;
  }

  get files(): readonly CommitFileChangeDto[] {
    return this.#files.shows(this.#subject) ? (this.#files.value ?? EMPTY_FILES) : EMPTY_FILES;
  }

  get filesLoading(): boolean {
    return this.#files.loading;
  }

  get #diffKey(): { readonly subject: S; readonly path: string } | null {
    const subject = this.#subject;
    const path = this.selectedPath;
    return subject === null || path === null ? null : { subject, path };
  }

  get diff(): FileDiffDto | null {
    return this.#diff.shows(this.#diffKey) ? this.#diff.value : null;
  }

  get diffLoading(): boolean {
    return this.#diff.loading;
  }

  /**
   * 対象を替える。変更ファイル一覧を 1 回だけ取る。同じ対象なら何もしない。
   * 前の対象のファイル選択と diff は意味を持たないので、飛んでいる要求ごと捨てる。
   */
  async show(subject: S | null): Promise<void> {
    const current = this.#subject;
    if (subject !== null && current !== null && this.#keyOf(subject) === this.#keyOf(current)) return;
    this.#subject = subject;
    this.selectedPath = null;
    this.#diff.clear();
    await this.#files.ensure(subject);
  }

  /**
   * ファイルを選ぶ。そのファイルの diff を取る。出している（読んでいる）ファイルを選び直しても取り直さない
   * （同じ内容で置き換えるとスクロールが先頭に戻る）。失敗していれば再試行になる。
   */
  async selectPath(path: string): Promise<void> {
    if (this.#subject === null) return;
    this.selectedPath = path;
    await this.syncDiff();
  }

  /** 選んでいるファイルの diff を、要るときだけ取る。要らなくなっていれば手放す。 */
  async syncDiff(): Promise<void> {
    const path = this.selectedPath;
    await this.#diff.ensure(path !== null && this.#wantsDiff(path) ? this.#diffKey : null);
  }

  /** 見ているものを畳む。飛んでいる要求も無効にする。 */
  clear(): void {
    this.#subject = null;
    this.selectedPath = null;
    this.#files.clear();
    this.#diff.clear();
  }
}
