import { fireEvent, render } from '@testing-library/svelte';
import { createRawSnippet } from 'svelte';
import { describe, expect, it, vi } from 'vitest';
import type { DiffHunkDto, DiffLineDto, FileDiffDto } from '@feathertree/ipc';
import DiffView from '../../src/components/DiffView.svelte';

/*
 * 差分の行描画（DiffView）。見るのは「行の種類ごとの出し分け」「hunk の見出し」「打ち切りの表示」と、
 * 操作の口（hunkActions / linePick）が、差し込んだときだけ出ること。
 * 読み取り専用の利用側（ChangeSetPane）は何も差し込まないので、そのときに操作の痕跡が無いことも確かめる。
 */

function line(kind: DiffLineDto['kind'], text: string, oldLineNo: number | null, newLineNo: number | null): DiffLineDto {
  return { kind, text, oldLineNo, newLineNo };
}

function hunk(patch: Partial<DiffHunkDto> = {}): DiffHunkDto {
  return {
    header: '@@ -1,3 +1,3 @@ function foo()',
    oldStart: 1,
    oldLines: 3,
    newStart: 1,
    newLines: 3,
    lines: [
      line('context', 'same', 1, 1),
      line('removed', 'old', 2, null),
      line('added', 'new', null, 2),
      line('no-newline', '\\ No newline at end of file', null, null),
    ],
    ...patch,
  };
}

function fileDiff(patch: Partial<FileDiffDto> = {}): FileDiffDto {
  return { path: 'a.txt', oldPath: null, binary: false, hunks: [hunk()], truncated: false, hunkStageable: true, ...patch };
}

/** 見出しに差し込むボタン。どの hunk に描かれたかを data 属性で読む。 */
const actions = createRawSnippet((hunkIndex: () => number) => ({
  render: () => `<button class="act" data-hunk="${String(hunkIndex())}">act</button>`,
}));

function lines(container: HTMLElement): HTMLElement[] {
  return [...container.querySelectorAll<HTMLElement>('.line')];
}

describe('DiffView', () => {
  it('行の種類ごとに class・記号・行番号 2 列・本文を出す', () => {
    const { container } = render(DiffView, { props: { diff: fileDiff() } });
    const rows = lines(container);
    expect(rows.map((r) => r.className.split(' ').filter((c) => c !== 'line' && !c.startsWith('svelte-')))).toEqual([
      ['context'],
      ['removed'],
      ['added'],
      ['no-newline'],
    ]);
    const cells = (r: HTMLElement) => [...r.children].map((c) => c.textContent);
    expect(cells(rows[0]!)).toEqual(['1', '1', ' ', 'same']);
    expect(cells(rows[1]!)).toEqual(['2', '', '-', 'old']);
    expect(cells(rows[2]!)).toEqual(['', '2', '+', 'new']);
    expect(cells(rows[3]!)).toEqual(['', '', ' ', '\\ No newline at end of file']);
  });

  it('hunk の見出しは行番号から組み立て直し、git の生ヘッダの関数名は出さない', () => {
    const { container } = render(DiffView, {
      props: { diff: fileDiff({ hunks: [hunk(), hunk({ oldStart: 10, oldLines: 2, newStart: 12, newLines: 4 })] }) },
    });
    const headers = [...container.querySelectorAll('.hunk-text')].map((h) => h.textContent);
    expect(headers).toEqual(['@@ -1,3 +1,3 @@', '@@ -10,2 +12,4 @@']);
    expect(container.textContent).not.toContain('function foo()');
  });

  it('打ち切られた diff は末尾に省略の見出しを出す', () => {
    const shown = render(DiffView, { props: { diff: fileDiff({ truncated: true }) } });
    expect(shown.container.textContent).toContain('これ以降は行数上限により省略されました。');
    shown.unmount();

    const full = render(DiffView, { props: { diff: fileDiff() } });
    expect(full.container.textContent).not.toContain('省略されました');
  });

  it('バイナリと hunk なしは行を描かずに案内を出す', () => {
    const binary = render(DiffView, { props: { diff: fileDiff({ binary: true, hunks: [] }) } });
    expect(binary.container.querySelector('.empty')?.textContent).toBe('バイナリファイルのため差分を表示できません。');
    expect(binary.container.querySelector('.diff')).toBeNull();
    binary.unmount();

    const empty = render(DiffView, { props: { diff: fileDiff({ hunks: [] }) } });
    expect(empty.container.querySelector('.empty')?.textContent).toBe('差分はありません。');
  });

  it('何も差し込まなければ、ボタンの置き場も選べる行も外枠の印も無い', () => {
    const { container } = render(DiffView, { props: { diff: fileDiff() } });
    expect(container.querySelector('.hunk-buttons')).toBeNull();
    expect(container.querySelector('.pickable')).toBeNull();
    expect(container.querySelector('[role="button"]')).toBeNull();
    expect(container.querySelector('.diff')?.classList.contains('boxed')).toBe(false);
  });

  it('hunkActions は hunk ごとに見出しの中へ、その添字で描く', () => {
    const { container } = render(DiffView, {
      props: { diff: fileDiff({ hunks: [hunk(), hunk()] }), boxed: true, hunkActions: actions },
    });
    const buttons = [...container.querySelectorAll<HTMLElement>('.hunk-header .hunk-buttons .act')];
    expect(buttons.map((b) => b.dataset['hunk'])).toEqual(['0', '1']);
    expect(container.querySelector('.diff')?.classList.contains('boxed')).toBe(true);
  });

  it('linePick の hunk だけ行モードになり、その追加・削除の行だけが選べる', async () => {
    const onpick = vi.fn();
    const { container } = render(DiffView, {
      props: { diff: fileDiff({ hunks: [hunk(), hunk()] }), linePick: { hunkIndex: 1, title: 'pick', onpick } },
    });
    const hunks = [...container.querySelectorAll<HTMLElement>('.hunk')];
    expect(hunks.map((h) => h.classList.contains('line-mode'))).toEqual([false, true]);
    expect(hunks[0]!.querySelector('.pickable')).toBeNull();

    const pickable = [...hunks[1]!.querySelectorAll<HTMLElement>('.pickable')];
    // 文脈行と末尾改行マーカーは選べない
    expect(pickable.map((p) => p.querySelector('.text')?.textContent)).toEqual(['old', 'new']);
    expect(pickable.every((p) => p.getAttribute('role') === 'button' && p.getAttribute('title') === 'pick')).toBe(true);

    await fireEvent.click(pickable[1]!);
    expect(onpick).toHaveBeenLastCalledWith(1, 2);
    await fireEvent.keyDown(pickable[0]!, { key: 'Enter' });
    expect(onpick).toHaveBeenLastCalledWith(1, 1);
    await fireEvent.keyDown(pickable[0]!, { key: ' ' });
    await fireEvent.keyDown(pickable[0]!, { key: 'a' });
    expect(onpick).toHaveBeenCalledTimes(3);
  });

  it('リポジトリ由来の文字列を HTML として解釈しない', () => {
    const { container } = render(DiffView, {
      props: { diff: fileDiff({ hunks: [hunk({ lines: [line('added', '<img src=x onerror=alert(1)>', null, 1)] })] }) },
    });
    expect(container.querySelector('img')).toBeNull();
    expect(container.querySelector('.line .text')?.textContent).toBe('<img src=x onerror=alert(1)>');
  });
});
