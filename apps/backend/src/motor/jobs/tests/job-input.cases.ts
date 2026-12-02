import assert from 'node:assert/strict';
import { parseSubmitJob, fingerprintJob } from '../core/job-input';
import { JobError } from '../jobs.errors';
import { configuredJobJsonBodyLimit, configuredJobPromptMaxChars } from '../jobs.config';
import { payloadLogSummary } from '../../../neural/neural-http/payload-log';
import { AcpAgentRegistry } from '@/motor/agent-delegation/acp/acp-agent-registry';

const input = { idempotencyKey: 'request-1', kind: 'pi-workspace', spec: { prompt: 'Read README', workspaceId: 'grant-a', cwd: '.' } };
assert.doesNotThrow(() => parseSubmitJob(input), 'workspace jobs use an authorized workspace ID and relative cwd');
const parsed = parseSubmitJob(input);
assert.deepEqual(parsed, input);
assert.notEqual(parsed.spec, input.spec, 'validated DTO must not retain caller-owned objects');
const pathSelected = parseSubmitJob({ ...input, spec: { prompt: 'Read README', workspace: '/approved/project', cwd: '.' } }) as
  ReturnType<typeof parseSubmitJob> & { spec: { workspace?: string } };
assert.equal(pathSelected.spec.workspace, '/approved/project', 'an absolute path may select a previously authorized workspace');
assert.equal(fingerprintJob(parsed), fingerprintJob(parseSubmitJob({
  spec: { cwd: '.', workspaceId: 'grant-a', prompt: 'Read README' }, kind: 'pi-workspace', idempotencyKey: 'another-key',
})), 'key and property order do not change execution identity');
for (const spec of [
  { ...input.spec, prompt: 'Read package.json' },
  { ...input.spec, cwd: 'src' },
  { ...input.spec, workspaceId: 'grant-b' },
  { ...input.spec, profileName: 'other' },
]) assert.notEqual(fingerprintJob(parsed), fingerprintJob(parseSubmitJob({ ...input, spec })));

const invalid: unknown[] = [null, [], {}, { ...input, kind: 'shell' },
  { ...input, idempotencyKey: '' }, { ...input, idempotencyKey: 'x'.repeat(129) },
  { ...input, scopeKey: 'spoof' }, { ...input, signal: {} },
  ...[{ prompt: ' ' }, { cwd: '../escape' }, { cwd: '/absolute/path' }, { cwd: 'a\0b' }, { workspaceId: '' }, { workspace: '' },
    { workspace: 'relative/path' }, { profileName: '' },
    { allowedTools: ['bash'] }, { prompt: 1 }].map(change => ({ ...input, spec: { ...input.spec, ...change } })),
];
for (const value of invalid) assert.throws(() => parseSubmitJob(value),
  (error: unknown) => error instanceof JobError && error.code === 'JOB_INVALID_INPUT');
assert.equal(parsed.spec.prompt, 'Read README');
const claudeJob = parseSubmitJob({ idempotencyKey: 'claude-request-1', kind: 'agent-delegation', spec: {
  agentId: 'claude-code', mode: 'read-only', prompt: 'Analyze README', workspaceId: 'grant-a', cwd: '.',
} }) as unknown as { idempotencyKey: string; kind: 'agent-delegation'; spec: {
  agentId: 'claude-code'; mode: 'read-only'; prompt: string; workspaceId: string; cwd: string;
} };
assert.equal(claudeJob.kind, 'agent-delegation', 'Claude delegation is a distinct persisted Job kind');
assert.equal(claudeJob.spec.agentId, 'claude-code');
assert.equal(claudeJob.spec.mode, 'read-only');
assert.notEqual(fingerprintJob(claudeJob as unknown as Parameters<typeof fingerprintJob>[0]), fingerprintJob(parseSubmitJob({
  ...claudeJob, idempotencyKey: 'claude-request-2', spec: { ...claudeJob.spec, workspaceId: 'grant-b' },
})), 'delegated Agent fingerprint includes workspace');
const futureAgent = parseSubmitJob({ ...claudeJob, spec: { ...claudeJob.spec, agentId: 'future-agent' } }) as
  unknown as { spec: { agentId: string } };
assert.equal(futureAgent.spec.agentId, 'future-agent', 'Job contract stays Agent-neutral for registry-approved profiles');
assert.throws(() => parseSubmitJob({ ...claudeJob, spec: { ...claudeJob.spec, agentId: '../arbitrary-cli' } }),
  (error: unknown) => error instanceof JobError && error.code === 'JOB_INVALID_INPUT');
assert.throws(() => parseSubmitJob({ ...claudeJob, spec: { ...claudeJob.spec, mode: 'write' } }),
  (error: unknown) => error instanceof JobError && error.code === 'JOB_INVALID_INPUT');
const agentRegistry = new AcpAgentRegistry();
const claudeProfile = { id: 'claude-code', displayName: 'Claude Code', protocolVersion: 1 as const,
  adapterVersion: '0.113.0', executable: process.execPath, args: [], env: {}, nativeConfigMode: 'user' as const,
  nativeCapabilities: ['mcp', 'skills'] as const };
agentRegistry.register(claudeProfile);
assert.equal(agentRegistry.require('claude-code').displayName, 'Claude Code');
assert.throws(() => agentRegistry.require(futureAgent.spec.agentId),
  (error: unknown) => error instanceof JobError && error.code === 'JOB_EXECUTOR_UNAVAILABLE',
  'syntactically valid future Agent IDs still cannot execute until host registers a fixed profile');
assert.throws(() => agentRegistry.register({ ...claudeProfile, executable: 'claude' }),
  (error: unknown) => error instanceof JobError && error.code === 'JOB_INVALID_INPUT');
assert.equal(parseSubmitJob({ ...input, spec: { ...input.spec, prompt: 'x'.repeat(41) } }, 41).spec.prompt.length, 41);
assert.throws(() => parseSubmitJob({ ...input, spec: { ...input.spec, prompt: 'x'.repeat(42) } }, 41),
  (error: unknown) => error instanceof JobError && error.code === 'JOB_INVALID_INPUT');
assert.equal(configuredJobPromptMaxChars({}), 100_000);
assert.equal(configuredJobPromptMaxChars({ HUMAN_JOB_PROMPT_MAX_CHARS: '250000' }), 250_000);
assert.equal(configuredJobPromptMaxChars({ HUMAN_JOB_PROMPT_MAX_CHARS: '0' }), undefined);
assert.equal(configuredJobJsonBodyLimit({}), '416384b');
assert.equal(configuredJobJsonBodyLimit({ HUMAN_JOB_PROMPT_MAX_CHARS: '250000' }), '1016384b');
const sensitivePayload = { prompt: 'secret prompt must not be logged', cwd: '/private/project' };
const payloadLog = payloadLogSummary(sensitivePayload);
assert.match(payloadLog, /payloadType=object/);
assert.doesNotMatch(payloadLog, /secret prompt|private\/project/);
console.log('PASS: input validation and stable execution fingerprint');
