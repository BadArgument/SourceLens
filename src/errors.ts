export class PipelineError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'PipelineError';
  }
}

export function fail(message: string, options?: ErrorOptions): never {
  throw new PipelineError(message, options);
}

export function ensure(condition: unknown, message: string, options?: ErrorOptions): asserts condition {
  if (!condition) fail(message, options);
}
