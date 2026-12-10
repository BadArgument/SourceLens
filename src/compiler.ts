import { planPostprocess } from './postprocess-plan.js';
import { asyncTransformRuntimeSource } from './async-transform-runtime.js';
import { setImmediate } from 'node:timers/promises';
import type { OnProgress } from './progress.js';
import { fail } from './errors.js';
import { loadJavaScript } from './javascript.js';
import type { Json } from './types.js';
import { validateExpression, assertJson } from './postprocess.js';
import { compileEvalSource } from './evalfn.js';
import { transformRuntimeSource } from './transform-runtime.js';

export interface CompiledTransform { javascript: string; run(raw: Json[], onProgress?: OnProgress): Json; runAsync(raw: Json[], onProgress?: OnProgress): Promise<Json>; plan(raw: Json[]): Promise<{ total: number }> }

/** Compile schema nodes to JavaScript with an injected execution runtime. */
export async function compileTransform(expression: Json): Promise<CompiledTransform> {
  validateExpression(expression);
  const used = new Set<string>(['raw']);
  function collect(value: Json): void {
    if (Array.isArray(value)) { value.forEach(collect); return; }
    if (!value || typeof value !== 'object') return;
    for (const [key, args] of Object.entries(value)) {
      if (Array.isArray(args)) {
        if (key === '$var' || key === '$with') used.add(args[0] as string);
        if (key === '$fn' || key === '$evalfn') (args[0] as string[]).forEach(name => used.add(name));
      }
      collect(args);
    }
  }
  collect(expression);
  let id = 0;
  const fresh = () => { let name: string; do { name = `__caf_${id++}`; } while (used.has(name)); used.add(name); return name; };
  const runtime = fresh();
  const operations = new Set(['field', 'bool', 'get', 'key', 'map', 'filter', 'unique', 'sort', 'fold']);
  function helper(kind: string): string {
    if (!operations.has(kind)) fail(`Unknown helper ${kind}`);
    return `${runtime}.${kind}`;
  }
  function evalSource(names: string[], text: string): string {
    const printed = compileEvalSource(names, text);
    // __key is generated exclusively by compileEvalSource, never allowed in input.
    return printed.includes('__key') ? printed.replaceAll('__key', helper('key')) : printed;
  }
  let asynchronous = false;
  const wait = (source: string) => asynchronous ? `(await ${source})` : source;
  function emit(value: Json, scope: Set<string>): string {
    if (value === null || typeof value !== 'object') return JSON.stringify(value);
    if (Array.isArray(value)) return `[${value.map(item => emit(item, scope)).join(', ')}]`;
    const keys = Object.keys(value);
    if (!keys.some(key => key.startsWith('$'))) return `({${keys.map(key => `[${JSON.stringify(key)}]: ${wait(`${helper('field')}(${asynchronous ? 'async ' : ''}() => ${emit(value[key], scope)})`)}`).join(', ')}})`;
    const op = keys[0]; const args = value[op] as Json[];
    if (op === '$var') { const name = args[0] as string; if (!scope.has(name)) fail(`Unbound variable: ${name}`); return name; }
    if (op === '$with') {
      const name = args[0] as string; const local = new Set(scope); local.add(name);
      return wait(`((${asynchronous ? 'async ' : ''}(${name}) => { return ${emit(args[2], local)}; })(${emit(args[1], scope)}))`);
    }
    if (op === '$fn' || op === '$evalfn') {
      const names = args[0] as string[]; const local = new Set([...scope, ...names]);
      const body = op === '$fn' ? emit(args[1], local) : evalSource(names, args[1] as string);
      return `(${asynchronous && op === '$fn' ? 'async ' : ''}(${names.join(', ')}) => (${body}))`;
    }
    if (op === '$eval') return `(${evalSource([...scope], args[0] as string)})`;
    if (op === '$if') return `(${helper('bool')}(${emit(args[0], scope)}) ? ${emit(args[1], scope)} : ${emit(args[2], scope)})`;
    return wait(`${helper(op.slice(1))}(${args.map(arg => emit(arg, scope)).join(', ')})`);
  }
  const body = emit(expression, new Set(['raw']));
  const javascript = `export default (${runtime}) => {\n  "use strict";\n  return function run(raw) {\n    return ${body};\n  };\n}\n`;
  asynchronous = true;
  const asyncBody = emit(expression, new Set(['raw']));
  const asyncJavascript = `export default (${runtime}) => async function run(raw) { "use strict"; return ${asyncBody}; };`;
  const createAsyncRun = loadJavaScript<(runtime: unknown) => (raw: Json[]) => Promise<unknown>>(asyncJavascript);
  const createAsyncRuntime = loadJavaScript<(onProgress: OnProgress | undefined, yieldControl: () => Promise<void>) => unknown>(`export default ${asyncTransformRuntimeSource};`);
  const createRun = loadJavaScript<(runtime: unknown) => (raw: Json[]) => unknown>(javascript);
  const createRuntime = loadJavaScript<(onProgress?: OnProgress) => unknown>(`export default ${transformRuntimeSource};`);
  const serialize = (raw: Json[]) => {
    assertJson(raw);
    const input = JSON.stringify(raw);
    if (input.length > 1024 * 1024) fail('Input too large');
    return input;
  };
  const planInput = (raw: Json[]) => { serialize(raw); return { total: planPostprocess(expression, raw).total + 1 }; };
  return { javascript, plan: async raw => planInput(raw), run: (raw, onProgress) => {
    const run = createRun(createRuntime(onProgress));
    assertJson(raw);
    const serialized = JSON.stringify(raw);
    if (serialized.length > 1024 * 1024) fail('Input too large');
    const result = run(JSON.parse(serialized) as Json[]);
    assertJson(result);
    const output = JSON.stringify(result);
    if (output.length > 1024 * 1024) fail('Result too large');
    return JSON.parse(output) as Json;
  }, runAsync: async (raw, onProgress) => {
    assertJson(raw);
    const input = JSON.stringify(raw);
    if (input.length > 1024 * 1024) fail('Input too large');
    const plan = onProgress ? planInput(raw) : undefined;
    if (plan) onProgress?.({ completed: 0, total: plan.total });
    const report: OnProgress | undefined = plan ? progress => onProgress?.({ completed: Math.min(progress.completed, plan.total - 1), total: plan.total }) : undefined;
    const result = await createAsyncRun(createAsyncRuntime(report, setImmediate))(JSON.parse(input) as Json[]);
    assertJson(result);
    const output = JSON.stringify(result);
    if (output.length > 1024 * 1024) fail('Result too large');
    if (plan) onProgress?.({ completed: plan.total, total: plan.total });
    return JSON.parse(output) as Json;
  } };
}
