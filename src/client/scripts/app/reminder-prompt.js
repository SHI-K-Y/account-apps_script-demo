/* =============================================================================
 * ReminderPrompt — 打開記帳簿時跳出「午餐尚未記帳」提醒卡片
 * -----------------------------------------------------------------------------
 * 什麼時候該提醒由 core/reminders.js 的 RecordReminders 判斷，這裡負責：
 *   - 時機：開機一畫好首屏就用手上的資料（頁面內嵌的啟動資料或本機快取）檢查，不等背景同步（真實環境要好幾秒）；
 *     背景同步回來後用最新資料再檢查一次：卡片開著時拿掉其他裝置已經記好的項目（全記好了就自動收起），
 *     開機時還無法判斷或當時沒有該提醒的，這時補跳出來。頁面從背景回到前景時再檢查一次（會等那時的同步結束，
 *     因為放在記憶體裡的資料可能已經過了很久）。頁面一直開著時不會中途跳出來。
 *   - 前往記帳：切到記帳頁的支出／收入、日期設為今天、選好提醒的項目。
 *   - 關閉：這次開啟期間不再出現；重新整理或重新開啟後仍會提醒。
 *   - 今日不再顯示：今天之內都不再出現（所有裝置），隔天自動恢復。同時記在三個地方：這次開啟期間的記憶體、
 *     這台裝置（localStorage）、伺服器（settings metadata 的 recordReminderSnooze，跟著開機資料帶回來）。
 *     不能只靠 localStorage：網頁在 Apps Script 的第三方 iframe 裡，Safari／iOS 只保留到關閉頁面為止。
 *   - 同時有多個提醒時一次顯示一張，處理完一張再顯示下一張。
 * 「關閉」「今日不再顯示」以項目為單位（同一個項目有多條提醒規則時共用一張卡片）。
 * ============================================================================= */
const ReminderPrompt = (function() {
  const RETRY_MS = 400;

  const st = {
    started: false,
    bound: false,
    syncing: 0,
    wantCheck: false,   // 有一次檢查在等條件（資料、載入畫面、其他視窗）
    eager: false,       // 開機的這次檢查：不等背景同步，先用手上的資料判斷
    waitTimer: 0,
    closed: new Set(),  // 這次開啟期間按過「關閉」或「前往記帳」：key@日期
    snoozed: new Set(), // 這次開啟期間按過「今日不再顯示」：key@日期（伺服器還沒回應、這台裝置又存不了時也有效）
    current: null,
    queue: [],
  };

  const $ = id => document.getElementById(id);
  const todayISO = () => getClientToday().todayISO;
  const sessionKey = key => key + '@' + todayISO();

  /* ------------------------------- 資料來源 ------------------------------- */

  function optionItems() {
    const o = state.data && state.data.options;
    if (!o || o === DEFAULT_OPTIONS_FALLBACK) return null;
    return { expense: o.expenseItems || [], income: o.incomeItems || [] };
  }

  /** 本月的完整紀錄 { expense, income }；還沒有完整的當月資料時回傳 null（無法判斷就不提醒）。 */
  function currentRecords() {
    const month = getClientToday().currentMonth;
    if (!state.data || !Array.isArray(state.data.months) || state.data.months.indexOf(month) === -1) return null;

    const rs = state.recentState;
    if (getMonth() === month && rs && Array.isArray(rs.expense.fullRecords) && Array.isArray(rs.income.fullRecords)) {
      return { expense: rs.expense.fullRecords, income: rs.income.fullRecords };
    }

    const hasFull = d => Boolean(d && d.month === month && Array.isArray(d.fullExpenses) && Array.isArray(d.fullIncomes));
    const cached = LocalCache.getRecent(month);
    const src = hasFull(cached) ? cached : hasFull(state.data.initialRecent) ? state.data.initialRecent : null;
    if (!src) return null;
    const pending = list => (list || []).filter(r => r && r.month === month);
    return {
      expense: pending(window.__activePendingExpenses).concat(src.fullExpenses),
      income: pending(window.__activePendingIncomes).concat(src.fullIncomes),
    };
  }

  function isSnoozed(key) {
    const today = todayISO();
    return st.snoozed.has(key + '@' + today) ||
      LocalCache.getReminderSnooze(today).indexOf(key) !== -1 ||
      RecordReminders.snoozedKeys(today).indexOf(key) !== -1;
  }

  /** 現在該跳出的提醒；資料還不夠判斷時回傳 null。 */
  function dueNow() {
    const items = optionItems();
    const records = currentRecords();
    if (!items || !records) return null;
    return RecordReminders.due({
      now: new Date(),
      records: records,
      items: items,
      skip: key => st.closed.has(sessionKey(key)) || isSnoozed(key),
    });
  }

  /* --------------------------------- 時機 --------------------------------- */

  function isOpen() {
    const el = $('reminderModal');
    return Boolean(el && el.classList.contains('show'));
  }

  /** 還不適合跳出來：載入畫面還在、正在處理中、其他視窗開著。 */
  function blocked() {
    if (window.__boot && !window.__boot.finished) return true;
    if (document.body.classList.contains('busy')) return true;
    return Boolean(document.querySelector('.modal-backdrop.show'));
  }

  /** delay：等多久再檢查（預設 300ms，合併短時間內連續的資料更新；開機那次是 0）。 */
  function requestCheck(delay) {
    if (!st.started) return;
    st.wantCheck = true;
    if (st.syncing > 0 && !st.eager) return; // 同步結束時會再呼叫
    clearTimeout(st.waitTimer);
    st.waitTimer = setTimeout(attempt, delay === undefined ? 300 : delay);
  }

  function attempt() {
    if (!st.wantCheck || (st.syncing > 0 && !st.eager)) return;
    if (document.visibilityState === 'hidden') return; // 回到前景時會再檢查
    if (isOpen()) { st.wantCheck = false; refresh(); return; }
    if (blocked()) { st.waitTimer = setTimeout(attempt, RETRY_MS); return; }
    const list = dueNow();
    if (list === null) return; // 當月資料還沒到：資料更新或同步結束時再試
    st.wantCheck = false;
    if (st.eager) {
      st.eager = false;
      // 用的是同步前的資料：同步回來後再用最新資料檢查一次（開著就更新卡片，沒開就看要不要補跳）
      if (st.syncing > 0) st.wantCheck = true;
    }
    if (list.length) open(list);
  }

  /* --------------------------------- 卡片 --------------------------------- */

  function describe(r) {
    const kind = RecordReminders.TYPE_LABELS[r.type] || '';
    return r.scope === 'month'
      ? '這個月還沒有「' + r.item + '」的' + kind + '紀錄'
      : '今天 ' + r.time + ' 後還沒有「' + r.item + '」的' + kind + '紀錄';
  }

  function paint(animate) {
    const r = st.current;
    if (!r) return;
    $('reminderModalTitle').textContent = r.item + '尚未記帳';
    $('reminderModalKicker').textContent = '記帳提醒 · ' + RecordReminders.scheduleText(r);
    $('reminderModalDesc').textContent = describe(r);
    const note = $('reminderModalNote');
    if (note) {
      note.textContent = r.notes.join('\n');
      note.hidden = !r.notes.length;
    }
    const icon = $('reminderModalIcon');
    if (icon) icon.dataset.type = r.type;
    const more = $('reminderModalMore');
    if (more) {
      more.hidden = !st.queue.length;
      more.textContent = st.queue.length
        ? '還有 ' + st.queue.length + ' 項尚未記帳：' + st.queue.map(q => q.item).join('、')
        : '';
    }
    const card = $('reminderCard');
    if (card) card.classList.toggle('has-more', st.queue.length > 0);
    if (animate && card) {
      Motion.animate(card.querySelector('.reminder-header'), {
        full: [{ opacity: 0, transform: 'translateX(18px)' }, { opacity: 1, transform: 'none' }],
        lite: [{ opacity: 0 }, { opacity: 1 }],
      }, { duration: Motion.dur('base'), easing: Motion.ease('out') });
    }
  }

  function focusPrimary() {
    setTimeout(() => {
      const go = $('reminderGoBtn');
      if (go && isOpen()) go.focus({ preventScroll: true });
    }, 60);
  }

  function open(list) {
    const el = $('reminderModal');
    if (!el) return;
    st.queue = list.slice();
    st.current = st.queue.shift();
    paint(false);
    openModal(el);
    Motion.haptic('light');
    focusPrimary();
  }

  function hide() {
    st.current = null;
    st.queue = [];
    const el = $('reminderModal');
    if (el) closeModal(el);
  }

  /** 處理完目前這張：還有下一張就換上，沒有就收起來。 */
  function advance() {
    st.current = st.queue.shift() || null;
    if (!st.current) { hide(); return; }
    paint(true);
    focusPrimary();
  }

  /** 卡片開著時資料更新（例如背景同步帶回其他裝置記的帳）：已經記了的就拿掉。 */
  function refresh() {
    if (!isOpen() || !st.current) return;
    const list = dueNow();
    if (!list) return;
    const keys = new Set(list.map(r => r.key));
    st.queue = st.queue.filter(r => keys.has(r.key));
    if (keys.has(st.current.key)) paint(false);
    else advance();
  }

  function onClose() {
    if (st.current) st.closed.add(sessionKey(st.current.key));
    advance();
  }

  function onSnooze() {
    const r = st.current;
    if (!r) { hide(); return; }
    const today = todayISO();
    st.snoozed.add(r.key + '@' + today);
    const keys = LocalCache.getReminderSnooze(today);
    if (keys.indexOf(r.key) === -1) keys.push(r.key);
    LocalCache.saveReminderSnooze(today, keys);
    saveSnoozeToServer(r, today);
    showToast('今天不會再提醒「' + r.item + '」', 'info');
    advance();
  }

  /** 存到伺服器：下次打開（換裝置、Safari 清掉 iframe 的儲存）時開機資料就帶得到。 */
  function saveSnoozeToServer(r, today) {
    Api.call('snoozeRecordReminder', { date: today, key: r.key })
      .then(res => {
        const meta = res && res.metadata;
        if (!meta) return;
        settingsState.metadata = meta;
        if (state.data) state.data.settingsMetadata = meta;
        LocalCache.saveSettingsMetadata(meta);
      })
      .catch(() => {
        showToast('「今日不再顯示」沒有同步成功，重新打開記帳簿時可能還會提醒「' + r.item + '」', 'error');
      });
  }

  function onGo() {
    const r = st.current;
    if (!r) { hide(); return; }
    st.closed.add(sessionKey(r.key));
    hide();
    goRecord(r);
  }

  /* ------------------------------- 前往記帳 ------------------------------- */

  function whenOnBookkeeping(fn) {
    if (document.body.dataset.page === 'bookkeeping') { fn(); return; }
    switchPage('bookkeeping');
    const startedAt = Date.now();
    const tick = () => {
      // 換頁可能走 View Transition，真正切過去要等下一幀以後
      if (document.body.dataset.page === 'bookkeeping' || Date.now() - startedAt > 1500) fn();
      else requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }

  function goRecord(r) {
    whenOnBookkeeping(() => {
      const client = getClientToday();
      // 提醒判斷的是本月，記帳也記到本月今天
      const select = $('monthSelect');
      if (select && getMonth() !== client.currentMonth && state.data.months.indexOf(client.currentMonth) !== -1) {
        select.value = client.currentMonth;
        select.dispatchEvent(new Event('change', { bubbles: true }));
      }
      const tab = document.querySelector('.tab[data-tab="' + r.type + '"]');
      if (tab && !tab.classList.contains('active')) tab.click();
      const dateInput = $(r.type + 'Date');
      if (dateInput && dateInput.value !== client.todayISO) setToday(r.type + 'Date');

      if (r.type === 'income') {
        state.income.item = r.item;
        renderIncomeChoices();
      } else {
        selectExpenseItem(r.item);
      }

      // 自動捲動開著：跟自己點選項目一樣帶到下一步；關著：捲到項目區，讓人看到已經選好
      setTimeout(() => {
        if (Prefs.get().autoScroll) onUserPick(r.type, 'item');
        else goToEntryStep(r.type, 'item', { reason: 'pick' });
      }, 120);
    });
  }

  /* --------------------------------- 綁定 --------------------------------- */

  function bind() {
    if (st.bound) return;
    st.bound = true;
    ModalManager.register('reminderModal', { close: onClose });
    const on = (id, fn) => { const el = $(id); if (el) el.addEventListener('click', fn); };
    on('reminderCloseBtn', onClose);
    on('reminderSnoozeBtn', onSnooze);
    on('reminderGoBtn', onGo);
    const modal = $('reminderModal');
    if (modal) modal.addEventListener('click', e => { if (e.target === e.currentTarget) onClose(); });

    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState !== 'visible') return;
      // 久未使用時 UxEnhancements 會開始背景同步；晚一拍再檢查，requestCheck 會等同步結束
      setTimeout(requestCheck, 0);
    });
  }

  return {
    /** 開機第二段呼叫一次（app/bootstrap.js）：不等背景同步，馬上用手上的資料檢查。 */
    start: function() {
      st.started = true;
      st.eager = true;
      bind();
      requestCheck(0);
    },
    /** 背景同步開始／結束（app/bootstrap.js）：開機那次以外，同步中先不判斷，結束後用最新資料檢查。 */
    syncStarted: function() { st.syncing += 1; },
    syncFinished: function() {
      st.syncing = Math.max(0, st.syncing - 1);
      if (st.syncing > 0) return;
      st.eager = false;   // 同步回來了：之後都用最新資料
      if (st.wantCheck) requestCheck(0);
    },
    /** 記帳列表的資料換新時（bookkeeping/recent.js）。 */
    onRecordsChanged: function() {
      if (isOpen()) refresh();
      else if (st.wantCheck) requestCheck();
    },
    currentRecords: currentRecords,
    optionItems: optionItems,
    isSnoozed: isSnoozed,
  };
})();
