import { randomBytes, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { chmodSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { createServer } from 'node:net';
import { join } from 'node:path';
import z from '@deepseek-ai/schemastery';
import { Remote, RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol';
import { defineTool, TOOL_ABORTED, ToolArgsError, ToolContextUnavailableError } from '@deepseek-ai/dsh-tools';
import { createLimiter } from './limiter.mjs';

// Sudo = let the agent run one shell command as root, after the user authorizes
// it in the DSH UI with their own login password. The password is checked by
// sudo itself, kept only in this process's memory for the chosen scope, and
// handed to `sudo -A` through a local askpass socket that stops answering the
// moment the scope ends. Nothing is ever written to disk.
export const inject = ['typertGateway', 'agents', 'tools', 'shell', 'workingDirectory'];
const MINUTE = 60000;
const PROMPT_HINT = 'Check the [exit code: N] marker on every sudo result. The user must authorize root commands in the DSH UI with their password; a timed or session Sudo window runs without prompting until it ends.';

export const Config = z.object({
  durations: z.array(z.number().min(1).max(1440)).default([5, 10]).description('弹框里可选的限时档（分钟）/ Timed scopes offered in the dialog, in minutes'),
  maxAttempts: z.number().min(1).max(20).step(1).default(5).description('连续输错多少次后暂时锁定 / Consecutive wrong passwords before a temporary lock'),
  lockSeconds: z.number().min(1).max(3600).step(1).default(60).description('首次锁定秒数，之后每次连续锁定翻倍 / First lock in seconds; doubles on each consecutive lock'),
  timeoutMs: z.number().min(1000).max(3600000).step(1).default(120000).description('root 命令的默认超时（毫秒）/ Default timeout for a root command, in ms'),
  waitMs: z.number().min(10).max(3600).step(1).default(30).description('等待用户在 UI 授权的秒数 / Seconds to wait for the user to authorize in the UI'),
  sudoPath: z.string().default('/usr/bin/sudo').description('sudo 可执行文件路径 / Path of the sudo binary'),
});

const fail = (code, message, details = {}) => { throw new RemoteError(`sudo/${code}`, message, details); };
const ONCE = 'once', SESSION = 'session';
const quote = s => `'${String(s).replace(/'/g, `'\\''`)}'`;

/** `sudo -k -S -v` with the candidate password on stdin: exit 0 means sudo accepted it. */
export function verifyWithSudo(sudoPath, password) {
  return new Promise((resolve, reject) => {
    const child = spawn(sudoPath, ['-k', '-S', '-v'], { stdio: ['pipe', 'ignore', 'ignore'], env: { PATH: process.env.PATH ?? '/usr/bin:/bin', LANG: 'C' } });
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('sudo verification timed out')); }, 30000);
    child.on('error', error => { clearTimeout(timer); reject(error); });
    child.on('exit', code => { clearTimeout(timer); resolve(code === 0); });
    child.stdin.end(password + '\n');
  });
}

/** Pure core: pending root requests, armed windows, and the askpass answers. */
export function createSudo({ cfg, agents, now = Date.now, verify = pw => verifyWithSudo(cfg.sudoPath, pw) }) {
  const limiter = createLimiter({ maxAttempts: cfg.maxAttempts, lockSeconds: cfg.lockSeconds, now });
  const pending = new Map(); // request id -> { id, agent, command, settle, timer }
  const windows = new Map(); // sessionId -> { mode, token, password, until, timer }
  const observers = new Set();
  const durations = [...new Set(cfg.durations)].sort((a, b) => a - b);
  const live = window => !!window && (window.until === null || window.until > now());

  function notify() { for (const fn of [...observers]) { try { fn(); } catch { /* presentation cannot affect settlement */ } } }
  function inspect(sessionId) {
    const agent = typeof sessionId === 'string' && sessionId ? agents.get(sessionId) : undefined;
    if (!agent || agent.session?.id !== sessionId) fail('session-unavailable', 'Session unavailable.');
    return agent;
  }
  function lockedError() {
    const lockedFor = limiter.lockedFor();
    return new RemoteError('sudo/locked', 'Too many wrong passwords. Try again later.', { lockedFor, retryAfterMs: lockedFor });
  }
  function closeWindow(sessionId) {
    const window = windows.get(sessionId);
    if (!window) return;
    clearTimeout(window.timer);
    windows.delete(sessionId);
    notify();
  }
  function openWindow(sessionId, mode, password, minutes) {
    closeWindow(sessionId);
    // A one-shot or session window has no deadline: it ends when its command ran or the user disarms.
    const window = { mode, password, token: randomBytes(24).toString('hex'), until: mode === ONCE || mode === SESSION ? null : now() + minutes * MINUTE, timer: null };
    if (window.until !== null) {
      window.timer = setTimeout(() => closeWindow(sessionId), window.until - now());
      window.timer.unref?.();
    }
    windows.set(sessionId, window);
    notify();
    return window;
  }
  const pendingFor = sessionId => [...pending.values()].find(r => r.agent.id === sessionId) ?? null;
  function settlePending(id, value) {
    const request = pending.get(id);
    if (!request) return false;
    clearTimeout(request.timer);
    pending.delete(id);
    request.settle(value);
    notify();
    return true;
  }

  async function state(sessionId) {
    const agent = inspect(sessionId);
    const window = windows.get(sessionId), request = pendingFor(sessionId), snapshot = limiter.snapshot();
    return {
      armed: live(window), mode: live(window) ? window.mode : null, until: live(window) ? window.until : null,
      durations, pending: request ? { id: request.id, command: request.command, expiresAt: request.expiresAt } : null,
      running: agent.status !== 'idle', lockedFor: snapshot.lockedFor,
      remainingAttempts: snapshot.lockedFor > 0 ? 0 : cfg.maxAttempts - snapshot.fails,
    };
  }

  return {
    state, pendingFor, notify,
    scopeOf: sessionId => live(windows.get(sessionId)) ? windows.get(sessionId).mode : null,
    subscribe(fn) { observers.add(fn); return () => observers.delete(fn); },
    /** The askpass answer for one token: the password while its window lives, else nothing. */
    answer(token) {
      for (const window of windows.values()) if (window.token === token && live(window)) return window.password;
      return null;
    },
    /** A tool call asking for root. Resolves at once while a window is armed; otherwise waits for the user. */
    request(agent, command, signal) {
      const sessionId = agent.id, armed = windows.get(sessionId);
      if (live(armed)) return Promise.resolve({ authorized: true, token: armed.token, reuse: true });
      return new Promise(resolve => {
        const id = randomUUID();
        const request = { id, agent, command, expiresAt: now() + cfg.waitMs * 1000, settle: resolve, timer: null };
        const abort = () => settlePending(id, { authorized: false, reason: 'aborted' });
        if (signal?.aborted) return abort();
        request.timer = setTimeout(() => settlePending(id, { authorized: false, reason: 'timeout' }), cfg.waitMs * 1000);
        request.timer.unref?.();
        signal?.addEventListener('abort', abort, { once: true });
        pending.set(id, request);
        notify();
      });
    },
    /** A one-shot window has served its command. */
    consume(sessionId, token) {
      const window = windows.get(sessionId);
      if (window && window.token === token && window.mode === ONCE) closeWindow(sessionId);
    },
    async arm(sessionId, input = {}) {
      const agent = inspect(sessionId);
      const minutes = input.minutes ?? null; // 0 = this one command, null = the session
      const request = input.id ? pending.get(input.id) : undefined;
      if (input.id && (!request || request.agent !== agent)) fail('stale', 'The request is no longer pending.');
      if (minutes !== null && minutes !== 0 && !durations.includes(minutes)) fail('bad-scope', 'Unknown duration.');
      if (minutes === 0 && !request) fail('bad-scope', 'A one-shot window needs a pending request.');
      if (limiter.lockedFor() > 0) throw lockedError();
      const password = typeof input.password === 'string' ? input.password : '';
      let ok = false;
      try { ok = await verify(password); } catch (error) { fail('sudo-unavailable', `sudo could not be run: ${error.message}`); }
      if (!ok) {
        const result = limiter.fail();
        fail('wrong-password', 'Wrong password.', { remainingAttempts: result.remainingAttempts, lockedFor: result.lockedFor });
      }
      limiter.success();
      const window = openWindow(sessionId, minutes === 0 ? ONCE : minutes === null ? SESSION : 'timed', password, minutes ?? 0);
      if (request) settlePending(request.id, { authorized: true, token: window.token, reuse: false });
      return state(sessionId);
    },
    reject(sessionId, input = {}) {
      const agent = inspect(sessionId);
      const request = pending.get(input.id);
      if (!request || request.agent !== agent) fail('stale', 'The request is no longer pending.');
      return { settled: settlePending(request.id, { authorized: false, reason: 'rejected' }) };
    },
    async disarm(sessionId) { inspect(sessionId); closeWindow(sessionId); return state(sessionId); },
    release(agent) {
      if (agent?.id) closeWindow(agent.id);
      for (const request of [...pending.values()]) if (request.agent === agent) settlePending(request.id, { authorized: false, reason: 'aborted' });
    },
    dispose() { for (const id of [...windows.keys()]) closeWindow(id); for (const id of [...pending.keys()]) settlePending(id, { authorized: false, reason: 'aborted' }); observers.clear(); },
  };
}

/** Unix socket the askpass helper talks to: one token per line, one JSON answer per line. */
export function startAskpass(host, path) {
  mkdirSync(join(path, '..'), { recursive: true, mode: 0o700 });
  rmSync(path, { force: true });
  const server = createServer(socket => {
    let buffer = '';
    socket.setEncoding('utf8');
    socket.on('data', chunk => {
      buffer += chunk;
      const line = buffer.indexOf('\n');
      if (line < 0) return;
      const password = host.answer(buffer.slice(0, line).trim());
      buffer = '';
      socket.end(password === null ? 'deny\n' : JSON.stringify(password) + '\n');
    });
    socket.on('error', () => {});
  });
  server.listen(path, () => chmodSync(path, 0o600));
  return () => new Promise(resolve => server.close(() => resolve()));
}

class ToolAborted extends Error { constructor() { super(TOOL_ABORTED); this.name = 'ToolAborted'; } }

/** The tool: one root command, authorized by the user in the UI. */
export function sudoTool(ctx, host, cfg, askpassScript) {
  return defineTool({
    name: 'sudo',
    description: 'Run a shell command as root (sudo). The user must approve it in the DSH UI with their password, so use it only when a task genuinely needs root; while a Sudo window is armed, commands run without prompting.',
    parameters: {
      description: { type: 'string', required: true, description: 'Clear, concise description of what this command does in active voice, 5-10 words (shown to the user in the authorization dialog).' },
      command: { type: 'string', required: true, description: 'The shell command to run as root.' },
      timeoutMs: { type: 'number', description: 'Timeout in milliseconds (default from the plugin config; the command is killed on expiry).' },
      workdir: { type: 'string', description: 'Working directory for this command. Defaults to the session workspace; a relative path is resolved against it.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          authorized: { type: 'boolean', required: true },
          reason: { type: 'string' },
          cwd: { type: 'string', required: true },
          exitCode: { required: true, oneOf: [{ type: 'integer' }, { type: 'null' }] },
          signal: { required: true, oneOf: [{ type: 'string' }, { type: 'null' }] },
          timedOut: { type: 'boolean', required: true },
          stdout: { type: 'string', required: true },
          stderr: { type: 'string', required: true },
          truncated: { type: 'boolean', required: true },
        },
      },
      render: (_args, value) => [{ type: 'text', text: renderSudo(value) }],
      presentationMeta: (_args, value) => ({ cwd: value.cwd }),
    },
    async execute(args, exec) {
      if (exec.agent === undefined) throw new ToolContextUnavailableError('sudo needs a session');
      const command = typeof args.command === 'string' ? args.command : '';
      if (!command.trim()) throw new ToolArgsError(['command must be a non-empty string']);
      if (args.timeoutMs !== undefined && !(args.timeoutMs > 0)) throw new ToolArgsError(['timeoutMs must be a positive number']);
      const agent = exec.agent, sessionId = agent.id;
      const grant = await host.request(agent, command, exec.signal);
      // Command arguments (even a short prefix) and descriptions may contain secrets.
      ctx.logger?.info(`sudo: ${grant.authorized ? `authorized (scope ${host.scopeOf(sessionId) ?? 'once'})` : `not authorized (${grant.reason})`} session=${sessionId}`);
      if (exec.signal.aborted) throw new ToolAborted();
      if (!grant.authorized) return { authorized: false, reason: grant.reason, cwd: '', exitCode: null, signal: null, timedOut: false, stdout: '', stderr: '', truncated: false };
      // One askpass script per run: sudo launches it to fetch the password from this process.
      const script = askpassScript(grant.token);
      try {
        const cwd = await ctx.workingDirectory.ensure(agent, exec.signal);
        const workdir = typeof args.workdir === 'string' && args.workdir ? (args.workdir.startsWith('/') ? args.workdir : join(cwd, args.workdir)) : cwd;
        // sudo cannot run under the bash sandbox (no-new-privileges), so the root
        // command runs unsandboxed: its only gate is sudo itself, which only ever
        // gets the password through the armed window.
        const spec = ctx.shell.resolve({
          command: `${quote(cfg.sudoPath)} -A -k -- /bin/sh -c ${quote(command)}`,
          workdir,
          timeoutMs: args.timeoutMs ?? cfg.timeoutMs,
          dshEnv: ctx.get('shellEnv')?.collect(exec),
          sandboxPolicy: { mode: 'danger-full-access', workspaceRoot: cwd },
        });
        spec.env = { ...(spec.env ?? {}), SUDO_ASKPASS: script };
        const result = await (await ctx.shell.execute(spec)).result();
        if (result.aborted) throw new ToolAborted();
        return { authorized: true, cwd: workdir, exitCode: result.exitCode, signal: result.signal, timedOut: result.timedOut,
          stdout: result.stdout.text, stderr: result.stderr.text, truncated: result.stdout.truncated || result.stderr.truncated };
      } finally {
        host.consume(sessionId, grant.token);
        rmSync(script, { force: true });
      }
    },
  });
}

export function renderSudo(value) {
  if (!value.authorized) {
    const reason = { rejected: 'the user rejected the root request', timeout: 'the user did not authorize the root request in time', aborted: 'the request was aborted' }[value.reason] ?? String(value.reason);
    return `sudo: not authorized — ${reason}. Ask the user to authorize Sudo in the DSH UI, or use a non-root approach.`;
  }
  const parts = [];
  if (value.stdout) parts.push(value.stdout);
  if (value.stderr) parts.push(value.stderr.endsWith('\n') ? `[stderr]\n${value.stderr}` : `[stderr]\n${value.stderr}\n`);
  if (!parts.length) parts.push('(no output)');
  if (value.timedOut) parts.push('[timed out]');
  if (value.signal) parts.push(`[signal: ${value.signal}]`);
  if (value.exitCode !== null && value.exitCode !== 0) parts.push(`[exit code: ${value.exitCode}]`);
  if (value.truncated) parts.push('[output truncated]');
  return parts.map(p => p.endsWith('\n') ? p : p + '\n').join('').trimEnd();
}

// One decorator application owns the frozen reader record that marks these methods. Built per
// instance, it would mark the same cached prototype method with a new record at the plugin's
// next start (a dependency restart, disable → enable) and fail as a conflicting marker.
const onSession = Remote({ resources: { session: sessionId => sessionId } });
const REMOTE_METHODS = ['status', 'arm', 'reject', 'disarm'];
/** Apply the decorator by hand: this plain ESM file has no decorator syntax. */
export const markRemote = (prototype, service) => {
  for (const name of REMOTE_METHODS) onSession(prototype[name], { kind: 'method', name, static: false, private: false, addInitializer: init => init.call(service) });
};

/** Remote surface. Session methods name their `session` resource so a remote peer's access is decided per session. */
class SudoRemote extends TypertRemoteService {
  constructor(ctx, host) {
    super(ctx, 'sudo');
    this.host = host;
    markRemote(SudoRemote.prototype, this);
  }
  async status(sessionId) { return this.host.state(sessionId); }
  async arm(sessionId, input) { return this.host.arm(sessionId, input); }
  async reject(sessionId, input) { return this.host.reject(sessionId, input); }
  async disarm(sessionId) { return this.host.disarm(sessionId); }
}

export function apply(ctx, config = {}) {
  const cfg = Config(config);
  const host = createSudo({ cfg, agents: ctx.agents });
  // sudo launches a tiny script that fetches the password from this process over a
  // user-only socket, so the password never touches disk.
  const dir = join(homedir(), '.dsh', 'sudo');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const socketPath = join(dir, 'askpass.sock');
  const helper = join(dir, 'askpass.mjs');
  writeFileSync(helper, ASKPASS_HELPER, { mode: 0o600 });
  const askpassScript = token => {
    const script = join(dir, `askpass-${token}.sh`);
    writeFileSync(script, `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(helper)} ${quote(socketPath)} ${quote(token)}\n`, { mode: 0o700 });
    return script;
  };
  ctx.effect(() => {
    const stop = startAskpass(host, socketPath);
    const disposeTool = ctx.tools.register(sudoTool(ctx, host, cfg, askpassScript));
    const promptService = ctx.get('systemPrompt');
    const disposePrompt = promptService?.section({ name: 'tool:sudo', order: promptService.getSectionOrder('TOOL_BASH'), text: PROMPT_HINT });
    const disposeAgent = ctx.on('agent/disposed', ({ agent }) => host.release(agent), { global: true });
    return async () => { disposeTool(); disposePrompt?.(); disposeAgent?.(); host.dispose(); await stop(); rmSync(helper, { force: true }); };
  });
  new SudoRemote(ctx, host);
}

// The askpass program sudo launches. It carries only the socket path and the window token.
export const ASKPASS_HELPER = `import { createConnection } from 'node:net';
const [socketPath, token] = process.argv.slice(2);
if (!socketPath || !token) process.exit(1);
const socket = createConnection(socketPath);
socket.setEncoding('utf8');
let buffer = '';
socket.on('connect', () => socket.end(token + '\\n'));
socket.on('data', chunk => { buffer += chunk; });
socket.on('end', () => {
  const line = buffer.split('\\n')[0];
  if (!line || line === 'deny') process.exit(1);
  process.stdout.write(JSON.parse(line) + '\\n');
});
socket.on('error', () => process.exit(1));
`;
