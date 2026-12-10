import assert from 'node:assert/strict';
import test from 'node:test';
import { evaluateTransform, validateExpression } from '../src/postprocess.js';
import type { Json } from '../src/types.js';

const fn = (params: string[], body: Json): Json => ({ $fn: [params, body] });
const variable = (name: string): Json => ({ $var: [name] });
const get = (value: Json, key: Json): Json => ({ $get: [value, key] });

test('constructs a transform with map, get, and recursive array values', () => {
  const raw: Json[] = [{ name: 'a', scores: [2, 3] }, { name: 'b', scores: [4] }];
  const expression: Json = {
    rows: { $map: [variable('raw'), fn(['item', 'index'], {
      position: variable('index'),
      label: get(variable('item'), 'name'),
      first: get(get(variable('item'), 'scores'), 0),
    })] },
  };
  assert.deepEqual(evaluateTransform(expression, raw), {
    rows: [{ position: 0, label: 'a', first: 2 }, { position: 1, label: 'b', first: 4 }],
  });
});

test('maps and filters tables while preserving keys', () => {
  const table: Json = { a: 1, b: 2 };
  assert.deepEqual(evaluateTransform({ $map: [table, fn(['key', 'value'], { key: variable('key'), value: variable('value') })] }, []), { a: { key: 'a', value: 1 }, b: { key: 'b', value: 2 } });
  assert.deepEqual(evaluateTransform({ $filter: [table, fn(['key', 'value'], { $eval: ['value > 1'] })] }, []), { b: 2 });
  assert.throws(() => evaluateTransform({ $filter: [[1], fn(['item'], 1)] }, []), /boolean/);
});

test('evalfn is statically compiled and works in transforms', () => {
  const expression: Json = { $map: [[1, 2], { $evalfn: [['value', 'index'], 'value * 2 + index'] }] };
  validateExpression(expression);
  assert.deepEqual(evaluateTransform(expression, []), [2, 5]);
  assert.throws(() => validateExpression({ $evalfn: [['value'], 'globalThis.process'] }), /unknown identifier|unsupported|unsafe/);
  assert.throws(() => validateExpression({ $evalfn: [['x', 'x'], 'x'] }), /unique|duplicate/);
});

test('fold requires an initial value and handles empty arrays', () => {
  const add = fn(['acc', 'item', 'index'], { $eval: ['acc + item'] });
  assert.equal(evaluateTransform({ $fold: [[1, 2, 3], add, 0] }, []), 6);
  assert.equal(evaluateTransform({ $fold: [[], add, 9] }, []), 9);
  assert.throws(() => validateExpression({ $fold: [[1], add] }), /expects 3/);
});

test('with uses outer scope for its value and allows lexical shadowing', () => {
  const expression: Json = { $with: ['x', 1, { $with: ['x', { $eval: ['x + 1'] }, variable('x')] }] };
  assert.equal(evaluateTransform(expression, []), 2);
  assert.deepEqual(evaluateTransform({ $with: ['raw', [9], variable('raw')] }, [1]), [9]);
  assert.throws(() => validateExpression({ $with: ['x', variable('x'), variable('x')] }), /Unbound variable/);
});

test('function parameters and closures have lexical scope', () => {
  const expression: Json = { $with: ['offset', 4, { $map: [[1, 2], fn(['item'], { $eval: ['item + offset'] })] }] };
  assert.deepEqual(evaluateTransform(expression, []), [5, 6]);
  assert.throws(() => evaluateTransform({ $map: [[1], fn(['item'], variable('missing'))] }, []), /Unbound variable/);
  assert.throws(() => validateExpression(fn(['x', 'x'], variable('x'))), /unique/);
});

test('unique uses deep canonical equality and sort is stable', () => {
  assert.deepEqual(evaluateTransform({ $unique: [[{ a: 1, b: 2 }, { b: 2, a: 1 }, [1], [1]]] }, []), [{ a: 1, b: 2 }, [1]]);
  const rows: Json = [{ id: 'a', rank: 2 }, { id: 'b', rank: 1 }, { id: 'c', rank: 2 }];
  assert.deepEqual(evaluateTransform({ $sort: [rows, fn(['item'], get(variable('item'), 'rank'))] }, []), [
    { id: 'b', rank: 1 }, { id: 'a', rank: 2 }, { id: 'c', rank: 2 },
  ]);
  assert.throws(() => evaluateTransform({ $sort: [[1, '2']] }, []), /same type/);
});

test('validates unified syntax and rejects old or ambiguous forms', () => {
  for (const expression of [
    { $array: [[1]] },
    { $table: [{}] },
    { $source: [] },
    { $ref: [''] },
    { $unknown: [] },
    ...['eq','ne','gt','gte','lt','lte','and','or','not','count','concat','flatten'].map(op => ({['$'+op]:[]}) as Json),
    { $add: [1, 2] },
    { $divide: [1, 2] },
  ] as Json[]) assert.throws(() => validateExpression(expression), /Unknown function/);
  assert.throws(() => validateExpression({ value: 1, $count: [[]] }), /exactly one/);
  assert.throws(() => validateExpression({ $count: [], $not: [true] }), /exactly one/);
  assert.throws(() => validateExpression({ $get: 'raw' } as unknown as Json), /parameters must be an array/);
});

test('enforces arity, parameter kinds, and bound variables', () => {
  assert.throws(() => validateExpression({ $var: [1] }), /string/);
  assert.throws(() => validateExpression({ $map: [[1], 2] }), /function argument/);
  assert.throws(() => validateExpression({ $eval: [] }), /expects 1/);
  assert.throws(() => validateExpression(variable('missing')), /Unbound variable/);
});

test('eval computes values while if keeps lazy branch evaluation', () => {
  assert.equal(evaluateTransform({$if:[true, 'yes', {$eval:['1 / 0']}]}, []), 'yes');
  assert.equal(evaluateTransform({$eval:['false && (1 / 0 === 1)']}, []), false);
  assert.deepEqual(evaluateTransform({
    arithmetic: [{$eval:['2 + 3']}, {$eval:['2 * 3']}, {$eval:['5 - 3']}, {$eval:['6 / 2']}, {$eval:['7 % 3']}],
    boolean: {$eval:['(2 > 1) && (false || !false)']},
    objectLength: {$eval:['Object.keys({a: 1, b: 2}).length']},
    field: {$get:[{$get:[{nested: {'a/b':4}}, 'nested']}, 'a/b']},
  }, []), {arithmetic:[5,6,2,3,1],boolean:true,objectLength:2,field:4});
});

test('functions are internal values and cannot be output', () => {
  assert.throws(() => evaluateTransform(fn([], 1), []), /function/i);
  assert.throws(() => evaluateTransform({ callback: fn([], 1) }, []), /function/i);
});

test('rejects non-finite JSON and excessive structural depth', () => {
  assert.throws(() => validateExpression(Number.NaN), /finite/);
  let expression: Json = 0;
  for (let index = 0; index < 130; index += 1) expression = [expression];
  assert.throws(() => validateExpression(expression), /maximum depth/);
});
