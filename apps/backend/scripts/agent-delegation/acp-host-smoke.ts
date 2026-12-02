import { verifyAgentDelegationExecutor, verifyGenericAcpClient } from '../../src/motor/agent-delegation/acp/tests/acp-client.cases';
import { verifyAcpPermissionGate } from '../../src/motor/agent-delegation/acp/tests/acp-permission-gate.cases';
import { verifyOpenCodeProfile } from '../../src/motor/agent-delegation/acp/tests/opencode-profile.cases';

Promise.resolve().then(verifyAcpPermissionGate).then(verifyGenericAcpClient).then(verifyAgentDelegationExecutor)
  .then(verifyOpenCodeProfile).then(() => console.log('PASS: OpenCode profile reuses native user MCP/Skills with a scoped environment')).catch(error => {
  console.error(error);
  process.exitCode = 1;
});
