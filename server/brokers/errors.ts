// One error type for every broker. `kind` tells callers what to do: refresh the login ('auth'), slow down ('rate'),
// retry later ('network' / 'server') or give up ('bad_request').

export type BrokerErrorKind = 'auth' | 'rate' | 'network' | 'bad_request' | 'server';

export class BrokerError extends Error {
  constructor(
    message: string,
    readonly kind: BrokerErrorKind,
    readonly status?: number,
    readonly errorCode?: string,
  ) {
    super(message);
    this.name = 'BrokerError';
  }
  get retryable(): boolean {
    return this.kind === 'rate' || this.kind === 'network' || this.kind === 'server';
  }
}

/** Map an HTTP status to an error kind (adapters refine this with the broker's own error texts). */
export function kindFromStatus(status: number): BrokerErrorKind {
  if (status === 401 || status === 403) return 'auth';
  if (status === 429) return 'rate';
  if (status >= 500) return 'server';
  return 'bad_request';
}
