import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { CALLER_AGENTS, Policy } from '@custodes/schema';

/**
 * Who may decide approvals and mint approval tokens is fixed by bindings (ADR 0017 amendment):
 * only the gateway binds the broker's `BrokerAdmin` entrypoint, and only the broker itself binds
 * its `Keyring` and its audit database. A one-line wrangler change could undo that, so it is
 * pinned here for every Worker in the repository.
 */
interface Bindings {
  name?: string;
  workers_dev?: boolean;
  preview_urls?: boolean;
  routes?: unknown[];
  vars?: Record<string, string>;
  send_email?: { name: string; allowed_destination_addresses?: string[] }[];
  queues?: { consumers?: { queue: string }[]; producers?: { queue: string }[] };
  services?: { binding: string; service: string; entrypoint?: string }[];
  durable_objects?: { bindings: { name: string; class_name: string; script_name?: string }[] };
  d1_databases?: { binding: string; database_id: string }[];
  kv_namespaces?: { binding: string; id: string }[];
  workflows?: { binding: string; name: string; class_name: string; script_name?: string }[];
  containers?: Record<string, unknown>[];
  exports?: Record<string, { type?: string; container?: string }>;
  env?: Record<string, unknown>;
}

const WORKERS = new URL('../../../workers/', import.meta.url);

/** wrangler.jsonc without comments or trailing commas; anything else makes JSON.parse throw. */
function readWrangler(worker: string): Bindings {
  const text = readFileSync(new URL(`${worker}/wrangler.jsonc`, WORKERS), 'utf8');
  const json = text
    .split('\n')
    .map((l) => (/^\s*\/\//.test(l) ? '' : l))
    .join('\n')
    .replace(/,(\s*[}\]])/g, '$1');
  return JSON.parse(json) as Bindings;
}

const BROKER = 'custodes-github-broker';
/** The shared agents Worker: it runs no agent and has no broker binding; the gateway lists its registry. */
const SHARED = 'custodes-agents';
/**
 * Broker entrypoint → the one Worker (wrangler `name`) allowed to bind it (ADR 0018). Mirrors
 * CALLER_ENTRYPOINTS in workers/github-broker/src/callers.ts; a test below keeps them in step.
 */
const owner: Record<string, string> = {
  PrGateBroker: 'custodes-pr-gate',
  CheatsheetReviewBroker: 'custodes-cheatsheet-review',
  TriageBroker: 'custodes-triage',
  TriageApplyBroker: 'custodes-triage-apply',
  BacklogReviewBroker: 'custodes-backlog-review',
  SelfImprovementBroker: 'custodes-self-improvement',
};
const workers = readdirSync(WORKERS, { withFileTypes: true })
  .filter((d) => d.isDirectory())
  .map((d) => d.name);
const others = workers.filter((w) => w !== 'github-broker');
const auditDb = readWrangler('github-broker').d1_databases?.find((d) => d.binding === 'AUDIT');
const killSwitch = readWrangler('github-broker').kv_namespaces?.find(
  (k) => k.binding === 'KILL_SWITCH',
);

describe('bindings that carry approval authority', () => {
  it('reads every Worker, with no per-environment overrides that this test would not see', () => {
    expect(workers).toEqual(expect.arrayContaining(['agents', 'gateway', 'github-broker']));
    for (const w of workers) expect(readWrangler(w).env, w).toBeUndefined();
    // Names are what the binding checks below compare; two directories with one name would pass.
    const names = workers.map((w) => readWrangler(w).name);
    expect(new Set(names).size, names.join(',')).toBe(names.length);
    expect(auditDb?.database_id).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('give the gateway, and only the gateway, the broker admin entrypoint', () => {
    const gateway = readWrangler('gateway').services?.find((s) => s.service === BROKER);
    expect(gateway?.entrypoint).toBe('BrokerAdmin');
    for (const w of others.filter((x) => x !== 'gateway'))
      for (const s of readWrangler(w).services?.filter((x) => x.service === BROKER) ?? [])
        expect(s.entrypoint, w).not.toBe('BrokerAdmin');
  });

  it('give no Worker but the broker a GitHub PAT (C1, invariant 1; AISVS 9.5.4)', () => {
    for (const w of others) {
      const secrets =
        (readWrangler(w) as { secrets_store_secrets?: { binding: string; secret_name: string }[] })
          .secrets_store_secrets ?? [];
      for (const s of secrets) {
        expect(s.binding, `${w} binds ${s.binding}`).not.toMatch(/^(PAT_|GITHUB)/);
        expect(s.secret_name, `${w} binds ${s.secret_name}`).not.toMatch(/^github-pat-/);
      }
    }
    // The PAT_* CI secrets reach only the step that copies them into Secrets Store for the broker,
    // never a step that puts a Worker secret. Every workflow, any spelling GitHub resolves (context
    // names are case-insensitive), and steps split on any step key, named or not.
    const dir = new URL('../../../.github/workflows/', import.meta.url);
    const reference = /secrets\s*(\.\s*pat_|\[\s*['"]pat_)|tojson\(\s*secrets|secrets:\s*inherit/i;
    const step =
      /\n\s+- (?=(name|uses|run|id|if|env|with|shell|working-directory|timeout-minutes|continue-on-error):)/;
    const withPats = readdirSync(dir)
      .filter((f) => /\.ya?ml$/.test(f))
      .flatMap((f) => readFileSync(new URL(f, dir), 'utf8').split(step))
      .filter((st) => reference.test(st));
    expect(withPats.length).toBeGreaterThan(0);
    for (const st of withPats) {
      expect(st).toContain('sync-agent-secrets.sh');
      expect(st).not.toMatch(/wrangler\s+(versions\s+)?secret/);
    }
  });

  it('let no other Worker reach the Keyring or the audit database', () => {
    for (const w of others) {
      const b = readWrangler(w);
      expect(
        (b.durable_objects?.bindings ?? []).filter(
          (d) => d.class_name === 'Keyring' || d.script_name === BROKER,
        ),
        w,
      ).toEqual([]);
      expect(
        (b.d1_databases ?? []).filter((d) => d.database_id === auditDb?.database_id),
        w,
      ).toEqual([]);
    }
  });

  it('let only custodes-backlog-review bind the digest D1 custodes-backlog, and custodes-self-improvement read it (#132, #133)', () => {
    // Wrangler binds by id; the name is a label. Match either (final security pass of #168).
    const backlogId = readWrangler('backlog-review').d1_databases?.find(
      (d) => d.binding === 'BACKLOG',
    )?.database_id;
    expect(backlogId).toMatch(/^[0-9a-f-]{36}$/);
    for (const w of workers) {
      const binds = (readWrangler(w).d1_databases ?? []).filter(
        (d) =>
          d.database_id === backlogId ||
          (d as { database_name?: string }).database_name === 'custodes-backlog',
      );
      expect(binds.length, w).toBe(w === 'backlog-review' || w === 'self-improvement' ? 1 : 0);
      // self-improvement reads it (#133): its own binding name and no migrations. D1 has no
      // read-only binding; ReadOnlyBacklog runs SELECT only (workers/agents self-improvement tests).
      if (w === 'self-improvement') {
        expect(binds[0]?.binding).toBe('BACKLOG_READ');
        expect((binds[0] as { migrations_dir?: string }).migrations_dir).toBeUndefined();
      }
    }
  });

  it('give custodes-backlog-review exactly the cron its scheduled() handler accepts (#132)', () => {
    // The handler ignores any other cron, so a drift would silently stop the hourly run.
    const src = readFileSync(new URL('agents/src/crons.ts', WORKERS), 'utf8');
    const cron = /CRON_BACKLOG_REVIEW = '([^']+)'/.exec(src)?.[1];
    expect(cron).toBe('41 * * * *');
    // The summary e-mail (#132 cutover): both UTC hours of 07:00 and 16:00 in Warsaw, never :41.
    const summary = /CRON_BACKLOG_SUMMARY = '([^']+)'/.exec(src)?.[1];
    expect(summary).toBe('0 5,6,14,15 * * *');
    const w = readWrangler('backlog-review') as Bindings & { triggers?: { crons?: string[] } };
    expect(w.triggers?.crons).toEqual([cron, summary]);
  });

  it('let only the broker bind the kill switch (a KV binding can also write; #104)', () => {
    expect(killSwitch?.id).toMatch(/^[0-9a-f]{32}$/);
    // The gateway halts and resumes through BrokerAdmin, which checks the operator's own token.
    for (const w of others) {
      const kv = readWrangler(w).kv_namespaces ?? [];
      expect(
        kv.filter((k) => k.id === killSwitch?.id || k.binding === 'KILL_SWITCH'),
        w,
      ).toEqual([]);
    }
  });

  it('give the broker the same Access team, audience and approvers as the gateway (#104)', () => {
    const g = readWrangler('gateway').vars ?? {};
    const b = readWrangler('github-broker').vars ?? {};
    for (const v of ['ACCESS_TEAM', 'ACCESS_AUD', 'APPROVER_EMAILS']) {
      expect(g[v], v).toBeTruthy();
      expect(b[v], v).toBe(g[v]);
    }
  });

  it('let each agent Worker bind only its own broker entrypoint (ADR 0018)', () => {
    const brokerSrc = readFileSync(new URL('github-broker/src/index.ts', WORKERS), 'utf8');
    const exported = [...brokerSrc.matchAll(/export class (\w+) extends WorkerEntrypoint/g)].map(
      (m) => m[1],
    );
    expect(exported.sort()).toEqual([...Object.keys(owner), 'BrokerAdmin'].sort());
    for (const w of others) {
      const b = readWrangler(w);
      const toBroker = b.services?.filter((x) => x.service === BROKER) ?? [];
      // One broker binding per Worker: a second one would be a second identity.
      expect(toBroker.length, w).toBeLessThanOrEqual(1);
      for (const s of toBroker) {
        if (s.entrypoint === 'BrokerAdmin') continue;
        // No Worker binds the unsigned default entrypoint any more: every agent runs in its own
        // Worker with its own signed one, and the default refuses every agent id anyway.
        expect(s.entrypoint, `${w} binds the broker's unsigned default entrypoint`).toBeDefined();
        expect(owner[s.entrypoint ?? ''], `${w} binds ${s.entrypoint}`).toBe(b.name);
      }
    }
  });

  it('give a Worker with a Keyholder only a signed broker entrypoint (its key probe needs one)', () => {
    for (const w of workers) {
      const b = readWrangler(w);
      if (!(b.durable_objects?.bindings ?? []).some((d) => d.class_name === 'Keyholder')) continue;
      const toBroker = b.services?.filter((x) => x.service === BROKER) ?? [];
      expect(toBroker.length, w).toBe(1);
      expect(owner[toBroker[0]?.entrypoint ?? ''], `${w} must bind its own signed entrypoint`).toBe(
        b.name,
      );
    }
  });

  it('let no Worker reach an agent Worker directly (they share no binding)', () => {
    // The shared Worker counts too: binding it would reach the unmigrated agents without Access.
    const agentWorkers = new Set([...Object.values(owner), SHARED]);
    for (const w of workers) {
      const b = readWrangler(w);
      for (const s of b.services ?? []) {
        // The gateway (behind Access) may reach the shared Worker over HTTP, and a per-agent Worker
        // over HTTP or through its KeyAdmin entrypoint (public keys and Rotate only, ADR 0018).
        const fromGateway = b.name === 'custodes-gateway';
        // ADR 0019: triage hands proposals to triage-apply through its RPC entrypoint only.
        const triageToApply =
          b.name === 'custodes-triage' &&
          s.service === 'custodes-triage-apply' &&
          s.entrypoint === 'TriageApplyIntake';
        const allowed =
          s.service === b.name ||
          triageToApply ||
          (fromGateway && s.service === SHARED && s.entrypoint === undefined) ||
          (fromGateway &&
            Object.values(owner).includes(s.service) &&
            (s.entrypoint === undefined || s.entrypoint === 'KeyAdmin'));
        expect(agentWorkers.has(s.service) && !allowed, `${w} binds ${s.service}`).toBe(false);
      }
      for (const d of b.durable_objects?.bindings ?? [])
        expect(
          d.script_name !== undefined && agentWorkers.has(d.script_name),
          `${w} binds a Durable Object of ${d.script_name ?? ''}`,
        ).toBe(false);
    }
  });

  it('let only custodes-cheatsheet-review bind a Workflow, its own review class (ADR 0026)', () => {
    for (const w of workers) {
      const b = readWrangler(w);
      if (b.name === 'custodes-cheatsheet-review') continue;
      expect(b.workflows ?? [], `${w} workflows`).toEqual([]);
      // Workflow names are account-wide: no other Worker may declare one either.
      const declared = Object.entries(
        (b as { exports?: Record<string, { type?: string }> }).exports ?? {},
      ).filter(([, e]) => e.type === 'workflow');
      expect(declared, `${w} declares a Workflow`).toEqual([]);
    }
    // No script_name: the Workflow is this Worker's own class, which only calls its own agent.
    expect(readWrangler('cheatsheet-review').workflows).toEqual([
      {
        binding: 'CHEATSHEET_REVIEW_WORKFLOW',
        name: 'custodes-cheatsheet-review',
        class_name: 'CheatsheetReviewWorkflow',
      },
    ]);
  });

  it('let only custodes-cheatsheet-review run a container, its offline sandbox (#161 item 6, ADR 0025)', () => {
    for (const w of workers) {
      const b = readWrangler(w);
      if (b.name === 'custodes-cheatsheet-review') continue;
      expect(b.containers ?? [], `${w} containers`).toEqual([]);
      expect(
        (b.durable_objects?.bindings ?? []).filter((d) => d.class_name === 'RunSandbox'),
        `${w} binds RunSandbox`,
      ).toEqual([]);
      const withContainer = Object.entries(b.exports ?? {}).filter(
        ([k, e]) => k === 'RunSandbox' || e.container !== undefined,
      );
      expect(withContainer, `${w} exports a container class`).toEqual([]);
    }
    const cs = readWrangler('cheatsheet-review');
    // One image built from the repo's Dockerfile; the class starts it with enableInternet: false.
    expect(cs.containers).toEqual([
      {
        name: 'custodes-cheatsheet-review-sandbox',
        class_name: 'RunSandbox',
        scheduling_policy: 'durable_object',
        images: { base: { dockerfile: './sandbox/Dockerfile' } },
      },
    ]);
    expect(Object.entries(cs.exports ?? {}).filter(([, e]) => e.container !== undefined)).toEqual([
      [
        'RunSandbox',
        {
          type: 'durable-object',
          storage: 'sqlite',
          container: 'custodes-cheatsheet-review-sandbox',
        },
      ],
    ]);
    expect(
      (cs.durable_objects?.bindings ?? []).filter((d) => d.class_name === 'RunSandbox'),
    ).toEqual([{ name: 'RUN_SANDBOX', class_name: 'RunSandbox' }]);
  });

  it('give a container exactly to the Workers whose agents have executesCode (ADR 0027)', () => {
    // A container runs code that is not ours (T3): it must show in the policy and its capability
    // diff, and an executesCode grant must not outlive the container it was for.
    const policy = Policy.parse(
      JSON.parse(readFileSync(new URL('github-broker/policy/policy.json', WORKERS), 'utf8')),
    );
    const executes = (id: string) =>
      Object.hasOwn(policy.agents, id) && policy.agents[id]?.executesCode === true;
    const withContainer = new Set<string>();
    for (const w of workers) {
      const b = readWrangler(w);
      if ((b.containers ?? []).length === 0) continue;
      withContainer.add(b.name ?? '');
      const agents = Object.hasOwn(CALLER_AGENTS, b.name ?? '')
        ? CALLER_AGENTS[b.name as keyof typeof CALLER_AGENTS]
        : [];
      expect(agents.length, `${w} runs a container but no agent`).toBeGreaterThan(0);
      for (const id of agents) expect(executes(id), `${w}: ${id} lacks executesCode`).toBe(true);
    }
    for (const [id, a] of Object.entries(policy.agents)) {
      if (!a.executesCode) continue;
      const worker = Object.entries(CALLER_AGENTS).find(([, ids]) => ids.includes(id))?.[0];
      expect(withContainer.has(worker ?? ''), `${id} has executesCode but no container`).toBe(true);
    }
  });

  it('let only custodes-triage bind the triage-apply intake (ADR 0019)', () => {
    for (const w of workers)
      for (const s of readWrangler(w).services ?? [])
        if (s.service === 'custodes-triage-apply' && s.entrypoint === 'TriageApplyIntake')
          expect(readWrangler(w).name, w).toBe('custodes-triage');
    const triage = readWrangler('triage').services?.find((s) => s.binding === 'TRIAGE_APPLY');
    expect(triage).toEqual({
      binding: 'TRIAGE_APPLY',
      service: 'custodes-triage-apply',
      entrypoint: 'TriageApplyIntake',
    });
    // The shared Worker must not get a write path before triage moves out of it.
    expect(
      readWrangler('agents').services?.some((s) => s.service === 'custodes-triage-apply') ?? false,
    ).toBe(false);
  });

  it('keep agent Workers off the internet: no workers.dev, previews or routes (ADR 0018)', () => {
    const agentWorkers = new Set([...Object.values(owner), SHARED]);
    for (const w of workers) {
      const b = readWrangler(w);
      if (!agentWorkers.has(b.name ?? '')) continue;
      expect(b.workers_dev, `${w} workers_dev`).toBe(false);
      expect(b.preview_urls, `${w} preview_urls`).toBe(false);
      expect(b.routes ?? [], `${w} routes`).toEqual([]);
      expect((b as { route?: unknown }).route, `${w} route`).toBeUndefined();
    }
  });

  it('let CALLER_NAME only name the Worker itself, and only where a Keyholder signs', () => {
    for (const w of workers) {
      const b = readWrangler(w);
      const caller = b.vars?.['CALLER_NAME'];
      const keyholder = (b.durable_objects?.bindings ?? []).some(
        (d) => d.class_name === 'Keyholder',
      );
      expect(caller === undefined, `${w}: CALLER_NAME and Keyholder go together`).toBe(!keyholder);
      if (caller !== undefined) expect(caller, w).toBe(b.name);
    }
  });

  it("let agent Workers e-mail only the operators (the gateway's approvers)", () => {
    // The shared Worker used to hold the reference list; it binds no e-mail since it runs no agent.
    const allowed = (readWrangler('gateway').vars?.['APPROVER_EMAILS'] ?? '')
      .split(',')
      .map((a) => a.trim())
      .filter((a) => a !== '');
    expect(allowed.length).toBeGreaterThan(0);
    expect(readWrangler('agents').send_email, 'custodes-agents runs no agent').toBeUndefined();
    let bound = 0;
    for (const w of workers)
      for (const e of readWrangler(w).send_email ?? []) {
        bound += 1;
        expect(e.allowed_destination_addresses, `${w} ${e.name}`).toEqual(allowed);
      }
    expect(bound).toBeGreaterThan(0);
  });

  it('give every Worker that e-mails the gateway kill switch page as its stop link (#211)', () => {
    const route = readWrangler('gateway').routes?.[0] as { pattern?: string } | undefined;
    expect(route?.pattern).toMatch(/^[a-z0-9.-]+$/);
    let bound = 0;
    for (const w of workers) {
      const b = readWrangler(w);
      if (!b.send_email?.length) continue;
      bound += 1;
      expect(b.vars?.['KILL_SWITCH_URL'], w).toBe(
        `https://${route?.pattern}/admin/kill-switch/page`,
      );
    }
    expect(bound).toBeGreaterThan(0);
  });

  it('keep custodes-agents empty: no binding, var, queue, cron or agent class (ADR 0018)', () => {
    // It runs no agent and must not get one back quietly (review of #122, L1).
    const shared = readWrangler('agents') as Bindings & Record<string, unknown>;
    for (const key of [
      'services',
      'ai',
      'kv_namespaces',
      'd1_databases',
      'r2_buckets',
      'durable_objects',
      'queues',
      'send_email',
      'vars',
      'secrets_store_secrets',
      'workflows',
    ])
      expect(shared[key], `custodes-agents has ${key}`).toBeUndefined();
    expect((shared['triggers'] as { crons?: unknown[] } | undefined)?.crons).toEqual([]);
    const exportsLive = Object.entries(
      (shared.exports ?? {}) as Record<string, { state?: string }>,
    ).filter(([, e]) => e.state === undefined);
    expect(exportsLive, 'a live Durable Object class in custodes-agents').toEqual([]);
    const index = readFileSync(new URL('agents/src/index.ts', WORKERS), 'utf8');
    expect(index, 'custodes-agents exports a class').not.toMatch(/^export (\{|class)/m);
  });

  it("bind and sync every policy token in the broker (lean review of #188: a PAT the broker can't read)", () => {
    const policy = JSON.parse(
      readFileSync(new URL('github-broker/policy/policy.json', WORKERS), 'utf8'),
    ) as {
      agents: Record<string, { tokenBinding: string }>;
      reads: Record<string, { tokenBinding: string }>;
    };
    const tokens = new Set(
      [...Object.values(policy.agents), ...Object.values(policy.reads)].map((a) => a.tokenBinding),
    );
    const broker = readWrangler('github-broker') as Bindings & {
      secrets_store_secrets?: { binding: string }[];
    };
    const bound = new Set((broker.secrets_store_secrets ?? []).map((s) => s.binding));
    const deploy = readFileSync(
      new URL('../.github/workflows/deploy-workers.yml', WORKERS),
      'utf8',
    );
    for (const t of tokens) {
      expect(bound.has(t), `${t} is not a broker binding`).toBe(true);
      expect(deploy, `${t} is not synced by deploy-workers`).toContain(
        `${t}: \${{ secrets.${t} }}`,
      );
    }
  });

  it('give every queue one consumer Worker', () => {
    const consumers = workers.flatMap((w) =>
      (readWrangler(w).queues?.consumers ?? []).map((c) => c.queue),
    );
    expect(new Set(consumers).size, consumers.join(',')).toBe(consumers.length);
  });
});
