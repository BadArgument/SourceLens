import cliProgress, { type GenericFormatter } from 'cli-progress';

const palette = {
  muted: '147;165;199', green: '89;217;157', blue: '124;156;255',
  track: '40;54;78', text: '224;231;245', red: '255;107;107',
};
const color = (text: string, rgb: string) => `\u001b[38;2;${rgb}m${text}\u001b[0m`;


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
  columns?: number;
  write(text: string): unknown;
}

/** Reserve exactly the longest stage label plus two spaces. */
export function progressLayout(width: number) {
  const label = Math.min(width, 'postprocess  '.length);
  const bar = Math.min(width - label, Math.round(width * 520 / 1016));
  const gap = Math.min(width - label - bar, Math.round(width * 24 / 1016));
  return { label, bar, gap, status: width - label - bar - gap };
}

export function adaptiveProgressFormat(stage: string): GenericFormatter {
  return (options, params, payload) => {
    const width = Math.max(1, Math.floor(params.maxWidth || 80) - 2);
    const layout = progressLayout(width);
    const label = stage.slice(0, layout.label).padEnd(layout.label);
    const status = payload.status === 'pending' ? 'pending' : stage === 'recall' ? `${params.value}/${payload.total ?? "?"} · ${payload.status}` : `${Math.round(params.progress * 100)}% · ${payload.status}`;
    const suffix = ' '.repeat(layout.gap) + status.slice(0, layout.status).padEnd(layout.status);
    const size = layout.bar;
    const complete = Math.round(Math.max(0, Math.min(1, params.progress)) * size);
    const bar = (options.barCompleteChar ?? '█').repeat(complete)
      + (options.barIncompleteChar ?? '░').repeat(size - complete);
    return cliProgress.Format.Formatter({ autopaddingChar: ' ', ...options, format: `${label}{bar}${suffix}`, barsize: size, formatBar: () => bar }, params, payload).slice(0, width);
  };
}

/** Shared terminal panel keeps all stages and review details in stable rows. */
export class ProgressDisplay {
  private readonly states = new Map<string, { progress: Progress; status: string }>();
  private lines = 0;
  private readonly timer: ReturnType<typeof setInterval>;

  constructor(private readonly stages: string[], private readonly stream: ProgressStream = process.stderr) {
    for (const stage of stages) this.states.set(stage, { progress: { completed: 0 }, status: 'pending' });
    this.timer = setInterval(() => this.render(), 250);
    this.timer.unref();
  }

  update(stage: string, progress: Progress, status: string): void {
    this.states.set(stage, { progress, status });
    this.render();
  }

  stop(): void { clearInterval(this.timer); }

  private render(): void {
    const width = Math.max(1, (this.stream.columns ?? 80) - 2);
    const rows: string[] = [];
    for (const stage of this.stages) {
      const { progress, status } = this.states.get(stage)!;
      const ratio = progress.total === undefined ? 0 : progress.total === 0 ? 1 : Math.min(1, progress.completed / progress.total);
      const params = { progress: ratio, eta: 0, startTime: Date.now(), stopTime: null,
        total: progress.total ?? 1, value: progress.completed, maxWidth: width + 2 };
      const line = adaptiveProgressFormat(stage)({}, params, { status, total: progress.total });
      const accent = status === 'error' ? palette.red : status === 'done' ? palette.green : stage === 'review' ? palette.blue : palette.muted;
      const layout = progressLayout(width);
      const label = line.slice(0, layout.label);
      const body = line.slice(layout.label);
      const barEnd = body.search(/[^█░]/);
      const bar = barEnd < 0 ? body : body.slice(0, barEnd);
      const suffix = body.slice(bar.length);
      rows.push(color(label, palette.muted)
        + color(bar.replace(/░/g, '█').slice(0, Math.round(ratio * bar.length)), accent)
        + color('█'.repeat(bar.length - Math.round(ratio * bar.length)), palette.track)
        + color(suffix, status === 'pending' ? palette.muted : accent));
      if (stage === 'review') {
        const counters = `${' '.repeat(layout.label)}batches=${progress.completed}/${progress.total ?? '?'}  documents=${progress.documents ?? 0}/${progress.totalDocuments ?? '?'}  items=${progress.items ?? 0}`.slice(0, width);
        rows.push(counters.split(/(\d+\/\d+|\d+\/\?|items=\d+)/).map(part => {
          if (part.startsWith('items=')) return color('items=', palette.text) + color(part.slice(6), palette.green);
          return color(part, /^\d/.test(part) ? palette.blue : palette.text);
        }).join(''));
        rows.push(color(`${' '.repeat(layout.label)}active=${progress.active ?? 0}  retries=${progress.retries ?? 0}  failed=${progress.failed ?? 0}`.slice(0, width), palette.muted));
      }
    }
    const rewind = this.lines ? `\u001b[${this.lines}A` : '';
    this.stream.write(rewind + rows.map(row => `\r\u001b[2K${row}\n`).join(''));
    this.lines = rows.length;
  }
}

/** Progress always goes to stderr; redirected output never contains terminal escapes. */
export class ProgressBar {
  private progress: Progress = { completed: 0 };
  private readonly started = Date.now();
  private readonly display?: ProgressDisplay;
  private readonly ownsDisplay: boolean;
  private last = '';

  constructor(private readonly stage: string, private readonly stream: ProgressStream = process.stderr, display?: ProgressDisplay) {
    this.ownsDisplay = !display;
    if (stream.isTTY) this.display = display ?? new ProgressDisplay([stage], stream);
    this.render();
  }

  update: OnProgress = progress => { this.progress = { ...progress }; this.render(); };

  stop(success: boolean): void {
    this.render(success ? 'done' : 'error');
    if (this.ownsDisplay) this.display?.stop();
  }

  private render(status = 'running'): void {
    if (this.display) {
      this.display.update(this.stage, this.progress, status);
      return;
    }
    const { completed, total, active = 0, retries = 0, failed = 0 } = this.progress;
    const ratio = total === undefined ? undefined : total === 0 ? 1 : Math.min(1, completed / total);
    const filled = ratio === undefined ? 0 : Math.floor(ratio * 20);
    const bar = ratio === undefined ? ' '.repeat(20) : '#'.repeat(filled) + '-'.repeat(20 - filled);
        const elapsed = Math.floor((Date.now() - this.started) / 1000);
    const counters = this.stage === 'review'
      ? `batches=${completed}/${total ?? '?'} documents=${this.progress.documents ?? 0}/${this.progress.totalDocuments ?? '?'} items=${this.progress.items ?? 0}`
      : this.stage === 'recall' ? `${completed}/${total ?? '?'}` : `${Math.floor((ratio ?? 0) * 100)}%`;
    const text = `${this.stage} [${bar}] ${counters} active=${active} retries=${retries} failed=${failed} ${elapsed}s ${status}`;
    if (text === this.last) return;
    this.last = text;
    this.stream.write(this.stream.isTTY ? `\r\u001b[2K${text}` : `${text}\n`);
  }
}
