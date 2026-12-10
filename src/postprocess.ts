import { fail } from './errors.js';
import ts from 'typescript';
import { compileEvalFn } from './evalfn.js';
import type { Json } from './types.js';

const MAX_DEPTH = 128;
const MAX_STEPS = 100_000;
const dangerousKeys = new Set(['__proto__', 'prototype', 'constructor']);
const functionNames = new Set([
  '$if',
  '$var', '$with', '$fn', '$evalfn', '$eval', '$map', '$filter', '$unique', '$sort', '$fold', '$get',
]);

type Table = { [key: string]: Json };
type Environment = ReadonlyMap<string, RuntimeValue>;
type RuntimeFunction = (args: Json[], state: RuntimeState, depth: number) => Json;
type RuntimeValue = Json | RuntimeFunction;
interface RuntimeState { steps: number }
interface Call { name: string; args: Json[] }

function isObject(value: Json): value is Table {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}



function checkDepth(depth: number): void {
  if (depth > MAX_DEPTH) fail(`Expression exceeds maximum depth ${MAX_DEPTH}`);
}

function step(state: RuntimeState, depth: number): void {
  checkDepth(depth);
  state.steps += 1;
  if (state.steps > MAX_STEPS) fail(`Expression exceeds maximum step budget ${MAX_STEPS}`);
}

function own(table: Table, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(table, key);
}

function assertSafeKey(key: string): void {
  if (dangerousKeys.has(key)) fail(`Unsafe object key: ${key}`);
}

export function assertJson(value: unknown, depth = 0, seen = new Set<object>()): asserts value is Json {
  checkDepth(depth);
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) fail('JSON numbers must be finite');
    return;
  }
  if (typeof value !== 'object') fail('Function values cannot be used as JSON');
  if (seen.has(value)) fail('JSON values must not be cyclic');
  seen.add(value);
  if (Array.isArray(value)) {
    for (const entry of value) assertJson(entry, depth + 1, seen);
  } else {
    for (const [key, entry] of Object.entries(value)) {
      assertSafeKey(key);
      assertJson(entry, depth + 1, seen);
    }
  }
  seen.delete(value);
}

function asCall(expression: Json): Call | undefined {
  if (!isObject(expression)) return undefined;
  const keys = Object.keys(expression);
  const dollarKeys = keys.filter(key => key.startsWith('$'));
  if (dollarKeys.length === 0) return undefined;
  if (keys.length !== 1 || dollarKeys.length !== 1) fail('Function objects must contain exactly one $ function and no ordinary keys');
  const name = dollarKeys[0] as string;
  if (!functionNames.has(name)) fail(`Unknown function: ${name}`);
  const args = expression[name];
  if (!Array.isArray(args)) fail(`Function ${name} parameters must be an array`);
  return { name, args };
}

function arity(name: string, args: Json[], min: number, max = min): void {
  if (args.length < min || args.length > max) {
    const expected = min === max ? String(min) : `${min}-${max}`;
    fail(`${name} expects ${expected} argument(s), received ${args.length}`);
  }
}

function literalName(value: Json, context: string): string {
  if (typeof value !== 'string' || value.length === 0) fail(`${context} must be a non-empty string`);
  if (!/^[A-Za-z_$][\w$]*$/.test(value)) fail(`${context} must be a valid TypeScript identifier`);
  const declaration = ts.createSourceFile('binding.ts', `const ${value} = 0;`, ts.ScriptTarget.Latest, true);
  const diagnostics = (declaration as ts.SourceFile & { parseDiagnostics: readonly ts.Diagnostic[] }).parseDiagnostics;
  const statement = declaration.statements[0];
  if (diagnostics.length || declaration.statements.length !== 1 || !ts.isVariableStatement(statement)
    || !ts.isIdentifier(statement.declarationList.declarations[0].name)
    || statement.declarationList.declarations[0].name.text !== value) fail(`${context} must be a valid TypeScript identifier`);
  return value;
}

function parameterNames(value: Json, context: string): string[] {
  if (!Array.isArray(value)) fail(`${context} parameters must be an array of strings`);
  const names = value.map(entry => literalName(entry, `${context} parameter`));
  if (new Set(names).size !== names.length) fail(`${context} parameter names must be unique`);
  return names;
}

function validateNode(expression: Json, bound: ReadonlySet<string>, depth: number, checkBindings: boolean): void {
  checkDepth(depth);
  if (typeof expression === 'number' && !Number.isFinite(expression)) fail('JSON numbers must be finite');
  if (expression === null || typeof expression !== 'object') return;
  if (Array.isArray(expression)) {
    for (const entry of expression) validateNode(entry, bound, depth + 1, checkBindings);
    return;
  }
  const call = asCall(expression);
  if (!call) {
    for (const [key, value] of Object.entries(expression)) {
      assertSafeKey(key);
      validateNode(value, bound, depth + 1, checkBindings);
    }
    return;
  }
  const { name, args } = call;
  switch (name) {
    case '$var': {
      arity(name, args, 1);
      const variable = literalName(args[0] as Json, name);
      if (checkBindings && !bound.has(variable)) fail(`Unbound variable: ${variable}`);
      return;
    }
    case '$with': {
      arity(name, args, 3);
      const variable = literalName(args[0] as Json, name);
      validateNode(args[1] as Json, bound, depth + 1, checkBindings);
      validateNode(args[2] as Json, new Set([...bound, variable]), depth + 1, checkBindings);
      return;
    }
    case '$fn': {
      arity(name, args, 2);
      const names = parameterNames(args[0] as Json, name);
      validateNode(args[1] as Json, new Set([...bound, ...names]), depth + 1, checkBindings);
      return;
    }
    case '$eval': {
      arity(name, args, 1);
      if (typeof args[0] !== 'string') fail('$eval source must be a string');
      compileEvalFn([...bound], args[0]);
      return;
    }
    case '$evalfn': {
      arity(name, args, 2);
      const names = parameterNames(args[0] as Json, name);
      const source = args[1];
      if (typeof source !== 'string') fail('$evalfn source must be a string');
      compileEvalFn(names, source);
      return;
    }
    case '$map':
    case '$filter':
    case '$unique':
    case '$sort': {
      arity(name, args, name === '$unique' || name === '$sort' ? 1 : 2, 2);
      break;
    }
    case '$fold': arity(name, args, 3); break;
    case '$get': arity(name, args, 2); break;
    case '$if': arity(name, args, 3); break;
  }
  for (const argument of args) validateNode(argument, bound, depth + 1, checkBindings);
  const fnIndex = name === '$map' || name === '$filter' || name === '$fold' ? 1
    : (name === '$unique' || name === '$sort') && args.length === 2 ? 1 : -1;
  if (fnIndex >= 0) {
    const candidate = args[fnIndex] as Json;
    const candidateCall = isObject(candidate) ? asCall(candidate) : undefined;
    if (candidateCall && !['$fn', '$evalfn', '$var', '$with'].includes(candidateCall.name)) fail(`${name} requires a function argument`);
    if (!candidateCall) fail(`${name} requires a function argument`);
  }
}

export function validateExpression(expression: Json): void {
  assertJson(expression);
  validateNode(expression, new Set(['raw']), 0, true);
}

function canonical(value: Json): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key] as Json)}`).join(',')}}`;
}

function requireJson(value: RuntimeValue, context: string): Json {
  if (typeof value === 'function') fail(`${context} produced a function where JSON was required`);
  assertJson(value);
  return value;
}

function requireBoolean(value: RuntimeValue, context: string): boolean {
  if (typeof value !== 'boolean') fail(`${context} requires a boolean`);
  return value;
}

function requireFunction(value: RuntimeValue, context: string): RuntimeFunction {
  if (typeof value !== 'function') fail(`${context} requires a function`);
  return value;
}

function applyFunction(fn: RuntimeFunction, args: Json[], state: RuntimeState, depth: number, context: string): Json {
  step(state, depth);
  const result = fn(args, state, depth + 1);
  assertJson(result);
  return requireJson(result, context);
}

function evaluate(expression: Json, environment: Environment, state: RuntimeState, depth: number): RuntimeValue {
  step(state, depth);
  if (expression === null || typeof expression !== 'object') return expression;
  if (Array.isArray(expression)) return expression.map(entry => requireJson(evaluate(entry, environment, state, depth + 1), 'Array'));
  const call = asCall(expression);
  if (!call) {
    const result: Table = {};
    for (const [key, value] of Object.entries(expression)) {
      assertSafeKey(key);
      result[key] = requireJson(evaluate(value, environment, state, depth + 1), `Object property ${key}`);
    }
    return result;
  }
  const { name, args } = call;
  if (name === '$var') {
    const variable = args[0] as string;
    if (!environment.has(variable)) fail(`Unbound variable: ${variable}`);
    return environment.get(variable) as RuntimeValue;
  }
  if (name === '$with') {
    const variable = args[0] as string;
    const value = evaluate(args[1] as Json, environment, state, depth + 1);
    const inner = new Map(environment);
    inner.set(variable, value);
    return evaluate(args[2] as Json, inner, state, depth + 1);
  }
  if (name === '$fn') {
    const names = parameterNames(args[0] as Json, name);
    const body = args[1] as Json;
    const closure = new Map(environment);
    return (values, innerState, innerDepth) => {
      if (values.length < names.length) fail(`Function expects at least ${names.length} argument(s), received ${values.length}`);
      const local = new Map(closure);
      names.forEach((parameter, index) => local.set(parameter, values[index] as Json));
      return requireJson(evaluate(body, local, innerState, innerDepth), 'Function');
    };
  }
  if (name === '$eval') {
    const entries = [...environment].filter(([, value]) => typeof value !== 'function');
    return compileEvalFn(entries.map(([key]) => key), args[0] as string)(entries.map(([, value]) => value as Json));
  }
  if (name === '$evalfn') {
    const names = parameterNames(args[0] as Json, name);
    const compiled = compileEvalFn(names, args[1] as string);
    return (values) => {
      if (values.length < names.length) fail(`Function expects at least ${names.length} argument(s), received ${values.length}`);
      const result: unknown = compiled(values);
      assertJson(result);
      return result;
    };
  }
  if (name === '$if') {
    const condition = requireBoolean(evaluate(args[0] as Json, environment, state, depth + 1), name);
    return evaluate(args[condition ? 1 : 2] as Json, environment, state, depth + 1);
  }
  const values = args.map(argument => evaluate(argument, environment, state, depth + 1));
  return operate(name, values, state, depth);
}

function operate(name: string, values: RuntimeValue[], state: RuntimeState, depth: number): RuntimeValue {
  if (name === '$get') {
    const target = requireJson(values[0] as RuntimeValue, name);
    const key = requireJson(values[1] as RuntimeValue, name);
    if (typeof key !== 'string' && typeof key !== 'number') fail('$get key must be a string or number');
    if (Array.isArray(target)) {
      if (typeof key !== 'number' || !Number.isInteger(key) || key < 0 || key >= target.length) fail(`Array index not found: ${String(key)}`);
      return target[key] as Json;
    }
    if (!isObject(target) || typeof key !== 'string') fail('$get requires a table with a string key or an array with a numeric key');
    assertSafeKey(key);
    if (!own(target, key)) fail(`Object key not found: ${key}`);
    return target[key] as Json;
  }
  if (name === '$map' || name === '$filter') {
    const collection = requireJson(values[0] as RuntimeValue, name);
    const fn = requireFunction(values[1] as RuntimeValue, name);
    if (Array.isArray(collection)) {
      if (name === '$map') return collection.map((item, index) => applyFunction(fn, [item, index], state, depth + 1, name));
      return collection.filter((item, index) => requireBoolean(applyFunction(fn, [item, index], state, depth + 1, name), name));
    }
    if (!isObject(collection)) fail(`${name} requires an array or table`);
    const result: Table = {};
    for (const [key, value] of Object.entries(collection)) {
      const mapped = applyFunction(fn, [key, value], state, depth + 1, name);
      if (name === '$map') result[key] = mapped;
      else if (requireBoolean(mapped, name)) result[key] = value;
    }
    return result;
  }
  if (name === '$unique') {
    const array = requireJson(values[0] as RuntimeValue, name);
    if (!Array.isArray(array)) fail('$unique requires an array');
    const fn = values.length === 2 ? requireFunction(values[1] as RuntimeValue, name) : undefined;
    const seen = new Set<string>();
    return array.filter((item, index) => {
      const key = fn ? applyFunction(fn, [item, index], state, depth + 1, name) : item;
      const encoded = canonical(key);
      if (seen.has(encoded)) return false;
      seen.add(encoded);
      return true;
    });
  }
  if (name === '$sort') {
    const array = requireJson(values[0] as RuntimeValue, name);
    if (!Array.isArray(array)) fail('$sort requires an array');
    const fn = values.length === 2 ? requireFunction(values[1] as RuntimeValue, name) : undefined;
    const decorated = array.map((item, index) => ({ item, index, key: fn ? applyFunction(fn, [item, index], state, depth + 1, name) : item }));
    for (const entry of decorated) if (typeof entry.key !== 'number' && typeof entry.key !== 'string') fail('$sort keys must be numbers or strings');
    if (decorated.length > 0 && decorated.some(entry => typeof entry.key !== typeof decorated[0]?.key)) fail('$sort keys must have the same type');
    decorated.sort((left, right) => {
      const comparison = typeof left.key === 'number' && typeof right.key === 'number' ? left.key - right.key
        : (left.key as string) < (right.key as string) ? -1 : (left.key as string) > (right.key as string) ? 1 : 0;
      return comparison || left.index - right.index;
    });
    return decorated.map(entry => entry.item);
  }
  if (name === '$fold') {
    const array = requireJson(values[0] as RuntimeValue, name);
    if (!Array.isArray(array)) fail('$fold requires an array');
    const fn = requireFunction(values[1] as RuntimeValue, name);
    let accumulator = requireJson(values[2] as RuntimeValue, name);
    array.forEach((item, index) => { accumulator = applyFunction(fn, [accumulator, item, index], state, depth + 1, name); });
    return accumulator;
  }
  fail(`Unknown function: ${name}`);
}

export function evaluateTransform(expression: Json, raw: Json[]): Json {
  validateExpression(expression);
  assertJson(raw);
  const environment = new Map<string, RuntimeValue>([['raw', raw]]);
  return requireJson(evaluate(expression, environment, { steps: 0 }, 0), 'Transform output');
}

export function createCompiledRuntime() {
  const state: RuntimeState = { steps: 0 };
  return {
    tick() { step(state, 0); },
    json(value: unknown): Json { assertJson(value); return value; },
    bool(value: RuntimeValue): boolean { return requireBoolean(value, 'Condition'); },
    op(name: string, values: RuntimeValue[]): RuntimeValue {
      step(state, 0); return operate(name, values, state, 0);
    },
    fn(names: string[], callback: (args: Json[]) => RuntimeValue): RuntimeFunction {
      return values => {
        step(state, 0);
        if (values.length < names.length) fail(`Function expects at least ${names.length} arguments`);
        return requireJson(callback(values), 'Function');
      };
    },
    eval(names: string[], values: RuntimeValue[], source: string): Json {
      step(state, 0);
      const entries = names.map((name, index) => [name, values[index]] as const).filter(([, value]) => typeof value !== 'function');
      return compileEvalFn(entries.map(([name]) => name), source)(entries.map(([, value]) => requireJson(value, '$eval')));
    },
    evalfn(names: string[], source: string): RuntimeFunction {
      const fn = compileEvalFn(names, source);
      return values => { step(state, 0); const result = fn(values); assertJson(result); return result; };
    },
  };
}
