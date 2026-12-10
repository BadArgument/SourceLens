import assert from 'node:assert/strict';
import test from 'node:test';
import { compileTransform } from '../src/compiler.js';
import { evaluateTransform } from '../src/postprocess.js';
import type { Json } from '../src/types.js';

test('schema compiles directly to JavaScript with injected execution functions', async () => {
  const expression: Json = { $with: ['fields', { $sort: [{ $unique: [{ $map: [{ $var: ['raw'] }, { $fn: [['item'], { $get: [{ $var: ['item'] }, 'used_field'] }] }] }] }] }, {
    package: 'search_eternal.common_info_lite', message: 'CommonInfoLite', source_message: 'CommonInfo', fields: { $var: ['fields'] }, count: { $eval: ['fields.length'] },
  }] };
  const raw: Json[] = [{ used_field: 'b' }, { used_field: 'a' }, { used_field: 'b' }];
  const compiled = await compileTransform(expression);
  assert.deepEqual(compiled.run(raw), evaluateTransform(expression, raw));
  assert.deepEqual(compiled.run(raw), { package: 'search_eternal.common_info_lite', message: 'CommonInfoLite', source_message: 'CommonInfo', fields: ['a', 'b'], count: 2 });
  assert.match(compiled.javascript, /\(\(\(fields\) =>/);
  assert.match(compiled.javascript, /\(\(item\) =>/);
  assert.doesNotMatch(compiled.javascript, /evaluateTransform|r\.op|r\.json|const expression|throw|Object\.entries|new Set/);
  assert.match(compiled.javascript, /^export default/);
  assert.match(compiled.javascript, /__caf_\d+\.map\(/);
  assert.match(compiled.javascript, /__caf_\d+\.sort\(/);

});

test('compiled table verbs, folds, evalfn and lazy branches preserve semantics', async () => {
  const expressions: Json[] = [
    { $map: [{ a: 1, b: 2 }, { $fn: [['key', 'value'], { $eval: ['value + 1'] }] }] },
    { $filter: [{ a: 1, b: 2 }, { $evalfn: [['key', 'value'], 'value > 1'] }] },
    { $fold: [[1, 2, 3], { $evalfn: [['acc', 'item'], 'acc + item'] }, 0] },
    { $if: [true, 'ok', { $eval: ['1 / 0'] }] },
    { $eval: ['false && (1 / 0 === 1)'] },
    { $with: ['x', 1, { $with: ['x', { $eval: ['x + 1'] }, { $var: ['x'] }] }] },
  ];
  for (const expression of expressions) assert.deepEqual((await compileTransform(expression)).run([]), evaluateTransform(expression, []));
});

test('var preserves source names and bindings cannot collide with compiler internals', async () => {
  const expression: Json = { $with: ['__caf_0', 3, { $with: ['r', { $var: ['__caf_0'] }, { $var: ['r'] }] }] };
  const compiled = await compileTransform(expression);
  assert.match(compiled.javascript, /\(__caf_0\)/);
  assert.match(compiled.javascript, /\(r\)/);
  assert.match(compiled.javascript, /return r;/);
  assert.equal(compiled.run([]), 3);
  assert.deepEqual((await compileTransform({ $var: ['raw'] })).run([1, 2]), [1, 2]);
  await assert.rejects(compileTransform({ $with: ['x;throw 1', 0, 1] }), /identifier/);
});

test('configuration and strings cannot inject generated JavaScript', async () => {
  const text = '"; globalThis.pwned = true; //';
  const compiled = await compileTransform({ text });
  assert.deepEqual(compiled.run([]), { text });
  await assert.rejects(compileTransform({ $evalfn: [['x'], 'process.exit()'] }), /not allowed|unsupported|Unknown|unsafe/i);
  await assert.rejects(compileTransform({ $with: ['x', 1, { $var: ['missing'] }] }), /Unbound/);
});


test('runtime injection cannot collide with user callback bindings', async () => {
  const expression: Json = { $with: ['__caf_0', 2, { $map: [[1, 2], {
    $fn: [['map'], { $eval: ['map + __caf_0'] }],
  }] }] };
  const compiled = await compileTransform(expression);
  assert.deepEqual(compiled.run([]), [3, 4]);
  assert.deepEqual(compiled.run([]), [3, 4]);
  assert.match(compiled.javascript, /__caf_1\.map\(/);
});

test('injected runtime centralizes collection validation', async () => {
  const compiled = await compileTransform({ $filter: [[1], { $fn: [['item'], { $var: ['item'] }] }] });
  assert.throws(() => compiled.run([]), /booleans/);
  assert.doesNotMatch(compiled.javascript, /throw|ensure|typeof/);
});


test('jiti modules do not reuse transforms or mutate caller data', async () => {
  const first = await compileTransform({ $map: [{ $var: ['raw'] }, { $evalfn: [['item'], 'item + 1'] }] });
  const second = await compileTransform({ $map: [{ $var: ['raw'] }, { $evalfn: [['item'], 'item + 2'] }] });
  const raw = [1, 2];
  assert.deepEqual(first.run(raw), [2, 3]);
  assert.deepEqual(second.run(raw), [3, 4]);
  assert.deepEqual(first.run(raw), [2, 3]);
  assert.deepEqual(raw, [1, 2]);
});
