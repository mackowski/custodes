import { pathToFileURL } from 'node:url';

const ACCOUNT_ID = '5f62912564df344533c9563904c77662';
const GATEWAY_ID = 'custodes';
const CASES = [
  { name: 'sol-small', model: 'openai/gpt-6.2-sol', maxTokens: 64 },
  { name: 'sol-smoke', model: 'openai/gpt-6.2-sol', maxTokens: 2000 },
  { name: 'sol-runtime', model: 'openai/gpt-6.2-sol', maxTokens: 8000 },
  { name: 'luna-control', model: 'openai/gpt-6-luna', maxTokens: 64 },
];

/**
 * @param {typeof fetch} fetchImpl
 * @param {string} token
 * @param {{ name: string, model: string, maxTokens: number }} test
 */
export async function probe(fetchImpl, token, test) {
  const url = `https://gateway.ai.cloudflare.com/v1/${ACCOUNT_ID}/${GATEWAY_ID}/openrouter/v1/chat/completions`;
  try {
    const response = await fetchImpl(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'cf-aig-authorization': `Bearer ${token}`,
        'cf-aig-metadata': JSON.stringify({ agentId: 'openrouter-402-probe' }),
        'cf-aig-no-wholesale': 'true',
      },
      body: JSON.stringify({
        model: test.model,
        messages: [{ role: 'user', content: 'Reply OK.' }],
        max_tokens: test.maxTokens,
        reasoning: { effort: 'medium' },
        provider: { data_collection: 'deny', require_parameters: true },
      }),
      redirect: 'error',
      signal: AbortSignal.timeout(35000),
    });
    await response.body?.cancel();
    return { name: test.name, maxTokens: test.maxTokens, status: response.status };
  } catch {
    return { name: test.name, maxTokens: test.maxTokens, status: 'transport_error' };
  }
}

/** @param {typeof fetch} fetchImpl @param {string | undefined} token */
export async function main(fetchImpl, token) {
  if (!token) {
    console.error('AI_GATEWAY_TOKEN is required');
    return 1;
  }
  console.log('Synthetic OpenRouter gateway probes: HTTP status only, not response content.');
  let failed = false;
  for (const test of CASES) {
    const result = await probe(fetchImpl, token, test);
    console.log(JSON.stringify(result));
    if (typeof result.status !== 'number' || result.status < 200 || result.status >= 300) {
      failed = true;
    }
  }
  return failed ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(fetch, process.env.AI_GATEWAY_TOKEN);
}
