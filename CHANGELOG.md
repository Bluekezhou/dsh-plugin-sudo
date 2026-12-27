# Changelog

## 0.1.1 — 2026-12-27

- Requires DSH 0.4.0-rc.1. Stabilize lock duration tests using a fixed clock; authorization behavior is unchanged.
- Fix: the plugin can start again in the same process. It built its Remote decorator on every start, so the second one (after a Typert Gateway restart, or disable → enable) marked the same methods with a second reader record, failed with `Remote method "status" has conflicting invocation markers`, and stayed failed until it was restarted once more. The decorator is now built once per module load.

## 0.1.0

- `sudo` tool for the agent: a shell command runs as root through `sudo -A -k -- sh -c`, only after the user authorizes it in the DSH UI with their login password.
- Authorization dialog with the pending command and a scope: just this command, 5 minutes, 10 minutes, or the session (`durations`).
- Password verified by sudo itself (`sudo -k -S -v`), kept only in the DSH process memory, handed to sudo through a user-only askpass socket; nothing is written to disk.
- Rate-limited wrong passwords (`maxAttempts`, `lockSeconds`), a 30 s wait for the user (`waitMs`), per-command timeout (`timeoutMs`).
- Composer chip: polls while the agent runs, opens the dialog for a pending request, shows the remaining time, turns Sudo off.
