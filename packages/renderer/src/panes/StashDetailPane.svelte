<script lang="ts">
  /*
   * Stash 解放モードの下半分（決定 31）。選んだ stash の中身。
   *
   * 形はコミット詳細ペインの「変更」タブと同じ（左＝変更ファイル、右＝その diff）で、
   * その部分は components/ChangeSetPane.svelte を共用する。ここに残るのは stash に固有の見出しだけ。
   * **タブは持たない**——stash にはメタ情報がほとんど無く（作者もコミッターも自分、
   * 親も内部の都合）、1 枚に収まるものをタブで隠す理由が無い。
   *
   * 開いただけでは git を増やさない。ファイル一覧（#45）は stash を選んだ時点で
   * 1 回取ってあり、diff（#46）は行を選んだときだけ取る。
   */
  import { shell } from '../state/index.js';
  import { layoutSize } from '../lib/paneSize.svelte.js';
  import ChangeSetPane from '../components/ChangeSetPane.svelte';

  const repo = $derived(shell.repo);
  /** 選んだ stash の変更ファイルと diff（state/changeSet.svelte.ts。コミットの詳細と同じ形）。 */
  const detail = $derived(repo.stash.detail);

  const entry = $derived(repo.stash.selectedEntry);

  const fileSize = layoutSize(shell, 'stashFileListWidth');
</script>

<div class="pane stash-detail-pane">
  <div class="head">
    {#if entry === null}
      <span class="title muted">stash を選択すると中身を表示します。</span>
    {:else}
      <span class="ref">{entry.ref}</span>
      <span class="title" title={entry.message}>{entry.message}</span>
      <span class="count">
        {#if detail.files.length > 0}{detail.files.length} ファイル{/if}
      </span>
    {/if}
  </div>

  {#if entry === null}
    <p class="empty">
      上の一覧から stash を選んでください。右クリックでブランチへの展開・破棄ができます。
    </p>
  {:else}
    <ChangeSetPane
      files={detail.files}
      filesLoading={detail.filesLoading}
      listLabel="stash の変更ファイル"
      selectedPath={detail.selectedPath}
      onselect={(path) => void detail.selectPath(path)}
      diff={detail.diff}
      diffLoading={detail.diffLoading}
      size={fileSize}
      scrollSlot={'stash:' + (shell.activeId ?? '')}
      subjectKey={entry.oid}
    />
  {/if}
</div>

<style>
  .pane {
    display: flex;
    flex-direction: column;
    min-width: 0;
    min-height: 0;
    height: 100%;
    overflow: hidden;
  }

  /* コミット詳細ペインのタブ段と同じ高さ・同じ面に座る 1 行。 */
  .head {
    display: flex;
    align-items: center;
    gap: var(--app-metric-gap);
    flex: 0 0 auto;
    min-width: 0;
    padding: 6px 8px;
    background: var(--app-bg-surface);
    border-bottom: 1px solid var(--app-border-subtle);
  }

  .ref {
    flex: 0 0 auto;
    color: var(--app-text-muted);
    font-family: var(--app-font-mono);
    font-size: var(--app-font-size-mono);
  }

  .title {
    flex: 1 1 auto;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .title.muted {
    color: var(--app-text-muted);
  }

  .count {
    flex: 0 0 auto;
    color: var(--app-text-muted);
    font-family: var(--app-font-mono);
    font-size: var(--app-font-size-mono);
  }

  .empty {
    margin: 16px;
    color: var(--app-text-muted);
  }
</style>
