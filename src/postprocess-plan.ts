import type { Json } from './types.js';

interface Estimate { size: number; work: number; callback?: (size: number) => Estimate }

/** Estimate work from structure and cardinality bounds without evaluating user expressions. */
export function planPostprocess(expression: Json, raw: Json[]): { total: number } {
  const sizeOf = (value: Json): number => value && typeof value === 'object' ? Object.keys(value).length : 0;
  const fallback = Math.max(1, raw.length);
  function estimate(value: Json, scope: Map<string, Estimate>): Estimate {
    if (!value || typeof value !== 'object') return { size: 0, work: 0 };
    if (Array.isArray(value)) return { size: value.length, work: value.reduce<number>((sum, item) => sum + estimate(item, scope).work, 0) };
    const keys = Object.keys(value);
    if (!keys.some(key => key.startsWith('$'))) return { size: keys.length,
      work: keys.reduce((sum, key) => sum + 1 + estimate(value[key], scope).work, 0) };
    const op = keys[0], args = value[op] as Json[];
    if (op === '$var') return { ...scope.get(args[0] as string) ?? { size: fallback, work: 0 }, work: 0 };
    if (op === '$with') {
      const binding = estimate(args[1], scope);
      const local = new Map(scope); local.set(args[0] as string, binding);
      const body = estimate(args[2], local);
      return { ...body, work: binding.work + body.work };
    }
    if (op === '$fn' || op === '$evalfn') return { size: 0, work: 0, callback: size => {
      const local = new Map(scope);
      for (const name of args[0] as string[]) local.set(name, { size, work: 0 });
      return op === '$fn' ? estimate(args[1], local) : { size: fallback, work: 0 };
    } };
    if (op === '$if') {
      const condition = estimate(args[0], scope), yes = estimate(args[1], scope), no = estimate(args[2], scope);
      return { size: Math.max(yes.size, no.size), work: condition.work + Math.max(yes.work, no.work) };
    }
    const values = args.map(arg => estimate(arg, scope));
    const work = values.reduce((sum, item) => sum + item.work, 0);
    if (['$map', '$filter', '$unique', '$sort', '$fold'].includes(op)) {
      const count = values[0].size;
      const callback = values[1]?.callback?.(fallback);
      return { size: op === '$fold' ? callback?.size ?? fallback : count,
        work: work + count * (1 + (callback?.work ?? 0)) + 1 };
    }
    return { size: fallback, work };
  }
  const scope = new Map<string, Estimate>([['raw', { size: sizeOf(raw), work: 0 }]]);
  return { total: Math.max(1, estimate(expression, scope).work) };
}
