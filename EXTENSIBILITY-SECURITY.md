# Extensibility security contract

Hivemind is extended by local clients: brains and workers over MCP, HTTP or the CLI, and native Human clients such as
the macOS apps. This page states what the server enforces for them. [Local Human security](docs/local-human-security.md)
covers the Human session, Origin and WebSocket policy in detail.

## Trust boundary

**This is not a sandbox.** A malicious program running as the same OS user can read
that user's files and call local APIs. Origin/Host checks and rejection of agent
Authorization headers on Human routes are browser/credential-confusion defenses,
not authentication of arbitrary local processes. The Node HTTP transport also
requires a process-lifetime Human session before any Human route. WebSocket
upgrades require that session and an exact trusted Origin before subscribing.
The web API uses the shared session client for every Human operation; none of
these routes has an unauthenticated exemption. See
[Local Human security](docs/local-human-security.md) for bootstrap, cookie lifetime,
Vite support, restart recovery, and the remaining local-process/XSS boundaries.
Keep the listener on loopback; do not expose it through an untrusted network proxy.
Never represent this model as hostile multi-tenant execution isolation. Stronger
isolation requires a separate OS/security boundary.

## Credentials and storage

An agent token is random and only its hash is stored in SQLite. Removing an agent
replaces that hash, so the old token stops authenticating while the agent's messages
keep their author. Human responses use `Cache-Control: no-store`.

New database files and existing DB/WAL/SHM files are restricted to mode 0600 before
SQLite opens them; final-component symlinks are rejected. New data/upload directories
are mode 0700 and upload files are 0600. This does not retrofit every legacy blob's
permissions or protect against a malicious process with the same user privileges.
Never place credentials in message content, settings, links, instructions, or
commits: those are not secret-storage channels.

## Request bounds and diagnostics

| Surface | Enforced bound |
| --- | --- |
| JSON request body | 256 KiB of actual streamed UTF-8 bytes (fits a fully `\uXXXX`-escaped 20,000-unit body) |
| JSON reading | 10-second deadline, abort cleanup, no parsing before byte validation |
| File upload | 512 MiB per file, outside the JSON limit |

Deadlines and rejection release their readers, timers and listeners. Malformed JSON
diagnostics are generic, so they never echo a fragment of the body. Unexpected HTTP
failures log a fixed diagnostic without request bodies, authorization headers, URLs,
or error objects. This deliberately trades detail for confidentiality.

## Regression coverage

Run `npm run check` and `npm run test:coverage` with Node 22.13.0 and 24. All TS/TSX
tests remain discoverable; the test runtime explicitly uses the web JSX configuration
while separate server/web typechecks remain intact. Coverage thresholds and release,
package, dependency, lint, and security checks must not be lowered.
The macOS launch-script tests also require the real `zsh` executable.

The Chrome acceptance test uses the actual Vite proxy and `web/api.ts`, normal
browser security, and browser-supplied cookies/Origin. It covers cross-origin
rejection of Human writes, Human writes through the real client, concurrent restart
recovery and isolation from a second Hivemind instance. Mounted React fixtures
remain internal-router tests with a bootstrap stub; they are not mislabeled as
real-network or visual browser acceptance. CI requires its installed ChromeDriver;
local runs explicitly report a skip when a matching driver is unavailable.
