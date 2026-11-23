<script lang="ts">
  /*
   * コミットログモードの上半分（決定 27）。グラフ付きのコミットリスト。
   *
   * 履歴は**コミットログモードが見えているときにだけ**取る。差分モードでいる限り #20 は走らない
   * （見えていないもののために git を起動しない）。取りに行くのは状態層（state/log.svelte.ts の `LogStore`）で、
   * モードに入った瞬間・タブを切り替えた瞬間に、まだ取っていなければ取る。
   * 取得済みならキャッシュを見せるだけで IPC は呼ばない（タブ切替の規約）。
   */
  import { shell } from '../state/index.js';
  import VirtualCommitList from '../components/VirtualCommitList.svelte';

  const repo = $derived(shell.repo);
</script>

<div class="pane commit-log-pane">
  <header>
    <h2>コミットログ</h2>
    <span class="meta">
      {#if repo.log.commits.length > 0}
        {repo.log.commits.length} 件{repo.log.complete ? '（すべて）' : ''}
      {/if}
    </span>
    <!-- 範囲は #20 の --all / HEAD。設定はアプリ全体で 1 つ（切り替えると取り直す） -->
    <label class="scope" title="オンにすると、今いるブランチから辿れるコミットだけを表示します（git log HEAD）">
      <input
        type="checkbox"
        checked={shell.preferences?.logCurrentBranchOnly ?? false}
        disabled={repo.log.loading}
        onchange={(e) => void shell.setLogCurrentBranchOnly(e.currentTarget.checked)}
      />
      現在のブランチ履歴のみを表示
    </label>
    <button
      class="reload"
      disabled={shell.busy || repo.log.loading || shell.activeId === null}
      title="履歴だけを取り直す（git log）"
      onclick={() => void repo.log.reload()}
    >
      再読み込み
    </button>
  </header>

  {#if shell.activeId === null}
    <p class="empty">リポジトリを開くと履歴を表示します。</p>
  {:else if repo.log.commits.length === 0}
    <p class="empty">{repo.log.loading ? '読み込み中…' : 'コミットがありません。'}</p>
  {:else}
    <VirtualCommitList
      commits={repo.log.commits}
      branches={repo.refs.branches}
      selectedOid={repo.log.selectedCommit}
      complete={repo.log.complete}
      loading={repo.log.loading}
      onselect={(oid) => void repo.log.select(oid)}
      onneedmore={() => void repo.log.loadMore()}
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

  header {
    display: flex;
    align-items: center;
    gap: var(--app-metric-gap);
    padding: 6px 8px;
    background: var(--app-bg-surface);
    border-bottom: 1px solid var(--app-border-subtle);
  }

  h2 {
    margin: 0;
    font-size: var(--app-font-size-ui);
    font-weight: 600;
    white-space: nowrap;
  }

  .meta {
    flex: 1 1 auto;
    min-width: 0;
    color: var(--app-text-muted);
    font-size: var(--app-font-size-mono);
  }

  .scope {
    flex: 0 0 auto;
    display: flex;
    align-items: center;
    gap: 4px;
    color: var(--app-text-secondary);
    font-size: var(--app-font-size-mono);
    white-space: nowrap;
  }

  .scope input {
    margin: 0;
  }

  .reload {
    flex: 0 0 auto;
    font-size: var(--app-font-size-mono);
    padding: 1px 8px;
  }

  .empty {
    margin: 16px;
    color: var(--app-text-muted);
  }
</style>
