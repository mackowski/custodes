import { describe, expect, it, vi } from 'vitest';
import { INLINE_COMMENT_MARKER } from '@custodes/schema';
import { executeAction, GitHubApiError, GitHubRest } from '../src/api.js';
import { GitHubReadClient } from '../src/read.js';
import type { GitHubIdentity } from '../src/identity.js';

const id: GitHubIdentity = { agentId: 'triage', token: () => Promise.resolve('tok') };

describe('GitHubRest', () => {
  it('sends a bearer token and appends trailers to comments', async () => {
    const fetchMock = vi.fn(() =>
      Promise.resolve(
        new Response(JSON.stringify({ html_url: 'https://github.com/x/y/issues/1#c' }), {
          status: 201,
        }),
      ),
    );
    const api = new GitHubRest(id, fetchMock);
    const r = await executeAction(
      api,
      { type: 'issue.comment', repo: 'x/y', issue: 1, body: 'hi' },
      (b) => `${b}\n--trailer`,
    );
    expect(r.githubUrl).toContain('issues/1');
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://api.github.com/repos/x/y/issues/1/comments');
    expect((init.headers as Record<string, string>)['authorization']).toBe('Bearer tok');
    expect(JSON.parse(init.body as string)).toEqual({ body: 'hi\n--trailer' });
  });
  it('does not leak the body into errors', async () => {
    const fetchMock = vi.fn(() => Promise.resolve(new Response('forbidden', { status: 403 })));
    const api = new GitHubRest(id, fetchMock);
    await expect(api.createIssueComment('x/y', 1, 'SECRET-BODY')).rejects.toThrow(/GitHub 403/);
    await expect(api.createIssueComment('x/y', 1, 'SECRET-BODY')).rejects.not.toThrow(
      /SECRET-BODY/,
    );
  });
});

describe('GitHubReadClient redirects', () => {
  it('never follows a redirect: a 301 is a failed read', async () => {
    const fetchMock = vi.fn(() => Promise.resolve(new Response(null, { status: 301 })));
    const client = new GitHubReadClient(id, fetchMock);
    const r = await client.get('/repos/x/y/issues/1');
    expect(r.ok).toBe(false);
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(init.redirect).toBe('manual');
  });
});

describe('GitHubRest redirects', () => {
  it('never follows a redirect: a 301 for a transferred issue throws before anything is written', async () => {
    const fetchMock = vi.fn(() =>
      Promise.resolve(
        new Response(null, {
          status: 301,
          headers: { location: 'https://api.github.com/repositories/9/issues/1' },
        }),
      ),
    );
    const api = new GitHubRest(id, fetchMock);
    await expect(
      executeAction(
        api,
        { type: 'issue.close', repo: 'x/y', issue: 1, body: 'done', stateReason: 'completed' },
        (b) => b,
      ),
    ).rejects.toThrow(/GitHub 301/);
    // Only the comment was attempted, with redirects off; the close never ran.
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(init.redirect).toBe('manual');
  });
});

describe('executeAction retired actions', () => {
  it('cannot post a plain review (it could approve) or a pull request comment', async () => {
    const fetchMock = vi.fn(() => Promise.resolve(Response.json({})));
    const api = new GitHubRest(id, fetchMock);
    const repo = 'mackowski/custodes-sandbox';
    for (const action of [
      { type: 'pr.review', repo, pull: 1, event: 'APPROVE', body: 'x' },
      { type: 'pr.comment', repo, pull: 1, body: 'x' },
    ] as const)
      await expect(executeAction(api, action, (b) => b)).rejects.toThrow('retired');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('executeAction pr.close', () => {
  const action = { type: 'pr.close' as const, repo: 'o/r', pull: 7, body: 'reason' };

  it('posts the decorated comment first, then closes the pull request, and never merges', async () => {
    const calls: { url: string; method: string; body: unknown }[] = [];
    const fetchMock = vi.fn((url: string, init: RequestInit) => {
      calls.push({ url, method: init.method ?? '', body: JSON.parse(init.body as string) });
      return Promise.resolve(
        Response.json({ html_url: 'https://github.com/o/r/pull/7#c', state: 'closed' }),
      );
    });
    const api = new GitHubRest(id, fetchMock as unknown as typeof fetch);
    const r = await executeAction(api, action, (b) => `${b}\n--trailer`);
    expect(r.githubUrl).toBe('https://github.com/o/r/pull/7#c');
    expect(calls).toEqual([
      {
        url: 'https://api.github.com/repos/o/r/issues/7/comments',
        method: 'POST',
        body: { body: 'reason\n--trailer' },
      },
      {
        url: 'https://api.github.com/repos/o/r/pulls/7',
        method: 'PATCH',
        body: { state: 'closed' },
      },
    ]);
  });

  it('does not close the pull request when the comment fails', async () => {
    const fetchMock = vi.fn(() => Promise.resolve(new Response('forbidden', { status: 403 })));
    const api = new GitHubRest(id, fetchMock);
    await expect(executeAction(api, action, (b) => b)).rejects.toThrow(/GitHub 403/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url] = fetchMock.mock.calls[0] as unknown as [string];
    expect(url).toContain('/issues/7/comments');
  });
});

describe('executeAction issue.close (ADR 0024)', () => {
  const action = {
    type: 'issue.close' as const,
    repo: 'o/r',
    issue: 9,
    body: 'fixed in #10',
    stateReason: 'not_planned' as const,
  };
  const record = (respond: (n: number) => Response) => {
    const calls: { url: string; method: string; body: unknown }[] = [];
    const fetchMock = vi.fn((url: string, init: RequestInit) => {
      calls.push({ url, method: init.method ?? '', body: JSON.parse(init.body as string) });
      return Promise.resolve(respond(calls.length));
    });
    return { calls, api: new GitHubRest(id, fetchMock as unknown as typeof fetch) };
  };

  it('posts the decorated comment first, then closes with state_reason', async () => {
    const { calls, api } = record(() =>
      Response.json({ html_url: 'https://github.com/o/r/issues/9#c', state: 'closed' }),
    );
    const r = await executeAction(api, action, (b) => `${b}\n--trailer`);
    expect(r.githubUrl).toBe('https://github.com/o/r/issues/9#c');
    expect(calls).toEqual([
      {
        url: 'https://api.github.com/repos/o/r/issues/9/comments',
        method: 'POST',
        body: { body: 'fixed in #10\n--trailer' },
      },
      {
        url: 'https://api.github.com/repos/o/r/issues/9',
        method: 'PATCH',
        body: { state: 'closed', state_reason: 'not_planned' },
      },
    ]);
  });
  it('keeps the posted comment and propagates the error when the close fails', async () => {
    const { calls, api } = record((n) =>
      n === 1
        ? Response.json({ html_url: 'https://github.com/o/r/issues/9#c' })
        : new Response('no', { status: 422 }),
    );
    await expect(executeAction(api, action, (b) => b)).rejects.toMatchObject({
      name: 'GitHubApiError',
      status: 422,
    });
    expect(calls.map((c) => c.method)).toEqual(['POST', 'PATCH']);
  });
  it('does not close the issue when the comment fails', async () => {
    const { calls, api } = record(() => new Response('forbidden', { status: 403 }));
    await expect(executeAction(api, action, (b) => b)).rejects.toThrow(/GitHub 403/);
    expect(calls).toHaveLength(1);
  });
});

describe('executeAction issue.unassign (ADR 0024)', () => {
  const action = {
    type: 'issue.unassign' as const,
    repo: 'o/r',
    issue: 9,
    assignees: ['Alice'],
  };
  const api = (reply: unknown) => {
    const calls: { url: string; method: string; body: unknown }[] = [];
    const fetchMock = vi.fn((url: string, init: RequestInit) => {
      calls.push({ url, method: init.method ?? '', body: JSON.parse(init.body as string) });
      return Promise.resolve(Response.json(reply));
    });
    return { calls, api: new GitHubRest(id, fetchMock as unknown as typeof fetch) };
  };

  it('sends DELETE /assignees and accepts a result without the login', async () => {
    const t = api({ assignees: [{ login: 'bob' }] });
    await expect(executeAction(t.api, action, (b) => b)).resolves.toEqual({});
    expect(t.calls).toEqual([
      {
        url: 'https://api.github.com/repos/o/r/issues/9/assignees',
        method: 'DELETE',
        body: { assignees: ['Alice'] },
      },
    ]);
  });
  it('throws GitHubApiError 422 when GitHub still lists the login, whatever its case', async () => {
    for (const reply of [
      { assignees: [{ login: 'alice' }] },
      { assignees: [{ login: 'ALICE' }] },
    ]) {
      const err = await executeAction(api(reply).api, action, (b) => b).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(GitHubApiError);
      expect(err).toMatchObject({ status: 422 });
    }
  });
});

describe('executeAction pr.review.approve (ADR 0032)', () => {
  it('posts one APPROVE review pinned to the commit, no inline comments, trailers on the body', async () => {
    const sha = '0123456789abcdef0123456789abcdef01234567';
    const fetchMock = vi.fn(() =>
      Promise.resolve(
        Response.json({ html_url: 'https://github.com/o/r/pull/7#pullrequestreview-2' }),
      ),
    );
    const r = await executeAction(
      new GitHubRest(id, fetchMock),
      { type: 'pr.review.approve', repo: 'o/r', pull: 7, commitId: sha, body: 'Looks good.' },
      (b) => `${b}\n--trailer`,
    );
    expect(r.githubUrl).toContain('pullrequestreview');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://api.github.com/repos/o/r/pulls/7/reviews');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body as string)).toEqual({
      commit_id: sha,
      event: 'APPROVE',
      body: 'Looks good.\n--trailer',
      comments: [],
    });
  });
});

describe('executeAction pr.review.inline', () => {
  const sha = '0123456789abcdef0123456789abcdef01234567';
  it('posts one review pinned to the commit, trailers on the body only, multi-line ranges mapped', async () => {
    const fetchMock = vi.fn(() =>
      Promise.resolve(
        Response.json({ html_url: 'https://github.com/o/r/pull/7#pullrequestreview-1' }),
      ),
    );
    const api = new GitHubRest(id, fetchMock);
    const r = await executeAction(
      api,
      {
        type: 'pr.review.inline',
        repo: 'o/r',
        pull: 7,
        commitId: sha,
        event: 'REQUEST_CHANGES',
        body: 'summary',
        comments: [
          { path: 'cheatsheets/A.md', line: 12, side: 'RIGHT', body: 'one' },
          { path: 'cheatsheets/A.md', line: 20, startLine: 18, side: 'RIGHT', body: 'range' },
        ],
      },
      (b) => `${b}\n--trailer`,
    );
    expect(r.githubUrl).toContain('pullrequestreview');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://api.github.com/repos/o/r/pulls/7/reviews');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body as string)).toEqual({
      commit_id: sha,
      event: 'REQUEST_CHANGES',
      body: 'summary\n--trailer',
      comments: [
        { path: 'cheatsheets/A.md', line: 12, side: 'RIGHT', body: `${INLINE_COMMENT_MARKER}one` },
        {
          path: 'cheatsheets/A.md',
          line: 20,
          side: 'RIGHT',
          body: `${INLINE_COMMENT_MARKER}range`,
          start_line: 18,
          start_side: 'RIGHT',
        },
      ],
    });
  });

  it('does not leak comment bodies into errors', async () => {
    const fetchMock = vi.fn(() => Promise.resolve(new Response('Unprocessable', { status: 422 })));
    const api = new GitHubRest(id, fetchMock);
    const p = api.createInlinePullReview('o/r', 7, {
      commitId: sha,
      event: 'COMMENT',
      body: 'SECRET-BODY',
      comments: [{ path: 'a.md', line: 1, side: 'RIGHT', body: 'SECRET-COMMENT' }],
    });
    await expect(p).rejects.toThrow(/GitHub 422/);
    await expect(p).rejects.not.toThrow(/SECRET/);
  });
});

describe('GitHubRest default fetch', () => {
  it('calls the global fetch unbound (a bound call throws "Illegal invocation" in Workers)', async () => {
    let receiver: unknown = 'not called';
    vi.stubGlobal('fetch', function (this: unknown) {
      // eslint-disable-next-line @typescript-eslint/no-this-alias -- the receiver is what this test inspects
      receiver = this;
      return Promise.resolve(
        Response.json({ html_url: 'https://github.com/x/y/issues/1#c' }, { status: 201 }),
      );
    });
    try {
      await new GitHubRest(id).createIssueComment('x/y', 1, 'hi');
      expect(receiver).toBeUndefined();
      // The read client shares the default: every /v1/read broke this way on 2026-09-29.
      receiver = 'not called';
      await new GitHubReadClient(id).get('/repos/x/y/issues/1');
      expect(receiver).toBeUndefined();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('buildReadPath', () => {
  it('builds only allow-listed paths from structured input', async () => {
    const { buildReadPath } = await import('../src/read.js');
    expect(
      buildReadPath({ repo: 'OWASP/CheatSheetSeries', resource: 'cheatsheets', query: {} }),
    ).toBe('/repos/OWASP/CheatSheetSeries/contents/cheatsheets');
    expect(buildReadPath({ repo: 'o/r', resource: 'labels', query: {} })).toBe(
      '/repos/o/r/labels?per_page=100',
    );
    expect(
      buildReadPath({
        repo: 'o/r',
        resource: 'issues',
        query: { state: 'open', since: '2026-09-01T00:00:00Z', per_page: 50 },
      }),
    ).toBe('/repos/o/r/issues?state=open&since=2026-09-01T00%3A00%3A00Z&per_page=50');
  });

  it('builds numbered and file resources from validated fields only', async () => {
    const { buildReadPath } = await import('../src/read.js');
    expect(buildReadPath({ repo: 'o/r', resource: 'issue', query: {}, number: 7 })).toBe(
      '/repos/o/r/issues/7',
    );
    expect(
      buildReadPath({
        repo: 'o/r',
        resource: 'timeline',
        query: { page: 2, state: 'all' },
        number: 7,
      }),
    ).toBe('/repos/o/r/issues/7/timeline?per_page=100&page=2');
    expect(buildReadPath({ repo: 'o/r', resource: 'comments', query: {}, number: 7 })).toBe(
      '/repos/o/r/issues/7/comments?per_page=100&page=1',
    );
    expect(buildReadPath({ repo: 'o/r', resource: 'pull', query: {}, number: 9 })).toBe(
      '/repos/o/r/pulls/9',
    );
    expect(
      buildReadPath({
        repo: 'o/r',
        resource: 'pull_file_at_ref',
        query: {},
        path: 'cheatsheets_draft/A_Cheat_Sheet.md',
        ref: '0123456789abcdef0123456789abcdef01234567',
      }),
    ).toBe(
      '/repos/o/r/contents/cheatsheets_draft/A_Cheat_Sheet.md?ref=0123456789abcdef0123456789abcdef01234567',
    );
    expect(buildReadPath({ repo: 'o/r', resource: 'pull_files', query: {}, number: 9 })).toBe(
      '/repos/o/r/pulls/9/files?per_page=100&page=1',
    );
    expect(buildReadPath({ repo: 'o/r', resource: 'pull_reviews', query: {}, number: 9 })).toBe(
      '/repos/o/r/pulls/9/reviews?per_page=100&page=1',
    );
    expect(() => buildReadPath({ repo: 'o/r', resource: 'pull_reviews', query: {} })).toThrow();
    expect(
      buildReadPath({
        repo: 'o/r',
        resource: 'pull_review_comments',
        query: { per_page: 50, page: 2, since: '2026-09-01T00:00:00Z' },
        number: 9,
      }),
    ).toBe('/repos/o/r/pulls/9/comments?per_page=50&page=2');
    expect(
      buildReadPath({ repo: 'o/r', resource: 'cheatsheet', query: {}, file: 'A_Cheat_Sheet.md' }),
    ).toBe('/repos/o/r/contents/cheatsheets/A_Cheat_Sheet.md');
    expect(() => buildReadPath({ repo: 'o/r', resource: 'issue', query: {} })).toThrow();
  });

  it('passes a single label filter on issue listings', async () => {
    const { buildReadPath } = await import('../src/read.js');
    expect(
      buildReadPath({
        repo: 'o/r',
        resource: 'issues',
        query: { state: 'open', labels: 'ACK_OBTAINED' },
      }),
    ).toBe('/repos/o/r/issues?state=open&labels=ACK_OBTAINED');
  });
});

describe('buildReadPath pulls', () => {
  it('lists pull requests with defaults', async () => {
    const { buildReadPath } = await import('../src/read.js');
    expect(buildReadPath({ repo: 'o/r', resource: 'pulls', query: {} })).toBe(
      '/repos/o/r/pulls?state=open&per_page=100&page=1',
    );
  });

  it('honours state, sort, direction and paging but drops since and labels', async () => {
    const { buildReadPath } = await import('../src/read.js');
    expect(
      buildReadPath({
        repo: 'o/r',
        resource: 'pulls',
        query: {
          state: 'all',
          sort: 'updated',
          direction: 'asc',
          per_page: 30,
          page: 2,
          since: '2026-09-01T00:00:00Z',
          labels: 'ACK_OBTAINED',
        },
      }),
    ).toBe('/repos/o/r/pulls?state=all&sort=updated&direction=asc&per_page=30&page=2');
  });

  it('maps the issues sort "comments" to the pulls sort "popularity"', async () => {
    const { buildReadPath } = await import('../src/read.js');
    expect(buildReadPath({ repo: 'o/r', resource: 'pulls', query: { sort: 'comments' } })).toBe(
      '/repos/o/r/pulls?state=open&sort=popularity&per_page=100&page=1',
    );
  });
});

describe('executeAction issue.assign', () => {
  const action = { type: 'issue.assign' as const, repo: 'o/r', issue: 3, assignees: ['Alice'] };
  const run = (res: Response) => {
    const fetchMock = vi.fn(() => Promise.resolve(res));
    return {
      fetchMock,
      p: executeAction(new GitHubRest(id, fetchMock), action, (b) => b),
    };
  };

  it('posts to /assignees and succeeds when the login is in the answer (case-insensitive)', async () => {
    const { fetchMock, p } = run(
      Response.json({ assignees: [{ login: 'alice' }] }, { status: 201 }),
    );
    await expect(p).resolves.toEqual({});
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://api.github.com/repos/o/r/issues/3/assignees');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body as string)).toEqual({ assignees: ['Alice'] });
  });

  it('throws GitHubApiError when GitHub silently left the login out', async () => {
    const { p } = run(Response.json({ assignees: [{ login: 'bob' }] }, { status: 201 }));
    await expect(p).rejects.toMatchObject({ name: 'GitHubApiError', status: 422 });
  });

  it('throws when the answer has no assignees at all', async () => {
    const { p } = run(Response.json({}, { status: 201 }));
    await expect(p).rejects.toThrow(/did not assign/);
  });
});

describe('cheatsheet_search (ADR 0023)', () => {
  it('adds the repository and path qualifiers itself and caps the page size', async () => {
    const { buildReadPath } = await import('../src/read.js');
    const path = buildReadPath({
      repo: 'OWASP/CheatSheetSeries',
      resource: 'cheatsheet_search',
      query: { per_page: 100, page: 2 },
      search: 'password hashing',
    });
    const url = new URL(`https://api.github.com${path}`);
    expect(url.pathname).toBe('/search/code');
    expect(url.searchParams.get('q')).toBe(
      'password hashing repo:OWASP/CheatSheetSeries path:cheatsheets',
    );
    expect(url.searchParams.get('per_page')).toBe('20');
    expect(url.searchParams.get('page')).toBe('2');
    expect(() =>
      buildReadPath({ repo: 'o/r', resource: 'cheatsheet_search', query: {} }),
    ).toThrow();
  });
});

describe('executeAction pr.ci.approve (#132 v2)', () => {
  const head = 'a'.repeat(40);
  const action = { type: 'pr.ci.approve' as const, repo: 'o/r', pull: 7, headSha: head };
  const listUrl = `https://api.github.com/repos/o/r/actions/runs?head_sha=${head}&status=action_required&per_page=100`;
  // GitHub's shape of a run held for approval: status completed, conclusion action_required.
  const run = (id: number, over: Record<string, unknown> = {}) => ({
    id,
    head_sha: head,
    event: 'pull_request',
    status: 'completed',
    conclusion: 'action_required',
    ...over,
  });
  const mock = (runs: unknown[]) => {
    const calls: { url: string; method: string }[] = [];
    const fetchMock = vi.fn((url: string, init: RequestInit) => {
      calls.push({ url, method: init.method ?? '' });
      if (init.method === 'GET') return Promise.resolve(Response.json({ workflow_runs: runs }));
      // GitHub answers an approval with 201 and no body.
      return Promise.resolve(new Response(null, { status: 201 }));
    });
    return { calls, api: new GitHubRest(id, fetchMock as unknown as typeof fetch) };
  };

  it('approves only pull_request runs held at that exact commit', async () => {
    const { calls, api } = mock([
      run(1),
      run(2, { head_sha: 'b'.repeat(40) }),
      run(3, { event: 'pull_request_target' }),
      run(4, { conclusion: 'success' }),
    ]);
    const r = await executeAction(api, action, (b) => b);
    expect(r.githubUrl).toBe('https://github.com/o/r/pull/7/checks');
    expect(calls).toEqual([
      { url: listUrl, method: 'GET' },
      { url: 'https://api.github.com/repos/o/r/actions/runs/1/approve', method: 'POST' },
    ]);
  });

  it('approves nothing and fails when no run at the head is held', async () => {
    const { calls, api } = mock([run(4, { conclusion: 'success' })]);
    await expect(executeAction(api, action, (b) => b)).rejects.toBeInstanceOf(GitHubApiError);
    expect(calls).toEqual([{ url: listUrl, method: 'GET' }]);
  });
});

describe('pr.draft.create (#133)', () => {
  const action = {
    type: 'pr.draft.create' as const,
    repo: 'mackowski/custodes',
    title: 't',
    body: 'b',
    files: [{ path: 'docs/agents/a.md', content: 'x' }],
  };

  it('never runs without the broker draft checks, and writes nothing then', async () => {
    const fetchMock = vi.fn(() => Promise.resolve(Response.json({})));
    await expect(executeAction(new GitHubRest(id, fetchMock), action, (b) => b)).rejects.toThrow(
      /draft checks/,
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('turns a GraphQL error into a GitHubApiError with its type only', async () => {
    const fetchMock = vi.fn(() =>
      Promise.resolve(
        Response.json({ data: null, errors: [{ type: 'FORBIDDEN', message: 'SECRET-BODY' }] }),
      ),
    );
    const err = await new GitHubRest(id, fetchMock)
      .graphql('query{viewer{login}}', {})
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GitHubApiError);
    expect(String(err)).toContain('FORBIDDEN');
    expect(String(err)).not.toContain('SECRET-BODY');
  });
});

describe('openPullHeads', () => {
  it("counts only pull requests whose head branch is in the repository, not a fork's", async () => {
    const fetchMock = vi.fn(() =>
      Promise.resolve(
        Response.json([
          { head: { ref: 'custodes/self-improvement/a', repo: { full_name: 'o/r' } } },
          { head: { ref: 'custodes/self-improvement/b', repo: { full_name: 'fork/r' } } },
          { head: { ref: 'custodes/self-improvement/c', repo: null } },
          { head: { ref: 'feat/x', repo: { full_name: 'o/r' } } },
        ]),
      ),
    );
    await expect(new GitHubRest(id, fetchMock).openPullHeads('o/r')).resolves.toEqual([
      'custodes/self-improvement/a',
      'feat/x',
    ]);
  });
});
