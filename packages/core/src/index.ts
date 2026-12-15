/**
 * The harness.
 *
 * Everything under here is Electron-free on purpose: the turn machine, the model
 * client and the tools have to run under a test with no window, and a package
 * that imports `electron` is a package that cannot. The app is the part that owns
 * a window, and it depends on this, never the other way round.
 */

/** Changes when the contract between a turn and the model changes. */
export const CORE_VERSION = '0.2.0';

export {
  DEFAULT_MODEL_URL,
  EndpointError,
  endpointOrigin,
  normaliseEndpoint,
} from './endpoint.js';

export {
  botOf,
  decisionsIn,
  interruptedTurnIn,
  newestTurnEvents,
  newestTurnId,
  parseSessionEvent,
  pendingGatesIn,
  pendingQuestionsIn,
  roundDecided,
  sessionEventSchema,
  spaceOf,
  turnIdOf,
  turnModeOf,
  unansweredCallsIn,
} from './events.js';
export type {
  ApprovalRequested,
  QuestionRequested,
  SessionEvent,
  SessionEventType,
  TurnMode,
  TurnOutcome,
} from './events.js';

export {
  AGENT_NAME,
  DEFAULT_BUDGETS,
  GateNotFoundError,
  TurnBusyError,
  TurnEngine,
} from './engine.js';
export type {Budgets, EngineUpdate, TurnEngineOptions} from './engine.js';

export type {
  DriverEvent,
  DriverRecover,
  DriverResume,
  DriverRun,
  GateDecision,
  QuestionAnswer,
  TurnDriver,
} from './driver.js';

export {
  BOT_ACCENT_COLORS,
  BOT_TEMPLATES,
  DEFAULT_BOT_ID,
  DEFAULT_MOSS_BOT,
} from './bots/presets.js';
export type {
  BotAccentColor,
  BotProfile,
  BotTemplate,
} from './bots/presets.js';
export {
  BotStore,
  BotStoreError,
  MAX_BOT_INSTRUCTIONS_CHARS,
  isBotId,
} from './bots/store.js';
export type {CreateBotInput, UpdateBotPatch} from './bots/store.js';
export {ASK_USER_TOOL_NAME, askUserTool} from './tools/ask-user.js';
export {
  PROPOSE_SKILL_TOOL_NAME,
  formatSkillDocument,
  proposeSkillTool,
  slugifySkillName,
} from './tools/skill-capture.js';
export {
  BotInboxStore,
  MAX_INBOX_NOTES,
  MAX_NOTE_CHARS,
} from './team/inbox.js';
export type {BotNote} from './team/inbox.js';
export {
  MAX_DELEGATION_DEPTH,
  MAX_ROOM_HOPS,
  TeamOrchestrator,
  mentionsIn,
} from './team/orchestrator.js';
export type {
  CreateRoomInput,
  DelegationInput,
  DelegationResult,
  RoomInfo,
} from './team/orchestrator.js';
export {TEAM_PLUGIN_NAME, teamPlugin} from './plugins/builtin/team-plugin.js';
export {
  SHELL_PLUGIN_NAME,
  runShellCommand,
  sanitizeShellEnv,
  shellPlugin,
} from './plugins/builtin/shell-plugin.js';
export type {ShellRunResult} from './plugins/builtin/shell-plugin.js';
export {
  WEB_PLUGIN_NAME,
  assertSafePublicUrl,
  htmlToReadableText,
  isPrivateOrReservedIp,
  webPlugin,
} from './plugins/builtin/web-plugin.js';
export type {WebPluginConfig} from './plugins/builtin/web-plugin.js';
export {
  MCP_PLUGIN_NAME,
  createHttpMcpTransport,
  createStdioMcpTransport,
  mcpPlugin,
} from './plugins/builtin/mcp-plugin.js';
export type {
  McpPluginConfig,
  McpServerConfig,
  McpSummaryService,
  McpToolDescriptor,
  McpTransport,
  SecretResolverService,
} from './plugins/builtin/mcp-plugin.js';
export {
  SCHEDULES_PLUGIN_NAME,
  matchesCron,
  schedulesPlugin,
} from './plugins/builtin/schedules-plugin.js';
export type {
  ScheduleRunInput,
  ScheduleRunner,
  ScheduledTaskConfig,
  SchedulesPluginConfig,
  SchedulesService,
} from './plugins/builtin/schedules-plugin.js';
export {
  DISCORD_PLUGIN_NAME,
  chunkDiscordMessage,
  createDiscordAdapter,
  discordPlugin,
} from './plugins/builtin/discord-plugin.js';
export type {
  DiscordPluginConfig,
  DiscordSocketLike,
} from './plugins/builtin/discord-plugin.js';

export {createScriptedDriver} from './scripted-driver.js';

export {FileSessionStore, SessionLogError, isSessionId} from './store.js';

export {
  DEFAULT_SETTINGS,
  SETTINGS_VERSION,
  SettingsError,
  SettingsStore,
  endpointIn,
  spaceIdFor,
  themeFrom,
  workspaceIn,
} from './settings.js';
export type {
  BudgetSettings,
  EndpointConfig,
  PluginPreference,
  Settings,
  SpaceSettings,
  ThemeMode,
} from './settings.js';

/* The pane facts are their own module, so the window can import them without the harness. */
export {CHAT_MIN_PX, PANE_BOUNDS, paneWidth, panesFrom} from './panes.js';
export type {PaneSettings, PaneSide} from './panes.js';

export {PluginHost} from './plugins/kernel.js';
export type {
  BailHookMap,
  Disposer,
  EmitHookMap,
  MossPlugin,
  PluginContext,
  PluginState,
  PluginStatus,
  PromptContributionInput,
  PromptContributor,
  RegisteredPluginTool,
  SerialHookMap,
  ToolAfterPayload,
  ToolBeforePayload,
  TurnLifecyclePayload,
  WaterfallHookMap,
} from './plugins/kernel.js';
export {
  DEFAULT_PERMISSION_PRESET,
  evaluatePolicy,
  filterToolsForPolicy,
  isMutatingTool,
} from './plugins/policy.js';
export type {PermissionDecision, PermissionPreset} from './plugins/policy.js';
export {ChannelRegistry, isSenderAllowed} from './plugins/channels.js';
export type {
  ChannelAdapter,
  ChannelAdapterInfo,
  ChannelAdapterStatus,
  ChannelBinding,
  ChannelDispatchResult,
  ChannelInboundMessage,
  ChannelRuntime,
  InboundHandler,
} from './plugins/channels.js';
export {
  discoverPluginsIn,
  loadPluginModule,
  pluginApprovalMatches,
  pluginApprovalState,
  pluginManifestSchema,
  pluginPreferenceKey,
} from './plugins/loader.js';
export type {
  DiscoveredPlugin,
  PluginApprovalState,
  PluginManifest,
  PluginOrigin,
} from './plugins/loader.js';

export {DEFAULT_CONTEXT_TOKENS, probeModel} from './model/probe.js';
export type {ModelStatus, SamplingDefaults} from './model/probe.js';
export {chatStream, ModelServerError} from './model/client.js';
export type {
  ChatChunk,
  ChatRequest,
  OpenAiTool,
  OpenAiToolCall,
  Sampling,
} from './model/client.js';
export {MODEL_PROFILES, profileFor, samplingFor} from './model/profiles.js';
export type {ModelProfile, SamplingMode} from './model/profiles.js';
export {setupReport} from './model/setup.js';
export type {
  ReferenceServer,
  SetupCheck,
  SetupOwner,
  SetupReport,
  SetupState,
} from './model/setup.js';
export {messagesFrom, trimToolOutputsForBudget} from './model/messages.js';
export type {ChatMessage} from './model/messages.js';
export {createOpenAiDriver, parseToolArguments} from './model/openai-driver.js';
export {EndpointScheduler} from './model/scheduler.js';

export {
  activeEvents,
  COMPACT_KEEP_EVENTS,
  countTokens,
  estimateTokens,
  planCompaction,
  renderForSummary,
  summaryOf,
  summaryPrompt,
} from './context/compact.js';
export type {CompactionPlan, SummaryEvent} from './context/compact.js';
export {measureContext, reserveFor, FALLBACK_WINDOW} from './context/budget.js';
export type {ContextBudget} from './context/budget.js';
export {summarise} from './context/summarise.js';
export type {CompactorOptions} from './context/summarise.js';

export {describeLocalTime} from './clock.js';
export {CONTRACT, composeInstruction} from './prompt/instruction.js';
export {
  MAX_NOTES_CHARS,
  MAX_SKILLS,
  readSpaceNotes,
} from './prompt/space-notes.js';
export type {SpaceNotes, SpaceSkill} from './prompt/space-notes.js';
export type {PromptContext, PromptTool} from './prompt/instruction.js';
export {
  capturePersonal,
  MemoryStore,
  NOTES_SECTION,
  PERSON_SECTION,
  personalFactsIn,
  WORK_SECTION,
} from './memory/memory.js';
export type {PersonalCapture, PersonalFact} from './memory/memory.js';
export {MAX_MEMORY_CHARS, MemoryError} from './memory/memory.js';
export {updateMemoryTool} from './tools/memory-tool.js';
export {
  ALL_TOOLS,
  CORE_TOOLS,
  editFileTool,
  toolNamed,
} from './tools/core-tools.js';
export {
  CheckpointStore,
  MAX_CHECKPOINT_BYTES,
  checkpointPathsFor,
} from './tools/checkpoints.js';
export type {
  CaptureResult,
  CheckpointRecord,
  FileSnapshot,
  RestoreResult,
} from './tools/checkpoints.js';
export {jsonSchemaOf} from './tools/contract.js';
export type {
  ToolContext,
  ToolDefinition,
  ToolOutcome,
} from './tools/contract.js';
export {
  PathOutsideWorkspaceError,
  resolveInsideWorkspace,
} from './tools/paths.js';
export {
  MAX_READ_BYTES,
  MIN_READ_BYTES,
  readLimitBytes,
} from './tools/limits.js';
export type {ModelConfig, OpenAiDriverOptions} from './model/openai-driver.js';

export type {
  AgentBridge,
  AgentCallMap,
  AgentCallMethod,
  AgentCallParams,
  AgentCallResult,
  AgentUiEvent,
  AppInfo,
  FilePreview,
  PendingGate,
  PluginSummary,
  SessionSearchHit,
  SessionSummary,
  SessionTranscript,
  SpaceSummary,
  SpaceTree,
  SpacesInfo,
} from './protocol.js';
