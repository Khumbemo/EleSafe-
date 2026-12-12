const { chromium } = require(process.env.PLAYWRIGHT || 'playwright');
const BASE = process.argv[2]; const SHOTS = process.argv[3];
(async () => {
  const b = await chromium.launch({ args: ['--no-proxy-server'] });
  const ctx = await b.newContext({ viewport: { width: 400, height: 860 } });
  const p = await ctx.newPage();
  const errs = [];
  p.on('pageerror', e => errs.push('PAGEERROR ' + e.message));
  p.on('console', m => { if (m.type() === 'error' || m.type() === 'warning') errs.push(m.type() + ' ' + m.text().slice(0, 220)); });
  const step = async (name, fn) => { try { await fn(); console.log('ok  ', name); } catch (e) { console.log('FAIL', name, e.message.split('\n')[0]); } };
  const text = async () => (await p.innerText('main')).replace(/\s+/g, ' ');
  await p.goto(BASE + (process.env.PREVIEW ? 'test.html' : ''));
  await p.waitForSelector('#login', { timeout: 60000 });
  if (SHOTS) await p.screenshot({ path: SHOTS + '/1-login.png', fullPage: true });

  // villager
  await step('villager sign-in', async () => { await p.click('.demo button >> nth=0'); await p.waitForSelector('.tabs'); });
  await step('home shows nearby + warning', async () => { await p.waitForSelector('.map'); const t = await text(); if (!/near you/.test(t) || !/elephant warning/i.test(t)) throw Error(t.slice(0, 200)); });
  if (SHOTS) await p.screenshot({ path: SHOTS + '/2-home.png', fullPage: true });
  await step('report crop raid', async () => {
    await p.click('a[href="#/report"]'); await p.click('[data-type=crop_raid]');
    await p.click('[data-herd="5"]'); await p.selectOption('#rep-km', '1'); await p.click('[data-odir=NE]'); await p.click('[data-heading=S]');
    await p.fill('#rep-acres', '0.7'); await p.fill('#rep-place', 'Paddy by the church');
    await p.waitForFunction(() => /High/.test(document.querySelector('#rep-sev').textContent));
    if (SHOTS) await p.screenshot({ path: SHOTS + '/3-report.png', fullPage: true });
    await p.click('#rep-send'); await p.waitForSelector('text=Your report number is');
  });
  await step('my reports lists it', async () => { await p.click('a[href="#/cases"]'); await p.waitForSelector('.item'); const t = await text(); if (!/Paddy|Crop raid/.test(t)) throw Error(t); });
  if (!process.env.PREVIEW) await step('villager blocked from staff status', async () => { const r = await p.evaluate(async () => { const t = localStorage.getItem('hatialert.token'); const res = await fetch('/api/incidents?status=closed', { headers: { Authorization: 'Bearer ' + t } }); return res.status; }); if (r !== 403) throw Error('got ' + r); });
  await step('validation: no type', async () => { await p.click('a[href="#/report"]'); await p.click('#rep-send'); await p.waitForSelector('.err'); });
  await step('sign out', async () => { await p.click('a[href="#/more"]'); await p.click('#out'); await p.waitForSelector('#login'); });

  // guard
  await step('guard verifies newest case', async () => {
    await p.click('.demo button >> nth=1'); await p.waitForSelector('.tabs');
    await p.click('a[href="#/cases"]'); await p.waitForSelector('.item'); await p.click('.item >> nth=0');
    await p.waitForSelector('#act'); await p.fill('#act-note', 'Checked, fresh tracks.'); await p.click('[data-status=verified]');
    await p.waitForSelector('text=Checked, fresh tracks.');
    if (SHOTS) await p.screenshot({ path: SHOTS + '/4-case.png', fullPage: true });
  });
  await step('guard cannot resolve (no button)', async () => { if (await p.$('[data-status=resolved]')) throw Error('resolve shown'); });
  await step('warn nearby villages', async () => {
    await p.click('#warn'); await p.waitForSelector('#compose'); const pressed = await p.$$eval('[data-v][aria-pressed=true]', e => e.map(x => x.dataset.v));
    if (!pressed.length) throw Error('no villages'); await p.click('#compose button[type=submit]'); await p.waitForSelector('text=Alert sent');
  });
  await step('sign out guard', async () => { await p.click('a[href="#/more"]'); await p.click('#out'); await p.waitForSelector('#login'); });

  // officer
  await step('officer dashboard', async () => {
    await p.click('.demo button >> nth=2'); await p.waitForSelector('.tabs');
    await p.goto(BASE + (process.env.PREVIEW ? 'test.html' : '') + '#/dashboard'); await p.waitForSelector('.chart');
    await p.click('[data-days="90"]'); await p.waitForSelector('[data-days="90"][aria-pressed=true]');
    await p.click('#csv'); await p.waitForSelector('#csv-text'); const v = await p.inputValue('#csv-text'); if (!v.startsWith('report_no')) throw Error(v.slice(0, 50));
    if (SHOTS) await p.screenshot({ path: SHOTS + '/5-dash.png', fullPage: true });
  });
  await step('patterns: real reports only by default, honest about a small count', async () => {
    await p.goto(BASE + (process.env.PREVIEW ? 'test.html' : '') + '#/dashboard'); await p.waitForSelector('#pat-hours');
    const basis = await p.innerText('#pat-basis'); if (!/Based on 1 report since .+ False reports are left out/.test(basis)) throw Error(basis);
    if (!(await p.$('#pat-few'))) throw Error('no small-sample notice');
    if (await p.isChecked('#pat-sample')) throw Error('sample included by default');
    if (await p.$('#pat-sample-note')) throw Error('sample note shown');
  });
  await step('patterns: include sample data, charts, map squares and tables', async () => {
    await p.check('#pat-sample'); await p.waitForSelector('#pat-sample-note');
    const basis = await p.innerText('#pat-basis'); const n = +basis.match(/Based on (\d+) reports/)[1]; if (n < 60) throw Error(basis);
    if (await p.$('#pat-few')) throw Error('small-sample notice with ' + n);
    const villages = await p.$$eval('#pat-villages .hot li', (e) => e.length); if (villages < 5) throw Error('villages ' + villages);
    const cells = await p.$$eval('#pat-map .map .cell', (e) => e.length); if (cells < 5) throw Error('cells ' + cells);
    const months = await p.$$eval('#pat-months svg.chart rect.bar', (e) => e.length); if (months !== 12) throw Error('month bars ' + months);
    const hours = await p.$$eval('#pat-hours svg.chart rect.bar', (e) => e.length); if (hours !== 24) throw Error('hour bars ' + hours);
    const bands = await p.$$eval('#pat-hours svg.chart rect.band', (e) => e.length); if (bands !== 2) throw Error('night bands ' + bands);
    const t = await p.innerText('#pat-hours'); if (!/Night is 18:00 to 06:00 IST/.test(t) || !/\d+ \(\d+%\)/.test(t)) throw Error(t.slice(0, 200));
    await p.click('#pat-hours summary'); const rows = await p.$$eval('#pat-hours table tbody tr', (e) => e.length); if (rows !== 24) throw Error('hour rows ' + rows);
    for (const id of ['#pat-months', '#pat-hours', '#pat-map']) if (!(await p.getAttribute(id + ' svg[role=img]', 'aria-label'))) throw Error('no text alternative ' + id);
    if (SHOTS) await p.screenshot({ path: SHOTS + '/5b-patterns.png', fullPage: true });
  });
  await step('patterns: type filter and all-time period', async () => {
    await p.click('#pat-types [data-ptype=crop_raid]'); await p.waitForSelector('#pat-types [data-ptype=crop_raid][aria-pressed=true]');
    const t = await p.innerText('#pat-months'); if (!/Crop raid by month/.test(t)) throw Error(t.slice(0, 120));
    await p.click('[data-pmonths="0"]'); await p.waitForSelector('[data-pmonths="0"][aria-pressed=true]');
    const b = await p.innerText('#pat-basis'); if (!/from all time/.test(b)) throw Error(b);
  });
  await step('officer resolves path', async () => {
    await p.goto(BASE + (process.env.PREVIEW ? 'test.html' : '') + '#/cases'); await p.waitForSelector('.item'); await p.click('.item >> nth=0'); await p.waitForSelector('#act');
    for (const s of ['responded', 'resolved']) { await p.click(`[data-status=${s}]`); await p.waitForSelector('text=Status updated'); await p.waitForTimeout(300); }
    const t = await text(); if (!/Resolved/.test(t)) throw Error(t.slice(0, 120));
  });
  await step('alerts page', async () => { await p.click('a[href="#/alerts"]'); await p.waitForSelector('article'); });
  await step('guide page', async () => { await p.goto(BASE + (process.env.PREVIEW ? 'test.html' : '') + '#/guide'); await p.waitForSelector('text=Emergency numbers'); });
  if (SHOTS) await p.screenshot({ path: SHOTS + '/6-guide.png', fullPage: true });
  await step('profile radius', async () => { await p.goto(BASE + (process.env.PREVIEW ? 'test.html' : '') + '#/more'); await p.selectOption('#prof-radius', '10'); await p.click('#prof button[type=submit]'); await p.waitForSelector('text=Saved'); });
  await step('remove sample data', async () => { await p.goto(BASE + (process.env.PREVIEW ? 'test.html' : '') + '#/home'); await p.click('[data-ask]'); await p.click('[data-yes]'); await p.waitForSelector('text=Sample data removed'); });
  if (!process.env.PREVIEW) {
    // Warning devices (sirens, lights): officer adds one; its key is shown once.
    let key;
    await step('devices: add one, key shown once', async () => {
      await p.goto(BASE + '#/admin/devices'); await p.waitForSelector('#dev-add');
      await p.fill('#dev-add input[name=name]', 'Siren at Ralan church'); await p.selectOption('#dev-add select[name=village]', 'Ralan');
      await p.click('#dev-add button[type=submit]'); await p.waitForSelector('#dev-token');
      key = (await p.innerText('#dev-token')).trim(); if (!/^hd_[\w-]{40,}$/.test(key)) throw Error('key ' + key);
      const t = await p.innerText('#dev-list'); if (!/Siren at Ralan church/.test(t) || !/Never connected/.test(t)) throw Error(t.slice(0, 200));
      if (SHOTS) await p.screenshot({ path: SHOTS + '/8-devices.png', fullPage: true });
      await p.reload(); await p.waitForSelector('#dev-list'); if (await p.$('#dev-token')) throw Error('key shown again');
      if ((await p.innerText('#admin-body')).includes(key)) throw Error('key in page after reload');
    });
    await step('devices: a device polls; list shows it seen and sounding', async () => {
      const r = await fetch(BASE + 'api/device/state', { headers: { Authorization: 'Bearer ' + key, 'X-HatiAlert-Firmware': 'e2e/1' } });
      const st = await r.json(); if (r.status !== 200 || st.village !== 'Ralan' || typeof st.alarm !== 'boolean' || st.poll_seconds !== 30) throw Error(JSON.stringify(st));
      const again = await fetch(BASE + 'api/device/state', { headers: { Authorization: 'Bearer ' + key } }); if (again.status !== 429 || !again.headers.get('retry-after')) throw Error('no rate limit ' + again.status);
      await p.goto(BASE + '#/admin/system'); await p.goto(BASE + '#/admin/devices'); await p.waitForSelector('#dev-list .item');
      const t = await p.innerText('#dev-list'); if (!/Last seen just now/.test(t) || !/e2e\/1/.test(t)) throw Error(t.slice(0, 200));
    });
    // Reports by SMS: the provider posts a received text to the webhook.
    await step('SMS report shows in cases with the SMS badge and number', async () => {
      const post = (secret) => fetch(BASE + 'api/sms/inbound', { method: 'POST', headers: { 'X-HatiAlert-Secret': secret, 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'from=%2B919811122233&text=HATI+Ralan+3+crop' });
      if ((await post('wrong')).status !== 403) throw Error('wrong secret accepted');
      const r = await (await post(process.env.SMS_SECRET)).json(); if (r.result !== 'report' || !/^HA-/.test(r.ref)) throw Error(JSON.stringify(r));
      await p.goto(BASE + '#/cases'); await p.waitForSelector('.item');
      const item = p.locator('a.item', { hasText: r.ref }); await item.locator('.tag.sms').waitFor();
      await item.click(); await p.waitForSelector('#act');
      const t = await text(); if (!/Text message from 9811122233/i.test(t) || !/Reported by SMS: HATI Ralan 3 crop/.test(t) || !/Crop raid/.test(t)) throw Error(t.slice(0, 300));
      if (SHOTS) await p.screenshot({ path: SHOTS + '/9-sms-case.png', fullPage: true });
    });
    await step('SMS reply waits in Messages; System tab shows the webhook', async () => {
      await p.goto(BASE + '#/admin/messages'); await p.waitForSelector('#replies [data-reply]');
      const t = await p.innerText('#replies'); if (!/report HA-\d{4}-\d{4} received for Ralan/.test(t) || !/9811122233/.test(t)) throw Error(t.slice(0, 200));
      await p.goto(BASE + '#/admin/system'); await p.waitForSelector('#sys-inbound');
      const s = await p.innerText('#sys-inbound'); if (!/^On\./m.test(s) || !s.includes('/api/sms/inbound') || s.includes(process.env.SMS_SECRET)) throw Error(s.slice(0, 200));
    });
  }
  await step('desktop layout', async () => { await p.setViewportSize({ width: 1280, height: 860 }); await p.goto(BASE + (process.env.PREVIEW ? 'test.html' : '') + '#/home'); await p.waitForSelector('.map'); const w = await p.evaluate(() => document.documentElement.scrollWidth); if (w > 1280) throw Error('overflow ' + w); });
  if (SHOTS) await p.screenshot({ path: SHOTS + '/7-desktop.png' });
  await step('no horizontal overflow at 400px', async () => { await p.setViewportSize({ width: 400, height: 860 }); for (const r of ['#/home', '#/report', '#/cases', '#/alerts', '#/more', '#/guide']) { await p.goto(BASE + (process.env.PREVIEW ? 'test.html' : '') + r); await p.waitForTimeout(400); const w = await p.evaluate(() => document.documentElement.scrollWidth); if (w > 400) throw Error(r + ' ' + w); } });
  await p.goto(BASE + (process.env.PREVIEW ? 'test.html' : '') + '#/more'); await p.waitForSelector('#out'); console.log('ENGINE:', (await p.innerText('main')).match(/Engine: .*/)?.[0]);
  console.log('ERRORS:', JSON.stringify([...new Set(errs)], null, 1));
  await b.close();
})();
