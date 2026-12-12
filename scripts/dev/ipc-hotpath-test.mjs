#!/usr/bin/env node
// Offline regression tests for the IPC, credential-cipher, deviceId, SQLite
// statSync fast-path, and RPC hot-path optimizations:
//   1. src/port-shim.mjs:
//      - answers credential-cipher-request locally in-process (async delivery,
//        never sent over host <-> server IPC)
//      - suppresses type='log', level='info' before IPC unless HOST_VERBOSE=1
//      - forwards warn/error logs and non-log control messages
//      - RelayPort removeEventListener properly detaches listeners
//   2. src/host.mjs + src/server.mjs:
//      - normalizeDeviceId strips legacy "zcode-webui-<uuid>" prefix and
//        rejects non-UUID garbage
//      - server.mjs migrates legacy device-id.json in-place to a valid UUID
//   3. src/server.mjs latestAgentWriteAt() fast path:
//      - uses statSync on db.sqlite + db.sqlite-wal (zero reads of a 20MB DB)
//      - honors non-empty db.sqlite-wal mtime, ignores 0-byte WAL files
//   4. src/rpclog.mjs + src/mode-boost.mjs hot paths:
//      - decodeRpcHeader & rewriteRpcId across VQL byte-length boundaries
//      - scanTopicSessionId / scanCommandSessionId on large frames
//
// Usage: node scripts/dev/ipc-hotpath-test.mjs
import { fork, spawn } from 'node:child_process';
import {
  mkdirSync, mkdtempSync, readFileSync, rmSync, truncateSync, utimesSync, writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeDeviceId } from '../../src/host.mjs';
import { decodeRpcHeader, encodeRpcHeader, rewriteRpcId } from '../../src/rpclog.mjs';
import { scanCommandSessionId, scanTopicSessionId } from '../../src/mode-boost.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const PORT_SHIM = path.join(ROOT, 'src', 'port-shim.mjs');
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

let pass = 0;
let fail = 0;
function check(name, ok, detail) {
  if (ok) { pass++; console.log('PASS  ' + name); }
  else { fail++; console.log('FAIL  ' + name + (detail === undefined ? '' : '  [' + detail + ']')); }
}

const sandboxes = [];
const children = [];
function cleanup() {
  for (const c of children) { try { if (c && c.exitCode === null) c.kill('SIGKILL'); } catch (_e) { /* ignore */ } }
  for (const d of sandboxes) { try { if (d) rmSync(d, { recursive: true, force: true }); } catch (_e) { /* ignore */ } }
}
process.on('exit', cleanup);

// ---------------------------------------------------------------------------
// 1. port-shim.mjs: local credential-cipher + info-log suppression
// ---------------------------------------------------------------------------
async function runPortShimChild(verbose) {
  const sb = mkdtempSync('/tmp/zwebui-portshim-');
  sandboxes.push(sb);
  const childScript = path.join(sb, 'child.mjs');
  writeFileSync(childScript, `
const results = [];
let syncFired = false;
const replies = new Map();

process.parentPort.on('message', (ev) => {
  const d = ev && ev.data;
  if (d && d.type === 'credential-cipher-result') {
    replies.set(d.requestId, d);
    return;
  }
  if (d && d.type === 'test-port' && ev.ports && ev.ports[0]) {
    const port = ev.ports[0];
    let count = 0;
    const fn = () => { count++; };
    port.addEventListener('message', fn);
    port.removeEventListener('message', fn);
    port._deliver(Buffer.from('ignored'));
    process.parentPort.postMessage({ type: 'port-listener-count', count });
  }
});

// 1) encrypt request: must NOT fire synchronously inside postMessage
let insidePost = true;
const origEmit = process.parentPort.emit.bind(process.parentPort);
process.parentPort.emit = function (ev, ...args) {
  if (ev === 'message' && insidePost) syncFired = true;
  return origEmit(ev, ...args);
};
process.parentPort.postMessage({ type: 'credential-cipher-request', requestId: 'req-enc', operation: 'encrypt', value: 'secret-token-42' });
insidePost = false;

// 2) error case (OS keyring envelope)
process.parentPort.postMessage({ type: 'credential-cipher-request', requestId: 'req-err', operation: 'decrypt', value: 'enc:v2:os:AA.BB.CC' });

// 3) structured logs (info, warn, error)
process.parentPort.postMessage({ type: 'log', level: 'info', message: 'noisy-info-line' });
process.parentPort.postMessage({ type: 'log', level: 'warn', message: 'important-warn-line' });
process.parentPort.postMessage({ type: 'log', level: 'error', message: 'important-error-line' });

// Wait a microtask/tick for local replies, then round-trip decrypt
setTimeout(() => {
  const enc = replies.get('req-enc');
  const err = replies.get('req-err');
  if (enc && enc.result && enc.result.ok) {
    process.parentPort.postMessage({ type: 'credential-cipher-request', requestId: 'req-dec', operation: 'decrypt', value: enc.result.value });
  }
  setTimeout(() => {
    const dec = replies.get('req-dec');
    process.parentPort.postMessage({
      type: 'summary',
      syncFired,
      enc,
      dec,
      err,
    });
  }, 20);
}, 20);
`);

  const child = fork(childScript, [], {
    execArgv: ['--import', PORT_SHIM, '--no-warnings'],
    serialization: 'advanced',
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    env: {
      ...process.env,
      ZCODE_CREDENTIAL_SECRET: 'port-shim-unit-test-secret',
      ZCODE_WEBUI_HOST_VERBOSE: verbose ? '1' : '0',
    },
  });
  children.push(child);

  const ipcMessages = [];
  let summary = null;
  let portListenerCount = null;
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('port-shim child timeout')), 5000);
    child.on('message', (m) => {
      if (m && m.__z === 'ready') {
        child.send({ __z: 'pp', msg: { type: 'test-port' }, ports: ['p1'] });
        return;
      }
      if (m && m.__z === 'pp') {
        ipcMessages.push(m.msg);
        if (m.msg && m.msg.type === 'port-listener-count') portListenerCount = m.msg.count;
        if (m.msg && m.msg.type === 'summary') {
          summary = m.msg;
          clearTimeout(timer);
          resolve();
        }
      }
    });
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('exit', (code) => {
      if (!summary) { clearTimeout(timer); reject(new Error('child exited early code=' + code)); }
    });
  });
  try { child.kill('SIGTERM'); } catch (_e) { /* ignore */ }
  return { ipcMessages, summary, portListenerCount };
}

{
  const quiet = await runPortShimChild(false);
  check('port-shim: cipher reply delivered asynchronously (not sync inside postMessage)', quiet.summary.syncFired === false);
  check('port-shim: encrypt succeeds locally with enc:v2:env: envelope',
    quiet.summary.enc && quiet.summary.enc.result.ok === true && String(quiet.summary.enc.result.value).startsWith('enc:v2:env:'),
    JSON.stringify(quiet.summary.enc));
  check('port-shim: decrypt round-trips locally',
    quiet.summary.dec && quiet.summary.dec.result.ok === true && quiet.summary.dec.result.value === 'secret-token-42',
    JSON.stringify(quiet.summary.dec));
  check('port-shim: OS-keyring error returned locally with stable code',
    quiet.summary.err && quiet.summary.err.result.ok === false && quiet.summary.err.result.error.code === 'CREDENTIAL_SECURE_STORAGE_UNAVAILABLE',
    JSON.stringify(quiet.summary.err));
  check('port-shim: credential-cipher-request NEVER crosses IPC to parent',
    !quiet.ipcMessages.some((m) => m && m.type === 'credential-cipher-request'),
    JSON.stringify(quiet.ipcMessages.map((m) => m && m.type)));
  check('port-shim: info logs suppressed before IPC when HOST_VERBOSE!=1',
    !quiet.ipcMessages.some((m) => m && m.type === 'log' && m.level === 'info'));
  check('port-shim: warn and error logs still forwarded over IPC',
    quiet.ipcMessages.some((m) => m && m.type === 'log' && m.level === 'warn' && m.message === 'important-warn-line') &&
    quiet.ipcMessages.some((m) => m && m.type === 'log' && m.level === 'error' && m.message === 'important-error-line'));
  check('port-shim: RelayPort removeEventListener detaches listener', quiet.portListenerCount === 0, String(quiet.portListenerCount));

  const verbose = await runPortShimChild(true);
  check('port-shim: info logs forwarded over IPC when ZCODE_WEBUI_HOST_VERBOSE=1',
    verbose.ipcMessages.some((m) => m && m.type === 'log' && m.level === 'info' && m.message === 'noisy-info-line'));
}

// ---------------------------------------------------------------------------
// 2. normalizeDeviceId & server.mjs device-id.json migration
// ---------------------------------------------------------------------------
{
  const raw = 'b48552bb-6377-4741-b9f6-5b346bae6220';
  check('normalizeDeviceId keeps valid UUID', normalizeDeviceId(raw) === raw);
  check('normalizeDeviceId lowercases valid UUID', normalizeDeviceId(raw.toUpperCase()) === raw);
  check('normalizeDeviceId strips legacy zcode-webui- prefix', normalizeDeviceId('zcode-webui-' + raw) === raw);
  check('normalizeDeviceId rejects non-UUID strings',
    normalizeDeviceId('not-a-uuid') === '' && normalizeDeviceId('zcode-webui-bad') === '' && normalizeDeviceId('') === '' && normalizeDeviceId(null) === '');
}

// ---------------------------------------------------------------------------
// 3. server.mjs isolated test: deviceId migration + latestAgentWriteAt fast path
// ---------------------------------------------------------------------------
{
  const sb = mkdtempSync('/tmp/zwebui-hotpath-');
  sandboxes.push(sb);
  for (const d of ['home', 'zcode/v2', 'zcode/cli/db', 'zcode/cli/log', 'data/data', 'data/vendor/renderer']) {
    mkdirSync(path.join(sb, d), { recursive: true });
  }
  writeFileSync(path.join(sb, 'data/vendor/renderer/index.html'),
    '<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1.0" /></head><body></body></html>');
  // Seed legacy prefixed device-id.json
  const legacyUuid = 'b48552bb-6377-4741-b9f6-5b346bae6220';
  const deviceFile = path.join(sb, 'data/data/device-id.json');
  writeFileSync(deviceFile, JSON.stringify({ deviceId: 'zcode-webui-' + legacyUuid }));

  // Minimal readable tasks-index.sqlite so /api/active doesn't fail-safe
  const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite');
  const tasksDb = new DatabaseSync(path.join(sb, 'zcode/v2/tasks-index.sqlite'));
  try {
    tasksDb.exec('CREATE TABLE IF NOT EXISTS tasks (task_id TEXT, task_status TEXT, updated_at INTEGER, title TEXT)');
  } finally { tasksDb.close(); }

  // Create a 20MB dummy db.sqlite (NOT even valid SQLite!) backdated 1 hour,
  // plus a fresh non-empty db.sqlite-wal. If server.mjs tried to open/scan
  // db.sqlite, it would read megabytes and fail SQLite parsing.
  const dbPath = path.join(sb, 'zcode/cli/db/db.sqlite');
  const walPath = dbPath + '-wal';
  writeFileSync(dbPath, Buffer.alloc(16, 0x58));
  truncateSync(dbPath, 20 * 1024 * 1024);
  const oldDate = new Date(Date.now() - 3600 * 1000);
  utimesSync(dbPath, oldDate, oldDate);
  writeFileSync(walPath, Buffer.alloc(4096, 0x41));

  const port = 4300 + Math.floor(Math.random() * 200);
  const base = 'http://127.0.0.1:' + port + '/';
  const srv = spawn(process.execPath, [path.join(ROOT, 'src/server.mjs'), '--port', String(port)], {
    env: {
      ...process.env,
      ZCODE_WEBUI_HOME: path.join(sb, 'data'),
      ZCODE_HOME: path.join(sb, 'zcode'),
      HOME: path.join(sb, 'home'),
      NODE_OPTIONS: '',
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  children.push(srv);

  let healthy = false;
  for (let i = 0; i < 60; i++) {
    try { const r = await fetch(base + 'api/health'); if (r.ok) { healthy = true; break; } } catch (_e) { /* retry */ }
    await new Promise((r) => setTimeout(r, 150));
  }
  check('server.mjs boots in isolated sandbox', healthy);

  // Verify device-id.json migration and injected config
  const migrated = JSON.parse(readFileSync(deviceFile, 'utf8')).deviceId;
  check('device-id.json migrated in-place to pure UUID preserving identity',
    migrated === legacyUuid && UUID_RE.test(migrated), migrated);
  const html = await (await fetch(base)).text();
  const cfg = JSON.parse(html.match(/window\.__ZCODE_WEBUI_CONFIG__ = (\{.*?\});/)[1]);
  check('injected __ZCODE_WEBUI_CONFIG__.deviceId is valid UUID', cfg.deviceId === legacyUuid, cfg.deviceId);

  // Verify /api/active sees fresh WAL write quickly without reading the 20MB db.sqlite
  const t0 = performance.now();
  const act1 = await (await fetch(base + 'api/active')).json();
  const dt = performance.now() - t0;
  check('latestAgentWriteAt sees fresh non-empty db.sqlite-wal mtime',
    act1.active === true && typeof act1.cliDbWriteAgeSec === 'number' && act1.cliDbWriteAgeSec <= 10,
    JSON.stringify({ active: act1.active, cliDbWriteAgeSec: act1.cliDbWriteAgeSec, dt: dt.toFixed(1) + 'ms' }));
  check('/api/active responds fast (<100ms) with 20MB dummy db.sqlite', dt < 100, dt.toFixed(1) + 'ms');

  // Verify zero full-table scan via /proc/<pid>/io rchar (< 10MB despite 20MB DB)
  if (process.platform === 'linux') {
    try {
      const io = readFileSync('/proc/' + srv.pid + '/io', 'utf8');
      const m = io.match(/^rchar:\s+(\d+)/m);
      const rchar = m ? Number(m[1]) : 0;
      check('server.mjs never scanned the 20MB db.sqlite (rchar < 15MB)', rchar < 15 * 1024 * 1024, 'rchar=' + rchar);
    } catch (_e) { /* /proc/<pid>/io restricted in some environments */ }
  }

  // Truncate WAL to 0 bytes (simulating empty post-checkpoint WAL) and wait past 2s cache
  truncateSync(walPath, 0);
  await new Promise((r) => setTimeout(r, 2200));
  const act2 = await (await fetch(base + 'api/active')).json();
  check('latestAgentWriteAt ignores 0-byte WAL and falls back to aged db.sqlite mtime',
    act2.active === false && typeof act2.cliDbWriteAgeSec === 'number' && act2.cliDbWriteAgeSec >= 3500,
    JSON.stringify({ active: act2.active, cliDbWriteAgeSec: act2.cliDbWriteAgeSec }));

  try { srv.kill('SIGTERM'); } catch (_e) { /* ignore */ }
}

// ---------------------------------------------------------------------------
// 4. rpclog.mjs + mode-boost.mjs hot paths
// ---------------------------------------------------------------------------
{
  const body = Buffer.from([5, 2, 0x7b, 0x7d]); // preset 5 "{}"
  for (const [hdrArr, newId] of [
    [[100, 0, 'zcode-task', 'listTasks'], 0x10001],
    [[100, 127, 'zcode-agent', 'sendCommand'], 128],
    [[100, 0x10005, 'zcode-agent', 'sendCommand'], 5],
    [[201, 0x60000001], 42],
    [[204, 0x1ffff], 7],
  ]) {
    const frame = Buffer.concat([encodeRpcHeader(hdrArr), body]);
    const h = decodeRpcHeader(frame);
    check('decodeRpcHeader exact match for ' + JSON.stringify(hdrArr),
      h && h.type === hdrArr[0] && h.id === hdrArr[1] && h.channel === hdrArr[2] && h.method === hdrArr[3] &&
      h.headerLen === hdrArr.length && frame.subarray(h.headerEnd).equals(body),
      JSON.stringify(h));
    const rw = rewriteRpcId(frame, newId);
    const h2 = decodeRpcHeader(rw);
    check('rewriteRpcId ' + hdrArr[1] + ' -> ' + newId + ' preserves header + body',
      h2 && h2.type === hdrArr[0] && h2.id === newId && h2.channel === hdrArr[2] && h2.method === hdrArr[3] &&
      rw.subarray(h2.headerEnd).equals(body),
      JSON.stringify(h2));
  }
  // Truncated/malformed frames return null safely
  check('decodeRpcHeader handles truncated frames safely',
    decodeRpcHeader(Buffer.from([4, 2, 6])) === null && decodeRpcHeader(Buffer.from([4, 1, 1, 50, 65])) === null);
  check('rewriteRpcId handles malformed frames safely',
    rewriteRpcId(Buffer.from([1, 2, 3]), 99) === null && rewriteRpcId(Buffer.from([4, 2, 6, 100, 6, 0x80]), 99) === null);

  // Large frame scan benchmark (2MB conversation frame)
  const sid = 'sess_01234567-89ab-cdef-0123-456789abcdef';
  const bigTopic = Buffer.concat([
    Buffer.from('{"topic":"conversation/' + sid + '","data":"'),
    Buffer.alloc(2 * 1024 * 1024, 0x61),
    Buffer.from('"}'),
  ]);
  const t0 = performance.now();
  const foundTopic = scanTopicSessionId(bigTopic);
  const dtTopic = performance.now() - t0;
  check('scanTopicSessionId extracts sid from 2MB frame in <5ms', foundTopic === sid && dtTopic < 5,
    foundTopic + ' in ' + dtTopic.toFixed(2) + 'ms');

  const bigCmd = Buffer.concat([
    Buffer.from('{"sessionId":"' + sid + '","text":"'),
    Buffer.alloc(256 * 1024, 0x62),
    Buffer.from('"}'),
  ]);
  const t1 = performance.now();
  const foundCmd = scanCommandSessionId(bigCmd);
  const dtCmd = performance.now() - t1;
  check('scanCommandSessionId extracts sid from 256KB frame in <5ms', foundCmd === sid && dtCmd < 5,
    foundCmd + ' in ' + dtCmd.toFixed(2) + 'ms');
}

console.log('\n' + (fail === 0 ? 'PASS' : 'FAIL') + ' — ' + pass + ' passed, ' + fail + ' failed');
process.exit(fail === 0 ? 0 : 1);
