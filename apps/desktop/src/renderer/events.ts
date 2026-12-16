import {listen} from '@tauri-apps/api/event';

import type {AgentUiEvent} from '@moss/core';

/**
 * The event stream, subscribed once.
 *
 * `main.tsx` imports this before React mounts, so the listener exists before the
 * backend emits anything — and the last event is kept, because a status pushed
 * between the page loading and the first render would otherwise be lost.
 */
const listeners = new Set<(event: AgentUiEvent) => void>();
let latest: AgentUiEvent | undefined;

if (typeof window !== 'undefined') {
  void listen<AgentUiEvent>('moss://event', ({payload}) => {
    latest = payload;
    for (const listener of listeners) {
      listener(payload);
    }
  });
}

export function onUiEvent(listener: (event: AgentUiEvent) => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function latestUiEvent(): AgentUiEvent | undefined {
  return latest;
}
