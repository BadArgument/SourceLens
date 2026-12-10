import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { TestContext } from 'node:test';
import { stringify } from 'yaml';
import { loadTask } from '../../src/config.js';

export function taskDocument() {
  return {
    version: 1, id: 'fixture',
    recall: {
      inputs: { paths: ['./source'] },
      sources: [{ id: 'code', type: 'ast-grep', rules: [
        { id: 'python-consumer-call', language: 'Python', rule: { all: [{ kind: 'call' }, { has: { field: 'function', regex: '(^|\\.)read_fields$' } }] } },
        { id: 'python-consumer-import', language: 'Python', rule: { all: [{ kind: 'import_from_statement' }, { regex: 'read_fields' }] } },
        { id: 'cpp-message-type', language: 'Cpp', rule: { all: [{ kind: 'type_identifier' }, { regex: '^RecordMessage$' }] } },
        { id: 'json-consumer', language: 'Json', rule: { all: [{ kind: 'object' }, { has: { kind: 'pair', regex: 'RecordReader' } }] } },
      ] }],
    },
    review: {
      agent: { model: { api: 'openai-responses', baseUrl: 'unused', id: 'mock', apiKey: 'FIXTURE_KEY' }, prompt: 'Inspect fixture fields.', shardSize: 2 },
      schema: { type: 'object' }, scheduler: { concurrency: 2 },
    },
    postprocess: { $var: ['raw'] },
  };
}

export async function taskFixture(t: TestContext, files: Record<string, string> = { 'consumer.py': 'read_fields(request, fields=["id"])\n' }) {
  const directory = await mkdtemp(join(tmpdir(), 'source-lens-fixture-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const source = join(directory, 'source');
  await mkdir(source);
  for (const [file, text] of Object.entries(files)) {
    const path = join(source, file);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, text);
  }
  const document = taskDocument();
  const config = join(directory, 'task.yaml');
  await writeFile(config, stringify(document));
  return { directory, source, config, document, task: await loadTask(config) };
}
