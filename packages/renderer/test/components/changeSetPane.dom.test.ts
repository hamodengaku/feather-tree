import { fireEvent, render, screen } from '@testing-library/svelte';
import { describe, expect, it, vi } from 'vitest';
import type { CommitFileChangeDto, FileDiffDto } from '@feathertree/ipc';
import ChangeSetPane from '../../src/components/ChangeSetPane.svelte';
import { PaneSize } from '../../src/lib/paneSize.svelte.js';

/*
 * 「変更ファイルの一覧 + diff」（ChangeSetPane）。コミット詳細の「変更」タブと stash の詳細が使う。
 * 見るのは一覧の描画・選択の口・読み込み中／空の出し分け・右の diff の出し分け。
 * 値はすべて props で渡す（`shell` には頼らない）。
 */

const FILES: readonly CommitFileChangeDto[] = [
  { status: 'M', path: 'src/a.ts', origPath: null },
  { status: 'A', path: 'src/new.ts', origPath: null },
  { status: 'D', path: 'gone.txt', origPath: null },
  { status: 'R100', path: 'b/renamed.ts', origPath: 'a/renamed.ts' },
];

const DIFF: FileDiffDto = {
  path: 'src/a.ts',
  oldPath: null,
  binary: false,
  hunks: [
    {
      header: '@@ -1 +1 @@',
      oldStart: 1,
      oldLines: 1,
      newStart: 1,
      newLines: 1,
      lines: [
        { kind: 'removed', text: 'before', oldLineNo: 1, newLineNo: null },
        { kind: 'added', text: 'after', oldLineNo: null, newLineNo: 1 },
      ],
    },
  ],
  truncated: false,
  hunkStageable: false,
};

interface Overrides {
  files?: readonly CommitFileChangeDto[];
  filesLoading?: boolean;
  filesEmptyText?: string;
  selectedPath?: string | null;
  diff?: FileDiffDto | null;
  diffLoading?: boolean;
  oncontextmenu?: (event: MouseEvent, path: string) => void;
}

function show(overrides: Overrides = {}) {
  const onselect = vi.fn();
  const size = new PaneSize({ read: () => 240, save: vi.fn(), min: () => 120, max: () => 600, axis: 'x' });
  const result = render(ChangeSetPane, {
    props: {
      files: FILES,
      filesLoading: false,
      listLabel: '変更ファイル',
      selectedPath: null,
      onselect,
      diff: null,
      diffLoading: false,
      size,
      scrollSlot: 'test:1',
      subjectKey: 'abc',
      ...overrides,
    },
  });
  return { ...result, onselect };
}

function listText(container: HTMLElement): string {
  return container.querySelector('.file-list')?.textContent ?? '';
}

function diffText(container: HTMLElement): string {
  return container.querySelector('.diff-side')?.textContent ?? '';
}

describe('ChangeSetPane', () => {
  it('変更ファイルを状態文字と名前で並べ、状態の頭文字で色の class を分ける', () => {
    const { container } = show();
    const rows = screen.getAllByRole('option');
    expect(rows).toHaveLength(4);
    expect(screen.getByRole('listbox').getAttribute('aria-label')).toBe('変更ファイル');

    const status = [...container.querySelectorAll('.status')].map((s) => [
      s.textContent,
      [...s.classList].find((c) => ['added', 'removed', 'moved', 'modified'].includes(c)),
    ]);
    expect(status).toEqual([
      ['M', 'modified'],
      ['A', 'added'],
      ['D', 'removed'],
      ['R100', 'moved'],
    ]);
    // リネームは元のパスも出し、title でも読める
    expect(rows[3]!.querySelector('.path')?.textContent).toBe('a/renamed.ts → b/renamed.ts');
    expect(rows[3]!.getAttribute('title')).toBe('a/renamed.ts → b/renamed.ts');
  });

  it('一覧の幅は size の値で決まる', () => {
    const { container } = show();
    expect((container.querySelector('.changes') as HTMLElement).style.gridTemplateColumns).toBe(
      '240px 6px minmax(200px, 1fr)',
    );
    expect(container.querySelector('[role="separator"]')).not.toBeNull();
  });

  it('クリック・Enter・Space で選択の口を呼び、選択中の行は aria-selected になる', async () => {
    const { onselect } = show({ selectedPath: 'src/new.ts' });
    const rows = screen.getAllByRole('option');
    expect(rows.map((r) => r.getAttribute('aria-selected'))).toEqual(['false', 'true', 'false', 'false']);

    await fireEvent.click(rows[0]!);
    await fireEvent.keyDown(rows[2]!, { key: 'Enter' });
    await fireEvent.keyDown(rows[3]!, { key: ' ' });
    expect(onselect.mock.calls).toEqual([['src/a.ts'], ['gone.txt'], ['b/renamed.ts']]);
  });

  it('右クリックは口があるときだけ、そのパスで呼ぶ', async () => {
    const oncontextmenu = vi.fn();
    show({ oncontextmenu });
    await fireEvent.contextMenu(screen.getAllByRole('option')[1]!);
    expect(oncontextmenu).toHaveBeenCalledTimes(1);
    expect(oncontextmenu.mock.calls[0]![1]).toBe('src/new.ts');
  });

  it('一覧の読み込み中・空を出し分け、空の文言は差し替えられる', () => {
    const loading = show({ filesLoading: true });
    expect(listText(loading.container)).toBe('読み込み中…');
    expect(screen.queryByRole('listbox')).toBeNull();
    loading.unmount();

    const empty = show({ files: [] });
    expect(listText(empty.container)).toBe('変更ファイルはありません。');
    empty.unmount();

    const merge = show({ files: [], filesEmptyText: 'マージコミットのため' });
    expect(listText(merge.container)).toBe('マージコミットのため');
  });

  it('右の diff は、未選択・読み込み中・差分なし・中身ありを出し分ける', () => {
    const none = show();
    expect(diffText(none.container)).toBe('ファイルを選択すると差分を表示します。');
    none.unmount();

    const loading = show({ selectedPath: 'src/a.ts', diffLoading: true, diff: DIFF });
    expect(diffText(loading.container)).toBe('読み込み中…');
    expect(loading.container.querySelector('.line')).toBeNull();
    loading.unmount();

    const empty = show({ selectedPath: 'src/a.ts' });
    expect(diffText(empty.container)).toBe('差分はありません。');
    empty.unmount();

    const shown = show({ selectedPath: 'src/a.ts', diff: DIFF });
    expect([...shown.container.querySelectorAll('.diff-side .line .text')].map((t) => t.textContent)).toEqual([
      'before',
      'after',
    ]);
  });

  it('右の diff は読み取り専用（操作の口が出ない）', () => {
    const { container } = show({ selectedPath: 'src/a.ts', diff: { ...DIFF, hunkStageable: true } });
    expect(container.querySelector('.hunk-buttons')).toBeNull();
    expect(container.querySelector('.pickable')).toBeNull();
    expect(container.querySelector('.diff-side button')).toBeNull();
  });
});
