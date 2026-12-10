import { createHash, randomUUID } from 'node:crypto';
import { mkdir, writeFile, rename, rm } from 'node:fs/promises';
import { dirname } from 'node:path';
export const hash = (text: string | Buffer): string => createHash('sha256').update(text).digest('hex');
export async function atomicWrite(path: string, text: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${randomUUID()}.tmp`;
  try { await writeFile(temporary, text, { mode: 0o600 }); await rename(temporary, path); }
  finally { await rm(temporary, { force: true }); }
}
export const delay = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));
export const errorText = (error: unknown): string => error instanceof Error ? error.message : String(error);
