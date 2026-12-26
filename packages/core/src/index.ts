/**
 * The shared contract and the pane math.
 *
 * The window imports these types at compile time, plus the few runtime numbers in
 * `panes.ts` through their own subpath. The harness — the turn machine, tools, plugins
 * and stores — lives only in `apps/desktop/src-tauri/src`; this package no longer keeps
 * a second TypeScript implementation or its tests.
 */

/** Changes when the contract between a turn and the model changes. */
export const CORE_VERSION = '0.2.1-beta';

export type * from './protocol.js';

/* The pane facts are their own module, so the window can import them without the protocol. */
export {CHAT_MIN_PX, PANE_BOUNDS, paneWidth, panesFrom} from './panes.js';
export type {PaneSettings, PaneSide} from './panes.js';
