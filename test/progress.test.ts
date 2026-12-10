import test from 'node:test';
import assert from 'node:assert/strict';
import { ProgressBar, adaptiveProgressFormat, type Progress } from '../src/progress.js';
import { runBatches } from '../src/scheduler.js';

test('redirected progress uses plain lines and includes counters', () => {
  let output = '';
  const bar = new ProgressBar('review', { write: text => { output += text; } });
  bar.update({ completed: 1, total: 2, active: 1, retries: 2, failed: 0, documents: 8, totalDocuments: 16, items: 3 });
  bar.stop(true);
  assert.match(output, /batches=1\/2 documents=8\/16 items=3 active=1 retries=2 failed=0/);
  assert.ok(!output.includes(String.fromCharCode(27)));
  assert.match(output, /done\n$/);
});

test('TTY progress refreshes one line and terminates on failure', () => {
  let output = '';
  const bar = new ProgressBar('review', { isTTY: true, write: text => { output += text; } });
  bar.update({ completed: 0, total: 0 });
  bar.stop(false);
  assert.ok(output.includes(String.fromCharCode(27)));
  assert.match(output, /review/);
  assert.match(output, /batches=0\/0 documents=0\/\? items=0/);
  assert.match(output, /error/);
  assert.ok(output.endsWith('\n'));
});

test('batch progress counts terminal outcomes, not retry attempts', async () => {
  const events: Progress[] = [];
  await runBatches([0, 1], { concurrency: 2, maxAttempts: 2, retryDelayMs: 0,
    onProgress: progress => { events.push(progress); } }, async (batch, attempt) => {
    if (batch === 0 && attempt === 1) throw new Error('temporary');
    if (batch === 1) throw Object.assign(new Error('unauthorized'), { status: 401 });
    return batch;
  });
  assert.deepEqual(events.at(-1), { completed: 2, total: 2, active: 0, retries: 1, failed: 1 });
  assert.ok(events.every(event => event.completed <= 2 && (event.active ?? 0) <= 2));
  assert.ok(events.some(event => event.active === 2));
});

test('empty batch progress reports completion', async () => {
  const events: Progress[] = [];
  await runBatches([], { concurrency: 1, maxAttempts: 1, retryDelayMs: 0,
    onProgress: progress => { events.push(progress); } }, async () => undefined);
  assert.deepEqual(events, [{ completed: 0, total: 0, active: 0, retries: 0, failed: 0 }]);
});


test('progress bar adapts to terminal width on every redraw', () => {
  const format = adaptiveProgressFormat('review');
  const payload = { counters: 'batches=1/2 documents=8/16 items=3', active: 1, retries: 0, failed: 0, status: 'running' };
  const params = { progress: 0.5, eta: 0, startTime: Date.now(), stopTime: null, total: 2, value: 1, maxWidth: 160 };
  const options = { barCompleteChar: '#', barIncompleteChar: '-', autopaddingChar: ' ', align: 'left' as const };
  const wide = format(options, params, payload);
  const wider = format(options, { ...params, maxWidth: 200 }, payload);
  assert.equal(wide.length, 158);
  assert.equal(wider.length, 198);
  assert.ok((wider.match(/[#-]/g) ?? []).length > (wide.match(/[#-]/g) ?? []).length);
  assert.ok(wide.includes(payload.counters));
  for (const width of [20, 80, 120]) {
    const line = format(options, { ...params, maxWidth: width }, payload);
    assert.ok(line.length <= width - 2);
    assert.ok(!line.includes('\n'));
  }
});
