import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { promisify } from 'node:util';
import { computeRepoKey, ensureControllerIdentity } from '@rbo/shared';
import { createGitFixtureRepo } from '@rbo/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentConnection } from '../../../apps/agent/src/connection/client.js';
import { resolveDataPlaneBaseUrl } from '../src/execution/remote-execution.js';
import {
  clearArtifactExpectations,
  filterMissingArtifacts,
  handleDataPlaneRequest,
  registerArtifactExpectations,
} from '../src/http/data-plane.js';
import { startControllerServer } from '../src/http/server.ts';
import { handleToolCall } from '../src/mcp/handlers.js';
import { issueDataToken } from '../src/security/data-tokens.js';
import { approvePairingRequest } from '../src/security/pairing.js';
import type { ControllerDatabase } from '../src/storage/database.js';
import { migrateToLatest, openDatabase } from '../src/storage/database.js';
import { extractConnectionHost, startAgentPlaneServer } from '../src/websocket/server.ts';

const execFileAsync = promisify(execFile);

const overlayGitAllowlist = {
  schemes: ['https'],
  hosts: ['github.com'],
  repository_prefixes: ['testuser/'],
} as const;

const overlayRemoteUrl = 'https://github.com/testuser/overlay-remote.git';

async function seedAgentMirror(
  agentStateDir: string,
  repoUrl: string,
  fixtureRoot: string,
): Promise<void> {
  const repoKey = computeRepoKey(repoUrl);
  const repoDir = join(dirname(agentStateDir), 'repo-cache', 'repos', repoKey);
  await mkdir(repoDir, { recursive: true });
  await execFileAsync('git', ['clone', '--mirror', fixtureRoot, 'mirror.git'], {
    cwd: repoDir,
    windowsHide: true,
  });
}

function agentCapabilities(displayName: string) {
  return {
    agent_id: '',
    display_name: displayName,
    hostname: 'localhost',
    os: {
      family: (process.platform === 'win32'
        ? 'windows'
        : process.platform === 'darwin'
          ? 'macos'
          : 'linux') as 'windows' | 'macos' | 'linux',
      version: '10.0',
      arch: process.arch,
    },
    resources: {
      cpu_logical: 4,
      memory_total_mb: 8192,
      memory_free_mb: 4096,
      disk_free_mb: 10000,
    },
    execution: {
      max_jobs: 1,
      shells: ['powershell', 'bash'],
      supports_tty: false,
      supports_process_tree_kill: true,
    },
    tools: {},
    toolchain_profiles: [],
    labels: {},
    secret_refs: [],
  };
}

describe('Remote Execution End-to-End', () => {
  let tempDir: string;
  let db: ReturnType<typeof openDatabase>;
  let identity: ReturnType<typeof ensureControllerIdentity>;
  let agentPlane: Awaited<ReturnType<typeof startAgentPlaneServer>>;
  let controllerServer: Awaited<ReturnType<typeof startControllerServer>>;

  beforeEach(async () => {
    tempDir = join(
      process.cwd(),
      'tmp',
      `test-phase4-remote-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    );
    await mkdir(tempDir, { recursive: true });
    db = openDatabase(join(tempDir, 'controller.db'));
    migrateToLatest(db);
    identity = await ensureControllerIdentity(tempDir);

    agentPlane = await startAgentPlaneServer({
      port: 0,
      db,
      identity,
      dataDir: tempDir,
      dispatchContext: {
        dataDir: tempDir,
        allowedProjectRoots: [tempDir],
        gitAllowlist: overlayGitAllowlist,
      },
    });

    controllerServer = await startControllerServer({
      // These fixtures use local repos with no allowlisted remote, so overlay
      // capture is impossible; opt in to the full-snapshot path explicitly.
      allowFullSnapshotFallback: true,
      host: '127.0.0.1',
      port: 0,
      db,
      identity,
      connectedAgents: agentPlane.connectedAgents,
      agentPlanePort: agentPlane.port,
      dataDir: tempDir,
      allowedProjectRoots: [tempDir],
      maxConcurrentJobs: 1,
      gitAllowlist: overlayGitAllowlist,
    });
  });

  afterEach(async () => {
    await controllerServer.close();
    await agentPlane.close();
    db.close();
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  });

  it('finishes a full snapshot job on its original Agent despite a duplicate connection', async () => {
    const releasePath = join(tempDir, 'release-job');
    const fixture = await createGitFixtureRepo({
      committed: [
        {
          path: 'src/index.cjs',
          content: `
        const { existsSync } = require('node:fs');
        const timer = setInterval(() => {
          if (existsSync(${JSON.stringify(releasePath)})) clearInterval(timer);
        }, 25);
      `,
        },
      ],
    });

    const agentStateDir = join(tempDir, 'agent-state');

    // 1. Connect agent for pairing
    const conn1 = new AgentConnection({
      controllerUrl: `wss://127.0.0.1:${agentPlane.port}/agent`,
      expectedFingerprint: identity.fingerprint,
      stateDir: agentStateDir,
      displayName: 'test-remote-agent',
      gitAllowlist: overlayGitAllowlist,
      capabilities: { ...agentCapabilities('test-remote-agent'), boot_id: 'boot_contender' },
    });

    const p1 = await conn1.connectOnce();
    expect(p1.status).toBe('pairing_pending');
    conn1.close();

    // 2. Approve pairing on controller
    const pendingReq = db
      .prepare("SELECT id FROM pairing_requests WHERE state = 'pending'")
      .get() as { id: string };
    const { agentId } = approvePairingRequest(db, identity, pendingReq.id);

    // 3. Connect agent with credentials
    const conn2 = new AgentConnection({
      controllerUrl: `wss://127.0.0.1:${agentPlane.port}/agent`,
      expectedFingerprint: identity.fingerprint,
      stateDir: agentStateDir,
      displayName: 'test-remote-agent',
      gitAllowlist: overlayGitAllowlist,
      capabilities: { ...agentCapabilities('test-remote-agent'), boot_id: 'boot_owner' },
    });

    const p2 = await conn2.connectOnce();
    expect(p2.status).toBe('authenticated');

    // 4. Submit remote job via MCP
    const ctx = {
      db,
      identity: { client_id: 'test_client', transport: 'internal' as const, session_id: null },
      dataDir: tempDir,
      controllerIdentity: identity,
      allowedProjectRoots: [fixture.root],
      connectedAgents: agentPlane.connectedAgents,
      agentPlanePort: agentPlane.port,
      // This case deliberately exercises the FULL snapshot path on a fixture repo
      // with no allowlisted remote, so the opt-in is required.
      allowFullSnapshotFallback: true,
    };

    const submitRes = await handleToolCall(ctx, 'job_submit', {
      client_request_id: 'req_remote_1',
      source: { project_root: fixture.root, cwd: '.' },
      execution: {
        shell: process.platform === 'win32' ? 'powershell' : 'bash',
        script: 'node src/index.cjs',
        timeout_seconds: 30,
      },
      artifacts: [
        { glob: 'src/index.cjs', required: true },
        { glob: 'build/missing.bin', required: true },
      ],
      queue_policy: 'wait',
    });

    expect(submitRes.job_id).toBeDefined();
    const jobId = String(submitRes.job_id);

    try {
      await vi.waitFor(
        () =>
          expect(
            db
              .prepare(
                "SELECT 1 FROM job_events WHERE job_id = ? AND event_type = 'process_started'",
              )
              .get(jobId),
          ).toBeDefined(),
        { timeout: 30_000 },
      );
      const session = agentPlane.connectedAgents.get(agentId);
      await expect(conn1.connectOnce()).rejects.toThrow('Agent ID already has an active session');
      expect(conn1.hasStoredCredential()).toBe(true);
      expect(agentPlane.connectedAgents.get(agentId)).toBe(session);
      const healthUrl = `http://127.0.0.1:${controllerServer.port}/internal/v1/health`;
      const health = await fetch(healthUrl);
      expect(await health.json()).toEqual({ ok: true, agent_session_conflicts: 1 });
      const adminHealth = await fetch(healthUrl, {
        headers: { authorization: `Bearer ${identity.adminToken}` },
      });
      expect(await adminHealth.json()).toEqual({
        ok: true,
        agent_session_conflicts: 1,
        agent_session_conflict_ids: [agentId],
      });
    } finally {
      await writeFile(releasePath, '');
    }

    // 5. Wait for remote job completion
    const waitRes = await handleToolCall(ctx, 'job_wait', {
      job_id: jobId,
      timeout_ms: 10000,
      include_log_tail_lines: 20,
    });

    const jobData = waitRes.job as Record<string, unknown>;
    expect(jobData.state).toBe('completed');
    expect(jobData.outcome, JSON.stringify(waitRes)).toBe('succeeded');

    const artifactResult = await handleToolCall(ctx, 'job_artifacts', { job_id: jobId });
    expect(artifactResult.collection_reported).toBe(true);
    expect(artifactResult.artifact_search_base).toBe(fixture.root);
    expect(artifactResult.artifact_rule_results).toMatchObject([
      {
        glob: 'src/index.cjs',
        status: 'stored',
        matched_count: 1,
        collected_count: 1,
        stored_count: 1,
      },
      {
        glob: 'build/missing.bin',
        status: 'no_match',
        matched_count: 0,
        collected_count: 0,
        stored_count: 0,
      },
    ]);
    const runResult = await handleToolCall(ctx, 'job_run', { job_id: jobId });
    expect(runResult.missing_required_artifacts).toMatchObject([
      { glob: 'build/missing.bin', status: 'no_match', matched_count: 0 },
    ]);

    conn2.close();
    await vi.waitFor(() => expect(agentPlane.connectedAgents.has(agentId)).toBe(false));
    await expect(conn1.connectOnce()).resolves.toMatchObject({ status: 'authenticated', agentId });
    conn1.close();
    await fixture.cleanup();
  }, 120_000);

  it('collects git_overlay artifacts relative to the nested config-tool project root', async () => {
    const fixture = await createGitFixtureRepo({
      committed: [
        { path: 'config-tool/driver/marker.txt', content: 'clean-base' },
        { path: 'rbo-artifacts/config_tool.bin', content: 'repo-root-decoy' },
      ],
      unstaged: [{ path: 'config-tool/driver/marker.txt', content: 'overlay-applied' }],
    });
    const projectRoot = join(fixture.root, 'config-tool');
    const artifactPath = 'rbo-artifacts/config_tool.bin';
    await execFileAsync('git', ['remote', 'add', 'origin', overlayRemoteUrl], {
      cwd: fixture.root,
      windowsHide: true,
    });

    const verifyScript =
      process.platform === 'win32'
        ? `$ErrorActionPreference = 'Stop'; if ((Get-Content marker.txt -Raw) -notmatch 'overlay-applied') { exit 1 }; New-Item -ItemType Directory ../rbo-artifacts | Out-Null; Copy-Item marker.txt ../${artifactPath}`
        : `grep -q overlay-applied marker.txt && mkdir -p ../rbo-artifacts && cp marker.txt ../${artifactPath}`;

    const agentStateDir = join(tempDir, 'agent-state-overlay');
    const conn1 = new AgentConnection({
      controllerUrl: `wss://127.0.0.1:${agentPlane.port}/agent`,
      expectedFingerprint: identity.fingerprint,
      stateDir: agentStateDir,
      displayName: 'test-overlay-agent',
      gitAllowlist: overlayGitAllowlist,
      capabilities: agentCapabilities('test-overlay-agent'),
    });
    const p1 = await conn1.connectOnce();
    expect(p1.status).toBe('pairing_pending');
    conn1.close();

    const pendingReq = db
      .prepare(
        "SELECT id FROM pairing_requests WHERE state = 'pending' ORDER BY created_at DESC LIMIT 1",
      )
      .get() as { id: string };
    approvePairingRequest(db, identity, pendingReq.id);

    const conn2 = new AgentConnection({
      controllerUrl: `wss://127.0.0.1:${agentPlane.port}/agent`,
      expectedFingerprint: identity.fingerprint,
      stateDir: agentStateDir,
      displayName: 'test-overlay-agent',
      gitAllowlist: overlayGitAllowlist,
      capabilities: agentCapabilities('test-overlay-agent'),
    });
    const p2 = await conn2.connectOnce();
    expect(p2.status).toBe('authenticated');

    await seedAgentMirror(agentStateDir, overlayRemoteUrl, fixture.root);

    const ctx = {
      db,
      identity: { client_id: 'test_client', transport: 'internal' as const, session_id: null },
      dataDir: tempDir,
      controllerIdentity: identity,
      allowedProjectRoots: [fixture.root],
      connectedAgents: agentPlane.connectedAgents,
      agentPlanePort: agentPlane.port,
      gitAllowlist: overlayGitAllowlist,
    };

    const submitRes = await handleToolCall(ctx, 'job_submit', {
      client_request_id: 'req_overlay_remote_1',
      source: { project_root: projectRoot, cwd: 'config-tool/driver' },
      execution: {
        shell: process.platform === 'win32' ? 'powershell' : 'bash',
        script: verifyScript,
      },
      artifacts: [{ glob: artifactPath, required: true }],
      queue_policy: 'wait',
    });

    expect(submitRes.job_id).toBeDefined();
    const jobId = String(submitRes.job_id);

    const snapshot = db
      .prepare(
        `SELECT s.manifest_path
           FROM jobs j JOIN snapshots s ON s.id = j.snapshot_id
          WHERE j.id = ?`,
      )
      .get(jobId) as { manifest_path: string };
    expect(snapshot.manifest_path).toMatch(/\.g1$/);
    const manifest = JSON.parse(await readFile(snapshot.manifest_path, 'utf8'));
    expect(manifest.payload.mode).toBe('git_overlay');

    const waitRes = await handleToolCall(ctx, 'job_wait', {
      job_id: jobId,
      timeout_ms: 60_000,
    });

    const jobData = waitRes.job as Record<string, unknown>;
    expect(jobData.state).toBe('completed');
    expect(jobData.outcome).toBe('succeeded');

    const artifacts = await handleToolCall(ctx, 'job_artifacts', { job_id: jobId });
    expect(artifacts).toMatchObject({
      artifact_search_base: projectRoot,
      artifacts: [
        {
          logical_name: artifactPath,
          sha256: createHash('sha256').update('overlay-applied').digest('hex'),
        },
      ],
      artifact_rule_results: [{ glob: artifactPath, status: 'stored', stored_count: 1 }],
    });

    conn2.close();
    await fixture.cleanup();
  }, 120_000);

  it('supports nested artifact relative paths in handleDataPlaneRequest URL regex', async () => {
    const token = issueDataToken(identity, {
      agent_id: 'ag-1',
      job_id: 'job-1',
      attempt_id: 'att-123',
      lease_id: 'lease-1',
      lease_epoch: 1,
      op: 'artifact_upload',
      artifact_id: 'sub/dir/output.txt',
    });

    let status = 0;
    let body = '';

    const req = {
      url: `/data/v1/attempts/att-123/artifacts/sub/dir/output.txt?token=${token}`,
      method: 'PUT',
      headers: { host: 'localhost' },
    } as unknown as IncomingMessage;

    const res = {
      writeHead: (s: number) => {
        status = s;
      },
      end: (b?: string) => {
        body = b ?? '';
      },
    } as unknown as ServerResponse;

    const mockDb = {
      prepare: () => ({
        get: () => ({
          id: 'att-123',
          job_id: 'job-1',
          agent_id: 'ag-1',
          lease_id: 'lease-1',
          lease_epoch: 1,
          lease_deadline: null,
          state: 'collecting_artifacts',
        }),
      }),
    } as unknown as ControllerDatabase;

    const handled = await handleDataPlaneRequest(req, res, {
      db: mockDb,
      identity,
      dataDir: tempDir,
    });

    expect(handled).toBe(true);
    const json = JSON.parse(body);
    expect(json.error?.message).toBe('Artifact was not declared in artifact_manifest');
  });

  it('oversized artifact upload returns 413 without hanging the request handler', async () => {
    const attemptId = 'att-oversize';
    const logicalName = 'big.bin';
    const declaredSize = 8;
    const body = Buffer.alloc(64, 0x61);
    const now = new Date().toISOString();
    const deadline = new Date(Date.now() + 60_000).toISOString();

    db.prepare(
      `INSERT INTO agents (id, display_name, hostname, state, capabilities_json, paired_at)
       VALUES ('ag-1', 'ag-1', 'localhost', 'idle', '{}', ?)`,
    ).run(now);
    db.prepare(
      `INSERT INTO jobs (id, client_id, client_request_id, state, created_at, updated_at, request_json)
       VALUES ('job-1', 'c', 'r', 'collecting_artifacts', ?, ?, '{}')`,
    ).run(now, now);
    db.prepare(
      `INSERT INTO job_attempts (id, job_id, ordinal, agent_id, lease_id, lease_epoch, lease_deadline, state)
       VALUES (?, 'job-1', 1, 'ag-1', 'lease-1', 1, ?, 'collecting_artifacts')`,
    ).run(attemptId, deadline);

    registerArtifactExpectations(attemptId, [
      {
        logical_name: logicalName,
        size_bytes: declaredSize,
        sha256: createHash('sha256').update(body.subarray(0, declaredSize)).digest('hex'),
      },
    ]);

    const token = issueDataToken(identity, {
      agent_id: 'ag-1',
      job_id: 'job-1',
      attempt_id: attemptId,
      lease_id: 'lease-1',
      lease_epoch: 1,
      op: 'artifact_upload',
      artifact_id: logicalName,
    });

    let status = 0;
    let responseBody = '';
    const req = Readable.from([body]) as IncomingMessage;
    req.url = `/data/v1/attempts/${attemptId}/artifacts/${logicalName}`;
    req.method = 'PUT';
    req.headers = {
      host: 'localhost',
      authorization: `Bearer ${token}`,
      'content-length': String(body.length),
    };

    const res = {
      headersSent: false,
      writeHead(s: number) {
        status = s;
        this.headersSent = true;
      },
      end(b?: string) {
        responseBody = b ?? '';
      },
    } as unknown as ServerResponse & { headersSent: boolean };

    // Bug evidence: 413 is written, but the handler never resolves (writeStream.destroy
    // does not emit 'finish'/'error'), so this race rejects with a hang timeout.
    await expect(
      Promise.race([
        handleDataPlaneRequest(req, res, { db, identity, dataDir: tempDir }),
        new Promise<never>((_, reject) =>
          setTimeout(
            () =>
              reject(
                new Error(`data-plane upload handler hung (status=${status} body=${responseBody})`),
              ),
            2000,
          ),
        ),
      ]),
    ).resolves.toBe(true);

    expect(status).toBe(413);
    expect(JSON.parse(responseBody).error?.category).toBe('artifact_upload');
  });

  it('stores case-distinct artifact names as separate objects and resumes both', async () => {
    const attemptId = 'att_case_distinct';
    const now = new Date().toISOString();
    db.prepare(
      `INSERT INTO agents (id, display_name, hostname, state, capabilities_json, paired_at)
       VALUES ('ag-1', 'ag-1', 'localhost', 'idle', '{}', ?)`,
    ).run(now);
    db.prepare(
      `INSERT INTO jobs (id, client_id, client_request_id, state, created_at, updated_at, request_json)
       VALUES ('job-1', 'c', 'r', 'collecting_artifacts', ?, ?, '{}')`,
    ).run(now, now);
    db.prepare(
      `INSERT INTO job_attempts (id, job_id, ordinal, agent_id, lease_id, lease_epoch, lease_deadline, state)
       VALUES (?, 'job-1', 1, 'ag-1', 'lease-1', 1, ?, 'collecting_artifacts')`,
    ).run(attemptId, new Date(Date.now() + 60_000).toISOString());

    const contents = new Map([
      ['Report.bin', Buffer.from('first')],
      ['report.bin', Buffer.from('second')],
    ]);
    const artifacts = Array.from(contents, ([logical_name, body]) => ({
      logical_name,
      size_bytes: body.length,
      sha256: createHash('sha256').update(body).digest('hex'),
    }));
    registerArtifactExpectations(attemptId, artifacts);

    try {
      for (const [logicalName, body] of contents) {
        const token = issueDataToken(identity, {
          agent_id: 'ag-1',
          job_id: 'job-1',
          attempt_id: attemptId,
          lease_id: 'lease-1',
          lease_epoch: 1,
          op: 'artifact_upload',
          artifact_id: logicalName,
        });
        const req = Readable.from([body]) as IncomingMessage;
        req.url = `/data/v1/attempts/${attemptId}/artifacts/${logicalName}`;
        req.method = 'PUT';
        req.headers = { host: 'localhost', authorization: `Bearer ${token}` };
        let status = 0;
        const res = {
          headersSent: false,
          writeHead(code: number) {
            status = code;
            this.headersSent = true;
          },
          end() {},
        } as unknown as ServerResponse;
        await expect(
          handleDataPlaneRequest(req, res, { db, identity, dataDir: tempDir }),
        ).resolves.toBe(true);
        expect(status).toBe(200);
      }

      // The verified objects remain recoverable if publication committed before SQLite.
      db.prepare('DELETE FROM artifacts WHERE attempt_id = ?').run(attemptId);
      await expect(
        filterMissingArtifacts({ db, dataDir: tempDir }, attemptId, artifacts, () => true),
      ).resolves.toEqual([]);
      const stored = db
        .prepare('SELECT logical_name, path FROM artifacts WHERE attempt_id = ?')
        .all(attemptId) as Array<{
        logical_name: string;
        path: string;
      }>;
      expect(new Set(stored.map(({ path }) => path.toLowerCase())).size).toBe(2);
      for (const { logical_name, path } of stored) {
        await expect(readFile(path)).resolves.toEqual(contents.get(logical_name));
      }
    } finally {
      clearArtifactExpectations(attemptId);
    }
  });

  describe('resolveDataPlaneBaseUrl and extractConnectionHost', () => {
    it('uses default 127.0.0.1 when no agent or local agent connects', () => {
      const opts = {
        db: {} as unknown as ControllerDatabase,
        identity: {} as unknown as import('@rbo/shared').ControllerIdentity,
        dataDir: '',
        connectedAgents: new Map(),
        serverPort: 7411,
        controllerPublicHost: '127.0.0.1',
      };
      expect(resolveDataPlaneBaseUrl(opts)).toBe('https://127.0.0.1:7411');

      const localAgent = {
        agentId: 'agt_local',
        socket: {} as unknown as import('ws').WebSocket,
        protocolVersion: 1,
        lastHeartbeatAt: 0,
        connectionHost: '127.0.0.1',
      };
      expect(resolveDataPlaneBaseUrl(opts, localAgent)).toBe('https://127.0.0.1:7411');
    });

    it('derives reachable host from agent connectionHost when controllerPublicHost is 127.0.0.1', () => {
      const opts = {
        db: {} as unknown as ControllerDatabase,
        identity: {} as unknown as import('@rbo/shared').ControllerIdentity,
        dataDir: '',
        connectedAgents: new Map(),
        serverPort: 7411,
        controllerPublicHost: '127.0.0.1',
      };
      const remoteAgent = {
        agentId: 'agt_remote',
        socket: {} as unknown as import('ws').WebSocket,
        protocolVersion: 1,
        lastHeartbeatAt: 0,
        connectionHost: '192.168.1.150',
      };
      expect(resolveDataPlaneBaseUrl(opts, remoteAgent)).toBe('https://192.168.1.150:7411');
    });

    it('formats IPv6 connectionHost in brackets', () => {
      const opts = {
        db: {} as unknown as ControllerDatabase,
        identity: {} as unknown as import('@rbo/shared').ControllerIdentity,
        dataDir: '',
        connectedAgents: new Map(),
        serverPort: 7411,
        controllerPublicHost: '127.0.0.1',
      };
      const ipv6Agent = {
        agentId: 'agt_ipv6',
        socket: {} as unknown as import('ws').WebSocket,
        protocolVersion: 1,
        lastHeartbeatAt: 0,
        connectionHost: '2001:db8::1',
      };
      expect(resolveDataPlaneBaseUrl(opts, ipv6Agent)).toBe('https://[2001:db8::1]:7411');
    });

    it('does not fall back to a stale private LAN address when the agent is local', () => {
      const opts = {
        db: {} as unknown as ControllerDatabase,
        identity: {} as unknown as import('@rbo/shared').ControllerIdentity,
        dataDir: '',
        connectedAgents: new Map(),
        serverPort: 7411,
        controllerPublicHost: '10.255.255.1',
      };
      expect(resolveDataPlaneBaseUrl(opts)).toBe('https://127.0.0.1:7411');
      const localAgent = {
        agentId: 'agt_local',
        socket: {} as unknown as import('ws').WebSocket,
        protocolVersion: 1,
        lastHeartbeatAt: 0,
        connectionHost: '127.0.0.1',
      };
      expect(resolveDataPlaneBaseUrl(opts, localAgent)).toBe('https://127.0.0.1:7411');
    });

    it('ignores a private LAN controllerPublicHost that is not assigned locally', () => {
      const opts = {
        db: {} as unknown as ControllerDatabase,
        identity: {} as unknown as import('@rbo/shared').ControllerIdentity,
        dataDir: '',
        connectedAgents: new Map(),
        serverPort: 7411,
        controllerPublicHost: '10.255.255.1',
      };
      const remoteAgent = {
        agentId: 'agt_remote',
        socket: {} as unknown as import('ws').WebSocket,
        protocolVersion: 1,
        lastHeartbeatAt: 0,
        connectionHost: '192.168.0.105',
      };
      expect(resolveDataPlaneBaseUrl(opts, remoteAgent)).toBe('https://192.168.0.105:7411');
    });

    it('honors explicitly configured controllerPublicHost over agent connectionHost', () => {
      const opts = {
        db: {} as unknown as ControllerDatabase,
        identity: {} as unknown as import('@rbo/shared').ControllerIdentity,
        dataDir: '',
        connectedAgents: new Map(),
        serverPort: 7411,
        controllerPublicHost: 'build-controller.custom.domain',
      };
      const remoteAgent = {
        agentId: 'agt_remote',
        socket: {} as unknown as import('ws').WebSocket,
        protocolVersion: 1,
        lastHeartbeatAt: 0,
        connectionHost: '192.168.1.150',
      };
      expect(resolveDataPlaneBaseUrl(opts, remoteAgent)).toBe(
        'https://build-controller.custom.domain:7411',
      );
    });

    it('honors explicit dataPlaneBaseUrl over all other settings', () => {
      const opts = {
        db: {} as unknown as ControllerDatabase,
        identity: {} as unknown as import('@rbo/shared').ControllerIdentity,
        dataDir: '',
        connectedAgents: new Map(),
        serverPort: 7411,
        controllerPublicHost: '192.168.1.10',
        dataPlaneBaseUrl: 'https://vpn.internal:8443/',
      };
      expect(resolveDataPlaneBaseUrl(opts)).toBe('https://vpn.internal:8443');
    });

    it('extracts host from HTTP Host header or socket localAddress', () => {
      const reqWithHostHeader = {
        headers: { host: '192.168.1.50:7411' },
        socket: { localAddress: '127.0.0.1' },
      } as unknown as IncomingMessage;
      expect(extractConnectionHost(reqWithHostHeader)).toBe('192.168.1.50');

      const reqWithIpv6HostHeader = {
        headers: { host: '[2001:db8::1]:7411' },
      } as unknown as IncomingMessage;
      expect(extractConnectionHost(reqWithIpv6HostHeader)).toBe('2001:db8::1');

      const reqWithoutHostHeader = {
        headers: {},
        socket: { localAddress: '::ffff:10.0.0.5' },
      } as unknown as IncomingMessage;
      expect(extractConnectionHost(reqWithoutHostHeader)).toBe('10.0.0.5');
    });
  });
});
