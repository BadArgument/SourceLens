import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { atomicWrite } from './util.js';

/** Owns checkpoint serialization; execution stages do not depend on file layout. */
export class StateStore {
  constructor(private readonly directory: string) {}

  async read<T>(name: string): Promise<T> {
    return JSON.parse(await readFile(join(this.directory, `${name}.json`), 'utf8')) as T;
  }

  async write(name: string, value: unknown): Promise<void> {
    await atomicWrite(join(this.directory, `${name}.json`), JSON.stringify(value, null, 2) + '\n');
  }

  async readBatch<T>(id: string): Promise<T | undefined> {
    try { return await this.read<T>(`batches/${id}`); }
    catch { return undefined; }
  }

  async writeBatch(id: string, value: unknown): Promise<void> {
    await this.write(`batches/${id}`, value);
  }

  async writePostprocess(source: string): Promise<void> {
    await atomicWrite(join(this.directory, 'postprocess.js'), source);
  }
}
