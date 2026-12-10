import type { Json } from './types.js';
/** Scalars or exactly one function call. Arrays/tables are constructor arguments. */
export type Expression = null | boolean | number | string | { [operator: string]: unknown[] };
export type Environment = ReadonlyMap<string, Json>;
