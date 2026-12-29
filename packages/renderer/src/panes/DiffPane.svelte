<script lang="ts">
  /*
   * 差分モードの右ペイン。**作業ツリーの差分を「ステージする／戻す」ための道具**で、
   * hunk ボタンと 1 行モード（対応表 #33 / #34）を持つ。
   *
   * 通常の diff の行描画は components/DiffView.svelte（コミット・stash の詳細と共用）で、
   * ここからは hunk ボタン（hunkActions）と 1 行モード（linePick）を差し込む。
   * 読み取り専用の利用側は何も差し込まない（過去のコミットからはステージできないため）。
   * コンフリクトマーカーの表示・Excel の行単位の比較・案内文は、作業ツリーにしか無いのでここに残す。
   */
  import type { ConflictChoiceDto, ConflictLineDto, ConflictSectionDto } from '@feathertree/ipc';
  import { shell } from '../state/index.js';
  import { hunkAllowsLines, singleLineSelection, wholeHunkSelection } from '../lib/diffSelection.js';
  import { isOpenableExcelPath } from '../lib/excelPath.js';
  import { rememberScroll } from '../lib/scrollMemory.js';
  import DiffView from '../components/DiffView.svelte';
  import ExcelRowDiffView from '../components/ExcelRowDiffView.svelte';
  import MediaPreview from '../components/MediaPreview.svelte';

  const repo = $derived(shell.repo);

  const diff = $derived(repo.tree.diff);
  /** Excel ファイル（決定 33）。行の diff ではなく行単位の比較を出し、Excel モードへの口を添える。 */
  const excelRows = $derived(repo.tree.excelRowDiff);
  /** 画像・音声（決定 37）。行の差分の代わりに、変更後の中身を出す。 */
  const media = $derived(repo.tree.media);
  const excelPath = $derived(
    repo.tree.selected !== null && isOpenableExcelPath(repo.tree.selected.path) ? repo.tree.selected.path : null,
  );
  const lineCount = $derived(diff?.hunks.reduce((n, h) => n + h.lines.length, 0) ?? 0);
  const staged = $derived(repo.tree.selected?.side === 'staged');
  /** Stash 保存モードの一覧から選んだ（HEAD → 作業ツリーの 1 本。#52）。 */
  const combined = $derived(repo.tree.selected?.side === 'combined');

  /* ---------------------------------------------------------------- コンフリクト */

  /**
   * 未マージのファイルを選んでいるとき、この右ペインは diff ではなく
   * **作業ツリーに書かれたコンフリクトマーカー**を出す（`git diff` は未マージに
   * 結合 diff しか出さず、マーカーの中身が読めないため）。
   */
  const conflict = $derived(repo.tree.conflict);
  const unmerged = $derived(repo.tree.selectedUnmerged);
  const conflictCount = $derived(conflict?.sections.length ?? 0);

  /**
   * 採用のボタンを出してよいか。
   *
   * マーカーの対応が取れない（入れ子・閉じていない）ファイルは読めたところまでを
   * 表示するだけにして、**採用はさせない**。中途半端に書き戻すと本文が壊れるので、
   * そこは外部ツールの仕事にする。main 側も同じ条件で断る。
   */
  const canResolve = $derived(conflict !== null && !conflict.malformed && !conflict.binary);

  /**
   * 採り方は 4 つだけ。「片側を採る」2 つと「両方を残す」2 つ（違いは挿入の順序）。
   * これより込み入った解決（片側の一部だけを採る等）はアプリでは扱わない。
   */
  const CHOICES: readonly {
    readonly choice: ConflictChoiceDto;
    readonly label: string;
    readonly title: string;
  }[] = [
    { choice: 'ours', label: 'ours', title: '自分の側（現在のブランチ）だけを残す' },
    { choice: 'theirs', label: 'theirs', title: '相手の側（取り込む側）だけを残す' },
    { choice: 'ours-theirs', label: '両方 ours→theirs', title: '両方を残す。ours を先に置く' },
    { choice: 'theirs-ours', label: '両方 theirs→ours', title: '両方を残す。theirs を先に置く' },
  ];

  /** ラベルはマーカーの後ろの文字列。git が付けなかった場合（空）は側の名前で代用する。 */
  function sideLabel(label: string, fallback: string): string {
    return label.length === 0 ? fallback : label;
  }

  /**
   * 衝突の見出し。
   *
   * **1 行の文字列として組み立てる。** 置き場の `.hunk-text` は横スクロールに耐えるため
   * `white-space: pre` なので、テンプレート側で改行して書くとその改行がそのまま描画される。
   */
  function sectionTitle(section: ConflictSectionDto, position: number, total: number): string {
    const sides = `${sideLabel(section.ourLabel, 'ours')} ↔ ${sideLabel(section.theirLabel, 'theirs')}`;
    return `衝突 ${String(position)}/${String(total)}・${String(section.startLine)}〜${String(section.endLine)} 行 ／ ${sides}`;
  }

  async function resolve(section: ConflictSectionDto, choice: ConflictChoiceDto): Promise<void> {
    if (shell.busy) return;
    await repo.tree.resolveConflict(section, choice);
  }

  /**
   * hunk / 行の操作ができるか。判定は main（canBuildPatch）に任せて、ここでは結果を見るだけ。
   * Stash 保存モードの combined の diff は main が常に偽で返す（index を挟まない 1 本なので）。
   */
  const hunkOps = $derived(diff !== null && diff.hunkStageable);
  const actionLabel = $derived(staged ? 'アンステージ' : 'ステージ');

  /**
   * 「1 行だけ」モードにしている hunk の添字。null なら通常表示。
   *
   * 行のクリックはこのモード中だけ効く。モードは同時に 1 つだけで、
   * 背景を強調する場所が常に 1 か所に限られるので、今どこを行単位で
   * 触っているのかが一目で分かる。
   */
  let lineModeHunk = $state<number | null>(null);

  /** ファイルを選び直したら行モードから抜ける（hunk の添字は別ファイルでは意味を持たない）。 */
  const fileKey = $derived(
    repo.tree.selected === null ? '' : `${repo.tree.selected.path}:${repo.tree.selected.side}`,
  );
  $effect(() => {
    void fileKey;
    lineModeHunk = null;
  });

  /**
   * スクロールは**別のファイルを表示したときだけ**先頭へ戻す（lib/scrollMemory.ts）。
   * ステージ済み側と未ステージ側は中身が別物なので「別のファイル」として扱う（fileKey に含む）。
   * 中身は diff / conflict / Excel の行比較 / 画像・音声のどれか 1 つ（state/tree.svelte.ts の `DiffContent` で排他）。
   *
   * 中身を取りに行くのは状態層（`RepoStore.sync`）。タブを見せた・モードに入った・選択を替えたときに、
   * 出ている中身が選択と食い違っていれば取り直す。
   */
  const scrollReady = $derived(
    !repo.tree.diffLoading && repo.tree.diffIsCurrent && (diff !== null || conflict !== null || excelRows !== null || media !== null),
  );

  /** 出ている中身が選択中のファイルのものでなければ、中身は出さずに読み込み中として扱う。 */
  const showLoading = $derived(repo.tree.diffLoading || (repo.tree.selected !== null && !repo.tree.diffIsCurrent));

  /**
   * 実際に行モードが効いている hunk。
   *
   * 1 行適用するたびに差分を取り直すので、hunk が消えて数が減ることがある。
   * 添字が範囲外になったら通常表示へ戻す。
   */
  const activeLineHunk = $derived(
    lineModeHunk !== null && diff !== null && lineModeHunk < diff.hunks.length ? lineModeHunk : null,
  );

  /** DiffView へ渡す 1 行モード。選べる行（追加・削除の行）のクリックで、その 1 行を適用する。 */
  const linePick = $derived(
    activeLineHunk === null
      ? null
      : {
          hunkIndex: activeLineHunk,
          title: `クリックでこの 1 行を${actionLabel}`,
          onpick: (hunkIndex: number, lineIndex: number) => void applyLine(hunkIndex, lineIndex),
        },
  );

  function toggleLineMode(hunkIndex: number): void {
    lineModeHunk = activeLineHunk === hunkIndex ? null : hunkIndex;
  }

  /** hunk ヘッダのボタン。行モード中でも常にその hunk 全体を対象にする。 */
  async function applyWholeHunk(hunkIndex: number): Promise<void> {
    if (diff === null) return;
    const hunks = wholeHunkSelection(diff, hunkIndex);
    if (staged) await repo.tree.unstageHunks(hunks);
    else await repo.tree.stageHunks(hunks);
  }

  /** 行モード中のクリック。溜めずに、その場で 1 行だけ適用する。 */
  async function applyLine(hunkIndex: number, lineIndex: number): Promise<void> {
    if (diff === null || shell.busy) return;
    const hunks = singleLineSelection(diff, hunkIndex, lineIndex);
    if (staged) await repo.tree.unstageHunks(hunks);
    else await repo.tree.stageHunks(hunks);
  }
</script>

<!--
  hunk 見出しの右上のボタン（DiffView の hunkActions）。置き方と「マウスを乗せるまで隠す」は DiffView が持つ。
  行モードを選べるのは、main が行単位の適用を許した hunk だけ。
-->
{#snippet hunkButtons(hunkIndex: number)}
  {@const lineMode = activeLineHunk === hunkIndex}
  {#if diff !== null && hunkAllowsLines(diff, hunkIndex)}
    <button
      class="hunk-line-mode"
      class:active={lineMode}
      aria-pressed={lineMode}
      disabled={shell.busy}
      title={lineMode ? 'もう一度押すと通常表示に戻る' : `行をクリックして 1 行ずつ${actionLabel}する`}
      onclick={() => toggleLineMode(hunkIndex)}
    >
      1行だけ{actionLabel}
    </button>
  {/if}
  <button
    class="hunk-action"
    disabled={shell.busy}
    title="この hunk をまとめて{actionLabel}"
    onclick={() => void applyWholeHunk(hunkIndex)}
  >
    hunk を{actionLabel}
  </button>
{/snippet}

<!-- コンフリクトは「どちらの側か」だけが要るので、行番号は作業ツリーの 1 列だけ -->
{#snippet conflictCells(line: ConflictLineDto)}
  <span class="no">{line.lineNo}</span>
  <span class="text">{line.text}</span>
{/snippet}

<div class="pane">
  <header>
    <h2>{repo.tree.selected?.path ?? '差分'}</h2>
    {#if showLoading}
      <!-- 本文と同じく、別のファイルの行数などを見出しに出さない -->
    {:else if unmerged}
      <span class="meta conflict">
        コンフリクト{#if conflictCount > 0}・{conflictCount} 件{/if}
      </span>
    {:else if excelRows !== null}
      <span class="meta">HEAD ↔ 作業ツリー（行単位の比較）</span>
    {:else if media !== null}
      <span class="meta">{staged ? 'ステージ済み' : combined ? '退避されるもの' : '未ステージ'}・変更後</span>
    {:else if diff !== null}
      <span class="meta">
        {combined ? 'HEAD ↔ 作業ツリー（退避されるもの）' : staged ? 'ステージ済み' : '未ステージ'}
        {#if diff.truncated}・打ち切り{/if}
        {#if lineCount > 0}・{lineCount} 行{/if}
      </span>
    {/if}
  </header>

  <div
    class="body"
    use:rememberScroll={{ slot: 'diff:' + (shell.activeId ?? ''), key: fileKey, ready: scrollReady }}
  >
    {#if excelPath !== null && !unmerged}
      <!-- 見出しの下に 1 行だけ置く（見出しの中に置くと長いパスに押し出される） -->
      <div class="excel-open">
        <button onclick={() => void shell.openInExcelMode(excelPath)}>Excel モードで開く</button>
        <span>旧版と新版を Excel の見た目で左右に並べて見られます。</span>
      </div>
    {:else if excelPath !== null}
      <!-- 未マージ（決定 34）。Excel モードでは自分側 ｜ 相手側を並べ、セル・ファイル単位で採用できる -->
      <div class="excel-open">
        <button onclick={() => void shell.openInExcelMode(excelPath)}>Excel モードで解消する</button>
        <span>自分側と相手側を Excel の見た目で左右に並べ、採用する側を選べます。</span>
      </div>
    {/if}
    {#if showLoading}
      <p class="empty">読み込み中…</p>
    {:else if repo.tree.selected === null}
      <p class="empty">ファイルを選択すると差分を表示します。</p>
    {:else if unmerged}
      {#if conflict === null}
        <p class="empty">
          ファイルが作業ツリーにありません（削除との衝突）。残すならステージ、消すなら破棄してください。
        </p>
      {:else if conflict.binary}
        <p class="empty">
          {excelPath !== null
            ? 'バイナリファイルのコンフリクトです。上の「Excel モードで解消する」から採用する側を選べます。'
            : 'バイナリファイルのコンフリクトです。外部ツールで解決してください。'}
        </p>
      {:else if conflict.sections.length === 0}
        <p class="empty">
          コンフリクトマーカーは残っていません。ステージすると解決済みとして記録されます。
        </p>
      {:else}
        <p class="notice" class:warn={conflict.malformed}>
          {#if conflict.malformed}
            マーカーの対応が取れていません（入れ子か、閉じていないマーカーがあります）。
            このファイルは外部ツールで解決してください。
          {:else}
            マージで衝突しています。採る側を選ぶと作業ツリーのファイルを書き換えます。
            これより細かい解決が要るときは外部ツールを使ってください。
            <strong>ステージするまで解決済みにはなりません。</strong>
          {/if}
        </p>

        <div class="diff">
          {#each conflict.sections as section, i (section.index)}
            <div class="hunk conflict">
              <div class="hunk-header">
                <span class="hunk-text">{sectionTitle(section, i + 1, conflict.sections.length)}</span>
                {#if canResolve}
                  <div class="hunk-buttons">
                    {#each CHOICES as pick (pick.choice)}
                      <button
                        class="hunk-action"
                        disabled={shell.busy}
                        title={pick.title}
                        onclick={() => void resolve(section, pick.choice)}
                      >
                        {pick.label}
                      </button>
                    {/each}
                  </div>
                {/if}
              </div>
              <div class="hunk-lines">
                {#each section.lines as line, k (k)}
                  <div class="line c-{line.kind}">{@render conflictCells(line)}</div>
                {/each}
                {#if section.truncated}
                  <div class="line c-context">
                    <span class="no"></span>
                    <span class="text">（行数上限によりここから省略されました）</span>
                  </div>
                {/if}
              </div>
            </div>
          {/each}
        </div>
      {/if}
    {:else if excelRows !== null}
      <ExcelRowDiffView diff={excelRows} />
    {:else if media !== null}
      <MediaPreview {media} />
    {:else if repo.tree.mediaError !== null}
      <p class="empty">プレビューを読み込めませんでした。{repo.tree.mediaError.message}</p>
    {:else if diff === null}
      <p class="empty">差分はありません。</p>
    {:else}
      <!-- hunk の操作は、main が許したとき（hunkStageable）だけ差し込む -->
      <DiffView {diff} boxed hunkActions={hunkOps ? hunkButtons : undefined} {linePick} />
    {/if}
  </div>
</div>

<style>
  .pane {
    display: flex;
    flex-direction: column;
    min-height: 0;
    /* main.panes のグリッドアイテムそのもの。min-width の既定は auto（= min-content 幅）なので、
       トラックを狭めると中身が隣のペインへはみ出して描画される。0 にして必ずトラック内へ収める。 */
    min-width: 0;
    height: 100%;
    overflow: hidden;
  }

  header {
    display: flex;
    align-items: baseline;
    gap: var(--app-metric-gap);
    padding: 6px 8px;
    background: var(--app-bg-surface);
    border-bottom: 1px solid var(--app-border-subtle);
    overflow: hidden;
  }

  h2 {
    margin: 0;
    font-size: var(--app-font-size-ui);
    font-weight: 600;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .meta {
    flex: 0 0 auto;
    color: var(--app-text-muted);
    font-size: var(--app-font-size-mono);
  }

  .body {
    flex: 1 1 auto;
    min-height: 0;
    overflow: auto;
  }

  .empty {
    margin: 16px;
    color: var(--app-text-muted);
  }

  /* 「Excel モードで開く」の帯。横スクロールしても表示領域の左端に留まる */
  .excel-open {
    position: sticky;
    left: 0;
    display: flex;
    align-items: center;
    gap: var(--app-metric-gap);
    padding: 4px 8px;
    border-bottom: 1px solid var(--app-border-subtle);
    background: var(--app-bg-surface);
    color: var(--app-text-secondary);
    font-size: var(--app-font-size-ui);
    white-space: nowrap;
  }

  .meta.conflict {
    color: var(--app-text-conflict);
    font-weight: 700;
  }

  /*
    コンフリクトの説明帯。ペインの先頭に 1 回だけ出す。
    横スクロールしても読めるよう、幅は表示領域に合わせて折り返す（.diff の max-content に載せない）。
  */
  .notice {
    /* 横スクロールしても読めるよう、表示領域の左端に貼り付ける（.hunk-text と同じ理由） */
    position: sticky;
    left: 0;
    margin: 0;
    padding: 6px 8px;
    color: var(--app-text-secondary);
    background: var(--app-bg-raised);
    border-bottom: 1px solid var(--app-border-subtle);
    line-height: 1.5;
  }

  .notice.warn {
    color: var(--app-text-conflict);
  }

  /*
    ここから下はコンフリクトマーカーの表示（通常の diff は components/DiffView.svelte）。
    箱・見出し・行の寸法は DiffView と同じ値にして、見た目をそろえてある。
  */
  .diff {
    font-family: var(--app-font-mono);
    font-size: var(--app-font-size-mono);
    line-height: 17px;
    min-width: max-content;
  }

  /*
    衝突 1 つ分の箱。幅は .diff（min-width: max-content）に従うので、
    横に長いファイルでは右の枠線が画面外に出る。上・下・左が見えれば
    ひとかたまりだと分かるので、それで足りるものとする。
    触っていなくてもひとかたまりだと分かるよう、枠は常に出す（ホバーで色を変えない）。
  */
  .hunk.conflict {
    outline: 1px solid var(--app-text-conflict);
    outline-offset: -1px;
  }

  .hunk-header {
    display: flex;
    align-items: center;
    gap: var(--app-metric-gap);
    padding: 2px 8px;
    color: var(--app-text-secondary);
    background: var(--app-bg-raised);
    border-top: 1px solid var(--app-border-subtle);
    border-bottom: 1px solid var(--app-border-subtle);
  }

  /* 横スクロールしても @@ の表示が消えないよう、文字だけ左端に貼り付ける */
  .hunk-text {
    position: sticky;
    left: 8px;
    white-space: pre;
  }

  /*
    ボタンは「箱の内側の右上」に置く。箱の幅は最長行に合わせて画面より広くなりうるので、
    margin-left: auto で右端まで送ったうえで sticky で表示領域の右端に引き戻す。
    これで横スクロールの位置に関係なく必ず押せる。
  */
  .hunk-buttons {
    position: sticky;
    right: 4px;
    margin-left: auto;
    display: flex;
    flex: 0 0 auto;
    gap: 4px;
  }

  /*
    コンフリクトの採用ボタンは常に出す（diff の hunk ボタンのようにホバーまで隠さない）——
    衝突の解消はこの画面の主目的であり、マウスを乗せるまで気づけない作りにはしない。
  */
  .hunk-buttons button {
    font-size: var(--app-font-size-mono);
    line-height: 1.4;
    padding: 0 6px;
    white-space: nowrap;
  }

  .hunk.conflict .hunk-header {
    color: var(--app-text-conflict);
  }

  /*
    衝突の各側。追加・削除（緑／赤）とは別の色にする——
    どちらも「消える側」ではないので、diff の色を流用すると意味を読み違える。
  */
  .line.c-ours {
    background: var(--app-conflict-ours-bg);
  }

  .line.c-theirs {
    background: var(--app-conflict-theirs-bg);
  }

  .line.c-base {
    background: var(--app-bg-raised);
  }

  .line.c-base .text {
    color: var(--app-text-muted);
  }

  .line.c-marker {
    background: var(--app-bg-raised);
  }

  .line.c-marker .text {
    color: var(--app-text-conflict);
    font-weight: 700;
  }

  .hunk-lines {
    display: contents;
  }

  .line {
    display: flex;
    white-space: pre;
  }

  .no {
    flex: 0 0 auto;
    width: 46px;
    padding-right: 8px;
    text-align: right;
    color: var(--app-text-muted);
    user-select: none;
  }

  /* diff の hunk ボタン（hunkButtons。DiffView の見出しに差し込む）の、行モード中の見た目 */
  .hunk-line-mode.active {
    border-color: var(--app-accent);
    color: var(--app-accent);
    font-weight: 700;
  }
</style>
