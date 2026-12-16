export const DEFAULT_REFRESH_INTERVAL_MS = 5_000;
export const DEFAULT_MAX_BACKOFF_MS = 60_000;

export interface PollLoopOptions {
  intervalMs?: number;
  maxBackoffMs?: number;
  run: () => Promise<void>;
  onError?: (error: unknown, isTransient: boolean) => void;
  schedule?: (fn: () => void, delayMs: number) => ReturnType<typeof setTimeout>;
  cancel?: (handle: ReturnType<typeof setTimeout>) => void;
}

export function isTransientTransportError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const err = error as { name?: unknown; code?: unknown; message?: unknown };
  const name = typeof err.name === "string" ? err.name : "";
  const code = typeof err.code === "string" ? err.code : "";
  const message = typeof err.message === "string" ? err.message : "";
  if (name === "DaemonConnectionError") return true;
  if (code === "DAEMON_REQUEST_TIMEOUT") return true;
  return /Transport (?:not connected|closed)|No response to plugin\.rpc\.invoke\.request|Subscription request failed/i.test(
    message,
  );
}

function errorSignature(error: unknown): string {
  if (error instanceof Error) return `${error.name}:${error.message}`;
  if (error && typeof error === "object") {
    const err = error as { name?: unknown; code?: unknown; message?: unknown };
    const parts = [err.name, err.code, err.message]
      .filter((part): part is string => typeof part === "string" && part.length > 0);
    if (parts.length > 0) return parts.join(":");
  }
  return String(error);
}

/**
 * Sequential poll loop: never overlaps in-flight requests, backs off exponentially on consecutive
 * failures (1st failure waits baseIntervalMs, then doubles up to maxBackoffMs), resets on
 * success, suppresses onError after stop(), and deduplicates repeated error logs.
 */
export function startPollLoop(options: PollLoopOptions): () => void {
  const baseIntervalMs = Math.max(0, options.intervalMs ?? DEFAULT_REFRESH_INTERVAL_MS);
  const maxBackoffMs = Math.max(baseIntervalMs, options.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS);
  const schedule = options.schedule ?? setTimeout;
  const cancel = options.cancel ?? clearTimeout;

  let stopped = false;
  let inFlight = false;
  let consecutiveFailures = 0;
  let currentBackoffMs = baseIntervalMs;
  let lastLoggedError: string | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const scheduleNext = (delayMs: number) => {
    if (stopped) return;
    timer = schedule(() => {
      timer = null;
      void tick();
    }, delayMs);
  };

  const tick = async () => {
    if (stopped || inFlight) return;
    inFlight = true;
    let nextDelay = baseIntervalMs;
    try {
      await options.run();
      consecutiveFailures = 0;
      currentBackoffMs = baseIntervalMs;
      lastLoggedError = null;
    } catch (error) {
      consecutiveFailures += 1;
      nextDelay = consecutiveFailures === 1 ? baseIntervalMs : Math.min(maxBackoffMs, currentBackoffMs * 2);
      currentBackoffMs = nextDelay;
      if (!stopped) {
        const signature = errorSignature(error);
        if (signature !== lastLoggedError) {
          lastLoggedError = signature;
          options.onError?.(error, isTransientTransportError(error));
        }
      }
    } finally {
      inFlight = false;
      scheduleNext(nextDelay);
    }
  };

  void tick();

  return () => {
    stopped = true;
    if (timer !== null) {
      cancel(timer);
      timer = null;
    }
  };
}
