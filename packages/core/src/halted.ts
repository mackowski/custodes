/** The kill switch stopped an agent (ADR 0004); thrown by `CustodesAgent.guard()`. */
export class AgentHaltedError extends Error {
  constructor(agentId: string, reason?: string) {
    super(`agent ${agentId} is halted${reason ? `: ${reason}` : ''}`);
    this.name = 'AgentHaltedError';
  }
}
