/**
 * What this app knows about a model, and what it does when it knows nothing.
 *
 * A sampling default is not a universal fact. llama.cpp ships `min_p 0.05`, which for
 * the model this app is tuned for produces a repetition loop; the same number is
 * harmless on another model. Sending one model's numbers to every server would be
 * the app quietly breaking a model it was never tested against, which is why the
 * table only speaks when it recognises the model and sends nothing when it does not.
 *
 * The values here are not preferences. They are transcribed from OpenBMB's own
 * deployment notes for this model — `skills/minicpm5-15b-a2p5b-deploy-llama-cpp` in
 * the MiniCPM repository — so that a disagreement with the app is a disagreement with
 * the model's authors rather than with a guess made here. The three modes are theirs:
 * thinking for general work, creative writing, and non-thinking for direct answers.
 */
import type {Sampling} from './client.js';

/** One way of sampling, with the mode it is for. */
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
  /**
   * Lowercase fragments matched against the name the server reports.
   *
   * Fragments rather than a full name because a GGUF path is a name the person wrote
   * and a quantisation they chose: `MiniCPM5-15B-A2.5B-Q4_K_M.gguf` and
   * `minicpm5-15b-a2p5b` are the same model to this table.
   */
  match: readonly string[];
  /** When a turn runs this model, which mode it uses unless a setting says otherwise. */
  defaultMode: string;
  modes: Readonly<Record<string, SamplingMode>>;
  /**
   * What only the person can change, because it is a launch flag or a build.
   *
   * Kept here rather than in the window so that adding a model adds its advice with
   * it, and so the card that shows this cannot go stale independently of it.
   */
  server: {
    /** The command, ready to paste, with the flags this model needs. */
    command: string;
    /** Why each unusual flag is there. */
    notes: readonly string[];
  };
}

/**
 * The setup this app is built around, and the only one it has anything to say about.
 *
 * Named separately from the list because a fresh install has nothing to talk to yet:
 * the first window's job is to get a server running, and "start your model server"
 * with no command attached is an instruction to go and read a manual. Everything in
 * `server` is drawn before any server has answered, and again once one has.
 */
export const REFERENCE_MODEL: ModelProfile = {
  id: 'minicpm5-15b-a2p5b',
  label: 'MiniCPM5 15B A2.5B',
  match: ['minicpm5', 'minicpm-5'],
  defaultMode: 'thinking',
  modes: {
    thinking: {
      label: 'Thinking',
      note: 'The model reasons before it answers. Best for anything that needs a plan or a tool.',
      sampling: {temperature: 1, topP: 0.95, minP: 0},
    },
    creative: {
      label: 'Creative',
      note: 'For prose, names and wording, where a flatter answer is the wrong one.',
      sampling: {temperature: 0.7, topP: 0.95, minP: 0, repeatPenalty: 1.05},
    },
    direct: {
      label: 'Direct',
      note: 'Skips the reasoning block. Faster for a question with one right answer.',
      sampling: {temperature: 0.7, topP: 0.8, minP: 0, topK: 20},
    },
  },
  server: {
    command:
      'llama-server -m MiniCPM5-15B-A2.5B-Q4_K_M.gguf -a MiniCPM5-15B-A2.5B ' +
      '--port 8080 -ngl 99 -fa on --min-p 0 -c 32768 --jinja',
    notes: [
      '`--min-p 0` is not optional. llama.cpp’s own default is 0.05, and this model repeats itself at that value.',
      '`--jinja` is what lets the template render tool calls. Without it a request that carries tools is refused outright.',
      '`-c` is the window, and it is what your free memory decides: the Q4_K_M weights are 8.49 GiB, and the cache comes out of what is left.',
      'Tool calls need a llama.cpp build with the MiniCPM5 XML tool parser. A stock build without it answers prose where a call was wanted.',
    ],
  },
};

/** Every model this app has an opinion about. One entry, and that is the point. */
export const MODEL_PROFILES: readonly ModelProfile[] = [REFERENCE_MODEL];

/**
 * The profile for a model the server named, or undefined.
 *
 * Undefined is a real answer and the common case: the app has no opinion about a
 * model it was not given, and sending nothing leaves the server's own sampling alone,
 * which is the only defensible default.
 */
export function profileFor(
  model?: string,
  extraProfiles: readonly ModelProfile[] = [],
): ModelProfile | undefined {
  if (model === undefined) {
    return undefined;
  }
  const name = model.toLowerCase();
  const all =
    extraProfiles.length === 0
      ? MODEL_PROFILES
      : [...extraProfiles, ...MODEL_PROFILES];
  return all.find((profile) =>
    profile.match.some((fragment) => name.includes(fragment)),
  );
}

/**
 * The sampling a turn should send, given the model and the mode a person chose.
 *
 * A mode the profile does not have falls back to the profile's own default rather
 * than to nothing: a stored mode whose entry was removed is a stale setting, and a
 * stale setting is not a reason to lose the sampling that suits the model.
 */
export function samplingFor(
  model: string | undefined,
  mode?: string,
  extraProfiles: readonly ModelProfile[] = [],
): Sampling | undefined {
  const profile = profileFor(model, extraProfiles);
  if (profile === undefined) {
    return undefined;
  }
  const chosen = mode === undefined ? undefined : profile.modes[mode];
  if (chosen !== undefined) {
    return chosen.sampling;
  }
  return profile.modes[profile.defaultMode]?.sampling;
}
