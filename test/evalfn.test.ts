import assert from 'node:assert/strict';
import test from 'node:test';
import { compileEvalFn } from '../src/evalfn.js';

test('evaluates property access, arithmetic, Math calls, assertions, and brackets', () => {
  const evaluate = compileEvalFn(
    ['x', 'acc'],
    `({ field: x.used_field, total: Math.round(acc + x['amount']), typed: (x.used_field as string).trim().toUpperCase() })`,
  );
  assert.deepEqual(evaluate([{ used_field: ' ok ', amount: 1.6 }, 2]), {
    field: ' ok ', total: 4, typed: 'OK',
  });
});

test('supports JSON-safe literals, templates, string and array methods', () => {
  const evaluate = compileEvalFn(['name', 'tags'], `({
    greeting: \`hi ${'${name.trim()}'}\`,
    selected: tags.includes('safe') && name.trim().toLowerCase().startsWith('a'),
    values: [null, true, 3],
  })`);
  assert.deepEqual(evaluate([' Alice ', ['safe']]), {
    greeting: 'hi Alice', selected: true, values: [null, true, 3],
  });
});

test('requires valid unique parameter names and enough arguments', () => {
  assert.throws(() => compileEvalFn(['constructor'], '1'), /invalid parameter/);
  assert.throws(() => compileEvalFn(['x', 'x'], 'x'), /duplicate parameter/);
  assert.throws(() => compileEvalFn(['not-valid'], '1'), /invalid parameter/);
  const evaluate = compileEvalFn(['x'], 'x');
  assert.throws(() => evaluate([]), /expected at least 1 arguments/);
  assert.equal(evaluate([1, 2]), 1);
});

test('blocks prototype paths for dot and computed access', () => {
  assert.throws(() => compileEvalFn(['x'], 'x.__proto__'), /unsafe property/);
  assert.throws(() => compileEvalFn(['x'], `x['constructor']`), /unsafe property/);
  const dynamic = compileEvalFn(['x', 'key'], 'x[key]');
  assert.throws(() => dynamic([{}, 'prototype']), /unsafe property/);
  assert.throws(() => compileEvalFn([], `({ ['__proto__']: 1 })`), /unsupported object property|unsafe property/);
});

test('allows built-in functions, data methods and synchronous callbacks', () => {
  assert.equal(compileEvalFn(['x'], 'parseInt(x)')(['42']), 42);
  assert.deepEqual(compileEvalFn(['x'], 'x.map(v => v * 2).filter(v => v > 2)')([[1,2,3]]), [4,6]);
  assert.equal(compileEvalFn([], 'Object.keys({a: 1, b: 2}).length')([]), 2);
  assert.deepEqual(compileEvalFn([], '[[1], [2,3]].flat().concat([4])')([]), [1,2,3,4]);
  assert.throws(() => compileEvalFn([], 'false ? new Date() : 1'), /unsupported syntax/);
  assert.throws(() => compileEvalFn([], 'process.exit()'), /unsafe/);
  assert.throws(() => compileEvalFn([], 'Function("return 1")()'), /unsafe/);
});

test('rejects statement injection and parser errors', () => {
  assert.throws(() => compileEvalFn([], '1); const injected = 2; (3'), /additional statements|parse error|Invalid eval function/);
  assert.throws(() => compileEvalFn([], '1 +'), /Invalid eval function/);
});

test('short-circuits logical and conditional expressions', () => {
  assert.equal(compileEvalFn([], `false && JSON.parse('bad')`)([]), false);
  assert.equal(compileEvalFn([], `true || JSON.parse('bad')`)([]), true);
  assert.equal(compileEvalFn([], `null ?? 'fallback'`)([]), 'fallback');
  assert.equal(compileEvalFn([], `true ? 1 : JSON.parse('bad')`)([]), 1);
});

test('requires own properties and finite JSON results', () => {
  assert.throws(() => compileEvalFn(['x'], 'x.missing')([{}]), /JSON value/);
  assert.throws(() => compileEvalFn([], '1 / 0')([]), /non-finite/);
  assert.throws(() => compileEvalFn([], 'Math.sqrt(-1)')([]), /non-finite/);
});
