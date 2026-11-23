<script lang="ts">
  /*
   * Stash 保存モードの、作業ツリーペイン下端の箱（決定 31）。
   *
   * 差分モードのコミット欄と**同じ場所・同じ形**に座る。上のファイル一覧と右の差分ペインは
   * 同じ実体を使い続けるが、このモードでは**退避されるものを確かめるプレビュー**で、
   * ステージ操作の口は出さない（決定 31。2026-11-01 改訂）。
   *
   * **保存されるのは一覧に出ているものすべて**（`git stash push --include-untracked`）。
   * ステージの有無は関係なく、ignore されていない未追跡ファイルも入る。
   */
  import { describeStashMessageRejection, validateStashMessage } from '@feathertree/domain';
  import { shell } from '../state/index.js';

  const repo = $derived(shell.repo);

  /** 退避される件数。一覧（#2）に出ているもの＝ stash に入るもの。 */
  const totalCount = $derived(repo.tree.summary?.counts.total ?? 0);

  /**
   * 保存できない理由。ボタンを灰色にするだけでは何が足りないか分からないので、
   * 1 行で出す（足りているときは null で、その行ごと出さない）。
   */
  const blockedReason = $derived.by(() => {
    if (totalCount === 0) return '退避する変更がありません。';
    const checked = validateStashMessage(repo.stash.message);
    if (checked.ok) return null;
    // 空のときは入力欄向けの短い文言。それ以外は main が断るときと同じ文言
    return checked.reason === 'empty' ? 'メッセージを入力してください。' : describeStashMessageRejection(checked.reason);
  });
</script>

<section class="stash-save">
  <textarea
    bind:value={repo.stash.message}
    placeholder="stash のメッセージ（後で一覧から探す手がかりになります）"
    rows="4"
    spellcheck="false"
  ></textarea>

  <p class="note">
    上の <strong>{totalCount}</strong> 件をすべて退避します（ステージの有無は関係ありません。未追跡ファイルも入ります）。
  </p>

  <div class="actions">
    <span class="reason">{blockedReason ?? ''}</span>
    <button disabled={!repo.stash.canSave} onclick={() => void repo.stash.save()}>すべて stash に保存</button>
  </div>
</section>

<style>
  .stash-save {
    display: flex;
    flex: 0 0 auto;
    flex-direction: column;
    gap: 6px;
    padding: 8px;
    background: var(--app-bg-surface);
  }

  .stash-save textarea {
    resize: vertical;
    min-height: 60px;
  }

  .note {
    margin: 0;
    color: var(--app-text-secondary);
    font-size: var(--app-font-size-mono);
  }

  .actions {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--app-metric-gap);
  }

  /* 押せない理由。ボタンの左に置き、長ければ端から隠す（ボタンの幅は動かさない）。 */
  .reason {
    flex: 1 1 auto;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    color: var(--app-text-muted);
    font-size: var(--app-font-size-mono);
  }
</style>
