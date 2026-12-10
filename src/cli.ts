#!/usr/bin/env node
import { fail } from './errors.js';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadTask } from './config.js';
import { recallStage, reviewStage, exportStage } from './pipeline.js';
import { ProgressBar, ProgressDisplay, type OnProgress } from './progress.js';
import { errorText } from './util.js';
export async function main(args = process.argv.slice(2)): Promise<void> {
  const [command, config, ...options] = args;
  if (!['recall', 'review', 'export', 'run'].includes(command) || !config || config.startsWith('-')) fail('Usage: code-ast-filter <recall|review|export|run> task.yaml [--no-cache]');
  if (options.some(option => option !== '--no-cache')) fail('Unknown CLI argument');
  const task = await loadTask(config);
  const stages = command === 'run' ? ['recall', 'review', 'postprocess'] : [command === 'export' ? 'postprocess' : command];
  const display = process.stderr.isTTY ? new ProgressDisplay(stages) : undefined;
  async function stage<T>(name: string, work: (onProgress: OnProgress) => Promise<T>): Promise<T> {
    const bar = new ProgressBar(name, process.stderr, display);
    try { const result = await work(bar.update); bar.stop(true); return result; }
    catch (error) { bar.stop(false); throw error; }
  }
  try {
  if (command === 'recall' || command === 'run') {
    await stage('recall', progress => recallStage(task, progress));
  }
  if (command === 'review' || command === 'run') {
    await stage('review', async onProgress => {
      const results = await reviewStage(task, { cache: !options.includes('--no-cache'), onProgress });
      if (results.some(result => result.status === 'failed')) fail('Some batches failed; rerun review before exporting');
    });
  }
  if (['export', 'run'].includes(command)) {
    const output = await stage('postprocess', async progress => {
      progress({ completed: 0, total: 1 });
      const result = await exportStage(task);
      progress({ completed: 1, total: 1 });
      return result;
    });
    console.log(JSON.stringify(output, null, 2));
  }
  } finally { display?.stop(); }
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main().catch(error => { console.error(errorText(error)); process.exitCode = 1; });
