<script lang="ts">
  import Modal from './Modal.svelte';

  interface Props {
    open: boolean;
    onclose: () => void;
  }

  const { open, onclose }: Props = $props();
</script>

<!--
  ようこそ画面の銘（nani gigantum humeris insidentes）の出典を見せるだけのダイアログ。
  遊びなので操作は無い。**どこを押しても閉じるだけ**で、状態は何も変わらない。

  器（半透明の幕 + 不透明な板）は ConfirmDialog / OptionsDialog と同じ Modal。
  重なり順は tokens.css の --app-layer-modal-* で決まる。

  板そのものも閉じる当たり判定にする（決定は無く、閉じる以外の行き先が無いため）。
  キーボードからは、板に焦点があるとき Esc でも Enter/Space でも閉じられるようにしてある。
  余白はほかのダイアログより広い（引用を読ませるだけの板なので、詰めずに置く）。
-->
{#if open}
  <Modal
    labelledby="motto-quote"
    width="min(520px, 90vw)"
    padding="22px 26px"
    focusable
    onbackdrop={onclose}
    onpanelclick={onclose}
    onpanelkeydown={(event) => {
      if (event.key === 'Escape' || event.key === 'Enter' || event.key === ' ') onclose();
    }}
  >
    <blockquote id="motto-quote" lang="la">
      Dicebat Bernardus Carnotensis nos esse quasi nanos, gigantum humeris insidentes, ut possimus
      plura eis et remotiora videre, non utique proprii visus acumine, aut eminentia corporis, sed
      quia in altum subvehimur et extollimur magnitudine gigantea.
    </blockquote>
  </Modal>
{/if}

<style>
  blockquote {
    margin: 0;
    padding-left: 14px;
    border-left: 2px solid var(--app-accent);
    color: var(--app-text-secondary);
    font-style: italic;
    line-height: 1.8;
  }
</style>
