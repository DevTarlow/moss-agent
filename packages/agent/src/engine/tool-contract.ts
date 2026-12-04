/**
 * The v2 tool contract.
 *
 * A tool is data: a name, a description, a zod schema, whether it needs a Space
 * or a service, and a function that returns an outcome. It does not know about
 * ADK or about confirmation calls. The engine's ADK adapter wraps these into the
 * framework's tools; a test can call one directly.
 *
 * The outcome is explicit rather than a thrown error because a tool failure is
 * something the model has to see and reason about, not something that ends the
 * turn. `ok: false` is a result the model can act on.
 */
import type {ZodObject, ZodRawShape} from 'zod';

import type {
  CheckpointAction,
  ComputerActionInput,
  ComputerActionResult,
  ComputerCapture,
  ComputerStatus,
} from '@marimo/protocol';

import type {GateRule} from '../harness/spec.js';
import type {MemoryLike} from '../memory/memory-store.js';
import type {LearningToolService} from './learning-tools.js';
import type {JobService} from '../tools/job-tools.js';
import type {RecallLookup} from '../tools/recall-tools.js';
import type {WebSearchProvider} from '../tools/web-search-tool.js';
import type {ImageGenerationProvider} from '../tools/image-tool.js';


export type ToolOutcome =
  {ok: true; result: unknown} | {ok: false; result: string};

export interface SkillSummary {
  name: string;
  description: string;
}

export interface SkillLoad {
  skill?: {name: string; description: string; instructions: string};
  names: string[];
}

export interface SkillSaveInput {
  name: string;
  description: string;
  instructions: string;
}

/** The granted-skill surface a tool may use, bound to one profile by the caller. */
export interface SkillToolService {
  load(name: string): Promise<SkillLoad>;
  save(input: SkillSaveInput): Promise<{name: string; updated: boolean}>;
}

export interface DelegationRequest {
  agent: string;
  task: string;
}

export interface DelegationResult {
  ok: boolean;
  result: string;
}

/** What one file tool is about to do, so a copy can be taken first. */
export interface CheckpointRequest {
  action: CheckpointAction;
  /** The file the tool will change, relative to the Space. */
  path: string;
  /** Where a move or rename puts it, relative to the Space. */
  to?: string;
  /** What a write is about to store, for the state undo must find. */
  content?: string;
}

/**
 * The narrow seam a file tool uses to be undoable.
 *
 * A tool does not know where checkpoints live, what a manifest is or when one
 * is pruned; it asks for a copy before it mutates and carries on. A refusal here
 * is not a tool failure — the store swallows its own errors — because losing an
 * undo is smaller than losing the write the person approved.
 */
export interface CheckpointWriter {
  capture(request: CheckpointRequest): Promise<void>;
  /** A command ran: its file changes cannot be seen, and the undo must say so. */
  noteCommand(command: string): Promise<void>;
}

/**
 * What a computer tool may ask the desktop for.
 *
 * The driver is injected rather than imported: screen capture belongs to the
 * main process, and the headless runner has no window to capture. A turn built
 * without this seam has no computer tools at all, which is the same rule a job
 * without a job service follows.
 */
export interface ComputerService {
  capture(request: {
    sessionId: string;
    turnId: string;
  }): Promise<ComputerCapture>;
  act(
    request: ComputerActionInput & {
      sessionId: string;
      signal: AbortSignal;
    },
  ): Promise<ComputerActionResult>;
  status(): Promise<ComputerStatus>;
}

export interface ToolContext {
  workspaceRoot: string;
  signal: AbortSignal;
  /** Present only when this turn has a memory store. */
  memory?: MemoryLike;
  /** Present only when this profile may load and save skills. */
  skills?: SkillToolService;
  /** Present only when this runtime can reach another bot. */
  delegate?: (request: DelegationRequest) => Promise<DelegationResult>;
  /** Present only when this runtime can start a task in its own chat. */
  delegateTask?: (request: DelegationRequest) => Promise<DelegationResult>;
  /** Present only when recall is switched on and has a corpus. */
  recall?: RecallLookup;
  /** Present only when this runtime can schedule jobs. */
  jobs?: JobService;
  /** Present only when this runtime has a learning inbox to record into. */
  learning?: LearningToolService;
  /** Present only when this install has a search provider. */
  webSearch?: WebSearchProvider;
  /** Whether http_fetch may reach loopback and private hosts. */
  allowPrivateNetworkFetch?: boolean;
  /** The conversation this turn belongs to, for a job that reports back. */
  sessionId?: string;
  /** The agent the turn answers for. */
  profileId?: string;
  /** The turn this call belongs to, for a checkpoint keyed per turn. */
  turnId?: string;
  /** Present when this turn's file changes can be undone. */
  checkpoint?: CheckpointWriter;
  /** Present only when this install may use the computer at all. */
  computer?: ComputerService;
  /** The app's own browser, when this turn has one. */
  browser?: BrowserPort;
  /** The desktop's accessibility tree, when this machine has one. */
  a11y?: A11yPort;
  /**
   * The picture maker, when the install has an `image` capability row.
   *
   * Absent means no `generate_image` at all: a tool that is present and
   * always answers "No picture maker is set up" is the failure the
   * capability rows exist to avoid.
   */
  image?: ImageGenerationProvider;
}

export interface ToolDefinition<Args = unknown> {
  name: string;
  description: string;
  parameters: ZodObject<ZodRawShape>;
  /** Absent means `never`; the harness's policy is consulted by the adapter. */
  gate?: GateRule;
  /** A tool that cannot work without a Space is not offered without one. */
  requiresWorkspace?: boolean;
  /** A tool that needs memory is absent when the turn has no store. */
  requiresMemory?: boolean;
  /** A tool that needs skills is absent when the profile has no library. */
  requiresSkills?: boolean;
  /** A tool that needs another bot is absent when delegation is unavailable. */
  requiresDelegate?: boolean;
  /** A tool that needs a task conversation is absent when tasks are unavailable. */
  requiresTask?: boolean;
  /** A tool that needs recall is absent when the index is not available. */
  requiresRecall?: boolean;
  /** A tool that needs scheduling is absent when no job service is present. */
  requiresJobs?: boolean;
  /** A tool that needs a learning inbox is absent when there is none. */
  requiresLearning?: boolean;
  /** A tool that needs web search is absent when no provider is present. */
  requiresWebSearch?: boolean;
  /** A tool that drives the app's own browser is absent without one. */
  requiresBrowser?: boolean;
  /** A tool that reads the accessibility tree is absent without one. */
  requiresA11y?: boolean;
  /** A tool that draws a picture is absent without a picture maker. */
  requiresImage?: boolean;
  /** A tool that needs the desktop is absent without a computer service. */
  requiresComputer?: boolean;
  execute(args: Args, context: ToolContext): Promise<ToolOutcome>;
}

/** What one browser action is, as the tool asks for it. */
export type BrowserCommand =
  | {kind: 'open'; url: string}
  | {kind: 'read'}
  | {kind: 'click'; target: string; by: 'selector' | 'text'}
  | {
      kind: 'type';
      target: string;
      text: string;
      enter: boolean;
      by: 'selector' | 'text';
    }
  | {kind: 'press'; key: string}
  | {kind: 'back'}
  | {kind: 'close'};

export interface BrowserAnswer {
  ok: boolean;
  text: string;
}

/** One readable node of a desktop's accessibility tree. */
export interface A11yNode {
  role: string;
  name: string;
  path: string;
  children: A11yNode[];
}

/** What a tree read answered: the apps, or the sentence saying why not. */
export type A11yRead =
  | {ok: true; apps: A11yNode[]; truncated: boolean}
  | {ok: false; text: string};

/** The desktop's accessibility tree, as a tool sees it. */
export interface A11yPort {
  read(): Promise<A11yRead>;
  click(target: {path?: string; name?: string}): Promise<{
    ok: boolean;
    text: string;
  }>;
}

/** The app's own browser, as a tool sees it. */
export interface BrowserPort {
  act(command: BrowserCommand): Promise<BrowserAnswer>;
}

export type AnyToolDefinition = ToolDefinition<Record<string, unknown>>;

export function outcome(ok: true, result: unknown): ToolOutcome;
export function outcome(ok: false, result: string): ToolOutcome;
export function outcome(ok: boolean, result: unknown): ToolOutcome;
export function outcome(ok: boolean, result: unknown): ToolOutcome {
  return ok
    ? {ok: true, result}
    : {ok: false, result: typeof result === 'string' ? result : String(result)};
}

/** A sentence a model can read, never a stack trace. */
export function describeToolError(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}
