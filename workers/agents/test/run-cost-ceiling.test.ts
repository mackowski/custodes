// AISVS 9.1.2: the worst-case spend of one run of each older agent, computed from code constants
// (calls per run, fallbacks and retries included, input bounds and max_tokens) and the prices in
// packages/llm/src/prices.ts, held under a named cap. A change that raises an imported budget
// constant, model or price fails here and has to raise the cap on purpose; call counts are written
// here by hand, so a new call site needs this test updated with it. backlog-review and self-improvement are not here:
// their runtime enforces a USD cap per run itself (packages/llm/src/runtime.ts).
//
// Method, deliberately pessimistic:
// - every call reads its largest possible input and writes its whole max_tokens (thinking included);
// - CHARS_PER_TOKEN = 3: English prose and Markdown run near 4 characters a token, code and JSON
//   lower; 3 overestimates the tokens of everything these agents send;
// - a refused request (HTTP 429, the BYOK alias retry in gateway.ts, a guardrail block) is not
//   billed by the provider, so only the calls that can produce an answer are counted;
// - a model without a price in prices.ts is priced from OTHER_PRICES below, or else at the highest
//   rate known here (UNPRICED_RATE), which is above every model these agents call.
//
// Constants the agents do not export, in files whose change runs a paid eval suite
// (evals/select-suites.ts), are duplicated here and pinned against the source text, so the copy
// cannot drift silently.
import { describe, expect, it } from 'vitest';
import { JEV_STATE_MAX_CHARS, MODELS, PRICES_USD_PER_MTOK, REVIEW_MODELS } from '@custodes/llm';
import inputSource from '../src/agents/cheatsheet-review/input.ts?raw';
import requestsSource from '../src/agents/cheatsheet-review/requests.ts?raw';
import snapshotSource from '../src/agents/cheatsheet-review/snapshot.ts?raw';
import proposalSource from '../src/agents/specialists/proposal.ts?raw';
import {
  OUTAGE_FALLBACK_MIN_TOKENS,
  OUTAGE_FALLBACK_MODEL,
} from '../src/agents/outage-fallback.js';
import { MAX_EVALUATIONS_PER_RUN } from '../src/agents/pr-gate.js';
import { APPROVAL_QUESTIONS } from '../src/agents/pr-gate/approval.js';
import { MINOR_QUESTIONS } from '../src/agents/pr-gate/minor.js';
import { triageRequest } from '../src/agents/triage/model.js';
import { buildUserMessage, SYSTEM_PROMPT } from '../src/agents/triage/prompt.js';
import { MAX_PER_RUN } from '../src/agents/triage/run.js';
import { assessRequest, selectRequest } from '../src/agents/specialists/model.js';
import { buildSelectMessage, SELECT_PROMPT } from '../src/agents/specialists/select.js';
import { MAX_REFERENCED, PROPOSAL_PROMPT } from '../src/agents/specialists/proposal.js';
import { AROUND_CHARS, HEAD_CHARS, MAX_CLAIMS } from '../src/agents/cheatsheet-review/claims.js';
import { relatedSheets } from '../src/agents/cheatsheet-review/input.js';
import {
  LINEUP,
  WORKERS_AI_MAX_TOKENS,
  type Role,
} from '../src/agents/cheatsheet-review/lineup.js';
import {
  LINK_AUDIT_CHARS,
  MAX_EXTERNAL_LINKS,
  MAX_EXTRA_CITATIONS,
} from '../src/agents/cheatsheet-review/links.js';
import {
  JUDGE_PROMPT,
  LINK_PROMPT,
  reviewerPrompt,
  SCOPE_PROMPT,
  VERIFIER_PROMPT,
} from '../src/agents/cheatsheet-review/prompts.js';
import { MAX_REVIEW_REFS } from '../src/agents/cheatsheet-review/refs.js';
import { MAX_REQUESTS } from '../src/agents/cheatsheet-review/requests.js';
import { fallbackAfterMaxTokens } from '../src/agents/cheatsheet-review/runner.js';
import { REVIEWERS_FOR, type ReviewerRole } from '../src/agents/cheatsheet-review/scope.js';

/** USD per million tokens. */
interface Rate {
  input: number;
  output: number;
}

const CHARS_PER_TOKEN = 3;
const META = { agentId: 'cost', runId: 'cost' };

/**
 * Prices of models these agents call that prices.ts does not list (it lists only what the runtime
 * meters). Claude: the claude-api reference (cached 2026-11-03); Haiku 5.5 at its rate for prompts
 * over 100k tokens. Jev and Clef: ADR 0015 (input only, output free). Add the row to prices.ts
 * instead when the runtime starts metering one of them.
 */
const OTHER_PRICES: Readonly<Record<string, Rate>> = {
  'claude-sonnet-5': { input: 2, output: 10 },
  'claude-haiku-5-5': { input: 0.5, output: 2.5 },
  [MODELS.decision]: { input: 0.04, output: 0 },
  [MODELS.decisionShadow]: { input: 0.24, output: 0 },
};

/**
 * The OpenRouter and Workers AI review models (GPT-6 Astra and Luna, Muse Spark, DeepSeek V4.1
 * Flash, gpt-oss-20b) have no price in the repository: they are priced at the highest rate known
 * here, an upper bound for each of them.
 */
const UNPRICED_RATE: Rate = Object.values({ ...PRICES_USD_PER_MTOK, ...OTHER_PRICES }).reduce(
  (a, b) => ({ input: Math.max(a.input, b.input), output: Math.max(a.output, b.output) }),
);

function rate(model: string): Rate {
  return (
    (Object.hasOwn(PRICES_USD_PER_MTOK, model) ? PRICES_USD_PER_MTOK[model] : undefined) ??
    (Object.hasOwn(OTHER_PRICES, model) ? OTHER_PRICES[model] : undefined) ??
    UNPRICED_RATE
  );
}

interface Call {
  model: string;
  inputChars: number;
  maxTokens: number;
}

const usd = (c: Call) => {
  const r = rate(c.model);
  return (Math.ceil(c.inputChars / CHARS_PER_TOKEN) * r.input + c.maxTokens * r.output) / 1e6;
};
const total = (calls: readonly Call[]) => calls.reduce((n, c) => n + usd(c), 0);

/**
 * A call with its outage fallback (outage-fallback.ts, #231): the Anthropic call, counted as billed
 * (a timeout may have run to the end), then the same input on Sol with its larger budget.
 */
const withOutageFallback = (c: Call): Call[] => [
  c,
  {
    model: OUTAGE_FALLBACK_MODEL,
    inputChars: c.inputChars,
    maxTokens: Math.max(c.maxTokens, OUTAGE_FALLBACK_MIN_TOKENS),
  },
];

/** A name of the longest length the prompts keep (`safeName` cuts at 100). */
const NAME = 'N'.repeat(100);
/** GitHub's contents API lists at most 1,000 entries of a directory (the cheat sheet list). */
const MAX_SHEET_NAMES = 1_000;
/** listLabels reads one page of 100; an issue has at most 100 labels. */
const MAX_LABELS = 100;

// ---------------------------------------------------------------------------------------------
// Caps: a little above the computed worst case. Raising one is a decision; say why in the PR.
// ---------------------------------------------------------------------------------------------

/**
 * One triage poll: MAX_PER_RUN issues and the connectivity probe on Sonnet 5, each also on Sol
 * (computed 3.74). Raised from 1.8 for the Sol outage fallback (#231): every call can be paid twice.
 */
const TRIAGE_CAP_USD = 4;
/**
 * One proposal-review job: file choice (Sonnet 5) and assessment (Opus 5.5), each also on Sol
 * (computed 1.01). Raised from 0.75 for the Sol outage fallback (#231).
 */
const PROPOSAL_REVIEW_CAP_USD = 1.1;
/** One pr-gate poll: two Jev calls per evaluated pull request, each shadowed by Clef (0.18). */
const PR_GATE_CAP_USD = 0.2;
/**
 * One cheatsheet-review pass 1 (no deep pass), every role on its worst path (computed 43.0, most of
 * it unpriced OpenRouter and Workers AI models at the Opus rate, and the assumed DIFF_FILES).
 */
const CHEATSHEET_REVIEW_PASS1_CAP_USD = 50;

describe('worst-case spend per run (AISVS 9.1.2)', () => {
  it('prices every model these agents call, unknown ones at the highest known rate', () => {
    expect(UNPRICED_RATE).toEqual({ input: 4, output: 20 });
    expect(rate(MODELS.reasoning)).toEqual({ input: 4, output: 20 });
    expect(rate(MODELS.fast)).toEqual({ input: 2, output: 10 });
  });

  it('triage: one poll stays under its cap', () => {
    const maxTokens = triageRequest('', '', META).max_tokens;
    const issue = {
      number: 1,
      title: 'T'.repeat(1_000),
      body: 'B'.repeat(100_000),
      html_url: 'https://github.com/',
      user: { login: 'a'.repeat(39) },
      labels: Array.from({ length: MAX_LABELS }, () => ({ name: NAME })),
      created_at: '2026-01-01T00:00:00Z',
      updated_at: '2026-01-01T00:00:00Z',
      comments: 100_000,
    } as unknown as Parameters<typeof buildUserMessage>[0];
    const user = buildUserMessage(issue, {
      repo: 'OWASP/CheatSheetSeries',
      labels: Array.from({ length: MAX_LABELS }, () => NAME),
      cheatSheets: Array.from({ length: MAX_SHEET_NAMES }, () => NAME),
      // runTriage reads 50 recent titles; the prompt cuts each at 150.
      recent: Array.from({ length: 50 }, (_, i) => ({ number: i + 2, title: 'R'.repeat(1_000) })),
    });
    const call: Call = {
      model: MODELS.fast,
      inputChars: SYSTEM_PROMPT.length + user.length,
      maxTokens,
    };
    // MAX_PER_RUN issues, then at most one probe (run.ts), each with its Sol outage fallback. No
    // retry in the run: a failed issue is retried by a later poll, which is its own run.
    const cost = total(
      Array.from({ length: MAX_PER_RUN + 1 }, () => withOutageFallback(call)).flat(),
    );
    expect(cost).toBeLessThan(TRIAGE_CAP_USD);
  });

  it('proposal-review: one job stays under its cap', () => {
    const issue = {
      number: 1,
      title: 'T'.repeat(1_000),
      body: 'B'.repeat(100_000),
    } as unknown as Parameters<typeof buildSelectMessage>[1];
    const select: Call = {
      model: selectRequest('', '', META).model,
      inputChars:
        SELECT_PROMPT.length +
        buildSelectMessage(
          'OWASP/CheatSheetSeries',
          issue,
          Array.from({ length: MAX_SHEET_NAMES }, () => NAME),
        ).length,
      maxTokens: selectRequest('', '', META).max_tokens,
    };
    // buildProposalMessage is not exported (proposal.ts selects the proposal-review suite): its
    // clips are pinned below. Labels and people lines, linked PRs and the asked line: OVERHEAD.
    const OVERHEAD = MAX_LABELS * (NAME.length + 2) + 10_000;
    const assessInput =
      PROPOSAL_PROMPT.length +
      OVERHEAD +
      300 + // title
      6_000 + // issue body
      12_000 + // comments
      MAX_REFERENCED * 2_000 + // referenced issues
      4 * 30_000; // MAX_FILES cheat sheets
    const assess: Call = {
      model: assessRequest('', '', META).model,
      inputChars: assessInput,
      maxTokens: assessRequest('', '', META).max_tokens,
    };
    // One call each with its Sol outage fallback; a failed job is retried by a later run (agent.ts).
    const cost = total([...withOutageFallback(select), ...withOutageFallback(assess)]);
    expect(cost).toBeLessThan(PROPOSAL_REVIEW_CAP_USD);
  });

  it('proposal-review: the clips duplicated above match the source', () => {
    expect(proposalSource).toContain(
      "clip(issue.title, 300)}\\n\\n${clip(issue.body ?? '', 6000)}",
    );
    expect(proposalSource).toContain("clip(thread || '(none)', 12_000)");
    expect(proposalSource).toContain('const REFERENCED_CHARS = 2000;');
    expect(proposalSource).toContain('clip(text, 30_000)');
    expect(proposalSource).toContain('const MAX_FILES = 4;');
  });

  it('pr-gate: one poll stays under its cap', () => {
    // Each question set goes with the state; the envelope `untrusted()` adds is in the margin.
    const jev = (questions: unknown): Call => ({
      model: MODELS.decision,
      inputChars: JEV_STATE_MAX_CHARS + JSON.stringify(questions).length + 1_000,
      maxTokens: 0,
    });
    const clef = (questions: unknown): Call => ({
      ...jev(questions),
      model: MODELS.decisionShadow,
    });
    // Per evaluation: the minor-fix question and the approval question, both shadowed by Clef
    // (shadow.ts calls them together). No fallback and no retry: a failure ends the evaluation.
    const perPr = [
      jev(MINOR_QUESTIONS),
      clef(MINOR_QUESTIONS),
      jev(APPROVAL_QUESTIONS),
      clef(APPROVAL_QUESTIONS),
    ];
    const cost = MAX_EVALUATIONS_PER_RUN * total(perPr);
    expect(cost).toBeLessThan(PR_GATE_CAP_USD);
  });

  describe('cheatsheet-review pass 1', () => {
    // input.ts, snapshot.ts and requests.ts select the cheatsheet-review suites: duplicated, pinned.
    const BODY_CHARS = 8_000;
    const FILE_CHARS = 60_000;
    const RELATED_CHARS = 20_000;
    const INDEX_CHARS = 30_000;
    const RESOLUTION_CHARS = 1_500;
    const LOG_CHARS = 4_000;
    const MAX_FULL_FILES = 5;
    const THREAD_CHARS = 1_500;
    const INDEXES = 3;
    /**
     * Diff files shown. The code bound is the broker's first page of 100 files, each diff clipped
     * at FILE_CHARS (6 M characters, past every context window): no total input cap exists, so an
     * envelope is assumed (twice MAX_FULL_FILES). A larger pull request can cost more than the cap.
     */
    const DIFF_FILES = 2 * MAX_FULL_FILES;
    /** Process facts, sizes, issue facts, failed CI jobs, link context lines: per message. */
    const OVERHEAD = 20_000;
    /** Failed CI job logs shown to the judge (one per failed job; assumed). */
    const LOGS = 5;
    /** Characters a model writes per output token, for reports passed on to the judge. */
    const OUT_CHARS_PER_TOKEN = 4;

    it('the constants duplicated here match the source', () => {
      expect(inputSource).toContain(`const BODY_CHARS = 8_000;`);
      expect(inputSource).toContain(`const FILE_CHARS = 60_000;`);
      expect(inputSource).toContain(`const RELATED_CHARS = 20_000;`);
      expect(inputSource).toContain(`const INDEX_CHARS = 30_000;`);
      expect(inputSource).toContain(`const RESOLUTION_CHARS = 1_500;`);
      expect(inputSource).toContain(`clip(l.excerpt ?? '', 4_000)`);
      expect(snapshotSource).toContain(`const MAX_FULL_FILES = 5;`);
      expect(snapshotSource).toContain(
        `['IndexTopTen.md', 'IndexProactiveControls.md', 'IndexASVS.md']`,
      );
      expect(requestsSource).toContain(`const THREAD_CHARS = 1_500;`);
    });

    const related = relatedSheets(
      ['cheatsheets/Alpha_Cheat_Sheet.md'],
      Array.from({ length: 50 }, (_, i) => `Alpha_${i}_Cheat_Sheet.md`),
    ).length;
    const resolutions = MAX_REVIEW_REFS * RESOLUTION_CHARS;
    const diffs = DIFF_FILES * FILE_CHARS;
    const reviewerInput = (role: ReviewerRole) =>
      reviewerPrompt(role as Parameters<typeof reviewerPrompt>[0]).length +
      OVERHEAD +
      BODY_CHARS +
      resolutions +
      diffs +
      MAX_FULL_FILES * FILE_CHARS +
      (role === 'duplication-checker'
        ? MAX_SHEET_NAMES * (NAME.length + 2) + related * RELATED_CHARS + INDEXES * INDEX_CHARS
        : 0);
    const linkInput =
      LINK_PROMPT.length + LINK_AUDIT_CHARS + (MAX_EXTERNAL_LINKS + MAX_EXTRA_CITATIONS) * 1_000;
    const claimInput =
      VERIFIER_PROMPT.length + MAX_CLAIMS * (Math.max(HEAD_CHARS, 2 * AROUND_CHARS + 500) + 1_000);
    const scopeInput = SCOPE_PROMPT.length + diffs;

    /**
     * The billed calls of one role on its worst path (runner.ts): the primary runs out of tokens,
     * gets one retry with the larger budget (unless it is Workers AI and the budget would pass
     * WORKERS_AI_MAX_TOKENS), whose answer does not parse and is repaired once; then the fallback
     * with the larger budget, repaired once. Or, without max_tokens: primary, repair, fallback,
     * repair, at the normal budget. The dearer path counts.
     */
    function roleCalls(role: Role, inputChars: number): Call[] {
      const c = LINEUP[role];
      const larger = fallbackAfterMaxTokens(c).max_tokens;
      const primary = REVIEW_MODELS[c.primary];
      const fallback = REVIEW_MODELS[c.fallback].id;
      const retryFits = primary.transport !== 'workers-ai' || larger <= WORKERS_AI_MAX_TOKENS;
      const at = (model: string, maxTokens: number): Call => ({ model, inputChars, maxTokens });
      const outOfTokens = [
        at(primary.id, c.max_tokens),
        ...(retryFits ? [at(primary.id, larger), at(primary.id, larger)] : []),
        at(fallback, larger),
        at(fallback, larger),
      ];
      const unparsable = [
        at(primary.id, c.max_tokens),
        at(primary.id, c.max_tokens),
        at(fallback, c.max_tokens),
        at(fallback, c.max_tokens),
      ];
      return total(outOfTokens) >= total(unparsable) ? outOfTokens : unparsable;
    }

    it('one review stays under its cap', () => {
      // The widest class: content and code run every reviewer.
      const reviewers = REVIEWERS_FOR.content;
      const roles: Call[][] = [roleCalls('scope-classifier', scopeInput)];
      for (const role of reviewers)
        roles.push(roleCalls(role, role === 'link-auditor' ? linkInput : reviewerInput(role)));
      roles.push(roleCalls('claim-verifier', claimInput));
      // The judge reads the diffs, every report (at most its writer's larger budget), the claim
      // verdicts, the failed CI logs and the earlier requests.
      const reports = reviewers.reduce(
        (n, r) => n + fallbackAfterMaxTokens(LINEUP[r]).max_tokens * OUT_CHARS_PER_TOKEN,
        0,
      );
      const judgeInput =
        JUDGE_PROMPT.length +
        OVERHEAD +
        resolutions +
        diffs +
        reports +
        MAX_CLAIMS * 2_000 +
        LOGS * LOG_CHARS +
        MAX_REQUESTS * THREAD_CHARS;
      roles.push(roleCalls('judge', judgeInput));
      const cost = roles.reduce((n, calls) => n + total(calls), 0);
      expect(cost).toBeLessThan(CHEATSHEET_REVIEW_PASS1_CAP_USD);
      // Every role of pass 1 is counted: the lineup minus the deep pass's own budget (ADR 0027).
      expect(new Set(['scope-classifier', ...reviewers, 'claim-verifier', 'judge'])).toEqual(
        new Set(Object.keys(LINEUP)),
      );
    });
  });
});
