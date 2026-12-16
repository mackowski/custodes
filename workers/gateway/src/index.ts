import { Hono, type Context } from 'hono';
import { z } from 'zod';
import { accessTokenOf, type PublicKeyInfo, verifyRecord } from '@custodes/core';
import { verifyGitHubWebhookSignature } from '@custodes/github';
import {
  AgentId,
  ApprovalRequest,
  GitHubWebhookEnvelope,
  DecideOutcome,
  HaltRequest,
  WRONG_VERDICT_NOTE_MAX,
  WrongVerdict,
  type AdminActor,
  type InboundEvent,
  type PublicKeyEntry,
  CallerName,
} from '@custodes/schema';
import { agentKeysPage, keyAdminOf, listAgentKeys } from './agent-keys.js';
import { AgentFlag, killSwitchPage } from './kill-switch-page.js';
import { adminWriteAllowed, agentWriteAllowed, crossSiteWrite, verifyAccessJwt } from './access.js';
import {
  approvalPage,
  invalidPage,
  isApprover,
  PAGE_HEADERS,
  resultPage,
  refusedPage,
  unknownOutcomePage,
} from './approval-page.js';
import type { GatewayEnv } from './env.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

interface Vars {
  actor: AdminActor;
}
const app = new Hono<{ Bindings: GatewayEnv; Variables: Vars }>();

app.get('/healthz', (c) => c.json({ ok: true, env: c.env.ENVIRONMENT }));

// ---------- Public: verify an attestation ----------
app.get('/verify/:id', async (c) => {
  const id = c.req.param('id');
  if (!z.uuid().safeParse(id).success) return c.json({ error: 'bad id' }, 400);
  const attRes = await c.env.BROKER.fetch(`https://broker.internal/v1/attestations/${id}`);
  if (attRes.status === 404) return c.json({ error: 'not found' }, 404);
  if (!attRes.ok) return c.json({ error: 'broker unavailable' }, 502);
  const att: unknown = await attRes.json();
  const keysRes = await c.env.BROKER.fetch('https://broker.internal/v1/keys');
  if (!keysRes.ok) return c.json({ error: 'broker unavailable' }, 502);
  const keys = await keysRes.json<PublicKeyEntry[]>();
  // The same check as `custodes audit verify`, so the two cannot disagree.
  return c.json(await verifyRecord(att, id, keys));
});

// ---------- GitHub webhooks (optional per repo; polling is the default) ----------

/**
 * Only the fields consumers use go on the queue (and into its dead-letter queue): never PR or
 * issue bodies, and no message near the 128 KB queue limit.
 */
function queuedFields(p: GitHubWebhookEnvelope): GitHubWebhookEnvelope {
  return {
    ...(p.action !== undefined ? { action: p.action } : {}),
    repository: { full_name: p.repository.full_name },
    sender: {
      login: p.sender.login,
      ...(p.sender.type !== undefined ? { type: p.sender.type } : {}),
    },
    ...(p.issue ? { issue: { number: p.issue.number } } : {}),
    ...(p.pull_request
      ? {
          pull_request: {
            number: p.pull_request.number,
            ...(p.pull_request.updated_at !== undefined
              ? { updated_at: p.pull_request.updated_at }
              : {}),
          },
        }
      : {}),
    // A label name is set by a repository's maintainers, not by an author's text (ADR 0017).
    ...(p.label ? { label: { name: p.label.name.slice(0, 50) } } : {}),
  };
}
/** A queue whose consumer can do without the event: a failure is logged, never returned to GitHub. */
async function bestEffortSend(queue: Queue, name: string, msg: InboundEvent): Promise<void> {
  try {
    await queue.send(msg, { contentType: 'json' });
  } catch {
    console.warn(
      JSON.stringify({ event: 'webhook.queue_failed', queue: name, delivery: msg.deliveryId }),
    );
  }
}

app.post('/webhooks/github', async (c) => {
  const raw = await c.req.text();
  const ok = await verifyGitHubWebhookSignature(
    c.env.GITHUB_WEBHOOK_SECRET,
    raw,
    c.req.header('x-hub-signature-256'),
  );
  if (!ok) return c.json({ error: 'bad signature' }, 401);
  const event = c.req.header('x-github-event') ?? 'unknown';
  const deliveryId = c.req.header('x-github-delivery') ?? crypto.randomUUID();
  // A hook left on GitHub's default form encoding is signed correctly but is not JSON.
  let payload: unknown;
  try {
    payload = JSON.parse(raw);
  } catch {
    return c.json({ error: 'unsupported payload' }, 400);
  }
  const parsed = GitHubWebhookEnvelope.safeParse(payload);
  if (!parsed.success) return c.json({ error: 'unsupported payload' }, 400);
  const msg: InboundEvent = {
    id: crypto.randomUUID(),
    receivedAt: new Date().toISOString(),
    source: 'github-webhook',
    // Unsigned headers: clipped, and only ever logged or compared.
    event: event.slice(0, 64),
    deliveryId: deliveryId.slice(0, 64),
    repo: parsed.data.repository.full_name,
    payload: queuedFields(parsed.data),
  };
  // Every agent runs in its own Worker and consumes its own queue (ADR 0018); both read only pull
  // request events, so only those go there.
  if (msg.event === 'pull_request') {
    // pr-gate catches up on its next poll.
    await bestEffortSend(c.env.INBOUND_PR_GATE, 'pr-gate', msg);
    // cheatsheet-review acts only on its trigger label, and has no poll fallback: a failure here
    // must make GitHub see an error, so that one delivery shows as failed and can be redelivered.
    // Other actions never reach it (security review of #116, L1).
    if (msg.payload.action === 'labeled')
      await c.env.INBOUND_CHEATSHEET_REVIEW.send(msg, { contentType: 'json' });
  }
  return c.json({ queued: msg.id }, 202);
});

// ---------- Admin API: Cloudflare Access required ----------
const admin = new Hono<{ Bindings: GatewayEnv; Variables: Vars }>();
admin.use('*', async (c, next) => {
  if (crossSiteWrite(c.req.raw)) return c.json({ error: 'cross-site request refused' }, 403);
  const actor = await verifyAccessJwt(c.req.raw, c.env.ACCESS_TEAM, c.env.ACCESS_AUD);
  if (!actor) return c.json({ error: 'unauthorized' }, 401);
  if (!adminWriteAllowed(actor, c.req.method))
    return c.json({ error: 'service tokens are read-only on /admin' }, 403);
  c.set('actor', actor);
  await next();
});

admin.get('/whoami', (c) => c.json(c.get('actor')));

admin.get('/agents', async (c) => {
  const res = await c.env.AGENTS.fetch('https://agents.internal/registry');
  return new Response(res.body, {
    status: res.status,
    headers: { 'content-type': 'application/json' },
  });
});

/**
 * Every admin write is decided by the broker, which verifies the operator's own Access token
 * again (#104): the gateway forwards it and sends no identity of its own. The kill switch is
 * written there too; the gateway no longer binds it.
 */
function asOperator(c: { req: { raw: Request } }, body?: unknown): RequestInit {
  return {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'cf-access-jwt-assertion': accessTokenOf(c.req.raw) ?? '',
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  };
}

/**
 * Forwards a halt or resume to the broker and logs it with the outcome: after the broker answered,
 * so a refused halt never reads as done, and also when the call itself fails.
 */
async function loggedKillSwitch(
  c: Context<{ Bindings: GatewayEnv; Variables: Vars }>,
  event: 'admin.halt' | 'admin.resume',
  id: string,
  action: 'halt' | 'resume',
  init: RequestInit,
): Promise<Response> {
  let status: number | 'error' = 'error';
  try {
    const res = await proxy(c.env.BROKER, `/v1/agents/${encodeURIComponent(id)}/${action}`, init);
    status = res.status;
    return res;
  } finally {
    console.log(JSON.stringify({ event, agentId: id, by: c.get('actor').subject, status }));
  }
}

admin.post('/agents/:id/halt', async (c) => {
  const id = c.req.param('id');
  if (id !== '*' && !AgentId.safeParse(id).success) return c.json({ error: 'bad agent id' }, 400);
  const body = HaltRequest.safeParse(await c.req.json().catch(() => null));
  if (!body.success) return c.json({ error: body.error.message }, 400);
  return loggedKillSwitch(c, 'admin.halt', id, 'halt', asOperator(c, body.data));
});

admin.post('/agents/:id/resume', async (c) => {
  const id = c.req.param('id');
  if (id !== '*' && !AgentId.safeParse(id).success) return c.json({ error: 'bad agent id' }, 400);
  // Resuming lets an agent act again: approvers only (the broker checks again).
  if (!isApprover(c.get('actor'), c.env.APPROVER_EMAILS))
    return c.json({ error: 'only an approver may resume an agent' }, 403);
  return loggedKillSwitch(c, 'admin.resume', id, 'resume', asOperator(c));
});

// The kill switch in a browser (phone): state, Halt and Resume forms. Same rules as the JSON routes
// above: the broker writes the flag and checks the operator's own token (#104).
admin.get('/kill-switch/page', async (c) => {
  let flags: AgentFlag[] | null = null;
  try {
    const res = await c.env.BROKER.fetch('https://broker.internal/v1/agents/states');
    const parsed = res.ok ? z.array(AgentFlag).safeParse(await res.json()) : null;
    // A reply without the fleet row would leave no Halt for everything: treat it as unreadable.
    if (parsed?.success && parsed.data.some((f) => f.id === '*')) flags = parsed.data;
  } catch {
    // Unreadable state: the page still offers a fleet-wide Halt (review of #130, L1).
  }
  if (flags === null) console.log(JSON.stringify({ event: 'admin.kill_switch_state_unavailable' }));
  const approver = isApprover(c.get('actor'), c.env.APPROVER_EMAILS);
  return c.body(killSwitchPage(flags, approver), flags === null ? 503 : 200, PAGE_HEADERS);
});
admin.post('/kill-switch/:id/:action{halt|resume}', async (c) => {
  const id = c.req.param('id');
  if (id !== '*' && !AgentId.safeParse(id).success) return c.json({ error: 'bad agent id' }, 400);
  const action = c.req.param('action');
  const actor = c.get('actor');
  let body: unknown;
  if (action === 'resume') {
    if (!isApprover(actor, c.env.APPROVER_EMAILS))
      return c.json({ error: 'only an approver may resume an agent' }, 403);
  } else {
    const parsed = HaltRequest.safeParse({ reason: (await c.req.parseBody())['reason'] });
    if (!parsed.success) return c.json({ error: 'a reason of 3 to 500 characters is needed' }, 400);
    body = parsed.data;
  }
  const res = await c.env.BROKER.fetch(
    `https://broker.internal/v1/agents/${encodeURIComponent(id)}/${action}`,
    asOperator(c, body),
  );
  // Logged after the broker answers, with its status, so a refused halt never reads as done.
  console.log(
    JSON.stringify({
      event: `admin.${action}`,
      agentId: id,
      by: actor.subject,
      status: res.status,
    }),
  );
  if (!res.ok) return c.json({ error: `the broker refused (${res.status})` }, 502);
  return c.redirect('/admin/kill-switch/page', 303);
});

admin.get('/approvals', (c) => proxy(c.env.BROKER, '/v1/approvals'));

// The link in an approval e-mail (ADR 0017 amendment). Access proves who clicks; the token, checked
// by the broker against the stored approval, proves which action. GET shows, only POST decides.
admin.get('/approvals/link/:token', async (c) => {
  if (!isApprover(c.get('actor'), c.env.APPROVER_EMAILS))
    return c.json({ error: 'only an approver may open approval links' }, 403);
  const res = await c.env.BROKER.fetch(
    `https://broker.internal/v1/approvals/token/${encodeURIComponent(c.req.param('token'))}`,
  );
  const approval = res.ok ? ApprovalRequest.safeParse(await res.json()) : null;
  if (!approval?.success) return c.body(invalidPage(), 404, PAGE_HEADERS);
  return c.body(approvalPage(approval.data), 200, PAGE_HEADERS);
});
admin.post('/approvals/link/:token', async (c) => {
  const actor = c.get('actor');
  if (!isApprover(actor, c.env.APPROVER_EMAILS))
    return c.json({ error: 'only an approver may decide' }, 403);
  const form = await c.req.parseBody();
  const choice = form['decision'];
  if (choice !== 'approve' && choice !== 'reject' && choice !== 'wrong_verdict')
    return c.json({ error: 'bad decision' }, 400);
  // "Wrong verdict" (ADR 0033): a rejection with the state the operator says was right and a
  // short note; the broker stores both on the approval and checks the agent again.
  let feedback: WrongVerdict | undefined;
  if (choice === 'wrong_verdict') {
    const parsed = WrongVerdict.safeParse({
      operatorState: form['state'],
      note: form['note'] ?? '',
    });
    if (!parsed.success)
      return c.json(
        {
          error: `a state and a note of at most ${String(WRONG_VERDICT_NOTE_MAX)} characters are needed`,
        },
        400,
      );
    feedback = parsed.data;
  }
  const res = await c.env.BROKER.fetch(
    `https://broker.internal/v1/approvals/token/${encodeURIComponent(c.req.param('token'))}/decide`,
    asOperator(c, {
      decision: choice === 'approve' ? 'approved' : 'rejected',
      ...(feedback !== undefined ? { feedback } : {}),
    }),
  );
  if (res.status === 404) return c.body(invalidPage(), 404, PAGE_HEADERS);
  // 200 and 409 carry a decision result. Anything else (a refusal, or an error after the approval
  // was already used up) does not, and the operator must not read it as "nothing happened".
  if (!res.ok && res.status !== 409) {
    console.log(JSON.stringify({ event: 'admin.approval.link.failed', status: res.status }));
    // The broker answers 4xx before it looks at the approval; only a 5xx can follow one that was
    // already used up.
    return c.body(
      res.status < 500 ? refusedPage() : unknownOutcomePage(),
      res.status < 500 ? 403 : 502,
      PAGE_HEADERS,
    );
  }
  // A reply that is not a decision outcome (the broker and the gateway out of step, a body cut
  // short) is an unknown outcome too.
  const parsed = DecideOutcome.safeParse(await res.json().catch(() => null));
  if (!parsed.success) {
    console.log(JSON.stringify({ event: 'admin.approval.link.failed', status: res.status }));
    return c.body(unknownOutcomePage(), 502, PAGE_HEADERS);
  }
  const out = parsed.data;
  console.log(
    JSON.stringify({ event: 'admin.approval.link', decision: choice, result: out.result }),
  );
  return c.body(resultPage(out, choice === 'wrong_verdict'), 200, PAGE_HEADERS);
});

admin.post('/approvals/:id/:decision{approve|reject}', async (c) => {
  if (!isApprover(c.get('actor'), c.env.APPROVER_EMAILS))
    return c.json({ error: 'only an approver may decide' }, 403);
  // Approving needs the link, whose page shows what will be posted; by id only rejecting.
  if (c.req.param('decision') === 'approve')
    return c.json({ error: 'approve through the e-mailed link, which shows the action' }, 400);
  const id = c.req.param('id');
  if (!UUID.test(id)) return c.json({ error: 'bad approval id' }, 400);
  return proxy(c.env.BROKER, `/v1/approvals/${id}/decide`, asOperator(c, { decision: 'rejected' }));
});
admin.get('/audit', (c) => {
  const q = new URL(c.req.url).search;
  return proxy(c.env.BROKER, `/v1/attestations${q}`);
});
admin.get('/audit/:id', (c) =>
  proxy(c.env.BROKER, `/v1/attestations/${encodeURIComponent(c.req.param('id'))}`),
);
// Agent Worker keys (ADR 0018): public keys and pin state; Rotate for approvers only.
admin.get('/agent-keys', async (c) => c.json(await listAgentKeys(c.env)));
admin.get('/agent-keys/page', async (c) =>
  c.body(agentKeysPage(await listAgentKeys(c.env)), 200, PAGE_HEADERS),
);
admin.post('/agent-keys/:caller/rotate', async (c) => {
  const actor = c.get('actor');
  if (!isApprover(actor, c.env.APPROVER_EMAILS))
    return c.json({ error: 'only an approver may rotate keys' }, 403);
  const caller = CallerName.safeParse(c.req.param('caller'));
  if (!caller.success) return c.json({ error: 'unknown caller' }, 404);
  const admin = keyAdminOf(c.env, caller.data);
  if (!admin) return c.json({ error: 'that Worker is not reachable yet' }, 409);
  let next: PublicKeyInfo;
  try {
    next = await admin.rotate();
  } catch {
    // No error text: it comes from another Worker.
    console.error(
      JSON.stringify({
        event: 'admin.agent_keys.rotate_failed',
        caller: caller.data,
        by: actor.subject,
      }),
    );
    return c.json({ error: 'rotate failed' }, 502);
  }
  console.log(
    JSON.stringify({
      event: 'admin.agent_keys.rotate',
      caller: caller.data,
      kid: next.kid,
      by: actor.subject,
    }),
  );
  // Back to the page: it now shows the pending key to pin.
  return c.redirect('/admin/agent-keys/page', 303);
});

admin.get('/keys', (c) => proxy(c.env.BROKER, '/v1/keys'));
admin.post('/keys/:agent/rotate', (c) => {
  const agent = c.req.param('agent');
  if (!AgentId.safeParse(agent).success) return c.json({ error: 'bad agent id' }, 400);
  // The broker's attestation key: approvers only, and the broker checks again (#104).
  if (!isApprover(c.get('actor'), c.env.APPROVER_EMAILS))
    return c.json({ error: 'only an approver may rotate keys' }, 403);
  console.log(
    JSON.stringify({ event: 'admin.keys.rotate', agentId: agent, by: c.get('actor').subject }),
  );
  return proxy(c.env.BROKER, `/v1/keys/${agent}/rotate`, asOperator(c));
});

app.route('/admin', admin);

// Agent HTTP/WebSocket access (CLI interactive mode) also sits behind Access.
app.all('/agents/*', async (c) => {
  if (crossSiteWrite(c.req.raw)) return c.json({ error: 'cross-site request refused' }, 403);
  const actor = await verifyAccessJwt(c.req.raw, c.env.ACCESS_TEAM, c.env.ACCESS_AUD);
  if (!actor) return c.json({ error: 'unauthorized' }, 401);
  const url = new URL(c.req.url);
  if (!agentWriteAllowed(actor, c.req.method, url.pathname))
    return c.json(
      {
        error:
          'service tokens may only trigger run, digest or summary, and not for self-improvement',
      },
      403,
    );
  url.host = 'agents.internal';
  const headers = new Headers(c.req.raw.headers);
  // Never hand the operator's Access credentials to an agent Worker: since #104 that token is what
  // the broker needs to decide, rotate, halt and resume (review of #125, H1). Agents get only the
  // identity the gateway verified.
  for (const h of AGENT_STRIPPED_HEADERS) headers.delete(h);
  // The agents SDK's own headers: from agents 0.34, `x-cf-agents-subagent-url` on a WebSocket
  // connect opens a sub-agent copy without `onBeforeSubAgent`, and `x-agents-lifecycle-props` sets
  // an agent's props (security review of #178). No client of ours sends them.
  for (const h of [...headers.keys()]) if (/^x-(cf-)?agents-/i.test(h)) headers.delete(h);
  headers.set('x-custodes-actor', actor.subject);
  headers.set('x-custodes-actor-via', actor.via);
  // Only a class that has its own Worker is routed; anything else is a 404 here, never a fallback
  // to a shared Worker (custodes-agents runs no agent).
  const worker = agentWorker(c.env, url.pathname);
  if (worker === null) return c.json({ error: 'unknown agent class' }, 404);
  return worker.fetch(new Request(url, { method: c.req.method, headers, body: c.req.raw.body }));
});

/** Request headers that carry the operator's credentials, removed before proxying to an agent. */
export const AGENT_STRIPPED_HEADERS = [
  'cf-access-jwt-assertion',
  'cf-access-token',
  'cf-access-client-id',
  'cf-access-client-secret',
  'cookie',
  'authorization',
] as const;

/** Agent classes that moved to `custodes-triage` (ADR 0018). */
const TRIAGE_CLASSES = new Set(['triage-agent', 'proposal-review-agent']);

/** The Worker that runs the class in `/agents/<class>/...`, or null for a class that has none. */
export function agentWorker(
  env: {
    TRIAGE: Fetcher;
    PR_GATE: Fetcher;
    CHEATSHEET_REVIEW: Fetcher;
    BACKLOG_REVIEW: Fetcher;
    SELF_IMPROVEMENT: Fetcher;
  },
  path: string,
): Fetcher | null {
  const cls = path.split('/').filter(Boolean)[1] ?? '';
  if (TRIAGE_CLASSES.has(cls)) return env.TRIAGE;
  if (cls === 'pr-gate-agent') return env.PR_GATE;
  if (cls === 'cheatsheet-review-agent') return env.CHEATSHEET_REVIEW;
  if (cls === 'backlog-review-agent') return env.BACKLOG_REVIEW;
  if (cls === 'self-improvement-agent') return env.SELF_IMPROVEMENT;
  return null;
}

async function proxy(fetcher: Fetcher, path: string, init?: RequestInit): Promise<Response> {
  const res = await fetcher.fetch(`https://broker.internal${path}`, init);
  return new Response(res.body, {
    status: res.status,
    headers: { 'content-type': 'application/json' },
  });
}

export default {
  fetch: app.fetch,

  /**
   * Replies to approve+…/reject+… addresses (Email Routing still sends them here) are refused:
   * approvals happen through the link behind Access, which also checks who clicks (ADR 0017
   * amendment). A reply cannot carry a token intact: addresses are case-folded.
   */
  email(message: ForwardableEmailMessage): Promise<void> {
    console.warn(JSON.stringify({ event: 'email.approval.refused', reason: 'link_only' }));
    message.setReject('Approve with the link in the e-mail; replies are not accepted');
    return Promise.resolve();
  },
} satisfies ExportedHandler<GatewayEnv>;
