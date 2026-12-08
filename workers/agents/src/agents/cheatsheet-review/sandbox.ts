import type { Files } from '@cloudflare/sandbox';
import type { RunSandbox } from './run-sandbox.js';

/**
 * Execution backend of the security reviewer's `run_in_sandbox` tool (#161 item 6, "deep mode";
 * ADR 0025). A script written by a model that read a pull request (untrusted) runs in a Cloudflare
 * Container with no network, no credentials, no env and no state from any earlier run:
 *
 * - every call gets a new Durable Object (`newUniqueId()`), so a new container, started from the
 *   image and destroyed when the call ends, whatever the outcome;
 * - the script goes in as file content (`Files.writeFile`), never on a command line: the command
 *   that runs it is the constant {@link SANDBOX_COMMAND};
 * - errors and logs carry codes, exit status and sizes only, never the script or its output.
 */

/** Wall-clock cap per call, enforced in the container by coreutils `timeout`. */
export const SANDBOX_TIMEOUT_SECONDS = 60;
/** Cap per stream (stdout, stderr) in bytes; more is cut and reported as `truncated`. */
export const SANDBOX_OUTPUT_BYTES = 16_384;
/** Calls per review. The caller (the tool loop) counts them; the backend does not. */
export const SANDBOX_MAX_CALLS = 8;
/** Largest script accepted, in UTF-8 bytes. */
export const SANDBOX_SCRIPT_BYTES = 16_384;
/** Seconds `timeout` waits after SIGTERM before SIGKILL. */
const KILL_AFTER_SECONDS = 5;
/**
 * Last resort if the command never returns (for example `exec` itself hangs): the call gives up,
 * reports `timedOut` and the container is destroyed.
 */
export const SANDBOX_HARD_DEADLINE_MS = (SANDBOX_TIMEOUT_SECONDS + KILL_AFTER_SECONDS + 20) * 1000;

/** Readiness probe: `start()` returns before the container accepts commands. */
const READY_ATTEMPTS = 30;
const READY_DELAY_MS = 500;
/**
 * The whole call as the agent waits for it: cold start, readiness, the write, the run up to its
 * hard deadline, and a margin. A hang anywhere before the run (the Durable Object, a probe, the
 * write) ends here as `sandbox_unavailable`, so the tool call always returns.
 */
export const SANDBOX_CALL_DEADLINE_MS =
  SANDBOX_HARD_DEADLINE_MS + READY_ATTEMPTS * READY_DELAY_MS + 30_000;

/** The image name in `containers[].images` of workers/cheatsheet-review/wrangler.jsonc. */
export const SANDBOX_IMAGE = 'base';
const SCRIPT_PATH = '/workspace/run.sh';
const OUT = '/tmp/run.out';
const ERR = '/tmp/run.err';
/** The unprivileged user the script runs as (`useradd` in workers/cheatsheet-review/sandbox/Dockerfile). */
export const SANDBOX_UID = 10001;

/**
 * The fixed command that runs the script, built from constants only. The command and `timeout` run
 * as root, the script as {@link SANDBOX_UID} (`setpriv`, with no new privileges: no setuid way
 * back): it cannot signal `timeout` or open the root shell's `/proc/<pid>/fd`. The script writes to files and one byte more than the cap is read
 * back, but a process it leaves behind may outlive `timeout`, so the caller still reads the pipes
 * with a byte cap ({@link runInContainer}).
 */
export const SANDBOX_COMMAND: readonly string[] = [
  '/bin/bash',
  '-c',
  [
    `timeout --kill-after=${KILL_AFTER_SECONDS} ${SANDBOX_TIMEOUT_SECONDS} setpriv --reuid=${SANDBOX_UID} --regid=${SANDBOX_UID} --clear-groups --no-new-privs /bin/bash ${SCRIPT_PATH} </dev/null >${OUT} 2>${ERR}`,
    'rc=$?',
    `head -c ${SANDBOX_OUTPUT_BYTES + 1} ${OUT}`,
    `head -c ${SANDBOX_OUTPUT_BYTES + 1} ${ERR} >&2`,
    'exit $rc',
  ].join('\n'),
];

/** The whole environment of the command: fixed values, nothing from the Worker. */
export const SANDBOX_ENV: Readonly<Record<string, string>> = {
  PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
  HOME: '/workspace',
  LANG: 'C.UTF-8',
};

export interface SandboxResult {
  /**
   * The script's exit status; null when the call hit {@link SANDBOX_HARD_DEADLINE_MS} or the
   * container was gone before it reported one (after an output-cap kill).
   */
  exitCode: number | null;
  stdout: string;
  stderr: string;
  /** The script ran past {@link SANDBOX_TIMEOUT_SECONDS} and was killed. */
  timedOut: boolean;
  /** stdout or stderr was longer than {@link SANDBOX_OUTPUT_BYTES} and was cut. */
  truncated: boolean;
}

/** What the tool loop uses; the real one is {@link sandboxRunner}, tests use a fake. */
export interface SandboxRunner {
  run(script: string): Promise<SandboxResult>;
}

export type SandboxErrorCode =
  | 'script_too_large'
  | 'sandbox_unconfigured'
  | 'sandbox_reused'
  | 'sandbox_unavailable'
  | 'sandbox_failed';

/** Carries a code only: never the script, its output or the platform's error text. */
export class SandboxError extends Error {
  override readonly name = 'SandboxError';
  constructor(readonly code: SandboxErrorCode) {
    super(code);
  }
}

const CODES = new Set<string>([
  'script_too_large',
  'sandbox_unconfigured',
  'sandbox_reused',
  'sandbox_unavailable',
  'sandbox_failed',
]);

/** The container calls {@link runInContainer} needs (a subset of `ctx.container`). */
export type SandboxContainer = Pick<Container, 'running' | 'images' | 'start' | 'exec' | 'destroy'>;

export interface RunDeps {
  now: () => number;
  sleep: (ms: number) => Promise<void>;
}

async function waitReady(container: SandboxContainer, deps: RunDeps): Promise<void> {
  for (let i = 0; i < READY_ATTEMPTS; i++) {
    try {
      const p = await container.exec(['/bin/true'], { stdout: 'ignore', stderr: 'ignore' });
      if ((await p.exitCode) === 0) return;
    } catch {
      // Not up yet.
    }
    await deps.sleep(READY_DELAY_MS);
  }
  throw new SandboxError('sandbox_unavailable');
}

function decode(buf: Uint8Array): { text: string; cut: boolean } {
  const cut = buf.byteLength > SANDBOX_OUTPUT_BYTES;
  // Non-fatal decoding: a cut in the middle of a character becomes U+FFFD.
  return { text: new TextDecoder().decode(buf.subarray(0, SANDBOX_OUTPUT_BYTES)), cut };
}

/**
 * Reads stdout and stderr, keeping at most one byte more than the cap of each. The first stream
 * past it cancels both readers and kills the process: nothing in the container can make the
 * Durable Object buffer more.
 */
function readCapped(proc: ExecProcess): {
  streams: Promise<[Uint8Array, Uint8Array]>;
  stop: () => void;
} {
  const readers = [proc.stdout, proc.stderr].map((s) => s?.getReader());
  let stopped = false;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    for (const r of readers) r?.cancel().catch(() => undefined);
    // `kill` may throw or reject (typed void, async on a real container, where the process is
    // often gone by now).
    const kill: (signal: number) => unknown = proc.kill.bind(proc);
    try {
      void Promise.resolve(kill(9)).catch(() => undefined);
    } catch {
      // Already gone.
    }
  };
  const read = async (r: ReadableStreamDefaultReader | undefined): Promise<Uint8Array> => {
    const buf = new Uint8Array(SANDBOX_OUTPUT_BYTES + 1);
    let n = 0;
    while (r) {
      // Once stopped, the other stream's pending read rejects ("Stream was cancelled."): it ends.
      const { done, value } = (await r.read().catch((e: unknown) => {
        if (stopped) return { done: true, value: undefined };
        throw e;
      })) as ReadableStreamReadResult<Uint8Array>;
      if (done) break;
      const take = Math.min(value.byteLength, buf.byteLength - n);
      buf.set(value.subarray(0, take), n);
      n += take;
      if (n > SANDBOX_OUTPUT_BYTES) {
        stop();
        break;
      }
    }
    return buf.subarray(0, n);
  };
  return { streams: Promise.all([read(readers[0]), read(readers[1])]), stop };
}

/**
 * One run in a container that must not be running yet: start it with no network, write the script,
 * run {@link SANDBOX_COMMAND}, destroy it. Exported for tests with a fake container.
 */
export async function runInContainer(
  container: SandboxContainer,
  files: Pick<Files, 'writeFile'>,
  script: string,
  deps: RunDeps,
): Promise<SandboxResult> {
  // A running container would carry state from an earlier call: refuse instead of reusing it.
  if (container.running) throw new SandboxError('sandbox_reused');
  const image = container.images[SANDBOX_IMAGE];
  if (image === undefined) throw new SandboxError('sandbox_unconfigured');
  container.start({ image, enableInternet: false, instance: 'basic' });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await waitReady(container, deps);
    await files.writeFile(SCRIPT_PATH, script);
    const started = deps.now();
    const proc = await container.exec([...SANDBOX_COMMAND], {
      cwd: '/workspace',
      env: { ...SANDBOX_ENV },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const deadline = new Promise<null>((resolve) => {
      timer = setTimeout(() => {
        resolve(null);
      }, SANDBOX_HARD_DEADLINE_MS);
    });
    const capped = readCapped(proc);
    const out = await Promise.race([
      // After a cap hit the container may be gone and `exitCode` reject: the capped output stands.
      Promise.all([capped.streams, proc.exitCode.catch(() => null)]).then(([[o, e], exitCode]) => ({
        stdout: o,
        stderr: e,
        exitCode,
      })),
      deadline,
    ]);
    if (out === null) {
      capped.stop();
      return { exitCode: null, stdout: '', stderr: '', timedOut: true, truncated: false };
    }
    const elapsed = deps.now() - started;
    const stdout = decode(out.stdout);
    const stderr = decode(out.stderr);
    // 124: `timeout` stopped it with SIGTERM; 137: SIGKILL, from `timeout` only if the time was up
    // (otherwise, for example, the kernel's OOM killer).
    const timedOut =
      out.exitCode === 124 || (out.exitCode === 137 && elapsed >= SANDBOX_TIMEOUT_SECONDS * 1000);
    return {
      exitCode: out.exitCode,
      stdout: stdout.text,
      stderr: stderr.text,
      timedOut,
      truncated: stdout.cut || stderr.cut,
    };
  } catch (err) {
    if (err instanceof SandboxError) throw err;
    throw new SandboxError('sandbox_failed');
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    // Nothing survives the call: the next one starts from the image.
    await container.destroy().catch(() => undefined);
  }
}

/** The real runner: a fresh `RunSandbox` (so a fresh container) for every call. */
export function sandboxRunner(ns: DurableObjectNamespace<RunSandbox>): SandboxRunner {
  return {
    async run(script) {
      if (new TextEncoder().encode(script).byteLength > SANDBOX_SCRIPT_BYTES)
        throw new SandboxError('script_too_large');
      let timer: ReturnType<typeof setTimeout> | undefined;
      const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new SandboxError('sandbox_unavailable'));
        }, SANDBOX_CALL_DEADLINE_MS);
      });
      try {
        return await Promise.race([ns.get(ns.newUniqueId()).run(script), deadline]);
      } catch (err) {
        // Errors lose their class over RPC; keep a known code, drop any other text.
        const msg = err instanceof Error ? err.message : '';
        throw new SandboxError(CODES.has(msg) ? (msg as SandboxErrorCode) : 'sandbox_failed');
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
