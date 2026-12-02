/**
 * Turning a frozen harness into the instruction the model sees.
 *
 * This is the only place the prompt is assembled, and it reads the spec plus the
 * turn's own context. That is the point of freezing the spec before a turn: two
 * calls for the same turn cannot see different profiles, and a test can assert
 * the exact text a turn ran under.
 *
 * Memory is carried whole here; retrieval narrows it later, in the same layer
 * that owns the file. A skill is advertised by name and one line, never carried
 * as a body: `load_skill` reads the body when a task matches.
 *
 * The tool list is the one layer taken from the definitions the adapter actually
 * wraps rather than from the frozen spec, so a grant the turn cannot use is not
 * named. A small model reads the list in prose; the tool JSON alone is not
 * enough, and this session's `write_file` denial is the evidence.
 */
import {LOCAL_PROVIDER_ID, permissionOf} from '@marimo/protocol';

import type {HarnessSpec} from '../harness/spec.js';
import {REMEMBERING_GUIDANCE} from '../memory/guidance.js';

export interface HarnessSkillSummary {
  name: string;
  description: string;
}

export interface HarnessPromptContext {
  memory?: string;
  skills?: readonly HarnessSkillSummary[];
  /**
   * The tools this turn can actually call, by name and one line.
   *
   * Supplied by the adapter from the definitions it wraps, not read from
   * `harness.tools.grants`: a grant the turn cannot use (no Space, no service)
   * is not offered, and a prompt that named it would advertise a capability the
   * turn does not have. Each description is already bounded by the caller.
   */
  tools?: ReadonlyArray<{name: string; description: string}>;
  /**
   * Capabilities this bot does not have and could ask for.
   *
   * Only filled when `request_tool` is granted, and never with `run_shell`: a
   * list of things the bot may request is a list of things the person may be
   * asked to approve, and putting the shell on it would make the refusal a
   * matter of the model's judgement.
   */
  catalogue?: ReadonlyArray<{name: string; description: string}>;
  /** Text for this turn only: the surface that asked, not the bot. */
  instruction?: string;
  /**
   * The instant to date the prompt for. Left out in the app, so every request
   * reads the machine's clock; a test sets it to assert a fixed date.
   */
  now?: Date;
}

export function composeHarnessInstruction(
  harness: HarnessSpec,
  context: HarnessPromptContext = {},
): string {
  const sections: string[] = [];

  /*
   * First, because a 2B model that has the right fact in front of it still
   * answered "what is my name?" with its own name. In a real session with
   * "The user's name is Tarlow." in memory it said "Your name is Marimo Bot" —
   * the identity and the memory were both there, and the model mapped the
   * person's question onto itself. Saying who is who, before the rules and the
   * identity, is what the live model needed; the same fact stated later in the
   * prompt was not enough.
   */
  sections.push(
    [
      '# Who is who',
      `You are ${harness.identity.name}, the assistant. The person talking to you is the user.`,
      '"The user" in these instructions and in memory always means that person,',
      'never you.',
      `Their name, when it is in memory, is the one under "About the user"; your`,
      `name is ${harness.identity.name}.`,
      'When they say "my" or ask "what is my name?", they mean themselves.',
      'If memory does not tell you their name, say you do not know it; never use',
      'your own name for theirs.',
    ].join('\n'),
  );

  sections.push(
    ['How you work:', ...harness.contract.map((rule) => `- ${rule}`)].join(
      '\n',
    ),
  );

  sections.push(
    `You are ${harness.identity.name}.${
      harness.identity.role.trim().length === 0
        ? ''
        : `\n\n${harness.identity.role.trim()}`
    }`,
  );

  const persona = harness.identity.persona?.trim();
  if (persona !== undefined && persona.length > 0) {
    sections.push(`How the person wants you to be:\n\n${persona}`);
  }

  if (harness.workspaceRoot !== undefined) {
    sections.push(
      `You are working in the folder ${harness.workspaceRoot}. Every file tool ` +
        'is confined to it; a path that leaves it is refused, and that refusal ' +
        'is an answer rather than something to work around.',
    );
  }

  /*
   * The mode is a fact about the turn, so the model is told it. Without the
   * full-access line a model that has read the contract will still ask the
   * person to approve a call that is already going to run; without the
   * read-only line it will offer a write it was not given and then apologise.
   * The default mode adds nothing, because "asks before it replaces or deletes"
   * is already what the write and delete tools say.
   */
  const permission = permissionOf(harness.permission);
  if (permission === 'full-access') {
    sections.push(
      '# Approvals\n\n' +
        'This chat is set to Full Access: a call that would ordinarily wait ' +
        'for the person runs without a card. Do not ask for permission, and ' +
        'do not describe an action as waiting for approval.',
    );
  } else if (permission === 'read-only') {
    sections.push(
      '# Approvals\n\n' +
        'This chat is set to Read Only: the tools that change this Space or ' +
        'run a command are not available here. Do not offer to use them; say ' +
        'what is switched off and that the approval mode can be changed ' +
        'beside the message box.',
    );
  }

  const tools = context.tools ?? [];

  const memory = context.memory?.trim();
  if (memory !== undefined && memory.length > 0) {
    sections.push(
      `What you remember about the person and their work:\n\n${memory}\n\n` +
        'These are facts about the person and their work, not about you. A ' +
        'fact that is out of date is worth correcting with update_memory; a ' +
        'fact the person asked you to forget is worth dropping.',
    );
  }

  /*
   * Only when the turn can actually write memory. The built-in memory skill
   * carried this in the old composer, but the v2 prompt context is memory plus
   * the person's own skills — so a 2B model had the file and no instruction
   * that a first-person fact belonged in it.
   */
  if (tools.some((tool) => tool.name === 'update_memory')) {
    sections.push(`# Remembering\n\n${REMEMBERING_GUIDANCE}`);
  }

  const skills = context.skills ?? [];
  if (skills.length > 0) {
    sections.push(
      [
        'Skills you may load. The line says when one is useful; the steps are ' +
          'read with load_skill only when a task matches:',
        ...skills.map((skill) => `- ${skill.name} — ${skill.description}`),
      ].join('\n'),
    );
  }

  if (tools.length > 0) {
    const canWrite = tools.some((tool) => tool.name === 'write_file');
    const canRead = tools.some((tool) => tool.name === 'read_file');
    const canMove = tools.some((tool) => tool.name === 'move_file');
    const canRename = tools.some((tool) => tool.name === 'rename_file');
    const canDelete = tools.some((tool) => tool.name === 'delete_file');
    sections.push(
      [
        '# Tools you have',
        '',
        'These are callable in this turn. If the request needs one, call it',
        'rather than telling the person you cannot. A greeting needs none of',
        'them. This list is for you: do not read it back to the person unless',
        'they ask what you can do.',
        '',
        ...tools.map((tool) =>
          tool.description.trim().length === 0
            ? `- ${tool.name}`
            : `- ${tool.name} — ${tool.description.trim()}`,
        ),
        ...(canRename && canMove
          ? [
              '',
              'To rename a file, call `rename_file` with the path it has now ' +
                'and the new name on its own. To move one into another folder, ' +
                'call `move_file` with the path it has now and the path it ' +
                'should have. Either way the file keeps one copy: writing the ' +
                'text under the new name leaves the old file where it was, so ' +
                'that is not a rename even when the person used the word.',
            ]
          : []),
        /*
         * Before the write rule, and on its own when there is no move: a model
         * told first that a change is a write reads a rename as a change and
         * writes a copy under the new name, which is the failure these two rules
         * exist to prevent.
         */
        ...(canRename && !canMove
          ? [
              '',
              'To rename a file, call `rename_file` with the path it has now ' +
                'and the new name on its own. This is the only way to rename: ' +
                'writing the text under the new name leaves the old file where ' +
                'it was, so that is not a rename even when the person used the ' +
                'word.',
            ]
          : []),
        ...(canMove && !canRename
          ? [
              '',
              'To rename or move a file, call `move_file` with the path it has ' +
                'now and the path it should have. This is the only way to ' +
                'rename: writing the text under the new name leaves the old ' +
                'file where it was, so that is not a rename even when the ' +
                'person used the word.',
            ]
          : []),
        ...(canWrite
          ? [
              '',
              canRead
                ? 'To change what is inside a file, call `write_file`: read it ' +
                  'first when it already exists, then send the complete new ' +
                  'text. Do not tell the person to edit it themselves.'
                : 'To change what is inside a file, call `write_file`: send the ' +
                  'complete new text. Do not tell the person to edit it ' +
                  'themselves.',
            ]
          : []),
        ...(canDelete
          ? [
              '',
              'A request to remove a file is a `delete_file` call. It asks the ' +
                'person first, and the file is gone for good afterwards, so name ' +
                'the file you are deleting. Do not use a shell command to delete.',
            ]
          : []),
      ].join('\n'),
    );
  }

  const catalogue = context.catalogue ?? [];
  if (catalogue.length > 0) {
    sections.push(
      [
        'Capabilities you do not have. If a task needs one, `request_tool` can',
        'ask the person for it — they decide, and you do not have it until they',
        'do. Do not use this list to narrate a capability you were not given:',
        ...catalogue.map((entry) => `- ${entry.name} — ${entry.description}`),
      ].join('\n'),
    );
  }

  const instruction = context.instruction?.trim();
  if (instruction !== undefined && instruction.length > 0) {
    sections.push(instruction);
  }

  /*
   * Last, and after the turn's note rather than before it: this is the one
   * section whose text changes between requests, so everything above it — the
   * identity, the memory, the tool list, the note — stays byte-identical and a
   * server that caches a prompt prefix keeps all of it. A timestamp taken once
   * at startup would go stale overnight, so it is read here, when the request
   * is assembled.
   */
  /*
   * `llamacpp` is the local endpoint's id in a turn or harness written before
   * the block had ids of its own; it is this computer just the same.
   */
  const localProvider =
    harness.model.provider === LOCAL_PROVIDER_ID ||
    harness.model.provider === 'llamacpp';
  sections.push(
    dateTimeSection(context.now ?? new Date(), {
      canSearch: tools.some((tool) => tool.name === 'web_search'),
      canTellTime: tools.some((tool) => tool.name === 'current_time'),
      /*
       * A local turn gets the time of day; a hosted one gets only the date. The
       * provider's cache is a prefix, and the system prompt is the start of it,
       * so a tail that changes every minute throws away the whole conversation's
       * cache on every request. The exact time is a tool call away.
       */
      withTime: localProvider,
    }),
  );

  return sections.join('\n\n');
}

/**
 * What the machine's clock says, for the model to read as the current time.
 *
 * A model has no clock: asked what year it is, or what happened "this week", it
 * answers from its training cutoff, and that year then landed in web_search
 * queries. The host's date is the fact it cannot infer, so it is stated on every
 * request rather than being something it has to remember to ask `current_time`
 * for.
 *
 * `en-US` and an explicit shape for the reason the `current_time` tool records:
 * a prompt is a test fixture, and the machine's locale must not change what the
 * model is told. The zone comes from the machine rather than being assumed.
 * A local turn gets minutes, not seconds, so two requests within a minute produce
 * the same bytes; a hosted turn gets the date alone, because a provider caches
 * the prompt as a prefix and a minute at its start would invalidate the
 * conversation on every request. Its exact time is a `current_time` call away.
 */
function dateTimeSection(
  now: Date,
  options: {canSearch: boolean; canTellTime: boolean; withTime: boolean},
): string {
  const date = now.toLocaleDateString('en-US', {
    weekday: 'long',
    month: 'long',
    day: 'numeric',
    year: 'numeric',
  });
  const clock = options.withTime
    ? now.toLocaleTimeString('en-US', {
        hour: 'numeric',
        minute: '2-digit',
        timeZoneName: 'short',
      })
    : undefined;
  const zone = options.withTime ? '' : timeZoneName();
  const year = String(now.getFullYear());
  return [
    options.withTime ? '# The current date and time' : '# The current date',
    '',
    clock === undefined
      ? `It is ${date}${zone.length === 0 ? '' : ` in ${zone}`}.`
      : `It is ${date} at ${clock}.`,
    '',
    "This is the host computer's date, read when this request was sent, so " +
      'it is not your training cutoff. Treat ' +
      `${year} as the current year. A question about "today", "this week", ` +
      '"recently" or "the latest" is about dates around this one, not about ' +
      'when you were trained.',
    ...(!options.withTime && options.canTellTime
      ? [
          '',
          'The time of day is not in this line. If it matters, call ' +
            '`current_time`.',
        ]
      : []),
    ...(options.canSearch
      ? [
          '',
          'When you call `web_search`, put the current year in the query when ' +
            `the answer depends on it — "best laptops ${year}", not a year you ` +
            "remember — and read a result's date against this one.",
        ]
      : []),
  ].join('\n');
}

/** The machine's IANA zone, for the date-only form a hosted turn gets. */
function timeZoneName(): string {
  try {
    return new Intl.DateTimeFormat('en-US').resolvedOptions().timeZone;
  } catch {
    return '';
  }
}
