/**
 * 留言板（記帳頁最上方的記事本）：整本記帳簿共用一份文字，每台裝置看到的都是同一份。
 *
 * 存在隱藏工作表「_留言板」的第 2 列：內容｜更新時間｜版本。
 *   版本（rev）是寫入當下的毫秒時間，只會變大；前端用它判斷誰比較新，也拿來顯示「幾點更新」。0 表示還沒留過言。
 *
 * 同步：
 *   - 開頁：doGet 把快取裡的留言板（MEMO）放進啟動資料的 memo，首屏直接畫出來；快取沒有就不帶，前端再呼叫 getMemo。
 *   - 頁面開著：前端定時、回到前景時呼叫 getMemo（平常只讀快取，不開試算表）。
 *   - 儲存：saveMemo({ text, baseRev })，baseRev 是前端改之前看到的版本。試算表上已經是別的版本（另一台裝置剛改過）時
 *     不寫入，回傳 { ok: false, conflict: true, memo }，由前端合併兩邊的內容後重送，不會默默蓋掉另一台裝置寫的內容。
 * 前端在 src/client/scripts/bookkeeping/memo.js。
 */
const MEMO_HEADERS_ = Object.freeze(['內容', '更新時間', '版本']);
// 試算表單一儲存格最多 50,000 字元；留言板會跟著每次開頁一起傳送，所以限制得短一點（前端 textarea 的 maxlength 相同）
const MEMO_MAX_LENGTH_ = 5000;

function emptyMemo_() {
  return { text: '', rev: 0 };
}

function parseMemoCache_(json) {
  try {
    const memo = json ? JSON.parse(json) : null;
    return memo && typeof memo.text === 'string' && Number.isFinite(memo.rev) ? memo : null;
  } catch (e) {
    return null;
  }
}

function cacheMemo_(memo) {
  const cache = scriptCache_();
  try {
    cache.put(CONFIG.CACHE_KEYS.MEMO, JSON.stringify(memo), CONFIG.CACHE_TTL);
  } catch (e) {
    // 存不進去就刪掉：留著舊版本的話，其他裝置會一直讀到舊內容
    try { cache.remove(CONFIG.CACHE_KEYS.MEMO); } catch (err) {}
  }
  return memo;
}

function readMemoFromSheet_(ss) {
  const sheet = (ss || getSpreadsheet_()).getSheetByName(CONFIG.MEMO_SHEET);
  if (!sheet || sheet.getLastRow() < 2) return emptyMemo_();
  const row = sheet.getRange(2, 1, 1, MEMO_HEADERS_.length).getValues()[0];
  // 內容原樣保留（不去頭尾空白）：使用者還在打字時，存回來的文字才會和畫面上一樣
  return { text: String(row[0] == null ? '' : row[0]), rev: Number(row[2]) || 0 };
}

function writeMemoToSheet_(ss, memo) {
  let sheet = ss.getSheetByName(CONFIG.MEMO_SHEET);
  if (!sheet) {
    sheet = ss.insertSheet(CONFIG.MEMO_SHEET, ss.getNumSheets());
    sheet.getRange(1, 1, 1, MEMO_HEADERS_.length).setValues([MEMO_HEADERS_.slice()]).setFontWeight('bold');
    sheet.setFrozenRows(1);
    sheet.getRange('B2').setNumberFormat('yyyy-mm-dd hh:mm:ss');
    sheet.getRange('C2').setNumberFormat('0');
    sheet.hideSheet();
  }
  // 前面加 '：一律當文字存，「=…」「12/10」這類內容才不會變成公式或日期
  sheet.getRange(2, 1, 1, MEMO_HEADERS_.length).setValues([[memo.text ? "'" + memo.text : '', new Date(memo.rev), memo.rev]]);
}

/** 重讀工作表並更新快取。在文件鎖內做：不會在別人寫入的途中讀到舊內容、又把它蓋回快取。 */
function refreshMemoCache_(ss) {
  return withDocumentLock_(function () { return cacheMemo_(readMemoFromSheet_(ss)); });
}

/* -------------------------------- API -------------------------------- */

function getMemo_() {
  return parseMemoCache_(scriptCache_().get(CONFIG.CACHE_KEYS.MEMO)) || refreshMemoCache_();
}

/** form = { text, baseRev }。回傳 { ok: true, memo } 或 { ok: false, conflict: true, memo: 目前試算表上的 }。 */
function saveMemo_(form) {
  if (typeof form.text !== 'string') throw new Error('留言板資料格式錯誤。');
  const text = form.text.replace(/\r\n?/g, '\n');
  if (text.length > MEMO_MAX_LENGTH_) throw new Error('留言板最多 ' + MEMO_MAX_LENGTH_ + ' 個字。');
  const baseRev = Number(form.baseRev) || 0;

  return withDocumentLock_(function () {
    const ss = getSpreadsheet_();
    const current = readMemoFromSheet_(ss);
    // 內容相同：重送、或兩台裝置改成一樣的內容
    if (current.text === text) return { ok: true, memo: cacheMemo_(current) };
    if (current.rev && current.rev !== baseRev) return { ok: false, conflict: true, memo: cacheMemo_(current) };

    const memo = { text: text, rev: Math.max(Date.now(), current.rev + 1, baseRev + 1) };
    writeMemoToSheet_(ss, memo);
    return { ok: true, memo: cacheMemo_(memo) };
  });
}
