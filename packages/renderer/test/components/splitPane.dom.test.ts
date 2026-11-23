import { fireEvent, render } from '@testing-library/svelte';
import { flushSync } from 'svelte';
import { describe, expect, it, vi } from 'vitest';
import { LAYOUT_SIZES, type LayoutSizeKey } from '@feathertree/domain';
import SplitPane from '../../src/components/SplitPane.svelte';
import { PaneSize, layoutSize, type LayoutSizeStore } from '../../src/lib/paneSize.svelte.js';

/*
 * 分割線（SplitPane）と寸法 1 つの持ち方（PaneSize / layoutSize）。
 * 見るのは「表の最小・最大に収まる」「ドラッグ中は保存しない」「離したら 1 回だけ保存を頼む」。
 * 保存先は偽物を渡す（`shell` のシングルトンに頼らない）。
 */

/** 保存した値をそのまま覚える、レイアウトの偽の保存先。 */
function fakeStore(initial: Partial<Record<LayoutSizeKey, number>> = {}) {
  const saved = new Map<LayoutSizeKey, number>(Object.entries(initial) as [LayoutSizeKey, number][]);
  const setSize = vi.fn((key: LayoutSizeKey, px: number) => {
    saved.set(key, px);
  });
  const store: LayoutSizeStore = {
    sizeOf: (key) => saved.get(key) ?? LAYOUT_SIZES[key].default,
    setSize,
  };
  return { store, setSize };
}

function show(size: PaneSize, invert = false) {
  const { container } = render(SplitPane, { props: { size, invert } });
  const splitter = container.querySelector<HTMLElement>('[role="separator"]');
  if (splitter === null) throw new Error('分割線が描かれていない');
  // happy-dom にはポインタの捕捉が無いことがあるので、呼べるだけにしておく
  splitter.setPointerCapture = vi.fn();
  splitter.releasePointerCapture = vi.fn();
  return splitter;
}

async function drag(splitter: HTMLElement, axis: 'x' | 'y', from: number, moves: number[]): Promise<void> {
  const at = (n: number) => (axis === 'x' ? { clientX: n, pointerId: 1 } : { clientY: n, pointerId: 1 });
  await fireEvent.pointerDown(splitter, at(from));
  for (const n of moves) await fireEvent.pointerMove(splitter, at(n));
}

describe('layoutSize', () => {
  it('寸法の表から最小・最大・向きを取る', () => {
    const { store } = fakeStore();
    const size = layoutSize(store, 'commandLogHeight');
    expect(size.min).toBe(LAYOUT_SIZES.commandLogHeight.min);
    expect(size.max).toBe(LAYOUT_SIZES.commandLogHeight.max);
    expect(size.axis).toBe('y');
    expect(size.value).toBe(LAYOUT_SIZES.commandLogHeight.default);
  });

  it('範囲と見せる値は、部品の事情で上書きできる', () => {
    const { store } = fakeStore({ branchLocalHeight: 500 });
    const size = layoutSize(store, 'branchLocalHeight', { read: (saved) => Math.min(saved, 300), max: () => 300 });
    expect(size.max).toBe(300);
    expect(size.min).toBe(LAYOUT_SIZES.branchLocalHeight.min);
    expect(size.value).toBe(300);
  });
});

describe('SplitPane', () => {
  it('ドラッグ中は値を動かすだけで保存せず、離したら 1 回だけ保存を頼む', async () => {
    const { store, setSize } = fakeStore({ branchPaneWidth: 300 });
    const size = layoutSize(store, 'branchPaneWidth');
    const splitter = show(size);

    await drag(splitter, 'x', 100, [120, 150, 180]);
    flushSync();
    expect(size.value).toBe(380);
    expect(size.dragging).toBe(true);
    expect(setSize).not.toHaveBeenCalled();

    await fireEvent.pointerUp(splitter, { clientX: 180, pointerId: 1 });
    expect(setSize).toHaveBeenCalledTimes(1);
    expect(setSize).toHaveBeenCalledWith('branchPaneWidth', 380);
    expect(size.dragging).toBe(false);
    expect(size.value).toBe(380);
  });

  it('表の最小・最大より外へは動かず、保存も範囲の中の値で頼む', async () => {
    const spec = LAYOUT_SIZES.branchPaneWidth;
    const { store, setSize } = fakeStore({ branchPaneWidth: 300 });
    const size = layoutSize(store, 'branchPaneWidth');
    const splitter = show(size);

    await drag(splitter, 'x', 1000, [0]);
    expect(size.value).toBe(spec.min);

    await fireEvent.pointerMove(splitter, { clientX: 100_000, pointerId: 1 });
    expect(size.value).toBe(spec.max);

    await fireEvent.pointerUp(splitter, { clientX: 100_000, pointerId: 1 });
    expect(setSize).toHaveBeenCalledWith('branchPaneWidth', spec.max);
  });

  it('上下の分割線は縦に動き、invert なら上へ引くと大きくなる', async () => {
    const { store, setSize } = fakeStore({ commandLogHeight: 300 });
    const size = layoutSize(store, 'commandLogHeight');
    const splitter = show(size, true);
    expect(splitter.getAttribute('aria-orientation')).toBe('horizontal');

    await drag(splitter, 'y', 500, [450]);
    expect(size.value).toBe(350);

    await fireEvent.pointerUp(splitter, { clientY: 450, pointerId: 1 });
    expect(setSize).toHaveBeenCalledWith('commandLogHeight', 350);
  });

  it('押していない間の移動は何もしない', async () => {
    const { store, setSize } = fakeStore();
    const size = layoutSize(store, 'stashFileListWidth');
    const splitter = show(size);

    await fireEvent.pointerMove(splitter, { clientX: 500, pointerId: 1 });
    await fireEvent.pointerUp(splitter, { clientX: 500, pointerId: 1 });
    expect(size.dragging).toBe(false);
    expect(setSize).not.toHaveBeenCalled();
  });

  it('保存先は差し替えられる（設定に保存しない値・比率で持つ値）', async () => {
    let width = 180;
    const save = vi.fn((px: number) => {
      width = px;
    });
    const size = new PaneSize({ read: () => width, save, min: () => 60, max: () => 1200, axis: 'x' });
    const splitter = show(size);

    await drag(splitter, 'x', 0, [-500]);
    await fireEvent.pointerUp(splitter, { clientX: -500, pointerId: 1 });
    expect(save).toHaveBeenCalledTimes(1);
    expect(save).toHaveBeenCalledWith(60);
    expect(size.value).toBe(60);
  });
});
