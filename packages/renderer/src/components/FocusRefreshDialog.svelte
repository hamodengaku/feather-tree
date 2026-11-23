<script lang="ts">
  import { shell } from '../state/index.js';
  import Modal from './Modal.svelte';

  const visible = $derived(
    shell.focusRefreshPrompt !== null && shell.focusRefreshPrompt.sessionId === shell.activeId,
  );
</script>

<!--
  refocusUpdateMode が 'modal' のときだけ、ウィンドウ復帰時に main から送られてくる通知を受けて表示する。
  タブ切替後に古い通知が別タブに対して出ないよう、activeId と一致する場合だけ表示する。
  器（幕・板・影）は Modal。
-->
{#if visible}
  <Modal role="alertdialog" labelledby="focus-refresh-title" onbackdrop={() => shell.dismissFocusRefreshPrompt()}>
    <h2 id="focus-refresh-title">更新の確認</h2>
    <p>ウィンドウがアクティブになりました。最新の状態に更新しますか？</p>
    <div class="actions">
      <button onclick={() => shell.dismissFocusRefreshPrompt()}>しない</button>
      <button onclick={() => void shell.acceptFocusRefreshPrompt()}>更新</button>
    </div>
  </Modal>
{/if}

<style>
  h2 {
    margin: 0 0 10px;
    font-size: 15px;
  }

  p {
    margin: 0 0 8px;
    color: var(--app-text-secondary);
    line-height: 1.6;
  }

  .actions {
    display: flex;
    justify-content: flex-end;
    gap: var(--app-metric-gap);
    margin-top: 16px;
  }
</style>
