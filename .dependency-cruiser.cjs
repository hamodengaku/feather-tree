/**
 * 層の参照方向を機械的に強制する（docs/01-architecture.md / docs/04-foundation.md）。
 * 違反は npm run lint:deps でエラーになる。
 *
 * 2 種類の境界を守る。
 *   1. 土台（packages/base-*）と FeatherTree 固有（それ以外）の境界
 *      → 土台は FeatherTree を一切知らない。これが流用可能性の担保
 *   2. 層の境界（git -> core -> main / renderer は View から git に到達できない）
 */
const APP_PACKAGES = '^packages/(git|unity|excel|domain|core|ipc|main|preload|renderer)/';

/** テスト支援。テストからだけ読める（下の testkit-only-from-tests）ので、純関数の層の規則からは除く。 */
const TESTKIT = '^packages/testkit/';

module.exports = {
  forbidden: [
    // ---------------------------------------------- テスト支援（docs/08-refactor-plan.md R0）
    {
      name: 'testkit-only-from-tests',
      comment: 'testkit を読んでよいのはテストだけ。本体（src）から読むと配布物にテスト用のコードが混ざる',
      severity: 'error',
      from: { pathNot: '(^packages/testkit/)|(/test/)' },
      to: { path: TESTKIT },
    },
    {
      name: 'testkit-is-a-leaf',
      comment: 'testkit は他の自社パッケージを参照しない。どの層のテストからでも読めるようにするため',
      severity: 'error',
      from: { path: TESTKIT },
      to: { path: '^packages/(?!testkit/)' },
    },

    // ---------------------------------------------- 土台と FeatherTree の境界
    {
      name: 'base-must-not-know-app',
      comment:
        '土台は FeatherTree 固有のパッケージを参照しない。これを破ると他プロジェクトへ流用できなくなる',
      severity: 'error',
      from: { path: '^packages/base-' },
      to: { path: APP_PACKAGES },
    },
    {
      name: 'base-contract-has-no-deps',
      comment: 'base-contract は依存ゼロ（main / renderer のどちらからでも安全に import できる）',
      severity: 'error',
      from: { path: '^packages/base-contract/' },
      // 自分自身の中の import は当然許す。他パッケージへの依存を禁止する
      to: { path: '^packages/(?!base-contract/)', pathNot: TESTKIT },
    },
    {
      name: 'no-electron-outside-base-electron',
      comment: 'base-core / base-contract / base-ui は electron を知らない',
      severity: 'error',
      from: { path: '^packages/base-(core|contract|ui)/' },
      to: { path: '^electron$|^node_modules/electron' },
    },
    {
      name: 'no-node-in-base-ui',
      comment: 'base-ui は renderer 用なので Node 組み込みを使えない',
      severity: 'error',
      from: { path: '^packages/base-ui/' },
      to: { dependencyTypes: ['core'] },
    },
    {
      name: 'no-node-in-base-contract',
      comment: 'base-contract は型と純関数のみ。Node にも依存しない',
      severity: 'error',
      from: { path: '^packages/base-contract/' },
      to: { dependencyTypes: ['core'] },
    },

    // ---------------------------------------------- 層の境界（FeatherTree 側）
    {
      name: 'no-electron-in-git-core',
      comment: 'git 層 / core 層 / unity 層 / excel 層は electron を知らない（Electron を捨てても動く）',
      severity: 'error',
      from: { path: '^packages/(git|unity|excel|core)/' },
      to: { path: '^electron$|^node_modules/electron' },
    },
    {
      name: 'no-upward-from-unity',
      comment:
        'unity 層は純関数の塊。git も core も知らない（決定 32。行対応付けは構造的な最小インタフェースで受ける）',
      severity: 'error',
      from: { path: '^packages/unity/' },
      to: { path: '^packages/(?!unity/)', pathNot: TESTKIT },
    },
    {
      name: 'no-node-in-unity',
      comment: 'unity 層は Node 組み込みを使わない。テキストを入れるとモデルが出るだけの純関数（決定 32）',
      severity: 'error',
      from: { path: '^packages/unity/' },
      to: { dependencyTypes: ['core'] },
    },
    {
      name: 'no-upward-from-excel',
      comment: 'excel 層は純関数の塊。git も core も知らない（決定 33。deflate の展開は関数の注入で受ける）',
      severity: 'error',
      from: { path: '^packages/excel/' },
      to: { path: '^packages/(?!excel/)', pathNot: TESTKIT },
    },
    {
      name: 'no-node-in-excel',
      comment: 'excel 層は Node 組み込みを使わない。バイト列を入れるとモデルが出るだけの純関数（決定 33）',
      severity: 'error',
      from: { path: '^packages/excel/' },
      to: { dependencyTypes: ['core'] },
    },
    {
      name: 'domain-has-no-deps',
      comment:
        'domain は FeatherTree の規則の純関数。core と renderer の両方から使うので、どのパッケージにも依存しない（決定 35 の ①。Excel のコンフリクトの採り方＝旧 conflict-plan もここ）',
      severity: 'error',
      from: { path: '^packages/domain/' },
      to: { path: '^packages/(?!domain/)', pathNot: TESTKIT },
    },
    {
      name: 'no-node-in-domain',
      comment: 'domain は renderer からも使うので Node 組み込みを使わない',
      severity: 'error',
      from: { path: '^packages/domain/' },
      to: { dependencyTypes: ['core'] },
    },
    {
      name: 'no-node-in-renderer',
      comment: 'View 層は Node API に到達してはならない（sandbox: true の前提）',
      severity: 'error',
      from: { path: '^packages/renderer/' },
      to: { dependencyTypes: ['core'] },
    },
    {
      name: 'no-electron-in-renderer',
      comment: 'View 層は electron を直接 import しない（preload 経由のみ）',
      severity: 'error',
      from: { path: '^packages/renderer/' },
      to: { path: '^electron$|^node_modules/electron' },
    },
    {
      name: 'renderer-only-ipc-and-base-ui',
      comment:
        'View 層が参照できるのは @feathertree/ipc・@feathertree/domain と土台の base-ui / base-contract だけ',
      severity: 'error',
      from: { path: '^packages/renderer/' },
      to: { path: '^packages/(git|unity|excel|core|main|preload|base-core|base-electron)/' },
    },
    {
      name: 'no-upward-from-git',
      comment: 'git 層は上位層を参照しない',
      severity: 'error',
      from: { path: '^packages/git/' },
      to: { path: '^packages/(unity|excel|domain|core|ipc|main|preload|renderer)/' },
    },
    {
      name: 'no-upward-from-core',
      comment: 'core 層は上位層を参照しない',
      severity: 'error',
      from: { path: '^packages/core/' },
      to: { path: '^packages/(main|preload|renderer)/' },
    },
    {
      name: 'ipc-has-no-app-impl',
      comment: 'ipc は契約のみ。実装を持つパッケージを参照しない（土台の base-contract は可）',
      severity: 'error',
      from: { path: '^packages/ipc/' },
      to: { path: '^packages/(git|unity|excel|core|main|preload|renderer|base-core|base-electron|base-ui)/' },
    },
    {
      name: 'no-circular',
      severity: 'error',
      from: {},
      to: { circular: true },
    },
  ],
  options: {
    doNotFollow: { path: 'node_modules' },
    exclude: { path: '(^|/)(out|release|[.]cache|[.]tmp)/' },
    tsPreCompilationDeps: true,
    enhancedResolveOptions: {
      exportsFields: ['exports'],
      conditionNames: ['import', 'require', 'node', 'default'],
      extensions: ['.ts', '.js', '.mjs', '.cjs', '.svelte'],
    },
  },
};
