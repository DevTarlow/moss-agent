/**
 * What is wrong with the server in front of you, and who has to fix it.
 *
 * The checks are written as a report rather than as prose in the window for one
 * reason: the advice has to agree with what the app actually does. A card that says
 * "reads are capped at a megabyte" while the tool caps at an eighth of the window is
 * worse than no card, and a card is where such a claim goes stale. So every line here
 * is computed from the same values the turn uses, and the ones the app has already
 * handled are shown beside the ones only a launch flag can fix.
 *
 * Two rules about what this must not do. It cannot claim something it did not check:
 * a server that reports no sampling gets "the server did not say", not "fine" — the
 * absence of an answer is a fact about the server, not a pass. And it never tells a
 * person to restart their server for something the app has already worked around.
 */
import type {ModelStatus} from './probe.js';
import {REFERENCE_MODEL, profileFor} from './profiles.js';
import type {ModelProfile, SamplingMode} from './profiles.js';
import {readLimitBytes} from '../tools/limits.js';

/** Who can act on a check. */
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

/**
 * The server this app is built around, drawn whether or not anything answered.
 *
 * A fresh install has no server, so it has no model, so it matches no profile — and
 * the command that would fix the situation was inside the matched-profile block,
 * which is exactly the block that could not be drawn. The reference is part of the
 * report rather than part of the profile because of that ordering, not because the
 * first window is special.
 */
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

/** A window below this leaves too little room for a conversation to be worth it. */
const SMALL_WINDOW = 4096;

/**
 * The report, worst first.
 *
 * Sorting by severity rather than by subject is deliberate: a person opening this card
 * because something is wrong should not have to read three green lines to find the
 * sentence that matters.
 */
export function setupReport(
  status: ModelStatus,
  options: {mode?: string} = {},
): SetupReport {
  const profile = profileFor(status.model);
  const mode =
    profile === undefined
      ? undefined
      : (profile.modes[options.mode ?? profile.defaultMode] ??
        profile.modes[profile.defaultMode]);
  const readLimit = readLimitBytes(status.contextTokens);
  const checks: SetupCheck[] = [];

  checks.push(reachable(status));
  checks.push(modelLine(status, profile));

  if (status.ok) {
    checks.push(...windowLines(status, readLimit));
    checks.push(toolsLine(status));
    checks.push(samplingLine(status, profile));
  }

  checks.push(
    {
      id: 'read-limit',
      owner: 'app',
      state: 'ok',
      title: `A read returns at most ${String(Math.round(readLimit / 1024))} KB`,
      detail:
        'The cap follows the window, so one read cannot ask for more than a turn ' +
        'can hold. A cut read says how much it kept.',
    },
    {
      id: 'compaction',
      owner: 'app',
      state: 'ok',
      title: 'A conversation that outgrows the window is summarised',
      detail:
        'Between turns, as a new line in the log — never by rewriting it, so a card ' +
        'raised before a summary is still answerable after one.',
    },
  );

  const severity: Record<SetupState, number> = {
    problem: 0,
    warn: 1,
    unknown: 2,
    ok: 3,
  };
  return {
    checks: checks.sort(
      (left, right) => severity[left.state] - severity[right.state],
    ),
    readLimit,
    ...(profile === undefined ? {} : {profile}),
    start: {
      label: REFERENCE_MODEL.label,
      command: REFERENCE_MODEL.server.command,
      notes: REFERENCE_MODEL.server.notes,
    },
    ...(mode === undefined ? {} : {mode}),
  };
}

const YES = 'ok';

function reachable(status: ModelStatus): SetupCheck {
  if (status.ok) {
    return {
      id: 'reachable',
      owner: 'app',
      state: YES,
      title: 'The server answered',
      detail: `It is at ${status.url}, and this app starts and stops nothing there.`,
    };
  }
  return {
    id: 'reachable',
    owner: 'person',
    state: 'problem',
    title: 'Nothing answered at that address',
    detail: `Nothing answered at ${status.url}${
      status.error === undefined ? '.' : `: ${status.error}.`
    }`,
    fix:
      'Start a model server, then press Test connection again. Below is the one ' +
      'this app is built around, ready to paste; any server that speaks the OpenAI ' +
      'API will do instead.',
  };
}

function modelLine(
  status: ModelStatus,
  profile: ModelProfile | undefined,
): SetupCheck {
  if (!status.ok) {
    return {
      id: 'model',
      owner: 'person',
      state: 'unknown',
      title: 'The model is unknown until the server answers',
      detail: 'This line is what the server reports it loaded, not a setting.',
    };
  }
  if (status.model === undefined) {
    return {
      id: 'model',
      owner: 'person',
      state: 'unknown',
      title: 'The server did not name its model',
      detail:
        'Turns still run, and no sampling profile is applied, so the server’s own ' +
        'settings stand.',
    };
  }
  if (profile === undefined) {
    return {
      id: 'model',
      owner: 'person',
      state: 'unknown',
      title: `${status.model} — this app has no profile for that model`,
      detail:
        'It will work, and it is sent no sampling at all: your server’s settings ' +
        'decide how it answers. Nothing here is a refusal.',
    };
  }
  return {
    id: 'model',
    owner: 'app',
    state: YES,
    title: `${profile.label} — the model this app is tuned for`,
    detail: `A turn sends ${profile.label}’s own sampling, from its authors’ notes.`,
  };
}

function windowLines(status: ModelStatus, readLimit: number): SetupCheck[] {
  const window = status.contextTokens;
  if (window === undefined) {
    return [
      {
        id: 'window',
        owner: 'person',
        state: 'unknown',
        title: 'The window is unknown',
        detail:
          'This build assumes 32,768 tokens and compacts earlier than it needs to.',
        fix: 'Start the server with -c 32768, or see the command below.',
      },
    ];
  }
  if (status.contextSource === 'settings') {
    return [
      {
        id: 'window',
        owner: 'person',
        state: 'warn',
        title: `${String(window)} tokens, but that is this app’s assumption`,
        detail:
          'The server did not report a window, so this number is the fallback. A ' +
          'server that reports one is read from /props.',
        fix: 'Start the server with -c and a size your machine can hold.',
      },
    ];
  }
  if (window < SMALL_WINDOW) {
    return [
      {
        id: 'window',
        owner: 'person',
        state: 'warn',
        title: `${String(window)} tokens is a very small window`,
        detail:
          `A read is capped at ${String(Math.round(readLimit / 1024))} KB here, and a ` +
          'conversation will reach a summary quickly.',
        fix: 'Raise -c if there is memory for it.',
      },
    ];
  }
  return [
    {
      id: 'window',
      owner: 'app',
      state: YES,
      title: `${String(window)} tokens, reported by the server`,
      detail:
        'Every limit that depends on the window is taken from here, so nothing has ' +
        'to be kept in step by hand.',
    },
  ];
}

function toolsLine(status: ModelStatus): SetupCheck {
  if (status.tools === undefined) {
    return {
      id: 'tools',
      owner: 'person',
      state: 'unknown',
      title: 'The template’s tool support is unknown',
      detail:
        'The server did not say, so a turn may be offered tools it cannot call.',
      fix: 'Start the server with --jinja and check again.',
    };
  }
  if (!status.tools) {
    return {
      id: 'tools',
      owner: 'person',
      state: 'problem',
      title: 'This template cannot render tool calls',
      detail:
        'The agent will answer in prose and never touch a file. This is the app’s ' +
        'hardest failure to notice, because everything else looks fine.',
      fix: 'Start the server with --jinja, and use a model whose template renders tools.',
    };
  }
  return {
    id: 'tools',
    owner: 'app',
    state: YES,
    title: 'The template renders tool calls',
    detail:
      'A turn can read, write and search, with the cards it needs to be safe.',
  };
}

function samplingLine(
  status: ModelStatus,
  profile: ModelProfile | undefined,
): SetupCheck {
  const minP = status.sampling?.minP;
  if (minP === undefined) {
    return {
      id: 'sampling',
      owner: profile === undefined ? 'person' : 'app',
      state: 'unknown',
      title: 'The server’s default sampling is unknown',
      detail:
        profile === undefined
          ? 'This app sent no sampling, because it has no profile for that model.'
          : 'Few servers report it. A turn still sends the model’s own numbers, so ' +
            'this only affects what the server does on its own.',
    };
  }
  if (minP > 0) {
    return {
      id: 'sampling',
      owner: 'person',
      state: 'warn',
      title: `The server’s default min_p is ${String(minP)}`,
      detail:
        'llama.cpp ships 0.05, and this model repeats itself at that value. A turn ' +
        'sends min_p 0 so the app is not affected, but anything else talking to this ' +
        'server will be.',
      fix: 'Restart the server with --min-p 0.',
    };
  }
  return {
    id: 'sampling',
    owner: 'person',
    state: YES,
    title: 'The server’s default min_p is 0',
    detail:
      'Nothing repeats itself on account of it, and a turn sends the model’s own ' +
      'numbers anyway.',
  };
}
