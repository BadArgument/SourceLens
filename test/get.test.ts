import assert from 'node:assert/strict';
import test from 'node:test';
import { compileTransform } from '../src/compiler.js';
import { evaluateTransform } from '../src/postprocess.js';
import type { Json } from '../src/types.js';

test('$get reads table string keys and array numeric indexes in compiled and runtime paths', async () => {
  const examples: [Json, Json][] = [
    [{ $get: [[10, 20], 1] }, 20],
    [{ $get: [{ '': 1, '/a': 2, '0': 3 }, ''] }, 1],
    [{ $get: [{ '/a': 2 }, '/a'] }, 2],
    [{ $get: [{ '0': 3 }, '0'] }, 3],
    [{ $get: [[10, 20], { $eval: ['1 + 0'] }] }, 20],
  ];
  for (const [expression, expected] of examples) {
    assert.deepEqual(evaluateTransform(expression, []), expected);
    assert.deepEqual((await compileTransform(expression)).run([]), expected);
  }
});

test('$get rejects invalid collection/key combinations and missing values', async () => {
  const invalid: Json[] = [
    { $get: [[1], '0'] }, { $get: [[1], '/0'] }, { $get: [[1], -1] },
    { $get: [[1], 0.5] }, { $get: [[1], 1] }, { $get: [{ '0': 1 }, 0] },
    { $get: [{}, 'missing'] }, { $get: ['abc', 0] }, { $get: [null, 'x'] },
  ];
  for (const expression of invalid) {
    assert.throws(() => evaluateTransform(expression, []));
    const compiled = await compileTransform(expression);
    assert.throws(() => compiled.run([]));
  }
});
