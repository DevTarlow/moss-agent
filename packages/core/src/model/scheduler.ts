/**
 * Per-endpoint request concurrency limiter.
 *
 * Most local `llama-server` setups run with one parallel slot (`-np 1`) to preserve
 * VRAM for a 32K context window. When multiple bots or conversations fire requests
 * at the same endpoint simultaneously, serialising them here prevents server timeouts
 * and thrashing while still letting distinct endpoints run in parallel.
 */

interface Waiter {
  resolve: () => void;
  reject: (reason: unknown) => void;
  cleanup?: () => void;
}

interface SlotState {
  active: number;
  queue: Waiter[];
}

export class EndpointScheduler {
  private readonly defaultMax: number;
  private readonly slots = new Map<string, SlotState>();

  constructor(options: {defaultMaxConcurrent?: number} = {}) {
    this.defaultMax = Math.max(1, options.defaultMaxConcurrent ?? 1);
  }

  /**
   * Waits for an available slot on `key` (typically a normalised endpoint URL),
   * returning a release callback that MUST be called in `finally`.
   */
  async acquire(
    key: string,
    options: {maxConcurrent?: number; signal?: AbortSignal} = {},
  ): Promise<() => void> {
    const limit = Math.max(1, options.maxConcurrent ?? this.defaultMax);
    if (options.signal?.aborted === true) {
      throw abortError();
    }

    let state = this.slots.get(key);
    if (state === undefined) {
      state = {active: 0, queue: []};
      this.slots.set(key, state);
    }

    if (state.active < limit) {
      state.active += 1;
      return this.releaser(key, state, limit);
    }

    await new Promise<void>((resolve, reject) => {
      const waiter: Waiter = {resolve, reject};
      const signal = options.signal;
      if (signal !== undefined) {
        const onAbort = (): void => {
          const idx = state.queue.indexOf(waiter);
          if (idx >= 0) {
            state.queue.splice(idx, 1);
          }
          reject(abortError());
        };
        signal.addEventListener('abort', onAbort, {once: true});
        waiter.cleanup = () => {
          signal.removeEventListener('abort', onAbort);
        };
      }
      state.queue.push(waiter);
    });

    return this.releaser(key, state, limit);
  }

  /** Number of in-flight + queued requests for `key`, useful for diagnostics and tests. */
  pending(key: string): {active: number; queued: number} {
    const state = this.slots.get(key);
    return {
      active: state?.active ?? 0,
      queued: state?.queue.length ?? 0,
    };
  }

  private releaser(key: string, state: SlotState, limit: number): () => void {
    let released = false;
    return () => {
      if (released) {
        return;
      }
      released = true;
      state.active = Math.max(0, state.active - 1);
      while (state.active < limit && state.queue.length > 0) {
        const next = state.queue.shift();
        if (next === undefined) {
          break;
        }
        next.cleanup?.();
        state.active += 1;
        next.resolve();
      }
      if (state.active === 0 && state.queue.length === 0) {
        this.slots.delete(key);
      }
    };
  }
}

function abortError(): Error {
  const err = new Error('The request was aborted while waiting for a model slot.');
  err.name = 'AbortError';
  return err;
}
