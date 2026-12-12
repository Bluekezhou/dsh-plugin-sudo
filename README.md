# dsh-plugin-sudo

Root on demand for a DSH agent. The agent gets a **`sudo` tool**; each root command must be authorized by the user in the DSH UI with their own login password, for one command, for minutes, or for the session.

## How it works

```
agent calls sudo(command="apt install -y foo")
        │
        ├─ Sudo window armed ──────────────► runs at once as root
        └─ otherwise ──► dialog on the user's screen:
                           $ apt install -y foo
                           scope: (•) just this command  ( ) 5 min  ( ) 10 min  ( ) session
                           login password [________]            [Reject] [Authorize]
                             │
                             ├─ Authorize: sudo -k -S -v checks the password → window opens → command runs as root
                             └─ Reject / timeout: the tool returns "not authorized", nothing runs
```

- The command runs through `sudo -A -k -- /bin/sh -c '<command>'`, unsandboxed (sudo cannot run inside the bash sandbox). `-k` keeps a stale sudo timestamp from ever standing in for the password.
- **Askpass**: the plugin writes a one-run askpass script containing only a window token; sudo launches it, and it fetches the password from the DSH process over a user-only Unix socket (`~/.dsh/sudo/askpass.sock`). The socket answers only while that window lives, so the moment the scope ends sudo fails. The password is held in memory only.
- **Scopes** (`durations`, default `[5, 10]` minutes): a one-shot window ends when its command ran; a timed window ends at its deadline; the session window ends on close/archive or DSH restart (it lives in memory). "关闭 Sudo" ends it at once.
- Wrong passwords are rate-limited: `maxAttempts` (5) consecutive misses lock for `lockSeconds` (60), doubling on each consecutive lock. An infrastructure failure (sudo not runnable) is reported, not charged.
- **Authorization logs**: the plugin logs the session ID and decision (scope or refusal reason), not the command, description, password or askpass token. The approval dialog still shows the full command. This does not redact DSH tool history or OS audit logs, or remove old log entries. Avoid putting secrets in command arguments.
- The agent has no way around the password: the tool only ever runs `sudo`, which only ever gets the password through the armed window.

## Requirements

- The DSH user must be allowed to run `sudo` with its login password (e.g. member of `wheel`/`sudo`); `sudo` must not require a TTY (`requiretty` off, the common default).
- Configurable `sudoPath` (default `/usr/bin/sudo`).

## Configuration

| Field | Default | Meaning |
|---|---|---|
| `durations` | `[5, 10]` | Timed scopes offered in the dialog, in minutes |
| `maxAttempts` | `5` | Consecutive wrong passwords before a temporary lock |
| `lockSeconds` | `60` | First lock length; doubles on each consecutive lock |
| `timeoutMs` | `120000` | Default timeout of a root command (killed on expiry) |
| `waitMs` | `30` | Seconds the tool waits for the user to authorize before giving up |
| `sudoPath` | `/usr/bin/sudo` | Path of the sudo binary |

## Development

```sh
npm run check   # syntax + smoke-render of every dialog + node --test test/*.test.mjs
```

`createSudo()` is the pure core (pending requests, windows, askpass answers) and is tested with a fake verifier; `startAskpass()` is the socket; `sudoTool()` is the DSH tool. Session methods of the Remote surface declare their `session` resource, so a remote peer's access is decided per session.
