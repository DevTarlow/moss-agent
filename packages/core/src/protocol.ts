/**
 * The contract between the three halves of the app.
 *
 * It lives in the core rather than in a package of its own because all three
 * readers already depend on the core: the main process calls into it, the
 * preload bridge types itself from it, and the window imports its types only.
 * A separate protocol package was a fourth project to keep in build order for
 * two files of type aliases.
 *
 * The window has exactly two ways in. `call` asks a question and gets an
 * answer; `onEvent` subscribes to the stream a turn produces. There is no
 * third channel and no direct filesystem access from the renderer, which is
 * what lets the window stay sandboxed with no Node in it.
 */

/** What the window shows about the install it is talking to. */
export interface AppInfo {
  name: string;
  version: string;
  coreVersion: string;
  /** The endpoint a turn will be sent to, already normalised. */
  modelUrl: string;
  /** Where conversations and settings live. Named so a bug report can say so. */
  dataDir: string;
}

/** One conversation, as the rail lists it. */
export interface SessionSummary {
  id: string;
  title: string;
  messageCount: number;
  updatedAt: string;
}

/**
 * Every call the window may make, with the parameters and the answer.
 *
 * A map rather than a switch so the bridge can infer both ends: adding a method
 * here is what makes it callable, and a caller that forgets the parameters is a
 * type error rather than an `undefined` at the far end.
 */
export interface AgentCallMap {
  'app.info': {params: undefined; result: AppInfo};
  'sessions.list': {params: undefined; result: SessionSummary[]};
}

export type AgentCallMethod = keyof AgentCallMap;
export type AgentCallParams<M extends AgentCallMethod> =
  AgentCallMap[M]['params'];
export type AgentCallResult<M extends AgentCallMethod> =
  AgentCallMap[M]['result'];

/**
 * What the main process pushes to the window.
 *
 * Deliberately small to start with: everything a turn produces is added here as
 * the turn machine grows, and nothing is added that the window does not draw.
 */
export type AgentUiEvent =
  | {type: 'app.status'; text: string}
  | {type: 'session.changed'; sessionId: string};

/** The object the preload exposes as `window.moss`. */
export interface AgentBridge {
  call<M extends AgentCallMethod>(
    method: M,
    params: AgentCallParams<M>,
  ): Promise<AgentCallResult<M>>;
  /** Subscribes to the event stream and returns the unsubscribe function. */
  onEvent(listener: (event: AgentUiEvent) => void): () => void;
}
