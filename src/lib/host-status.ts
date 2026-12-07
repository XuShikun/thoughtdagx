// Is the DeepSeek Harness host still answering? The canvas can load and lay
// out what it already holds while the host is gone (the static page and the
// browser's own storage need no server), but a send that cannot land must not
// pretend it will. One cheap probe answers the question; the banner names the
// endpoint and the failure so the state is diagnosable, not just red.
import { create } from 'zustand';

export type HostHealth =
  | { state: 'checking' }
  | { state: 'reachable' }
  | { state: 'unreachable'; detail: string; endpoint: string };

interface HostHealthState {
  health: HostHealth;
  retry: () => void;
}

const PROBE_TIMEOUT_MS = 4000;
const RETRY_MS = 5000;

let endpoint: string | null = null;
let inFlight = false;
let retryTimer: ReturnType<typeof setTimeout> | null = null;

function describe(error: unknown): string {
  if (error instanceof DOMException && error.name === 'TimeoutError') return `timed out after ${PROBE_TIMEOUT_MS}ms`;
  if (error instanceof Error) return error.message;
  return String(error);
}

function clearRetry(): void {
  if (retryTimer !== null) {
    clearTimeout(retryTimer);
    retryTimer = null;
  }
}

async function probe(): Promise<void> {
  if (endpoint === null || inFlight) return;
  inFlight = true;
  clearRetry();
  try {
    const response = await fetch(endpoint, {
      credentials: 'same-origin',
      cache: 'no-store',
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const body = await response.json() as { ok?: boolean };
    if (body?.ok !== true) throw new Error('unexpected health response');
    useHostHealth.setState({ health: { state: 'reachable' } });
  } catch (error) {
    useHostHealth.setState({
      health: { state: 'unreachable', detail: describe(error), endpoint },
    });
    // keep watching: the host may come back without a reload
    retryTimer = setTimeout(() => { retryTimer = null; void probe(); }, RETRY_MS);
  } finally {
    inFlight = false;
  }
}

export const useHostHealth = create<HostHealthState>(() => ({
  health: { state: 'checking' },
  retry: () => { void probe(); },
}));

/** Start probing, if this build is embedded in a host at all. */
export function bootHostHealth(apiBase: string): void {
  endpoint = apiBase.replace(/\/+$/, '') + '/health';
  void probe();
}

/** Reactive read: false only when the host has been proven unreachable. */
export function useHostWritable(): boolean {
  return useHostHealth((s) => s.health.state !== 'unreachable');
}
