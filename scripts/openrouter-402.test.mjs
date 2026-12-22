import assert from 'node:assert/strict';
import { test } from 'node:test';
import { main, probe } from './openrouter-402.mjs';

void test('probe sends a synthetic request through the gateway and returns only safe fields', async () => {
  const result = await probe(
    async (url, init) => {
      assert.match(url, /\/custodes\/openrouter\/v1\/chat\/completions$/);
      assert.equal(init.headers['cf-aig-authorization'], 'Bearer test-token');
      assert.equal(init.redirect, 'error');
      const request = JSON.parse(init.body);
      assert.equal(request.max_tokens, 2000);
      assert.deepEqual(request.provider, { data_collection: 'deny', require_parameters: true });
      return new Response('sensitive error body', { status: 402 });
    },
    'test-token',
    { name: 'sol-smoke', model: 'openai/gpt-6.2-sol', maxTokens: 2000 },
  );
  assert.deepEqual(result, { name: 'sol-smoke', maxTokens: 2000, status: 402 });
});

void test('probe suppresses transport errors', async () => {
  const result = await probe(
    async () => {
      throw new Error('sensitive error');
    },
    'test-token',
    { name: 'sol-small', model: 'openai/gpt-6.2-sol', maxTokens: 64 },
  );
  assert.equal(result.status, 'transport_error');
});

void test('main rejects missing credentials without issuing requests', async () => {
  let called = false;
  const result = await main(async () => {
    called = true;
  }, '');
  assert.equal(result, 1);
  assert.equal(called, false);
});

void test('main runs every case and returns failure without printing response bodies', async () => {
  const statuses = [402, 200, 402, 200];
  const output = [];
  const log = console.log;
  console.log = (line) => output.push(line);
  try {
    const result = await main(
      async () => new Response('sensitive body', { status: statuses.shift() }),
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
