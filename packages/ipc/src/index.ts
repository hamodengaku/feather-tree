// 汎用の結果型は土台（@feathertree/base-contract）にある。
// アプリ側の import 元を 1 つに保つため、ここから再輸出する。
export { fail, ok } from '@feathertree/base-contract';
export type { ConfirmationDto } from '@feathertree/base-contract';
export * from './contract.js';
// 契約の単一定義（docs/08-refactor-plan.md 4.3）。橋の形（`Bridge`）は契約から導く。
export { contract, createBridge } from './features/index.js';
export type { Bridge, Contract } from './features/index.js';
