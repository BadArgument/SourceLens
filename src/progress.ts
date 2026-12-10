import cliProgress, { SingleBar, Presets, type GenericFormatter } from 'cli-progress';

const { Format } = cliProgress;

export interface Progress {
  completed: number;
  total?: number;
  active?: number;
  retries?: number;
  failed?: number;
  documents?: number;
  totalDocuments?: number;
  items?: number;
}
export type OnProgress = (progress: Progress) => void;

interface ProgressStream {
  isTTY?: boolean;
  write(text: string): unknown;
}

export function adaptiveProgressFormat(stage: string): GenericFormatter {
  const format = `${stage} {bar} {percentage}% | {counters} | active={active} retries={retries} failed={failed} | {duration_formatted} {status}`;
  return (options, params, payload) => {
    const width = Math.max(1, Math.floor(params.maxWidth || 80) - 2);
    const formatBar = (progress: number, settings: { barsize?: number; barCompleteChar?: string; barIncompleteChar?: string }) => {
      const size = settings.barsize ?? 0;
      const complete = Math.round(Math.max(0, Math.min(1, progress)) * size);
      return (settings.barCompleteChar ?? '█').repeat(complete) + (settings.barIncompleteChar ?? '░').repeat(size - complete);
    };
    let template = format;
    let baseline = Format.Formatter({ ...options, format: template, formatBar, barsize: 0 }, params, payload);
    if (baseline.length > width) {
      template = `${stage} {bar} {percentage}% {counters} {status}`;
      baseline = Format.Formatter({ ...options, format: template, formatBar, barsize: 0 }, params, payload);
    }
    const barsize = Math.max(0, width - baseline.length);
    return Format.Formatter({ ...options, format: template, formatBar, barsize }, params, payload).slice(0, width);
  };
}

/** Progress always goes to stderr; redirected output never contains terminal escapes. */
export class ProgressBar {
  private progress: Progress = { completed: 0 };
  private readonly started = Date.now();
  private readonly bar?: SingleBar;
  private last = '';

  constructor(private readonly stage: string, private readonly stream: ProgressStream = process.stderr) {
    if (stream.isTTY) {
      this.bar = new SingleBar({
        stream: stream as NodeJS.WritableStream,
        format: adaptiveProgressFormat(stage),
        fps: 4, hideCursor: true, linewrap: false,
        gracefulExit: true, clearOnComplete: false, stopOnComplete: false,
      }, Presets.shades_classic);
      this.bar.start(1, 0, this.payload('running'));
    } else this.render();
  }

  update: OnProgress = progress => { this.progress = { ...progress }; this.render(); };

  stop(success: boolean): void {
    this.render(success ? 'done' : 'error');
    this.bar?.stop();
  }

  private payload(status: string) {
    const { completed, total, active = 0, retries = 0, failed = 0 } = this.progress;
    const counters = this.stage === 'review'
      ? `batches=${completed}/${total ?? '?'} documents=${this.progress.documents ?? 0}/${this.progress.totalDocuments ?? '?'} items=${this.progress.items ?? 0}`
      : `${completed}/${total ?? '?'}`;
    return { counters, active, retries, failed, status };
  }

  private render(status = 'running'): void {
    if (this.bar) {
      const { completed, total } = this.progress;
      this.bar.setTotal(total === undefined ? Math.max(1, completed + 1) : Math.max(1, total));
      this.bar.update(total === 0 ? 1 : completed, this.payload(status));
      return;
    }
    const { completed, total, active = 0, retries = 0, failed = 0 } = this.progress;
    const ratio = total === undefined ? undefined : total === 0 ? 1 : Math.min(1, completed / total);
    const filled = ratio === undefined ? 0 : Math.floor(ratio * 20);
    const bar = ratio === undefined ? ' '.repeat(20) : '#'.repeat(filled) + '-'.repeat(20 - filled);
    const count = `${completed}/${total ?? '?'}${ratio === undefined ? '' : ` ${Math.floor(ratio * 100)}%`}`;
    const elapsed = Math.floor((Date.now() - this.started) / 1000);
    const counters = this.stage === 'review'
      ? `batches=${completed}/${total ?? '?'} documents=${this.progress.documents ?? 0}/${this.progress.totalDocuments ?? '?'} items=${this.progress.items ?? 0}`
      : count;
    const text = `${this.stage} [${bar}] ${counters} active=${active} retries=${retries} failed=${failed} ${elapsed}s ${status}`;
    if (text === this.last) return;
    this.last = text;
    this.stream.write(this.stream.isTTY ? `\r\u001b[2K${text}` : `${text}\n`);
  }
}
