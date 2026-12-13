import type {AgentUiEvent} from '@moss/core';

/**
 * The event stream, subscribed once.
 *
 * `main.tsx` imports this before React mounts, so the listener exists before the
 * main process sends anything — and the last event is kept, because a status
 * pushed between the page loading and the first render would otherwise be lost
 * with nothing to show for it.
 */
const listeners = new Set<(event: AgentUiEvent) => void>();
let latest: AgentUiEvent | undefined;

window.moss.onEvent((event) => {
  latest = event;
  for (const listener of listeners) {
    listener(event);
  }
});

export function onUiEvent(listener: (event: AgentUiEvent) => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function latestUiEvent(): AgentUiEvent | undefined {
  return latest;
}
