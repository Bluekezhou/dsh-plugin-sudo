// Client half: when the agent's `sudo` tool asks for root, a dialog asks the
// user for the login password and a scope (this command, minutes, or the
// session). A chip in the composer tool row shows the armed state and turns
// Sudo off. The chip polls the Host while the agent runs so a pending request
// surfaces within a second or two.
window.__ModuleLoader__.load({
  id: 'dsh-plugin-sudo',
  factory(require) {
    const { createElement: h, Fragment, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } = require('react');
    const ns = 'sudo', TRIGGER = 'dsh-sudo-trigger', ONCE = 0, SESSION = null, POLL_MS = 1500;
    const words = {
      zh: {
        chip: 'Sudo', chipIdle: '手动开启 root 授权（需登录密码）', chipOn: 'Sudo 已授权，点击查看或关闭', chipPending: 'Agent 请求以 root 执行，点击处理', chipLocked: '已锁定，{s} 秒后可重试', chipUnavailable: 'Sudo 不可用', close: '关闭', cancel: '取消',
        requestTitle: 'Agent 请求以 root 执行', scopeLabel: '授权范围', scopeOnce: '仅本次命令', scopeOnceHint: '只以 root 跑这一条，不保留',
        scopeMinutes: '{m} 分钟内有效', scopeSession: '本会话持续有效', scopeSessionHint: '直到会话归档或 DSH 重启',
        password: '登录密码', passwordHint: '就是 sudo 用的密码；由 sudo 本身验证，只在 DSH 进程内存里保留到授权结束，不写盘。', authorize: '授权', reject: '拒绝',
        wrong: '密码不正确，还可尝试 {n} 次。', wrongLocked: '密码不正确，已锁定 {s} 秒。', locked: '尝试次数过多，请 {s} 秒后再试。', stale: '这条请求已经不在等待。', sudoUnavailable: '无法运行 sudo：{error}', unavailable: '会话不可用。', failed: '操作未完成，请重试。',
        manualTitle: '开启 root 授权', manualBody: '提前授权后，本会话的 sudo 命令在范围内不再询问。', manualArm: '授权',
        infoTitle: 'Sudo 已授权', infoTimed: '{time} 后自动结束。', infoManual: '持续到会话归档或 DSH 重启。', lock: '关闭 Sudo',
        remaining: '剩余 {time}', untimed: '直到归档或重启', expires: '未授权将在 {time} 后自动拒绝',
      },
      en: {
        chip: 'Sudo', chipIdle: 'Arm root by hand (login password)', chipOn: 'Sudo is armed; click to view or turn off', chipPending: 'Agent requests root; click to answer', chipLocked: 'Locked; retry in {s} s', chipUnavailable: 'Sudo unavailable', close: 'Close', cancel: 'Cancel',
        requestTitle: 'Agent requests root', scopeLabel: 'Scope', scopeOnce: 'Just this command', scopeOnceHint: 'Run this one as root; nothing is kept',
        scopeMinutes: 'Valid for {m} min', scopeSession: 'For the rest of this session', scopeSessionHint: 'Until the session is archived or DSH restarts',
        password: 'Login password', passwordHint: 'The password sudo uses. sudo itself verifies it; it stays in the DSH process memory until the scope ends and is never written to disk.', authorize: 'Authorize', reject: 'Reject',
        wrong: 'Wrong password. {n} attempts left.', wrongLocked: 'Wrong password. Locked for {s} s.', locked: 'Too many attempts. Try again in {s} s.', stale: 'This request is no longer waiting.', sudoUnavailable: 'sudo could not run: {error}', unavailable: 'Session unavailable.', failed: 'The operation did not complete. Try again.',
        manualTitle: 'Arm root', manualBody: 'Once armed, sudo commands in this session run without asking for the chosen scope.', manualArm: 'Authorize',
        infoTitle: 'Sudo is armed', infoTimed: 'Ends in {time}.', infoManual: 'Lasts until the session is archived or DSH restarts.', lock: 'Turn off Sudo',
        remaining: '{time} left', untimed: 'Until archive or restart', expires: 'Auto-rejected in {time} without authorization',
      },
    };
    const fmt = (t, key, vars) => t(key).replace(/\{(\w+)\}/g, (_, k) => String(vars?.[k] ?? ''));
    const secs = ms => Math.max(0, Math.ceil(ms / 1000));
    const clock = ms => { const s = secs(ms); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };

    async function call(rpc, method, args, signal) {
      const r = await rpc.call('/api', 'sudo/' + method, { args }, signal);
      if (!r.ok) { const e = new Error(r.error?.code ?? 'rpc'); e.details = r.error?.details; throw e; }
      return r.value;
    }
    function messageFor(t, err) {
      const d = err?.details ?? {};
      switch (err?.message) {
        case 'sudo/wrong-password': return d.lockedFor > 0 ? fmt(t, 'wrongLocked', { s: secs(d.lockedFor) }) : fmt(t, 'wrong', { n: d.remainingAttempts });
        case 'sudo/locked': return fmt(t, 'locked', { s: secs(d.retryAfterMs ?? d.lockedFor ?? 0) });
        case 'sudo/stale': return t('stale');
        case 'sudo/sudo-unavailable': return fmt(t, 'sudoUnavailable', { error: err.message });
        case 'sudo/session-unavailable': return t('unavailable');
        default: return t('failed');
      }
    }
    // A settled request or a lock that just started means: read the Host again.
    const reread = err => !!err && (/stale|session-unavailable|locked/.test(err.message) || err.details?.lockedFor > 0);

    // Which dialog is open, for which Session and request. Requests the user
    // closed without answering are remembered so the dialog does not reopen.
    function createUi() {
      let s = { dialog: null, sessionId: undefined, key: null, rev: 0 };
      const dismissed = new Set(), listeners = new Set();
      const publish = patch => { s = { ...s, ...patch }; for (const fn of listeners) fn(); };
      return {
        get: () => s, subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
        open(dialog, sessionId, key = null) { if (s.dialog === dialog && s.sessionId === sessionId && s.key === key) return; publish({ dialog, sessionId, key }); },
        close() { if (s.dialog !== null) publish({ dialog: null, rev: s.rev + 1 }); },
        dismiss() { if (s.key !== null) dismissed.add(s.key); this.close(); },
        isDismissed: key => dismissed.has(key),
        // The chip's poll: surface a pending request, or close the dialog once it settled.
        sync(sessionId, pending) {
          if (pending) { if (s.dialog === null && !dismissed.has(pending.id)) this.open('authorize', sessionId, pending.id); }
          else if (s.dialog === 'authorize') this.close();
        },
      };
    }
    const useUi = ui => useSyncExternalStore(ui.subscribe, ui.get, ui.get);
    function useNow(active) {
      const [now, set] = useState(Date.now);
      useEffect(() => { if (!active) return; set(Date.now()); const id = setInterval(() => set(Date.now()), 1000); return () => clearInterval(id); }, [active]);
      return now;
    }
    // undefined while loading, false when unreachable, otherwise the Host state.
    async function readStatus(rpc, sessionId, signal) {
      try { const s = await call(rpc, 'status', { sessionId }, signal); return s ? { ...s, at: Date.now() } : s; } catch { return false; }
    }
    const lockLeft = (status, now) => status && status.lockedFor > 0 ? Math.max(0, status.lockedFor - (now - (status.at ?? now))) : 0;

    const css = `
      .sd-chip{display:inline-flex;align-items:center;gap:4px;height:28px;padding:0 8px;border:0;border-radius:var(--dsw-radius-sm,8px);background:transparent;color:var(--dsw-alias-label-secondary);font-size:13px;line-height:20px;font-weight:500;cursor:pointer;white-space:nowrap}
      .sd-chip:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,var(--dsw-alias-bg-layer-2))}
      .sd-chip:focus-visible,.sd-dialog :focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary,var(--dsw-alias-brand-primary)));outline-offset:2px}
      .sd-chip:disabled{color:var(--dsw-alias-label-dimmed,var(--dsw-alias-label-secondary));cursor:default}
      .sd-chip-on{color:var(--dsw-alias-state-warn-primary,var(--dsw-alias-brand-primary))} .sd-chip-on:hover:not(:disabled){background:color-mix(in srgb,var(--dsw-alias-state-warn-primary,var(--dsw-alias-brand-primary)) 12%,transparent)}
      .sd-chip-pending{color:var(--dsw-alias-brand-primary);animation:sd-pulse 1.2s ease-in-out infinite}@keyframes sd-pulse{50%{opacity:.55}}
      .sd-chip svg{width:14px;height:14px;flex:none} .sd-chip small{font-size:11px;font-variant-numeric:tabular-nums;opacity:.85}
      @container (max-width: 460px){.sd-chip span{display:none}}
      .sd-root{display:contents}
      .sd-dialog{box-sizing:border-box;width:min(480px,calc(100vw - 24px));margin:auto;padding:0;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-md,12px);background:var(--dsw-alias-bg-overlay);color:var(--dsw-alias-label-primary);font:14px/1.5 inherit}
      .sd-dialog::backdrop{background:var(--dsw-alias-bg-mask-1,color-mix(in srgb,var(--dsw-alias-label-primary) 28%,transparent));backdrop-filter:var(--dsw-mask-blur,none)}
      .sd-dialog header{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:14px 16px 0}.sd-dialog h2{margin:0;font-size:16px;font-weight:600}
      .sd-dialog .sd-x{font:inherit;font-size:18px;line-height:1;color:var(--dsw-alias-label-secondary);background:transparent;border:0;border-radius:var(--dsw-radius-xs,4px);padding:4px 8px;cursor:pointer}
      .sd-dialog .sd-x:hover{background:var(--dsw-alias-interactive-bg-hover,var(--dsw-alias-bg-layer-2));color:var(--dsw-alias-label-primary)}
      .sd-dialog .sd-body{padding:8px 16px 16px}.sd-dialog p{margin:6px 0}.sd-dialog .sd-hint{color:var(--dsw-alias-label-secondary);font-size:13px}
      .sd-dialog .sd-err{color:var(--dsw-alias-state-error-primary)}
      .sd-request{padding:8px 10px;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-sm,8px);margin:4px 0 10px}
      .sd-request pre{margin:0;max-height:200px;overflow:auto;white-space:pre-wrap;overflow-wrap:anywhere;font:12px/1.45 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;color:var(--dsw-alias-label-primary)}
      .sd-dialog form{display:grid;gap:8px;margin-top:8px}.sd-dialog .sd-field{display:grid;gap:6px;margin-top:4px}
      .sd-dialog .sd-field label{display:grid;gap:6px;font-size:13px;color:var(--dsw-alias-label-secondary)}
      .sd-dialog input[type=password]{box-sizing:border-box;width:100%;font:inherit;font-size:15px;color:inherit;padding:8px 10px;min-width:0;background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-sm,8px)}
      .sd-dialog input[aria-busy=true]{opacity:.7}
      .sd-scopes{display:grid;gap:4px;margin:6px 0;padding:0;border:0}.sd-scopes legend{padding:0}.sd-scopes label{display:flex;align-items:flex-start;gap:8px;padding:6px 8px;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-sm,8px);cursor:pointer;color:var(--dsw-alias-label-primary);font-size:14px}
      .sd-scopes label:has(input:checked){border-color:var(--dsw-alias-state-business-primary,var(--dsw-alias-brand-primary));background:color-mix(in srgb,var(--dsw-alias-state-business-primary,var(--dsw-alias-brand-primary)) 8%,transparent)}
      .sd-scopes input{margin-top:4px;accent-color:var(--dsw-alias-state-business-primary,var(--dsw-alias-brand-primary))}.sd-scopes small{display:block;color:var(--dsw-alias-label-secondary);font-size:12px}
      .sd-actions{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin-top:12px}
      .sd-btn{font:inherit;font-weight:500;padding:6px 12px;min-height:34px;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-sm,8px);background:var(--dsw-alias-bg-layer-1);color:inherit;cursor:pointer}
      .sd-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,var(--dsw-alias-bg-layer-2))}
      .sd-btn:disabled{opacity:.55;cursor:default}
      .sd-btn-primary{background:var(--dsw-alias-brand-primary);border-color:var(--dsw-alias-brand-primary);color:var(--dsw-alias-bg-base)}
      .sd-btn-primary:hover:not(:disabled){background:var(--dsw-alias-button-primary-hover,var(--dsw-alias-brand-primary))}
      .sd-btn-danger{color:var(--dsw-alias-state-error-primary)}
    `;
    const Bolt = () => h('svg', { viewBox: '0 0 24 24', fill: 'currentColor', 'aria-hidden': true }, h('path', { d: 'M13.5 2 4.5 13.5H11L9.8 22l9.7-12H14l-.5-8Z' }));

    // Native <dialog>: top layer, Esc through onCancel, focus returns to whatever
    // was focused before it opened. After showModal the first focusable would be
    // the close button, so focus explicitly: the marked field, else the primary action.
    function Dialog({ t, title, onClose, children }) {
      const ref = useRef(null), previous = useRef(null);
      useLayoutEffect(() => {
        const d = ref.current; previous.current = document.activeElement; d.showModal();
        (d.querySelector('[data-autofocus]') ?? d.querySelector('.sd-btn-primary') ?? d.querySelector('button'))?.focus();
        return () => {
          if (d.open) d.close();
          const p = previous.current;
          if (p && p.isConnected && typeof p.focus === 'function' && !p.disabled) p.focus(); else document.getElementById(TRIGGER)?.focus();
        };
      }, []);
      return h('dialog', { ref, className: 'sd-dialog', 'aria-labelledby': 'sd-title', onCancel: e => { e.preventDefault(); onClose(); } },
        h('header', null, h('h2', { id: 'sd-title' }, title), h('button', { type: 'button', className: 'sd-x', onClick: onClose, 'aria-label': t('close') }, '×')),
        h('div', { className: 'sd-body' }, children));
    }
    // Password field that stays focused across submissions: readOnly while busy
    // (disabling would drop focus), and re-focused after an error or a lockout.
    function Password({ label, hint, value, onChange, busy, locked, inputRef }) {
      const ref = inputRef ?? useRef(null);
      useEffect(() => { if (!busy && !locked && ref.current) ref.current.focus(); }, [busy, locked]);
      return h('div', { className: 'sd-field' }, h('label', null, label, h('input', { ref, type: 'password', value, autoComplete: 'current-password', required: true, readOnly: busy, disabled: locked, 'aria-busy': busy, 'data-autofocus': '', onChange: e => onChange(e.target.value) })), hint && h('p', { className: 'sd-hint' }, hint));
    }
    const Error = ({ children }) => children ? h('p', { role: 'alert', className: 'sd-err' }, children) : null;
    // Lock countdown: plain text, not a live region, so it is not announced every second.
    const Countdown = ({ t, ms }) => ms > 0 ? h('p', { className: 'sd-hint', 'aria-live': 'off' }, fmt(t, 'locked', { s: secs(ms) })) : null;
    // Radio group for the scope: this one command (pending request only), each duration, or the session.
    function Scopes({ t, durations, value, onChange, withOnce, disabled }) {
      const option = (key, label, hint) => h('label', null, h('input', { type: 'radio', name: 'sd-scope', value: String(key), checked: value === key, disabled, onChange: () => onChange(key) }),
        h('span', null, label, hint && h('small', null, hint)));
      return h('fieldset', { className: 'sd-scopes', disabled }, h('legend', { className: 'sd-hint' }, t('scopeLabel')),
        withOnce && option(ONCE, t('scopeOnce'), t('scopeOnceHint')),
        ...durations.map(m => option(m, fmt(t, 'scopeMinutes', { m }))),
        option(SESSION, t('scopeSession'), t('scopeSessionHint')));
    }
    // The dialog that appears when the agent asks for root.
    function Authorize({ t, rpc, ui, sessionId, requestId }) {
      const [status, setStatus] = useState(undefined), [scope, setScope] = useState(ONCE), [pw, setPw] = useState(''), [busy, setBusy] = useState(false), [error, setError] = useState(null), [attempt, retry] = useState(0);
      const inputRef = useRef(null);
      useEffect(() => { const c = new AbortController(); setStatus(undefined); void readStatus(rpc, sessionId, c.signal).then(s => { if (!c.signal.aborted) setStatus(s); }); return () => c.abort(); }, [sessionId, attempt]);
      const pending = status?.pending && status.pending.id === requestId ? status.pending : null;
      const locked = lockLeft(status, Date.now()) > 0;
      const now = useNow(locked || !!pending);
      const expiresLeft = pending?.expiresAt ? pending.expiresAt - now : null;
      const wait = lockLeft(status, now);
      const submit = async e => {
        e.preventDefault(); if (busy || !pending) return; setBusy(true); setError(null);
        try { await call(rpc, 'arm', { sessionId, input: { id: pending.id, password: pw, minutes: scope } }); ui.close(); }
        catch (err) { setError(messageFor(t, err)); setPw(''); if (reread(err)) retry(n => n + 1); }
        finally { setBusy(false); }
      };
      const reject = async () => {
        if (busy || !pending) return; setBusy(true);
        try { await call(rpc, 'reject', { sessionId, input: { id: pending.id } }); ui.close(); }
        catch (err) { setError(messageFor(t, err)); if (reread(err)) retry(n => n + 1); }
        finally { setBusy(false); }
      };
      return h(Dialog, { t, title: t('requestTitle'), onClose: ui.dismiss },
        status === false ? h('p', { role: 'alert', className: 'sd-err' }, t('unavailable'))
          : !status ? h('p', { role: 'status', className: 'sd-hint' }, '…')
          : !pending ? h(Fragment, null, h('p', { role: 'status', className: 'sd-hint' }, t('stale')), h('div', { className: 'sd-actions' }, h('button', { type: 'button', className: 'sd-btn', onClick: ui.close }, t('close'))))
          : h(Fragment, null,
            h('div', { className: 'sd-request' }, h('pre', null, '$ ', pending.command)),
            expiresLeft !== null && h('p', { className: 'sd-hint', 'aria-live': 'off' }, fmt(t, 'expires', { time: clock(expiresLeft) })),
            h('form', { onSubmit: submit },
              h(Scopes, { t, durations: status.durations ?? [], value: scope, onChange: setScope, withOnce: true, disabled: busy }),
              h(Password, { label: t('password'), hint: t('passwordHint'), value: pw, onChange: setPw, busy, locked: wait > 0, inputRef }),
              h(Countdown, { t, ms: wait }),
              h(Error, null, error),
              h('div', { className: 'sd-actions' },
                h('button', { type: 'button', className: 'sd-btn', onClick: reject, disabled: busy }, t('reject')),
                h('button', { type: 'submit', className: 'sd-btn sd-btn-primary', disabled: busy || wait > 0 || !pw }, t('authorize'))))));
    }

    // Arming on the user's own initiative, with no request waiting.
    function Manual({ t, rpc, ui, sessionId }) {
      const [status, setStatus] = useState(undefined), [scope, setScope] = useState(null), [pw, setPw] = useState(''), [busy, setBusy] = useState(false), [error, setError] = useState(null), [attempt, retry] = useState(0);
      const inputRef = useRef(null);
      useEffect(() => { const c = new AbortController(); setStatus(undefined); void readStatus(rpc, sessionId, c.signal).then(s => { if (!c.signal.aborted) setStatus(s); }); return () => c.abort(); }, [sessionId, attempt]);
      // Default to the shortest timed scope: the least a password can buy.
      useEffect(() => { if (status && status !== false && scope === null) setScope(status.durations?.length ? status.durations[0] : SESSION); }, [status]);
      const locked = lockLeft(status, Date.now()) > 0;
      const now = useNow(locked);
      const wait = lockLeft(status, now);
      const submit = async e => {
        e.preventDefault(); if (busy || !status) return; setBusy(true); setError(null);
        try { await call(rpc, 'arm', { sessionId, input: { password: pw, minutes: scope } }); ui.close(); }
        catch (err) { setError(messageFor(t, err)); setPw(''); if (reread(err)) retry(n => n + 1); }
        finally { setBusy(false); }
      };
      return h(Dialog, { t, title: t('manualTitle'), onClose: ui.close },
        h('p', { className: 'sd-hint' }, t('manualBody')),
        status === false ? h('p', { role: 'alert', className: 'sd-err' }, t('unavailable')) : !status ? h('p', { role: 'status', className: 'sd-hint' }, '…') : h('form', { onSubmit: submit },
          h(Scopes, { t, durations: status.durations ?? [], value: scope ?? SESSION, onChange: setScope, withOnce: false, disabled: busy }),
          h(Password, { label: t('password'), hint: t('passwordHint'), value: pw, onChange: setPw, busy, locked: wait > 0, inputRef }),
          h(Countdown, { t, ms: wait }),
          h(Error, null, error),
          h('div', { className: 'sd-actions' },
            h('button', { type: 'button', className: 'sd-btn', onClick: ui.close, disabled: busy }, t('cancel')),
            h('button', { type: 'submit', className: 'sd-btn sd-btn-primary', disabled: busy || wait > 0 || !pw }, t('manualArm')))));
    }

    function Info({ t, rpc, ui, sessionId }) {
      const [status, setStatus] = useState(undefined), [busy, setBusy] = useState(false), [error, setError] = useState(null), [attempt, retry] = useState(0);
      useEffect(() => { const c = new AbortController(); setStatus(undefined); void readStatus(rpc, sessionId, c.signal).then(s => { if (!c.signal.aborted) setStatus(s); }); return () => c.abort(); }, [sessionId, attempt]);
      const now = useNow(!!status?.until);
      const left = status?.until ? status.until - now : null;
      const disarm = async () => {
        if (busy || !status) return; setBusy(true); setError(null);
        try { await call(rpc, 'disarm', { sessionId }); ui.close(); }
        catch (err) { setError(messageFor(t, err)); if (reread(err)) retry(n => n + 1); }
        finally { setBusy(false); }
      };
      const on = !!status?.armed;
      return h(Dialog, { t, title: on ? t('infoTitle') : t('chip'), onClose: ui.close },
        status === false ? h('p', { role: 'alert', className: 'sd-err' }, t('unavailable'))
          : !status ? h('p', { role: 'status', className: 'sd-hint' }, '…')
          : h('p', null, !on ? t('stale') : left !== null && left > 0 ? fmt(t, 'infoTimed', { time: clock(left) }) : t('infoManual')),
        h(Error, null, error),
        h('div', { className: 'sd-actions' },
          on && h('button', { type: 'button', className: 'sd-btn sd-btn-danger', onClick: disarm, disabled: busy }, t('lock')),
          h('button', { type: 'button', className: on ? 'sd-btn' : 'sd-btn sd-btn-primary', onClick: ui.close, disabled: busy }, t('close'))));
    }

    // Composer chip: state indicator and a handle for the armed window. While the
    // agent runs it polls the Host, so a pending root request opens the dialog
    // within a second or two; it is mounted only for the Session on screen.
    function Chip({ t, rpc, ui, sessionId, useSession }) {
      const running = !!useSession(s => s.running);
      const [status, setStatus] = useState(undefined), [attempt, retry] = useState(0);
      const rev = useUi(ui).rev;
      useEffect(() => {
        const c = new AbortController(); let timer;
        setStatus(undefined);
        const load = async () => {
          const s = await readStatus(rpc, sessionId, c.signal);
          if (c.signal.aborted) return;
          setStatus(s);
          if (s && s !== false) ui.sync(sessionId, s.pending);
          if (running) timer = setTimeout(load, POLL_MS);
        };
        void load();
        return () => { c.abort(); clearTimeout(timer); };
      }, [sessionId, running, rev, attempt]);
      const locked = lockLeft(status, Date.now()) > 0;
      const now = useNow(locked || !!status?.until || !!status?.pending?.expiresAt);
      const left = status?.armed && status.until ? status.until - now : null;
      const shownLock = lockLeft(status, now);
      const pending = !!status?.pending;
      const pendingLeft = status?.pending?.expiresAt ? status.pending.expiresAt - now : null;
      const name = status === false ? t('chipUnavailable') : shownLock > 0 ? fmt(t, 'chipLocked', { s: secs(shownLock) }) : pending ? `${t('chipPending')} · ${fmt(t, 'expires', { time: clock(pendingLeft) })}` : status?.armed ? `${t('chipOn')} · ${left > 0 ? fmt(t, 'remaining', { time: clock(left) }) : t('untimed')}` : t('chipIdle');
      const click = () => {
        if (typeof sessionId !== 'string' || !sessionId || status === false) return;
        if (status?.pending) ui.open('authorize', sessionId, status.pending.id);
        else if (status?.armed) ui.open('info', sessionId);
        else ui.open('manual', sessionId);
      };
      const className = ['sd-chip', status?.armed && 'sd-chip-on', pending && 'sd-chip-pending'].filter(Boolean).join(' ');
      return h('button', { id: TRIGGER, type: 'button', className, title: name, 'aria-label': name, 'aria-pressed': !!status?.armed, disabled: !status, onClick: click },
        h(Bolt), h('span', null, t('chip')), left > 0 && h('small', { 'aria-live': 'off' }, clock(left)));
    }

    function Overlay({ t, rpc, ui }) {
      const s = useUi(ui);
      const open = s.dialog && typeof s.sessionId === 'string' && s.sessionId;
      const props = { t, rpc, ui, sessionId: s.sessionId };
      return h('div', { className: 'sd-root' }, h('style', null, css),
        !open ? null
          : s.dialog === 'authorize' ? h(Authorize, { key: s.key ?? s.sessionId, ...props, requestId: s.key })
          : s.dialog === 'manual' ? h(Manual, props)
          : h(Info, props));
    }

    return {
      inject: ['slots', 'locale', 'connection'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(ns, words));
        const ui = createUi(), rpc = ctx.connection.rpc;
        const injected = () => ({ rpc, ui });
        ctx.slots.inject('conversation.input.left', () => ctx.slots.register({ name: 'conversation.input.left', id: 'sudo', order: 10, locale: ns, inject: injected }, Chip));
        ctx.slots.inject('shell.overlay', () => ctx.slots.register({ name: 'shell.overlay', id: 'sudo', order: 60, locale: ns, inject: injected }, Overlay));
      },
    };
  },
});
