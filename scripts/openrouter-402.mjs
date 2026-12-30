import { pathToFileURL } from 'node:url';

const ACCOUNT_ID = '5f62912564df344533c9563904c77662';
const GATEWAY_ID = 'custodes';
export const CASES = [
  { name: 'sol-small', model: 'openai/gpt-6.2-sol', maxTokens: 64 },
  { name: 'sol-smoke', model: 'openai/gpt-6.2-sol', maxTokens: 2000 },
  { name: 'sol-runtime', model: 'openai/gpt-6.2-sol', maxTokens: 8000 },
  { name: 'luna-control', model: 'openai/gpt-6-luna', maxTokens: 64 },
];

const MAX_ERROR_BYTES = 16_384;

/** @param {unknown} value */
function messageOf(value) {
  if (typeof value !== 'object' || value === null || !('error' in value)) return '';
  const error = value.error;
  if (typeof error !== 'object' || error === null || !('message' in error)) return '';
  return typeof error.message === 'string' ? error.message : '';
}

/** @param {unknown} value */
function gatewayCodeOf(value) {
  if (typeof value !== 'object' || value === null) return undefined;
  const code = 'internalCode' in value ? value.internalCode : undefined;
  /** @type {unknown[]} */
  const codes = [code, 'code' in value ? value.code : undefined];
  for (const candidate of [
    'error' in value ? value.error : undefined,
    'errors' in value ? value.errors : undefined,
  ]) {
    /** @type {unknown[]} */
    const items = Array.isArray(candidate) ? candidate : [candidate];
    for (const item of items) {
      if (typeof item === 'object' && item !== null && 'code' in item) codes.push(item.code);
    }
  }
  for (const item of codes) {
    if (item === 2016) return 'aig_2016_reported';
    if (item === 2017) return 'aig_2017_reported';
  }
  if (code === 2040) return 'aig_2040_reported';
  if (code === 2044) return 'aig_2044_reported';
  return typeof code === 'number' && Number.isInteger(code) && code > 0 && code < 1_000_000
    ? 'aig_other_reported'
    : undefined;
}

/**
 * The provider's message is untrusted. Only fixed labels leave this function.
 * @param {Response} response
 */
export async function errorDetails(response) {
  if (!response.body) return { category: 'unrecognized' };
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_ERROR_BYTES) return { category: 'response_too_large' };
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    /** @type {unknown} */
    const body = JSON.parse(text);
    const message = messageOf(body).toLowerCase();
    const gatewayCode = gatewayCodeOf(body);
    let category = 'unrecognized';
    if (/can only afford|fewer max_tokens|fewer max tokens/.test(message)) {
      category = 'request_affordability_reported';
    } else if (/insufficient credits|not enough credits|insufficient credit/.test(message)) {
      category = 'insufficient_credits_reported';
    } else if (/credit limit|spending limit|spend limit/.test(message)) {
      category = 'spend_limit_reported';
    }
    return gatewayCode ? { category, gatewayCode } : { category };
  } catch {
    return { category: 'unrecognized' };
  } finally {
    try {
      await reader.cancel();
    } catch {
      // Cancellation is cleanup only; it must not change the classified HTTP result.
    }
  }
}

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
    if (!response.ok) {
      let details;
      try {
        details = await errorDetails(response);
      } catch {
        details = { category: 'unrecognized' };
      }
      return { name: test.name, maxTokens: test.maxTokens, status: response.status, ...details };
    }
    try {
      await response.body?.cancel();
    } catch {
      // HTTP success is known before body cleanup; cancellation must not change it.
    }
    return { name: test.name, maxTokens: test.maxTokens, status: response.status };
  } catch {
    return { name: test.name, maxTokens: test.maxTokens, status: 'transport_error' };
  }
}

/**
 * @param {typeof fetch} fetchImpl
 * @param {string | undefined} token
 * @param {ReadonlyArray<{name:string,model:string,maxTokens:number}>} [cases]
 */
export async function main(fetchImpl, token, cases = CASES) {
  if (!token) {
    console.error('AI_GATEWAY_TOKEN is required');
    return 1;
  }
  console.log('Synthetic OpenRouter gateway probes: HTTP status and fixed error categories only.');
  let failed = false;
  for (const test of cases) {
    const result = await probe(fetchImpl, token, test);
    console.log(JSON.stringify(result));
    if (typeof result.status !== 'number' || result.status < 200 || result.status >= 300) {
      failed = true;
    }
  }
  return failed ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const cases = process.argv.includes('--sol-runtime')
    ? CASES.filter((test) => test.name === 'sol-runtime')
    : CASES;
  process.exitCode = await main(fetch, process.env.AI_GATEWAY_TOKEN, cases);
}
