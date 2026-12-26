import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CASES, errorDetails, main, probe } from './openrouter-402.mjs';

void test('probe sends a synthetic request and returns only safe fields', async () => {
  const result = await probe(
    (url, init) => {
      assert.match(url, /\/custodes\/openrouter\/v1\/chat\/completions$/);
      assert.equal(init.headers['cf-aig-authorization'], 'Bearer test-token');
      assert.equal(init.redirect, 'error');
      assert.equal(
        init.body,
        JSON.stringify({
          model: 'openai/gpt-6.2-sol',
          messages: [{ role: 'user', content: 'Reply OK.' }],
          max_tokens: 2000,
          reasoning: { effort: 'medium' },
          provider: { data_collection: 'deny', require_parameters: true },
        }),
      );
      return Promise.resolve(new Response('sensitive error body', { status: 402 }));
    },
    'test-token',
    { name: 'sol-smoke', model: 'openai/gpt-6.2-sol', maxTokens: 2000 },
  );
  assert.deepEqual(result, {
    name: 'sol-smoke',
    maxTokens: 2000,
    status: 402,
    category: 'unrecognized',
  });
});

void test('classifies known 402 wording without returning the provider message', async () => {
  const cases = [
    ['You requested too many tokens; you can only afford 64.', 'request_affordability_reported'],
    ['Insufficient credits', 'insufficient_credits_reported'],
    ['The API key spending limit was reached', 'spend_limit_reported'],
    ['private provider detail', 'unrecognized'],
  ];
  for (const [message, expected] of cases) {
    const response = Response.json({ error: { message } }, { status: 402 });
    assert.deepEqual(await errorDetails(response), { category: expected });
  }
});

void test('rejects oversized errors without exposing their contents', async () => {
  const response = new Response('private'.repeat(3000), { status: 402 });
  assert.deepEqual(await errorDetails(response), { category: 'response_too_large' });
});

void test('reports only allowlisted AI Gateway codes for non-402 errors', async () => {
  for (const [code, expected] of [
    [2016, 'aig_2016_reported'],
    [2017, 'aig_2017_reported'],
    [2040, 'aig_2040_reported'],
    [2044, 'aig_2044_reported'],
    [9999, 'aig_other_reported'],
  ]) {
    const result = await probe(
      () =>
        Promise.resolve(Response.json({ internalCode: code, message: 'private' }, { status: 403 })),
      'test-token',
      { name: 'sol-small', model: 'openai/gpt-6.2-sol', maxTokens: 64 },
    );
    assert.deepEqual(result, {
      name: 'sol-small',
      maxTokens: 64,
      status: 403,
      category: 'unrecognized',
      gatewayCode: expected,
    });
  }
  const invalid = Response.json({ internalCode: 'private' }, { status: 403 });
  assert.deepEqual(await errorDetails(invalid), { category: 'unrecognized' });
});

void test('recognizes guardrail codes in gateway error wrappers', async () => {
  for (const body of [{ code: 2017 }, { error: { code: 2017 } }, { errors: [{ code: 2017 }] }]) {
    assert.deepEqual(await errorDetails(Response.json(body, { status: 403 })), {
      category: 'unrecognized',
      gatewayCode: 'aig_2017_reported',
    });
  }
});

void test('preserves the HTTP status when reading an error body fails', async () => {
  const body = new ReadableStream({
    pull() {
      throw new Error('private read error');
    },
  });
  const result = await probe(
    () => Promise.resolve(new Response(body, { status: 402 })),
    'test-token',
    { name: 'sol-small', model: 'openai/gpt-6.2-sol', maxTokens: 64 },
  );
  assert.deepEqual(result, {
    name: 'sol-small',
    maxTokens: 64,
    status: 402,
    category: 'unrecognized',
  });
});

void test('preserves the HTTP status when cancelling an oversized body fails', async () => {
  let cancelled = false;
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(16_385));
    },
    cancel() {
      cancelled = true;
      throw new Error('private cancellation error');
    },
  });
  const result = await probe(
    () => Promise.resolve(new Response(body, { status: 402 })),
    'test-token',
    { name: 'sol-small', model: 'openai/gpt-6.2-sol', maxTokens: 64 },
  );
  assert.equal(cancelled, true);
  assert.deepEqual(result, {
    name: 'sol-small',
    maxTokens: 64,
    status: 402,
    category: 'response_too_large',
  });
});

void test('probe suppresses transport errors', async () => {
  const result = await probe(
    () => {
      throw new Error('sensitive error');
    },
    'test-token',
    { name: 'sol-small', model: 'openai/gpt-6.2-sol', maxTokens: 64 },
  );
  assert.equal(result.status, 'transport_error');
});

void test('probe preserves HTTP 200 when cancelling a successful body fails', async () => {
  const body = new ReadableStream({
    cancel() {
      throw new Error('private cancellation error');
    },
  });
  const result = await probe(
    () => Promise.resolve(new Response(body, { status: 200 })),
    'test-token',
    { name: 'sol-runtime', model: 'openai/gpt-6.2-sol', maxTokens: 8000 },
  );
  assert.deepEqual(result, {
    name: 'sol-runtime',
    maxTokens: 8000,
    status: 200,
  });
});

void test('main rejects missing credentials without issuing requests', async () => {
  let called = false;
  const fetchImpl = () => {
    called = true;
    return Promise.resolve(new Response());
  };
  const result = await main(fetchImpl, '');
  assert.equal(result, 1);
  assert.equal(called, false);
});

void test('scheduled mode runs only the Sol 8000-token runtime case', async () => {
  const runtimeCases = CASES.filter((test) => test.name === 'sol-runtime');
  let calls = 0;
  const output = [];
  const log = console.log;
  console.log = (line) => {
    assert.equal(typeof line, 'string');
    output.push(line);
  };
  try {
    const result = await main(
      () => {
        calls++;
        return Promise.resolve(new Response('', { status: 200 }));
      },
      'test-token',
      runtimeCases,
    );
    assert.equal(result, 0);
    assert.equal(calls, 1);
    assert.equal(runtimeCases.length, 1);
    assert.equal(runtimeCases[0]?.maxTokens, 8000);
  } finally {
    console.log = log;
  }
});

void test('main runs every case and returns failure without printing response bodies', async () => {
  const statuses = [402, 200, 402, 200];
  /** @type {string[]} */
  const output = [];
  const log = console.log;
  /** @param {unknown} line */
  console.log = (line) => {
    assert.equal(typeof line, 'string');
    output.push(line);
  };
  try {
    const result = await main(
      () => Promise.resolve(new Response('sensitive body', { status: statuses.shift() })),
      'test-token',
    );
    assert.equal(result, 1);
    assert.equal(statuses.length, 0);
    assert.equal(output.length, 5);
    assert.match(output[1], /"name":"sol-small".*"status":402/);
    assert.match(output[4], /"name":"luna-control".*"status":200/);
    assert.doesNotMatch(output.join('\n'), /sensitive body|test-token/);
  } finally {
    console.log = log;
  }
});
