import { describe, expect, it } from 'vitest';
import { appendTrailers, llmDisclosure } from '../src/trailers.js';

describe('trailers', () => {
  it('appends the machine-readable trailer', () => {
    const body = appendTrailers('Thanks for the report.', {
      agentId: 'triage',
      agentVersion: '0.1.0',
      attestationId: '9d7c1e9e-2b1a-4b6e-9a2e-1f7d1c2b3a44',
    });
    expect(body).toContain('Custodes-Agent: triage@0.1.0');
    expect(body).toContain(
      '<!--\nCustodes-Agent: triage@0.1.0\nCustodes-Attestation: 9d7c1e9e-2b1a-4b6e-9a2e-1f7d1c2b3a44\n-->',
    );
  });
});

describe('hidden trailers', () => {
  const input = {
    agentId: 'triage-apply',
    agentVersion: '0.1.0',
    attestationId: '9d7c1e9e-2b1a-4b6e-9a2e-1f7d1c2b3a44',
    verifyUrl: 'https://example.test/verify',
  };
  it('has no visible footer but keeps the HTML comment', () => {
    const body = appendTrailers('Hello.', { ...input, visibility: 'hidden' });
    expect(body).not.toContain('<sub>');
    expect(body).not.toContain('---');
    expect(body).not.toContain('verify');
    expect(body).toContain('<!--\nCustodes-Agent: triage-apply@0.1.0');
    expect(body).toContain(`Custodes-Attestation: ${input.attestationId}\n-->`);
  });
  it('is visible by default', () => {
    const body = appendTrailers('Hello.', input);
    expect(body).toContain('<sub>');
    expect(body).toContain(`[verify](https://example.test/verify/${input.attestationId})`);
  });
});

describe('llm disclosure (ADR 0033)', () => {
  const input = {
    agentId: 'backlog-review',
    agentVersion: '0.4.0',
    attestationId: '9d7c1e9e-2b1a-4b6e-9a2e-1f7d1c2b3a44',
    verifyUrl: 'https://example.test/verify',
    visibility: 'llm' as const,
    disclosure: { model: 'openai/gpt-6.2-sol', operatorLogin: 'mackowski' },
  };
  const block =
    '<details><summary>🤖 LLM-assisted</summary>\n\n' +
    'Drafted with an LLM on behalf of [mackowski](https://github.com/mackowski) · ' +
    'model `openai/gpt-6.2-sol` · backlog-review `0.4.0` · ' +
    '[attestation](https://example.test/verify/9d7c1e9e-2b1a-4b6e-9a2e-1f7d1c2b3a44)\n</details>';
  const hidden =
    '<!--\nCustodes-Agent: backlog-review@0.4.0\nCustodes-Attestation: 9d7c1e9e-2b1a-4b6e-9a2e-1f7d1c2b3a44\n-->';

  it('ends the body with the exact block, then the hidden trailer, and no visible footer', () => {
    const body = appendTrailers('Any update on this?  \n', input);
    expect(body).toBe(`Any update on this?\n\n${block}\n${hidden}`);
    expect(llmDisclosure(input)).toBe(block);
    expect(body).not.toContain('<sub>');
    expect(body).not.toContain('🛡️');
    expect(body).not.toContain('\n---\n');
    // A profile link, never a mention that would notify the operator.
    expect(body).not.toContain('@mackowski');
  });

  it('never posts without its disclosure', () => {
    const { disclosure: _d, ...bare } = input;
    expect(() => appendTrailers('x', bare)).toThrow('llm trailer needs its disclosure');
  });
});
