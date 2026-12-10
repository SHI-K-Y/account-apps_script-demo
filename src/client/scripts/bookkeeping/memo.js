/* =============================================================================
 * Memo — 記帳頁最上方的留言板（記事本），所有裝置共用同一份（後端見 src/server/25_memo.gs）
 * -----------------------------------------------------------------------------
 * 打字後停 SAVE_DELAY_MS 自動儲存；離開輸入框、切到背景、關閉頁面前立刻儲存，沒有「儲存」按鈕。
 *
 * 狀態只有兩份文字：畫面上的（textarea）與 st.base（伺服器上 st.rev 那一版）。兩者不同就是「還沒同步」。
 *   - 收：開頁用啟動資料裡的 memo；之後頁面開著時每 POLL_MS、回到前景、切回記帳頁、點進輸入框時問一次伺服器。
 *         還沒同步、輸入法正在組字（composing）時不套用，不會打斷正在打的字。
 *   - 送：帶著 st.rev。另一台裝置先改過時後端回 conflict，這裡逐行合併兩邊的內容再送一次（merge）。
 *   - 每次輸入都連同 base／rev 存進 LocalCache：沒網路或來不及送出就關掉時，下次打開接著送。
 * ============================================================================= */
const Memo = (function() {
  const SAVE_DELAY_MS = 1000;
  const SAVE_TIMEOUT_MS = 45 * 1000;
  const POLL_MS = 30 * 1000;
  const SYNC_GAP_MS = 5 * 1000;      // 短時間內連續觸發（回到前景＋點進輸入框）只問一次

  const st = {
    base: '', rev: 0,
    saving: false, syncing: false, composing: false,
    lastSync: 0, timer: 0,
    error: '',
    lost: new Set(),   // 送出後沒收到回應的內容：其實可能已經寫進去了，之後看到它不算別的裝置改的
  };
  const input = () => document.getElementById('memoText');
  const dirty = () => input().value !== st.base;
  const offline = () => navigator.onLine === false;
  // 不支援 field-sizing 的瀏覽器（較舊的 Safari、Firefox）才需要自己量高度
  const selfSizing = typeof CSS !== 'undefined' && CSS.supports && CSS.supports('field-sizing', 'content');

  /* --------------------------------- 畫面 --------------------------------- */

  function autosize() {
    const el = input();
    if (selfSizing || !el.offsetParent) return;
    el.style.height = 'auto';
    el.style.height = (el.scrollHeight + el.offsetHeight - el.clientHeight) + 'px';
  }

  function timeText(ms) {
    const d = new Date(ms);
    const time = pad(d.getHours()) + ':' + pad(d.getMinutes());
    return d.toDateString() === new Date().toDateString() ? time : (d.getMonth() + 1) + '/' + d.getDate() + ' ' + time;
  }

  function paintStatus() {
    const el = document.getElementById('memoStatus');
    let text = st.rev ? '已同步 · ' + timeText(st.rev) : '';
    let kind = '';
    if (dirty()) {
      if (offline()) { text = '離線中，連上網路後自動同步'; kind = 'warn'; }
      else if (st.error) { text = st.error; kind = 'warn'; }
      else { text = '儲存中…'; kind = 'saving'; }
    }
    if (el.textContent !== text) el.textContent = text;
    el.dataset.kind = kind;
  }

  /** 換掉整份文字；正在輸入時游標留在原本的內容旁邊（前面沒變就照舊，變了就從結尾往回算）。 */
  function setText(text) {
    const el = input();
    const old = el.value;
    if (old === text) return;
    const at = el.selectionStart;
    const focused = document.activeElement === el;
    el.value = text;
    if (focused) {
      const pos = text.slice(0, at) === old.slice(0, at) ? at : Math.max(0, text.length - (old.length - at));
      el.setSelectionRange(pos, pos);
    }
    requestAnimationFrame(autosize);
  }

  /* --------------------------------- 同步 --------------------------------- */

  function persist() {
    LocalCache.saveMemo({ text: input().value, base: st.base, rev: st.rev });
  }

  function adopt(memo) {
    st.base = memo.text;
    st.rev = memo.rev;
  }

  function show(memo) {
    adopt(memo);
    setText(memo.text);
    paintStatus();
  }

  /** 伺服器上的內容比較新、而且這裡沒有還沒送出的修改：直接換上。 */
  function receive(memo) {
    if (!memo || memo.rev <= st.rev || st.saving || st.composing || dirty()) return;
    show(memo);
    persist();
  }

  /**
   * 逐行合併兩台裝置的修改：以另一台的內容為主，拿掉這裡刪掉的行，再把這裡新增（或改過）的行接在最後。
   * 兩邊都改同一行時兩個版本都留著，不會有內容不見。
   */
  function merge(base, local, remote) {
    const inBase = new Set(base.split('\n'));
    const inLocal = new Set(local.split('\n'));
    const inRemote = new Set(remote.split('\n'));
    const kept = remote.split('\n').filter(l => !l.trim() || inLocal.has(l) || !inBase.has(l)).join('\n');
    const added = local.split('\n').filter(l => l.trim() && !inBase.has(l) && !inRemote.has(l)).join('\n');
    const head = kept.replace(/\s+$/, '');
    return added ? (head ? head + '\n' : '') + added : kept;
  }

  function resolveConflict(memo) {
    if (st.lost.has(memo.text)) { adopt(memo); return; }   // 是自己先前送出的那一版
    const merged = merge(st.base, input().value, memo.text);
    adopt(memo);
    setText(merged);
    showToast('另一台裝置也改了留言板，已合併兩邊的內容', 'info');
  }

  function schedule() {
    clearTimeout(st.timer);
    st.timer = setTimeout(save, SAVE_DELAY_MS);
  }

  function save() {
    clearTimeout(st.timer);
    if (st.saving || !dirty()) return;
    if (offline()) { paintStatus(); return; }   // 恢復連線時再送（bind 的 online）
    const text = input().value;
    st.saving = true;
    st.error = '';
    paintStatus();
    const timeout = new Promise((_, reject) => setTimeout(() => reject({ transient: true }), SAVE_TIMEOUT_MS));
    Promise.race([Api.call('saveMemo', { text: text, baseRev: st.rev }), timeout]).then(res => {
      st.saving = false;
      if (res.ok) {
        adopt(res.memo);
        st.lost.clear();
      } else {
        if (st.composing) return;   // 合併會打斷組字：組字結束（compositionend）時會再送一次
        resolveConflict(res.memo);
      }
      st.lastSync = Date.now();
      persist();
      paintStatus();
      if (dirty()) schedule();
    }, err => {
      // 留著沒同步的狀態：下一次輸入、每 POLL_MS、恢復連線或回到前景時再送
      st.saving = false;
      st.lost.add(text);
      st.error = err.transient ? '尚未同步，稍後自動重試' : err.message;
      paintStatus();
    });
  }

  function sync(force) {
    if (st.syncing || st.saving || offline() || dirty()) return;
    if (!force && Date.now() - st.lastSync < SYNC_GAP_MS) return;
    st.syncing = true;
    st.lastSync = Date.now();
    Api.call('getMemo').then(memo => {
      st.syncing = false;
      receive(memo);
    }, () => { st.syncing = false; });   // 讀不到就維持畫面上的內容，下一輪再問
  }

  function saveOrSync() {
    if (dirty()) save(); else sync();
  }

  /* --------------------------------- 開機 --------------------------------- */

  /** 本機快取：上次來不及送出的內容接著送；伺服器沒有內嵌內容時，先顯示上次看到的。 */
  function restoreLocal() {
    if (dirty()) return;
    const saved = LocalCache.getMemo();
    const unsent = saved && saved.text !== saved.base && saved.text !== st.base;
    if (unsent) {
      // 連同當時的 base／rev 一起還原：期間別的裝置改過的話，儲存時會合併
      adopt({ text: saved.base, rev: saved.rev });
      setText(saved.text);
      paintStatus();
      schedule();
    } else if (saved && saved.rev > st.rev) {
      show({ text: saved.base, rev: saved.rev });
    } else if (!saved || saved.rev < st.rev) {
      persist();
    }
  }

  function bind() {
    const el = input();
    const onInput = () => { st.error = ''; autosize(); persist(); paintStatus(); schedule(); };
    el.addEventListener('input', onInput);
    el.addEventListener('compositionstart', () => { st.composing = true; });
    el.addEventListener('compositionend', () => { st.composing = false; onInput(); });
    el.addEventListener('focus', () => sync());
    el.addEventListener('blur', save);
    // 排在 app/ux.js 的離開保護之前：這裡先送出，那裡就會看到還有寫入沒完成而跳出確認
    window.addEventListener('beforeunload', save);
    window.addEventListener('online', saveOrSync);
    window.addEventListener('offline', paintStatus);
    window.addEventListener('resize', autosize, { passive: true });
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') save();
      // 晚一步：app/ux.js 的「久未使用自動同步」看到有請求進行中就不會做
      else setTimeout(saveOrSync, 0);
    });
    setInterval(() => {
      if (dirty()) save();
      else if (document.visibilityState === 'visible' && document.body.dataset.page === 'bookkeeping') sync();
    }, POLL_MS);
  }

  return {
    /** 開機第一段：畫出留言板。啟動資料的 memo 用完就拿掉，不跟著開機資料存進本機快取。 */
    start: function() {
      const boot = window.__INITIAL_DATA__;
      const embedded = boot && boot.memo;
      if (embedded) {
        delete boot.memo;
        st.lastSync = Date.now();
        show(embedded);   // 還不能存進 LocalCache：裡面可能有上次沒送出的內容，先由 restoreLocal 看過
      }
      LocalCache.whenReady().then(() => {
        restoreLocal();
        if (!embedded) BootPhase.idle(() => sync());
      });
      BootPhase.later(bind);
    },
    /** 切回記帳頁：隱藏時量不到高度，這時補量，並看看其他裝置有沒有改。 */
    onEnter: function() {
      requestAnimationFrame(autosize);
      sync();
    },
    sync: sync,
    merge: merge,
  };
})();
