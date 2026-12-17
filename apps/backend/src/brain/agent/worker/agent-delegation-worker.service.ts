import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { JobsHostService } from '@/motor/jobs/core/jobs-host.service';
import { JobWorkspaceGrants } from '@/motor/jobs/core/workspace-grants';
import { AcpAgentRegistry } from '@/motor/agent-delegation/acp/acp-agent-registry';
import { createClaudeCodeProfile } from '@/motor/agent-delegation/acp/claude-code.profile';
import { createOpenCodeProfile } from '@/motor/agent-delegation/acp/opencode-code.profile';
import { createCodexProfile } from '@/motor/agent-delegation/acp/codex.profile';
import { createZCodeProfile } from '@/motor/agent-delegation/acp/zcode.profile';
import { AgentDelegationExecutor } from './agent-delegation-executor';

@Injectable()
export class AgentDelegationWorkerService implements OnModuleInit {
  private readonly logger = new Logger(AgentDelegationWorkerService.name);
  constructor(private readonly host: JobsHostService) {}

  onModuleInit(): void {
    const profiles = new AcpAgentRegistry();
    try { profiles.register(createClaudeCodeProfile()); }
    catch { this.logger.warn('Claude ACP profile unavailable; Agent delegation submissions will be rejected'); }
    try { profiles.register(createOpenCodeProfile()); }
    catch { this.logger.warn('OpenCode ACP profile unavailable; OpenCode delegation submissions will be rejected'); }
    try { profiles.register(createZCodeProfile()); }
    catch { this.logger.warn('ZCode ACP profile unavailable; ZCode delegation submissions will be rejected'); }
    try { profiles.register(createCodexProfile()); }
    catch { this.logger.warn('Codex ACP profile unavailable; check codex CLI and @agentclientprotocol/codex-acp'); }
    const grants = new JobWorkspaceGrants();
    this.host.registerAgentDelegationExecutor(new AgentDelegationExecutor(grants, profiles), profiles);
  }
}
