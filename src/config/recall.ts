import { resolve } from 'node:path';
import { fail } from '../errors.js';
import type { AstGrepSource, RecallRule, Schema, Task } from '../types.js';
import { identifier, validateConfig, type ConfigModule } from './common.js';

const ruleSchema: Schema = { type: 'array', items: {
  type: 'object', required: ['id', 'language'], additionalProperties: false,
  oneOf: [{ required: ['rule'], properties: { rule: {} } }, { required: ['ruleFile'], properties: { ruleFile: {} } }],
  properties: { id: { type: 'string', pattern: identifier }, language: { type: 'string', minLength: 1 }, rule: { type: 'object' }, ruleFile: { type: 'string', minLength: 1 }, include: { type: 'array', items: { type: 'string' } }, exclude: { type: 'array', items: { type: 'string' } } },
} };
export interface RecallSourceConfig {
  type: string;
  schema: Schema;
  read(input: unknown, base: string): AstGrepSource;
}

function readRules(rules: RecallRule[], base: string): RecallRule[] {
  const ids = new Set<string>();
  return rules.map(rule => {
    if (ids.has(rule.id)) fail(`Duplicate rule id: ${rule.id}`);
    ids.add(rule.id);
    return { ...rule, ...(rule.ruleFile ? { ruleFile: resolve(base, rule.ruleFile) } : {}) };
  });
}

export const astGrepSourceConfig: RecallSourceConfig = {
  type: 'ast-grep',
  schema: {
    type: 'object', required: ['id', 'type', 'rules'], additionalProperties: false,
    properties: { id: { type: 'string', pattern: identifier }, type: { const: 'ast-grep' }, rules: ruleSchema },
  },
  read(input, base) {
    const source = validateConfig<AstGrepSource>(this.schema, input, 'recall source');
    return { ...source, rules: readRules(source.rules, base) };
  },
};

export const inputsSchema = {
      type: 'object', required: ['paths'], additionalProperties: false,
      properties: {
        paths: { type: 'array', minItems: 1, items: { type: 'string', minLength: 1 } },
        include: { type: 'array', items: { type: 'string' } },
        exclude: { type: 'array', items: { type: 'string' } },
      },
    };
const optionsSchema = {
      type: 'object', additionalProperties: false,
      oneOf: ['rules', 'mode', 'sources'].map(key => ({ required: [key], properties: { [key]: {} } })),
      properties: {
        mode: { const: 'all' }, rules: ruleSchema,

      },
    };

interface RecallInput {
  inputs: { paths: string[]; include?: string[]; exclude?: string[] };
  mode?: 'all'; rules?: RecallRule[]; sources?: AstGrepSource[];
}

/** Source schemas are composed from registry entries rather than hardcoded in task parsing. */
export function createRecallConfig(sources: readonly RecallSourceConfig[] = [astGrepSourceConfig]): ConfigModule<Pick<Task, 'inputs' | 'recall'>> {
  const sourceSchemas = sources.map(source => source.schema);
  const schema: Schema = {
    ...optionsSchema, required: ['inputs'],
    properties: { ...optionsSchema.properties, inputs: inputsSchema,
      sources: { type: 'array', minItems: 1, items: sourceSchemas.length ? { oneOf: sourceSchemas } : false },
    },
  };
  return { schema, read(input, { base }) {
    const raw = validateConfig<RecallInput>(schema, input, 'recall');
    const paths = raw.inputs.paths.map(path => resolve(base, path));
    const ids = new Set<string>();
    const normalized = raw.sources?.map(source => {
      if (ids.has(source.id)) fail(`Duplicate recall source id: ${source.id}`);
      ids.add(source.id);
      const config = sources.find(config => config.type === source.type);
      if (!config) fail(`Unsupported recall source: ${source.type}`);
      return config.read(source, base);
    });
    return {
      inputs: { paths, roots: paths.map((path, index) => ({ id: `input-${index}`, path })),
        include: raw.inputs.include ?? ['**/*'], exclude: raw.inputs.exclude ?? ['**/.git/**', '**/node_modules/**'] },
      recall: { ...(raw.mode ? { mode: raw.mode } : {}), rules: readRules(raw.rules ?? [], base),
        ...(normalized ? { sources: normalized } : {}) },
    };
  } };
}
export const recallConfig = createRecallConfig();
