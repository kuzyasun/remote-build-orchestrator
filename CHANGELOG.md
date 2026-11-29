# Changelog

All notable changes to RBO are documented here.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and releases use
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.11.3] - 2026-11-29

### Fixed

- Local and remote jobs collect artifacts from the submitted `source.project_root`, matching `artifact_search_base` for nested projects even when the command uses a different `source.cwd`. Update the Controller and Agents and submit a fresh job snapshot to use the corrected search base.

## [0.11.2] - 2026-11-26

### Fixed

- `rbo doctor` treats refused duplicate Agent sessions as an advisory warning and displays affected Agent IDs when local administrator credentials are available. The active session keeps its jobs.

## [0.11.1] - 2026-11-26

### Fixed

- The Controller refuses duplicate connections for an Agent ID while its existing session has a current heartbeat. The original session keeps its jobs. A refused Agent retries with its existing pairing credential.
- `rbo doctor` reports recent duplicate Agent sessions. The Controller log records the affected Agent ID so operators can identify the worker with competing instances.

## [0.11.0] - 2026-11-25

### Changed

- HTTP MCP now uses its own bearer token; administrator routes and CLI actions keep the separate admin bearer. The stdio proxy reads the MCP token from `RBO_MCP_TOKEN` or `security/mcp-token`. On first startup after upgrading, RBO rotates the file-backed admin token. Update direct HTTP MCP clients to use the MCP token; if a client used a value supplied through `RBO_ADMIN_TOKEN`, rotate that environment value manually.
- Git overlay remains the default source transfer. Select a full snapshot per job when needed; full-snapshot fallback after overlay capture fails remains an explicit Controller opt-in. If an Agent cannot restore an already submitted overlay, submit a new job with full snapshot mode.
- Windows Agents require the matching Windows executor helper with protocol v3 to accept jobs. Use `rbo doctor` to check the helper, install the package from the matching RBO release or set `RBO_WINDOWS_EXECUTOR` to the matching executable, then restart the Agent. Update both Controller and Agents before submitting destructive or hardware-risk jobs; Agents stop these jobs at their local lease deadline if renewals do not arrive.

### Fixed

- Agent recovery preserves completed attempts awaiting artifact upload and resumes transfer from persisted staging when the lease and attempt still match. Worktree cleanup intents survive Agent restarts and coordinate with shared mirror operations.
- Controller restore validates staged database and identity files before replacement and recovers interrupted file replacement on the next start or restore attempt.
- Artifact collection and publication now stage candidates before publishing them, while recovery reports distinguish missing, skipped, interrupted, and not-stored artifacts.

## [0.10.1] - 2026-11-06

### Added

- Controller startup logs include total and per-phase initialization timings to help identify slow startup phases.

### Fixed

- `rbo controller start --daemon` waits for the new Controller to finish startup recovery and open both HTTP and agent-plane listeners before returning its PID. Startup failures and the 60-second readiness timeout report the daemon log path.
- Snapshot startup recovery reuses known reference sets for files already protected by database references, avoiding repeated full-table scans while retaining active capture lease and live-reference checks before deletion.

## [0.10.0] - 2026-11-03

### Added

- Job confirmation policy for destructive and hardware-risk jobs. A new `confirmationPolicy` Controller setting selects `developer` (default, AI clients self-confirm as before) or `strict`, where such jobs wait for an operator to run the new `rbo confirm <job-id>` CLI command. Unconfirmed requests expire through TTL cleanup, and invalid policy overrides are rejected.

### Changed

- Controller loopback HTTP admin and MCP routes now require Bearer token authentication. A 32-byte admin token is generated into `~/.rbo/security/admin-token` (mode 0600) and can be overridden with the `RBO_ADMIN_TOKEN` environment variable. The CLI and the `rbo-mcp-stdio` proxy forward the token automatically; direct HTTP MCP clients must send `Authorization: Bearer <token>`. The health endpoint stays unauthenticated.

### Fixed

- Cancelling a job now contains detached (`setsid`) descendant processes reparented to PID 1: a Linux cgroup v2 scope with atomic `cgroup.kill`, process scanning by attempt ID on Linux and macOS, and escalating SIGTERM → SIGCONT → SIGKILL termination. Cleanup scripts are isolated from late cancellation scans and run only after in-flight termination settles.
- macOS process listing streams `ps` output so listings larger than 1 MiB no longer fail during containment.
- Agents disconnected from the Controller are reported offline immediately, stale non-revoked agent records reset to offline at Controller startup, and silent Agent sockets are terminated after the heartbeat timeout.

## [0.9.3] - 2026-10-17

### Changed

- `job_artifacts` reports artifact collection status and per-rule match counts relative to `project_root`, including skipped files and reasons. `job_run` highlights missing required artifacts.
- Agent collection summaries survive reconnects, so the Controller can explain missing artifacts after a completed remote build.

### Fixed

- `artifact_materialize` errors identify the normalized destination and configured allowed roots, and distinguish a missing parent directory from an allowlist rejection.
- Repo mirror metadata writes are atomic and concurrent worktree count updates are serialized.
- The test script caps Vitest workers to keep the full verification suite stable on Windows.

## [0.9.2] - 2026-10-16

### Changed

- `job_run` tool metadata and consumer guidance clarify that `project_root` is absolute on the Controller and `cwd` is relative to it.

### Fixed

- The MCP stdio proxy explains Controller connection failures instead of returning only `fetch failed`.
- `job_run` reports an invalid `source.cwd` as a validation error with the field and reason instead of an internal error.

## [0.9.1] - 2026-09-28

### Changed

- The README describes RBO as a tool for a trusted local network. The npm package README is generated from that file, with links rewritten so they open on GitHub.
- `agents_list` no longer reports a `tools` map. Toolchain activation belongs in the job script. The scheduler still matches `git` and `git-lfs` from its own probe.

### Fixed

- The Controller rebinds its mDNS advertisement when the LAN address changes, and a paired Agent follows a moved Controller or Agent address.
- `rbo agent status` reports whether the Agent is actually connected.
- `rbo doctor` no longer treats the Controller's own mDNS socket as a port conflict.
- A job that finishes quickly no longer drops log lines that were still queued.

## [0.9.0] - 2026-09-24

### Added

- Native macOS mDNS discovery adapter in `@rbo/discovery` using `/usr/bin/dns-sd` IPC with `mDNSResponder`, resolving UDP 5353 port binding conflicts on macOS while maintaining cross-platform `bonjour-service` support on Windows and Linux.
- Cross-platform network and port diagnostics in `rbo doctor`:
  - `controller_ports`: TCP 7410 (HTTP) and 7411 (Agent Plane WebSocket) availability and active process inspection across Windows (`netstat`), Linux (`ss`, `lsof`), and macOS (`lsof`).
  - `mdns_port`: UDP 5353 collision detection that warns when non-wildcard interface bindings (e.g. Zoom) intercept incoming mDNS discovery packets on the local host.
  - `firewall`: Cross-platform firewall status checks with actionable remediation commands for Windows Defender Firewall (`New-NetFirewallRule`), Linux `ufw` and `firewalld`, and macOS Application Firewall (`socketfilterfw`).
- Local development guide (`docs/dev/local-development.md`) covering building from source, packaging with `pnpm pack`, and global installation workflows.
- Dedicated firewall troubleshooting guide (`docs/user/troubleshooting.md`) and getting-started reference covering inbound rules for Node.js (`nvm4w`), Agent plane (TCP 7411), and mDNS discovery (UDP 5353) across Windows, Linux, and macOS.

### Changed

- `scripts/bump-version.mjs`: Dynamically synchronizes all 12 monorepo workspace packages (`apps/*`, `packages/*`), `native/windows-executor/Cargo.toml`, `Cargo.lock`, runtime constants, lockfile, packaging manifests, and `CHANGELOG.md` in lockstep.
- `scripts/release-pack.mjs`: Added cross-platform packaging support for non-Windows hosts, and automated CLI bundle rebuilding before packaging.
- Synchronized package versions across all `@rbo/*` workspace packages and `Cargo.toml` to lockstep product version `0.8.0`.
- Added `"private": true` to all 9 internal workspace packages (`@rbo/*`) to protect against unintended npm registry publication.

### Fixed

- **mDNS probe self-cancellation**: Disabled `bonjour-service` name probing (`probe: false`) which caused the Controller to silently cancel its own mDNS advertisement when LAN caches or `mDNSResponder` responded to the probe query after a restart.
- **mDNS advertisement on wrong interface**: Added `getPreferredMdnsInterface()` to bind multicast to physical LAN adapters (Wi-Fi, Ethernet) instead of virtual adapters (WSL `vEthernet`, Hyper-V, Docker) that have higher link speed metrics on Windows.
- Daemon script path resolution (`resolve(process.argv[1])`) in `rbo controller start --daemon` and `rbo agent start --daemon` to ensure detached child processes use absolute paths.
- Windows Defender Firewall evaluation in `rbo doctor` now requires TCP or ANY protocol before marking `node.exe` inbound traffic allowed, preventing false positives from mDNS UDP rules.
- Linux Controller port conflict detection now properly flags foreign occupied sockets on port 7411 when unprivileged `ss` reports PID 0.
- macOS Application Firewall query failure handling now reports an advisory warning rather than falsely diagnosing the firewall as disabled when `socketfilterfw` is unavailable.
- `lsof` socket parser now dynamically locates PID tokens to support command names containing whitespace.
- Cleaned up dependency graph: moved `@rbo/testing` from `dependencies` to `devDependencies` in `apps/agent` and added missing runtime `ws` dependency in `apps/controller`.

## [0.8.0] - 2026-09-16

### Added

- Zero-configuration mDNS/DNS-SD discovery (`@rbo/discovery`, §7.2) for automatic Controller advertisement and Agent discovery on local networks.
- Controller automatic mDNS advertisement on start, with graceful goodbye packets on shutdown (`mdns_enabled`, `mdns_display_name`).
- Interactive Controller selection during `rbo agent init` and standalone `rbo discover [--json]` command for scanning LAN controllers.
- Interactive Agent pairing approval and rejection (`rbo agent approve` / `rbo agent reject`) on the Controller without needing to copy 26-character pairing IDs.
- Standalone CLI reference guide (`docs/user/cli-reference.md`) covering all commands, options, and shell execution semantics.

### Changed

- Made zero-configuration mDNS discovery the primary default onboarding path in `README.md` and `docs/user/getting-started.md`.
- Streamlined `docs/user/getting-started.md` and moved manual network configuration to a dedicated fallback section for routed subnets and headless CI.
- Updated `rbo agent approve` and `rbo agent reject` usage to support optional `[<pairing-request-id>]` argument with TTY prompt fallback.

## [0.7.0] - 2026-08-28

### Added

- Bounded MCP log presentation for `job_run` and `job_logs`, with a default 16 KiB `job_run` output
  budget, opaque attempt-scoped resumable cursors, and ANSI/OSC stripping for AI clients. Durable
  raw logs on disk are unchanged. Terminal MCP payloads omit empty metadata.
- `rbo run -- <command>` CLI that captures a snapshot, submits the same compact request as
  `job_run`, waits for a terminal result, follows live logs, prompts for confirmation from a TTY,
  supports `--json`, and cancels on Ctrl+C.
- Explicit `shell`, `target_os`, and `queue_policy` on MCP `job_run` and `rbo run`, plus compact
  `no_match` diagnostics when no compatible Agent is online.
- Streaming snapshot capture directly to `.tar.zst`, with capture leases, publication fencing, and
  configurable Controller limits.
- Linux and Windows GitHub Actions source-verification workflow on pull requests and `master`.

### Changed

- Replaced synthetic byte log cursors with opaque server-issued cursors. Clients must copy
  `next_cursor` and must not construct cursors.
- `job_wait` waits on job lifecycle events instead of polling.
- Snapshot capture is bounded before compression by Controller defaults (1 GiB source, 100,000
  files, 256 MiB per file), overridable in `controller.json`.
- Controller storage schema version 5 (snapshot capture leases). Existing data directories migrate
  on start.

### Fixed

- Preserved Windows process trees when a job is cancelled.
- Stopped cross-platform jobs from silently running on the Controller when no matching Agent is
  available.
- Rolled back failed snapshot publication and surfaced submodule status failures instead of capturing
  a partial tree.

## [0.6.2] - 2026-07-30

### Added

- Complete npm package metadata for the project, author, repository, issue tracker, and keywords.
- Repository-level AGPL-3.0-only license and security reporting policy.
- GitHub Actions publishing through npm Trusted Publishing with automatic provenance.

### Changed

- Reorganized user and developer documentation around task-focused entry points.

### Fixed

- Made the synthetic warm-cache test verify the executed path instead of relying on runner timing.
- Normalized repository text files to LF so release builds are reproducible on Windows runners.
- Build and pack the Windows helper before verifying packaging manifests in the release workflow.

## [0.6.0] - 2026-07-29

Baseline release for this changelog. It includes the RBO CLI, Controller, Agent, MCP stdio adapter,
remote execution, isolated source snapshots, logs, artifacts, and the Windows x64 Job Object
helper.

Earlier pre-1.0 npm releases were not documented in this file.

[Unreleased]: https://github.com/kuzyasun/remote-build-orchestrator/compare/v0.11.3...HEAD
[0.11.3]: https://github.com/kuzyasun/remote-build-orchestrator/releases/tag/v0.11.3
[0.11.2]: https://github.com/kuzyasun/remote-build-orchestrator/releases/tag/v0.11.2
[0.11.1]: https://github.com/kuzyasun/remote-build-orchestrator/releases/tag/v0.11.1
[0.11.0]: https://github.com/kuzyasun/remote-build-orchestrator/releases/tag/v0.11.0
[0.10.1]: https://github.com/kuzyasun/remote-build-orchestrator/releases/tag/v0.10.1
[0.10.0]: https://github.com/kuzyasun/remote-build-orchestrator/releases/tag/v0.10.0
[0.9.3]: https://github.com/kuzyasun/remote-build-orchestrator/releases/tag/v0.9.3
[0.9.2]: https://github.com/kuzyasun/remote-build-orchestrator/releases/tag/v0.9.2
[0.9.1]: https://github.com/kuzyasun/remote-build-orchestrator/releases/tag/v0.9.1
[0.9.0]: https://github.com/kuzyasun/remote-build-orchestrator/releases/tag/v0.9.0
[0.8.0]: https://github.com/kuzyasun/remote-build-orchestrator/releases/tag/v0.8.0
[0.7.0]: https://github.com/kuzyasun/remote-build-orchestrator/releases/tag/v0.7.0
[0.6.2]: https://github.com/kuzyasun/remote-build-orchestrator/releases/tag/v0.6.2
[0.6.0]: https://github.com/kuzyasun/remote-build-orchestrator/releases/tag/v0.6.0
