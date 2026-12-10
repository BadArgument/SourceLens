import { fail } from './errors.js';
import type { OnProgress } from './progress.js';
import { errorText } from './util.js';

export interface BatchOptions {
  concurrency: number;
  maxAttempts: number;
  retryDelayMs: number;
  onProgress?: OnProgress;
  shouldRetry?: (error: unknown) => boolean;
}

export interface BatchOutcome<R> {
  value?: R;
  error?: string;
  attempts: number;
}

function retryable(error: unknown): boolean {
  if (typeof error === 'object' && error !== null) {
    const value = error as { status?: unknown; statusCode?: unknown; code?: unknown };
    if (value.status === 401 || value.status === 403 || value.statusCode === 401 || value.statusCode === 403) return false;
    if (value.code === 'UNAUTHORIZED' || value.code === 'FORBIDDEN') return false;
  }
  return !/(?:^|\D)(?:401|403)(?:\D|$)|unauthori[sz]ed|forbidden/i.test(errorText(error));
}

export async function runBatches<T, R>(
  batches: T[],
  options: BatchOptions,
  worker: (batch: T, attempt: number) => Promise<R>,
): Promise<BatchOutcome<R>[]> {
  if (!Number.isSafeInteger(options.concurrency) || options.concurrency < 1) fail('concurrency must be >= 1');
  if (!Number.isSafeInteger(options.maxAttempts) || options.maxAttempts < 1) fail('maxAttempts must be >= 1');
  if (!Number.isFinite(options.retryDelayMs) || options.retryDelayMs < 0) fail('retryDelayMs must be >= 0');
  if (batches.length === 0) { options.onProgress?.({ completed: 0, total: 0, active: 0, retries: 0, failed: 0 }); return []; }
  const results: BatchOutcome<R>[] = new Array(batches.length);
  const attempts = new Array<number>(batches.length).fill(0);
  const ready = batches.map((_, index) => index);
  const shouldRetry = options.shouldRetry ?? retryable;
  let active = 0;
  let remaining = batches.length;
  let retries = 0;
  let failed = 0;
  const report = () => options.onProgress?.({ completed: batches.length - remaining, total: batches.length, active, retries, failed });
  report();

  return new Promise(resolve => {
    const pump = (): void => {
      while (active < options.concurrency && ready.length > 0) {
        const index = ready.shift() as number;
        const attempt = ++attempts[index];
        active++;
        report();
        void worker(batches[index] as T, attempt).then(
          value => { results[index] = { value, attempts: attempt }; remaining--; },
          error => {
            if (attempt < options.maxAttempts && shouldRetry(error)) {
              retries++;
              const exponential = options.retryDelayMs * 2 ** (attempt - 1);
              const jitter = Math.floor(exponential * 0.1 * Math.random());
              if (exponential + jitter > 0) setTimeout(() => { ready.push(index); pump(); }, exponential + jitter);
              else ready.push(index);
            } else {
              failed++;
              results[index] = { error: errorText(error), attempts: attempt };
              remaining--;
            }
          },
        ).finally(() => {
          active--;
          report();
          if (remaining === 0) resolve(results);
          else pump();
        });
      }
    };
    pump();
  });
}

export interface Gate {
  acquire(estimatedTokens: number, signal?: AbortSignal): Promise<(actualTokens?: number) => void>;
}

interface RateLimiterOptions {
  requestsPerMinute: number;
  tokensPerMinute: number;
}

export interface RateLimiterClock {
  now(): number;
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
}

type Reservation = { time: number; tokens: number };

const defaultClock: RateLimiterClock = {
  now: () => Date.now(),
  sleep: (ms, signal) => new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(signal.reason ?? new Error('aborted')); return; }
    const timer = setTimeout(done, ms);
    function done(): void { signal?.removeEventListener('abort', abort); resolve(); }
    function abort(): void { clearTimeout(timer); reject(signal?.reason ?? new Error('aborted')); }
    signal?.addEventListener('abort', abort, { once: true });
  }),
};

export class RateLimiter implements Gate {
  private readonly requestsPerMinute: number;
  private readonly tokensPerMinute: number;
  private readonly clock: RateLimiterClock;
  private readonly reservations: Reservation[] = [];
  private queue: Promise<void> = Promise.resolve();

  constructor(options: RateLimiterOptions, clock: RateLimiterClock = defaultClock) {
    if (!Number.isFinite(options.requestsPerMinute) || options.requestsPerMinute <= 0) fail('requestsPerMinute must be > 0');
    if (!Number.isFinite(options.tokensPerMinute) || options.tokensPerMinute <= 0) fail('tokensPerMinute must be > 0');
    this.requestsPerMinute = options.requestsPerMinute;
    this.tokensPerMinute = options.tokensPerMinute;
    this.clock = clock;
  }

  reserve(estimatedTokens: number, signal?: AbortSignal): Promise<(actualTokens: number) => void> {
    return this.acquire(estimatedTokens, signal) as Promise<(actualTokens: number) => void>;
  }

  async acquire(estimatedTokens: number, signal?: AbortSignal): Promise<(actualTokens?: number) => void> {
    if (!Number.isFinite(estimatedTokens) || estimatedTokens < 0) fail('estimatedTokens must be >= 0');
    if (estimatedTokens > this.tokensPerMinute) fail('estimated tokens exceed tokens-per-minute budget');
    let unlock = (): void => undefined;
    const previous = this.queue;
    this.queue = new Promise(resolve => { unlock = resolve; });
    await previous;
    try {
      for (;;) {
        if (signal?.aborted) throw signal.reason ?? new Error('aborted');
        const now = this.clock.now();
        this.prune(now);
        const tokens = this.reservations.reduce((sum, item) => sum + item.tokens, 0);
        if (this.reservations.length < this.requestsPerMinute && tokens + estimatedTokens <= this.tokensPerMinute) {
          const reservation = { time: now, tokens: estimatedTokens };
          this.reservations.push(reservation);
          let released = false;
          return (actualTokens = estimatedTokens): void => {
            if (released) return;
            released = true;
            if (!Number.isFinite(actualTokens) || actualTokens < 0) return;
            reservation.tokens = actualTokens;
          };
        }
        const requestWait = this.reservations.length >= this.requestsPerMinute
          ? 60_000 - (now - (this.reservations[0] as Reservation).time) : Number.POSITIVE_INFINITY;
        let tokenWait = Number.POSITIVE_INFINITY;
        let remaining = tokens;
        for (const reservation of this.reservations) {
          remaining -= reservation.tokens;
          if (remaining + estimatedTokens <= this.tokensPerMinute) {
            tokenWait = 60_000 - (now - reservation.time);
            break;
          }
        }
        await this.clock.sleep(Math.max(1, Math.min(requestWait, tokenWait)), signal);
      }
    } finally {
      unlock();
    }
  }

  private prune(now: number): void {
    while (this.reservations[0] !== undefined && now - this.reservations[0].time >= 60_000) this.reservations.shift();
  }
}
