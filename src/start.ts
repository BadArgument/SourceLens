import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { main } from './cli.js';
import { fail } from './errors.js';
import { errorText } from './util.js';

export function startArgs(args: string[]): string[] {
  const config = args[0] && !args[0].startsWith('-') ? args[0] : undefined;
  if (!config) fail('Usage: npm start <task.yaml> [-- --no-cache]');
  return ['run', config, ...args.slice(1)];
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  Promise.resolve().then(() => main(startArgs(process.argv.slice(2)))).catch(error => {
    console.error(errorText(error));
    process.exitCode = 1;
  });
}
