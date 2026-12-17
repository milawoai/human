import { mock } from 'node:test';
import assert from 'node:assert/strict';
import { realpathSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { AcpClient } from '../acp-client';
import { AcpAgentRegistry } from '../acp-agent-registry';
import { AgentDelegationExecutor } from '@/brain/agent/worker/agent-delegation-executor';
import { JobWorkspaceGrants } from '@/motor/jobs/core/workspace-grants';

const fixture = path.resolve(__dirname, '../../../../../scripts/agent-delegation/fixtures/mock-acp-agent.mjs');
const profile = (args: string[]) => ({ id: 'mock-acp', displayName: 'Mock ACP', protocolVersion: 1 as const,
  adapterVersion: '1.0.0', executable: process.execPath, args: [fixture, ...args], env: { PATH: process.env.PATH ?? '/usr/bin:/bin' },
  nativeConfigMode: 'isolated' as const, nativeCapabilities: [] as const });

export async function verifyGenericAcpClient(): Promise<void> {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'human-acp-client-'));
  const client = new AcpClient(profile([]), cwd);
  try {
    await client.start();
    const session = await client.newSession(cwd);
    assert.equal(session, 'fixture-session');
    mock.timers.enable({ apis: ['setTimeout'] });
    const updates: string[] = [];
    const pending = client.prompt(session, 'fixture prompt', new AbortController().signal,
      message => updates.push(message), 120_000);
    mock.timers.tick(900_000);
    const result = await pending;
    mock.timers.tick(900_000);
    assert.equal(updates.length, 2, 'no reminder after completion');
    assert.match(updates[0], /未收到新进度/);
    assert.match(updates.at(-1)!, /生成报告/);
    assert.equal(result.cancelled, false);
    assert.equal(result.text, 'ACP probe passed.');
  } finally {
    mock.timers.reset();
    await client.stop();
    await rm(cwd, { recursive: true, force: true });
  }

  const timeoutClient = new AcpClient(profile(['--delay-initialize']), os.tmpdir());
  try {
    mock.timers.enable({ apis: ['setTimeout'] });
    const starting = timeoutClient.start();
    mock.timers.tick(60_001);
    await assert.rejects(starting, { code: 'ACP_REQUEST_TIMEOUT' });
  } finally {
    mock.timers.reset();
    await timeoutClient.stop();
  }

  const cancelCwd = await mkdtemp(path.join(os.tmpdir(), 'human-acp-cancel-'));
  const cancellable = new AcpClient(profile(['--cancel-test']), cancelCwd);
  try {
    await cancellable.start();
    const session = await cancellable.newSession(cancelCwd);
    const controller = new AbortController();
    const resultPromise = cancellable.prompt(session, 'cancel-test', controller.signal);
    setTimeout(() => controller.abort(), 30);
    const result = await resultPromise;
    assert.equal(result.cancelled, true);
  } finally {
    await cancellable.stop();
    await rm(cancelCwd, { recursive: true, force: true });
  }
  console.log('PASS: shared ACP Client initialize/session/prompt/stream/cancel lifecycle');

  const failureCwd = await mkdtemp(path.join(os.tmpdir(), 'human-acp-diagnostic-'));
  const failingClient = new AcpClient(profile(['--fail-session-new']), failureCwd);
  try {
    await failingClient.start();
    await assert.rejects(failingClient.newSession(failureCwd), /fixture startup failed.*credential=\[REDACTED\]/);
  } finally {
    await failingClient.stop();
    await rm(failureCwd, { recursive: true, force: true });
  }
  console.log('PASS: ACP errors retain safe detail while redacting credential patterns');

  const authCwd = await mkdtemp(path.join(os.tmpdir(), 'human-acp-auth-'));
  const authClient = new AcpClient({ ...profile(['--auth-test']), authenticationMethodId: 'fixture-credentials' }, authCwd);
  try {
    await authClient.start();
    await authClient.authenticate('fixture-credentials');
    await assert.rejects(authClient.authenticate('unadvertised'), /did not advertise authentication method/);
  } finally {
    await authClient.stop();
    await rm(authCwd, { recursive: true, force: true });
  }
  console.log('PASS: ACP profile authentication runs only for a method advertised at initialize');

  const permissionCwd = await mkdtemp(path.join(os.tmpdir(), 'human-acp-permission-'));
  const permissionClient = new AcpClient(profile(['--permission-test']), permissionCwd, async (method, params) => {
    assert.equal(method, 'session/request_permission');
    assert.equal((params as { toolCall: { kind: string } }).toolCall.kind, 'read');
    return { outcome: { outcome: 'selected', optionId: 'allow-once' } };
  });
  try {
    await permissionClient.start();
    const session = await permissionClient.newSession(permissionCwd);
    const result = await permissionClient.prompt(session, 'permission-test', new AbortController().signal);
    assert.equal(result.text, 'ACP permission passed.');
  } finally {
    await permissionClient.stop();
    await rm(permissionCwd, { recursive: true, force: true });
  }
  console.log('PASS: generic ACP Host returns explicit permission decisions to the Agent');
}

export async function verifyAgentDelegationExecutor(): Promise<void> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'human-agent-delegation-'));
  const workspace = path.join(root, 'workspace');
  const configPath = path.join(root, 'job-workspaces.json');
  const fixtureProfile = { ...profile([]), id: 'claude-code', displayName: 'Claude Code', nativeConfigMode: 'user' as const,
    nativeCapabilities: ['mcp', 'skills'] as const };
  await mkdir(workspace);
  const canonicalWorkspace = realpathSync(workspace);
  await writeFile(configPath, JSON.stringify({ version: 1, defaultWorkspaceId: 'fixture',
    workspaces: [{ id: 'fixture', path: workspace }] }));
  const profiles = new AcpAgentRegistry(); profiles.register(fixtureProfile);
  const executor = new AgentDelegationExecutor(new JobWorkspaceGrants(configPath), profiles);
  const progress: string[] = [];
  const outcome = await executor.execute({ agentId: 'claude-code', mode: 'read-only', prompt: 'fixture prompt',
    workspaceId: 'fixture', cwd: '.' }, { jobId: 'fixture-job', signal: new AbortController().signal,
    progress: async update => { progress.push(update.message); } });
  assert.equal(outcome.outcome, 'succeeded');
  assert.equal(outcome.report, 'ACP probe passed.');
  assert.deepEqual(progress, ['Claude Code 准备中', 'Claude Code 正在处理任务', 'Claude Code 正在生成报告']);
  profiles.register({ ...fixtureProfile, id: 'codex', displayName: 'Codex',
    env: { ...fixtureProfile.env, MOCK_MODE: 'read-only' } });
  const codex = await executor.execute({ agentId: 'codex', mode: 'read-only', prompt: 'fixture prompt',
    workspaceId: 'fixture', cwd: '.' }, { jobId: 'codex-job', signal: new AbortController().signal,
    progress: async () => undefined });
  assert.equal(codex.outcome, 'succeeded');
  assert.equal(codex.report, 'ACP probe passed.');
  const denied = await executor.execute({ agentId: 'claude-code', mode: 'read-only', prompt: 'fixture prompt',
    workspaceId: 'missing', cwd: '.' }, { jobId: 'denied-job', signal: new AbortController().signal,
    progress: async () => undefined });
  assert.equal(denied.outcome, 'failed');
  assert.equal(denied.error?.code, 'JOB_WORKSPACE_DENIED');

  const failingProfiles = new AcpAgentRegistry();
  failingProfiles.register({ ...fixtureProfile, args: [fixture, '--fail-session-new'] });
  const failingExecutor = new AgentDelegationExecutor(new JobWorkspaceGrants(configPath), failingProfiles);
  const startupFailure = await failingExecutor.execute({ agentId: 'claude-code', mode: 'read-only',
    prompt: 'fixture prompt', workspaceId: 'fixture', cwd: '.' }, {
    jobId: 'startup-failure-job', signal: new AbortController().signal,
    progress: async () => undefined,
  });
  assert.equal(startupFailure.outcome, 'failed');
  assert.equal(startupFailure.error?.code, 'ACP_SESSION_NEW_FAILED');
  assert.match(startupFailure.error?.message ?? '', /fixture startup failed.*credential=\[REDACTED\]/);

  const exited = new AcpAgentRegistry();
  exited.register({ ...fixtureProfile, args: [fixture, '--exit-127'] });
  const failure = await new AgentDelegationExecutor(new JobWorkspaceGrants(configPath), exited)
    .execute({ agentId: 'claude-code', mode: 'read-only', prompt: 'fixture prompt',
      workspaceId: 'fixture', cwd: '.' }, { jobId: 'exit-job', signal: new AbortController().signal,
      progress: async () => undefined });
  assert.equal(failure.error?.code, 'ACP_PROCESS_EXITED');
  assert.match(failure.error?.message ?? '', /code=127/);

  const requestedFile = path.join(root, 'outside.txt');
  await writeFile(requestedFile, 'fixture external read');
  const canonicalRequestedFile = realpathSync(requestedFile);
  const permissionProfile = { ...fixtureProfile, args: [fixture, '--permission-test'],
    env: { ...fixtureProfile.env, FIXTURE_PERMISSION_PATH: canonicalRequestedFile } };
  const permissionProfiles = new AcpAgentRegistry(); permissionProfiles.register(permissionProfile);
  const permissionExecutor = new AgentDelegationExecutor(new JobWorkspaceGrants(configPath), permissionProfiles);
  const approvalTargets: Array<{ operation: string; path: string; workspaceRoot: string }> = [];
  const permissionOutcome = await permissionExecutor.execute({ agentId: 'claude-code', mode: 'read-only',
    prompt: 'fixture permission request', workspaceId: 'fixture', cwd: '.' }, {
    jobId: 'permission-job', signal: new AbortController().signal,
    progress: async () => undefined,
    approve: async target => { approvalTargets.push(target); return true; },
  });
  assert.equal(permissionOutcome.outcome, 'succeeded', JSON.stringify(permissionOutcome));
  assert.deepEqual(approvalTargets, [{ operation: 'read', path: canonicalRequestedFile, workspaceRoot: canonicalWorkspace }]);
  await rm(root, { recursive: true, force: true });
  console.log('PASS: generic Agent Delegation Job executor uses profile registry and authorized workspace');
}
