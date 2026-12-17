import { lstatSync, realpathSync } from 'node:fs';
import { isAbsolute, relative, sep } from 'node:path';
import { JobError } from '@/motor/jobs/jobs.errors';
import type { AgentDelegationSpec, JobExecutionContext, JobExecutor, WorkerOutcome } from '@/motor/jobs/jobs.types';
import { JobWorkspaceGrants } from '@/motor/jobs/core/workspace-grants';
import type { AcpAgentRegistry } from '@/motor/agent-delegation/acp/acp-agent-registry';
import { AcpClient } from '@/motor/agent-delegation/acp/acp-client';
import { AcpError } from '@/motor/agent-delegation/acp/acp-errors';
import { decideAcpReadPermission } from '@/motor/agent-delegation/acp/acp-permission-gate';
import { WorkspacePolicy } from './workspace-policy';
import { workspaceApproval } from './workspace-approval';

export class AgentDelegationExecutor implements JobExecutor<'agent-delegation'> {
  constructor(private readonly grants: JobWorkspaceGrants, private readonly agents: AcpAgentRegistry) {}

  async execute(spec: AgentDelegationSpec, context: JobExecutionContext): Promise<WorkerOutcome> {
    const { signal } = context;
    if (signal.aborted) return { outcome: 'cancelled' };
    let client: AcpClient | undefined;
    try {
      const grant = this.grants.resolve(spec.workspaceId, spec.workspace);
      const assertGrant = () => {
        const current = this.grants.resolve(grant.id);
        if (current.root !== grant.root) throw new JobError('JOB_WORKSPACE_DENIED', 'Job workspace authorization changed');
      };
      const policy = new WorkspacePolicy(grant.root, assertGrant);
      const cwd = policy.authorizeCwd(spec.cwd);
      const profile = this.agents.require(spec.agentId);
      await context.progress({ message: `${profile.displayName} 准备中` });
      if (signal.aborted) return { outcome: 'cancelled' };
      let sessionId: string | undefined;
      const approvePath = workspaceApproval(policy, cwd, signal, context.approve);
      client = new AcpClient(profile, cwd, (method, params) => {
        if (!sessionId) return Promise.resolve({ outcome: { outcome: 'cancelled' } });
        return decideAcpReadPermission(method, params, sessionId, async requestedPath => {
          try {
            assertGrant();
            if (!isAbsolute(requestedPath) || realpathSync(requestedPath) !== requestedPath) return false;
            const info = lstatSync(requestedPath);
            if (info.isSymbolicLink() || !info.isFile() || info.nlink !== 1) return false;
            const local = relative(grant.root, requestedPath);
            const inside = local !== '..' && !local.startsWith(`..${sep}`) && !isAbsolute(local);
            if (!inside) await approvePath('read', requestedPath);
            assertGrant();
            return true;
          } catch { return false; }
        });
      });
      await client.start(context.recordExternalProcess);
      if (profile.authenticationMethodId) await client.authenticate(profile.authenticationMethodId);
      assertGrant();
      sessionId = await client.newSession(cwd);
      if (signal.aborted) return { outcome: 'cancelled' };
      await context.progress({ message: `${profile.displayName} 正在处理任务` });
      const result = await client.prompt(sessionId, spec.prompt, signal, activity => {
        // Never forward raw tool arguments, model output or private reasoning to progress events.
        void context.progress({ message: `${profile.displayName} ${activity}` }).catch(() => undefined);
      });
      assertGrant();
      if (result.cancelled || signal.aborted) return { outcome: 'cancelled' };
      if (!result.text) return { outcome: 'failed', error: {
        code: 'AGENT_EMPTY_RESULT', message: `${profile.displayName} did not return a text report`,
      } };
      return { outcome: 'succeeded', report: result.text };
    } catch (error) {
      if (signal.aborted) return { outcome: 'cancelled' };
      if (error instanceof JobError || error instanceof AcpError) {
        return { outcome: 'failed', error: { code: error.code, message: error.message } };
      }
      return { outcome: 'failed', error: {
        code: 'AGENT_EXECUTION_FAILED', message: 'ACP 委派执行异常，未收到可用的错误详情',
      } };
    } finally {
      if (client) await client.stop();
    }
  }
}
