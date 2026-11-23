<script lang="ts">
  /*
   * 「コミット&プッシュ」の確認（2026-09-30）。
   *
   * ConfirmDialog（決定 16、main が判定する不可逆操作の確認）とは別物にしてある。
   * プッシュは対応表で確認不要の操作で、これは利用者が一括実行を選んだときの
   * 念押しにすぎないため、main の確認の仕組みに載せない。「再表示しない」で切れ、
   * オプション > 環境タブで戻せる（設定 confirmCommitAndPush、アプリ全体で 1 つ）。
   */
  import { shell } from '../state/index.js';
  import Modal from './Modal.svelte';

  const repo = $derived(shell.repo);

  let dontShowAgain = $state(false);

  $effect(() => {
    if (shell.commitPushConfirmOpen) dontShowAgain = false;
  });
</script>

{#if shell.commitPushConfirmOpen}
  <Modal
    role="alertdialog"
    labelledby="commit-push-title"
    describedby="commit-push-message"
    onbackdrop={() => repo.tree.cancelCommitAndPush()}
  >
    <h2 id="commit-push-title">コミット&プッシュ</h2>
    <p id="commit-push-message" class="warn">プッシュの取り消しは困難です！</p>
    <p>本当に一括実行しますか？</p>
    <label class="check">
      <input type="checkbox" bind:checked={dontShowAgain} />
      <span>再表示しない</span>
    </label>
    <div class="actions">
      <button onclick={() => repo.tree.cancelCommitAndPush()}>キャンセル</button>
      <button class="danger" onclick={() => void repo.tree.acceptCommitAndPush(dontShowAgain)}>実行する</button>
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

  .warn {
    color: var(--app-text-danger);
  }

  .check {
    display: flex;
    align-items: center;
    gap: 6px;
    margin-top: 12px;
    color: var(--app-text-secondary);
  }

  .check input {
    margin: 0;
  }

  .actions {
    display: flex;
    justify-content: flex-end;
    gap: var(--app-metric-gap);
    margin-top: 16px;
  }
</style>
