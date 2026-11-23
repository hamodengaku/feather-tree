/**
 * git が見つからないときの導入の案内（docs/08-refactor-plan.md 4.8「プラットフォームの差を 1 つの口に」）。
 *
 * 以前は「Git for Windows を導入してください」がエラーの文言とクローンのヒントに直書きされていて、
 * macOS でも Windows の案内が出ていた。OS ごとの言い分けをここ 1 か所に置く。
 * OS は引数で受ける（テストで各 OS の文面を確かめられるように）。既定は実行中の OS。
 */
export interface GitInstallGuide {
  /** エラー帯の 1 行に続ける短い案内（句点まで）。 */
  readonly short: string;
  /** クローンのヒントの本文（導入先と、その後にすること）。 */
  readonly long: string;
  /** 設定画面の警告に続ける案内（導入するか、設定でパスを指定するか）。 */
  readonly orConfigure: string;
}

export function gitInstallGuide(platform: NodeJS.Platform = process.platform): GitInstallGuide {
  switch (platform) {
    case 'win32':
      return {
        short: 'Git for Windows を導入してください。',
        long: 'Git for Windows（https://gitforwindows.org/）をインストールしてから、このアプリを再起動してください。',
        orConfigure: 'Git for Windows を導入するか、設定で git.exe のパスを指定してください。',
      };
    case 'darwin':
      return {
        short: 'Xcode のコマンドライン ツールか Homebrew で git を導入してください。',
        long:
          'ターミナルで xcode-select --install を実行するか、Homebrew（https://brew.sh/）で git をインストールしてから、' +
          'このアプリを再起動してください。',
        orConfigure: 'Xcode のコマンドライン ツールか Homebrew で git を導入するか、設定で git のパスを指定してください。',
      };
    default:
      return {
        short: 'パッケージマネージャーで git を導入してください。',
        long: 'お使いのパッケージマネージャーで git をインストールしてから、このアプリを再起動してください。',
        orConfigure: 'パッケージマネージャーで git を導入するか、設定で git のパスを指定してください。',
      };
  }
}
