/**
 * The window's only door.
 *
 * A sandboxed preload has to be CommonJS, which is why this file is `.cts` and
 * why it imports nothing at runtime: `require` cannot reach an ESM package, and
 * a preload that pulled the core in would be pulling a whole agent into the
 * renderer process. `import type` is the one exception — TypeScript erases it,
 * so the bridge is checked against the contract while emitting a single
 * `contextBridge` call.
 *
 * Nothing else is exposed. There is no filesystem, no shell, no `ipcRenderer`,
 * and no way to name a channel: the two below are the whole surface, and the
 * main process validates the method again on its side.
 */
import {contextBridge, ipcRenderer} from 'electron';

import type {AgentBridge, AgentUiEvent} from '@moss/core';

const bridge: AgentBridge = {
  call(method, params) {
    return ipcRenderer.invoke('moss:call', method, params);
  },

  onEvent(listener) {
    const wrapped = (_event: unknown, payload: AgentUiEvent): void => {
      listener(payload);
    };
    ipcRenderer.on('moss:event', wrapped);
    return () => {
      ipcRenderer.removeListener('moss:event', wrapped);
    };
  },
};

contextBridge.exposeInMainWorld('moss', bridge);
