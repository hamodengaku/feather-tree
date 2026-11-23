import { fireEvent, render, screen } from '@testing-library/svelte';
import { describe, expect, it, vi } from 'vitest';
import type { FileEntryDto } from '@feathertree/ipc';
import FileRow from '../../src/components/FileRow.svelte';

/*
 * 部品を実際に描画して確かめるテストの最初の 1 本（docs/08-refactor-plan.md R0）。
 *
 * ファイル名が `*.dom.test.ts` のものは happy-dom の上で動く（vitest.config.ts の dom プロジェクト）。
 * ここで見るのは、ストアのテストでは届かない「どう出し分けるか・どの口が呼ばれるか」。
 */

function entry(patch: Partial<FileEntryDto> & Pick<FileEntryDto, 'path'>): FileEntryDto {
  return { kind: 'ordinary', staged: '.', worktree: 'M', ...patch } as FileEntryDto;
}

function show(e: FileEntryDto, props: { selected?: boolean; multiSelected?: boolean } = {}) {
  const handlers = { onselect: vi.fn(), ondblclick: vi.fn(), oncontextmenu: vi.fn() };
  render(FileRow, {
    props: { entry: e, selected: props.selected ?? false, multiSelected: props.multiSelected ?? false, ...handlers },
  });
  return handlers;
}

describe('FileRow', () => {
  it('フォルダとファイル名を分けて出し、全体のパスは title で読める', () => {
    show(entry({ path: 'Assets/Scenes/Main.unity' }));

    const row = screen.getByRole('option');
    expect(row.textContent).toContain('Assets/Scenes/');
    expect(row.textContent).toContain('Main.unity');
    expect(row.querySelector('.path')?.getAttribute('title')).toBe('Assets/Scenes/Main.unity');
  });

  it('状態を 1 文字の記号に写す（未追跡は ?、未マージは !、追加は A、削除は D）', () => {
    const cases: [FileEntryDto, string][] = [
      [entry({ path: 'a', kind: 'untracked' }), '?'],
      [entry({ path: 'b', kind: 'unmerged' }), '!'],
      [entry({ path: 'c', staged: 'A', worktree: '.' }), 'A'],
      [entry({ path: 'd', staged: '.', worktree: 'D' }), 'D'],
      [entry({ path: 'e', staged: '.', worktree: 'M' }), 'M'],
    ];
    for (const [e, label] of cases) {
      const { container, unmount } = render(FileRow, {
        props: { entry: e, selected: false, multiSelected: false, onselect: vi.fn(), ondblclick: vi.fn(), oncontextmenu: vi.fn() },
      });
      expect(container.querySelector('.marker')?.textContent).toBe(label);
      unmount();
    }
  });

  it('リネームは元のパスを title に出す', () => {
    show(entry({ path: 'new.txt', kind: 'renamed', staged: 'R', worktree: '.', origPath: 'old.txt' }));
    expect(screen.getByRole('option').querySelector('.path')?.getAttribute('title')).toBe('old.txt -> new.txt');
  });

  it('選択は aria-selected に出る', () => {
    show(entry({ path: 'a.txt' }), { selected: true });
    expect(screen.getByRole('option').getAttribute('aria-selected')).toBe('true');
  });

  it('クリック・Enter・ダブルクリック・右クリックがそれぞれの口を呼ぶ', async () => {
    const handlers = show(entry({ path: 'a.txt' }));
    const row = screen.getByRole('option');

    await fireEvent.click(row);
    await fireEvent.keyDown(row, { key: 'Enter' });
    expect(handlers.onselect).toHaveBeenCalledTimes(2);

    await fireEvent.dblClick(row);
    expect(handlers.ondblclick).toHaveBeenCalledTimes(1);

    await fireEvent.contextMenu(row);
    expect(handlers.oncontextmenu).toHaveBeenCalledTimes(1);
  });

  it('リポジトリ由来の文字列を HTML として解釈しない', () => {
    show(entry({ path: '<img src=x onerror=alert(1)>.txt' }));
    const row = screen.getByRole('option');
    expect(row.querySelector('img')).toBeNull();
    expect(row.textContent).toContain('<img src=x onerror=alert(1)>.txt');
  });
});
