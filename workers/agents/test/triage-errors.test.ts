import { AnthropicCreditError, GatewayError } from '@custodes/llm';
import { describe, expect, it } from 'vitest';
import { describeError, isInputSpecific, isRequestRefused } from '../src/agents/triage/errors.js';

describe('triage errors: guardrail blocks (ADR 0028, #136)', () => {
  it('counts a guardrail block as a refused request whatever its HTTP status', () => {
    for (const status of [400, 424, 500, 503])
      expect(isRequestRefused(new GatewayError(status, 'x', 'guardrail_response_blocked'))).toBe(
        true,
      );
    // Control: a plain 5xx or 429 is not about this issue.
    expect(isRequestRefused(new GatewayError(503, 'x', 'overloaded_error'))).toBe(false);
    expect(isRequestRefused(new GatewayError(429, 'x'))).toBe(false);
  });

  it('names the block in the digest text, without the gateway message', () => {
    const d = describeError(new GatewayError(400, 'model text here', 'guardrail_prompt_blocked'));
    expect(d).toBe('GatewayError 400 guardrail_prompt_blocked');
  });

  it('treats a credit failure as infrastructure, not an issue refusal', () => {
    const credit = new AnthropicCreditError('provider detail');
    expect(isInputSpecific(credit)).toBe(false);
    expect(isRequestRefused(credit)).toBe(false);
    expect(describeError(credit)).toBe('AnthropicCreditError 400 anthropic_credit_balance');
    expect(isRequestRefused(new GatewayError(400, 'x', 'anthropic_credit_balance'))).toBe(true);
  });
});
