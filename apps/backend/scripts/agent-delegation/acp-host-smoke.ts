import { verifyAgentDelegationExecutor, verifyGenericAcpClient } from '../../src/motor/agent-delegation/acp/tests/acp-client.cases';
import { verifyAcpPermissionGate } from '../../src/motor/agent-delegation/acp/tests/acp-permission-gate.cases';

Promise.resolve().then(verifyAcpPermissionGate).then(verifyGenericAcpClient).then(verifyAgentDelegationExecutor).catch(error => {
  console.error(error);
  process.exitCode = 1;
});
