// Wi-Fi 传书 upload page (the browser side served by the phone).
//
// Two complaints this pins down:
//
// 1. A big batch appended rows at the bottom, so the files being uploaded now
//    were off-screen. Rows must be newest-first and a small tally has to stay
//    on top (sticky) while the list scrolls.
// 2. The page could not say what happened to a file: the endpoint returned
//    freetext arrays and the page matched them to rows by filename prefix, so
//    a duplicate/error whose reported name did not prefix-match silently showed
//    "已导入". The page must trust the structured per-file status.
//
// The page under test is extracted from the Go source (served as-is by the
// phone), and /upload is mocked by a tiny local server.
//
// Run: node web/e2e/run.cjs wifi-upload
const __e2e = require('./e2e-paths.cjs');
const __dir = __e2e.DIR, __sh = __e2e.SHOTS;
const fs = require('fs');
const http = require('http');
const path = require('path');
const { chromium } = require('playwright-core');

const REPO = path.resolve(__dir, '..', '..');
const SRC = path.join(REPO, 'app', 'internal', 'app', 'wifi_share.go');

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
}

function extractPage() {
  const src = fs.readFileSync(SRC, 'utf8');
  const m = src.match(/const wifiShareUploadPage = `([\s\S]*?)`/);
  if (!m || !m[1].includes('</html>')) throw new Error('could not extract wifiShareUploadPage');
  return m[1];
}

function startMock(html) {
  let releaseSlow;
  const slowGate = new Promise((r) => {
    releaseSlow = r;
  });
  let releaseGate;
  const uploadGate = new Promise((r) => {
    releaseGate = r;
  });
  const state = { inflight: 0, maxInflight: 0, seen: [] };
  const server = http.createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
      return;
    }
    if (req.method !== 'POST' || req.url !== '/upload') {
      res.writeHead(404);
      res.end();
      return;
    }
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      const body = Buffer.concat(chunks).toString('latin1');
      const m = body.match(/filename="([^"]*)"/);
      const name = m ? m[1] : '';
      state.seen.push(name);
      state.inflight++;
      state.maxInflight = Math.max(state.maxInflight, state.inflight);
      const finish = (payload) => {
        state.inflight--;
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(payload));
      };
      if (name === 'slow.epub') await slowGate;
      if (/^gate/.test(name)) await uploadGate;
      let result;
      if (/^dup/.test(name)) {
        // Deliberately report a browser-style path: the old prefix match broke on this.
        result = {
          name: 'C:\\fakepath\\' + name,
          status: 'duplicate',
          title: '旧书',
          message: '已有《旧书》',
        };
      } else if (/^bad/.test(name)) {
        result = { name, status: 'error', message: '文件头不是 ZIP' };
      } else {
        result = { name, status: 'imported', title: '书-' + name };
      }
      finish({ results: [result] });
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        server,
        port: server.address().port,
        state,
        releaseSlow: () => releaseSlow(),
        releaseGate: () => releaseGate(),
      });
    });
  });
}

async function main() {
  const html = extractPage();
  const mock = await startMock(html);
  const browser = await chromium.launch({
    channel: 'msedge',
    args: ['--no-proxy-server', '--disable-features=Translate'],
  });
  const page = await browser.newPage({ viewport: { width: 800, height: 520 } });
  await page.goto(`http://127.0.0.1:${mock.port}/`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#drop');

  const file = (name) => ({ name, mimeType: 'application/epub+zip', buffer: Buffer.from('fake epub') });
  const summary = () =>
    page.evaluate(() => {
      const el = document.querySelector('#summary');
      if (!el) return null;
      const pendingWrap = document.querySelector('#s-pending-wrap');
      const queuedWrap = document.querySelector('#s-queued-wrap');
      return {
        hidden: el.hidden,
        text: el.innerText.replace(/\s+/g, ' ').trim(),
        total: document.querySelector('#s-total')?.textContent,
        imported: document.querySelector('#s-imported')?.textContent,
        duplicate: document.querySelector('#s-duplicate')?.textContent,
        error: document.querySelector('#s-error')?.textContent,
        pending:
          pendingWrap && getComputedStyle(pendingWrap).display !== 'none'
            ? document.querySelector('#s-pending')?.textContent
            : '0',
        queued:
          queuedWrap && getComputedStyle(queuedWrap).display !== 'none'
            ? document.querySelector('#s-queued')?.textContent
            : '0',
      };
    });
  const rows = () =>
    page.evaluate(() =>
      [...document.querySelectorAll('#list li')].map((li) => ({
        cls: li.className,
        name: li.querySelector('.fname')?.textContent ?? li.textContent,
        status: li.querySelector('small')?.textContent ?? '',
      })),
    );
  const waitIdle = () =>
    page.waitForFunction(() => {
      const idle = (sel) => {
        const el = document.querySelector(sel);
        return !el || el.textContent === '0';
      };
      return idle('#s-pending') && idle('#s-queued');
    });

  // U1 — before anything is dropped there is nothing to tally.
  const s0 = await summary();
  check('no tally before the first file', !s0 || s0.hidden === true, JSON.stringify(s0));

  // U2 — a batch arrives newest-first and each row reports its real outcome.
  await page.setInputFiles('#file', [file('a.epub'), file('b.epub'), file('dup1.epub'), file('bad1.epub')]);
  await waitIdle();
  await page.waitForTimeout(150);

  const list = await rows();
  check('rows are newest-first', list.length === 4 && list[0].name === 'bad1.epub' && list[3].name === 'a.epub',
    JSON.stringify(list.map((r) => r.name)));

  const byName = (n) => list.find((r) => r.name === n) || null;
  check('imported row says 已导入', /ok/.test(byName('a.epub')?.cls || '') && /已导入/.test(byName('a.epub')?.status || ''),
    JSON.stringify(byName('a.epub')));
  check('duplicate row says 重复 with the shelf copy',
    /dup/.test(byName('dup1.epub')?.cls || '') &&
      /重复/.test(byName('dup1.epub')?.status || '') &&
      /旧书/.test(byName('dup1.epub')?.status || ''),
    JSON.stringify(byName('dup1.epub')));
  check('failed row says 失败 with the reason',
    /err/.test(byName('bad1.epub')?.cls || '') &&
      /失败/.test(byName('bad1.epub')?.status || '') &&
      /不是 ZIP/.test(byName('bad1.epub')?.status || ''),
    JSON.stringify(byName('bad1.epub')));

  const s1 = await summary();
  check('tally counts the batch',
    s1 && !s1.hidden && s1.total === '4' && s1.imported === '2' && s1.duplicate === '1' && s1.error === '1',
    JSON.stringify(s1));

  // U3 — the tally sits above the list, not buried under it.
  const geo = await page.evaluate(() => {
    const s = document.querySelector('#summary').getBoundingClientRect();
    const l = document.querySelector('#list').getBoundingClientRect();
    return { sTop: s.top, sBottom: s.bottom, lTop: l.top };
  });
  check('tally is rendered above the list', geo.sBottom <= geo.lTop + 1, JSON.stringify(geo));
  await page.screenshot({ path: path.join(__sh, 'wifi-upload-1.png') });

  // U4 — an in-flight upload is counted as 上传中 until the server answers.
  await page.setInputFiles('#file', [file('slow.epub')]);
  await page.waitForFunction(() => document.querySelector('#s-pending')?.textContent === '1');
  const s2 = await summary();
  const uploading = (await rows()).find((r) => r.name === 'slow.epub');
  check('in-flight upload shows up as 上传中', s2.pending === '1' && s2.total === '5' && /uploading/.test(uploading?.cls || ''),
    JSON.stringify({ s2, uploading }));
  mock.releaseSlow();
  await waitIdle();
  await page.waitForTimeout(150);
  const s3 = await summary();
  const done = (await rows()).find((r) => r.name === 'slow.epub');
  check('when the answer arrives it moves to 已导入',
    s3.pending === '0' && s3.imported === '3' && s3.total === '5' && /ok/.test(done?.cls || '') && /已导入/.test(done?.status || ''),
    JSON.stringify({ s3, done }));

  // U5 — with a long list, scrolling down keeps the tally glued to the top.
  const many = Array.from({ length: 12 }, (_, i) => file(`m${String(i).padStart(2, '0')}.epub`));
  await page.setInputFiles('#file', many);
  await waitIdle();
  await page.waitForTimeout(150);
  const top = (await rows())[0];
  check('newest batch row is at the top of the list', top.name === 'm11.epub', top.name);
  const tall = await page.evaluate(() => {
    const sc = document.scrollingElement;
    sc.scrollTop = sc.scrollHeight;
    const r = document.querySelector('#summary').getBoundingClientRect();
    return { scrollable: sc.scrollHeight > window.innerHeight + 40, top: Math.round(r.top), bottom: Math.round(r.bottom) };
  });
  check('tally stays on screen while the list scrolls', tall.scrollable && tall.top >= 0 && tall.top <= 24 && tall.bottom > tall.top,
    JSON.stringify(tall));
  await page.screenshot({ path: path.join(__sh, 'wifi-upload-2.png') });

  // U6 — a big batch is queued behind a small concurrency cap: only 3 uploads
  // are in flight at once, the rest wait their turn and say so in their row
  // and in the tally.
  const beforeGate = await summary();
  const gateFiles = Array.from({ length: 5 }, (_, i) => file(`gate${i}.epub`));
  await page.setInputFiles('#file', gateFiles);
  for (let i = 0; i < 60 && mock.state.inflight < 3; i++) await page.waitForTimeout(50);
  await page.waitForTimeout(250);
  const mid = await summary();
  const midRows = await rows();
  const queuedRows = midRows.filter((r) => /排队中/.test(r.status));
  check('only 3 uploads are in flight at once',
    mock.state.inflight === 3 && mock.state.maxInflight === 3,
    JSON.stringify({ inflight: mock.state.inflight, max: mock.state.maxInflight }));
  check('remaining files wait in the queue',
    Number(mid.total) === Number(beforeGate.total) + 5 && mid.queued === '2',
    JSON.stringify({ before: beforeGate.total, mid: mid.total }));
  check('tally splits 上传中 and 等待',
    mid && mid.pending === '3' && mid.queued === '2' &&
      mock.state.inflight + Number(mid.queued) === 5,
    JSON.stringify(mid));
  check('queued rows say 排队中', queuedRows.length === 2 && queuedRows.every((r) => /queued/.test(r.cls)),
    JSON.stringify(queuedRows));
  mock.releaseGate();
  await waitIdle();
  await page.waitForTimeout(150);
  const end = await summary();
  const endRows = await rows();
  check('the queue drains without exceeding the cap',
    mock.state.maxInflight === 3 &&
      end.queued === '0' && end.pending === '0' &&
      end.imported === String(Number(beforeGate.imported) + 5) &&
      gateFiles.every((f) => /ok/.test(endRows.find((r) => r.name === f.name)?.cls || '')),
    JSON.stringify({ max: mock.state.maxInflight, end }));

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  await browser.close();
  mock.server.close();
  if (failed.length) process.exit(1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
