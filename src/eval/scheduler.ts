/**
 * Bounded-concurrency scheduler for (case, model, trial) eval runs.
 * Preserves result order matching the input work items.
 */

export interface ScheduledWork<T> {
  item: T;
  index: number;
}

/**
 * Run `worker` over `items` with at most `concurrency` in flight.
 * Results are returned in the same order as `items`.
 * `concurrency` must be a positive integer (caller validates).
 */
export async function runBounded<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  if (items.length === 0) return [];
  const limit = Math.max(1, Math.min(concurrency, items.length));
  const results: R[] = new Array(items.length);
  let nextIndex = 0;

  async function runWorker(): Promise<void> {
    for (;;) {
      const index = nextIndex;
      nextIndex += 1;
      if (index >= items.length) return;
      results[index] = await worker(items[index]!, index);
    }
  }

  const workers = Array.from({ length: limit }, () => runWorker());
  await Promise.all(workers);
  return results;
}

/** Expand cases × models × trials into ordered work items. */
export function expandBenchmarkMatrix<C>(options: {
  cases: readonly C[];
  /** Empty/undefined ⇒ one slot with model `undefined`. */
  models?: readonly string[];
  trials: number;
}): Array<{ case: C; model?: string; trial: number }> {
  const models =
    options.models && options.models.length > 0 ? options.models : [undefined];
  const trials = Math.max(1, options.trials);
  const out: Array<{ case: C; model?: string; trial: number }> = [];
  for (const evalCase of options.cases) {
    for (const model of models) {
      for (let trial = 1; trial <= trials; trial++) {
        const entry: { case: C; model?: string; trial: number } = {
          case: evalCase,
          trial,
        };
        if (model !== undefined) entry.model = model;
        out.push(entry);
      }
    }
  }
  return out;
}
