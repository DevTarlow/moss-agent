/**
 * The contract between the two halves of the app.
 *
 * This package is the shared protocol and nothing else. The window imports these
 * types at compile time, plus the few runtime numbers in `panes.ts`; the Rust backend
 * is what answers, and the pair of names on either side of that boundary is held
 * together by `apps/desktop/tests/renderer/contract.test.ts` rather than by the
 * compiler. The old TypeScript harness is gone from the shipping build: a rule that
 * exists only here is a rule the app does not have.
 *
 * The window has exactly two ways in. `call` asks a question and gets an answer;
 * `onEvent` subscribes to the stream a turn produces. There is no third channel
 * and no direct filesystem access from the renderer, which is what lets the
 * window stay sandboxed with no Node in it.
 */
import type {PaneSettings} from './panes.js';

/** Built-in Bot avatar colors. */
export type BotAccentColor =
  'moss' | 'sky' | 'amber' | 'rose' | 'violet' | 'teal';

/** How much a Bot may do without asking. */
export type PermissionPreset = 'read-only' | 'ask-writes' | 'workspace-auto';

/** What one turn may spend; absent fields fall back to the engine's defaults. */
export interface BudgetSettings {
  maxSteps?: number;
  maxToolCalls?: number;
  timeoutMs?: number;
}

export interface BotProfile {
  id: string;
  name: string;
  role: string;
  avatar: {
    glyph: string;
    color: BotAccentColor;
  };
  /** Specialist instructions placed below core safety rules. */
  instructions: string;
  /** User-controlled coordinator flag. */
  isMain: boolean;
  defaultSpaceId?: string;
  endpointId?: string;
  samplingMode?: string;
  permissionPreset: PermissionPreset;
  enabledPlugins: string[];
  budgets?: BudgetSettings;
  archived?: boolean;
}

export interface BotTemplate {
  id: string;
  name: string;
  role: string;
  avatar: {glyph: string; color: BotAccentColor};
  instructions: string;
  samplingMode?: string;
  permissionPreset: PermissionPreset;
  enabledPlugins: string[];
}

export interface CreateBotInput {
  id?: string;
  name: string;
  role?: string;
  avatar?: {glyph?: string; color?: BotAccentColor};
  instructions?: string;
  isMain?: boolean;
  defaultSpaceId?: string;
  endpointId?: string;
  samplingMode?: string;
  permissionPreset?: PermissionPreset;
  enabledPlugins?: string[];
  budgets?: BudgetSettings;
}

export interface UpdateBotPatch {
  name?: string;
  role?: string;
  avatar?: {glyph?: string; color?: BotAccentColor};
  instructions?: string;
  isMain?: boolean;
  /** Empty string clears the default space. */
  defaultSpaceId?: string;
  /** Empty string clears the endpoint override. */
  endpointId?: string;
  /** Empty string clears the sampling mode override. */
  samplingMode?: string;
  permissionPreset?: PermissionPreset;
  enabledPlugins?: string[];
  budgets?: BudgetSettings;
  archived?: boolean;
}

export interface ChannelBinding {
  id: string;
  /** Adapter type, e.g. 'discord'. */
  channelType: string;
  targetKind: 'bot' | 'room';
  targetId: string;
  spaceId?: string;
  /** Explicit allowlist of external user IDs paired by the person. */
  allowedSenderIds: string[];
  /** Optional restriction to specific channel/DM/thread IDs. */
  allowedChannelIds?: string[];
}

/** The live connection state a bridge adapter can report to the UI. */
export interface ChannelAdapterStatus {
  state:
    | 'starting'
    | 'connecting'
    | 'connected'
    | 'reconnecting'
    | 'stopped'
    | 'error';
  /** Consecutive reconnect attempts while not connected. */
  attempts?: number;
  /** Why it last dropped or failed, for the Settings row. */
  lastError?: string;
}

export interface ChannelAdapterInfo {
  type: string;
  label: string;
  pluginName: string;
  running: boolean;
  status?: ChannelAdapterStatus;
}

export interface CreateRoomInput {
  name: string;
  spaceId?: string;
  memberBotIds: string[];
  leadBotId?: string;
}

export interface RoomInfo {
  sessionId: string;
  title: string;
  spaceId?: string;
  memberBotIds: string[];
  leadBotId: string;
}

export interface Sampling {
  temperature?: number;
  topP?: number;
  minP?: number;
  topK?: number;
  repeatPenalty?: number;
}

export interface SamplingDefaults {
  temperature?: number;
  topP?: number;
  minP?: number;
}

export interface SamplingMode {
  /** How the mode is named to a person. */
  label: string;
  /** One line on when to choose it. */
  note: string;
  sampling: Sampling;
}

export interface ModelProfile {
  /** Stable id, so a setting can name a mode without naming a file. */
  id: string;
  /** How the model family is named to a person. */
  label: string;
  /** Lowercase fragments matched against the name the server reports. */
  match: readonly string[];
  /** When a turn runs this model, which mode it uses unless a setting says otherwise. */
  defaultMode: string;
  modes: Readonly<Record<string, SamplingMode>>;
  server: {
    /** The command, ready to paste, with the flags this model needs. */
    command: string;
    /** Why each unusual flag is there. */
    notes: readonly string[];
  };
}

export interface ModelStatus {
  url: string;
  ok: boolean;
  /** The model the server reports, when it names one. */
  model?: string;
  /** The window the server reports, or the fallback this app was given. */
  contextTokens?: number;
  /** Which of the two answered, because they can disagree. */
  contextSource?: 'server' | 'settings';
  /** Whether the loaded template can render tool calls at all. */
  tools?: boolean;
  /** What the server would sample with if a request said nothing. */
  sampling?: SamplingDefaults;
  checkedAt: string;
  error?: string;
}

/** Who can act on a setup check. */
export type SetupOwner = 'app' | 'person';

export type SetupState = 'problem' | 'warn' | 'unknown' | 'ok';

export interface SetupCheck {
  id: string;
  owner: SetupOwner;
  state: SetupState;
  /** One line, in the person's words. */
  title: string;
  /** The reason, and what it costs if left alone. */
  detail: string;
  /** The thing to change, when it is a flag or a build. */
  fix?: string;
}

export interface ReferenceServer {
  label: string;
  command: string;
  notes: readonly string[];
}

export interface SetupReport {
  checks: SetupCheck[];
  /** The profile this model matched, when it matched one. */
  profile?: ModelProfile;
  /** The mode the profile will sample as. */
  mode?: SamplingMode;
  /** What one `read_file` may return under this window. */
  readLimit: number;
  /** What to start when there is nothing to talk to. */
  start: ReferenceServer;
}

export type PluginOrigin = 'builtin' | 'user' | 'space';

export type PluginState = 'active' | 'waiting' | 'failed';

/** One OpenAI-compatible model endpoint a Bot or the default chat can use. */
export interface EndpointConfig {
  id: string;
  name: string;
  url: string;
  /** Optional model id to request; blank lets the server use its loaded model. */
  model?: string;
  /** Secret reference (`env:VAR_NAME` or `keychain:<id>`). */
  authRef?: string;
  /** Max concurrent requests to this server (1–8, default 1 for local llama.cpp). */
  maxConcurrent?: number;
  samplingMode?: string;
}

export interface SpaceSettings {
  id: string;
  /** What the pane calls it: the folder's own name, made unique among the list. */
  name: string;
  path: string;
}

export interface PluginPreference {
  enabled: boolean;
  /** Required for space-local plugins before code is ever loaded. */
  approved?: boolean;
  /** Entry-file SHA-256 the approval was granted for; a changed file needs reapproval. */
  fingerprint?: string;
  config?: Record<string, unknown>;
}

export type ThemeMode = 'system' | 'light' | 'dark';

export interface Settings {
  version: number;
  /** Where a turn is sent, normalised. */
  modelUrl: string;
  /** The folders a conversation may work in, in the order the pane draws them. */
  spaces: SpaceSettings[];
  /** Which space a new conversation lands in. */
  activeSpaceId?: string;
  /** Which of a model profile's modes a turn uses. */
  samplingMode?: string;
  /** What a turn may spend, where the person has changed it. */
  budgets?: BudgetSettings;
  /**
   * Per-plugin enablement, approval, and config. Built-ins are keyed by plugin name;
   * discovered plugins are keyed by absolute entry path so same-name plugins in
   * different Spaces stay separate.
   */
  plugins?: Record<string, PluginPreference>;
  /** Named model endpoints for multi-model / specialist-bot routing. */
  endpoints?: EndpointConfig[];
  /** Which endpoint new conversations and bots without an override use. */
  defaultEndpointId?: string;
  /** External channel pairings (e.g. Discord DMs/channels), deny-by-default. */
  channels?: ChannelBinding[];
  /** Which way the window is lit. */
  theme?: ThemeMode;
  /** The two side panes: how wide the person dragged them, and whether they are open. */
  panes?: PaneSettings;
}

export interface RestoreResult {
  ok: boolean;
  drifted?: boolean;
  message?: string;
  restored?: string[];
}

export type TurnMode = 'normal' | 'plan';

export interface TurnOutcome {
  steps: number;
  toolCalls: number;
  toolErrors: number;
  durationMs: number;
}

/** The canonical stored event log. */
export type SessionEvent =
  | {
      id: string;
      sessionId: string;
      at: string;
      type: 'session.created';
      title: string;
      spaceId?: string;
      botId?: string;
      kind?: 'direct' | 'room' | 'delegation';
      memberBotIds?: string[];
      leadBotId?: string;
      parentSessionId?: string;
      parentCallId?: string;
    }
  | {
      id: string;
      sessionId: string;
      at: string;
      type: 'summary';
      text: string;
      coversThrough: string;
      replaced?: number;
    }
  | {
      id: string;
      sessionId: string;
      at: string;
      type: 'session.renamed';
      title: string;
    }
  | {
      id: string;
      sessionId: string;
      at: string;
      type: 'session.archived';
      archived: boolean;
    }
  | {
      id: string;
      sessionId: string;
      at: string;
      turnId: string;
      type: 'user.message';
      text: string;
    }
  | {
      id: string;
      sessionId: string;
      at: string;
      turnId: string;
      type: 'user.steer';
      text: string;
    }
  | {
      id: string;
      sessionId: string;
      at: string;
      turnId: string;
      type: 'turn.started';
      agentName: string;
      botId?: string;
      mode?: 'normal' | 'plan';
    }
  | {
      id: string;
      sessionId: string;
      at: string;
      turnId: string;
      type: 'assistant.message';
      author: string;
      botId?: string;
      text: string;
      reasoning?: string;
      reasoningMs?: number;
    }
  | {
      id: string;
      sessionId: string;
      at: string;
      turnId: string;
      type: 'tool.call';
      callId: string;
      tool: string;
      args: Record<string, unknown>;
    }
  | {
      id: string;
      sessionId: string;
      at: string;
      turnId: string;
      type: 'tool.result';
      callId: string;
      tool: string;
      ok: boolean;
      result: unknown;
      synthetic?: boolean;
    }
  | {
      id: string;
      sessionId: string;
      at: string;
      turnId: string;
      type: 'approval.requested';
      callId: string;
      tool: string;
      args: Record<string, unknown>;
      hint?: string;
      preview?: GatePreview;
    }
  | {
      id: string;
      sessionId: string;
      at: string;
      turnId: string;
      type: 'approval.decided';
      callId: string;
      confirmed: boolean;
      synthetic?: boolean;
    }
  | {
      id: string;
      sessionId: string;
      at: string;
      turnId: string;
      type: 'checkpoint.created';
      checkpointId: string;
      callId: string;
      tool: string;
      paths: string[];
    }
  | {
      id: string;
      sessionId: string;
      at: string;
      type: 'checkpoint.reverted';
      checkpointId: string;
      paths: string[];
    }
  | {
      id: string;
      sessionId: string;
      at: string;
      turnId: string;
      type: 'question.requested';
      callId: string;
      question: string;
      options?: string[];
      allowFreeform?: boolean;
    }
  | {
      id: string;
      sessionId: string;
      at: string;
      turnId: string;
      type: 'question.answered';
      callId: string;
      answer: string;
      synthetic?: boolean;
    }
  | {
      id: string;
      sessionId: string;
      at: string;
      turnId: string;
      type: 'bot.handoff';
      callId: string;
      fromBotId: string;
      toBotId: string;
      toBotName: string;
      childSessionId: string;
      task: string;
      status: 'completed' | 'waiting' | 'failed';
      summary?: string;
    }
  | {
      id: string;
      sessionId: string;
      at: string;
      turnId: string;
      type: 'turn.completed';
      outcome?: TurnOutcome;
    }
  | {
      id: string;
      sessionId: string;
      at: string;
      turnId: string;
      type: 'turn.failed';
      code?: string;
      message: string;
      outcome?: TurnOutcome;
    }
  | {
      id: string;
      sessionId: string;
      at: string;
      turnId: string;
      type: 'turn.aborted';
      outcome?: TurnOutcome;
    };

export type SessionEventType = SessionEvent['type'];
export type ApprovalRequested = Extract<
  SessionEvent,
  {type: 'approval.requested'}
>;
export type QuestionRequested = Extract<
  SessionEvent,
  {type: 'question.requested'}
>;
export type SummaryEvent = Extract<SessionEvent, {type: 'summary'}>;

/** One plugin row as Settings lists it. */
export interface PluginSummary {
  name: string;
  /** Stable preference key: built-in name, or absolute entry path for discovered plugins. */
  key: string;
  /** Absolute entry file for user/space plugins, shown so same-name plugins stay distinct. */
  path?: string;
  version?: string;
  description?: string;
  origin: PluginOrigin;
  enabled: boolean;
  approved: boolean;
  /** Previously approved, but the entry file's content hash changed since then. */
  modified: boolean;
  requiresApproval: boolean;
  state: PluginState | 'disabled';
  tools: string[];
  error?: string;
}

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
  /** The one-time takeover of a previous install, when this launch did anything. */
  adoption?: AdoptionReport;
}

/** What the one-time takeover of a previous install did, for the window's notice. */
export type AdoptionReport =
  | {kind: 'copied'; from: string; entries: string[]}
  | {kind: 'left'; reason: string};

/** One conversation, as the rail lists it. */
export interface SessionSummary {
  id: string;
  title: string;
  /**
   * The space this conversation works in, recorded when it was created.
   *
   * Absent for a conversation written before spaces existed, which is why the rail
   * has a group for those rather than a rule that guesses which folder they meant.
   */
  spaceId?: string;
  /** Specialist Bot id recorded on `session.created` (defaults to 'moss'). */
  botId?: string;
  /** Conversation kind: direct bot chat, multi-bot Team Room, or delegated subtask. */
  kind?: 'direct' | 'room' | 'delegation';
  memberBotIds?: string[];
  leadBotId?: string;
  messageCount: number;
  updatedAt: string;
  /**
   * True when the person has put this conversation away without deleting it.
   *
   * The file is still there and still readable; the rail moves the row into its
   * archived group. A conversation comes back by appending the opposite fact, which is
   * why the answer is a boolean rather than an absence.
   */
  archived: boolean;
  /**
   * True while a turn is running in this conversation.
   *
   * Set by the main process, which is the only thing that knows: `list()` reads files and
   * a running turn is not in a file. Without it a turn in a conversation you are not
   * looking at is completely invisible, because the event stream is filtered to the
   * conversation on screen.
   */
  running: boolean;
  /**
   * How many calls are waiting for the person's answer right now.
   *
   * Read from the newest turn's `approval.requested` lines that have no decision and no
   * result. A card in another conversation is a turn standing still, and the rail saying
   * nothing about it is how a person leaves the app waiting on a question they never saw.
   */
  waiting: number;
  /**
   * How the newest finished turn ended, when it ended badly.
   *
   * Absent when it completed, or when no turn has ended yet. Only the bad endings are
   * carried: a conversation that worked is the default and needs no mark.
   */
  lastTurn?: 'failed' | 'aborted';
  /**
   * Why this conversation cannot be read, when it cannot.
   *
   * It is listed anyway. A file that fails to parse is the one conversation a person
   * most needs to see — half their history, with a line number — and a rail that
   * skipped it would leave them with a conversation that vanished and nothing to open
   * that would explain why.
   */
  problem?: string;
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
  pendingQuestions?: QuestionRequested[];
  running: boolean;
  /** True when the newest turn was interrupted by an unclean exit and is not running. */
  interrupted?: boolean;
}

/** One folder the file tools may work in, as the pane lists it. */
export interface SpaceSummary {
  id: string;
  name: string;
  path: string;
  /**
   * False when the folder has gone since it was added.
   *
   * A drive that was unmounted, a folder that was moved: the row stays, because a
   * list that silently forgets a project is a list nobody can reason about, and
   * the row says what is wrong with it.
   */
  exists: boolean;
  /** Why it could not be read, when it could not. */
  problem?: string;
}

/**
 * Every space, and which one a new conversation lands in.
 *
 * The selected id is answered rather than derived in the window, so the rule that
 * it always names a space in the list is enforced in one place — the document.
 */
export interface SpacesInfo {
  spaces: SpaceSummary[];
  /** The first space when nothing has been chosen, so the composer always has one. */
  activeId?: string;
}

/**
 * One folder's contents, read on demand.
 *
 * A directory at a time rather than the whole tree: a project folder can hold tens
 * of thousands of files, and a listing that recursed would be a 40-second stall on
 * a pane that is meant to answer in one.
 */
export interface SpaceTree {
  /** The folder that was read, absolute. */
  path: string;
  entries: Array<{
    name: string;
    /** Whether the pane may expand it, which is not the same as whether it is a folder. */
    dir: boolean;
    /** A symlink, drawn as one because it may point somewhere the tools cannot go. */
    link: boolean;
  }>;
  /** Entries that were there and were not sent, so a cut listing can say so. */
  more?: number;
  problem?: string;
}

/** One full-text hit across stored conversation logs. */
export interface SessionSearchHit {
  sessionId: string;
  title: string;
  spaceId?: string;
  botId?: string;
  snippet: string;
  at: string;
}

/** Capped, read-only preview of a file inside a Space. */
export interface FilePreview {
  /** Relative path inside the Space. */
  path: string;
  text: string;
  bytes: number;
  truncated: boolean;
  binary?: boolean;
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
  /**
   * Opens a public address in the desktop's own browser.
   *
   * A link in an answer is a page to read beside the conversation, never a place for this
   * window to go: the window is the app. The scheme is decided in the main process, which
   * accepts `http` and `https` and nothing else, because a scheme is a program the
   * operating system may run and an answer is other people's text.
   */
  'app.openExternal': {
    params: {url: string};
    result: {ok: boolean; message?: string};
  };
  'sessions.list': {params: undefined; result: SessionSummary[]};
  'sessions.get': {params: {sessionId: string}; result: SessionTranscript};
  /**
   * The three verbs a conversation has besides being talked to.
   *
   * Each answers with the whole list rather than the one row it changed: a caller that
   * patched its own copy would be a second rule about what the rail contains, and the
   * copy that drifts is the one nobody reads.
   */
  'sessions.rename': {
    params: {sessionId: string; title: string};
    result: SessionSummary[];
  };
  /** Hides a conversation from the rail, or brings it back. */
  'sessions.archive': {
    params: {sessionId: string; archived: boolean};
    result: SessionSummary[];
  };
  /** Deletes the conversation's file, after a confirmation that names it. */
  'sessions.remove': {params: {sessionId: string}; result: SessionSummary[]};
  /** Full-text search across conversation titles and messages. */
  'sessions.search': {
    params: {query: string; limit?: number};
    result: SessionSearchHit[];
  };
  /** Answers with the conversation's id, so a first message can navigate to it. */
  'turn.start': {
    params: {
      sessionId?: string;
      text: string;
      spaceId?: string;
      botId?: string;
      mode?: TurnMode;
    };
    result: {sessionId: string};
  };
  /** Answers a pending `ask_user` question card and resumes the turn. */
  'turn.answerQuestion': {
    params: {sessionId: string; callId: string; answer: string};
    result: undefined;
  };
  /** Sends a mid-turn follow-up redirect to a running turn without stopping it. */
  'turn.steer': {
    params: {sessionId: string; text: string};
    result: boolean;
  };
  /** Closes an interrupted turn left open by an unexpected shutdown. */
  'turn.dismissInterrupted': {
    params: {sessionId: string};
    result: SessionTranscript;
  };
  'turn.approve': {
    params: {sessionId: string; callId: string; confirmed: boolean};
    result: undefined;
  };
  'turn.abort': {params: {sessionId: string}; result: boolean};
  /** Restores files from a pre-mutation checkpoint created by a tool call. */
  'checkpoints.undo': {
    params: {sessionId: string; checkpointId: string; force?: boolean};
    result: RestoreResult;
  };
  /** What the model server says about itself, read when asked. */
  'model.status': {params: undefined; result: ModelStatus};
  /** Saves a new address, then reports what it finds there. */
  'model.set': {params: {url: string}; result: ModelStatus};
  /**
   * The server as a diagnosis: what is wrong, and whether the app or the person
   * fixes it. Computed in the main process, beside the values it describes.
   */
  'model.setup': {params: undefined; result: SetupReport};
  /** Every space, with which one a new conversation would land in. */
  'spaces.list': {params: undefined; result: SpacesInfo};
  /** Opens the folder picker, adds what was picked, and answers with the list. */
  'spaces.add': {params: undefined; result: SpacesInfo};
  /** Forgets a folder. Nothing on disk is removed. */
  'spaces.remove': {params: {spaceId: string}; result: SpacesInfo};
  /** Chooses the space a new conversation lands in. */
  'spaces.select': {params: {spaceId: string}; result: SpacesInfo};
  /** Renames a folder in the rail. The path, the id and the files are untouched. */
  'spaces.rename': {
    params: {spaceId: string; name: string};
    result: SpacesInfo;
  };
  /** Moves a space to a position in the list, which is the rail's order. */
  'spaces.move': {
    params: {spaceId: string; toIndex: number};
    result: SpacesInfo;
  };
  /** Shows the folder in the desktop's file manager. */
  'spaces.reveal': {params: {spaceId: string}; result: undefined};
  /**
   * One folder's contents, for the tree.
   *
   * `path` is relative to the space, and is resolved inside it — the pane is a
   * read of a folder the person chose, not a way to browse the machine.
   */
  'spaces.tree': {
    params: {spaceId: string; path?: string};
    result: SpaceTree;
  };
  /** Capped, read-only preview of one file inside a Space, confined via resolveInsideWorkspace. */
  'spaces.readPreview': {
    params: {spaceId: string; path: string};
    result: FilePreview;
  };
  /** The settings document as it stands, for the one settings screen. */
  'settings.get': {params: undefined; result: Settings};
  /**
   * Writes a change and answers with the whole document.
   *
   * A patch rather than a document, so the window cannot save a field it never
   * loaded — a stale form overwriting a newer value is exactly the failure the
   * refusal on a newer file exists to prevent. The spaces are not in the patch:
   * a list is changed by adding to it or removing from it, and both of those are
   * their own call above.
   */
  'settings.save': {
    params: {
      modelUrl?: string;
      samplingMode?: string;
      budgets?: BudgetSettings;
      /** Light, dark, or `system`, which follows the desktop. */
      theme?: ThemeMode;
      /** The two side panes, as a whole block: a reset width is one that is gone. */
      panes?: PaneSettings;
    };
    result: Settings;
  };
  /** The memory file, and where it lives. */
  'memory.get': {params: undefined; result: {text: string; path: string}};
  /** Replaces it. Answers with what was stored. */
  'memory.set': {params: {text: string}; result: {text: string}};
  /** Lists built-in, user, and space-local plugins with live mount state. */
  'plugins.list': {
    params: undefined;
    result: {plugins: PluginSummary[]; pluginsDir: string};
  };
  /** Enables or disables a plugin live (unwinding its effects cleanly). */
  'plugins.setEnabled': {
    params: {
      name: string;
      /** Preference key from PluginSummary; required to address one of two same-name plugins. */
      key?: string;
      enabled: boolean;
      approve?: boolean;
      config?: Record<string, unknown>;
    };
    result: {plugins: PluginSummary[]; pluginsDir: string};
  };
  /** Re-scans plugin folders and reloads active plugins. */
  'plugins.reload': {
    params: undefined;
    result: {plugins: PluginSummary[]; pluginsDir: string};
  };
  /** Lists paired external channel bindings and registered channel adapter statuses. */
  'channels.list': {
    params: undefined;
    result: {
      bindings: ChannelBinding[];
      adapters: ChannelAdapterInfo[];
      discordTokenSaved: boolean;
    };
  };
  /** Saves channel pairings (and optional Discord Bot token into OS keychain) and reconciles adapters. */
  'channels.save': {
    params: {bindings: ChannelBinding[]; discordToken?: string};
    result: {
      bindings: ChannelBinding[];
      adapters: ChannelAdapterInfo[];
      discordTokenSaved: boolean;
    };
  };
  /** Adds or updates a named model endpoint; optional raw apiKey is stored encrypted in OS keychain. */
  'endpoints.upsert': {
    params: {
      id?: string;
      name: string;
      url: string;
      model?: string;
      authRef?: string;
      apiKey?: string;
      maxConcurrent?: number;
      samplingMode?: string;
    };
    result: Settings;
  };
  /** Removes a named model endpoint (and any keychain secret tied to it). */
  'endpoints.remove': {params: {id: string}; result: Settings};
  /** Sets the default model endpoint and probes it. */
  'endpoints.setDefault': {
    params: {id: string};
    result: {settings: Settings; status: ModelStatus};
  };
  /** Probes a specific named endpoint. */
  'endpoints.test': {params: {id: string}; result: ModelStatus};
  /** Lists all configured Bots plus starter templates. */
  'bots.list': {
    params: undefined;
    result: {bots: BotProfile[]; templates: readonly BotTemplate[]};
  };
  /** Creates a new specialist Bot. */
  'bots.create': {params: CreateBotInput; result: BotProfile};
  /** Updates a Bot's instructions, role, permissions, model endpoint, or plugins. */
  'bots.update': {
    params: {botId: string; patch: UpdateBotPatch};
    result: BotProfile;
  };
  /** Deletes a custom Bot (refuses deleting the default Moss bot). */
  'bots.remove': {params: {botId: string}; result: BotProfile[]};
  /** Reads a Bot's private white-box Markdown memory. */
  'bots.memoryGet': {
    params: {botId: string};
    result: {text: string; path: string};
  };
  /** Replaces a Bot's private Markdown memory. */
  'bots.memorySet': {
    params: {botId: string; text: string};
    result: {text: string};
  };
  /** Creates a multi-bot Team Room bound to an optional Space. */
  'rooms.create': {params: CreateRoomInput; result: RoomInfo};
  /** Reads shared white-box memory for a Team Room. */
  'rooms.memoryGet': {
    params: {sessionId: string};
    result: {text: string; path: string};
  };
  /** Updates shared white-box memory for a Team Room. */
  'rooms.memorySet': {
    params: {sessionId: string; text: string};
    result: {text: string};
  };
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
  /*
   * A keyboard shortcut, sent from the application menu rather than handled in the
   * window. The menu is where a shortcut is discoverable, and the menu cannot reach into
   * React — so it says what was asked for and the window decides what that means, in the
   * one place that already knows which folder a new conversation lands in.
   */
  | {
      type: 'app.command';
      command: 'new-conversation' | 'find-conversation' | 'command-palette';
    }
  | {type: 'session.changed'; sessionId: string}
  /*
   * The conversation a new message created, sent before that turn's first event.
   *
   * `turn.start` answers when the turn is *over*, so a window that waited for it drew
   * the first exchange of every new conversation all at once, a moment after it
   * finished — the header still saying "New conversation" and the transcript still
   * saying nothing had been said while the answer streamed to a conversation nothing
   * was looking at.
   */
  | {type: 'session.opened'; sessionId: string}
  | {
      type: 'turn.delta';
      sessionId: string;
      channel: 'text' | 'reasoning';
      text: string;
    }
  | {type: 'turn.event'; sessionId: string; event: SessionEvent};

/** What a bridge over those two channels has to look like. */
export interface AgentBridge {
  call<M extends AgentCallMethod>(
    method: M,
    params: AgentCallParams<M>,
  ): Promise<AgentCallResult<M>>;
  /** Subscribes to the event stream and returns the unsubscribe function. */
  onEvent(listener: (event: AgentUiEvent) => void): () => void;
}
