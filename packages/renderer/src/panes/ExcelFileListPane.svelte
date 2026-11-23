<script lang="ts">
  /*
   * Excel 差分モード（決定 33）の左の一覧。ブランチペインの位置に座り、縦帯の折り畳みボタンで畳める。
   *
   * 出すのは変更のある .xlsx / .xlsm（と、案内だけを出す .xls / .xlsb）。main が status の
   * スナップショットを拡張子で絞ったもので、**git は 0 プロセス**。`~$` のロックファイルは main が除く。
   * 行の描画は作業ツリーペインと同じ FileRow（状態の印の付け方を揃える）。
   */
  import type { ExcelFileEntryDto } from '@feathertree/ipc';
  import FileRow from '../components/FileRow.svelte';
  import VirtualList from '../components/VirtualList.svelte';
  import { shell } from '../state/index.js';

  /** いま見せているタブの Excel 差分の状態（タブを替えれば別の状態を指す）。 */
  const ex = $derived(shell.repo.excel);
  const NO_MULTI: ReadonlySet<string> = new Set();

  const files = $derived(ex.files);
  /** 行の同一性はパス（一覧が入れ替わっても、同じファイルの行は同じ DOM を使う）。 */
  const keyOf = (index: number): unknown => files[index]?.path ?? index;

  function choose(entry: ExcelFileEntryDto): void {
    void ex.select(entry.path);
  }
</script>

<section class="excel-files" aria-label="Excel ファイル">
  <header>
    <h2>Excel</h2>
    <span class="meta" title="比較は常に HEAD と作業ツリー（ステージ済み／未ステージを区別しません）">HEAD ↔ 作業ツリー</span>
    <span class="count">{files.length}</span>
  </header>

  {#if !ex.filesLoaded}
    <p class="empty">読み込み中…</p>
  {:else if files.length === 0}
    <p class="empty">変更のある Excel / CSV ファイルはありません。</p>
  {:else}
    <VirtualList count={files.length} role="listbox" label="変更のある Excel / CSV ファイル" key={keyOf}>
      {#snippet row(index: number)}
        {@const entry = files[index]}
        {#if entry !== undefined}
          <div class:unopenable={!entry.openable} title={entry.openable ? undefined : 'この形式（.xls / .xlsb）は表示できません'}>
            <FileRow
              {entry}
              selected={entry.path === ex.selectedPath}
              multiSelected={NO_MULTI.has(entry.path)}
              onselect={() => choose(entry)}
              ondblclick={() => choose(entry)}
              oncontextmenu={() => undefined}
            />
          </div>
        {/if}
      {/snippet}
    </VirtualList>
    {#if ex.filesTruncated}
      <p class="notice">一覧が長すぎるため、先頭の一部だけを出しています。</p>
    {/if}
  {/if}
</section>

<style>
  .excel-files {
    display: flex;
    flex-direction: column;
    min-width: 0;
    min-height: 0;
    height: 100%;
    overflow: hidden;
    background: var(--app-bg-surface);
  }

  header {
    display: flex;
    align-items: baseline;
    gap: 6px;
    padding: 6px 8px;
    border-bottom: 1px solid var(--app-border-subtle);
    white-space: nowrap;
  }

  h2 {
    margin: 0;
    font-size: var(--app-font-size-ui);
    font-weight: 600;
  }

  .meta {
    flex: 1 1 auto;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    color: var(--app-text-muted);
    font-size: var(--app-font-size-mono);
  }

  .count {
    color: var(--app-text-muted);
    font-size: var(--app-font-size-mono);
  }

  .unopenable {
    opacity: 0.55;
  }

  .empty {
    margin: 0;
    padding: 12px;
    color: var(--app-text-secondary);
    font-size: var(--app-font-size-ui);
  }

  .notice {
    margin: 0;
    padding: 4px 8px;
    border-top: 1px solid var(--app-border-subtle);
    color: var(--app-text-muted);
    font-size: var(--app-font-size-mono);
  }
</style>
