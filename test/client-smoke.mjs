// Smoke-render every Client dialog body with stub hooks: catches runtime errors
// that node --check cannot (undefined names, bad props) before a browser loads it.
import { readFileSync } from 'node:fs';
let mod;
globalThis.window = { __ModuleLoader__: { load(m) { mod = m; } } };
const React = { createElement: (type, props, ...kids) => ({ type, props: { ...(props ?? {}), children: kids.flat(Infinity) } }), Fragment: 'f',
  useEffect() {}, useLayoutEffect() {}, useRef: v => ({ current: v }), useState: v => [v, () => {}], useSyncExternalStore: (_, get) => get() };
new Function('require', readFileSync(new URL('../client.js', import.meta.url), 'utf8'))(id => { if (id === 'react') return React; throw new Error('unexpected require ' + id); });
if (!mod) throw new Error('loader.load was not called');
const plugin = mod.factory(() => React);
const comps = [];
const ctx = { effect(f) { return f(); }, locale: { register(_ns, w) { if (Object.keys(w.zh).length !== Object.keys(w.en).length) throw new Error('zh/en key mismatch'); }, getLocale: () => ({ active: 'zh' }) },
  connection: { rpc: {} }, slots: { inject(_n, cb) { cb(); }, register(spec, Component) { comps.push({ spec, Component }); return () => {}; } } };
plugin.apply(ctx);
if (comps.length !== 2) throw new Error('expected two slot registrations');
const walk = node => { if (node == null || typeof node !== 'object') return; if (Array.isArray(node)) { node.forEach(walk); return; }
  if (typeof node.type === 'function') { walk(node.type(node.props)); return; } walk(node.props?.children); };
const t = k => ({ scopeMinutes: '{m} 分钟', remaining: '{time}', scopeHint: 'hint {preset}', infoTimed: 'timed {time} {preset}', infoManual: 'manual {preset}', chipLocked: 'locked {s}', locked: 'locked {s}', wrong: 'wrong {n}', wrongLocked: 'wl {s}' })[k] ?? k;
for (const { spec, Component } of comps) {
  const injected = spec.inject();
  const dialogs = spec.name === 'shell.overlay' ? ['authorize', 'manual', 'info'] : [null];
  for (const d of dialogs) {
    if (d) injected.ui.open(d, 's1', d === 'authorize' ? 'k1' : null);
    walk(Component({ t, ...injected, sessionId: 's1', useSession: fn => fn({ running: true, pendingInteraction: undefined }) }));
  }
  console.log('rendered', spec.name, '×', dialogs.length, 'states: ok');
}
