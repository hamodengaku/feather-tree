<script lang="ts">
  /*
   * 「左に変更ファイルの一覧、分割線、右にそのファイルの diff」（docs/08-refactor-plan.md 4.10）。
   *
   * コミット詳細の「変更」タブ（panes/CommitDetailPane.svelte）と stash の詳細（panes/StashDetailPane.svelte）が使う。
   * 状態は state/changeSet.svelte.ts の `ChangeSet` が持ち、ここは props で受けた値を描くだけ
   * （`shell` には頼らない。利用側のペインが取り出して渡す）。
   *
   * コミットの詳細は、右側に見せ方の切り替え（toolbar）と Unity / Excel の画面（viewer）を差し込む（決定 38）。
   *
   * 右の diff は読み取り専用で、DiffView に操作の口を何も渡さない（過去のコミットや stash からはステージできないため）。
   */
  import type { Snippet } from 'svelte';
  import type { CommitFileChangeDto, FileDiffDto } from '@feathertree/ipc';
  import SplitPane from './SplitPane.svelte';
  import DiffView from './DiffView.svelte';
  import type { PaneSize } from '../lib/paneSize.svelte.js';
  import { changeLabel, changeStatusClass } from '../lib/changeFile.js';
  import { rememberScroll } from '../lib/scrollMemory.js';

  interface Props {
    files: readonly CommitFileChangeDto[];
    filesLoading: boolean;
    /** 一覧が空のときの文言。呼び出し側の文脈（マージコミット等）で変わる。 */
    filesEmptyText?: string | undefined;
    /** 一覧の aria-label。 */
    listLabel: string;
    selectedPath: string | null;
    /** 行をクリック・Enter・Space したとき。 */
    onselect: (path: string) => void;
    /** 行を右クリックしたとき。省くとメニューを出さない。 */
    oncontextmenu?: ((event: MouseEvent, path: string) => void) | undefined;
    diff: FileDiffDto | null;
    diffLoading: boolean;
    /** 一覧の幅。呼ぶ側が `layoutSize(shell, キー)` で作る（キーはコミットと stash で別）。 */
    size: PaneSize;
    /** スクロール位置を覚える枠（ペインの種類 + タブ id）。lib/scrollMemory.ts */
    scrollSlot: string;
    /** 見ている対象（コミット・stash）の同一性。選んだファイルと組にして、変わったときだけ先頭へ戻す。 */
    subjectKey: string;
    /** 右側の上端に置く 1 行。省くと出さない。 */
    toolbar?: Snippet | undefined;
    /** diff の代わりに右側へ出す中身。省くと diff を出す。 */
    viewer?: Snippet | undefined;
  }

  const {
    files,
    filesLoading,
    filesEmptyText = '変更ファイルはありません。',
    listLabel,
    selectedPath,
    onselect,
    oncontextmenu,
    diff,
    diffLoading,
    size,
    scrollSlot,
    subjectKey,
    toolbar,
    viewer,
  }: Props = $props();

  /** 表示中のファイルの同一性。これが変わったときだけ先頭へ戻す。 */
  const scrollKey = $derived(selectedPath === null ? '' : subjectKey + ':' + selectedPath);
</script>

<div class="changes" style:grid-template-columns="{size.value}px 6px minmax(200px, 1fr)">
  <div class="file-list">
    {#if filesLoading}
      <p class="empty">読み込み中…</p>
    {:else if files.length === 0}
      <p class="empty">{filesEmptyText}</p>
    {:else}
      <div role="listbox" aria-label={listLabel}>
        {#each files as file (file.path)}
          <div
            class="file-row"
            class:selected={file.path === selectedPath}
            role="option"
            aria-selected={file.path === selectedPath}
            tabindex="-1"
            title={changeLabel(file)}
            onclick={() => onselect(file.path)}
            oncontextmenu={oncontextmenu === undefined ? undefined : (event) => oncontextmenu(event, file.path)}
            onkeydown={(event) => {
              if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault();
                onselect(file.path);
              }
            }}
          >
            <span class="status {changeStatusClass(file.status)}">{file.status}</span>
            <span class="path">{changeLabel(file)}</span>
          </div>
        {/each}
      </div>
    {/if}
  </div>

  <SplitPane {size} />

  <div class="diff-side">
    {@render toolbar?.()}{#if viewer !== undefined}
      <div class="viewer">{@render viewer()}</div>
    {:else}
      <div class="body" use:rememberScroll={{ slot: scrollSlot, key: scrollKey, ready: !diffLoading && diff !== null }}>
        {#if diffLoading}
          <p class="empty">読み込み中…</p>
        {:else if diff === null}
          <p class="empty">{selectedPath === null ? 'ファイルを選択すると差分を表示します。' : '差分はありません。'}</p>
        {:else}
          <DiffView {diff} />
        {/if}
      </div>
    {/if}
  </div>
</div>

<style>
  .changes {
    flex: 1 1 auto;
    display: grid;
    min-height: 0;
  }

  .file-list {
    display: flex;
    flex-direction: column;
    min-width: 0;
    min-height: 0;
    overflow: auto;
    border-right: 1px solid var(--app-border-subtle);
  }

  .empty {
    margin: 16px;
    color: var(--app-text-muted);
  }

  .file-row {
    display: flex;
    align-items: center;
    gap: var(--app-metric-gap);
    height: var(--app-metric-row-height);
    padding: 0 8px;
    white-space: nowrap;
    cursor: default;
  }

  .file-row:hover {
    background: var(--app-bg-hover);
  }

  .file-row.selected {
    background: var(--app-bg-selected);
  }

  .file-row:focus-visible {
    outline: 1px solid var(--app-accent);
    outline-offset: -1px;
  }

  .status {
    flex: 0 0 auto;
    width: 34px;
    font-family: var(--app-font-mono);
    font-size: var(--app-font-size-mono);
  }

  .status.added {
    color: var(--app-text-added);
  }

  .status.removed {
    color: var(--app-text-removed);
  }

  .status.modified {
    color: var(--app-text-modified);
  }

  .status.moved {
    color: var(--app-text-untracked);
  }

  .path {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .diff-side {
    display: flex;
    flex-direction: column;
    min-width: 0;
    min-height: 0;
  }

  /* 中の画面は自分でスクロールする。高さをここで決めて、はみ出させない */
  .viewer {
    flex: 1 1 auto;
    display: grid;
    grid-template: minmax(0, 1fr) / minmax(0, 1fr);
    min-width: 0;
    min-height: 0;
    overflow: hidden;
  }

  .body {
    flex: 1 1 auto;
    min-width: 0;
    min-height: 0;
    overflow: auto;
  }
</style>
