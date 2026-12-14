export interface TrailerInput {
  agentId: string;
  agentVersion: string;
  attestationId: string;
  /** Base URL of the public verify endpoint, e.g. https://custodes.work/verify */
  verifyUrl?: string;
  /**
   * `hidden`: only the HTML comment, no visible footer (policy `trailer`, ADR 0019). The
   * attestation stays machine-readable for /verify. `llm`: the collapsed LLM disclosure
   * (`llmDisclosure`) and the HTML comment, no Custodes footer (ADR 0032); needs `disclosure`.
   */
  visibility?: 'visible' | 'hidden' | 'llm';
  /** For `llm`: checked by the broker before execution, never model text. */
  disclosure?: LlmDisclosure;
}

/** What the `llm` disclosure names (ADR 0032). The broker checks both against fixed patterns. */
export interface LlmDisclosure {
  /** The model that answered, fallback included (`ModelId`, set by the agent runtime). */
  model: string;
  /** The operator's GitHub login, from the broker's configuration: a profile link, never a mention. */
  operatorLogin: string;
}

/** The summary line of the disclosure block; also how a reader (or a test) finds it. */
export const LLM_DISCLOSURE_SUMMARY = '🤖 LLM-assisted';

/**
 * The collapsed disclosure every comment of a `trailer: llm` agent ends with (ADR 0032), built
 * only from typed fields: the operator's profile link, the model id, the agent and its version,
 * and the attestation link. The broker appends it after the comment rules ran on the body.
 */
export function llmDisclosure(input: TrailerInput & { disclosure: LlmDisclosure }): string {
  const { model, operatorLogin } = input.disclosure;
  const attestation = input.verifyUrl
    ? `[attestation](${input.verifyUrl}/${input.attestationId})`
    : `attestation \`${input.attestationId}\``;
  const line = [
    `Drafted with an LLM on behalf of [${operatorLogin}](https://github.com/${operatorLogin})`,
    `model \`${model}\``,
    `${input.agentId} \`${input.agentVersion}\``,
    attestation,
  ].join(' · ');
  return `<details><summary>${LLM_DISCLOSURE_SUMMARY}</summary>\n\n${line}\n</details>`;
}

/**
 * Every comment an agent posts carries a machine-readable HTML comment, and a visible footer unless
 * the policy sets `trailer: hidden`, so that anyone can tell which agent acted and can
 * verify the attestation.
 */
export function buildTrailers(input: TrailerInput): string {
  const lines = [
    `Custodes-Agent: ${input.agentId}@${input.agentVersion}`,
    `Custodes-Attestation: ${input.attestationId}`,
  ];
  const hidden = `\n<!--\n${lines.join('\n')}\n-->`;
  if (input.visibility === 'hidden') return `\n${hidden}`;
  if (input.visibility === 'llm') {
    // Fail closed: a missing disclosure must never fall back to a body without one.
    if (input.disclosure === undefined) throw new Error('llm trailer needs its disclosure');
    return `\n\n${llmDisclosure({ ...input, disclosure: input.disclosure })}${hidden}`;
  }
  const visible = lines.join(' · ');
  const link = input.verifyUrl ? ` · [verify](${input.verifyUrl}/${input.attestationId})` : '';
  return `\n\n---\n<sub>🛡️ ${visible}${link}</sub>${hidden}`;
}

export function appendTrailers(body: string, input: TrailerInput): string {
  return body.trimEnd() + buildTrailers(input);
}

/**
 * The trailer block of a commit the broker makes for an agent (ADR 0021 T1, ADR 0029): git trailers
 * after a blank line, so `git interpret-trailers` and a reader of the history can tell who wrote
 * it. The CI guard (`agent-pr-guard`) does not read them: it decides by the head branch prefix.
 */
export function commitTrailers(
  input: Pick<TrailerInput, 'agentId' | 'agentVersion' | 'attestationId'>,
): string {
  return `Custodes-Agent: ${input.agentId}@${input.agentVersion}\nCustodes-Attestation: ${input.attestationId}`;
}
