import type {AgentBridge} from '@moss/core';

declare global {
  interface Window {
    /** The preload's two channels, and the only way out of this process. */
    moss: AgentBridge;
  }
}

export {};
