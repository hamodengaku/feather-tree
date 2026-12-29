<script lang="ts">
  /*
   * コミットの「変更」タブの右側の、見せ方の切り替え（決定 38）。
   * 専用の画面で見られるファイルを選んだときだけ、利用側が出す。
   */
  import type { ViewerKind } from '../lib/viewerKind.js';

  interface Props {
    kind: ViewerKind;
    /** プレーン表示にしているか。 */
    plain: boolean;
    onchange: (plain: boolean) => void;
  }

  const { kind, plain, onchange }: Props = $props();
</script>

<div class="viewer-switch">
  <div class="choices" role="group" aria-label="見せ方">
    <button type="button" class:active={plain} aria-pressed={plain} onclick={() => onchange(true)}>プレーン表示</button>
    <button type="button" class:active={!plain} aria-pressed={!plain} onclick={() => onchange(false)}>
      {kind === 'unity' ? 'Unity' : 'Excel'}
    </button>
  </div>
  <span class="meta">親コミット ↔ このコミット</span>
</div>

<style>
  .viewer-switch {
    flex: 0 0 auto;
    display: flex;
    align-items: center;
    gap: var(--app-metric-gap);
    padding: 3px 8px;
    background: var(--app-bg-surface);
    border-bottom: 1px solid var(--app-border-subtle);
    white-space: nowrap;
    overflow: hidden;
  }

  .choices {
    display: flex;
    gap: 2px;
  }

  button {
    padding: 1px 10px;
  }

  button.active {
    background: var(--app-bg-selected);
    border-color: var(--app-accent);
  }

  .meta {
    color: var(--app-text-muted);
    overflow: hidden;
    text-overflow: ellipsis;
  }
</style>
