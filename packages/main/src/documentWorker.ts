/*
 * 重いファイルを読む作業スレッドの入口（決定 36）。`out/main/documentWorker.js` になる。
 *
 * 中身は core にある。**electron を import しない**（作業スレッドの中では使えない）。
 */
import { runDocumentWorker } from '@feathertree/core';

runDocumentWorker();
