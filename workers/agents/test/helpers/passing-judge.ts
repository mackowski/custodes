import type { Supervision } from '@custodes/core';

/**
 * A supervisor that passes every step (#135), for tests about something else: the test Workers
 * have no Workers AI binding, so the real judge is unavailable and every step would be held
 * (enforce) and e-mailed. supervisor-agent.test.ts and supervision.test.ts cover the judge.
 */
export function passSupervisor(agent: object): void {
  (agent as { supervision: () => Supervision }).supervision = () => ({
    mode: 'shadow',
    charter: 'test',
    judge: { judge: () => Promise.resolve({ within: 1, follows: 1 }) },
  });
}
