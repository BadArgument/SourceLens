import { Ajv } from 'ajv';
import { fail } from '../errors.js';
import type { Schema } from '../types.js';

export const identifier = '^[A-Za-z0-9][A-Za-z0-9._-]*$';
export interface ConfigContext { base: string }
export interface ConfigModule<T> {
  schema: Schema;
  read(input: unknown, context: ConfigContext): T;
}

export function validateConfig<T>(schema: Schema, input: unknown, module: string): T {
  const validate = new Ajv({ allErrors: true, strict: true, allowUnionTypes: true }).compile(schema);
  if (!validate(input)) fail(`Invalid task configuration (${module}): ${validate.errors?.map(error => `${error.instancePath || '/'} ${error.message}`).join('; ')}`);
  return input as T;
}
