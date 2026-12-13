/**
 * The harness.
 *
 * Everything under here is Electron-free on purpose: the turn machine, the model
 * client and the tools have to run under a test with no window, and a package
 * that imports `electron` is a package that cannot. The app is the part that
 * owns a window, and it depends on this, never the other way round.
 */

/** Changes when the contract between a turn and the model changes. */
export const CORE_VERSION = '0.2.0';

export {
  DEFAULT_MODEL_URL,
  EndpointError,
  endpointOrigin,
  normaliseEndpoint,
} from './endpoint.js';
export type {
  AgentBridge,
  AgentCallMap,
  AgentCallMethod,
  AgentCallParams,
  AgentCallResult,
  AgentUiEvent,
  AppInfo,
  SessionSummary,
} from './protocol.js';
