<script lang="ts">
  import { shell } from '../state/index.js';
  import Modal from './Modal.svelte';

  const pending = $derived(shell.pendingConfirmation);
</script>

<!--
  確認の判定は main 側が行う。renderer は 'needs-confirmation' で拒否された内容を
  そのまま表示するだけ（docs/00-decisions.md 決定 16）。
-->
{#if pending !== null}
  <Modal
    role="alertdialog"
    labelledby="confirm-title"
    describedby="confirm-message"
    onbackdrop={() => shell.cancelConfirmation()}
  >
    <h2 id="confirm-title">{pending.confirmation.title}</h2>
    <p id="confirm-message">{pending.confirmation.message}</p>
    {#if !pending.confirmation.recoverable}
      <p class="warn">この操作は取り消せません。</p>
    {/if}
    <div class="actions">
      <button onclick={() => shell.cancelConfirmation()}>キャンセル</button>
      {#if pending.secondary}
        {@const secondary = pending.secondary}
        <button
          onclick={() => {
            secondary.onClick();
            shell.cancelConfirmation();
          }}
        >
          {secondary.label}
        </button>
      {/if}
      <button class="danger" onclick={() => void shell.acceptConfirmation()}>
        {pending.confirmation.confirmLabel}
      </button>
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

  .actions {
    display: flex;
    justify-content: flex-end;
    gap: var(--app-metric-gap);
    margin-top: 16px;
  }
</style>
