#!/usr/bin/env node
// Runs the browser acceptance gates against the built frontend.
//
//   node web/e2e/run.cjs                  # every gate
//   node web/e2e/run.cjs mobile shelves   # just those
//   node web/e2e/run.cjs --list           # what is available
//
// What a gate needs, and therefore what this provides:
//   - a built `web/dist` (npm run build:web) served by `vite preview` on 4173;
//   - playwright-core resolvable (installed, or NODE_PATH pointing at a dir
//     that holds it);
//   - the system Edge/chromium the gates drive with `channel: 'msedge'`.
//
// Screenshots land in web/e2e/shots (gitignored, EPUBMAKER_GATE_SHOTS to move
// them). Gates are independent: one failing does not stop the run, and the exit
// code is non-zero if any of them did.
const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const net = require('net');
const path = require('path');

const E2E = __dirname;
const REPO = path.resolve(E2E, '..', '..');
const PORT = 4173;

const GATES = fs
  .readdirSync(E2E)
  .filter((f) => f.endsWith('.cjs') && f !== 'run.cjs' && f !== 'e2e-paths.cjs')
  .map((f) => f.slice(0, -4))
  .sort();

function portOpen(port) {
  return new Promise((resolve) => {
    const s = net.connect({ port, host: '127.0.0.1' });
    s.once('connect', () => {
      s.destroy();
      resolve(true);
    });
    s.once('error', () => resolve(false));
    s.setTimeout(400, () => {
      s.destroy();
      resolve(false);
    });
  });
}

function playwrightPath() {
  const dirs = [REPO, path.join(REPO, 'web'), ...(process.env.NODE_PATH || '').split(path.delimiter)];
  for (const dir of dirs) {
    if (dir && fs.existsSync(path.join(dir, 'playwright-core'))) return dir;
  }
  return '';
}

async function startPreview() {
  if (await portOpen(PORT)) return null;
  const vite = path.join(REPO, 'node_modules', 'vite', 'bin', 'vite.js');
  if (!fs.existsSync(vite)) {
    console.error(`vite is not installed at ${vite} — run npm install first`);
    process.exit(2);
  }
  if (!fs.existsSync(path.join(REPO, 'web', 'dist'))) {
    console.error('web/dist is missing — run npm run build:web first');
    process.exit(2);
  }
  const child = spawn(process.execPath, [vite, 'preview', '--port', String(PORT), '--host', '127.0.0.1'], {
    cwd: path.join(REPO, 'web'),
    stdio: 'ignore',
  });
  for (let i = 0; i < 60; i++) {
    if (await portOpen(PORT)) return child;
    await new Promise((r) => setTimeout(r, 250));
  }
  child.kill();
  console.error('vite preview did not come up on 4173');
  process.exit(2);
}

function tally(output) {
  let pass = 0;
  let fail = 0;
  for (const line of output.split('\n')) {
    if (/^\s*(PASS|ok)\b/i.test(line)) pass++;
    if (/^\s*(FAIL|FAILED)\b/i.test(line)) fail++;
  }
  return { pass, fail };
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes('--list')) {
    console.log(GATES.join('\n'));
    return 0;
  }
  const wanted = args.filter((a) => !a.startsWith('-'));
  const unknown = wanted.filter((g) => !GATES.includes(g));
  if (unknown.length) {
    console.error(`no such gate: ${unknown.join(', ')}\nrun --list to see them`);
    return 2;
  }
  const queue = wanted.length ? wanted : GATES;

  const pw = playwrightPath();
  if (!pw) {
    console.error(
      'playwright-core is not resolvable.\n' +
        '  npm i -D playwright-core   (or)   set NODE_PATH=<dir containing playwright-core>',
    );
    return 2;
  }

  const preview = await startPreview();
  const env = { ...process.env, NODE_PATH: [pw, process.env.NODE_PATH].filter(Boolean).join(path.delimiter) };

  const rows = [];
  for (const gate of queue) {
    process.stdout.write(`\n===== ${gate} =====\n`);
    const run = spawnSync(process.execPath, [path.join(E2E, `${gate}.cjs`)], {
      env,
      cwd: E2E,
      encoding: 'utf8',
      maxBuffer: 64 << 20,
    });
    const output = `${run.stdout || ''}${run.stderr || ''}`;
    process.stdout.write(output.endsWith('\n') ? output : `${output}\n`);
    const { pass, fail } = tally(output);
    rows.push({ gate, pass, fail, code: run.status });
  }

  if (preview) preview.kill();

  const width = Math.max(...rows.map((r) => r.gate.length));
  console.log(`\n${'gate'.padEnd(width)}  pass  fail  exit`);
  let bad = 0;
  for (const r of rows) {
    const ok = r.code === 0 && r.fail === 0;
    if (!ok) bad++;
    console.log(`${r.gate.padEnd(width)}  ${String(r.pass).padStart(4)}  ${String(r.fail).padStart(4)}  ${r.code}`);
  }
  console.log(`\n${rows.length - bad}/${rows.length} gates clean`);
  return bad ? 1 : 0;
}

main().then((code) => process.exit(code));
