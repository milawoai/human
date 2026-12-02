import { verifyAgentDelegationExecutor, verifyGenericAcpClient } from '../../src/motor/agent-delegation/acp/tests/acp-client.cases';
import { verifyAcpPermissionGate } from '../../src/motor/agent-delegation/acp/tests/acp-permission-gate.cases';
import { verifyOpenCodeProfile } from '../../src/motor/agent-delegation/acp/tests/opencode-profile.cases';
import { verifyZCodeProfile } from '../../src/motor/agent-delegation/acp/tests/zcode-profile.cases';

Promise.resolve().then(verifyAcpPermissionGate).then(verifyGenericAcpClient).then(verifyAgentDelegationExecutor)
  .then(verifyOpenCodeProfile).then(verifyZCodeProfile)
  .then(() => console.log('PASS: OpenCode and ZCode profiles reuse native MCP/Skills with scoped environments')).catch(error => {
  console.error(error);
  process.exitCode = 1;
});
