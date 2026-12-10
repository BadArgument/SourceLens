import { createJiti } from 'jiti';
import { fileURLToPath } from 'node:url';

const jiti = createJiti(import.meta.url, { fsCache: false, moduleCache: false, interopDefault: false });

/** Load generated JavaScript as an in-memory module without persistent caches. */
export function loadJavaScript<T>(source: string): T {
  const module = jiti.evalModule(source, { filename: fileURLToPath(import.meta.url), async: false }) as { default: T };
  return module.default;
}
