/*
 * ペイン（状態層のシングルトン `shell` を読む部品）を描画して確かめるテストの共通の入口
 * （docs/08-refactor-plan.md R6・R8「主要なペインにコンポーネントテストがある」）。
 *
 * 部品は `import { shell } from '../state/index.js'` でシングルトンを読み、その `shell` は
 * `new AppShell(api)` で、`api`（src/bridge.ts）は `window.ft` を**呼ばれたときに**解決する代理。
 * そこで本体（src/）には手を入れず、次の順で整える:
 *
 *   1. `vi.resetModules()` でモジュールの登録を捨てる（前のテストの `shell` を持ち越さない）
 *   2. 偽の橋（test/fakeApi.ts の FakeApi）を組み、`window.ft` に置く
 *   3. 状態層（src/state/index.ts）を読み直す → 新しい `shell` ができる
 *   4. `shell.initialize()` で起動し、`settle()` で飛んでいる取得を落ち着かせる
 *
 * 部品も 3 と同じモジュールの登録から読み直す必要がある（古い登録の部品は古い `shell` を指す）。
 * そのため部品は各テストで `await import('../../src/panes/...')` の形で、この `start()` の**後に**読む。
 *
 * **testing-library と svelte も読み直したもの（`Started.tl` / `Started.svelte`）を使うこと。**
 * dom の環境では svelte の実行時も登録を捨てた対象に入るので、テストの先頭で静的に読んだ `render` で
 * 読み直した部品を描くと、2 つの svelte の実体が混ざって描画の途中で落ちる
 * （"Cannot read properties of undefined (reading 'call')"）。
 * 読み直した testing-library の後始末は自動では走らないので、`stop()` が呼ぶ。
 */
import type * as TestingLibraryModule from '@testing-library/svelte';
import type * as SvelteModule from 'svelte';
import { vi } from 'vitest';
import type { AppShell } from '../../src/state/shell.svelte.js';
import { FakeApi, settle } from '../fakeApi.js';

export { settle } from '../fakeApi.js';

/** 行の高さ（tokens.css の `--app-metric-row-height` の代わり）。 */
export const ROW_HEIGHT = 22;

export type TestingLibrary = typeof TestingLibraryModule;
export type SvelteRuntime = typeof SvelteModule;

export interface Started {
  readonly shell: AppShell;
  readonly fake: FakeApi;
  /** 読み直した testing-library（render / screen / fireEvent / waitFor / within）。 */
  readonly tl: TestingLibrary;
  /** 読み直した svelte（flushSync / tick）。 */
  readonly svelte: SvelteRuntime;
}

let tokens: HTMLStyleElement | null = null;
let current: TestingLibrary | null = null;

/**
 * 仮想リストが行の高さを読むトークンを置く。
 * 実物では tokens.css が :root に置き、器へ継承される値。happy-dom はカスタムプロパティを継承しないので、
 * 仮想リストの器（.viewport）に直接当てる規則で代える（virtualList.dom.test.ts と同じ）。
 */
function installTokens(): void {
  if (tokens !== null) return;
  tokens = document.createElement('style');
  tokens.textContent = `.viewport { --app-metric-row-height: ${String(ROW_HEIGHT)}px; }`;
  document.head.appendChild(tokens);
}

/**
 * 新しい偽の橋と新しい `shell` を用意する。`setup` で起動前の模型（ファイル・ブランチ・コミットなど）を整える。
 * `initialize: false` は、起動を部品（App.svelte）に任せるとき。
 */
export async function start(
  setup?: (fake: FakeApi) => void,
  options: { readonly initialize?: boolean } = {},
): Promise<Started> {
  vi.resetModules();
  installTokens();
  const fake = new FakeApi();
  setup?.(fake);
  Object.defineProperty(window, 'ft', { value: fake.api, configurable: true, writable: true });
  const tl = await import('@testing-library/svelte');
  const svelte = await import('svelte');
  current = tl;
  const { shell } = await import('../../src/state/index.js');
  if (options.initialize !== false) {
    await shell.initialize();
    await settle();
  }
  return { shell, fake, tl, svelte };
}

/** 後始末。描いた部品を外し、トークンを外し、`window.ft` を消す（次のテストが前の橋を掴まないように）。 */
export function stop(): void {
  current?.cleanup();
  current = null;
  tokens?.remove();
  tokens = null;
  Reflect.deleteProperty(window, 'ft');
}
