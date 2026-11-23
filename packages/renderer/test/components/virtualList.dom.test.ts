import { fireEvent, render } from '@testing-library/svelte';
import { createRawSnippet, flushSync } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { VirtualWindow } from '@feathertree/base-ui';
import VirtualList from '../../src/components/VirtualList.svelte';

/*
 * 仮想化リストの骨格（VirtualList）。見るのは「見えている範囲だけを描く」「全体の高さ」
 * 「スクロールで窓が動く」「範囲の通知」。行の中身は呼ぶ側の snippet なので、ここでは番号だけを出す。
 *
 * happy-dom はレイアウトを計算しない（clientHeight は常に 0）ので、器の高さはテストで与える。
 */

const ROW = 22;
const OVERSCAN = 8;

const numbered = createRawSnippet((index: () => number, height: () => number) => ({
  render: () => `<div class="r" data-index="${String(index())}" data-height="${String(height())}">${String(index())}</div>`,
}));

function show(props: { count: number; rowHeight?: number; onrange?: (w: VirtualWindow) => void }) {
  const result = render(VirtualList, { props: { row: numbered, ...props } });
  const viewport = result.container.querySelector<HTMLDivElement>('.viewport');
  const spacer = result.container.querySelector<HTMLDivElement>('.spacer');
  if (viewport === null || spacer === null) throw new Error('器が描かれていない');
  return { ...result, viewport, spacer };
}

function rendered(container: HTMLElement): number[] {
  return [...container.querySelectorAll<HTMLElement>('.r')].map((el) => Number(el.dataset['index']));
}

/** 器の高さを与えてスクロールさせる（happy-dom はレイアウトをしないため）。 */
async function scrollTo(viewport: HTMLDivElement, top: number, height: number): Promise<void> {
  Object.defineProperty(viewport, 'clientHeight', { configurable: true, value: height });
  await fireEvent.scroll(viewport, { target: { scrollTop: top } });
  flushSync();
}

describe('VirtualList', () => {
  let tokens: HTMLStyleElement;

  beforeEach(() => {
    /*
     * 実物では tokens.css が :root に置き、器へ継承される値。行の高さはここからだけ取る。
     * happy-dom はカスタムプロパティを継承しないので、器に直接当てる規則で代える。
     */
    tokens = document.createElement('style');
    tokens.textContent = `.viewport { --app-metric-row-height: ${String(ROW)}px; }`;
    document.head.appendChild(tokens);
  });

  afterEach(() => {
    tokens.remove();
  });

  it('行の高さをトークンから取り、全体の高さ = 行数 × 行の高さ にする', () => {
    const { spacer, container } = show({ count: 1000 });
    expect(spacer.style.height).toBe(`${String(1000 * ROW)}px`);
    expect(container.querySelector<HTMLElement>('.r')?.dataset['height']).toBe(String(ROW));
  });

  it('rowHeight を渡せばトークンより優先する', () => {
    const { spacer } = show({ count: 10, rowHeight: 30 });
    expect(spacer.style.height).toBe('300px');
  });

  it('1 万行でも、見えている範囲と前後の余白の分だけを描く', async () => {
    const { viewport, container } = show({ count: 10_000 });
    await scrollTo(viewport, 0, 10 * ROW);

    const indexes = rendered(container);
    expect(indexes[0]).toBe(0);
    expect(indexes).toHaveLength(10 + OVERSCAN);
  });

  it('スクロールすると窓が動き、行は窓の先頭の位置へずらして置く', async () => {
    const { viewport, container } = show({ count: 10_000 });
    await scrollTo(viewport, 100 * ROW, 10 * ROW);

    const indexes = rendered(container);
    expect(indexes[0]).toBe(100 - OVERSCAN);
    expect(indexes.at(-1)).toBe(100 + 10 + OVERSCAN - 1);
    const rows = container.querySelector<HTMLElement>('.rows');
    expect(rows?.style.transform).toBe(`translateY(${String((100 - OVERSCAN) * ROW)}px)`);
  });

  it('末尾では行数を超えて描かない', async () => {
    const { viewport, container } = show({ count: 30 });
    await scrollTo(viewport, 25 * ROW, 10 * ROW);
    expect(rendered(container).at(-1)).toBe(29);
  });

  it('描く範囲が決まるたびに通知する（追加ページの読み込みの口）', async () => {
    const onrange = vi.fn<(w: VirtualWindow) => void>();
    const { viewport } = show({ count: 10_000, onrange });
    flushSync();
    expect(onrange).toHaveBeenCalled();
    expect(onrange.mock.lastCall?.[0]).toMatchObject({ startIndex: 0 });

    await scrollTo(viewport, 500 * ROW, 10 * ROW);
    expect(onrange.mock.lastCall?.[0]).toMatchObject({
      startIndex: 500 - OVERSCAN,
      endIndex: 500 + 10 + OVERSCAN,
    });
  });

  it('行の高さが分からない間は行を描かず、範囲も通知しない（仮の値で描いて後からずらさない）', () => {
    tokens.remove();
    const onrange = vi.fn();
    const { container, spacer } = show({ count: 100, onrange });
    flushSync();
    expect(rendered(container)).toHaveLength(0);
    expect(spacer.style.height).toBe('0px');
    expect(onrange).not.toHaveBeenCalled();
  });
});
