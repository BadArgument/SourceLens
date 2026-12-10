import test from 'node:test';
import assert from 'node:assert/strict';
import { ProgressBar, ProgressDisplay, adaptiveProgressFormat, progressLayout, type Progress } from '../src/progress.js';
import { runBatches } from '../src/scheduler.js';

const stripColors = (text: string) => text.replace(new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'g'), '');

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
  assert.match(stripColors(output), /batches=0\/0 {2}documents=0\/\? {2}items=0/);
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
  assert.match(wide, /50% · running\s*$/);
  for (const width of [20, 80, 120]) {
    const line = format(options, { ...params, maxWidth: width }, payload);
    assert.ok(line.length <= width - 2);
    assert.ok(!line.includes('\n'));
  }
});

test('terminal panel matches SVG stage layout, separate counters and pending states', () => {
  let output = '';
  const stream = { isTTY: true, columns: 120, write: (text: string) => { output += text; } };
  const display = new ProgressDisplay(['recall', 'review', 'postprocess'], stream);
  try {
    display.update('recall', { completed: 32, total: 32, documents: 4 }, 'done');
    display.update('review', { completed: 3, total: 4, documents: 24, totalDocuments: 32, items: 18, active: 1 }, 'running');
    const frames = output.split('\u001b[5A');
    const frame = frames.at(-1)!;
    const rows = stripColors(frame).split('\r\u001b[2K').join('').replace(/\n$/, '').split('\n');
    assert.equal(rows.length, 5);
    assert.match(rows[0], /^recall +█.*32\/32 · done\s*$/);
    assert.match(rows[1], /^review +█.*75% · running\s*$/);
    const indent = ' '.repeat(progressLayout(118).label);
    assert.equal(rows[2], `${indent}batches=3/4  documents=24/32  items=18`);
    assert.equal(rows[3], `${indent}active=1  retries=0  failed=0`);
    assert.match(rows[4], /^postprocess +█.* pending\s*$/);
    assert.ok(rows.every(row => row.length <= 118));
    for (const rgb of ['89;217;157', '124;156;255', '147;165;199', '40;54;78', '224;231;245']) assert.ok(frame.includes(`38;2;${rgb}m`));
    stream.columns = 60;
    output = '';
    display.update('review', { completed: 4, total: 4 }, 'done');
    assert.ok(stripColors(output).split('\u001b[5A').join('').split('\r\u001b[2K').join('').replace(/\n$/, '').split('\n').every(row => row.length <= 58));
  } finally { display.stop(); }
});

test('terminal column proportions follow SVG coordinates across widths and states', () => {
  const exact = progressLayout(1016);
  assert.deepEqual(exact, { label: 13, bar: 520, gap: 24, status: 459 });
  const format = adaptiveProgressFormat('review');
  for (const width of [78, 118, 198]) {
    const layout = progressLayout(width);
    assert.equal(layout.label, 'postprocess  '.length);
    assert.equal(layout.label + layout.bar + layout.gap + layout.status, width);
    assert.ok(Math.abs(layout.bar / width - 520 / 1016) < 0.01);
    const params = { progress: 0.75, eta: 0, startTime: Date.now(), stopTime: null, total: 4, value: 3, maxWidth: width + 2 };
    for (const status of ['running', 'pending', 'done', 'error']) {
      const row = format({ barCompleteChar: '#', barIncompleteChar: '-' }, params, { status });
      assert.equal(row.length, width);
      assert.equal(row.search(/[#-]/), layout.label);
      assert.equal((row.match(/[#-]/g) ?? []).length, layout.bar);
    }
  }
});
