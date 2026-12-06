// Dev helper: call one `sudo/*` Remote method the way the browser does, as the
// profile owner (the token DSH prints on boot). Usage:
//   node test/remote.mjs <method> ['<json args>']
// Example: node test/remote.mjs status '{"sessionId":"session-…"}'
import { execSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

const [method, argsJson = '{}'] = process.argv.slice(2);
if (!method) { console.error('usage: node test/remote.mjs <method> [json-args]'); process.exit(2); }
const base = process.env.DSH_URL ?? 'http://172.21.80.197:7891';
const token = process.env.DSH_TOKEN ?? execSync(
  `XDG_RUNTIME_DIR=/run/user/${process.getuid()} journalctl --user -u dsh.service -b --no-pager 2>/dev/null | grep -o 'token=[A-Za-z0-9_-]*' | tail -1`,
  { encoding: 'utf8' }).trim();
if (!token) { console.error('no DSH token found; set DSH_TOKEN'); process.exit(2); }

const cookie = (await fetch(`${base}/?${token}`, { redirect: 'manual' })).headers.getSetCookie().map(c => c.split(';')[0]).join('; ');
const res = await fetch(`${base}/api/sudo/${method}`, {
  method: 'POST', headers: { 'content-type': 'application/json', cookie },
  body: JSON.stringify({ type: 'client-request', rpcId: randomUUID(), method: `sudo/${method}`, payload: { args: JSON.parse(argsJson) } }),
});
const body = await res.json();
console.log(JSON.stringify(body.result ?? body, null, 2));
process.exit(body.result?.ok === false ? 1 : 0);
