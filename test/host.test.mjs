import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createConnection } from 'node:net';
import { spawn } from 'node:child_process';
import { createSudo, startAskpass, renderSudo, ASKPASS_HELPER } from '../index.js';

const code = e => e.code;
const tick = () => new Promise(r => setTimeout(r, 5));

function world() {
  const agent = { id: 'session-s1', session: { id: 'session-s1' }, status: 'idle' };
  const agents = { get: id => (id === agent.id ? agent : undefined) };
  return { agent, agents };
}
const cfgOf = (over = {}) => ({ durations: [5, 10], maxAttempts: 2, lockSeconds: 30, timeoutMs: 1000, waitMs: 600, sudoPath: '/usr/bin/sudo', ...over });
function make({ verify = async pw => pw === 'right', ...cfg } = {}, w = world()) {
  const host = createSudo({ cfg: cfgOf(cfg), agents: w.agents, verify });
  return { host, agent: w.agent };
}
// A pending request as the tool creates it; resolves with the grant.
function pend(host, agent, command = 'id -u') {
  let settled;
  const promise = host.request(agent, command).then(g => { settled = g; return g; });
  return { promise, settled: () => settled };
}

test('an unarmed request waits for the user and resolves when they arm with the right password', async () => {
  const { host, agent } = make();
  const r = pend(host, agent);
  await tick();
  const s = await host.state(agent.id);
  assert.equal(s.armed, false); assert.equal(s.pending?.command, 'id -u'); assert.equal(typeof s.pending?.id, 'string');
  const after = await host.arm(agent.id, { id: s.pending.id, password: 'right', minutes: 0 });
  assert.equal(after.armed, true); assert.equal(after.mode, 'once'); assert.equal(after.pending, null);
  const grant = await r.promise;
  assert.equal(grant.authorized, true); assert.equal(typeof grant.token, 'string'); assert.equal(grant.reuse, false);
  assert.equal(host.answer(grant.token), 'right', 'askpass answers for the live window');
  host.consume(agent.id, grant.token);
  assert.equal(host.answer(grant.token), null, 'a one-shot window closes after its command');
  assert.equal((await host.state(agent.id)).armed, false);
});

test('while a window is armed, requests resolve at once with the same token', async () => {
  const { host, agent } = make();
  await host.arm(agent.id, { password: 'right', minutes: 10 });
  const g = await host.request(agent, 'apt update');
  assert.deepEqual([g.authorized, g.reuse, host.answer(g.token)], [true, true, 'right']);
  assert.equal((await host.state(agent.id)).mode, 'timed');
});

test('wrong passwords are counted, then lock, and never open a window', async t => {
  // Compare exact lock durations independently of elapsed wall time between awaits.
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { host, agent } = make({ maxAttempts: 2, lockSeconds: 30 });
  const r = pend(host, agent);
  const id = (await host.state(agent.id)).pending.id;
  await assert.rejects(host.arm(agent.id, { id, password: 'wrong', minutes: 0 }), e => code(e) === 'sudo/wrong-password' && e.details.remainingAttempts === 1);
  await assert.rejects(host.arm(agent.id, { id, password: 'wrong', minutes: 0 }), e => code(e) === 'sudo/wrong-password' && e.details.lockedFor === 30000);
  await assert.rejects(host.arm(agent.id, { id, password: 'right', minutes: 0 }), e => code(e) === 'sudo/locked' && e.details.retryAfterMs === 30000);
  assert.equal((await host.state(agent.id)).armed, false); assert.equal(r.settled(), undefined, 'the request is still waiting');
  const s = await host.state(agent.id);
  assert.equal(s.lockedFor > 0, true); assert.equal(s.remainingAttempts, 0);
});

test('a sudo failure (not a wrong password) is reported as unavailable', async () => {
  const { host, agent } = make({ verify: async () => { throw new Error('no tty'); } });
  await assert.rejects(host.arm(agent.id, { password: 'x', minutes: null }), e => code(e) === 'sudo/sudo-unavailable');
  assert.equal((await host.state(agent.id)).remainingAttempts, 2, 'an infrastructure failure is not charged to the user');
});

test('scopes: timed lapses, session stays until disarm, release closes both', async () => {
  const { host, agent } = make({ durations: [0.002, 10] });
  const s1 = await host.arm(agent.id, { password: 'right', minutes: 0.002 }); // 120 ms
  assert.equal(s1.mode, 'timed'); assert.ok(s1.until - Date.now() > 50);
  await new Promise(r => setTimeout(r, 160));
  assert.equal((await host.state(agent.id)).armed, false, 'the timed window lapsed');
  await host.arm(agent.id, { password: 'right', minutes: null });
  assert.equal((await host.state(agent.id)).until, null, 'a session window has no deadline');
  const r = pend(host, agent); assert.equal((await r.promise).authorized, true, 'armed session: no prompt');
  await host.disarm(agent.id);
  assert.equal((await host.state(agent.id)).armed, false);
  await host.arm(agent.id, { password: 'right', minutes: 10 });
  assert.equal((await host.state(agent.id)).armed, true);
  host.release(agent); // the agent went away (archived or closed): its window goes with it
  assert.equal((await host.state(agent.id)).armed, false);
  const waiting = pend(host, agent, 'should not run');
  host.release(agent);
  assert.deepEqual(await waiting.promise, { authorized: false, reason: 'aborted' });
});

test('reject and timeout settle the request without a window', async () => {
  const { host, agent } = make({ waitMs: 10 });
  const a = pend(host, agent);
  const id = (await host.state(agent.id)).pending.id;
  assert.deepEqual(await host.reject(agent.id, { id }), { settled: true });
  assert.deepEqual(await a.promise, { authorized: false, reason: 'rejected' });
  assert.throws(() => host.reject(agent.id, { id }), e => code(e) === 'sudo/stale');
  const b = pend(host, agent);
  assert.deepEqual(await b.promise, { authorized: false, reason: 'timeout' });
});

test('bad scopes and stale ids are refused before any password check', async () => {
  let checks = 0;
  const { host, agent } = make({ verify: async pw => { checks++; return pw === 'right'; } });
  await assert.rejects(host.arm(agent.id, { password: 'right', minutes: 7 }), e => code(e) === 'sudo/bad-scope');
  await assert.rejects(host.arm(agent.id, { password: 'right', minutes: 0 }), e => code(e) === 'sudo/bad-scope');
  await assert.rejects(host.arm(agent.id, { id: 'nope', password: 'right', minutes: 0 }), e => code(e) === 'sudo/stale');
  await assert.rejects(host.state('gone'), e => code(e) === 'sudo/session-unavailable');
  await assert.rejects(host.disarm('gone'), e => code(e) === 'sudo/session-unavailable');
  assert.equal(checks, 0);
});

test('askpass: the socket answers the password for a live token, denies otherwise, and the helper speaks the protocol', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sudo-askpass-'));
  const path = join(dir, 'askpass.sock');
  const { host, agent } = make({ verify: async pw => pw === 's3cret' });
  const stop = startAskpass(host, path);
  await new Promise(r => setTimeout(r, 50));
  try {
    await host.arm(agent.id, { password: 's3cret', minutes: 10 });
    // Obtain the live token by asking the host for a grant (armed → immediate).
    const { token: live } = await host.request(agent, 'true');
    const ask = t => new Promise((resolve, reject) => {
      const socket = createConnection(path); let buffer = '';
      socket.setEncoding('utf8');
      socket.on('connect', () => socket.end(t + '\n'));
      socket.on('data', c => { buffer += c; });
      socket.on('end', () => resolve(buffer.trim()));
      socket.on('error', reject);
    });
    assert.equal(JSON.parse(await ask(live)), 's3cret');
    assert.equal(await ask('bogus'), 'deny');
    // The real helper script, as sudo would run it.
    const helper = join(dir, 'askpass.mjs'); writeFileSync(helper, ASKPASS_HELPER);
    const run = t => new Promise(resolve => {
      const child = spawn(process.execPath, [helper, path, t]); let out = '', err = '';
      child.stdout.on('data', c => { out += c; }); child.stderr.on('data', c => { err += c; });
      child.on('exit', status => resolve({ status, out, err }));
    });
    assert.deepEqual(await run(live), { status: 0, out: 's3cret\n', err: '' });
    assert.equal((await run('bogus')).status, 1);
    await host.disarm(agent.id);
    assert.equal((await run(live)).status, 1, 'a closed window denies its old token');
  } finally { await stop(); rmSync(dir, { recursive: true, force: true }); }
});

test('results render for the model: output, markers, and the not-authorized case', () => {
  assert.equal(renderSudo({ authorized: true, stdout: 'uid=0(root)\n', stderr: '', exitCode: 0, signal: null, timedOut: false, truncated: false }), 'uid=0(root)');
  assert.equal(renderSudo({ authorized: true, stdout: '', stderr: 'boom\n', exitCode: 1, signal: null, timedOut: false, truncated: false }), '[stderr]\nboom\n[exit code: 1]');
  assert.equal(renderSudo({ authorized: true, stdout: '', stderr: '', exitCode: null, signal: 'SIGKILL', timedOut: true, truncated: true }), '(no output)\n[timed out]\n[signal: SIGKILL]\n[output truncated]');
  assert.match(renderSudo({ authorized: false, reason: 'rejected' }), /^sudo: not authorized — the user rejected the root request\./);
  assert.match(renderSudo({ authorized: false, reason: 'timeout' }), /did not authorize the root request in time/);
});

test('the tool definition compiles under the real dsh-tools schema compiler', async () => {
  const { sudoTool } = await import('../index.js');
  const { host, agent } = make({ waitMs: 10 }); // nobody answers: the request gives up quickly
  const tool = sudoTool({}, host, cfgOf(), () => '/tmp/askpass.sh');
  assert.equal(tool.name, 'sudo');
  assert.deepEqual(Object.keys(tool.parameters.properties).sort(), ['command', 'description', 'timeoutMs', 'workdir']);
  // Unarmed, with nobody to answer: the tool reports not-authorized and never spawns.
  const result = await tool.execute({ command: 'id -u', description: 'Print the effective user id' }, { agent, signal: new AbortController().signal, callId: 'c1' });
  assert.equal(result.authorized, false);
  host.dispose();
});

test('authorization logs contain only the decision and session, while the dialog keeps the exact command', async t => {
  const { sudoTool } = await import('../index.js');
  const { host, agent } = make();
  t.after(() => host.dispose());
  const lines = [], command = 'private-argument\nsecond line', description = 'private description';
  const stop = new Error('stop before shell setup');
  const tool = sudoTool({ logger: { info: (...args) => lines.push(args) } }, host, cfgOf(), () => { throw stop; });
  const call = () => tool.execute({ command, description }, { agent, signal: new AbortController().signal, callId: 'c1' });
  const denied = call();
  const { pending } = await host.state(agent.id);
  assert.equal(pending.command, command);
  host.reject(agent.id, { id: pending.id });
  assert.equal((await denied).authorized, false);
  await host.arm(agent.id, { password: 'right', minutes: 5 });
  await assert.rejects(call(), error => error === stop);
  assert.deepEqual(lines, [
    ['sudo: not authorized (rejected) session=session-s1'],
    ['sudo: authorized (scope timed) session=session-s1'],
  ]);
});

test('a pending request reports its deadline, and the dialog can count down to it', async () => {
  const { host, agent } = make({ waitMs: 600 });
  const r = pend(host, agent, 'id -u');
  await tick();
  const pending = (await host.state(agent.id)).pending;
  assert.equal(typeof pending.expiresAt, 'number');
  assert.ok(pending.expiresAt - Date.now() > 590_000 && pending.expiresAt - Date.now() <= 600_000);
  await host.reject(agent.id, { id: pending.id });
  assert.deepEqual(await r.promise, { authorized: false, reason: 'rejected' });
});

test('the Remote methods survive a restart: one decorator, so a later start marks nothing new', async () => {
  const { markRemote } = await import('../index.js');
  class Surface { async status() {} async arm() {} async reject() {} async disarm() {} }
  // The plugin starts again whenever a dependency restarts or it is disabled and enabled:
  // the cached class keeps the marks of its first start, and typert-protocol refuses a second
  // reader record on the same method. A decorator built per start fails here.
  assert.doesNotThrow(() => { markRemote(Surface.prototype, new Surface()); markRemote(Surface.prototype, new Surface()); });
});
