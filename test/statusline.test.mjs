import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  extractRateLimits, decideSend, formatDefault, resolveWrapCommand, buildBody, runWrapped,
  sessionKeyOf, inputFingerprint, pruneSessions, decideSendReason, normalizeState, claimAttempt, recordSent,
  curlInvocation, curlConfigQuote, nullDevice, send, fetchFallback, DEBUG_LOG,
} from '../kit/team/observe/statusline.mjs';

const SRC = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'kit/team/observe/statusline.mjs');
const posixOnly = { skip: process.platform === 'win32' ? 'uses POSIX shell commands' : false };

const w = (p, r) => ({ used_percentage: p, resets_at: r });
const RL = { five_hour: w(42, 1794398400), seven_day: w(13, 1794700800) };
let seq = 0;
// every call differs (prompt_id), so runs take the resume path unless a test reuses the same string
const stdinWith = (rate_limits, extra = {}) => JSON.stringify({
  session_id: 'sess-secret', prompt_id: `p-${++seq}`, cwd: '/home/me/secret-project', transcript_path: '/home/me/t.jsonl',
  model: { id: 'claude-x', display_name: 'X' }, cost: { total_cost_usd: 1.23 }, workspace: { project_dir: '/home/me/secret-project' },
  ...(rate_limits ? { rate_limits } : {}), ...extra,
});

function tmp() { return fs.mkdtempSync(path.join(os.tmpdir(), 'dtk-slt-')); }

// ---------- pure ----------

test('extractRateLimits keeps only valid five_hour/seven_day windows', () => {
  assert.deepEqual(extractRateLimits({ rate_limits: RL }), RL);
  assert.deepEqual(extractRateLimits({ rate_limits: { seven_day: w(13, 1794700800) } }), { seven_day: w(13, 1794700800) });
  assert.deepEqual(extractRateLimits({ rate_limits: { spend_limit: w(10, 1794700800) } }), {});
  assert.deepEqual(extractRateLimits({ rate_limits: { five_hour: w(101, 1), seven_day: w(-1, 1) } }), {});
  assert.deepEqual(extractRateLimits({ rate_limits: { five_hour: w('42', 1), seven_day: w(5, 1.5) } }), {});
  assert.deepEqual(extractRateLimits({ rate_limits: { five_hour: w(23.5, 1794398400), seven_day: null } }), { five_hour: w(23.5, 1794398400) });
  assert.deepEqual(extractRateLimits(null), {});
  assert.deepEqual(extractRateLimits({}), {});
});

test('decideSend: first, 1-minute limit, change, no resend, clock going back', () => {
  const t0 = 1_000_000_000;
  const cur = { five_hour: w(42, 100) };
  const st = { lastSentAt: t0, lastSent: cur };
  assert.equal(decideSend(null, cur, t0), true, 'first send');
  assert.equal(decideSend(null, {}, t0), false, 'nothing to send');
  assert.equal(decideSend(st, cur, t0 + 30_000), false, 'same value within 1 min');
  assert.equal(decideSend(st, { five_hour: w(43, 100) }, t0 + 59_999), false, 'changed within 1 min');
  assert.equal(decideSend(st, { five_hour: w(43, 100) }, t0 + 60_000), true, 'changed after 1 min');
  assert.equal(decideSend(st, { five_hour: w(42, 200) }, t0 + 61_000), true, 'resets_at changed');
  assert.equal(decideSend(st, { five_hour: w(42, 100), seven_day: w(1, 9) }, t0 + 61_000), true, 'new window');
  assert.equal(decideSend(st, cur, t0 + 61_000), false, 'same after 1 min');
  assert.equal(decideSend(st, cur, t0 + 600_000), false, 'same after 10 min: no resend');
  assert.equal(decideSend(st, cur, t0 + 24 * 3600_000), false, 'same after 24 h: no resend');
  assert.equal(decideSend({ lastSentAt: t0, lastSent: { five_hour: w(42, 100), seven_day: w(1, 9) } }, cur, t0 + 61_000), false,
    'a window that disappeared is not a change');
  assert.equal(decideSend(st, { five_hour: w(43, 100) }, t0 - 5_000), true, 'clock went backwards → treat as long ago');
  assert.equal(decideSend(st, cur, t0 - 5_000), false, 'clock went backwards, same value → still not sent');
});

test('decideSendReason (v2): attempt interval separate from what the server accepted', () => {
  const t0 = 1_000_000_000;
  const prev = { five_hour: w(42, 100) };
  const v2 = { v: 2, lastAttemptAt: t0, lastSent: prev, lastSentAt: t0 - 3600_000 };
  assert.deepEqual(decideSendReason(v2, { five_hour: w(43, 100) }, t0 + 59_000), { send: false, reason: 'interval' });
  assert.deepEqual(decideSendReason(v2, { five_hour: w(43, 100) }, t0 + 60_000), { send: true, reason: 'changed' });
  assert.deepEqual(decideSendReason(v2, prev, t0 + 60_000), { send: false, reason: 'unchanged' });
  // a failed attempt leaves no lastSent: the same value is tried again once the interval passed
  const failed = { v: 2, lastAttemptAt: t0 };
  assert.deepEqual(decideSendReason(failed, prev, t0 + 30_000), { send: false, reason: 'interval' });
  assert.deepEqual(decideSendReason(failed, prev, t0 + 61_000), { send: true, reason: 'first' });
  // an earlier failure after an accepted value: retry only if the value differs from the accepted one
  assert.deepEqual(decideSendReason({ v: 2, lastAttemptAt: t0, lastSent: prev, lastSentAt: t0 - 600_000 }, { five_hour: w(44, 100) }, t0 + 61_000),
    { send: true, reason: 'changed' });
  assert.deepEqual(decideSendReason(null, prev, t0), { send: true, reason: 'first' });
  assert.deepEqual(decideSendReason(null, {}, t0), { send: false, reason: 'no-windows' });
});

test('normalizeState reads v1 files: lastSentAt is the attempt time', () => {
  assert.deepEqual(normalizeState({ v: 1, lastSentAt: 5, lastSent: { five_hour: w(1, 2) } }),
    { lastAttemptAt: 5, lastSent: { five_hour: w(1, 2) }, lastSentAt: 5 });
  assert.deepEqual(normalizeState({ v: 2, lastAttemptAt: 9 }), { lastAttemptAt: 9, lastSent: null, lastSentAt: null });
  assert.equal(normalizeState(null), null);
  assert.equal(normalizeState('x'), null);
});

test('formatDefault', () => {
  assert.equal(formatDefault(RL), '5h 42% · 7d 13%\n');
  assert.equal(formatDefault({ seven_day: w(12.6, 1) }), '7d 13%\n');
  assert.equal(formatDefault({}), '\n');
});

test('buildBody has exactly v, ts, remote, rate_limits', () => {
  const b = buildBody(RL, { CLAUDE_CODE_REMOTE: 'true' }, new Date('2026-11-11T10:00:01.234Z'));
  assert.deepEqual(Object.keys(b).sort(), ['rate_limits', 'remote', 'ts', 'v']);
  assert.deepEqual(b, { v: 1, ts: '2026-11-11T10:00:01.234Z', remote: true, rate_limits: RL });
});

test('resolveWrapCommand: INNER, statusline.json, user settings, self excluded', () => {
  const dir = tmp();
  const scriptDir = path.join(dir, 'observe');
  const cfg = path.join(dir, 'cfg');
  fs.mkdirSync(scriptDir, { recursive: true });
  fs.mkdirSync(cfg);
  const env = { CLAUDE_CONFIG_DIR: cfg };
  assert.equal(resolveWrapCommand(env, scriptDir), null);
  fs.writeFileSync(path.join(cfg, 'settings.json'), JSON.stringify({ statusLine: { type: 'command', command: 'echo user' } }));
  assert.equal(resolveWrapCommand(env, scriptDir), 'echo user');
  fs.writeFileSync(path.join(scriptDir, 'statusline.json'), JSON.stringify({ v: 1, wrap: { type: 'command', command: 'echo saved' } }));
  assert.equal(resolveWrapCommand(env, scriptDir), 'echo saved');
  assert.equal(resolveWrapCommand({ ...env, AGENT_OBSERVER_STATUSLINE_INNER: '1' }, scriptDir), null);
  fs.writeFileSync(path.join(scriptDir, 'statusline.json'),
    JSON.stringify({ v: 1, wrap: { type: 'command', command: 'node "$CLAUDE_PROJECT_DIR/.claude/team/observe/statusline.mjs"' } }));
  assert.equal(resolveWrapCommand(env, scriptDir), 'echo user', 'self is skipped, next candidate used');
  fs.writeFileSync(path.join(cfg, 'settings.json'),
    JSON.stringify({ statusLine: { type: 'command', command: 'node C:\\p\\.claude\\team\\observe\\statusline.mjs' } }));
  assert.equal(resolveWrapCommand(env, scriptDir), null, 'Windows-style self path is skipped too');
});

test('runWrapped: passes stdin, output unchanged, failure and timeout give null', posixOnly, async () => {
  assert.equal(await runWrapped('cat; printf "\\033[1mX\\033[0m  \\n"', 'IN-', process.env), 'IN-\x1b[1mX\x1b[0m  \n');
  assert.equal(await runWrapped('echo $AGENT_OBSERVER_STATUSLINE_INNER', '', process.env), '1\n');
  assert.equal(await runWrapped('echo out; exit 3', '', process.env), null);
  const t = Date.now();
  assert.equal(await runWrapped('sleep 5; echo late', '', process.env, 300), null);
  assert.ok(Date.now() - t < 2000);
  assert.equal(await runWrapped('definitely-not-a-command-xyz', '', process.env), null);
});

// ---------- end to end (installed layout: script + optional statusline.json) ----------

function layout({ wrap } = {}) {
  const dir = tmp();
  const obs = path.join(dir, 'proj', '.claude', 'team', 'observe');
  fs.mkdirSync(obs, { recursive: true });
  fs.copyFileSync(SRC, path.join(obs, 'statusline.mjs'));
  if (wrap) fs.writeFileSync(path.join(obs, 'statusline.json'), JSON.stringify({ v: 1, wrap: { type: 'command', command: wrap } }));
  fs.mkdirSync(path.join(dir, 'tmp'));
  fs.mkdirSync(path.join(dir, 'home'));
  return { dir, script: path.join(obs, 'statusline.mjs'), state: path.join(dir, 'tmp', 'dev-team-kit-observe', 'plan-usage.json') };
}

function receiver({ respond = true, status = 202, port = 0 } = {}) {
  const got = [];
  const sockets = new Set();
  const ctl = { status };
  const server = http.createServer((req, res) => {
    let b = '';
    req.on('data', (d) => (b += d));
    req.on('end', () => {
      got.push({ url: req.url, auth: req.headers.authorization, body: JSON.parse(b), status: ctl.status });
      if (respond) { res.statusCode = ctl.status; res.end('{"ok":true}'); }
    });
  });
  server.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
  return new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve({
    got, url: `http://127.0.0.1:${server.address().port}`, port: server.address().port,
    setStatus: (code) => { ctl.status = code; },
    close: () => new Promise((r) => { for (const s of sockets) s.destroy(); server.close(() => r()); }),
  })));
}

function run(L, input, env = {}) {
  return new Promise((resolve) => {
    const t = Date.now();
    const c = spawn(process.execPath, [L.script], {
      cwd: path.dirname(L.script),
      env: {
        PATH: process.env.PATH, TMPDIR: path.join(L.dir, 'tmp'), HOME: path.join(L.dir, 'home'),
        CLAUDE_CONFIG_DIR: path.join(L.dir, 'home'), NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost',
        AGENT_OBSERVER_DEBUG: '1', ...env,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let out = ''; let err = '';
    c.stdout.on('data', (d) => (out += d));
    c.stderr.on('data', (d) => (err += d));
    c.on('close', (code) => resolve({ code, out, err, ms: Date.now() - t }));
    c.stdin.end(input);
  });
}

async function waitFor(fn, ms = 3000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (fn()) return true; await new Promise((r) => setTimeout(r, 50)); }
  return fn();
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// move the last attempt (and the last accepted send) into the past, as if time had passed
const backdate = (L, ms) => {
  const s = JSON.parse(fs.readFileSync(L.state, 'utf8'));
  if (Number.isFinite(s.lastAttemptAt)) s.lastAttemptAt -= ms;
  if (Number.isFinite(s.lastSentAt)) s.lastSentAt -= ms;
  fs.writeFileSync(L.state, JSON.stringify(s));
};
const readState = (L) => { try { return JSON.parse(fs.readFileSync(L.state, 'utf8')); } catch { return null; } };
// the sender records lastSent after the 2xx arrives; wait for it before the next run
const sentRecorded = (L, pct) => waitFor(() => readState(L)?.lastSent?.five_hour?.used_percentage === pct);

test('sends once, respects 1-minute limit and change, never resends the same value; body has no stdin leftovers', async () => {
  const srv = await receiver();
  const L = layout();
  const env = { AGENT_OBSERVER_URL: srv.url + '/', AGENT_OBSERVER_TOKEN: 'tok' };
  try {
    let r = await run(L, stdinWith(RL), env);
    assert.equal(r.code, 0);
    assert.equal(r.out, '5h 42% · 7d 13%\n');
    assert.ok(await waitFor(() => srv.got.length === 1));
    assert.ok(await sentRecorded(L, 42), 'lastSent recorded after 202');
    const req = srv.got[0];
    assert.equal(req.url, '/api/plan-usage/report');
    assert.equal(req.auth, 'Bearer tok');
    assert.deepEqual(Object.keys(req.body).sort(), ['rate_limits', 'remote', 'ts', 'v']);
    assert.deepEqual(req.body.rate_limits, RL);
    for (const k of Object.keys(req.body.rate_limits)) assert.deepEqual(Object.keys(req.body.rate_limits[k]).sort(), ['resets_at', 'used_percentage']);
    const raw = JSON.stringify(req.body);
    for (const leak of ['secret', 'sess-', 't.jsonl', 'claude-x', '1.23']) assert.ok(!raw.includes(leak), leak);

    r = await run(L, stdinWith(RL), env); // same within 1 min
    assert.ok(!r.err.includes('"rate_limits"'));
    const changed = { ...RL, five_hour: w(50, 1794398400) };
    r = await run(L, stdinWith(changed), env); // changed within 1 min
    assert.ok(!r.err.includes('"rate_limits"'));
    await sleep(500);
    assert.equal(srv.got.length, 1);

    backdate(L, 61_000);
    r = await run(L, stdinWith(changed), env); // changed after 1 min
    assert.ok(await waitFor(() => srv.got.length === 2));
    assert.equal(srv.got[1].body.rate_limits.five_hour.used_percentage, 50);
    assert.ok(await sentRecorded(L, 50));

    backdate(L, 61_000);
    await run(L, stdinWith(changed), env); // same after 1 min
    await sleep(500);
    assert.equal(srv.got.length, 2);

    backdate(L, 24 * 3600_000);
    await run(L, stdinWith(changed), env); // same value, last send 24 h ago
    await sleep(500);
    assert.equal(srv.got.length, 2);
  } finally { srv.close(); }
});

test('no rate_limits, non-JSON, URL missing, DISABLE=1 → no send, default output, exit 0', async () => {
  const srv = await receiver();
  const env = { AGENT_OBSERVER_URL: srv.url };
  try {
    for (const [input, extra, out] of [
      [stdinWith(null), {}, '\n'],
      ['not json', {}, '\n'],
      [stdinWith(RL), { AGENT_OBSERVER_URL: '' }, '5h 42% · 7d 13%\n'],
      [stdinWith(RL), { AGENT_OBSERVER_DISABLE: '1' }, '5h 42% · 7d 13%\n'],
    ]) {
      const r = await run(layout(), input, { ...env, ...extra });
      assert.equal(r.code, 0);
      assert.equal(r.out, out);
      assert.ok(!r.err.includes('"rate_limits"'));
    }
    await sleep(500);
    assert.equal(srv.got.length, 0);
  } finally { srv.close(); }
});

test('seven_day only → only seven_day is sent', async () => {
  const srv = await receiver();
  try {
    const r = await run(layout(), stdinWith({ seven_day: w(13, 1794700800) }), { AGENT_OBSERVER_URL: srv.url });
    assert.equal(r.out, '7d 13%\n');
    assert.ok(await waitFor(() => srv.got.length === 1));
    assert.deepEqual(Object.keys(srv.got[0].body.rate_limits), ['seven_day']);
  } finally { srv.close(); }
});

test('a server that never responds does not delay output', async () => {
  const srv = await receiver({ respond: false });
  try {
    const r = await run(layout(), stdinWith(RL), { AGENT_OBSERVER_URL: srv.url });
    assert.equal(r.code, 0);
    assert.ok(r.ms < 1000, `took ${r.ms}ms`);
    assert.ok(await waitFor(() => srv.got.length === 1));
  } finally { srv.close(); }
});

test('three concurrent runs with a changed value send at most once', async () => {
  const srv = await receiver();
  const L = layout();
  try {
    await Promise.all([1, 2, 3].map(() => run(L, stdinWith(RL), { AGENT_OBSERVER_URL: srv.url })));
    await sleep(1000);
    assert.equal(srv.got.length, 1);
  } finally { srv.close(); }
});

test('wrapping: output unchanged and sent; failure and timeout fall back; user settings; self', posixOnly, async () => {
  const srv = await receiver();
  const env = { AGENT_OBSERVER_URL: srv.url };
  try {
    let r = await run(layout({ wrap: "printf 'MY-LINE\\n'" }), stdinWith(RL), env);
    assert.equal(r.out, 'MY-LINE\n');
    assert.ok(await waitFor(() => srv.got.length === 1));

    r = await run(layout({ wrap: 'exit 3' }), stdinWith(RL), env);
    assert.equal(r.out, '5h 42% · 7d 13%\n');
    assert.ok(await waitFor(() => srv.got.length === 2), 'send still happens');

    r = await run(layout({ wrap: 'sleep 5' }), stdinWith(RL), env);
    assert.equal(r.code, 0);
    assert.equal(r.out, '5h 42% · 7d 13%\n');
    assert.ok(r.ms < 2500, `took ${r.ms}ms`);

    const L = layout();
    fs.writeFileSync(path.join(L.dir, 'home', 'settings.json'), JSON.stringify({ statusLine: { type: 'command', command: 'echo FROM-USER' } }));
    r = await run(L, stdinWith(RL), env);
    assert.equal(r.out, 'FROM-USER\n');

    const S = layout({ wrap: `node "${'$'}{CLAUDE_PROJECT_DIR:-.}/.claude/team/observe/statusline.mjs"` });
    r = await run(S, stdinWith(RL), env);
    assert.equal(r.code, 0);
    assert.equal(r.out, '5h 42% · 7d 13%\n');
  } finally { srv.close(); }
});

// ---------- pause / resume (1a) ----------

test('sessionKeyOf: session_id hash, cwd fallback, no raw value in the key', () => {
  const a = sessionKeyOf({ session_id: 'abc' }, '/x');
  assert.match(a, /^s-[0-9a-f]{32}$/);
  assert.equal(a, sessionKeyOf({ session_id: 'abc' }, '/y'), 'cwd ignored when session_id exists');
  assert.notEqual(a, sessionKeyOf({ session_id: 'abd' }, '/x'));
  assert.match(sessionKeyOf(null, '/home/me/p'), /^c-[0-9a-f]{32}$/);
  assert.equal(sessionKeyOf({}, '/home/me/p'), sessionKeyOf(null, '/home/me/p'));
  assert.notEqual(sessionKeyOf(null, '/home/me/p'), sessionKeyOf(null, '/home/me/q'));
  assert.ok(sessionKeyOf({ session_id: 'x'.repeat(300) }, '/p').startsWith('c-'), 'too long → cwd');
  assert.ok(!sessionKeyOf(null, '/home/me/p').includes('home'));
});

test('inputFingerprint ignores only cost.total_duration_ms and key order', () => {
  const base = { session_id: 's', cost: { total_duration_ms: 1000, total_cost_usd: 1 }, rate_limits: RL };
  const fp = inputFingerprint(JSON.stringify(base));
  assert.equal(inputFingerprint(JSON.stringify({ ...base, cost: { total_cost_usd: 1, total_duration_ms: 99999 } })), fp);
  assert.notEqual(inputFingerprint(JSON.stringify({ ...base, cost: { total_duration_ms: 1000, total_cost_usd: 2 } })), fp);
  assert.notEqual(inputFingerprint(JSON.stringify({ ...base, prompt_id: 'p' })), fp);
  assert.equal(inputFingerprint('not json'), inputFingerprint('not json'));
  assert.notEqual(inputFingerprint('not json'), inputFingerprint('not json!'));
});

function counterWrap(dir) {
  const counter = path.join(dir, 'count.txt');
  return { counter, cmd: `echo x >> '${counter}'; printf 'WRAPPED\\n'` };
}
const count = (f) => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).length : 0);
const sessionsOf = (L) => path.join(L.dir, 'tmp', 'dev-team-kit-observe', 'statusline-sessions');

test('same stdin → paused: wrapped command not run, previous output, no send; change → resumes', posixOnly, async () => {
  const srv = await receiver();
  const tmpd = tmp();
  const { counter, cmd } = counterWrap(tmpd);
  const L = layout({ wrap: cmd });
  const env = { AGENT_OBSERVER_URL: srv.url };
  try {
    const first = stdinWith(RL);
    let r = await run(L, first, env);
    assert.equal(r.out, 'WRAPPED\n');
    assert.equal(count(counter), 1);
    assert.ok(await waitFor(() => srv.got.length === 1));
    assert.ok(await sentRecorded(L, 42));

    // idle: identical stdin except the elapsed time field
    const idle = JSON.parse(first);
    idle.cost.total_duration_ms = 999999;
    backdate(L, 120_000); // even after the 1-minute limit, a paused run must not send
    r = await run(L, JSON.stringify(idle), { ...env });
    assert.equal(r.code, 0);
    assert.equal(r.out, 'WRAPPED\n', 'previous output reprinted');
    assert.equal(count(counter), 1, 'wrapped command not run');
    assert.ok(!r.err.includes('"rate_limits"'));
    await sleep(500);
    assert.equal(srv.got.length, 1);

    // work again: stdin changes → resume (runs wrapped command, sends changed value)
    r = await run(L, stdinWith({ ...RL, five_hour: w(60, 1794398400) }), env);
    assert.equal(count(counter), 2);
    assert.ok(await waitFor(() => srv.got.length === 2));
  } finally { srv.close(); }
});

test('sessions A and B are independent', posixOnly, async () => {
  const tmpd = tmp();
  const { counter, cmd } = counterWrap(tmpd);
  const L = layout({ wrap: cmd });
  const a = stdinWith(RL, { session_id: 'A' });
  const b = stdinWith(RL, { session_id: 'B' });
  await run(L, a); await run(L, b);
  assert.equal(count(counter), 2);
  await run(L, a); // A unchanged → paused even though B ran in between
  assert.equal(count(counter), 2);
  await run(L, stdinWith(RL, { session_id: 'B' })); // B changed
  assert.equal(count(counter), 3);
  await run(L, a); // A still paused
  assert.equal(count(counter), 3);
  assert.equal(fs.readdirSync(sessionsOf(L)).filter((n) => n.endsWith('.json')).length, 2);
});

test('no session_id → cwd is the key; non-JSON stdin is paused by its raw text', posixOnly, async () => {
  const tmpd = tmp();
  const { counter, cmd } = counterWrap(tmpd);
  const L = layout({ wrap: cmd });
  const noSid = JSON.stringify({ cwd: '/x', rate_limits: RL });
  await run(L, noSid); await run(L, noSid);
  assert.equal(count(counter), 1);
  const files = fs.readdirSync(sessionsOf(L)).filter((n) => n.endsWith('.json'));
  assert.equal(files.length, 1);
  assert.match(files[0], /^c-[0-9a-f]{32}\.json$/);
  await run(L, 'garbage'); await run(L, 'garbage');
  assert.equal(count(counter), 2);
});

test('session file holds only fingerprint and output, mode 0600, no stdin text', posixOnly, async () => {
  const L = layout({ wrap: "printf 'LINE\\n'" });
  await run(L, stdinWith(RL), { AGENT_OBSERVER_DEBUG: '' });
  const dir = sessionsOf(L);
  const name = fs.readdirSync(dir).find((n) => n.endsWith('.json'));
  const file = path.join(dir, name);
  const body = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(Object.keys(body).sort(), ['at', 'fp', 'output', 'v']);
  assert.equal(body.output, 'LINE\n');
  const text = fs.readFileSync(file, 'utf8');
  for (const leak of ['secret', 'sess-', 't.jsonl', 'claude-x', 'rate_limits']) assert.ok(!text.includes(leak), leak);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.ok(!fs.readdirSync(path.join(L.dir, 'tmp', 'dev-team-kit-observe')).some((n) => n.startsWith('statusline-stdin-')),
    'no stdin log unless DEBUG');
});

test('DEBUG=1 appends stdin to statusline-stdin-<key>.log', async () => {
  const L = layout();
  const input = stdinWith(RL);
  await run(L, input, { AGENT_OBSERVER_DEBUG: '1' });
  const dir = path.join(L.dir, 'tmp', 'dev-team-kit-observe');
  const log = fs.readdirSync(dir).find((n) => /^statusline-stdin-s-[0-9a-f]{32}\.log$/.test(n));
  assert.ok(log);
  const line = JSON.parse(fs.readFileSync(path.join(dir, log), 'utf8').trim());
  assert.equal(line.raw, input);
  assert.ok(line.t);
});

test('pruneSessions: removes files older than 24h, at most once an hour, keeps the current session', () => {
  const dir = tmp();
  const now = Date.now();
  const old = (n, ageMs) => { const f = path.join(dir, n); fs.writeFileSync(f, '{}'); const t = (now - ageMs) / 1000; fs.utimesSync(f, t, t); return f; };
  const stale = old('s-old.json', 25 * 3600_000);
  const fresh = old('s-new.json', 3600_000);
  const mine = old('s-me.json', 30 * 3600_000);
  pruneSessions(dir, 's-me', now);
  assert.ok(!fs.existsSync(stale));
  assert.ok(fs.existsSync(fresh));
  assert.ok(fs.existsSync(mine));
  const stale2 = old('s-old2.json', 25 * 3600_000);
  pruneSessions(dir, 's-me', now + 60_000); // within the hour → skipped
  assert.ok(fs.existsSync(stale2));
  pruneSessions(dir, 's-me', now + 3601_000);
  assert.ok(!fs.existsSync(stale2));
});

// ---------- delivery confirmation (LIVE-01) ----------

test('curl: token and body go through the stdin config, never the argument list; null device per platform', () => {
  const { args, config } = curlInvocation('http://h/api/plan-usage/report', 's3cr"et', '{"a":"b\\c"}', 'linux');
  assert.ok(!args.join(' ').includes('s3cr'), 'token not in argv');
  assert.ok(!args.join(' ').includes('"a"'), 'body not in argv');
  assert.deepEqual(args.slice(-4), ['-w', '%{http_code}', '-K', '-']);
  assert.ok(args.includes('/dev/null'));
  assert.ok(curlInvocation('u', '', '{}', 'win32').args.includes('NUL'));
  assert.equal(nullDevice('win32'), 'NUL');
  assert.equal(nullDevice('darwin'), '/dev/null');
  assert.match(config, /^header = "Authorization: Bearer s3cr\\"et"$/m);
  assert.match(config, /^data-binary = "\{\\"a\\":\\"b\\\\c\\"\}"$/m);
  assert.ok(!curlInvocation('u', '', '{}').config.includes('Authorization'), 'no header without a token');
  assert.equal(curlConfigQuote('a\nb\t"\\'), '"a\\nb\\t\\"\\\\"');
});

test('send returns the HTTP status (curl), 0 when the server is down; the config round-trips exactly', async () => {
  const srv = await receiver({ status: 202 });
  try {
    const body = JSON.stringify({ v: 1, x: 'a\\b "q"' });
    assert.deepEqual(await send(srv.url + '/r', 'to"k', body), { status: 202, curlExit: 0 });
    assert.equal(srv.got[0].auth, 'Bearer to"k');
    assert.deepEqual(srv.got[0].body, JSON.parse(body));
    srv.setStatus(500);
    assert.equal((await send(srv.url + '/r', '', body)).status, 500);
    srv.setStatus(401);
    assert.equal((await send(srv.url + '/r', '', body)).status, 401);
  } finally { await srv.close(); }
  const down = await send(srv.url + '/r', '', '{}');
  assert.equal(down.status, 0);
  assert.notEqual(down.curlExit, 0);
});

test('fetchFallback (no curl) returns the status too', async () => {
  const srv = await receiver({ status: 202 });
  try {
    assert.deepEqual(await fetchFallback(srv.url + '/r', 'tok', '{"v":1}'), { status: 202, curlExit: null });
    assert.equal(srv.got[0].auth, 'Bearer tok');
    srv.setStatus(503);
    assert.equal((await fetchFallback(srv.url + '/r', '', '{}')).status, 503);
  } finally { await srv.close(); }
  assert.equal((await fetchFallback(srv.url + '/r', '', '{}')).status, 0);
});

test('sender without curl on PATH falls back to fetch and still records only on 2xx', async () => {
  const srv = await receiver({ status: 202 });
  const L = layout();
  try {
    await run(L, stdinWith(RL), { AGENT_OBSERVER_URL: srv.url, PATH: '' });
    assert.ok(await waitFor(() => srv.got.length === 1));
    assert.ok(await sentRecorded(L, 42));
  } finally { await srv.close(); }
});

test('failed send records only the attempt; same value is retried after 1 min, not before; success stops retries', async () => {
  const srv = await receiver({ status: 500 });
  const L = layout();
  const env = { AGENT_OBSERVER_URL: srv.url };
  try {
    await run(L, stdinWith(RL), env);
    assert.ok(await waitFor(() => srv.got.length === 1));
    await sleep(400);
    let st = readState(L);
    assert.equal(st.v, 2);
    assert.ok(Number.isFinite(st.lastAttemptAt));
    assert.equal(st.lastSent, undefined, '500 is not recorded as sent');

    await run(L, stdinWith(RL), env); // same value right away: within the 1-minute attempt interval
    await sleep(400);
    assert.equal(srv.got.length, 1);

    backdate(L, 61_000);
    srv.setStatus(202);
    await run(L, stdinWith(RL), env); // same value, 1 min later: retried
    assert.ok(await waitFor(() => srv.got.length === 2));
    assert.ok(await sentRecorded(L, 42));
    st = readState(L);
    assert.ok(Number.isFinite(st.lastSentAt));

    backdate(L, 61_000);
    await run(L, stdinWith(RL), env); // accepted now: the same value is not sent again
    await sleep(500);
    assert.equal(srv.got.length, 2);
  } finally { await srv.close(); }
});

test('server started late: nothing listening → nothing recorded; once it is up the next run sends', async () => {
  const probe = await receiver();
  const port = probe.port;
  await probe.close(); // port now closed: connection refused
  const L = layout();
  const env = { AGENT_OBSERVER_URL: `http://127.0.0.1:${port}`, AGENT_OBSERVER_DEBUG: '1' };
  await run(L, stdinWith(RL), env);
  assert.ok(await waitFor(() => fs.existsSync(path.join(L.dir, 'tmp', 'dev-team-kit-observe', DEBUG_LOG)) &&
    fs.readFileSync(path.join(L.dir, 'tmp', 'dev-team-kit-observe', DEBUG_LOG), 'utf8').includes('"kind":"send"')));
  assert.equal(readState(L).lastSent, undefined);

  const srv = await receiver({ port });
  try {
    backdate(L, 61_000);
    await run(L, stdinWith(RL), env);
    assert.ok(await waitFor(() => srv.got.length === 1));
    assert.ok(await sentRecorded(L, 42));
  } finally { await srv.close(); }
});

test('v1 state file from 0.1.5 keeps working', async () => {
  const srv = await receiver();
  const L = layout();
  const env = { AGENT_OBSERVER_URL: srv.url };
  try {
    fs.mkdirSync(path.dirname(L.state), { recursive: true });
    fs.writeFileSync(L.state, JSON.stringify({ v: 1, lastSentAt: Date.now(), lastSent: RL }));
    await run(L, stdinWith(RL), env); // same value as the v1 record
    await run(L, stdinWith({ ...RL, five_hour: w(50, 1794398400) }), env); // changed, but within 1 min of the v1 time
    await sleep(500);
    assert.equal(srv.got.length, 0);
    backdate(L, 61_000);
    await run(L, stdinWith({ ...RL, five_hour: w(50, 1794398400) }), env);
    assert.ok(await waitFor(() => srv.got.length === 1));
    assert.ok(await sentRecorded(L, 50));
    assert.equal(readState(L).v, 2);
  } finally { await srv.close(); }
});

test('record race: the sender waits for the lock and keeps the attempt time; an attempt keeps lastSent', () => {
  const dir = tmp();
  const env = { TMPDIR: dir };
  const base = path.join(dir, 'dev-team-kit-observe');
  const state = path.join(base, 'plan-usage.json');
  const lock = path.join(base, 'plan-usage.lock');
  const t0 = 1_700_000_000_000;

  assert.deepEqual(claimAttempt(RL, env, t0), { send: true, reason: 'first' });
  assert.deepEqual(JSON.parse(fs.readFileSync(state, 'utf8')), { v: 2, lastAttemptAt: t0 });

  // another process holds the lock: the attempt is skipped, the record waits for the lock
  fs.writeFileSync(lock, '');
  assert.deepEqual(claimAttempt({ ...RL, five_hour: w(1, 1) }, env, t0 + 120_000), { send: false, reason: 'lock' });
  const holder = spawn(process.execPath, ['-e', `setTimeout(() => require('fs').rmSync(${JSON.stringify(lock)}), 300)`]);
  const startedAt = Date.now();
  assert.equal(recordSent(RL, env, t0 + 1000), true, 'wrote under the lock once it was released');
  assert.ok(Date.now() - startedAt >= 250, 'waited for the lock');
  holder.kill();
  assert.deepEqual(JSON.parse(fs.readFileSync(state, 'utf8')), { v: 2, lastAttemptAt: t0, lastSent: RL, lastSentAt: t0 + 1000 });
  assert.ok(!fs.existsSync(lock));

  // a later attempt rewrites lastAttemptAt only
  const changed = { ...RL, five_hour: w(60, 1794398400) };
  assert.deepEqual(claimAttempt(changed, env, t0 + 61_000), { send: true, reason: 'changed' });
  assert.deepEqual(JSON.parse(fs.readFileSync(state, 'utf8')), { v: 2, lastAttemptAt: t0 + 61_000, lastSent: RL, lastSentAt: t0 + 1000 });
});

test('paused runs do not retry; the retry happens on the next resumed run', posixOnly, async () => {
  const srv = await receiver({ status: 500 });
  const tmpd = tmp();
  const { counter, cmd } = counterWrap(tmpd);
  const L = layout({ wrap: cmd });
  const env = { AGENT_OBSERVER_URL: srv.url };
  try {
    const first = stdinWith(RL);
    await run(L, first, env);
    assert.ok(await waitFor(() => srv.got.length === 1));
    await sleep(300);
    srv.setStatus(202);
    backdate(L, 61_000);
    const idle = JSON.parse(first);
    idle.cost.total_duration_ms = 777777; // idle: only the elapsed time changes → paused
    await run(L, JSON.stringify(idle), env);
    await sleep(500);
    assert.equal(srv.got.length, 1, 'no retry while paused');
    assert.equal(count(counter), 1);
    await run(L, stdinWith(RL), env); // work resumes (prompt_id changes): same rate_limits retried
    assert.ok(await waitFor(() => srv.got.length === 2));
    assert.ok(await sentRecorded(L, 42));
  } finally { await srv.close(); }
});

test('DEBUG log: run (also when paused), decision with reason, send with status; no stdin text or paths; 0600', async () => {
  const srv = await receiver({ status: 202 });
  const L = layout();
  const env = { AGENT_OBSERVER_URL: srv.url, AGENT_OBSERVER_DEBUG: '1' };
  const log = path.join(L.dir, 'tmp', 'dev-team-kit-observe', DEBUG_LOG);
  const lines = () => fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  try {
    const input = stdinWith(RL);
    await run(L, input, env);
    assert.ok(await waitFor(() => fs.existsSync(log) && lines().some((l) => l.kind === 'send')));
    await run(L, input, env); // identical stdin → paused, still logged
    await run(L, stdinWith(RL), env); // resumed, within the interval
    const ls = lines();
    const runs = ls.filter((l) => l.kind === 'run');
    assert.deepEqual(runs.map((l) => l.paused), [false, true, false]);
    assert.deepEqual(runs[0].rl, { five_hour: { p: 42, r: 1794398400 }, seven_day: { p: 13, r: 1794700800 } });
    assert.deepEqual(ls.filter((l) => l.kind === 'decision').map((l) => [l.send, l.reason]), [[true, 'first'], [false, 'interval']]);
    const sent = ls.find((l) => l.kind === 'send');
    assert.equal(sent.status, 202);
    assert.equal(sent.curlExit, 0);
    assert.ok(Number.isFinite(sent.ms));
    for (const l of ls) assert.ok(typeof l.t === 'string');
    const text = fs.readFileSync(log, 'utf8');
    for (const leak of ['secret', 'sess-', 't.jsonl', 'claude-x', 'transcript', 'cwd', '/home/me']) assert.ok(!text.includes(leak), leak);
    assert.equal(fs.statSync(log).mode & 0o777, 0o600);
  } finally { await srv.close(); }
});

test('DEBUG log is off by default and reasons cover disabled and no-url', async () => {
  const L = layout();
  const log = path.join(L.dir, 'tmp', 'dev-team-kit-observe', DEBUG_LOG);
  await run(L, stdinWith(RL), { AGENT_OBSERVER_DEBUG: '' });
  assert.ok(!fs.existsSync(log));
  await run(L, stdinWith(RL), { AGENT_OBSERVER_DEBUG: '1' });
  await run(L, stdinWith(RL), { AGENT_OBSERVER_DEBUG: '1', AGENT_OBSERVER_URL: 'http://127.0.0.1:1', AGENT_OBSERVER_DISABLE: '1' });
  const reasons = fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((l) => l.kind === 'decision').map((l) => l.reason);
  assert.deepEqual(reasons, ['no-url', 'disabled']);
});

test('DEBUG log is emptied when it grows past 256KB', async () => {
  const L = layout();
  const log = path.join(L.dir, 'tmp', 'dev-team-kit-observe', DEBUG_LOG);
  fs.mkdirSync(path.dirname(log), { recursive: true });
  fs.writeFileSync(log, 'x'.repeat(300 * 1024));
  await run(L, stdinWith(RL), { AGENT_OBSERVER_DEBUG: '1' });
  assert.ok(fs.statSync(log).size < 4096);
  assert.ok(!fs.readFileSync(log, 'utf8').includes('xxx'));
});
