// 留言板（記帳頁最上方的記事本，所有裝置共用一份）：
//   1. 後端（25_memo.gs）：存進隱藏工作表、原樣讀回、只讀快取就能回答、別的裝置改過時回 conflict 而不是蓋掉
//   2. 開頁：doGet 內嵌留言板，不寫進備援快照、也不開試算表
//   3. 前端（bookkeeping/memo.js）：合併規則；兩台裝置自動同步、同時修改時兩邊都留著、沒網路時下次打開接著送
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { createBackend, ROOT, browserTests } from './helpers.mjs';
import { createDevApp } from '../dev-server.mjs';

const web = await browserTests();
const NO_BROWSER = web.skip;

const MEMO_KEY = 'MEMO_V1';
const SHEET = '_留言板';

/* ------------------------------- 1. 後端 ------------------------------- */

test('留言板（後端）：沒留過言時是空的，讀取不會建立工作表；第一次儲存才建立，而且是隱藏的', () => {
  const b = createBackend();
  assert.deepEqual(b.call('getMemo'), { text: '', rev: 0 });
  assert.equal(b.sheet(SHEET), null);

  const res = b.call('saveMemo', { text: '記得繳電信費', baseRev: 0 });
  assert.equal(res.ok, true);
  assert.equal(res.memo.text, '記得繳電信費');
  assert.ok(res.memo.rev > 0);
  assert.equal(b.sheet(SHEET).isSheetHidden(), true);
  assert.deepEqual(b.call('getMemo'), res.memo);
});

test('留言板（後端）：換行、頭尾空白、像公式或日期的內容都原樣保留', () => {
  const b = createBackend();
  let rev = 0;
  for (const text of ['=SUM(A1:A9)', '2026-12-10', '0912', "'引號開頭", '第一行\n\n  第三行 \n', '😀 emoji </script>']) {
    const res = b.call('saveMemo', { text, baseRev: rev });
    assert.equal(res.ok, true, JSON.stringify(text));
    rev = res.memo.rev;
    b.runtime.clearCache();   // 從試算表重讀，不是讀快取
    assert.deepEqual(b.call('getMemo'), { text, rev }, JSON.stringify(text));
  }
  const cleared = b.call('saveMemo', { text: '', baseRev: rev });
  assert.equal(cleared.ok, true, '可以清空');
  b.runtime.clearCache();
  assert.equal(b.call('getMemo').text, '');
});

test('留言板（後端）：別的裝置先改過時不寫入，回傳 conflict 與最新內容；內容相同的重送視為成功', () => {
  const b = createBackend();
  const first = b.call('saveMemo', { text: 'A', baseRev: 0 }).memo;
  const second = b.call('saveMemo', { text: 'A\nB', baseRev: first.rev }).memo;
  assert.ok(second.rev > first.rev, '版本只會變大（同一毫秒內也是）');

  const stale = b.call('saveMemo', { text: 'A\nC', baseRev: first.rev });
  assert.deepEqual(stale, { ok: false, conflict: true, memo: second });
  assert.deepEqual(b.call('getMemo'), second, '沒有被蓋掉');

  const resent = b.call('saveMemo', { text: 'A\nB', baseRev: first.rev });
  assert.deepEqual(resent, { ok: true, memo: second }, '第一次其實已經寫進去、只是沒收到回應');
  assert.equal(b.call('saveMemo', { text: 'A\nB\nC', baseRev: second.rev }).ok, true);
});

test('留言板（後端）：長度與格式檢查', () => {
  const b = createBackend();
  assert.equal(b.call('saveMemo', { text: '字'.repeat(5000), baseRev: 0 }).ok, true);
  assert.throws(() => b.call('saveMemo', { text: '字'.repeat(5001), baseRev: 0 }), /最多 5000 個字/);
  assert.throws(() => b.call('saveMemo', { baseRev: 0 }), /格式錯誤/);
  const html = fs.readFileSync(path.join(ROOT, 'src/client/pages/bookkeeping.html'), 'utf8');
  assert.match(html, /id="memoText"[^>]* maxlength="5000"/, '前端的上限相同');
});

test('留言板（後端）：快取命中時不開試算表；直接改試算表（onEdit）之後會重讀；唯讀權杖不能改', () => {
  const b = createBackend({ properties: { API_READ_TOKEN: 'r'.repeat(32) } });
  b.call('saveMemo', { text: '第一版', baseRev: 0 });
  const s = b.runtime.stats;
  const before = { app: s.spreadsheetApp, reads: s.reads };
  assert.equal(b.call('getMemo').text, '第一版');
  assert.deepEqual({ app: s.spreadsheetApp, reads: s.reads }, before);

  b.sheet(SHEET).getRange('A2').setValue('在試算表裡改的');
  b.fns.onEdit({ range: b.sheet(SHEET).getRange('A2') });
  assert.equal(b.runtime.cache.has(MEMO_KEY), false);
  assert.equal(b.call('getMemo').text, '在試算表裡改的');

  const token = 'r'.repeat(32);
  assert.equal(b.post({ token, action: 'getMemo' }).data.text, '在試算表裡改的');
  assert.match(b.post({ token, action: 'saveMemo', args: [{ text: 'x', baseRev: 0 }] }).error, /只能讀取/);
});

/* ------------------------------- 2. 開頁 ------------------------------- */

test('留言板（開頁）：doGet 內嵌最新的留言板，不開試算表、不寫進備援快照；快取沒有時不帶', () => {
  const b = createBackend();
  b.call('getInitialData', true);
  b.call('saveMemo', { text: '</script> 留言內容', baseRev: 0 });
  const bootOf = () => JSON.parse(b.fns.doGet().getContent().match(/window\.__INITIAL_DATA__ = (.*);/)[1]);

  const s = b.runtime.stats;
  const before = { app: s.spreadsheetApp, reads: s.reads };
  assert.equal(bootOf().memo.text, '</script> 留言內容');
  assert.deepEqual({ app: s.spreadsheetApp, reads: s.reads }, before);
  assert.doesNotMatch(b.runtime.properties.get('BOOT_SNAPSHOT_V2'), /留言內容/);

  b.runtime.cache.delete(MEMO_KEY);
  const boot = bootOf();
  assert.equal(boot.memo, undefined);
  assert.equal(boot.fromFreshCache, true, '其他資料不受影響，不會因此多一次背景同步');
});

/* ------------------------------- 3. 前端 ------------------------------- */

function loadMerge() {
  const ctx = vm.createContext({ document: {}, navigator: {}, setTimeout, clearTimeout });
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'src/client/scripts/bookkeeping/memo.js'), 'utf8') + '\nthis.Memo = Memo;', ctx);
  return ctx.Memo.merge;
}

test('留言板（前端）：合併兩台裝置的修改', () => {
  const merge = loadMerge();
  const base = '牛奶\n雞蛋';
  assert.equal(merge(base, '牛奶\n雞蛋\n水果', '牛奶\n雞蛋\n麵包'), '牛奶\n雞蛋\n麵包\n水果', '各加一行：都留著');
  assert.equal(merge(base, '雞蛋', '牛奶\n雞蛋\n麵包'), '雞蛋\n麵包', '這裡刪掉的行也刪掉');
  assert.equal(merge(base, '牛奶 2 瓶\n雞蛋', '低脂牛奶\n雞蛋'), '低脂牛奶\n雞蛋\n牛奶 2 瓶', '改同一行：兩個版本都留');
  assert.equal(merge(base, '牛奶\n雞蛋\n水果', ''), '水果', '另一台清空：只留這裡新加的');
  assert.equal(merge(base, '', '牛奶\n雞蛋\n麵包'), '麵包', '這裡清空：只留另一晨光加的');
  assert.equal(merge('', 'A', 'B'), 'B\nA');
  assert.equal(merge(base, '牛奶\n雞蛋\n麵包', '牛奶\n雞蛋\n麵包'), '牛奶\n雞蛋\n麵包', '改成一樣的內容不重複');
});

/** 頁面端：把定時同步（30 秒）加快成 0.5 秒，其餘計時器不變。 */
function fastPolling() {
  const real = window.setInterval;
  window.setInterval = (fn, ms, ...rest) => real(fn, ms === 30000 ? 500 : ms, ...rest);
}

async function openDevices(count, opts) {
  const browser = await web.browser();
  const app = createDevApp({ fixture: true, quiet: true });
  await new Promise(r => app.server.listen(0, '127.0.0.1', r));
  const url = 'http://127.0.0.1:' + app.server.address().port + '/';
  const devices = [];
  const errors = [];
  for (let i = 0; i < count; i++) {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, locale: 'zh-TW', timezoneId: 'Asia/Taipei' });
    if (opts && opts.fast) await context.addInitScript(fastPolling);
    const page = await context.newPage();
    page.on('pageerror', e => errors.push(e.message));
    page.on('dialog', d => d.accept().catch(() => {}));
    devices.push({ context, page, open: async () => {
      await page.goto(url);
      await page.waitForFunction(() => document.documentElement.classList.contains('boot-ready') && DeferredApp.loaded(), null, { timeout: 60000 });
    } });
  }
  return {
    devices, errors,
    server: (action, ...args) => app.getApi().api({ action, args }),
    close: async () => {
      for (const d of devices) await d.context.close().catch(() => {});
      await new Promise(r => app.server.close(r));
    },
  };
}
const text = page => page.inputValue('#memoText');
const synced = page => page.waitForFunction(() => /^已同步/.test(document.getElementById('memoStatus').textContent), null, { timeout: 10000 });

test('留言板（瀏覽器）：位置在支出／收入切換下方、記帳區上方；切換支出／收入都看得到', { skip: NO_BROWSER }, async () => {
  const s = await openDevices(1);
  try {
    const { page, open } = s.devices[0];
    await open();
    const layout = () => page.evaluate(() => {
      const r = sel => document.querySelector(sel).getBoundingClientRect();
      return { tabs: r('#pageBookkeeping .tabs').bottom, top: r('.memo').top, bottom: r('.memo').bottom, entry: r('.panel.active .entry').top };
    });
    const check = l => assert.ok(l.tabs < l.top && l.bottom > l.top && l.bottom < l.entry, JSON.stringify(l));
    check(await layout());
    await page.tap('.tab[data-tab="income"]');
    await page.waitForTimeout(600);
    check(await layout());

    // 高度跟著內容長，太長時框內捲動
    const height = () => page.evaluate(() => document.getElementById('memoText').offsetHeight);
    const one = await height();
    await page.fill('#memoText', '一\n二\n三');
    const three = await height();
    assert.ok(three > one, one + ' → ' + three);
    await page.fill('#memoText', Array.from({ length: 60 }, (_, i) => '第 ' + i + ' 行').join('\n'));
    assert.equal(await height(), 200);
    assert.deepEqual(s.errors, []);
  } finally { await s.close(); }
});

test('留言板（瀏覽器）：一台裝置寫下後自動儲存，另一台開著的頁面不用操作就會更新，重新開啟也看得到', { skip: NO_BROWSER }, async () => {
  const s = await openDevices(2, { fast: true });
  try {
    const [a, b] = s.devices;
    await a.open();
    await b.open();
    await a.page.tap('#memoText');
    await a.page.keyboard.type('週五記得換匯');
    await synced(a.page);
    assert.equal(s.server('getMemo').text, '週五記得換匯');

    await b.page.waitForFunction(() => document.getElementById('memoText').value === '週五記得換匯', null, { timeout: 12000 });
    await b.open();
    assert.equal(await text(b.page), '週五記得換匯');
    assert.equal(await b.page.evaluate(() => 'memo' in window.__INITIAL_DATA__), false, '不會跟著開機資料存進本機快取');
    assert.deepEqual(s.errors, []);
  } finally { await s.close(); }
});

test('留言板（瀏覽器）：兩台裝置同時修改時合併，兩邊的內容都留著', { skip: NO_BROWSER }, async () => {
  const s = await openDevices(1);
  try {
    const { page, open } = s.devices[0];
    const first = s.server('saveMemo', { text: '共同的一行', baseRev: 0 }).memo;
    await open();
    assert.equal(await text(page), '共同的一行');

    s.server('saveMemo', { text: '共同的一行\n另一台加的', baseRev: first.rev });
    await page.fill('#memoText', '共同的一行\n這台加的');
    const want = '共同的一行\n另一台加的\n這台加的';
    await page.waitForFunction(v => document.getElementById('memoText').value === v, want, { timeout: 10000 });
    await synced(page);
    assert.equal(s.server('getMemo').text, want);
    assert.match(await page.textContent('#toast'), /已合併兩邊的內容/);
    assert.deepEqual(s.errors, []);
  } finally { await s.close(); }
});

test('留言板（瀏覽器）：送出後沒收到回應，繼續打字再送時不會把自己的內容當成別台裝置的', { skip: NO_BROWSER }, async () => {
  const s = await openDevices(1);
  try {
    const { page, context, open } = s.devices[0];
    await open();
    let dropped = 0;
    await context.route(/\/__rpc$/, async route => {
      const req = route.request().postDataJSON().args[0];
      if (req.action !== 'saveMemo' || dropped) return route.continue();
      dropped++;
      await route.fetch();          // 伺服器收到、也寫進去了
      return route.abort();         // 但回應沒有回到瀏覽器
    });
    await page.fill('#memoText', '買牛');
    await page.waitForFunction(() => /尚未同步/.test(document.getElementById('memoStatus').textContent), null, { timeout: 10000 });
    assert.equal(s.server('getMemo').text, '買牛');
    await page.fill('#memoText', '買牛奶');
    await synced(page);
    assert.equal(await text(page), '買牛奶');
    assert.equal(s.server('getMemo').text, '買牛奶');
    assert.deepEqual(s.errors, []);
  } finally { await s.close(); }
});

test('留言板（瀏覽器）：沒網路時寫的內容，恢復連線後自動送出；來不及送就關掉，下次打開接著送', { skip: NO_BROWSER }, async () => {
  const s = await openDevices(1);
  try {
    const { page, context, open } = s.devices[0];
    await open();
    await context.setOffline(true);
    await page.fill('#memoText', '離線寫的');
    await page.waitForFunction(() => /離線/.test(document.getElementById('memoStatus').textContent), null, { timeout: 5000 });
    await context.setOffline(false);
    await synced(page);
    assert.equal(s.server('getMemo').text, '離線寫的');

    // 送不出去就關掉頁面；期間另一台裝置也改了
    await context.route(/\/__rpc$/, route => (route.request().postDataJSON().args[0].action === 'saveMemo' ? route.abort() : route.continue()));
    await page.fill('#memoText', '離線寫的\n還沒送出');
    await page.waitForFunction(() => /尚未同步/.test(document.getElementById('memoStatus').textContent), null, { timeout: 10000 });
    await page.evaluate(() => LocalCache.flush());
    s.server('saveMemo', { text: '離線寫的\n另一台加的', baseRev: s.server('getMemo').rev });
    await context.unroute(/\/__rpc$/);
    await open();
    const want = '離線寫的\n另一台加的\n還沒送出';
    await page.waitForFunction(v => document.getElementById('memoText').value === v, want, { timeout: 10000 });
    await synced(page);
    assert.equal(s.server('getMemo').text, want);
    assert.deepEqual(s.errors, []);
  } finally { await s.close(); }
});
