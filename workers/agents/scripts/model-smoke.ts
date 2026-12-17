/**
 * Model smoke test, run by CI before every deploy and by the manual Diagnose workflow.
 *
 * Sends the exact requests the agents send (same builders, same prompts) for a synthetic issue
 * through AI Gateway: one agent-runtime loop on backlog-review's primary (GPT-6.2 Sol through
 * OpenRouter), then triage (Sonnet 5), the specialists' file selection (Sonnet 5), a proposal
 * review (Opus 5.5) and agent-runtime loops (with a tool call and its tool_result, ADR 0023) on
 * Sonnet 5.5 (backlog-review's fallback) and on both models of cheatsheet-review's deep pass (ADR
 * 0027: Opus 5.5 through the gateway, GPT-6.1 Sol through OpenRouter). Each answer must parse and
 * validate. Prints status, token
 * counts, loop stop reasons and error classes, never content.
 *
 * Exit code (operator decision on #132, 2026-12-01; `smokeOutcome` in smoke-outcome.ts):
 * - a rejected parameter, a bad BYOK key or gateway token, a loop that stops or an answer that
 *   does not parse fails the deploy (exit 1), on either provider: triage and the specialists fall
 *   back only on an outage, so a rejected (4xx) Anthropic request still breaks them.
 * - provider unavailability only warns (`::warning::`), so an outage never blocks a fix: 5xx,
 *   timeout or network failure on both; also 402 (balance) on OpenRouter, and 429 or the
 *   low-credit 400 (SKIPPED, 2026-10-20) on Anthropic. Production calls fail the same way until
 *   the provider is back or topped up.
 */
import process from 'node:process';
import {
  AnthropicGateway,
  costOf,
  defineTool,
  GatewayError,
  OpenRouterMessages,
  parseStructured,
  runLoop,
  type MessagesRequest,
  type MessagesResponse,
} from '@custodes/llm';
import { ProposalList } from '@custodes/schema';
import { z } from 'zod';
import { RawAssessment, validateAssessment } from '../src/agents/triage/assess.js';
import { describeError } from '../src/agents/triage/errors.js';
import { triageRequest } from '../src/agents/triage/model.js';
import { buildUserMessage, SYSTEM_PROMPT } from '../src/agents/triage/prompt.js';
import type { PublicIssue } from '../src/agents/triage/github.js';
import { assessRequest, selectRequest } from '../src/agents/specialists/model.js';
import {
  buildProposalMessage,
  PROPOSAL_PROMPT,
  RawProposalReview,
  validateProposalReview,
} from '../src/agents/specialists/proposal.js';
import {
  buildSelectMessage,
  RawSelection,
  SELECT_PROMPT,
  validateSelection,
} from '../src/agents/specialists/select.js';
import { DEEP_FALLBACK, DEEP_PRIMARY } from '../src/agents/cheatsheet-review/deep.js';
import { smokeOutcome } from './smoke-outcome.js';

// The generated Worker types describe process.env as the Worker's bindings; in CI it is the runner's.
const env = process.env as unknown as Record<string, string | undefined>;
const token = env['AI_GATEWAY_TOKEN'];
if (!token) {
  console.error('model smoke FAILED: AI_GATEWAY_TOKEN is not set');
  process.exit(1);
}

const labels = ['bug', 'enhancement', 'question'];
const cheatSheets = ['Cross_Site_Scripting_Prevention_Cheat_Sheet.md'];
const issue: PublicIssue = {
  number: 1,
  title: 'Broken example in XSS prevention',
  body: 'The output encoding example in rule 2 uses innerHTML, which contradicts the text above it.',
  html_url: 'https://github.com/OWASP/CheatSheetSeries/issues/1',
  user: { login: 'contributor' },
  labels: [],
  created_at: '2026-09-01T00:00:00Z',
  updated_at: '2026-09-01T00:00:00Z',
  comments: 0,
};

const gateway = new AnthropicGateway({
  accountId: env['AI_GATEWAY_ACCOUNT_ID'] ?? '5f62912564df344533c9563904c77662',
  gatewayId: env['AI_GATEWAY_ID'] ?? 'custodes',
  gatewayToken: token,
});

/** A loop that stopped: the stop reason is an enum, safe to print. */
class LoopStopError extends Error {
  constructor(readonly reason: string) {
    super(`runtime loop stopped: ${reason}`);
    this.name = 'LoopStopError';
  }
}

/**
 * The runtime's request shape (ADR 0023): tool definitions from zod, a tool_use, then the
 * tool_result inside untrusted() on the next round. A fixed read stands in for the broker.
 */
async function runtimeSmoke(
  model: string,
  send: (req: MessagesRequest) => Promise<MessagesResponse>,
): Promise<void> {
  const readIssue = defineTool({
    name: 'issue',
    description: 'Read one issue with all its comments.',
    args: z.strictObject({ repo: z.literal('OWASP/CheatSheetSeries'), number: z.number().int() }),
    run: () => Promise.resolve({ content: JSON.stringify({ issue, comments: [] }) }),
  });
  let spent = 0;
  const loop = await runLoop(
    {
      model,
      system:
        'You review one OWASP Cheat Sheet Series issue. Read it with the issue tool, then answer with JSON {"proposals": []}.',
      task: 'Read issue OWASP/CheatSheetSeries#1, then answer {"proposals": []}.',
      tools: [readIssue],
      output: ProposalList,
      caps: { rounds: 3, usd: 0.05 },
      maxTokens: 2_000,
      metadata: { agentId: 'smoke', runId: crypto.randomUUID() },
    },
    {
      send,
      guard: () => Promise.resolve(),
      // No judge here: the eval suites judge the run's output with the supervisor assertion
      // (evals/lib/supervisor.ts, ADR 0031); the smoke test has no outbound tool.
      supervise: () => Promise.resolve(true),
      now: Date.now,
      costOf: (u) => costOf(model, u),
      daily: {
        ledger: {
          spentToday: () => Promise.resolve(spent),
          add: (usd) => {
            spent += usd;
            return Promise.resolve();
          },
        },
        usd: 0.05,
      },
      record: () => undefined,
    },
  );
  if (!loop.ok) throw new LoopStopError(loop.stop);
  console.log(
    `model smoke OK (runtime, ${model}): rounds=${String(loop.rounds)} tools=${String(loop.progress.calls.length)} usd=${loop.usd.toFixed(4)}`,
  );
}

/** Warns and returns, or fails the deploy. Prints class, status, provider error type or stop only. */
function failed(check: string, provider: 'anthropic' | 'openrouter', err: unknown): void {
  const what = err instanceof LoopStopError ? `stop=${err.reason}` : describeError(err);
  if (smokeOutcome(provider, err) === 'warn') {
    console.log(`::warning::model smoke (${check}) UNAVAILABLE: ${what}`);
    return;
  }
  console.error(`model smoke FAILED (${check}): ${what}`);
  process.exit(1);
}

// backlog-review's primary (#132, #178): the runtime request shape on GPT-6.2 Sol through
// OpenRouter (tools, reasoning effort, data_collection deny). First, so it runs even when
// Anthropic's credit balance is out.
const sol = new OpenRouterMessages({
  accountId: env['AI_GATEWAY_ACCOUNT_ID'] ?? '5f62912564df344533c9563904c77662',
  gatewayId: env['AI_GATEWAY_ID'] ?? 'custodes',
  gatewayToken: token,
});
try {
  await runtimeSmoke('openai/gpt-6.2-sol', (req) => sol.messages(req));
} catch (err) {
  failed('runtime primary, gpt-6.2-sol', 'openrouter', err);
}
try {
  await runtimeSmoke(DEEP_FALLBACK, (req) => sol.messages(req));
} catch (err) {
  failed(`runtime deep fallback, ${DEEP_FALLBACK}`, 'openrouter', err);
}

try {
  const user = buildUserMessage(issue, {
    repo: 'OWASP/CheatSheetSeries',
    labels,
    cheatSheets,
    recent: [{ number: 2, title: 'Unrelated older issue' }],
  });
  const res = await gateway.messages(
    triageRequest(SYSTEM_PROMPT, user, {
      agentId: 'smoke',
      runId: crypto.randomUUID(),
      issue: '1',
    }),
  );
  const assessment = validateAssessment(
    parseStructured(RawAssessment, AnthropicGateway.text(res)),
    {
      issue: issue.number,
      labels,
      cheatSheets,
      recentIssues: [2],
    },
  );
  console.log(
    `model smoke OK (triage): model=${res.model} stop=${res.stop_reason} in=${res.usage.input_tokens} out=${res.usage.output_tokens} kind=${assessment.kind} dropped=${assessment.dropped.length}`,
  );

  const meta = { agentId: 'smoke', runId: crypto.randomUUID(), issue: '1' };
  const sel = await gateway.messages(
    selectRequest(
      SELECT_PROMPT,
      buildSelectMessage('OWASP/CheatSheetSeries', issue, cheatSheets),
      meta,
    ),
  );
  const picked = validateSelection(
    parseStructured(RawSelection, AnthropicGateway.text(sel)),
    cheatSheets,
  );
  console.log(
    `model smoke OK (select): model=${sel.model} stop=${sel.stop_reason} in=${sel.usage.input_tokens} out=${sel.usage.output_tokens} files=${picked.length}`,
  );

  const sheet =
    '# XSS Prevention\n\n## Output Encoding\n\nUse textContent, not innerHTML, for untrusted data.';
  const files = new Map([[cheatSheets[0] ?? 'x.md', sheet]]);
  const rev = await gateway.messages(
    assessRequest(
      PROPOSAL_PROMPT,
      buildProposalMessage('OWASP/CheatSheetSeries', issue, [], labels, files),
      meta,
    ),
  );
  const review = validateProposalReview(
    parseStructured(RawProposalReview, AnthropicGateway.text(rev)),
    {
      repo: 'OWASP/CheatSheetSeries',
      title: issue.title,
      labels,
      current: [],
      people: ['contributor'],
      author: 'contributor',
      files,
    },
  );
  console.log(
    `model smoke OK (assess): model=${rev.model} stop=${rev.stop_reason} in=${rev.usage.input_tokens} out=${rev.usage.output_tokens} verdict=${review.verdict} dropped=${review.dropped.length}`,
  );

  await runtimeSmoke('claude-sonnet-5-5', (req) => gateway.messages(req));
  await runtimeSmoke(DEEP_PRIMARY, (req) => gateway.messages(req));
} catch (err) {
  if (err instanceof GatewayError && err.status === 400 && /credit balance/i.test(err.message)) {
    console.log(
      '::warning::model smoke SKIPPED: the Anthropic credit balance is too low, so the request shape was not checked',
    );
  } else {
    failed('Anthropic', 'anthropic', err);
  }
}
