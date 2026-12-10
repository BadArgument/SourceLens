import type { Json, Schema } from '../types.js';
import { validateExpression } from '../postprocess.js';
import { validateConfig, type ConfigModule } from './common.js';

/** JSON shape validation is extensible; expression grammar remains owned by the compiler. */
export function createPostprocessConfig(schema: Schema = {}): ConfigModule<Json> {
  return { schema, read(input) {
    const expression = validateConfig<Json>(schema, input, 'postprocess');
    validateExpression(expression);
    return expression;
  } };
}
export const postprocessConfig = createPostprocessConfig();
