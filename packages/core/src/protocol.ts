/**
 * The contract between the three halves of the app.
 *
 * It lives in the core rather than in a package of its own because all three
 * readers already depend on the core: the main process calls into it, the preload
 * bridge types itself from it, and the window imports its types only.
 *
 * The window has exactly two ways in. `call` asks a question and gets an answer;
 * `onEvent` subscribes to the stream a turn produces. There is no third channel
 * and no direct filesystem access from the renderer, which is what lets the
 * window stay sandboxed with no Node in it.
 */
import type {SessionEvent} from './events.js';
import type {ModelStatus} from './model/probe.js';
import type {SetupReport} from './model/setup.js';
import type {BudgetSettings, Settings} from './settings.js';

/** What the window shows about the install it is talking to. */
export interface AppInfo {
  name: string;
  version: string;
  coreVersion: string;
  /** The endpoint a turn will be sent to, already normalised. */
  modelUrl: string;
  /** Where conversations and settings live. Named so a bug report can say so. */
  dataDir: string;
  /** True while the driver behind a turn is the scripted one. */
  scripted: boolean;
}

/** One conversation, as the rail lists it. */
export interface SessionSummary {
  id: string;
  title: string;
  messageCount: number;
  updatedAt: string;
}

/**
 * The two sides of a change, and what they cost.
 *
 * The window draws these as blocks with their labels above them; it decides nothing
 * about what they mean. Built by `describeGate` from the call's arguments, plus a
 * capped read of what is there now, so a person approving a change can see it — a
 * file name and a verb is not something anybody can agree to.
 */
export interface GatePreview {
  beforeLabel?: string;
  before?: string;
  afterLabel?: string;
  after?: string;
  /** Bytes, lines, or both, as a sentence a person can weigh. */
  note?: string;
}

/** A call waiting for the person's answer. */
export interface PendingGate {
  callId: string;
  tool: string;
  args: Record<string, unknown>;
  hint?: string;
  preview?: GatePreview;
}

/**
 * A conversation as the window draws it.
 *
 * The events are the log itself rather than a projection of it. A window that
 * draws a second shape has to be kept in step with the first, and the last build
 * needed 275 lines of projection to do it; drawing the log means the transcript
 * cannot disagree with the file it came from.
 */
export interface SessionTranscript {
  sessionId: string;
  events: SessionEvent[];
  pendingGates: PendingGate[];
  running: boolean;
}

/** The folder the file tools are confined to, and what is in it. */
export interface SpaceInfo {
  /** Absent until the person chooses one. */
  root?: string;
  /** The top level only; the transcript is where depth belongs. */
  entries: Array<{name: string; dir: boolean}>;
  /** True when the folder could not be read, with the reason. */
  problem?: string;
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
  'sessions.get': {params: {sessionId: string}; result: SessionTranscript};
  /** Answers with the conversation's id, so a first message can navigate to it. */
  'turn.start': {
    params: {sessionId?: string; text: string};
    result: {sessionId: string};
  };
  'turn.approve': {
    params: {sessionId: string; callId: string; confirmed: boolean};
    result: undefined;
  };
  'turn.abort': {params: {sessionId: string}; result: boolean};
  /** What the model server says about itself, read when asked. */
  'model.status': {params: undefined; result: ModelStatus};
  /** Saves a new address, then reports what it finds there. */
  'model.set': {params: {url: string}; result: ModelStatus};
  /**
   * The server as a diagnosis: what is wrong, and whether the app or the person
   * fixes it. Computed in the main process, beside the values it describes.
   */
  'model.setup': {params: undefined; result: SetupReport};
  'space.info': {params: undefined; result: SpaceInfo};
  /** The settings document as it stands, for the one settings screen. */
  'settings.get': {params: undefined; result: Settings};
  /**
   * Writes a change and answers with the whole document.
   *
   * A patch rather than a document, so the window cannot save a field it never
   * loaded — a stale form overwriting a newer value is exactly the failure the
   * refusal on a newer file exists to prevent.
   */
  'settings.save': {
    params: {
      modelUrl?: string;
      spaceRoot?: string;
      samplingMode?: string;
      budgets?: BudgetSettings;
    };
    result: Settings;
  };
  /** The memory file, and where it lives. */
  'memory.get': {params: undefined; result: {text: string; path: string}};
  /** Replaces it. Answers with what was stored. */
  'memory.set': {params: {text: string}; result: {text: string}};
  /** Opens the folder picker; answers with the folder as it stands afterwards. */
  'space.choose': {params: undefined; result: SpaceInfo};
}

export type AgentCallMethod = keyof AgentCallMap;
export type AgentCallParams<M extends AgentCallMethod> =
  AgentCallMap[M]['params'];
export type AgentCallResult<M extends AgentCallMethod> =
  AgentCallMap[M]['result'];

/**
 * What the main process pushes to the window.
 *
 * `turn.event` carries a stored event, and `turn.delta` carries text that is not
 * stored yet. The window appends the one and streams the other, and when the
 * stored message arrives the streamed copy is thrown away — so a reply that never
 * reached the log cannot be left on screen.
 */
export type AgentUiEvent =
  | {type: 'app.status'; text: string}
  | {type: 'session.changed'; sessionId: string}
  | {
      type: 'turn.delta';
      sessionId: string;
      channel: 'text' | 'reasoning';
      text: string;
    }
  | {type: 'turn.event'; sessionId: string; event: SessionEvent};

/** The object the preload exposes as `window.moss`. */
export interface AgentBridge {
  call<M extends AgentCallMethod>(
    method: M,
    params: AgentCallParams<M>,
  ): Promise<AgentCallResult<M>>;
  /** Subscribes to the event stream and returns the unsubscribe function. */
  onEvent(listener: (event: AgentUiEvent) => void): () => void;
}
