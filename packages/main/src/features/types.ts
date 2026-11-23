import type { HandlersOf } from '@feathertree/base-contract';
import type { Contract } from '@feathertree/ipc';
import type { Ctx } from '../host/host.js';

/**
 * 機能 1 つぶんのハンドラの型。**契約から決まる**ので、契約に呼び出しを足すと、
 * 対応するハンドラを書くまでここの型が通らない（書き忘れがコンパイルエラーになる）。
 */
export type Handlers<F extends keyof Contract['features']> = HandlersOf<Contract['features'][F], Ctx>;
