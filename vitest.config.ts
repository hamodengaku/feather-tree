import { svelte } from '@sveltejs/vite-plugin-svelte';
import { svelteTesting } from '@testing-library/svelte/vite';
import { defineConfig } from 'vitest/config';

/** .svelte と、runes を使う .svelte.ts をコンパイルする。 */
const svelteCompiler = () => svelte({ configFile: false, compilerOptions: { runes: true } });

const TIMEOUTS = { testTimeout: 30_000, hookTimeout: 30_000 } as const;

export default defineConfig({
  test: {
    reporters: ['default'],
    /*
     * テストは 2 つの環境で回す（docs/08-refactor-plan.md R0）。
     *
     *   node … git 層 / core 層 / main / renderer のストア。Electron 本体も DOM も要らない
     *   dom  … Svelte の部品を実際に描画するテスト（`*.dom.test.ts`）。happy-dom の上で動かす
     *
     * 分けてあるのは、部品の描画には Svelte のブラウザ向けの実装（`browser` 条件）が要り、
     * それを全体に効かせると、node で動かしているストアのテストの解決先まで変わるため。
     */
    projects: [
      {
        plugins: [svelteCompiler()],
        test: {
          name: 'node',
          // 新しいパッケージを足したら、ここへ追記する
          include: [
            'packages/{base-contract,base-core,base-electron,base-ui,git,unity,excel,domain,core,ipc,main,renderer,testkit}/test/**/*.test.ts',
          ],
          exclude: ['**/node_modules/**', '**/*.dom.test.ts'],
          environment: 'node',
          pool: 'threads',
          ...TIMEOUTS,
        },
      },
      {
        plugins: [svelteCompiler(), svelteTesting()],
        test: {
          name: 'dom',
          include: ['packages/{renderer,base-ui}/test/**/*.dom.test.ts'],
          environment: 'happy-dom',
          pool: 'threads',
          ...TIMEOUTS,
        },
      },
    ],
  },
});
