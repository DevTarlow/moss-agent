/**
 * The prompt's tool list.
 *
 * The failure this exists for is on disk: a 2B model that had `write_file`
 * granted, and had already called `read_file`, told the person it had no tool to
 * edit a file because the only file tool the prose named was `read_file`. The
 * list has to follow the definitions the adapter actually offers, not the
 * profile's grants, or the opposite failure appears: a prompt advertising a tool
 * the turn cannot call.
 */
import {describe, expect, it} from 'vitest';

import {resolveHarness} from '../harness/resolve.js';
import type {HarnessAppDefaults} from '../harness/spec.js';
import {composeHarnessInstruction} from './instruction.js';

const app: HarnessAppDefaults = {
  model: {provider: 'local', model: 'qwen2.5-vl-7b'},
  allowPrivateNetworkFetch: false,
  learning: {mode: 'propose', retainTraces: false},
};

function harness(enabledTools: string[] = ['read_file', 'write_file']) {
  return resolveHarness({
    profile: {
      id: 'writer',
      name: 'Writer',
      role: 'Write for the person.',
      enabledTools,
      enabledSkills: [],
    },
    app,
    version: 1,
    workspaceRoot: '/space',
  });
}

/** The same bot, answering from a hosted provider rather than this computer. */
function hostedHarness(enabledTools: string[] = ['read_file', 'current_time']) {
  return resolveHarness({
    profile: {
      id: 'writer',
      name: 'Writer',
      role: 'Write for the person.',
      enabledTools,
      enabledSkills: [],
    },
    app: {...app, model: {provider: 'openai', model: 'gpt-5-mini'}},
    version: 1,
    workspaceRoot: '/space',
  });
}

/** The same bot under one of the three approval modes. */
function modeHarness(
  permission: 'read-only' | 'workspace-write' | 'full-access',
) {
  return resolveHarness({
    profile: {
      id: 'writer',
      name: 'Writer',
      role: 'Write for the person.',
      enabledTools: ['read_file', 'write_file', 'run_shell'],
      enabledSkills: [],
    },
    app,
    version: 1,
    workspaceRoot: '/space',
    conversation: {permission},
  });
}

const read = {
  name: 'read_file',
  description: 'Read a UTF-8 text file inside the workspace.',
};
const write = {
  name: 'write_file',
  description:
    'Create, edit or replace a UTF-8 text file inside the workspace; replacing an existing file asks the person first.',
};

describe('composeHarnessInstruction tool list', () => {
  it('lists exactly the tools it is given, in order', () => {
    const text = composeHarnessInstruction(harness(), {tools: [read, write]});

    expect(text).toContain('# Tools you have');
    expect(text.indexOf(`- ${read.name} —`)).toBeLessThan(
      text.indexOf(`- ${write.name} —`),
    );
    expect(text).toContain(`- write_file — ${write.description}`);
    expect(text).not.toContain('web_search');
    expect(text).not.toContain('list_dir — ');
  });

  /*
   * The list is the model's own reference. A 2B model read it back to the
   * person as "the tools available in this turn are…" after an ordinary
   * thank-you, so the instruction next to the list says what it is for.
   */
  it('says the list is for the model, not for the person', () => {
    const text = composeHarnessInstruction(harness(), {tools: [read, write]});

    expect(text).toContain('This list is for you');
    expect(text).toContain('do not read it back to the person');
  });

  it('says nothing about tools when the turn has none', () => {
    const text = composeHarnessInstruction(harness(), {tools: []});

    expect(text).not.toContain('# Tools you have');
  });

  it('renders a tool with no description as its name', () => {
    const text = composeHarnessInstruction(harness(), {
      tools: [{name: 'mcp_notes_search', description: '   '}],
    });

    expect(text).toContain('- mcp_notes_search');
    expect(text).not.toContain('mcp_notes_search — ');
  });

  it('says a request to change a file is a write_file call', () => {
    const text = composeHarnessInstruction(harness(), {tools: [read, write]});

    expect(text).toContain(
      'To change what is inside a file, call `write_file`: read it first',
    );
    expect(text).toContain('Do not tell the person to edit it');
  });

  it('does not claim a read tool the turn does not have', () => {
    const text = composeHarnessInstruction(harness(), {tools: [write]});

    expect(text).toContain(
      'To change what is inside a file, call `write_file`: send the',
    );
    expect(text).not.toContain('read it first');
  });

  it('never adds the write note without write_file', () => {
    const text = composeHarnessInstruction(harness(), {tools: [read]});

    expect(text).not.toContain('To change what is inside a file');
  });

  /*
   * The rule is above the write rule on purpose. A model told first that a
   * change is a write reads a rename as a change and writes a copy under the new
   * name, which is the failure `move_file` exists to prevent.
   */
  it('puts the rename rule before the write rule', () => {
    const text = composeHarnessInstruction(harness(), {
      tools: [
        read,
        write,
        {name: 'move_file', description: 'Move one file inside the workspace.'},
      ],
    });

    expect(text).toContain('To rename or move a file, call `move_file`');
    expect(text).toContain('leaves the old file where it was');
    expect(text.indexOf('To rename or move a file')).toBeLessThan(
      text.indexOf('To change what is inside a file'),
    );
  });

  /*
   * A switch for renaming and a switch for moving are separate, so a turn can
   * have one without the other. A prompt that named the one it did not have is
   * the failure invariant 22 exists for, and here it would be worse than noise:
   * the model would call a tool that is not in the turn.
   */
  it('names rename_file when that is the rename tool it was given', () => {
    const text = composeHarnessInstruction(harness(), {
      tools: [
        read,
        write,
        {name: 'rename_file', description: 'Rename one file in place.'},
      ],
    });

    expect(text).toContain('To rename a file, call `rename_file`');
    expect(text).toContain('leaves the old file where it was');
    expect(text).not.toContain('call `move_file`');
    expect(text.indexOf('To rename a file')).toBeLessThan(
      text.indexOf('To change what is inside a file'),
    );
  });

  it('names both when the turn has both', () => {
    const text = composeHarnessInstruction(harness(), {
      tools: [
        read,
        write,
        {name: 'rename_file', description: 'Rename one file in place.'},
        {name: 'move_file', description: 'Move one file inside the workspace.'},
      ],
    });

    expect(text).toContain('To rename a file, call `rename_file`');
    expect(text).toContain('To move one into another folder, call `move_file`');
  });

  it('says removing a file is a delete_file call, not a shell command', () => {
    const text = composeHarnessInstruction(harness(), {
      tools: [
        read,
        {
          name: 'delete_file',
          description: 'Delete one file inside the workspace.',
        },
      ],
    });

    expect(text).toContain(
      'A request to remove a file is a `delete_file` call',
    );
    expect(text).toContain('Do not use a shell command to delete');
  });

  it('never adds the move or delete note without its tool', () => {
    const text = composeHarnessInstruction(harness(), {tools: [read, write]});

    expect(text).not.toContain('To rename or move a file');
    expect(text).not.toContain('To rename a file, call `rename_file`');
    expect(text).not.toContain('A request to remove a file');
  });

  /*
   * The layers have different jobs. A tools section after the turn instruction
   * would be the last thing the model reads and would compete with the surface's
   * "answer briefly"; a section after the catalogue would make "capabilities you
   * do not have" the frame the tools are read in. It sits between them.
   */
  it('puts the tools after the skills and before the catalogue', () => {
    const text = composeHarnessInstruction(harness(), {
      memory: 'They like short answers.',
      skills: [{name: 'style', description: 'House style.'}],
      tools: [read, write],
      catalogue: [{name: 'run_shell', description: 'Run a command.'}],
      instruction: 'Answer briefly.',
    });

    expect(text.indexOf('# Tools you have')).toBeGreaterThan(
      text.indexOf('style'),
    );
    expect(text.indexOf('# Tools you have')).toBeLessThan(
      text.indexOf('Capabilities you do not have'),
    );
    expect(text.indexOf('# Tools you have')).toBeLessThan(
      text.indexOf('Answer briefly.'),
    );
  });

  it('carries the contract rule that a listed tool is available', () => {
    const text = composeHarnessInstruction(harness(), {tools: [read]});

    expect(text).toContain(
      'A tool on your list is available even if you have not called it yet',
    );
  });
});

/*
 * The memory file used to be introduced as "your own notebook", which a 2B model
 * read as facts about itself: in the session that prompted this, "my name is
 * tarlow" was answered with "My name is Marimo Bot, not Tarlow". The file is
 * about the person, and the instruction that says so is only carried when the
 * turn can write to it.
 */
describe('the conversation approval mode', () => {
  it('tells a full-access turn that no card is coming', () => {
    const text = composeHarnessInstruction(modeHarness('full-access'), {
      tools: [read, write],
    });
    expect(text).toContain('# Approvals');
    expect(text).toContain('runs without a card');
    expect(text).toContain('Do not ask for permission');
  });

  it('tells a read-only turn what it cannot do here', () => {
    const text = composeHarnessInstruction(modeHarness('read-only'), {
      tools: [read],
    });
    expect(text).toContain('# Approvals');
    expect(text).toContain('Read Only');
    expect(text).toContain('not available here');
  });

  /*
   * The default mode is what every tool description already says, so repeating
   * it here would be a paragraph of prompt paid for on every ordinary turn.
   */
  it('says nothing extra for the default mode', () => {
    const text = composeHarnessInstruction(modeHarness('workspace-write'), {
      tools: [read, write],
    });
    expect(text).not.toContain('# Approvals');
  });
});

describe('remembering the person', () => {
  const update = {
    name: 'update_memory',
    description: 'Remember a durable fact.',
  };

  it('frames memory as facts about the person, not the agent', () => {
    const text = composeHarnessInstruction(harness(), {
      memory: '## About the user\n- Name: Tarlow',
      tools: [read],
    });

    expect(text).toContain(
      'What you remember about the person and their work:',
    );
    expect(text).toContain('not about you');
    expect(text).not.toContain('your own notebook');
  });

  it('says how to remember a personal detail when the turn can write', () => {
    const text = composeHarnessInstruction(harness(), {
      tools: [read, update],
    });

    expect(text).toContain('# Remembering');
    expect(text).toContain('"About the user"');
    expect(text).toContain('Never store facts about yourself');
    expect(text).toContain('pass the old bullet as "replaces"');
  });

  it('does not carry the remembering guidance without update_memory', () => {
    const text = composeHarnessInstruction(harness(), {
      memory: '## About the user\n- Name: Tarlow',
      tools: [read],
    });

    expect(text).not.toContain('# Remembering');
    expect(text).not.toContain('Never store facts about yourself');
  });

  it('puts remembering after the memory it is about and before the tools', () => {
    const text = composeHarnessInstruction(harness(), {
      memory: '## About the user\n- Name: Tarlow',
      tools: [read, update],
    });

    expect(text.indexOf('What you remember')).toBeLessThan(
      text.indexOf('# Remembering'),
    );
    expect(text.indexOf('# Remembering')).toBeLessThan(
      text.indexOf('# Tools you have'),
    );
  });
});

/*
 * The failure this exists for is on this machine, not in a test fixture: with
 * "The user's name is Tarlow." under About the user, a 2B model answered
 * "Hey whats my name?" with "Your name is Marimo Bot." The fact was in the
 * prompt; the model had mapped the question onto its own identity. Saying who
 * is who before everything else is what fixed it against the live weights.
 */
describe('who is who', () => {
  it('puts the person and the agent on their own sides, first', () => {
    const text = composeHarnessInstruction(harness(), {
      memory: "## About the user\n- The user's name is Tarlow.",
      tools: [read],
    });

    expect(text.startsWith('# Who is who')).toBe(true);
    expect(text).toContain('You are Writer, the assistant');
    expect(text).toContain('The person talking to you is the user');
    expect(text).toContain('always means that person');
    expect(text).toContain('never you');
    expect(text).toContain('ask "what is my name?", they mean themselves');
    expect(text).toContain('never use');
    expect(text.indexOf('# Who is who')).toBeLessThan(
      text.indexOf('How you work:'),
    );
    expect(text.indexOf('# Who is who')).toBeLessThan(
      text.indexOf('What you remember'),
    );
  });

  it('does not depend on a name already being in memory', () => {
    const text = composeHarnessInstruction(harness(), {tools: [read]});

    expect(text).toContain('# Who is who');
    expect(text).toContain('If memory does not tell you their name');
  });
});

/*
 * A model has no clock, so asked what year it is it answered from its training
 * cutoff and put that year into web_search queries. The host's date is the fact
 * it cannot infer, and it is stated in the prompt on every request.
 */
describe('the current date and time', () => {
  /*
   * Local-time construction, matching the local-time formatting: the same date
   * on every machine. A fixed instant would be a different day in some zones.
   */
  const at = new Date(2026, 10, 26, 12, 43, 0);
  const search = {name: 'web_search', description: 'Search the public web.'};

  it('states the full local date, time and timezone', () => {
    const text = composeHarnessInstruction(harness(), {tools: [read], now: at});

    expect(text).toContain('# The current date and time');
    expect(text).toContain('It is Thursday, November 26, 2026 at ');
    expect(text).toMatch(/at \d{1,2}:\d{2} [AP]M/);
    expect(text).toContain('Treat 2026 as the current year');
  });

  /* Proves the block is read per prompt, not frozen when the app started. */
  it('dates each prompt for the instant it is built', () => {
    const later = composeHarnessInstruction(harness(), {
      tools: [read],
      now: new Date(2027, 0, 5, 9, 0, 0),
    });

    expect(later).toContain('Tuesday, January 5, 2027 at ');
    expect(later).toContain('Treat 2027 as the current year');
    expect(later).not.toContain('2026');
  });

  /*
   * Everything above the clock is the same text on every request, which is what
   * a server caching a prompt prefix reuses. The clock has to be the last block
   * for that to hold.
   */
  it('comes last, after the turn note and the tool list', () => {
    const text = composeHarnessInstruction(harness(), {
      tools: [read],
      instruction: 'A note for this turn.',
      now: at,
    });
    const heading = text.indexOf('# The current date and time');

    expect(text.indexOf('A note for this turn.')).toBeLessThan(heading);
    expect(text.indexOf('# Tools you have')).toBeLessThan(heading);
    expect(text.trimEnd().endsWith('when you were trained.')).toBe(true);
  });

  /*
   * A provider caches the prompt as a prefix. The system prompt is the start of
   * that prefix, so a minute in it would throw away the conversation's cache on
   * every request; the date alone changes once a day. The exact time is still
   * reachable through the tool the prompt names.
   */
  it('dates a hosted turn to the day, and points at current_time', () => {
    const text = composeHarnessInstruction(hostedHarness(), {
      tools: [read, {name: 'current_time', description: 'What time it is.'}],
      now: at,
    });

    expect(text).toContain('# The current date');
    expect(text).toContain('It is Thursday, November 26, 2026 in ');
    expect(text).not.toMatch(/at \d{1,2}:\d{2}/);
    expect(text).toContain('call `current_time`');
    expect(text).toContain('Treat 2026 as the current year');
  });

  it('does not name a time tool the hosted turn does not have', () => {
    const text = composeHarnessInstruction(hostedHarness(), {
      tools: [read],
      now: at,
    });

    expect(text).not.toContain('current_time');
  });

  it('names the year for a search only when the turn can search', () => {
    const withSearch = composeHarnessInstruction(harness(['web_search']), {
      tools: [read, search],
      now: at,
    });

    expect(withSearch).toContain('`web_search`');
    expect(withSearch).toContain('"best laptops 2026"');

    const without = composeHarnessInstruction(harness(), {
      tools: [read],
      now: at,
    });
    expect(without).not.toContain('web_search');
  });
});
