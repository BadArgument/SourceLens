import assert from 'node:assert/strict';
import test from 'node:test';
import { RateLimiter, runBatches, type RateLimiterClock } from '../src/scheduler.js';

test('runBatches limits concurrency, preserves order, and retries only failures', async () => {
  let active = 0;
  let peak = 0;
  const attempts: number[][] = [[], [], []];
  const results = await runBatches([0, 1, 2], { concurrency: 2, maxAttempts: 3, retryDelayMs: 0 }, async (batch, attempt) => {
    attempts[batch]?.push(attempt);
    active++;
    peak = Math.max(peak, active);
    await new Promise(resolve => setTimeout(resolve, 2));
    active--;
    if (batch === 1 && attempt < 2) throw new Error('retry me');
    if (batch === 2) throw new Error('always fails');
    return `result-${batch}`;
  });
  assert.equal(peak, 2);
  assert.deepEqual(attempts, [[1], [1, 2], [1, 2, 3]]);
  assert.deepEqual(results, [
    { value: 'result-0', attempts: 1 },
    { value: 'result-1', attempts: 2 },
    { error: 'always fails', attempts: 3 },
  ]);
});

test('runBatches releases a worker slot during retry backoff', async () => {
  const order: string[] = [];
  await runBatches([0, 1], { concurrency: 1, maxAttempts: 2, retryDelayMs: 20 }, async (batch, attempt) => {
    order.push(`${batch}:${attempt}`);
    if (batch === 0 && attempt === 1) throw new Error('retry');
    return batch;
  });
  assert.deepEqual(order, ['0:1', '1:1', '0:2']);
});

test('runBatches does not retry authentication failures', async () => {
  let attempts = 0;
  const results = await runBatches([0], { concurrency: 1, maxAttempts: 3, retryDelayMs: 0 }, async () => {
    attempts++;
    throw Object.assign(new Error('unauthorized'), { status: 401 });
  });
  assert.equal(attempts, 1);
  assert.equal(results[0]?.attempts, 1);
});

test('runBatches handles empty input', async () => {
  assert.deepEqual(await runBatches([], { concurrency: 2, maxAttempts: 1, retryDelayMs: 0 }, async () => 1), []);
});

class Clock implements RateLimiterClock {
  time = 0;
  sleeps: number[] = [];
  now(): number { return this.time; }
  async sleep(ms: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) throw signal.reason;
    this.sleeps.push(ms);
    this.time += ms;
  }
}

test('RateLimiter enforces shared request and token windows and reconciles usage', async () => {
  const clock = new Clock();
  const limiter = new RateLimiter({ requestsPerMinute: 2, tokensPerMinute: 10 }, clock);
  const first = await limiter.reserve(6);
  first(3);
  await limiter.reserve(7);
  await limiter.reserve(1);
  assert.deepEqual(clock.sleeps, [60_000]);
});

test('RateLimiter rejects impossible reservations and aborted waits', async () => {
  const clock = new Clock();
  const limiter = new RateLimiter({ requestsPerMinute: 1, tokensPerMinute: 5 }, clock);
  await assert.rejects(limiter.reserve(6), /exceed/);
  await limiter.reserve(1);
  const controller = new AbortController();
  controller.abort(new Error('cancelled'));
  await assert.rejects(limiter.reserve(1, controller.signal), /cancelled/);
});
