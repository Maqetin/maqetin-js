import { g } from './runtime.js';
import type { MaqetinError } from './types.js';

/**
 * With no `onError`, a drop is still never silent: one console warning per kind of failure (its kind and HTTP status),
 * so a wrong key shows once, not once per batch.
 */
export function warnOnce(): (err: MaqetinError) => void {
  const seen = new Set<string>();
  return (err) => {
    const kind = `${err.kind}:${err.status ?? ''}`;
    if (seen.has(kind)) return;
    seen.add(kind);
    g.console?.warn?.(
      `maqetin-js: ${err.message} (${err.dropped} dropped). Later failures of this kind are not repeated; pass onError to see each one`,
    );
  };
}

/** A `timestamp` option must be a valid Date: anything else would throw out of the call. */
export function timestampProblem(at: unknown): string | undefined {
  if (at === undefined) return undefined;
  return at instanceof Date && !Number.isNaN(at.getTime())
    ? undefined
    : 'timestamp must be a valid Date';
}

/** A finite integer option, at least `min` (a NaN `maxRetries` would retry forever, F9). */
export function count(
  name: string,
  value: number | undefined,
  fallback: number,
  min: number,
): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < min) {
    throw new Error(`maqetin-js: ${name} must be an integer >= ${min}`);
  }
  return value;
}
