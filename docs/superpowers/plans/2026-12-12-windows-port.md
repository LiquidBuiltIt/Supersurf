# Windows Port Implementation Plan (BACKLOG #107)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** SuperSurf runs on Windows x64: `npx supersurf-mcp@latest` starts, spawns the daemon, the extension connects, managed profiles launch, the Go `supersurf-server` shim relays, and `unit (windows)` covers every test file that is not POSIX-only by design.

**Architecture:** The platform seams plan (`2026-12-11-platform-seams.md`, merged at `29f5d18`) put every OS-specific call behind `shared/platform/*` (TypeScript) and `*_unix.go` files (Go), with POSIX bodies only. This epic adds the win32 bodies to those seams, plus the few Windows gaps that sit outside them (archive tools, `npx`, sandbox paths, the Chromium table row, release targets, CI, docs). The lock test `scripts/platform-boundary.test.ts` (BASELINE `{}`) forces every new `process.platform` branch into `shared/platform/` and every new Go syscall into `*_windows.go`. Where a Windows body is pure logic (TCP plus token, replace retry, daemon stop message), it is a named function that Linux CI runs in the real runtime; the platform switch only picks it.

**Tech Stack:** TypeScript (strict, CommonJS for shared/daemon/server), Node 22, Vitest, Go (stdlib only, `syscall` for `kernel32`), Bun (`supersurf` CLI), GitHub Actions `windows-latest`.

## Global Constraints

- Every feature branch is cut from `epic/windows` and its PR targets `epic/windows`. The epic merges into `main` once, by the owner only (Ships alone: no).
- Sync the epic from `main` after every `main` merge: `git switch epic/windows && git merge main` in a worktree, then push.
- POSIX behavior does not change unless a task says so and names the test that locks the new behavior. The two named exceptions: `observe` follows the log with a Node follower on every OS (Task 7), and the extension tarball is read from stdin (Task 7).
- Windows IPC is TCP loopback (`127.0.0.1`, port 0) plus a 256-bit token in the endpoint file. No named pipes.
- Windows target is x64 only: `windows-amd64`, asset `windows-x64`. No windows-arm64.
- Edge is not a Chromium candidate.
- E9 resume stays off on Windows: `canInspectProcesses()` is false there, so `procAvailable()` is false.
- `unit (windows)` stays a required check. Each PR grows `scripts/windows-allowlist.json` with the files it made green, copied from that PR's `windows-map` artifact. A file leaves the list only with a reason in the PR body.
- New OS branches go only in `shared/platform/*.ts`, `daemon/src/profiles/chrome.ts` (table rows), `shared/keychain/index.ts`, or `server/shim/*_windows.go` / `*_unix.go`. The lock test enforces it.
- `shared/` stays Node built-ins only. The Go shim stays stdlib only (`golang.org/x/sys` is not added; use `syscall.NewLazyDLL`).
- Tests that redirect the home directory set `HOME` and `USERPROFILE` together. `os.homedir()` and Go `os.UserHomeDir()` read `USERPROFILE` on Windows, so a test that sets only `HOME` touches the runner's real profile.
- Commit messages carry no `Co-Authored-By`, `Claude-Session` or any other attribution trailer.
- No `gh`. GitHub API calls use `curl` with `$GITHUB_TOKEN`.
- Every PR body goes through the `content-review` skill before the PR is opened.
- Each PR that changes shipped behavior adds one `## Unreleased` line to `CHANGELOG.md`. Docs-only and test-only PRs add none.
- Test domains: `example.com` only.

## Owner decisions already fixed (do not re-open)

| # | Decision |
|---|---|
| O1 | Windows IPC is TCP loopback plus a token file, not named pipes. |
| O2 | x64 first. arm64 later, outside this epic. |
| O3 | `unit (windows)` is required and grows through `scripts/windows-allowlist.json`. |
| O4 | Edge is not a Chromium candidate. |
| O5 | E9 resume is off on Windows (`canInspectProcesses` false). |
| O6 | Ships alone: no. Work lands on `epic/windows`; the epic merges into `main` once, by the owner. |

## Open questions

### `[decision]` (owner only)

| # | Question | Recommendation | Blocks |
|---|---|---|---|
| D1 | Do the Windows `supersurf-server.exe` binaries ship inside `supersurf-mcp` (five targets), as the four POSIX ones do since E7b? (Open on BACKLOG #107.) | **Decided 2026-12-12: no.** Each install gets only its own binary: one npm package per target (`supersurf-mcp-<linux\|darwin\|win32>-<x64\|arm64>`, `os`/`cpu` set), listed as `optionalDependencies` of `supersurf-mcp`, so npm installs only the match. Replaces the E7b bundle for all five targets; `findShimBinary` resolves the platform package. Names checked free on npm 2026-12-12. | Tasks 5a, 5 |
| D2 | Does the epic ship a PowerShell installer (`install.ps1`), or only documented `npx` setup plus the `supersurf-windows-x64.exe` release asset? | **Decided 2026-12-12: no installer.** Users install through npm/`npx` as on every other OS; docs give that plus the release asset. | Task 12 |
| D3 | Public platform wording in `ETHOS.md` (then README, `docs/llms.txt`, `docs/index.html`) at the epic merge. | **Decided 2026-12-12:** "macOS, Linux and Windows x64 (preview)". Drop "preview" after a release with no Windows-only bug reports. | Task 12 |

### `[factual]` (an agent or a Windows run answers these)

| # | Question | Who answers | Where it bites |
|---|---|---|---|
| F1 | Does `fs.renameSync` on Windows overwrite an existing `dst` (libuv `MoveFileExW` with `MOVEFILE_REPLACE_EXISTING`) [training data], and which codes does a sharing violation give (`EPERM`, `EBUSY`, `EACCES`)? | Task 3 real-runtime test on `windows-latest`. | `replaceFile`, hand-off renames, log rotation. |
| F2 | Does a daemon spawned `detached: true` by the Node server survive when the MCP host (Claude Code, Cursor) closes its Job Object? | Owner trial on a real Windows machine (CI cannot model the host's job). | Daemon lifetime; epic merge gate. |
| F3 | Does Go `CREATE_BREAKAWAY_FROM_JOB` fail with access denied under a job without `JOB_OBJECT_LIMIT_BREAKAWAY_OK`, so the retry without it is needed? | Task 4 unit test with a job created by the test (Windows only). | Shim `ensure` spawn. |
| F4 | Does the sandboxed playbook child (`env: {}`) start on Windows without `SystemRoot`, and does Node accept `--allow-fs-read=<C:\...>` paths as `permissionFlagsFor` builds them? | Task 8 real-runtime test (`security-playbook-e2e.test.ts` on Windows). | Playbook runs. |
| F5 | Does `bun build --compile --target=bun-windows-x64 --outfile X` write `X.exe` or `X`? | Task 5, one local `bun build` run. | Release asset name. |
| F6 | `tasklist /FI "PID eq <n>" /FO CSV /NH` output shape (quoted image name first; "INFO: No tasks..." when absent) [training data]. | Task 2 Windows test. | `pidRunsImage`. |
| F7 | Is `os.tmpdir()` on `windows-latest` inside `%USERPROFILE%` (so a throwaway home there inherits the profile ACL)? | Task 1 ACL test asserts it and fails loudly if not. | Token file ACL test. |
| F8 | Does branded Google Chrome still honor `--load-extension`? The CI comment says branded Chrome drops it. If so, managed profiles on branded Chrome are broken on every OS, not only Windows. | One run of `smoke.register` with branded Chrome on each OS. File a separate BACKLOG item; not an epic blocker. | Which binary a managed profile should use. |
| F9 | Where does a Windows Node install put `npx-cli.js` (`<node dir>\node_modules\npm\bin\npx-cli.js`) [training data], and does Claude Code on Windows need `cmd /c npx ...` in `claude mcp add` [training data]? | Task 9 Windows test; Task 12 owner trial. | CLI shell-out; docs. |
| F10 | Does any daemon package source tree hold a relative symlink that the Go `install` copies with `os.Symlink` (needs Developer Mode or admin on Windows)? | Task 4: run `ensure --install` against the built `daemon/` on `windows-latest`. | `versions/<v>/` install. |
| F11 | How long does a TCP connect to a closed loopback port take to fail on Windows (SYN retries before `ECONNREFUSED`) [training data: about 1-2 s]? | Task 1 Windows test measures it. | `isEndpointLive` 1 s timeout. The pid field in the endpoint file (Task 1) removes the dependency for crashed daemons. |

## What stays POSIX-only (by design)

| Item | Why | Windows behavior |
|---|---|---|
| E9 resume across the hand-off (`daemon/src/resume*.ts`) | Owner decision O5. Needs `/proc` argv to guard pid reuse. | `procAvailable()` false: no snapshot, hand-off ends shim sessions as on macOS. |
| `resume.test.ts`, `resume-e2e.test.ts`, `resume-successor.test.ts` E2E rows | Test E9 itself. | Not allow-listed; reason "E9 is Linux only". |
| `relay-e2e.test.ts` | Asserts `/proc/<pid>/exe` changes on `execve`. Windows has no `execve`; the relay runs the shim as a child. | Not allow-listed; `relay-gate.test.ts` covers the child path. |
| OS keychain (`shared/keychain`, `supersurf creds`) | `creds` is unrouted in the dispatcher. No Windows backend is planned. | `getKeychainBackend('win32')` keeps throwing `KeychainNotAvailableError`. `keychain.test.ts` stays off the list with that reason. |
| `docs/install.sh` | POSIX sh by design (decision D2). | Docs give `npx` setup and the `.exe` asset. |
| Dev npm scripts (`rm -rf`, `chmod +x`, `$(...)`) | Contributor tooling, not shipped. | Windows contributors use Git Bash (CI sets `defaults.run.shell: bash`). `build.shim` gains `$(go env GOEXE)` only. |
| `unshare -rn` full-suite recipe | Linux namespaces. | Windows runners have a free 5555. |
| `mem_test.go` | Reads `/proc/<pid>/status`. | Already skips without `/proc`. |
| `install_test.go` FIFO case | `syscall.Mkfifo`. | Moves to `install_unix_test.go` (Task 4). |
| `isZombie`, `processArgv` | No Windows equivalent needed: Windows has no zombies, and argv is only used by E9. | Already return `false` / `null` when `/proc` is missing; Task 2 locks that on Windows. |
| Snap detection (`isSnapBinary`) | Linux only. | Returns false (path never starts with `/snap/`). |
| windows-arm64 | Owner decision O2. | `hostTarget()` is null, so `findShimBinary` finds no shim and the Node server runs (`server.legacy` path). Not tested. |

## Findings that shape this plan

| # | Finding | Consequence |
|---|---|---|
| G1 | About 7 call sites treat `fs.existsSync(sockPath())` as "daemon up" (`server/src/daemon-spawn.ts:52,118,134,216`, `cli/src/daemon-spawn.ts:29,103`, `daemon/src/pidfile.ts:73`). | Keep the file name `daemon.sock` for the Windows endpoint file and write it only after `listen` succeeds. The existence check keeps its exact meaning, so none of these sites change. |
| G2 | On Windows `process.kill(pid, 'SIGTERM')` is `TerminateProcess`: no handler runs, so the daemon never runs `shutdown()` (no shim stop, no Chromium kill, no file cleanup). | Add `hasGracefulSignal()` and a pre-handshake `daemon_stop` message (Task 2). Stop callers send it when there is no graceful signal. |
| G3 | `coldStartSweep` / orphan kill (`daemon/src/main.ts:342`, `registry.ts:156`) kill logged pids with no identity check. Windows reuses pids quickly. | Add `pidRunsImage(pid, exe)`: `null` on POSIX (callers unchanged), a `tasklist` image-name check on win32 (Task 2). |
| G4 | `execFileSync('tar', ['xzf', tarballPath, ...])` breaks under GNU tar from Git Bash, which reads `C:` as a remote host. | Feed the tarball on stdin (`tar xzf -`, `cwd: stagingDir`), and on win32 call `%SystemRoot%\System32\tar.exe` (bsdtar) explicitly (Task 7). |
| G5 | `sandboxPath` uses a case-sensitive `startsWith` (`engine/src/tools/lib/sandbox.ts:41`). On Windows `C:\Users\A` and `c:\users\a` are the same folder. | Use `path.relative(home, resolved)` and reject `..` or an absolute result (Task 8). Correct on every OS. |
| G6 | Go `scrubbedEnv` compares names case-sensitively and keeps no `SystemRoot`, `USERPROFILE`, `TEMP`, `APPDATA`, `PATHEXT`. A Node daemon started without `SystemRoot` fails socket and crypto init [training data]. | Move the keep-list into `env_unix.go` / `env_windows.go`; the Windows list compares with `strings.EqualFold` (Task 4). |
| G7 | Node 22 refuses to spawn a `.cmd` file without `shell: true` (CVE-2024-27980 fix) [training data]. `npx` on Windows is `npx.cmd`. | `cli/src/shell-out.ts` and `cli/src/daemon-spawn.ts` run `node <npx-cli.js>` on win32 through a platform helper; no `shell: true`, so forwarded user args are never parsed by `cmd.exe` (Task 9). |
| G8 | `zip -j -q` in `cli/src/export.ts:53` does not exist on Windows. GNU tar cannot write zip; Windows bsdtar can (`tar.exe -a -cf out.zip`). | `zipFiles` in a new `shared/platform/archive.ts` (Task 9). |
| G9 | The token file needs a private ACL. Windows ignores `mode: 0o600`. The default ACL of `%USERPROFILE%` grants the user, `SYSTEM` and `Administrators` only [training data]. | Rely on the inherited profile ACL, and prove it with an `icacls` real-runtime test (Task 1). Same trust level as a 0600 socket: other local users are kept out; the same user and admins are not. |
| G10 | On Windows a directory cannot be renamed while a process holds a file in it. The managed Chromium holds the unpacked extension and the profile dir. | Extension refresh (`extension-source.ts:186-190`) keeps the old dir and logs when the swap fails with `EPERM`/`EBUSY`; the new version applies on the next start with no browser running. Profile rename (`registry.ts:198`) maps `EPERM` to "close the profile's browser first" (Task 7). |
| G11 | `release-assets.test.ts` locks `TARGETS` equal across `shared/platform/targets.ts`, `cli/build.ts` and `scripts/publish.ts`. | Adding the Windows row to `TARGETS` forces the Bun target and the release asset in the same PR (Task 5). |
| G12 | CI triggers on every `pull_request`, so PRs into `epic/windows` run all jobs. Branch protection covers `main` only. | The lifecycle (L5) still waits for the 9 gated runs before merging into the epic. |

## Widened signatures (new or changed exports)

```ts
// shared/platform/targets.ts
export interface Target { goos: string; goarch: string; nodePlatform: string; nodeArch: string; asset: string; exe: '' | '.exe' }
export function shimFileName(): string;            // 'supersurf-server' + hostTarget()?.exe ?? ''

// shared/platform/endpoint.ts (exports kept; win32 bodies added)
export interface EndpointFile { port: number; token: string; pid: number }
export function readEndpointFile(file: string): EndpointFile | null;
export function connectTcpEndpoint(file: string): net.Socket;           // any OS; used on win32
export function listenTcpEndpoint(file: string, onConnection: (s: net.Socket) => void): { server: net.Server; listening: Promise<Error | null> };
export function isTcpEndpointLive(file: string): Promise<boolean>;

// shared/platform/process.ts
export function hasGracefulSignal(): boolean;                          // POSIX true, win32 false
export function pidRunsImage(pid: number, exe: string): boolean | null; // POSIX null (unknown), win32 tasklist check
export function npxCommand(): { cmd: string; pre: string[] };           // POSIX { 'npx', [] }, win32 { node, [npx-cli.js] }

// shared/platform/fs.ts
export function replaceFileWith(rename: (a: string, b: string) => void, src: string, dst: string, sleep?: (ms: number) => void): void;

// shared/platform/archive.ts (new)
export function extractTarGz(tarball: string, intoDir: string): void;
export function zipFiles(outPath: string, files: string[]): void;

// shared/daemon-ipc (new helper)
export function sendDaemonStop(sock?: string): Promise<boolean>;        // true once the daemon acked `daemon_stopping`
```

```go
// server/shim (per-OS files)
func tryLock(f *os.File) (bool, error)                          // lock_windows.go: LockFileEx
func detach(cmd *exec.Cmd)                                      // proc_windows.go: creation flags
func dialEndpoint(path string, timeout time.Duration) (net.Conn, error) // endpoint_windows.go: TCP plus auth line
func keepEnv(name string) bool                                  // env_unix.go / env_windows.go
func linkOrCopy(l, t, p string) error                          // link_unix.go: os.Symlink(l, t); link_windows.go: copy. p is the link's own path: the Windows copy needs it to resolve l.
```

## File Structure

| Path | Status | PR | Responsibility |
|---|---|---|---|
| `shared/platform/endpoint.ts` | modify | 1 | TCP plus token bodies, win32 switch, pid in endpoint file |
| `shared/tests/platform-endpoint-tcp.test.ts` | create | 1 | TCP plus token on Linux, real sockets |
| `shared/tests/platform-endpoint-acl.test.ts` | create | 1 | `icacls` check, win32 only |
| `shared/platform/process.ts` | modify | 2, 9 | win32 `stopProcess`, `hasGracefulSignal`, `pidRunsImage`, `npxCommand` |
| `shared/daemon-ipc/stop.ts` | create | 2 | `sendDaemonStop` |
| `daemon/src/ipc.ts` | modify | 2 | pre-handshake `daemon_stop` |
| `daemon/src/main.ts` | modify | 2 | wire `daemon_stop` to `onSignal`; `windowsHide`; `pidRunsImage` guard |
| `daemon/src/cli-commands.ts` | modify | 2, 7 | stop via `daemon_stop`; Node log follower |
| `server/src/daemon-spawn.ts` | modify | 2 | stop via `daemon_stop`; `windowsHide` |
| `server/src/cli.ts` | modify | 2 | `windowsHide` on the debug child |
| `shared/platform/fs.ts` | modify | 3 | win32 retry loop |
| `server/shim/lock_windows.go`, `proc_windows.go`, `endpoint_windows.go`, `env_unix.go`, `env_windows.go`, `link_unix.go`, `link_windows.go` | create | 4 | Go Windows bodies |
| `server/shim/env.go`, `ensure.go` | modify | 4 | use `keepEnv`, `linkOrCopy` |
| `server/shim/helpers_test.go`, `install_test.go` | modify | 4 | portable fake daemon; FIFO case moves |
| `server/shim/helpers_unix_test.go`, `helpers_windows_test.go`, `install_unix_test.go`, `lock_windows_test.go`, `proc_windows_test.go` | create | 4 | per-OS test helpers |
| `shared/platform/targets.ts`, `shared/relay.ts`, `scripts/platform-packages.ts`, `scripts/publish*.ts`, `scripts/version.bump.ts`, `server/package.json` | create/modify | 5a | per-platform packages, `findShimBinary` resolves them, publish step |
| `shared/platform/targets.ts`, `shared/relay.ts`, `shared/dev-source.ts` | modify | 5 | Windows row, `.exe` name |
| `scripts/shim-build.ts`, `scripts/publish.ts`, `cli/build.ts`, `package.json`, `server/package.json`, `daemon/package.json` | modify | 5 | release build, `os` field |
| `daemon/src/profiles/chrome.ts` | modify | 6 | win32 `CHROMIUM_LOOKUP` row, `where` first line |
| `shared/platform/archive.ts` | create | 7, 9 | tar extract, zip create |
| `daemon/src/profiles/extension-source.ts`, `daemon/src/profiles/registry.ts` | modify | 7 | stdin extract, busy-dir handling |
| `engine/src/tools/lib/sandbox.ts`, `engine/src/security/sandbox/host.ts` | modify | 8 | `path.relative` jail; child env |
| `cli/src/shell-out.ts`, `cli/src/daemon-spawn.ts`, `cli/src/export.ts` | modify | 9 | `npxCommand`, `zipFiles` |
| `daemon/tests/helpers/*.ts`, `server/tests/helpers/*.ts`, test files that set `HOME` | modify | 10 | set `USERPROFILE` with `HOME` |
| `scripts/windows-allowlist.json` | modify | every PR | allow-list growth |
| `.github/workflows/ci.yml`, `scripts/test-chain.test.ts`, `scripts/publish-ci.test.ts` | modify | 4, 11 | Go on Windows, no build tolerance, `smoke (windows)` |
| `ETHOS.md`, `README.md`, `docs/llms.txt`, `docs/index.html`, `server/README.md`, `.claude/rules/*.md`, `CLAUDE.md` | modify | 12 | docs and claims |

## PR lifecycle (every task below follows it)

- [ ] **L1: Worktree off the epic.** From the `main` checkout, on a clean tree:

```bash
cd /home/claudebox/Projects/Github/supersurf
git status --short                      # must print nothing
git fetch origin epic/windows
git worktree add .worktrees/win-<name> -b feat/win-<name> origin/epic/windows
cd .worktrees/win-<name>
npm ci && npm run build
```

- [ ] **L2: Work.** Do the task steps inside the worktree, test first. Commit per step as the task says.

- [ ] **L3: Full local suite.** Port 5555 must be free, so run it in a private network namespace (agents need `dangerouslyDisableSandbox: true`):

```bash
unshare -rn sh -c "ip link set lo up; exec unshare --user --map-user=$(id -u) --map-group=$(id -g) npm test"
```

Expected: every suite and every smoke passes on Linux. POSIX behavior is unchanged.

- [ ] **L4: Push and open the PR into the epic.** Run the `content-review` skill on the PR body first. Then:

```bash
git push -u origin feat/win-<name>
curl -sS -X POST -H "Authorization: Bearer $GITHUB_TOKEN" -H "Accept: application/vnd.github+json" \
  https://api.github.com/repos/LiquidBuiltIt/Supersurf/pulls \
  -d "$(jq -n --arg t "<title>" --arg h "feat/win-<name>" --rawfile b "$TMPDIR/pr-body.md" '{title:$t, head:$h, base:"epic/windows", body:$b}')" | jq -r .html_url
```

- [ ] **L5: CI and allow-list growth.** Wait until the 8 `unit (...)` runs and `unit (windows)` are green. Download the `windows-map` artifact. Add to `scripts/windows-allowlist.json` every file in `allowlist-candidate.json` that this PR's "Allow-list growth" names (and any other newly green file). Push that as a separate commit (`Windows allow-list: add <files>`), wait for `unit (windows)` again. A file this PR touched must not move from passing to failing in `failing.txt`.

- [ ] **L6: Merge and sync.** Merge the PR into `epic/windows` on GitHub. Then:

```bash
cd /home/claudebox/Projects/Github/supersurf
git worktree remove .worktrees/win-<name>
git branch -D feat/win-<name>
```

- [ ] **L7: BACKLOG.** Add one line under BACKLOG #107 (in the `main` checkout's gitignored `BACKLOG.md`): `PR <n> merged into epic/windows — <date>, <sha>`. #107 gets `**Status:** DONE` only when the owner merges the epic into `main`.

---

## Task 1: Endpoint on Windows — TCP loopback plus token (size L)

**Goal:** `connectEndpoint`, `listenEndpoint`, `isEndpointLive`, `endpointId`, `sameEndpoint`, `endpointNode` work on win32 with no change to any caller.

**Design.**

- Endpoint file path stays `~/.supersurf/daemon.sock` (and `daemon.sock.next` for the hand-off successor). On win32 it is a JSON file: `{"port":N,"token":"<64 hex>","pid":<daemon pid>}`.
- `listenTcpEndpoint(file, onConnection)`:
  1. `net.createServer` with a per-connection auth step, then `listen({ host: '127.0.0.1', port: 0 })`.
  2. Token: `crypto.randomBytes(32).toString('hex')`.
  3. Write the JSON to `<file>.tmp-<pid>` with flag `wx`, then `replaceFile(tmp, file)`. The file exists only after `listen` succeeds, so `fs.existsSync(file)` keeps its POSIX meaning (G1).
  4. `listening` resolves `null`, or the write error.
  5. Auth: read the first line (cap 256 bytes, 5 s timeout). It must parse as `{"type":"endpoint_auth","token":<hex>}` and match with `crypto.timingSafeEqual` on equal-length buffers. On success: remove the auth listeners, `socket.unshift(rest)`, then `onConnection(socket)`. On any failure: `socket.destroy()`. Nothing is written back, so the line protocol after auth is byte-for-byte the POSIX one.
- `connectTcpEndpoint(file)`:
  - Read the file. If it is missing or malformed, return `new net.Socket()` and destroy it on `nextTick` with an `ENOENT`-coded error (never throws, as today).
  - Otherwise `net.createConnection({ host: '127.0.0.1', port })` and **write the auth line at once**. Node queues writes made before `connect`, so the auth line is first even when a caller writes before `connect` fires.
- `isTcpEndpointLive(file)`:
  - Missing file: `false`.
  - The file's `pid` is not alive (`process.kill(pid, 0)` fails): `false` at once. This avoids the slow `ECONNREFUSED` (F11) for a crashed daemon.
  - Otherwise connect, send `{"type":"daemon_status"}` after the auth line. Live = a reply line that parses with `type: 'daemon_status'`. `error` or `close` before a reply: `false`. Timeout 1 s: `true` (same rule as POSIX: a wrong "live" is harmless).
- Identity on win32: `endpointId(file)` = `{ node: token, ctimeMs: 0 }` (throws when missing, as `lstat` does). `endpointNode(file)` = the token or `null`. `sameEndpoint` is unchanged.
- The public functions switch on `process.platform === 'win32'` at call time. POSIX bodies are not edited.

**Files:** `shared/platform/endpoint.ts`, `shared/index.ts` (export the new names), `shared/tests/platform-endpoint-tcp.test.ts` (new), `shared/tests/platform-endpoint-acl.test.ts` (new), `CHANGELOG.md`.

- [ ] **Step 1: Write the failing TCP tests (Linux, real sockets).** In `platform-endpoint-tcp.test.ts`, use a temp dir for `file`:

| Case | Assert |
|---|---|
| listen then connect | `listening` resolves `null`; the file parses with `port` > 0, a 64-hex `token`, `pid === process.pid`. A line written by the client before `connect` reaches `onConnection` intact. |
| bytes after the auth line in the same packet | Client writes auth line plus `{"a":1}\n` in one `write`; the server's data handler sees `{"a":1}\n` (`unshift` works). |
| wrong token | Raw `net.connect` to the port, send a wrong token line: the socket closes; `onConnection` is never called. |
| no auth line in 5 s | Raw connect, send nothing: closed after the timeout (fake timers or a 5 s test). |
| over-long first line | 300 bytes with no newline: closed. |
| missing file | `connectTcpEndpoint` returns a socket that emits `error` with `code === 'ENOENT'` and does not throw. |
| live | `isTcpEndpointLive` true against a server that answers `daemon_status`. |
| dead pid | File names a pid that does not exist (spawn `node -e 0`, wait for exit, use its pid): false in under 100 ms. |
| port taken by a stranger | File names this process's pid and a port held by a plain server that closes on data: false. |
| silent stranger | Plain server that never answers: true after about 1 s. |
| identity | `endpointId` gives `{ node: token, ctimeMs: 0 }`; two listens give different ids; `endpointNode` of a missing file is null. |

Run `cd shared && npx vitest run tests/platform-endpoint-tcp.test.ts`. Expected: FAIL (exports missing).

- [ ] **Step 2: Implement** `readEndpointFile`, `listenTcpEndpoint`, `connectTcpEndpoint`, `isTcpEndpointLive`, and the win32 branches of `endpointId` / `endpointNode` / the three public functions. Re-run. Expected: PASS.

- [ ] **Step 3: Prove the tests can fail.** Make the auth check always pass; the wrong-token case must go red. Restore.

- [ ] **Step 4: ACL test (win32 only, `describe.skipIf(process.platform !== 'win32')`).**
  1. Assert `os.tmpdir()` is inside the real `USERPROFILE` (F7). Fail with a message, do not skip, when it is not.
  2. Make a throwaway home under `os.tmpdir()`, `listenTcpEndpoint` there, then run `icacls <file>`.
  3. Assert the output has no `Everyone`, `BUILTIN\Users` or `NT AUTHORITY\Authenticated Users` entry, and does have the current user.

- [ ] **Step 5: Windows real-runtime row for F11.** In the TCP test, on win32 only, time a connect to a closed port and log it. Do not assert on it; the result goes in the PR body.

- [ ] **Step 6: Run the existing endpoint users on Linux.** `npm run test.shared && npm run test.daemon` (in the namespace from L3). Expected: no change.

- [ ] **Step 7: Commit.**

```bash
git add shared/platform/endpoint.ts shared/index.ts shared/tests/platform-endpoint-tcp.test.ts shared/tests/platform-endpoint-acl.test.ts CHANGELOG.md
git commit -m "Windows endpoint: TCP loopback plus token file behind the endpoint seam"
```

**Allow-list growth:** `shared/tests/platform-endpoint.test.ts`, `platform-endpoint-tcp.test.ts`, `platform-endpoint-acl.test.ts`, `daemon-paths.test.ts`, `daemon-ipc.client.test.ts`; `daemon/tests/pidfile.test.ts`, `ipc.test.ts`; `server/tests/daemon-status-query.test.ts` — each only if green in the map. `ipc.test.ts` may need Task 10's `USERPROFILE` fix; if so, it moves to Task 10 with that reason.

**Done when:** the TCP suite passes on Linux and Windows, the ACL test passes on Windows, `ipc.test.ts` and `pidfile.test.ts` pass on Linux unchanged, and the lock test is green.

---

## Task 2: Process control on Windows — stop, tree kill, `daemon_stop`, pid identity (size L)

**Goal:** `stopProcess` kills a process tree on Windows; stopping the daemon on Windows runs its full `shutdown()`; orphan sweeps never kill a reused pid on Windows.

**Design.**

- win32 `stopProcess(pid, { force, tree })`:
  - `tree`: `execFileSync('taskkill', ['/PID', String(pid), '/T', ...(force ? ['/F'] : [])], { stdio: 'ignore', windowsHide: true })`. Exit code 128 ("not found") is rethrown as an `Error` with `code: 'ESRCH'`, so callers that catch keep working.
  - Not `tree`: `process.kill(pid)` (always a hard kill on Windows).
  - A non-forced `taskkill /T` sends `WM_CLOSE`. A windowless process ignores it; every caller already follows with `force` after a wait.
- `hasGracefulSignal()`: `process.platform !== 'win32'`.
- `daemon_stop`:
  - `daemon/src/ipc.ts`: a pre-handshake `{"type":"daemon_stop"}` line replies `{"type":"daemon_stopping"}`, ends the socket, and calls a new `onStop` hook.
  - `daemon/src/main.ts`: wire it to `onSignal('daemon_stop')`. Same rules as SIGTERM: ignored after a hand-off commit, aborts and rolls back during a hand-off.
  - It is handled on every OS, so Linux tests cover it. POSIX callers keep sending SIGTERM.
- `sendDaemonStop(sock = sockPath())` in `shared/daemon-ipc/stop.ts`: connect, write the line, resolve `true` on `daemon_stopping`, `false` on error, close or a 3 s timeout.
- Stop callers (`daemon/src/cli-commands.ts:262`, `server/src/daemon-spawn.ts:83`): when `!hasGracefulSignal()`, call `sendDaemonStop()` in place of `stopProcess(pid)`. The 5 s wait and the `force` fallback stay.
- `pidRunsImage(pid, exe)`:
  - POSIX: `null` (unknown; callers act as today).
  - win32: run `tasklist /FI "PID eq <pid>" /FO CSV /NH` (`windowsHide`). Compare the first CSV field with `path.basename(exe)`, case-insensitive. No row: `false`. Tool failure: `null`.
  - Wire it into the logged-pid kills: `main.ts:342` (cold-start sweep) and `registry.ts:156`. Skip the kill only when the result is `false`. The binary comes from the pid log entry, or from `findChromiumBinary()` when the entry has none.
- `windowsHide: true` on every detached or tool spawn: `daemon/src/main.ts:609`, `server/src/daemon-spawn.ts:191`, `daemon/src/profiles/chrome.ts:298`, `server/src/cli.ts:67`. POSIX ignores the flag.

**Files:** `shared/platform/process.ts`, `shared/daemon-ipc/stop.ts` (new), `shared/index.ts`, `daemon/src/ipc.ts`, `daemon/src/main.ts`, `daemon/src/cli-commands.ts`, `daemon/src/profiles/registry.ts`, `daemon/src/profiles/chrome.ts` (one flag), `server/src/daemon-spawn.ts`, `server/src/cli.ts`, tests below, `CHANGELOG.md`.

- [ ] **Step 1: Failing tests.**

| File | Case |
|---|---|
| `daemon/tests/ipc.test.ts` | Pre-handshake `daemon_stop` gets exactly `{"type":"daemon_stopping"}\n`, the socket ends, and the hook fires once. With no hook, the usual `session_reject`. |
| `daemon/tests/daemon-startup.test.ts` | A real daemon sent `daemon_stop` exits 0, writes the shutdown cause `daemon_stop` to `daemon.log`, and removes its pidfile and socket. |
| `shared/tests/daemon-ipc.stop.test.ts` (new) | `sendDaemonStop` true against a fake server that acks; false on refusal, close and timeout. |
| `shared/tests/platform-process.test.ts` | On win32 (`skipIf`): spawn `node -e "require('child_process').spawn(process.execPath,['-e','setInterval(()=>{},1e3)'],{stdio:'ignore'});setInterval(()=>{},1e3)"`; `stopProcess(pid, { force: true, tree: true })` kills both (the grandchild pid comes from a pid line it prints). `stopProcess` on a dead pid throws `code: 'ESRCH'`. `hasGracefulSignal()` false; `canInspectProcesses()` false; `isZombie(process.pid)` false; `processArgv(process.pid)` null (locks O5). `pidRunsImage(process.pid, process.execPath)` true and `pidRunsImage(process.pid, 'chrome.exe')` false. On POSIX: `hasGracefulSignal()` true, `pidRunsImage` null. |
| `daemon/tests/cli-commands.test.ts` | Source check: `stopDaemon` calls `sendDaemonStop` behind `hasGracefulSignal()`. |

Run each. Expected: FAIL.

- [ ] **Step 2: Implement** in the order: `process.ts`, `stop.ts`, `ipc.ts` hook, `main.ts` wiring, the two stop callers, `pidRunsImage` guards, `windowsHide`. Re-run. Expected: PASS.

- [ ] **Step 3: Prove it fails.** Remove the `onStop` call in `ipc.ts`: the startup test must time out red. Restore.

- [ ] **Step 4: Commit** per concern: (a) `stopProcess`, `hasGracefulSignal`, `pidRunsImage`; (b) `daemon_stop` message and callers; (c) `windowsHide`.

```bash
git commit -m "Windows process control: taskkill tree kill, pid image check"
git commit -m "daemon_stop pre-handshake message; stop callers use it where no graceful signal exists"
git commit -m "Hide console windows of detached spawns on Windows"
```

**Allow-list growth:** `shared/tests/platform-process.test.ts`, `daemon-ipc.stop.test.ts`; `daemon/tests/cli-commands.test.ts`; `daemon/tests/shim-lifecycle.test.ts` if green.

**Done when:** a Windows `npx supersurf-daemon@latest stop` makes the daemon log `daemon_stop` and remove its files (proved by `daemon-startup.test.ts` on Windows once Task 10 lands, and on Linux now); the tree-kill test passes on Windows.

---

## Task 3: `replaceFile` on Windows — overwrite with retry (size S)

**Goal:** `replaceFile(src, dst)` replaces an existing `dst` on Windows and survives a short sharing violation.

**Design.** `replaceFileWith(rename, src, dst, sleep)`:
- Tries `rename(src, dst)`.
- On `EPERM`, `EBUSY` or `EACCES` it sleeps 10, 20, 40, 80, 160, 320, 640 ms and tries again. After the last try it rethrows.
- `sleep` defaults to `Atomics.wait` on a `SharedArrayBuffer`, the pattern `pidfile.ts` already uses.

`replaceFile` calls `fs.renameSync` directly on POSIX (unchanged) and `replaceFileWith(fs.renameSync, …)` on win32.

**Files:** `shared/platform/fs.ts`, `shared/tests/platform-fs.test.ts`, `shared/index.ts`.

- [ ] **Step 1: Failing tests (any OS, injected rename).** Two `EPERM` then success: renamed, two sleeps (10, 20). Eight `EBUSY`: throws the last error after seven sleeps. `ENOENT`: throws at once, no sleep.
- [ ] **Step 2: Real-runtime test (win32 `skipIf`), answers F1.** `dst` exists: `replaceFile` overwrites it. A child process (`node -e`) holds `dst` open with `fs.openSync` for 200 ms. Record the error code the first try gets (log it for the PR body). Assert the retry succeeds once the child closes.
- [ ] **Step 3: Implement, re-run, prove it fails** (set the retry count to 0: the held-open case goes red).
- [ ] **Step 4: Commit:** `git commit -m "replaceFile retries sharing violations on Windows"`.

**Allow-list growth:** `shared/tests/platform-fs.test.ts`; `shared/tests/logger.rotation.test.ts` if it was off the list.

**Done when:** both tests pass on Windows and Linux, and the PR body records the F1 error code.

---

## Task 4: Go shim on Windows (size L)

**Goal:** `go build` and `go test ./...` pass for `GOOS=windows` on `windows-latest`. The shim locks, spawns a detached daemon, dials the TCP endpoint, and passes a Windows-safe env.

**Files and code.**

`server/shim/lock_windows.go`:

```go
//go:build windows

package main

import (
	"os"
	"syscall"
	"unsafe"
)

var procLockFileEx = syscall.NewLazyDLL("kernel32.dll").NewProc("LockFileEx")

const (
	lockfileExclusiveLock   = 0x2
	lockfileFailImmediately = 0x1
	errorLockViolation      = syscall.Errno(33)
)

// tryLock takes an exclusive non-blocking lock on the first byte of f. It reports false, nil
// when another process holds the lock, and any other error as is.
func tryLock(f *os.File) (bool, error) {
	var ol syscall.Overlapped
	r, _, err := procLockFileEx.Call(f.Fd(), lockfileExclusiveLock|lockfileFailImmediately, 0, 1, 0, uintptr(unsafe.Pointer(&ol)))
	if r != 0 {
		return true, nil
	}
	if err == errorLockViolation {
		return false, nil
	}
	return false, err
}
```

`server/shim/proc_windows.go`:

```go
//go:build windows

package main

import (
	"os/exec"
	"syscall"
)

const (
	createNewProcessGroup  = 0x00000200
	detachedProcess        = 0x00000008
	createBreakawayFromJob = 0x01000000
)

// detach starts the child outside the shim's console and, when allowed, outside its job, so it
// outlives the MCP host. startDetached retries without the breakaway flag on access denied (F3).
func detach(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true, CreationFlags: createNewProcessGroup | detachedProcess | createBreakawayFromJob}
}
```

`ensure.go` spawn site: when `cmd.Start()` fails with `syscall.ERROR_ACCESS_DENIED` and the breakaway flag is set, clear it and call `Start()` again. On POSIX the error never matches. Put the retry in a `startDetached(cmd)` function, with a `_unix.go` body that only calls `cmd.Start()` and a `_windows.go` body that does the retry.

`server/shim/endpoint_windows.go`:

```go
//go:build windows

package main

import (
	"encoding/json"
	"net"
	"os"
	"strconv"
	"time"
)

// dialEndpoint reads the endpoint file at path ({"port","token","pid"}), dials 127.0.0.1:port and
// sends the auth line first. A timeout of 0 means none.
func dialEndpoint(path string, timeout time.Duration) (net.Conn, error) {
	b, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	var ep struct {
		Port  int    `json:"port"`
		Token string `json:"token"`
	}
	if err := json.Unmarshal(b, &ep); err != nil {
		return nil, err
	}
	addr := net.JoinHostPort("127.0.0.1", strconv.Itoa(ep.Port))
	var c net.Conn
	if timeout == 0 {
		c, err = net.Dial("tcp", addr)
	} else {
		c, err = net.DialTimeout("tcp", addr, timeout)
	}
	if err != nil {
		return nil, err
	}
	line, _ := json.Marshal(map[string]string{"type": "endpoint_auth", "token": ep.Token})
	if _, err := c.Write(append(line, '\n')); err != nil {
		c.Close()
		return nil, err
	}
	return c, nil
}
```

`env_unix.go` / `env_windows.go`:
- Move `spawnEnvKeep` and the exact name compare into `env_unix.go` as `keepEnv(name string) bool`. It keeps the `LC_` prefix rule.
- `env_windows.go` keeps: `SystemRoot`, `SystemDrive`, `windir`, `USERPROFILE`, `HOMEDRIVE`, `HOMEPATH`, `APPDATA`, `LOCALAPPDATA`, `ProgramFiles`, `ProgramFiles(x86)`, `ProgramW6432`, `TEMP`, `TMP`, `PATH`, `PATHEXT`, `ComSpec`, `USERNAME`, `USERDOMAIN`, `HOME`, `LANG`. It compares with `strings.EqualFold` and keeps the original case of the name.
- `scrubbedEnv` in `env.go` calls `keepEnv`.

`link_unix.go` / `link_windows.go`: `linkOrCopy(l, t, p)` (`p` is the link's own path; the Windows body needs it to resolve the relative `l`). The Unix body calls `os.Symlink(l, t)`. The Windows body copies the link's resolved target file, because `os.Symlink` needs Developer Mode or admin (F10). `ensure.go:291` calls it.

**Go test portability.**
- `helpers_test.go:65,294`: replace `net.Listen("unix", sock)` with `listenTestEndpoint(t, sock)`. The `helpers_unix_test.go` body is the old call. The `helpers_windows_test.go` body listens on `127.0.0.1:0`, writes the endpoint JSON, and checks then strips the auth line before it hands the conn to the fake daemon.
- `helpers_test.go:354`: replace `syscall.Kill` with `p, _ := os.FindProcess(pid); p.Kill()`.
- Every helper that sets `HOME` also sets `USERPROFILE`.
- `install_test.go:103`: the FIFO case moves to `install_unix_test.go`.
- New `lock_windows_test.go`: two handles on one file; the second `tryLock` gives `false, nil`; it gives `true` after the first closes.
- New `proc_windows_test.go`: F3. Create a job with `CreateJobObjectW` and no breakaway limit, assign the test process, and assert `startDetached` succeeds through the retry. Skip when `AssignProcessToJobObject` fails, because the runner may already sit in a job.

**CI.** In `unit (windows)`, add `actions/setup-go` (same version as the Linux jobs) and run `npm run test.shim` after `npm run test.windows`. Update `scripts/test-chain.test.ts` if it asserts the Windows job's steps.

- [ ] **Step 1:** Cross-compile check on Linux: `cd server/shim && GOOS=windows GOARCH=amd64 go vet ./... && GOOS=windows go test -c -o /dev/null .` Expected before the change: FAIL (`tryLock`, `detach`, `dialEndpoint` undefined).
- [ ] **Step 2:** Add the files. Re-run the cross-compile. Expected: PASS. Run `npm run test.shim` on Linux: PASS, no change.
- [ ] **Step 3:** Run the lock test: `scripts/platform-boundary.test.ts` must stay green. `Setsid` and `"unix"` must appear only in `_unix.go` and `_test.go` files.
- [ ] **Step 4:** Add the `unit (windows)` Go steps. Push. Read the Windows Go results. They answer F3 and F10 (`install_real_test.go` runs `ensure --install` against the built `daemon/`).
- [ ] **Step 5: Commit** per concern:

```bash
git commit -m "Go shim Windows bodies: LockFileEx, detached spawn, TCP endpoint dial"
git commit -m "Go shim env keep-list per OS; Windows keeps SystemRoot and profile variables"
git commit -m "Go shim tests run on Windows; Go suite added to unit (windows)"
```

**Allow-list growth:** none (Go tests are not in the Vitest allow-list). `windows-map` shim build turns green. Remove its "expected until the _windows.go files exist" note.

**Done when:** `go test ./...` passes on `windows-latest` inside `unit (windows)`, and Linux `npm run test.shim` is unchanged.

---

## Task 5a: Per-platform shim packages — each install gets only its own binary (size M)

**Goal:** `supersurf-mcp` no longer ships any shim binary. Each target has its own npm package, `supersurf-mcp-<nodePlatform>-<nodeArch>` (today `linux-x64`, `linux-arm64`, `darwin-x64`, `darwin-arm64`; Task 5 adds `win32-x64`). Each holds one file, `bin/supersurf-server` (`.exe` on Windows), and sets `os` and `cpu` to its target. `supersurf-mcp` lists all of them as `optionalDependencies` pinned to its own version, so npm installs only the one that matches the machine (D1). This replaces the E7b bundle for every target, not only Windows.

**Verified 2026-12-12:** `npm install` and `npm ci` in a workspace whose member has an optional dependency that is not on npm (404) both exit 0 and skip it [online (registry.npmjs.org), local throwaway run]. So the pins can land before the first publish and `npm ci` stays green.

**Changes.**
- `shared/platform/targets.ts`: add `npmPackage(t)` → `supersurf-mcp-${t.nodePlatform}-${t.nodeArch}`.
- `shared/relay.ts` `findShimBinary(root)`: after `SUPERSURF_SERVER_BIN`, resolve `<npmPackage(host)>/package.json` with `require.resolve(..., { paths: [root] })` and use `<that dir>/bin/supersurf-server`. Keep `<root>/bin/<goos>-<goarch>/supersurf-server` after it as the dev-clone fallback (`npm run build.shim` still writes there; `relay-gate.test.ts` already hides it).
- Platform packages are not workspaces and are not committed with a binary. `scripts/platform-packages.ts` (new) writes each one into a staging dir under `$TMPDIR`: a generated `package.json` (`name`, `version` = the `supersurf-mcp` version, `os`, `cpu`, `files: ["bin"]`, `license`, `repository`, `description` from `ETHOS.md` wording) plus the binary copied from `server/bin/<goos>-<goarch>/`, mode 0755.
- `server/package.json`: drop `bin` from `files`; drop the `shim-build.ts --check` step from `prepublishOnly`; add `optionalDependencies` with one exact-version pin per target.
- `scripts/version.bump.ts`: bump the `optionalDependencies` pins with the version (same rule as the daemon pin); `package-lock.json` refresh stays.
- `scripts/publish-npm.ts` / `scripts/publish.ts` / `scripts/publish-ci.ts`: new step `publish-platforms` between `tag` and `publish-daemon` (`STEPS`: `push-main`, `wait-ci`, `tag`, `publish-platforms`, `publish-daemon`, `publish-server`, `push-tag`, `github-release`, `cws`). It runs `shim-build.ts --check`, stages the packages and publishes each one that is not on npm yet (same `npmPublishState` rule). Pre-flight checks the registry for every platform package and runs `npm publish --dry-run` on each staged dir.
- Docs in the same PR: `.claude/rules/overview.md` (packages paragraph: the binaries move to `supersurf-mcp-<platform>-<arch>`), `architecture.md` (Shim section, `relay.ts` row), `configuration.md` (shim lookup), `commands.md` (`build.shim.all`, `publish`, `smoke.pack`), `testing.md` (changed rows); `CHANGELOG.md` `## Unreleased`: "`supersurf-mcp` installs only the Go server binary for your platform (per-platform optional packages)."
- `server/shim` `findBundled` needs no change: it walks up from the shim's real path, and `node_modules/supersurf-mcp-<t>/bin/` sits beside the hoisted `node_modules/supersurf-daemon` [file (server/shim/main.go)]. Confirm it in `smoke.pack`.

**Tests.**
- `shared/tests/relay.test.ts`: a fake `node_modules/supersurf-mcp-<host>/bin/supersurf-server` under a temp root is found; env still wins; no platform package falls to `<root>/bin/...`; an unsupported target returns `null`.
- `scripts/shim-layout.test.ts`: `server/package.json` `files` has no `bin`; `optionalDependencies` has exactly one pin per `TARGETS` row, named by `npmPackage`, at the server version; no platform package is a workspace.
- `scripts/platform-packages.test.ts` (new): staged `package.json` fields per target, binary copied at 0755, a missing binary is named and fails.
- `scripts/publish-npm.test.ts`, `scripts/publish-ci.test.ts`: the new step and its order; already-published platform packages are skipped.
- `scripts/version.bump.test.ts`, `scripts/lockfile.test.ts`: pins move with the version.
- `scripts/golden/layout.test.ts`, `scripts/smoke-pack.ts`: the `supersurf-mcp` tarball has no `bin/`; smoke.pack packs the host platform package too, installs the three tarballs, and `findShimBinary` from the installed `supersurf-mcp` returns the platform package's binary.

- [ ] **Step 1:** Update the tests. Run `npm run test.scripts && npm run test.shared`. Expected: FAIL.
- [ ] **Step 2:** Make the changes. Re-run. Expected: PASS. Run `npm ci` in the worktree: it must exit 0 with the unpublished pins.
- [ ] **Step 3:** `npm run smoke.pack` outside the namespace (network and Go). The `supersurf-mcp` tarball has no binary; the installed host platform package has exactly one.
- [ ] **Step 4: Commit:** `git commit -m "Shim binaries ship as per-platform optional packages"`.

**Not in this PR:** publishing. The first real publish of the five packages is the owner's `npm run publish` after the epic merge.

**Done when:** `smoke.pack` installs only the host binary, the `supersurf-mcp` tarball has none, and `npm ci` passes on a clean clone.

---

## Task 5: Windows release target — `.exe` shim, CLI binary, `os` field (size M)

**Goal:** Release builds produce `server/bin/windows-amd64/supersurf-server.exe`, staged as the platform package `supersurf-mcp-win32-x64` (Task 5a, D1), and the release asset `supersurf-windows-x64.exe`. npm installs `supersurf-mcp`, `supersurf-daemon` and only `supersurf-mcp-win32-x64` on win32.

**Changes.**
- `shared/platform/targets.ts`:
  - Add `exe` to every row (`''` for POSIX).
  - Append `{ goos: 'windows', goarch: 'amd64', nodePlatform: 'win32', nodeArch: 'x64', asset: 'windows-x64', exe: '.exe' }`.
  - Add `shimFileName()`.
- `shared/relay.ts` `findShimBinary`: use `shimFileName()` in place of `'supersurf-server'` (platform package and dev fallback). On Windows `X_OK` acts as `F_OK` [training data]; the `isFile` check stays.
- `shared/dev-source.ts:22`: use `server/bin/${shimDirName()}/${shimFileName()}`.
- `scripts/shim-build.ts`:
  - `binPath` appends `t.exe`.
  - `SHIM_TARGETS` carries `exe`.
  - The 0755 check stays: binaries are built on Linux, and npm ignores the mode on Windows.
- `package.json` `build.shim`: append `$(go env GOEXE)` to the output name.
- `cli/build.ts`: add `'bun-windows-x64'`. Write the outfile as `supersurf-windows-x64.exe`. If Bun adds `.exe` itself (F5), pass the name without the suffix. Assert the final file name in `cli/tests/build.test.ts`.
- `scripts/publish.ts` `BINARY_TARGETS`: add `'windows-x64'`. The asset upload appends `.exe` for that target. Keep the comment about `install.sh`; Windows is not in `install.sh` (D2).
- `server/package.json:20` and `daemon/package.json:30`: `"os": ["darwin", "linux", "win32"]`.
- `server/package.json` `optionalDependencies`: add the `supersurf-mcp-win32-x64` pin. `scripts/platform-packages.ts` stages it with `bin/supersurf-server.exe`.

**Tests.**
- `scripts/release-assets.test.ts`: the three-way lock now includes `windows-x64`, and the `.exe` asset name is checked.
- `scripts/shim-build.test.ts`: five targets; the Windows path ends in `.exe`; `checkShimBinaries` names `windows-amd64` when it is missing.
- `shared/tests/relay.test.ts`: with `process.platform` redefined to `win32` and `arch` to `x64`, `findShimBinary(root)` returns `<root>/node_modules/supersurf-mcp-win32-x64/bin/supersurf-server.exe`.
- `shared/tests/platform-targets.test.ts`: the new row, `shimFileName`.
- `scripts/platform-packages.test.ts`, `scripts/shim-layout.test.ts`: five platform packages; the win32 one has `os: ["win32"]`, `cpu: ["x64"]` and the `.exe`.

- [ ] **Step 1:** Update the tests. Run `npm run test.scripts && npm run test.shared`. Expected: FAIL.
- [ ] **Step 2:** Make the changes. Re-run. Expected: PASS. Run `npm run build.shim.all && npx tsx scripts/shim-build.ts --check`. Expected: five binaries, all checks pass.
- [ ] **Step 3:** `npm run publish -- --dry` from the worktree is refused, because the branch is not `main`. Do not force it. Run `npm run smoke.pack` instead. It needs the network and Go, so run it outside the namespace. On Linux it installs only the linux host package. Stage all five with `scripts/platform-packages.ts` and check the win32 one holds the `.exe`.
- [ ] **Step 4: Commit:** `git commit -m "Windows x64 release target: win32 platform package, CLI asset, win32 in os"`.

**Allow-list growth:** `shared/tests/relay.test.ts`, `dev-source.test.ts`; `server/tests/relay.test.ts`, `package-surface.test.ts`; `cli/tests/relay.test.ts`, `build.test.ts`; `scripts/shim-build.test.ts`, `publish-npm.test.ts`, `test-shim.test.ts` — the ones that are green.

**Done when:** the staged `supersurf-mcp-win32-x64` holds the `.exe`, `smoke (windows)` (Task 11) installs only that platform package, and `release-assets.test.ts` locks five targets on all three sides.

---

## Task 6: Chromium lookup row for Windows (size S)

**Goal:** `findChromiumBinary()` finds Chromium or Chrome on Windows; managed profiles spawn without a console window.

**Changes in `daemon/src/profiles/chrome.ts`.**

```ts
const WIN32_LOOKUP: ChromiumLookup = {
  paths: (env) => [
    ...(env.LOCALAPPDATA ? [path.join(env.LOCALAPPDATA, 'Chromium', 'Application', 'chrome.exe')] : []),
    ...[env.PROGRAMFILES, env['PROGRAMFILES(X86)'], env.LOCALAPPDATA]
      .filter((d): d is string => !!d)
      .map((d) => path.join(d, 'Google', 'Chrome', 'Application', 'chrome.exe')),
  ],
  lookupCmd: 'where',
  names: ['chromium', 'chrome'],
};
export const CHROMIUM_LOOKUP: Partial<Record<NodeJS.Platform, ChromiumLookup>> = { linux: POSIX_LOOKUP, darwin: POSIX_LOOKUP, win32: WIN32_LOOKUP };
```

- Chromium comes first, then Chrome. That is the same order the POSIX lookup uses. Edge is not listed (O4).
- `collectCandidates` takes only the **first line** of the lookup output. `where` prints every match, one per line. `which` prints one line, so POSIX is unchanged.
- `collectCandidates` passes `windowsHide: true` to `execSync`.
- Env names are read in the case Node gives them: on Windows `process.env` lookups ignore case [training data]. The test passes a plain object, so it uses the exact keys above.
- The "not found" message: when `process.platform === 'win32'`, the install hint names Chromium or Chrome for Windows (allowed in this file). No `snap` text.

**Tests (`daemon/tests/profiles/chrome.test.ts`).**
- `CHROMIUM_LOOKUP.win32.paths({ LOCALAPPDATA: 'L', PROGRAMFILES: 'P', 'PROGRAMFILES(X86)': 'X' })` gives the four paths, in order.
- No `msedge` anywhere in the row.
- `collectCandidates` with a fake exec that prints two lines uses only the first.
- On win32 (`skipIf`): `findChromiumBinary()` with `LOCALAPPDATA` pointed at a temp dir that holds an empty `Chromium\Application\chrome.exe` returns that path.

- [ ] **Step 1:** Tests first: they fail. **Step 2:** Implement: they pass. **Step 3:** Prove it fails: drop the first-line split, and the two-line case goes red.
- [ ] **Step 4: Commit:** `git commit -m "Chromium lookup row for Windows: Chromium then Chrome, first where match"`.
- [ ] **Step 5:** Record in the PR body that F8 (branded Chrome and `--load-extension`) is open on every OS and is tracked as its own BACKLOG item.

**Allow-list growth:** `daemon/tests/profiles/chrome.test.ts`.

**Done when:** the table test passes on Linux and the real lookup test passes on Windows.

---

## Task 7: Extension pull, busy directories, log follower (size M)

**Goal:** The managed-profile extension downloads and unpacks on Windows. A busy extension or profile dir never corrupts state. `npx supersurf-daemon@latest observe` works without `tail`.

**Changes.**
- New `shared/platform/archive.ts`:

```ts
/** Unpack a .tar.gz into intoDir. The archive goes on stdin, so no tar ever parses a drive-letter path. */
export function extractTarGz(tarball: string, intoDir: string): void {
  const tar = process.platform === 'win32' ? path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe') : 'tar';
  execFileSync(tar, ['xzf', '-'], { cwd: intoDir, input: fs.readFileSync(tarball), stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
}
```

  `extension-source.ts:170` calls it. On POSIX the archive now goes through stdin, not a path argument. The extracted tree is the same, and `extension-source-pull.test.ts` proves it.
- Busy directory swap (`extension-source.ts:186-190`):
  - When the first `renameSync(EXTENSION_DIR, backupDir)` fails with `EPERM`, `EBUSY` or `EACCES`, log `extension update deferred: <dir> is in use by a running browser`.
  - Keep the old dir and return without throwing. The `finally` block already removes the staging dir.
  - The next daemon start with no browser running retries.
  - POSIX never gets these codes on a directory rename, so it is unchanged.
- Profile rename (`registry.ts:198`): map `EPERM`/`EBUSY` to `Close the browser for profile "<name>" before renaming it.`
- `observe` (`daemon/src/cli-commands.ts:233`): replace `spawn('tail', ['-F', …])` with a Node follower on every OS:
  1. Print the last 10 lines.
  2. Then `fs.watchFile(LOG_FILE, { interval: 250 })` and read from the last offset to the new size.
  3. When the size shrinks (rotation), restart from 0.
  4. SIGINT stops the watcher and exits 0.

  Put the logic in a `followFile(file, write, opts)` function so tests drive it.

**Tests.**
- `daemon/tests/profiles/extension-source-pull.test.ts`: the existing pull test passes through `extractTarGz`. Add a case where `renameSync` is injected to throw `EBUSY` on the first call: the old dir is kept with its content, there is no staging dir left, the warning is logged, and nothing throws.
- `daemon/tests/observe.test.ts`: rewrite for `followFile`: appended lines appear; after rotation (rename to `.1`, new file) new lines appear; the last-10 start. It keeps the "follows across rotation" contract it had with `tail -F`.
- `daemon/tests/profiles/registry.test.ts`: the rename `EPERM` message.

- [ ] Steps: tests first (red), implement (green), prove the busy-swap case fails when the catch is removed, then commit per concern:

```bash
git commit -m "Extract the extension tarball from stdin; Windows uses System32 tar.exe"
git commit -m "Defer the extension swap when a running browser holds the directory"
git commit -m "observe follows daemon.log with a Node follower instead of tail -F"
```

**Allow-list growth:** `daemon/tests/profiles/extension-source-pull.test.ts`, `extension-source-timeout.test.ts`, `observe.test.ts`, `profiles/registry.test.ts` (if they are off the list).

**Done when:** the pull test passes on Windows with the real `tar.exe`, and `observe.test.ts` passes on both OSes.

---

## Task 8: Engine sandbox paths and playbook child on Windows (size M)

**Goal:** The `$HOME` jail compares paths correctly on Windows, and sandboxed playbook runs start there.

**Changes.**
- `engine/src/tools/lib/sandbox.ts`:

```ts
const rel = path.relative(home, resolved);
if (rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) throw new Error(OUT_OF_JAIL_ERROR);
```

  `path.relative` on win32 ignores case and gives an absolute result across drives. On POSIX the result matches the old `startsWith` check for every input (test below).
- `engine/src/security/sandbox/host.ts:443`: the child env stays `{}` on POSIX. Add a `childEnv()` helper in `shared/platform/process.ts`:
  - POSIX: `{}`.
  - win32: `{ SystemRoot: process.env.SystemRoot }` only, if F4 shows the child needs it.
  - No credential or config variable is ever passed.
- `permissionFlagsFor`: if F4 shows Node needs another path form for `--allow-fs-read` on Windows (escaped backslashes, or a trailing `\*`), fix it there. The fix must stay inside that function.

**Tests.**
- `engine/tests/sandbox.test.ts`:
  - Use `path.win32` / `path.posix` directly through an injected `path` (add a `pathImpl` parameter defaulting to `path`).
  - `C:\Users\A\x` with home `c:\users\a` is inside.
  - `D:\x` is outside.
  - `C:\Users\AB` is outside home `C:\Users\A`.
  - POSIX `/home/a2` is outside `/home/a`.
  - home itself is inside.
- `engine/tests/security-sandbox-host.test.ts`: `childEnv()` is `{}` on POSIX; it has no key other than `SystemRoot` on win32.
- `engine/tests/security-playbook-e2e.test.ts` on Windows (real runtime) answers F4.

- [ ] Steps: tests first (red on the case-insensitive row), implement, prove it fails (revert to `startsWith`: the win32 row goes red), commit:

```bash
git commit -m "sandboxPath compares with path.relative (case-insensitive on Windows)"
git commit -m "Sandboxed playbook child gets SystemRoot on Windows only"
```

**Allow-list growth:** `engine/tests/sandbox.test.ts`, `security-sandbox-host.test.ts`, `security-playbook-e2e.test.ts`, `playbooks-runs.test.ts` (if green).

**Done when:** `security-playbook-e2e.test.ts` passes on `windows-latest`.

---

## Task 9: `supersurf` CLI on Windows — `npx` and `export` (size S/M)

**Goal:** The Bun-compiled `supersurf.exe` can shell out to `npx` and write the usage-log zip.

**Changes.**
- `npxCommand()` in `shared/platform/process.ts`:
  - POSIX: `{ cmd: 'npx', pre: [] }`.
  - win32: find `node.exe` with `where node` (first line, `windowsHide`), then return `{ cmd: node, pre: [<dirname(node)>\node_modules\npm\bin\npx-cli.js] }` (F9).
  - Throws the existing "Node.js and npx must be on PATH" message when either file is missing.
  - No `shell: true` anywhere, so user args are never parsed by `cmd.exe` (G7).
- `cli/src/shell-out.ts:47,68` and `cli/src/daemon-spawn.ts:50` use it.
- `zipFiles(outPath, files)` in `shared/platform/archive.ts`:
  - POSIX: today's `zip -j -q` call, moved.
  - win32: `%SystemRoot%\System32\tar.exe -a -c -f <outPath>`, plus `-C <dirname> <basename>` per file. The paths are junked, as with `-j`.
  - `cli/src/export.ts:53` calls it. On win32 the "zip not found" message names `tar.exe`.

**Tests.**
- `cli/tests/shell-out.test.ts`: on POSIX `npxTarget` and the spawn argv are unchanged. With an injected `npxCommand`, the spawn is `node npx-cli.js --yes supersurf-mcp@<v> …` and has no `shell` option.
- `shared/tests/platform-process.test.ts` (win32 `skipIf`): `npxCommand().pre[0]` exists on the runner.
- `cli/tests/export.test.ts`: `zipFiles` on the host OS writes a zip whose entry names are the basenames. Read them back with `unzip -l` on POSIX and `tar -tf` on Windows.

- [ ] Steps: tests first, implement, prove it fails (pass a wrong `pre`: the Windows test goes red), commit:

```bash
git commit -m "CLI runs npx through node on Windows; export zips with tar.exe"
```

**Allow-list growth:** `cli/tests/daemon-spawn.test.ts`, `export.test.ts`, `shell-out.test.ts`; `server/tests/daemon-spawn.test.ts`.

**Done when:** `cli/tests/*` that touch `npx` and `export` pass on Windows.

---

## Task 10: Test rigs on Windows and the big allow-list sweep (size L)

**Goal:** The real-process rigs (`helpers/real-daemon.ts`, `helpers/shim-rig.ts`, `helpers/resume-rig.ts`, `server/tests/helpers/relay-rig.ts`, `scripts/golden/*`) run on Windows, and every non-POSIX-only daemon and server test file joins the allow-list.

**Changes.**
- Every helper that makes a throwaway home sets `USERPROFILE` to the same dir as `HOME`, plus `APPDATA` and `LOCALAPPDATA` under it, so the daemon never touches the runner's real profile. Grep for `HOME:` and `env.HOME =` in `daemon/tests`, `server/tests`, `cli/tests`, `shared/tests` and `scripts/`.
- Helpers that kill by pid use `stopProcess(pid, { force: true, tree: true })`, not `process.kill(pid, 'SIGKILL')`.
- Helpers that wait for "socket file exists" keep doing so (G1). Helpers that connect use `connectEndpoint`, not `net.createConnection(sock)`.
- `daemon/tests/helpers/real-daemon.ts`: the short-HOME rule exists for the Unix socket path limit. It stays, and is harmless on Windows.
- Tests that send SIGTERM to a real daemon and assert a clean shutdown send `daemon_stop` when `!hasGracefulSignal()`.
- Tests that assert file modes (`0600`, `0700`): wrap the mode assertion in `if (process.platform !== 'win32')` inside the test file. Test files are outside the lock test's scope (`shared/tests/` is excluded; other `tests/` dirs are not scanned — `tsFiles()` reads only `src` trees).

**Candidate files (from the allow-list gap):**

| Package | Files |
|---|---|
| daemon | `daemon-startup`, `engine-not-loaded`, `engine-worker-loop`, `engine-worker-orphan`, `handoff`, `handoff-gap`, `restart-cli`, `shim-e2e`, `shim-env`, `shim-server`, `shim-model-d3`, `ipc` (if not done in Task 1) |
| server | `relay-gate` |
| scripts | `golden/golden`, `release-gate` |

**Stays off, with the reason in the PR body:** `resume`, `resume-e2e` (E9 Linux only, O5); `relay-e2e` (asserts `/proc/<pid>/exe`); `shared/tests/keychain.test.ts` (no Windows keychain backend); `engine-worker-orphan` only if it counts zombies through `ps` (then the reason is "process states are a POSIX concept").

- [ ] **Step 1:** Push the `USERPROFILE` change alone. Read `windows-map` `failing.txt`. Fix the failures file by file, one commit per file or rig: `git commit -m "Windows test rig: <file>"`.
- [ ] **Step 2:** For each file still red after a real fix attempt, either fix the product code (it is then a bug this epic owns; add a test row in the right task's area) or keep it off the list with a one-line reason.
- [ ] **Step 3:** Grow the allow-list with every green candidate.

**Done when:** every candidate is either allow-listed and green in `unit (windows)` or listed with a reason in the PR body, and `handoff-gap.test.ts` (real E4 hand-off between two daemons over the TCP endpoint) is green on Windows.

---

## Task 11: CI — no build tolerance, Windows smoke (size M)

**Goal:** Windows CI fails on a broken build, and a real browser round trip runs on Windows.

**Changes in `.github/workflows/ci.yml`.**
- Remove the `|| echo` build tolerance from `windows-map` and `unit (windows)`. `npm run build` must pass on `windows-latest` under the bash script-shell. Fix any remaining build step that is not portable. `chmod +x` and `rm -rf` work in Git Bash.
- `windows-map` already builds the shim. Add `go test ./...` to the map too, so a newly failing Go test shows in the artifact.
- New job `smoke (windows)`, advisory (not in the required set):
  1. Download Chrome for Testing `win64`, the same version source the Linux smoke uses.
  2. Set `SUPERSURF_CHROMIUM_PATH` (or the config leaf the Linux job sets) to it, and assert `--version` contains "for Testing".
  3. Run `npm run smoke.register` and `npm run smoke.parallel`.

  Port 5555 is free on a fresh runner.
- `scripts/publish-ci.ts`: the gated set stays the 9 runs. `smoke (windows)` is advisory, like `smoke` and `clients`. Update `scripts/publish-ci.test.ts` (`ciVerdict` ignores `smoke (windows)`) and `scripts/test-chain.test.ts` if they enumerate jobs.

- [ ] Steps: change the tests first (red), then `ci.yml` and `publish-ci.ts`, run `npm run test.scripts`, push, and read both Windows jobs. Commit: `git commit -m "Windows CI: build must pass; advisory smoke (windows) with Chrome for Testing"`.

**Allow-list growth:** none by itself. The smoke job proves the end-to-end path.

**Done when:** `windows-map` and `unit (windows)` build with no tolerance, and `smoke (windows)` passes `smoke.register` and `smoke.parallel` at least once on the epic.

---

## Task 12: Docs, claims and install surfaces (size S/M)

**Goal:** Every public surface says what Windows support is, using the D3 wording, and Windows users get a working setup path (D2). This PR merges into the epic last.

**Changes (in this order; `ETHOS.md` first, per `CLAUDE.md`).**
1. `ETHOS.md`: the platform line uses the D3 wording. Update its date, and the date line in `CLAUDE.md`.
2. `README.md:313`: the Requirements line uses the same wording and drops the "vote for Windows" link. Add a Windows setup block:
   - `claude mcp add supersurf -- cmd /c npx supersurf-mcp@latest` (F9, verified in the owner trial);
   - a JSON config sample for other MCP clients with `"command": "cmd", "args": ["/c", "npx", "supersurf-mcp@latest"]`;
   - the `supersurf-windows-x64.exe` release asset for the CLI.
3. `docs/llms.txt:16`, `docs/index.html` install section, `server/README.md`: the same.
4. `.claude/rules/design-principles.md` "Platform support", `overview.md`, `architecture.md` (Windows endpoint, `daemon_stop`, `pidRunsImage`, archive module, Go `_windows.go` table rows), `configuration.md` (the endpoint file format on Windows), `commands.md` (`build.shim` GOEXE, `smoke (windows)`), `testing.md` (new test files and rows, `unit (windows)` runs Go), `troubleshooting.md` (Windows: "extension update deferred", "close the browser before renaming a profile", a missing `chrome.exe`).
5. `CHANGELOG.md` `## Unreleased`: one summary line, "Windows x64 support (preview)", if the per-PR lines do not already say it.
6. Marketing surfaces not in the repo (CWS listing, GitHub About): list them in the PR body for the owner. This PR does not edit them.

- [ ] Steps: draft, run the `content-review` skill on every public-facing diff (README, `docs/`, `llms.txt`), act on its verdict, then commit: `git commit -m "Docs: Windows x64 support and setup"`.

**Done when:** `grep -rn "Windows is not\|no Windows\|macOS and Linux only" README.md docs/ ETHOS.md server/README.md` prints nothing, and `scripts/docs-version-drift.test.ts` and `plugin-skill-drift.test.ts` pass.

---

## Epic merge gate (owner only)

The owner merges `epic/windows` into `main` when all of these hold:

| # | Check |
|---|---|
| M1 | All 13 PRs merged into the epic; the epic is synced with `main`. |
| M2 | The 9 gated runs are green on the epic tip. `smoke (windows)` has passed on the tip. |
| M3 | An owner trial on a real Windows 10 or 11 x64 machine passes. Claude Code with the documented `cmd /c npx` config can `connect`, navigate `https://example.com`, take a screenshot and `disconnect`. Closing Claude Code and reopening it reuses or respawns the daemon (F2). One managed profile launches. With `server.legacy: false`, the Go shim relays. |
| M4 | `npm run publish -- --dry` on the merged `main` builds five shim binaries, stages five platform packages (one binary each) and the Windows CLI asset; the `supersurf-mcp` tarball has no binary. |
| M5 | BACKLOG #107 gets `**Status:** DONE — <date>, <merge sha>`. A separate BACKLOG item exists for F8 (branded Chrome and `--load-extension`) if F8 confirmed the problem. |

## PR summary

| PR | Title | Size | Depends on |
|---|---|---|---|
| 1 | Windows endpoint: TCP loopback plus token file | L | — |
| 2 | Windows process control and `daemon_stop` | L | 1 |
| 3 | `replaceFile` retry on Windows | S | — |
| 4 | Go shim Windows bodies and Go tests on Windows | L | 1 (file format) |
| 5a | Per-platform shim packages (all targets; D1) | M | — |
| 5 | Windows x64 release target (win32 platform package, CLI asset, `os` field) | M | 4, 5a |
| 6 | Chromium lookup row for Windows | S | — |
| 7 | Extension pull, busy dirs, Node log follower | M | — |
| 8 | Engine sandbox paths and playbook child env | M | — |
| 9 | CLI `npx` and `export` on Windows | S | — |
| 10 | Windows test rigs and allow-list sweep | L | 1, 2, 3, 4 |
| 11 | Windows CI: no build tolerance, `smoke (windows)` | M | 5, 6, 7, 10 |
| 12 | Docs, claims and Windows setup | S | all; D2, D3 |

PRs 3, 5a, 6, 7, 8 and 9 do not depend on each other or on 1-2, and may run in parallel worktrees. Each rebases on the epic after the previous merge (`git rebase origin/epic/windows`).

## Risks

| Risk | Decision |
|---|---|
| The daemon dies when the MCP host closes its Job Object (F2). | The Go shim asks for breakaway (Task 4). The Node path cannot set that flag; the owner trial (M3) decides. If it fails, a follow-up spawns the daemon through the Go shim's `ensure` on Windows even with `server.legacy: true`. |
| A stale endpoint file names a port another program now holds. | The file carries the daemon pid. A dead pid gives "not live" at once. A live reused pid plus a stranger on the port gives "not live" when the stranger closes, and "live" for 1 s when it is silent. That is accepted: the next `ensureDaemon` fails with a clear error, and `stop` clears it. |
| Same-user malware reads the token. | Accepted. It is the same trust boundary as a 0600 Unix socket. |
| Windows Defender scans slow the first daemon start (sharp, the engine bundle). | Not fixed. The 10 s spawn wait in `ensureDaemon` may need a Windows-only increase. Measure it in the owner trial. |
| Log rotation fails while a reader holds `daemon.log`. | The `replaceFile` retry covers short holds. A failed rotation leaves the file growing past the cap; the logger catches the error and keeps writing (assert in `logger.rotation.test.ts` on Windows). |
| CRLF checkout changes test fixtures. | The Windows jobs already set `core.autocrlf false`. Keep it in any new job (`smoke (windows)`). |
| `where node` finds a Node version manager shim (nvm-windows, Volta), not `node.exe`. | `npxCommand` checks that `npx-cli.js` exists next to the found node. If it does not, it throws the existing message. Volta users may need a follow-up; record it in the owner trial. |
| `tasklist` is slow (about 100 ms per call) during the cold-start sweep. | The sweep runs once per start on a few pids. Accepted. |
| Windows pid reuse defeats `isProcessAlive` in the pidfile lock. | The same exposure exists on POSIX. The endpoint liveness check behind it (`isEndpointLive`) catches a reused pid with no daemon. |

## Self-review

| Check | Result |
|---|---|
| The brief's coverage list. | Endpoint, token file, ACL, discovery (Task 1, Go side Task 4); `stopProcess` tree kill, `isZombie`, detach (Tasks 2, 4); lock (Task 4); `replaceFile` overwrite (Task 3); `CHROMIUM_LOOKUP` win32 row (Task 6); `.exe` target and release build (Task 5); CI (Tasks 4, 11); install and docs (Task 12); POSIX-only table. |
| Owner decisions O1-O6 applied, not re-opened. | TCP plus token only; x64 only; allow-list growth in every PR (L5); no Edge path; E9 off and locked by a Windows test (Task 2); every PR targets `epic/windows`. |
| Each task has a goal, files, tests first, allow-list growth and a Done when line. | Tasks 1-12. |
| Real-runtime tests where the contract is about the runtime. | TCP sockets (1), `icacls` (1), `taskkill` tree (2), rename while held (3), `LockFileEx` and job breakaway (4), `tar.exe` (7), the sandbox child (8), `npx-cli.js` (9), real daemons (10), a browser on Windows (11). |
| Lock test stays green. | Every new platform branch is in `shared/platform/*`, `chrome.ts` or `*_windows.go`/`*_unix.go`. `ensure.go`, `env.go` gain only calls to per-OS functions. |
| `[decision]` items are owner-only. | D1 (package contents), D2 (installer scope), D3 (public wording). Everything else is `[factual]` or decided here. |
| Commit messages carry no attribution trailer. | All commit commands checked. |

**Ships alone:** no — ships with #107 as the `epic/windows` branch, merged into `main` once by the owner.
