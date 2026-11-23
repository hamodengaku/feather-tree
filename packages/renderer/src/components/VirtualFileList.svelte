<script lang="ts">
  /*
   * 作業ツリーのファイル一覧。仮想化の骨格は VirtualList が持ち、
   * ここは「未取得の行の読み込み」と「横スクロールの幅」と行の描画（FileRow）だけを持つ。
   */
  import type { FileEntryDto, StatusGroupDto } from '@feathertree/ipc';
  import { firstMissingIndex, type VirtualWindow } from '@feathertree/base-ui';
  import FileRow from './FileRow.svelte';
  import VirtualList from './VirtualList.svelte';

  interface Props {
    group: StatusGroupDto;
    entries: (FileEntryDto | undefined)[];
    total: number;
    selectedPath: string | null;
    multiSelectedPaths: ReadonlySet<string>;
    onselect: (entry: FileEntryDto, event: MouseEvent | KeyboardEvent, index: number) => void;
    ondblclick: (entry: FileEntryDto) => void;
    oncontextmenu: (entry: FileEntryDto, event: MouseEvent, index: number) => void;
    onneedpage: (offset: number) => void;
  }

  const {
    group,
    entries,
    total,
    selectedPath,
    multiSelectedPaths,
    onselect,
    ondblclick,
    oncontextmenu,
    onneedpage,
  }: Props = $props();

  /** マーカー(12px) + gap(6px) + 左右パディング(8+8px) の見込み。フォント差の誤差に備え少し余裕を持たせる。 */
  const ROW_CHROME = 38;

  let viewportEl = $state<HTMLDivElement | null>(null);
  let contentWidth = $state(0);

  let measureCanvas: HTMLCanvasElement | null = null;

  function maxTextWidth(texts: readonly string[], font: string): number {
    measureCanvas ??= document.createElement('canvas');
    const ctx = measureCanvas.getContext('2d');
    if (ctx === null) return 0;
    ctx.font = font;
    let max = 0;
    for (const t of texts) {
      const w = ctx.measureText(t).width;
      if (w > max) max = w;
    }
    return Math.ceil(max);
  }

  /**
   * 横スクロール用の幅を、取得済みの entries から測る（仮想化で画面外の行は DOM に無いため、
   * 可視範囲だけでは長いパスがスクロール中に見えたり消えたりして幅がちらつく）。
   * entries が変わるたび（追加ページ取得・タブ切替・ステージ操作など）に測り直す。
   */
  $effect(() => {
    if (viewportEl === null) return;
    const paths = entries.filter((e): e is FileEntryDto => e !== undefined).map((e) => e.path);
    if (paths.length === 0) {
      contentWidth = 0;
      return;
    }
    const font = getComputedStyle(viewportEl).font;
    contentWidth = maxTextWidth(paths, font) + ROW_CHROME;
  });

  /**
   * 描画範囲に未取得の行が入ったら、その最初の行からページを要求する。
   * entries を読んでいるので、範囲が同じでも行が差し替われば（タブ切替など）見直す。
   */
  function handleRange(view: VirtualWindow): void {
    const missing = firstMissingIndex(entries, view);
    if (missing !== null) onneedpage(missing);
  }
</script>

<VirtualList count={total} role="listbox" label={group} {contentWidth} onrange={handleRange} bind:viewport={viewportEl}>
  {#snippet row(index: number)}
    {@const entry = entries[index]}
    {#if entry === undefined}
      <div class="placeholder">読み込み中…</div>
    {:else}
      <FileRow
        {entry}
        selected={entry.path === selectedPath}
        multiSelected={multiSelectedPaths.has(entry.path)}
        onselect={(event) => onselect(entry, event, index)}
        ondblclick={() => ondblclick(entry)}
        oncontextmenu={(event) => oncontextmenu(entry, event, index)}
      />
    {/if}
  {/snippet}
</VirtualList>

<style>
  .placeholder {
    height: var(--app-metric-row-height);
    padding: 0 8px;
    color: var(--app-text-muted);
    font-size: var(--app-font-size-mono);
  }
</style>
