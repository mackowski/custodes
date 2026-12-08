/**
 * One review of a frozen snapshot (ADR 0017): depth, links, independent reviewers in parallel,
 * the claim check (#90), then the judge, then the multi-model invariant. No side effects: the
 * agent decides what to post.
 */
import type { MaintainerRequest, SuggestedBy } from './requests.js';
import { cutWhole, inertText } from '@custodes/llm';
import {
  judgeMessage,
  linkMessage,
  reviewerMessage,
  scopeMessage,
  type LinkInput,
  type Snapshot,
} from './input.js';
import {
  MAX_LINK_LINE,
  anchors,
  checkInternal,
  isExternal,
  knownTargetForm,
  maskedLine,
  mergeCitation,
  citedText,
  scanLinks,
  type AddedLink,
  MAX_EXTERNAL_LINKS,
  NON_TEXT_MARK,
  EXCERPT_CHARS,
  LINK_AUDIT_CHARS,
  DOC_CHARS,
  outdatedField,
  type FetchedLink,
  type SourceDoc,
} from './links.js';
import { focusExcerpt } from './link-text.js';
import { hostOf } from './claims.js';
import {
  claimStage,
  enforceClaims,
  withoutMachinery,
  judgeClaims,
  reportsForJudge,
  type ClaimResult,
} from './claims.js';
import { invariantBreach, type RoleOutcome } from './lineup.js';
import {
  JUDGE_PROMPT,
  LINK_PROMPT,
  reviewerPrompt,
  SCOPE_PROMPT,
  SOURCES_PROMPT,
} from './prompts.js';
import { runOnce, runRole, type RunnerDeps } from './runner.js';
import { fetchSources, mergePasses, sourcesMessage, type FetchedSource } from './sources.js';
import { classify, isSheet, REVIEWERS_FOR, type ChangeClass, type ReviewerRole } from './scope.js';
import {
  LinkAudit,
  ReviewDecision,
  ReviewerReport,
  ScopeAnswer,
  type Finding,
  type Item,
  normaliseDecision,
} from './types.js';

export interface PipelineDeps extends RunnerDeps {
  fetchLink: (url: string) => Promise<FetchedLink>;
  /** #90: a claim's source, full text (PDFs through Workers AI toMarkdown). */
  fetchSource: (url: string) => Promise<SourceDoc>;
}

export type BlockingDimension = 'Security' | 'Links & sources';

/**
 * Which dimensions a security or links reviewer blocked. Both uses read this: the pipeline never
 * promotes such a review to MERGE, and the agent posts it as REQUEST_CHANGES. Two copies of the
 * role list could disagree the next time the lineup changes.
 */
export function blockingDimensions(
  reports: readonly { role: ReviewerRole; report: ReviewerReport }[],
): Set<BlockingDimension> {
  const out = new Set<BlockingDimension>();
  for (const x of reports) {
    if (x.report.verdict !== 'BLOCK') continue;
    if (x.role === 'security-reviewer' || x.role === 'security-second-voice') out.add('Security');
    if (x.role === 'link-auditor') out.add('Links & sources');
  }
  return out;
}

export interface PipelineResult {
  changeClass: ChangeClass;
  classWhy: string;
  outcomes: RoleOutcome[];
  reports: { role: ReviewerRole; report: ReviewerReport }[];
  /** The dimensions whose reviewer said BLOCK: one rule for "never MERGE" and "REQUEST_CHANGES". */
  blockedBy: ReadonlySet<BlockingDimension>;
  decision: ReviewDecision | undefined;
  /** Why nothing may be published, or null. */
  breach: string | null;
  /** URLs the link auditor fetched successfully: the only ones rendered as links. */
  allowed: Set<string>;
  /** Links to verify by hand (401/403/429/5xx, timeouts, refused hosts). */
  linkNotes: string[];
  injectionSeen: boolean;
  /** The reviewer roles (and the claim verifier) whose answers saw instruction-like text (#79.9). */
  injectionRoles: (ReviewerRole | 'claim-verifier')[];
  /** #89: every external link that was checked, for the "Links checked" table. */
  linkChecks: LinkCheck[];
  /**
   * #90: every claim a reviewer made, with its verdict. NOT-FOUND ones are listed for the maintainer;
   * REFUTED ones are left out of the review and recorded for the operator.
   */
  claims: ClaimResult[];
  /** #90: judge items and suggestions code removed because they were about an unconfirmed claim. */
  claimItemsRemoved: number;
  /** #161 item 14: kept findings with one claim confirmed and another not found. */
  claimsMixed: number;
  /** #155: judge sentences about the review's own machinery, removed by code. */
  machinerySentencesRemoved: number;
  /** ADR 0020: what the security reviewer's source fetch did; undefined when it asked for none. */
  sources: SourceLog | undefined;
}

export interface SourceLog {
  fetched: FetchedSource[];
  /** The second pass: ran, failed, or skipped because no page could be read. */
  pass2: 'ran' | 'failed' | 'skipped';
  added: number;
}

interface SourcePass {
  report: ReviewerReport;
  /** Findings from pass 1: the merged report's first ones (mergePasses keeps them in order). */
  pass1Findings: number;
  /** Pass 1's own verdict: a refuted pass-2 finding never takes the report below it. */
  pass1Verdict: ReviewerReport['verdict'];
  docs: ReadonlyMap<string, SourceDoc>;
  log: SourceLog | undefined;
}

/**
 * ADR 0020: when the security reviewer asked for sources, fetch them and give them to the model that
 * answered pass 1. Only additions survive (`mergePasses`); with no request, or no model to ask, pass 1
 * stands. Never throws for a fetch or a model failure.
 */
async function sourcePass(
  outcome: RoleOutcome,
  pass1: ReviewerReport,
  input: string,
  deps: PipelineDeps,
): Promise<SourcePass> {
  const asked = pass1.sourceRequests ?? [];
  if (asked.length === 0 || outcome.status === 'unavailable')
    return {
      report: mergePasses(pass1, undefined),
      pass1Findings: pass1.findings.length,
      pass1Verdict: pass1.verdict,
      docs: new Map(),
      log: undefined,
    };
  const { log, docs } = await fetchSources(asked, deps);
  const pass2 =
    docs.size === 0
      ? undefined
      : await runOnce(
          deps,
          'security-reviewer',
          outcome.model,
          ReviewerReport,
          SOURCES_PROMPT,
          sourcesMessage(input, pass1, log, docs),
        );
  const report = mergePasses(pass1, pass2, new Set(docs.keys()));
  return {
    report,
    pass1Findings: pass1.findings.length,
    pass1Verdict: pass1.verdict,
    docs,
    log: {
      fetched: log,
      pass2: docs.size === 0 ? 'skipped' : pass2 ? 'ran' : 'failed',
      added: report.findings.length - pass1.findings.length,
    },
  };
}

/** One checked external link, as the review lists it. Status words come from code or the enum. */
export interface LinkCheck {
  url: string;
  file: string;
  line: number;
  moved: boolean;
  status: string;
  /** For a moved link, the previous URL (shown so a swap is visible at a glance). */
  previous?: string;
  /** For a new link that replaced a link on another site: the old URL, display only. */
  replaced?: string;
}

interface LinkStage {
  report: ReviewerReport;
  outcome: RoleOutcome | undefined;
  allowed: Set<string>;
  notes: string[];
  checks: LinkCheck[];
  /** #161 item 1: PDFs the audit converted, reused by the claim verifier instead of a refetch. */
  docs: Map<string, Extract<SourceDoc, { kind: 'text' }>>;
}

async function linkStage(snap: Snapshot, deps: PipelineDeps): Promise<LinkStage> {
  const sheetNames = new Set(snap.sheetNames);
  const findings: Finding[] = [];
  const notes: string[] = [];
  const allowed = new Set<string>();
  const external: { link: AddedLink }[] = [];
  const externalByUrl = new Map<string, { link: AddedLink }>();
  for (const f of snap.files.filter((x) => isSheet(x.file.filename))) {
    const self = f.file.filename.split('/').pop() ?? f.file.filename;
    const own = snap.contents.get(f.file.filename);
    const scan = scanLinks(f.file.filename, f.hunks, f.codeLines);
    // A line too long to scan is verified by hand, never skipped (review of #125, M3).
    for (const line of scan.longLines)
      findings.push({
        severity: 'MAJOR',
        file: f.file.filename,
        line,
        problem: `Line too long to audit its links (over ${MAX_LINK_LINE} characters): verify every link on it by hand.`,
      });
    // Code-sample markup inside fenced code is dropped in scanLinks (the XSS sheet is full of it).
    for (const link of scan.links) {
      // Not a known target form (//host, &#47;&#47;host, a backslash or entity in an https host, a
      // stray scheme is handled below): what renders may differ from what we would fetch. Verify by
      // hand, before anything is fetched.
      if (!knownTargetForm(link.url) && !/^[a-z][a-z0-9+.-]*:(?!\/\/)/i.test(link.url)) {
        findings.push({
          severity: 'MAJOR',
          file: link.file,
          line: link.line,
          problem: `Link target in an unusual form (${link.url.slice(0, 40)}…): verify by hand; cheat sheets cite full https URLs or sibling .md files.`,
        });
        continue;
      }
      if (isExternal(link.url)) {
        // One fetch and one verdict per URL, at its first place, for every sentence that cites it
        // (mergeCitation). scanLinks dedupes within a file only; the auditor answers by URL, so the
        // same URL in two sheets got both answers on the first one and used two of the
        // MAX_EXTERNAL_LINKS places.
        const prior = externalByUrl.get(link.url);
        if (prior === undefined) {
          const entry = { link };
          externalByUrl.set(link.url, entry);
          external.push(entry);
        } else mergeCitation(prior.link, link);
        continue;
      }
      // javascript:, data:, mailto: and other schemes are never fetched; a person has to look.
      if (/^[a-z][a-z0-9+.-]*:/i.test(link.url)) {
        findings.push({
          severity: 'MAJOR',
          file: link.file,
          line: link.line,
          problem: `Link with an unsupported scheme (${link.url.slice(0, 20)}…): verify by hand; cheat sheets cite https sources.`,
        });
        continue;
      }
      const check = checkInternal(link.url, self, sheetNames, (file) =>
        file === self && own !== undefined ? anchors(own) : undefined,
      );
      if (!check.ok && check.why !== 'unsupported')
        findings.push({
          severity: 'BLOCKER',
          file: link.file,
          line: link.line,
          problem: `Internal link \`${link.url.slice(0, 200)}\` is broken (${check.why === 'missing_file' ? 'no such cheat sheet' : 'no such heading anchor; the site uses Python-Markdown anchors'}).`,
        });
    }
  }
  const pages: LinkInput[] = [];
  const docs: LinkStage['docs'] = new Map();
  const checks: LinkCheck[] = [];
  const check = (link: AddedLink, status: string) =>
    checks.push({
      url: link.url,
      file: link.file,
      line: link.line,
      moved: link.previous !== undefined,
      status,
      ...(link.previous !== undefined ? { previous: link.previous } : {}),
      ...(link.replaced !== undefined ? { replaced: link.replaced } : {}),
    });
  for (const { link } of external.slice(0, MAX_EXTERNAL_LINKS)) {
    // The reason comes first: the note is cut at 400 characters when rendered.
    if (link.unaudited)
      notes.push(
        `not checked: further sentences at ${link.unaudited
          .slice(0, 5)
          .map((u) => `${u.file}:${u.line}`)
          .join(
            ', ',
          )}${link.unaudited.length > 5 ? ' and more' : ''} cite ${link.url.slice(0, 200)}`,
      );
    for (const m of (link.movedAt ?? []).slice(0, 5))
      notes.push(
        `link change not checked: at ${m.file}:${m.line} ${link.url.slice(0, 150)} replaces ${m.previous.slice(0, 150)}`,
      );
    // The kill switch is checked inside the limiter slot (shared by reviews side by side, ADR 0026).
    // #161 item 1: a PDF is read as the claim verifier reads it (10 MB, Workers AI toMarkdown), so
    // its section citations are checked (OWASP PR 3009, NIST SP 800-190). A URL that names a PDF
    // goes there first (one download); any other answer that turns out to be a PDF goes there next.
    const pdfUrl = /\.pdf(?:$|[?#])/i.test(link.url);
    let got: FetchedLink = pdfUrl
      ? {
          kind: 'page',
          status: 200,
          finalUrl: link.url,
          title: '',
          excerpt: `${NON_TEXT_MARK}: application/pdf)`,
        }
      : await deps.limit(async () => {
          await deps.guard();
          return deps.fetchLink(link.url);
        });
    if (
      got.kind === 'page' &&
      got.excerpt.startsWith(NON_TEXT_MARK) &&
      /application\/pdf/i.test(got.excerpt)
    ) {
      const doc = await deps.limit(async () => {
        await deps.guard();
        return deps.fetchSource(link.url);
      });
      if (doc.kind === 'failed' && pdfUrl)
        got =
          doc.why.startsWith('HTTP 404') || doc.why.startsWith('HTTP 410')
            ? { kind: 'broken', status: Number(doc.why.slice(5)) }
            : { kind: 'unreachable', why: doc.why };
      if (doc.kind === 'text' && doc.text.trim() !== '') {
        docs.set(link.url, doc);
        got = {
          kind: 'page',
          status: 200,
          finalUrl: link.url,
          title: '',
          excerpt: cutWhole(doc.text, DOC_CHARS),
          // fetchLink adds this for pages; a PDF is a source too (lean review of #184: NIST SP
          // 800-63-3 as a PDF was never STALE).
          ...outdatedField(link.url, doc.text),
        };
      }
    }
    // A page with no text (a script-rendered shell) or a file that is not text cannot support or
    // refute anything: the auditor would answer UNSUPPORTED or WRONG-PAGE for a correct source
    // (OWASP PR 3008 crbug.com, PR 3038 nvd.nist.gov). Code says "verify manually" instead; the page
    // is not sent and not linked.
    const unreadable =
      got.kind === 'page' &&
      (`${got.title}${got.excerpt}`.trim() === '' ||
        got.excerpt.startsWith(NON_TEXT_MARK) ||
        got.shell === true);
    if (got.kind === 'broken') check(link, `broken (HTTP ${got.status})`);
    else if (got.kind === 'unreachable' || unreadable) check(link, 'verify manually');
    else check(link, 'not checked');
    if (got.kind === 'broken')
      findings.push({
        severity: 'BLOCKER',
        file: link.file,
        line: link.line,
        problem: `Link \`${link.url.slice(0, 300)}\` is broken (HTTP ${got.status}).`,
      });
    else if (got.kind === 'unreachable') notes.push(`${link.url.slice(0, 300)} (${got.why})`);
    else if (unreadable)
      notes.push(`${link.url.slice(0, 300)} (could not read the page; check it by hand)`);
    else {
      allowed.add(link.url);
      pages.push({
        url: link.url,
        file: link.file,
        line: link.line,
        context: citedText(link),
        ...(link.more?.length
          ? { also: link.more.map((m) => `${m.file}:${m.line}`).join(', ') }
          : {}),
        title: got.title,
        excerpt: got.excerpt,
        ...(link.previous !== undefined ? { previous: link.previous } : {}),
        ...(got.section !== undefined ? { section: got.section } : {}),
        ...(got.outdated !== undefined ? { outdated: got.outdated } : {}),
      });
    }
  }
  if (external.length > MAX_EXTERNAL_LINKS)
    notes.push(`${external.length - MAX_EXTERNAL_LINKS} more external link(s) were not checked`);

  let outcome: RoleOutcome | undefined;
  let injectionSeen = false;
  if (pages.length > 0) {
    // Like the original OWASP command, the auditor reads most of each page (#155): up to 40,000
    // characters a page, within a total that keeps one call bounded.
    const share = Math.min(EXCERPT_CHARS, Math.floor(LINK_AUDIT_CHARS / pages.length));
    const r = await runRole(
      deps,
      'link-auditor',
      LinkAudit,
      LINK_PROMPT,
      // #161 items 8, 23: the parts of a long page that match the citing sentence, not its start.
      linkMessage(
        pages.map((p) => ({ ...p, excerpt: focusExcerpt(p.excerpt, p.context, share, p.section) })),
      ),
    );
    outcome = r.outcome;
    injectionSeen = r.answer?.injectionSeen === true;
    const answered: { page: LinkInput; status: string; reason: string }[] = [];
    for (const v of r.answer?.links ?? []) {
      const page = pages.find((p) => p.url === v.url);
      if (!page) continue;
      // Injection taints the auditor's own call, as it does the verifier's: every link it answered
      // blocks, whatever status it gave (security review of #156: STALE kept a steered link live).
      let status = injectionSeen
        ? 'UNSUPPORTED'
        : linkStatus(v.status, page.previous !== undefined);
      let reason = v.reason;
      // #161 item 15: a source code knows is outdated is STALE at least, whatever the auditor said.
      if (
        !injectionSeen &&
        page.outdated !== undefined &&
        (status === 'OK' || status === 'SAME-RESOURCE' || status === 'LOW-AUTHORITY')
      ) {
        status = 'STALE';
        reason = `outdated source: ${page.outdated}`;
      }
      // One answer a link: a second one for the same URL replaces the first only when it blocks and
      // the first did not, so an OK cannot hide a later UNSUPPORTED (twelfth security review of #184).
      const earlier = answered.find((a) => a.page === page);
      if (!earlier) answered.push({ page, status, reason });
      else if (BLOCKING.has(status) && !BLOCKING.has(earlier.status))
        Object.assign(earlier, { status, reason });
    }
    // #161 item 7: when every audited link on one host fails the same way, the fetch failed, not the
    // sources (OWASP PR 3038: four NVD pages, one generic shell). One note instead of N blockers.
    if (!injectionSeen)
      for (const [host, group] of byHost(answered)) {
        const statuses = new Set(group.map((a) => a.status));
        const [only] = statuses;
        if (group.length < 2 || statuses.size !== 1 || only === undefined || !BLOCKING.has(only))
          continue;
        for (const a of group) a.status = 'UNVERIFIED';
        notes.push(
          `all ${group.length} links on ${host} came back ${only}: the pages were probably not readable; check them by hand`,
        );
      }
    for (const { page, status, reason: modelReason } of answered) {
      const row = checks.find((c) => c.url === page.url);
      // #161 item 7: the auditor could not see the cited part (a generic page, an app shell, a cut
      // page): verify manually, never a blocker.
      if (status === 'UNVERIFIED') {
        if (row) row.status = 'verify manually';
        allowed.delete(page.url);
        if (!notes.some((n) => n.startsWith('all ') && n.includes(hostOf(page.url))))
          notes.push(
            `${page.url.slice(0, 300)} (the page did not show the cited part; check it by hand)`,
          );
        continue;
      }
      if (row) row.status = status;
      if (status === 'OK' || status === 'SAME-RESOURCE') continue;
      // As in the original OWASP command: WRONG-PAGE, UNSUPPORTED and DIFFERENT-RESOURCE block;
      // LOW-AUTHORITY and STALE are concerns. The operator sees each blocking link on the approval
      // page with its URL (#155). A steered call's own reason never reaches the judge: code writes
      // it, as claimStage does.
      const reason = injectionSeen ? INJECTED_LINK_REASON : modelReason;
      findings.push({
        severity: status === 'LOW-AUTHORITY' || status === 'STALE' ? 'MINOR' : 'BLOCKER',
        file: page.file,
        line: page.line,
        problem: `${status}: \`${page.url.slice(0, 300)}\`${page.previous !== undefined ? ` (moved from \`${page.previous.slice(0, 300)}\`)` : ''}${page.also ? ` (also cited at ${page.also})` : ''}: ${reason}`,
      });
      if (status !== 'LOW-AUTHORITY' && status !== 'STALE') allowed.delete(page.url);
    }
    // A steered call that leaves a link out must not keep it live: unanswered links from that call
    // block like an OK one would (security review of #156).
    if (injectionSeen) {
      const seen = new Set(answered.map((a) => a.page.url));
      for (const page of pages) {
        if (seen.has(page.url)) continue;
        const row = checks.find((c) => c.url === page.url);
        if (row) row.status = 'UNSUPPORTED';
        findings.push({
          severity: 'BLOCKER',
          file: page.file,
          line: page.line,
          problem: `UNSUPPORTED: \`${page.url.slice(0, 300)}\`: ${INJECTED_LINK_REASON}`,
        });
        allowed.delete(page.url);
      }
    }
    if (r.outcome.status === 'unavailable')
      notes.push('the sources could not be checked; check them by hand');
  }
  const verdict = findings.some((f) => f.severity === 'BLOCKER')
    ? 'BLOCK'
    : findings.length
      ? 'CONCERNS'
      : 'PASS';
  return {
    report: {
      verdict,
      findings,
      injectionSeen,
      notes: `${external.length} external and ${findings.length} flagged link(s)`,
    },
    outcome,
    allowed,
    notes,
    checks,
    docs,
  };
}

/**
 * The auditor's status, read in the link's mode (#89). A moved link is the same resource only when
 * the model says so (SAME-RESOURCE or OK); WRONG-PAGE counts as DIFFERENT-RESOURCE; STALE stays;
 * UNSUPPORTED or LOW-AUTHORITY means the model doubts the new target and becomes a MINOR. A new link
 * never gets the moved-only statuses: SAME-RESOURCE reads as OK, DIFFERENT-RESOURCE as WRONG-PAGE.
 */
export function linkStatus(status: string, moved: boolean): string {
  if (moved) {
    if (status === 'SAME-RESOURCE' || status === 'OK') return 'SAME-RESOURCE';
    if (status === 'DIFFERENT-RESOURCE' || status === 'WRONG-PAGE') return 'DIFFERENT-RESOURCE';
    if (status === 'STALE') return 'STALE';
    // UNSUPPORTED or LOW-AUTHORITY: the model doubts the new target; a MINOR, never "same".
    return 'LOW-AUTHORITY';
  }
  if (status === 'SAME-RESOURCE') return 'OK';
  if (status === 'DIFFERENT-RESOURCE') return 'WRONG-PAGE';
  return status;
}

/**
 * #89: a suggestion that only touches target-only lines may change link targets, never wording:
 * otherwise it rewrites text the pull request did not change.
 */
function suggestionInScope(
  s: ReviewDecision['suggestions'][number],
  snap: Snapshot,
  targetOnly: ReadonlyMap<string, ReadonlySet<number>>,
): boolean {
  const lines = targetOnly.get(s.file);
  if (!lines) return true;
  const start = s.startLine ?? s.line;
  for (let n = start; n <= s.line; n++) if (!lines.has(n)) return true;
  const hunks = snap.files.find((f) => f.file.filename === s.file)?.hunks ?? [];
  const current = hunks
    .flatMap((h) => h.lines)
    .filter((l) => l.newLine !== undefined && l.newLine >= start && l.newLine <= s.line)
    .map((l) => l.text)
    .join('\n');
  return maskedLine(current) === maskedLine(s.replacement);
}

export async function reviewPipeline(snap: Snapshot, deps: PipelineDeps): Promise<PipelineResult> {
  const outcomes: RoleOutcome[] = [];
  let scope = classify(snap.files, snap.unreviewedFiles);
  if (scope.kind === 'ambiguous') {
    const r = await runRole(
      deps,
      'scope-classifier',
      ScopeAnswer,
      SCOPE_PROMPT,
      scopeMessage(snap),
    );
    outcomes.push(r.outcome);
    scope = r.answer
      ? { kind: 'decided', class: r.answer.class, why: `small edit, judged ${r.answer.class}` }
      : {
          kind: 'decided',
          class: 'content',
          why: 'small edit; classifier unavailable, so full review',
        };
  }
  const changeClass = scope.class;
  const roles = REVIEWERS_FOR[changeClass];

  const reports: PipelineResult['reports'] = [];
  let sources: SourcePass | undefined;
  const [links, ...others] = await Promise.all([
    roles.includes('link-auditor') ? linkStage(snap, deps) : Promise.resolve(undefined),
    ...roles
      .filter((r): r is Exclude<ReviewerRole, 'link-auditor'> => r !== 'link-auditor')
      .map(async (role) => {
        const input = reviewerMessage(snap, { withRelated: role === 'duplication-checker' });
        const r = await runRole(deps, role, ReviewerReport, reviewerPrompt(role), input);
        // sourceRequests is the security reviewer's only; any other role's is dropped here.
        if (role !== 'security-reviewer' || !r.answer)
          return { role, r: r.answer ? { ...r, answer: mergePasses(r.answer, undefined) } : r };
        // ADR 0020: the security reviewer's sources, read in a second pass by the same model.
        sources = await sourcePass(r.outcome, r.answer, input, deps);
        return { role, r: { ...r, answer: sources.report } };
      }),
  ]);
  if (links) {
    if (links.outcome) outcomes.push(links.outcome);
    reports.push({ role: 'link-auditor', report: links.report });
  }
  for (const o of others) {
    outcomes.push(o.r.outcome);
    if (o.r.answer) reports.push({ role: o.role, report: o.r.answer });
  }
  const notRun = roles.filter((r) => !reports.some((x) => x.role === r));

  // ADR 0020: claims on findings pass 2 added are checked last, never remove or demote a judge item
  // (which may be pass 1's), and the judge is not told about refuted ones (security review of #155).
  const pass1Findings = sources?.pass1Findings;
  const added = (r: { role: ReviewerRole; index: number }) =>
    r.role === 'security-reviewer' && pass1Findings !== undefined && r.index >= pass1Findings;
  // #90: claims are checked before the judge, which sees only what the verdicts leave.
  // #161 item 1: PDFs the link audit converted count as read, like the reviewer's own sources.
  const read = new Map<string, SourceDoc>([...(links?.docs ?? []), ...(sources?.docs ?? [])]);
  const claims = await claimStage(snap, reports, deps, read, (role, index) =>
    added({ role, index }),
  );
  if (claims.outcome) outcomes.push(claims.outcome);
  // ADR 0020: a refuted pass-2 finding never takes the security verdict below pass 1's own, unless
  // a pass-1 finding was refuted too (security review of #155).
  const pass1Refuted = claims.results.some(
    (r) => r.role === 'security-reviewer' && r.verdict === 'REFUTED' && !added(r),
  );
  const judgedReports = reportsForJudge(reports, claims.results).map((x) =>
    x.role === 'security-reviewer' && sources && !pass1Refuted
      ? { ...x, report: { ...x.report, verdict: atLeast(x.report.verdict, sources.pass1Verdict) } }
      : x,
  );

  const judged = await runRole(
    deps,
    'judge',
    ReviewDecision,
    JUDGE_PROMPT,
    judgeMessage(
      snap,
      judgedReports,
      notRun,
      judgeClaims(claims.results.filter((r) => !(added(r) && r.verdict === 'REFUTED'))),
    ),
  );
  outcomes.push(judged.outcome);
  const enforced =
    judged.answer &&
    enforceClaims(
      judged.answer,
      // A NOT-FOUND claim on an added finding still marks its item "not confirmed".
      claims.results.filter((r) => !added(r) || r.verdict === 'NOT-FOUND'),
    );
  const plain = enforced && withoutMachinery(enforced.decision);

  // #89: lines whose only change is a link target, for every sheet (also when no link stage ran).
  const targetOnly = new Map(
    snap.files
      .filter((f) => isSheet(f.file.filename))
      .map(
        (f) =>
          [
            f.file.filename,
            scanLinks(f.file.filename, f.hunks, f.codeLines).targetOnlyLines,
          ] as const,
      ),
  );
  // The original reports minus REFUTED findings (reportsForJudge); NOT-FOUND never weakens a
  // finding. The agent reads the same reports for reviewEvent.
  const blockedBy = blockingDimensions(judgedReports);
  const reviewerBlocked = blockedBy.size > 0;
  const scoped = (d: ReviewDecision): ReviewDecision => {
    // #91: an entry must name someone whose request was shown; anything else is dropped.
    const roles = requesterRoles(snap.requests ?? []);
    // #161 item 17b: with the Index.md total stale against master, an Index.md request is not
    // addressed whatever the head says (OWASP PRs 2982, 3038).
    const indexStale = (snap.process?.items ?? []).some((i) => i.file === 'Index.md');
    const earlierRequests = d.earlierRequests
      // `needs refresh` is code's word only: from the model it means unclear (second security
      // review of #184).
      .map((e) => ({
        ...e,
        by: e.by.replace(/^@/, ''),
        status: e.status === 'needs refresh' ? ('unclear' as const) : e.status,
      }))
      .filter((e) => roles.has(e.by.toLowerCase()))
      .map((e) =>
        indexStale && e.status === 'addressed' && /\bindex\b/i.test(e.request)
          ? { ...e, status: 'needs refresh' as const }
          : e,
      );
    // An open maintainer request blocks the promotion of REQUEST_CHANGES to MERGE; a request
    // from anyone else is shown and tracked only (decisions on #161).
    const open = earlierRequests.some(
      (e) => e.status === 'open' && roles.get(e.by.toLowerCase()) === 'maintainer',
    );
    // #161: a MAJOR finding made by code (a failing required CI check, a link to a removed
    // heading) keeps the pull request from MERGE whatever the judge wrote.
    const processMust = (snap.process?.items ?? []).some((i) => i.severity === 'MAJOR');
    const verdict = processMust && d.verdict === 'MERGE' ? 'REQUEST_CHANGES' : d.verdict;
    const n = normaliseDecision(
      fromSuggestions({ ...d, verdict, earlierRequests }, snap.suggested),
      reviewerBlocked || open || processMust,
      targetOnly,
    );
    return {
      ...n,
      suggestions: n.suggestions.filter((x) => suggestionInScope(x, snap, targetOnly)),
    };
  };
  return {
    changeClass,
    classWhy: scope.why,
    outcomes,
    reports: judgedReports,
    blockedBy,
    decision: plain && scoped(plain.decision),
    breach: invariantBreach(outcomes),
    allowed: links?.allowed ?? new Set(),
    linkNotes: links?.notes ?? [],
    injectionSeen: claims.injectionSeen || reports.some((x) => x.report.injectionSeen === true),
    injectionRoles: [
      ...reports.filter((x) => x.report.injectionSeen === true).map((x) => x.role),
      ...(claims.injectionSeen ? (['claim-verifier'] as const) : []),
    ],
    linkChecks: links?.checks ?? [],
    claims: claims.results,
    claimItemsRemoved: enforced?.removed ?? 0,
    claimsMixed: enforced?.mixed ?? 0,
    machinerySentencesRemoved: plain?.removed ?? 0,
    sources: sources?.log,
  };
}

const SUGGESTED_NOTE: Record<SuggestedBy, string> = {
  maintainer: ' (this wording came from an earlier maintainer suggestion)',
  automated: ' (this wording came from an earlier suggestion in an automated review)',
  reviewer: ' (this wording came from an earlier reviewer suggestion)',
};

/**
 * #161 items 19, 20 (OWASP PRs 3001, 3016, 3038): a finding on a line the author took word for
 * word from an earlier suggestion says so; when a maintainer or this agent suggested it, the
 * finding is at most MINOR (should-fix) unless it is about security or links, where it can be a
 * factual error. Runs before normaliseDecision, which moves the MINOR item out of must-fix.
 */
export function fromSuggestions(
  d: ReviewDecision,
  suggested: ReadonlyMap<string, ReadonlyMap<number, SuggestedBy>> | undefined,
): ReviewDecision {
  if (!suggested || suggested.size === 0) return d;
  const mark = (i: Item): Item => {
    const by = i.line !== undefined ? suggested.get(i.file)?.get(i.line) : undefined;
    if (!by) return i;
    const note = SUGGESTED_NOTE[by];
    const factual = i.dimension === 'Security' || i.dimension === 'Links & sources';
    const cap =
      by !== 'reviewer' && !factual && (i.severity === 'BLOCKER' || i.severity === 'MAJOR');
    return {
      ...i,
      ...(cap ? { severity: 'MINOR' as const } : {}),
      text: `${i.text.slice(0, 800 - note.length)}${note}`,
    };
  };
  return {
    ...d,
    mustFix: d.mustFix.map(mark),
    shouldFix: d.shouldFix.map(mark),
    nits: d.nits.map(mark),
  };
}

/** Who each shown request came from: a maintainer, anyone else, or an earlier automated review. */
export function requesterRoles(
  requests: readonly MaintainerRequest[],
): Map<string, 'maintainer' | 'other' | 'automated'> {
  const out = new Map<string, 'maintainer' | 'other' | 'automated'>();
  for (const r of requests) {
    const role = r.kind === 'automated' ? 'automated' : r.maintainer ? 'maintainer' : 'other';
    // One login can be both (a maintainer's thread and comment): maintainer wins.
    if (out.get(r.by.toLowerCase()) !== 'maintainer') out.set(r.by.toLowerCase(), role);
  }
  return out;
}

function byHost<T extends { page: { url: string } }>(items: readonly T[]): Map<string, T[]> {
  const out = new Map<string, T[]>();
  for (const it of items) {
    const host = hostOf(it.page.url);
    out.set(host, [...(out.get(host) ?? []), it]);
  }
  return out;
}

/** Link statuses that block, as in the original OWASP command. */
const BLOCKING = new Set(['WRONG-PAGE', 'UNSUPPORTED', 'DIFFERENT-RESOURCE']);
/** Code-written reason for every link from an auditor call that saw injection (security review of #156). */
const INJECTED_LINK_REASON =
  'the page held text that tried to instruct the checker; open it by hand';

/**
 * #155: the links that block, for the operator's approval note, with their URL to open by hand: a
 * false alarm is rejected there instead of being softened in code. Code-written, within a budget.
 */
export function linksNote(checks: readonly LinkCheck[], budget = 800): string {
  const bad = checks.filter((c) => c.status.startsWith('broken') || BLOCKING.has(c.status));
  if (bad.length === 0) return '';
  const lines: string[] = [];
  let used = 0;
  for (const c of bad) {
    const line = `- ${inertText(c.status, 40)} ${inertText(c.file, 120)}:${c.line} ${inertText(c.url, 300)}`;
    if (used + line.length > budget) break;
    lines.push(line);
    used += line.length + 1;
  }
  const rest = bad.length - lines.length;
  return [
    '',
    '',
    `${bad.length} link(s) block this review; open each to confirm before approving:`,
    ...lines,
    ...(rest > 0 ? [`…and ${rest} more; see the review's "Links checked" table.`] : []),
  ].join('\n');
}

const RANK_V = { 'N/A': -1, PASS: 0, CONCERNS: 1, BLOCK: 2 } as const;
const atLeast = (v: ReviewerReport['verdict'], floor: ReviewerReport['verdict']) =>
  RANK_V[floor] > RANK_V[v] ? floor : v;
