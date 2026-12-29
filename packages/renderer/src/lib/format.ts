/*
 * 表示の関数（純関数）。日付・時刻・数の整形をここ 1 か所に置く（docs/08-refactor-plan.md 4.10）。
 *
 * 以前は部品ごとに同じ形の整形を書いていた（CommandLogPanel / CommitRow / CommitDetailPane /
 * StashListPane / cloneProgressView）。写しが増えると「片方だけ UTC のまま」のような食い違いが
 * 起きるので、出力の形ごとに関数を 1 つにした。**どの関数も出力の文字列は移す前と 1 文字も変えていない。**
 *
 * 時刻は必ずローカル時刻で出す。ISO 文字列を切り出すと UTC のまま出てしまい、
 * JST なら 9 時間ずれる（CommandLogPanel で実際に起きた）。
 */

/** 2 桁の 0 詰め。 */
function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

/**
 * `HH:MM:SS`（ローカル時刻）。ISO 文字列も epoch ms も受ける。実行ログの時刻欄の形。
 * 不正な日時は `NaN:NaN:NaN` になる（移す前の CommandLogPanel の clock と同じ。ログの時刻は main が必ず入れる）。
 */
export function formatClock(at: number | string): string {
  const d = new Date(at);
  return pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds());
}

/**
 * `YYYY-MM-DD HH:MM`（ローカル時刻）。スタッシュ一覧の日時の形。
 * 読めない日時は入力をそのまま返す（何も出さないより、壊れた値が見えたほうが原因を追える）。
 */
export function formatDateTime(at: number | string | Date): string {
  const d = new Date(at);
  if (Number.isNaN(d.getTime())) return String(at);
  return `${String(d.getFullYear())}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

/**
 * `YYYY-MM-DD HH:MM:SS`（ローカル時刻）。コミット詳細の日時の形（1 件を詳しく見る場所なので秒まで出す）。
 * 読めない日時の扱いは formatDateTime と同じ。
 */
export function formatDateTimeWithSeconds(at: number | string | Date): string {
  const d = new Date(at);
  if (Number.isNaN(d.getTime())) return String(at);
  return `${formatDateTime(d)}:${pad2(d.getSeconds())}`;
}

/**
 * コミット一覧の日付。今年なら `MM-DD HH:MM`、違う年なら `YYYY-MM-DD HH:MM`（ローカル時刻）。
 * 年を省くのは、履歴は直近を見ることが多く、年が並ぶと件名の幅を食うため。
 * 読めない日時は空文字（一覧の列は空けておくほうが崩れない）。
 *
 * `now` は「今年」を決めるための今の時刻。テストで年をまたぐ場合を作れるように受け取る。
 */
export function formatShortDate(at: number | string | Date, now: Date = new Date()): string {
  const d = new Date(at);
  if (Number.isNaN(d.getTime())) return '';
  const md = `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  return d.getFullYear() === now.getFullYear() ? md : `${String(d.getFullYear())}-${md}`;
}

/** 所要時間。1 分未満は「12秒」、1 時間未満は「3分04秒」、それ以上は「1時間02分」。 */
export function formatDuration(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  if (hours > 0) return String(hours) + '時間' + pad2(minutes) + '分';
  if (minutes > 0) return String(minutes) + '分' + pad2(seconds) + '秒';
  return String(seconds) + '秒';
}

/** ファイルの大きさ。1 KB 未満はバイト、それ以上は KB / MB / GB を小数 1 桁で。 */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return String(bytes) + ' B';
  const units = ['KB', 'MB', 'GB'];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return value.toFixed(1) + ' ' + (units[unit] ?? '');
}

/** 3 桁区切り。toLocaleString は実行環境で揺れるので自前で区切る。 */
export function formatCount(n: number): string {
  return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}
