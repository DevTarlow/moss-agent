/**
 * Turning what the user configured into what the agent runs on.
 *
 * This used to be the join between three documents that never saw each other —
 * the settings (which provider answered), the profile and the provider's secret.
 * The secret left with the local-only build and came back with hosted providers,
 * but the join is the same one: what is left is the (profile, endpoint) pair the
 * turn will actually use — who this bot is, where it works, what it may use, and
 * the address, model and credential the endpoint resolved to.
 *
 * It is a pure function of its inputs. Every failure it can have — a profile
 * with no folder, a model endpoint that is not answering — has to be reportable
 * *before* a turn starts, because a turn that begins and then dies gives the user
 * a spinner and a stack trace instead of a sentence. So it answers with a reason
 * rather than throwing, and the caller decides how to say it.
 *
 * The model, its address and its credential arrive as arguments rather than
 * being read here: the endpoint is a preference the person can change while the
 * window is open, and the resolve step answers it per turn. A copy stored in
 * this function would be yesterday's endpoint.
 */
import type {AgentConfig, Skill} from '@marimo/agent';

import {agentProfileSchema, streamUsageFor} from '@marimo/protocol';
import type {
  AgentModel,
  AgentProfile,
  Settings,
} from '@marimo/protocol';

/** The skill shape the agent's instruction builder takes. */
export interface StoredSkillForPrompt {
  name: string;
  description: string;
  instructions: string;
}

/**
 * What a turn needs, or why it cannot start.
 *
 * `problem` is phrased for the person who will read it: these reach the chat
 * window as an error line, and "no model" is a worse sentence than "Nothing is
 * answering at http://127.0.0.1:8080/v1 — start your server".
 */
export type ResolvedAgent =
  | {ok: true; config: AgentConfig; profile: AgentProfile}
  | {ok: false; problem: string};

export interface ResolveAgentOptions {
  settings: Settings;
  profile: AgentProfile;
  /**
   * The model this turn runs on, already resolved and already reachable.
   *
   * The provider half is `local` or one of the hosted catalogue's ids; the
   * historical ids can still be read from an old log, but nothing resolves one
   * for a new turn.
   */
  model: AgentModel;
  /**
   * The credential the endpoint resolved to, already decrypted by the process
   * that owns the keychain.
   *
   * Empty for the local endpoint, which takes none. Absent in a test that never
   * reaches a hosted provider.
   */
  apiKey?: string;
  /**
   * The engine's loopback address, `/v1` included.
   *
   * Supplied by the host that started it, not read from a document: a fixed
   * address would send a conversation to whatever else happened to be listening
   * on that port.
   */
  baseUrl: string;
  /** The skills this profile carries, already filtered to the ones it enabled. */
  skills?: readonly StoredSkillForPrompt[];
  /**
   * The folder this turn runs in.
   *
   * Supplied by the caller rather than read off the profile, because the answer
   * is a fact about the *conversation*: a chat is filed under a folder in the
   * install's workspace document, and the caller is the only one that knows
   * which conversation this turn belongs to. Absent means there is no folder to
   * work in at all, which is a refusal rather than a default.
   */
  workspaceRoot?: string;
}

export async function resolveAgentConfig(
  options: ResolveAgentOptions,
): Promise<ResolvedAgent> {
  const {settings, profile, model} = options;

  const workspaceRoot = options.workspaceRoot;
  if (workspaceRoot === undefined) {
    return {
      ok: false,
      problem:
        `"${profile.name}" has no space to work in. Use “Load a space…” in the ` +
        'rail so its file tools have somewhere to work.',
    };
  }

  return {
    ok: true,
    profile,
    config: {
      baseUrl: options.baseUrl,
      model: model.model,
      provider: model.provider,
      /*
       * Empty for the local endpoint, which takes none. The transport sends no
       * `Authorization` header at all when this is empty, which is the honest
       * shape for a server that takes no key; a hosted provider's key arrives
       * already decrypted from the process that owns the keychain.
       */
      apiKey: options.apiKey ?? '',
      /*
       * Whether the endpoint may be asked for streamed token usage. A
       * compatibility layer that refuses the field fails every turn, so this
       * travels from the provider descriptor rather than being assumed by the
       * transport.
       */
      streamUsage: streamUsageFor(model.provider),
      ...(settings.maxOutputTokens !== undefined
        ? {maxOutputTokens: settings.maxOutputTokens}
        : {}),
      systemPrompt: profile.identity,
      /*
       * Carried beside the Role rather than folded into it: the two have
       * different owners, and the agent's prompt is composed so the person's
       * words outrank the app's on manner without outranking the app's method
       * rules. Blank is absent, which is what the composer reads.
       */
      ...(profile.persona !== undefined && profile.persona.trim().length > 0
        ? {persona: profile.persona}
        : {}),
      profileId: profile.id,
      workspaceRoot,
      memorySoftLimitBytes: settings.memorySoftLimitBytes,
      allowPrivateNetworkFetch: settings.allowPrivateNetworkFetch,
      enabledTools: [...profile.enabledTools],
      enabledSkills: [...profile.enabledSkills],
      /*
       * The connectors this agent may use. Carried only when the profile names
       * some, because absent means "every one of them" — what a profile written
       * before the field existed carries, so an upgrade offers exactly what it
       * offered before. An empty array is the opposite answer and travels as one:
       * the host filters the connected servers by this list, so "none" is the
       * absence of every connector's tools rather than a refusal when one is
       * called.
       */
      ...(profile.mcpServerIds !== undefined
        ? {mcpServerIds: [...profile.mcpServerIds]}
        : {}),
      ...(options.skills !== undefined && options.skills.length > 0
        ? {userSkills: options.skills.map(toAgentSkill)}
        : {}),
    },
  };
}

function toAgentSkill(skill: StoredSkillForPrompt): Skill {
  return {
    name: skill.name,
    description: skill.description,
    instructions: skill.instructions,
  };
}

/**
 * Reads a profile defensively.
 *
 * The store already validates on the way in, so this is for the file that was
 * hand-edited between two runs — the moment when a corrupt document would
 * otherwise reach the agent as an object with missing fields.
 */
export function parseProfile(raw: unknown): AgentProfile | undefined {
  const parsed = agentProfileSchema.safeParse(raw);
  return parsed.success ? parsed.data : undefined;
}
