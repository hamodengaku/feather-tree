/*
 * renderer の状態層の入口（docs/08-refactor-plan.md 4.5）。
 *
 *   shell          … アプリ全体の状態（タブの一覧・好み・レイアウト・ダイアログ・失敗の履歴・実行ログ）
 *   shell.repo     … いま見せているタブの状態（タブごとに 1 つ。タブが無いときは空の状態）
 *   shell.repo.tree / refs / log / stash / unity / excel … 機能ごとの状態
 *
 * 部品は `shell` を読むだけでよい。タブを切り替えれば `shell.repo` が別のタブの状態を指す。
 */
import { api } from '../bridge.js';
import { AppShell } from './shell.svelte.js';

export const shell = new AppShell(api);

export { AppShell } from './shell.svelte.js';
export type { AppShellOptions, ErrorLogEntry, PendingConfirmation } from './shell.svelte.js';
export { RepoStore } from './repo.svelte.js';
export type { OperateOptions } from './repo.svelte.js';
export type { DiffContent, Section, SelectedFile } from './tree.svelte.js';
export { MODES, modeOf } from './modes.js';
export type { ModeDefinition, ViewMode } from './modes.js';
