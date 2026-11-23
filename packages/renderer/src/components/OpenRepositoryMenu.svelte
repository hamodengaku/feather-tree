<script lang="ts">
  /*
   * 「リポジトリを開く」のポップアップ。初期画面のボタンとタブ段の「＋」が共用する。
   * App.svelte の最上位に 1 つだけ置き、位置は押されたボタンが shell.showOpenRepositoryMenu で渡す。
   */
  import { shell } from '../state/index.js';
  import FileContextMenu from './FileContextMenu.svelte';
</script>

{#if shell.openRepoMenu !== null}
  {@const open = shell.openRepoMenu}
  <FileContextMenu
    x={open.x}
    y={open.y}
    onclose={() => shell.closeOpenRepositoryMenu()}
    actions={[
      { label: 'ローカルのリポジトリを開く…', onclick: () => void shell.openRepository() },
      { label: 'クローン…', onclick: () => shell.openCloneDialog() },
    ]}
  />
{/if}
