import assert from 'node:assert/strict';
import { test } from 'node:test';
import { main, probe } from './openrouter-402.mjs';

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
  assert.deepEqual(result, { name: 'sol-smoke', maxTokens: 2000, status: 402 });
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
