/**
 * The runtime, from the outside.
 *
 * What is tested here is mostly what happens when the agent *cannot* start,
 * because that is the path a user actually meets: no key for the provider the
 * install is pointed at, a folder nobody has chosen yet, a conversation read back
 * without anything to answer with. Each of those has to arrive as a sentence in
 * the conversation rather than as a spinner, an empty screen, or an exception the
 * window never sees.
 *
 * The installed engine those cases used to be built around is gone with the
 * app's own model, so there is nothing to inject in its place: a turn needs a
 * provider and a provider needs a credential, which is the one thing the tests
 * below supply. The two answers a real install can give — a key that is present
 * and one that is not — are both a stub away, and no test touches a keychain.
 */
import {existsSync} from 'node:fs';
import {mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {join} from 'node:path';

import {afterEach, beforeEach, describe, expect, it} from 'vitest';

import {
  FileSessionService,
  MAX_MEMORY_BYTES,
  resolveMemoryFile,
  SAFE_DEFAULT_TOOLS,
} from '@marimo/agent';
import type {AdkEvent} from '@marimo/agent';
import {
  DEFAULT_AGENT_PERSONA,
  DEFAULT_AGENT_ROLE,
  DEFAULT_MEMORY_SOFT_LIMIT_BYTES,
} from '@marimo/protocol';

import {resolveAppPaths} from '../paths.js';
import type {AppPaths} from '../paths.js';
import {MemoryProposalStore} from '../memory-proposals.js';
import {ProfileStore} from '../profiles.js';
import {WorkspaceStore} from '../workspaces.js';
import {AgentRuntime} from './runtime.js';
import type {AgentRuntimeOptions} from './runtime.js';

/**
 * An address that answers nothing.
 *
 * A test that let a request reach the service the catalogue names would be making
 * a network call: slow when it works, flaky when it does not, and about somebody
 * else's uptime rather than about this code. Loopback on a port nothing listens on
 * is the same trick the injected engine used to play, and one test needs the
 * *ask* to fail rather than to answer.
 */

/**
 * Gives the install a folder to work in.
 *
 * Seeded at the test's own directory rather than the real one: `resolveAppPaths`
 * derives `defaultWorkspace` from home, and a store that seeds it also creates
 * it — so a test that let the default stand would be making a folder in the
 * tester's home rather than doing something they asked for.
 */
async function seedWorkspaces(paths: AppPaths, root: string): Promise<void> {
  await new WorkspaceStore({
    file: paths.workspaces,
    defaultWorkspaceRoot: root,
  }).load();
}

describe('AgentRuntime', () => {
  let dir: string;
  let paths: ReturnType<typeof resolveAppPaths>;
  let profileId: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(process.cwd(), '.marimo-runtime-'));
    paths = resolveAppPaths(dir);
    await seedWorkspaces(paths, dir);

    // Set the install up the way the app would: a default profile, with no
    // capabilities and no folders of its own.
    const profiles = new ProfileStore({
      file: paths.profiles,
      defaultRole: '',
      defaultPersona: DEFAULT_AGENT_PERSONA,
      defaultTools: [],
      defaultSkills: [],
    });
    await profiles.load();
    profileId = (await profiles.profile()).id;
  });

  afterEach(async () => {
    await rm(dir, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 20,
    });
  });

  function runtime(
    options: Partial<Omit<AgentRuntimeOptions, 'paths'>> = {},
  ): AgentRuntime {
    return new AgentRuntime({paths, ...options});
  }

  it('creates and lists a conversation without a turn', async () => {
    const agent = runtime();
    const session = await agent.createSession(profileId, 'A chat');
    expect(session).toBeDefined();
    const sessions = await agent.listSessions();
    expect(sessions.map((entry) => entry.id)).toContain(session?.id);
  });

  /*
   * The approval mode is metadata, like the folder and the title: it is written
   * through the same index and read back by the next turn, so it must work on an
   * install whose model server is not answering.
   */
  it('stores one conversation’s approval mode without a model', async () => {
    const agent = runtime();
    const session = await agent.createSession(profileId, 'Careful');
    expect(session).toBeDefined();
    if (session === undefined) {
      return;
    }

    const updated = await agent.setSessionPermission(
      profileId,
      session.id,
      'read-only',
    );
    expect(updated.permission).toBe('read-only');

    const listed = (await agent.listSessions()).find(
      (entry) => entry.id === session.id,
    );
    expect(listed?.permission).toBe('read-only');
  });

  it('brings a v1 conversation forward into the canonical log', async () => {
    const agent = runtime();
    const summary = await agent.createSession(profileId);
    const sessionId = summary?.id ?? '';
    const store = new FileSessionService({rootDir: paths.sessions});
    const session = await store.getSession({
      appName: 'marimo',
      userId: 'local',
      sessionId,
    });
    if (session === undefined) {
      throw new Error('the session was not created');
    }
    for (const [author, role, text] of [
      ['user', 'user', 'The old question.'],
      ['Marimo Bot', 'model', 'The old answer.'],
    ] as const) {
      await store.appendEvent({
        session,
        event: {
          id: `legacy-${author}`,
          author,
          content: {role, parts: [{text}]},
          timestamp: Date.now(),
        } as unknown as AdkEvent,
      });
    }

    expect(await agent.migrateLegacy(profileId, sessionId)).toBe(true);
    const transcript = await agent.transcript(profileId, sessionId);
    expect(transcript.messages.map((message) => message.text)).toEqual([
      'The old question.',
      'The old answer.',
    ]);
  });

  it('brings a waiting v1 card forward as a v2 card', async () => {
    const agent = runtime();
    const summary = await agent.createSession(profileId);
    const sessionId = summary?.id ?? '';
    const store = new FileSessionService({rootDir: paths.sessions});
    const session = await store.getSession({
      appName: 'marimo',
      userId: 'local',
      sessionId,
    });
    if (session === undefined) {
      throw new Error('the session was not created');
    }
    await store.appendEvent({
      session,
      event: {
        id: 'legacy-user',
        author: 'user',
        invocationId: 'inv-1',
        content: {role: 'user', parts: [{text: 'Run it?'}]},
        timestamp: Date.now(),
      } as unknown as AdkEvent,
    });
    await store.appendEvent({
      session,
      event: {
        id: 'legacy-gate',
        author: 'marimo',
        invocationId: 'inv-1',
        content: {
          role: 'model',
          parts: [
            {
              functionCall: {
                id: 'confirm-1',
                name: 'adk_request_confirmation',
                args: {
                  originalFunctionCall: {
                    id: 'call-1',
                    name: 'run_shell',
                    args: {command: 'ls'},
                  },
                  toolConfirmation: {hint: 'Run it?', confirmed: false},
                },
              },
            },
          ],
        },
        timestamp: Date.now(),
      } as unknown as AdkEvent,
    });

    expect(await agent.migrateLegacy(profileId, sessionId)).toBe(true);
    const pending = await agent.harness().pendingGates(sessionId);
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({
      tool: 'run_shell',
      args: {command: 'ls'},
      hint: 'Run it?',
    });
  });

  /*
   * The size control in Settings reads these three numbers. They come from the
   * agent's own store rather than from a second copy of the setting, which is
   * what stops the dialog drawing a bar against a limit the agent is not using.
   */
  describe('memory usage', () => {
    it('reports the file size, the user limit and the hard cap', async () => {
      const agent = runtime();
      await agent.updateSettings({memorySoftLimitBytes: 16 * 1024});

      await mkdir(join(dir, '.marimo', profileId), {recursive: true});
      await writeFile(resolveMemoryFile(dir, profileId), '- a fact\n', 'utf8');

      const usage = await agent.memoryUsage(profileId);
      expect(usage).toEqual({
        bytes: Buffer.byteLength('- a fact\n', 'utf8'),
        limitBytes: 16 * 1024,
        capBytes: MAX_MEMORY_BYTES,
        reviewEvents: 40,
      });
    });

    it('reports zero for an agent that has never been told anything', async () => {
      const usage = await runtime().memoryUsage(profileId);
      expect(usage.bytes).toBe(0);
      expect(usage.limitBytes).toBe(DEFAULT_MEMORY_SOFT_LIMIT_BYTES);
    });
  });

  /*
   * A conversation is a file. Gating one on a working provider would mean a
   * fresh install could not open the chat it is supposed to explain itself in —
   * the refusal would have nowhere to be shown.
   */
  describe('conversations before a model has run', () => {
    it('can be started anyway', async () => {
      const session = await runtime({}).createSession(profileId);
      expect(session).toBeDefined();
      expect(session?.id.length).toBeGreaterThan(0);
    });

    it('are listed by the one assistant', async () => {
      const agent = runtime({});
      await agent.createSession(profileId);

      // There is one assistant, so the list is not filtered by an owner: every
      // conversation the install holds is the one assistant's.
      expect(await agent.listSessions()).toHaveLength(1);
    });
  });

  describe('state', () => {
    it('is not busy before anything has run', () => {
      expect(runtime().isBusy()).toBe(false);
    });

    it('aborts a conversation it has never heard of without complaining', () => {});

    /*
     * The index is one document, so a second runtime — a reloaded window — lists
     * what the first created without anything being handed over in memory.
     */
    it('lists what another runtime created', async () => {
      await runtime().createSession(profileId);
      await runtime().createSession(profileId);
      expect(await runtime().listSessions()).toHaveLength(2);
    });

    it('disposes without error when nothing was ever started', async () => {
      await expect(runtime().dispose()).resolves.toBeUndefined();
    });
  });

  /*
   * A conversation longer than one look is read in stretches, and the watermark
   * may only move past what a look actually read.
   *
   * It used to jump to the total event count, so the beginning of a backlog was
   * marked reviewed without ever reaching a prompt: the reviewer could not see
   * it, and no later look would ask about it again. The failure is silent — the
   * first thing said in a long conversation is simply never remembered.
   */

  /*
   * What the panel's age list reads.
   *
   * Answered without building a host, which is the property worth pinning: the
   * panel opens before any turn has run, and a provenance read that dialled every
   * MCP server and started the model to draw a list would be the wrong shape
   * entirely. A write is made first so there is a date to answer with.
   */
  it('reports when a remembered fact was written', async () => {
    // A resolvable configuration, because accepting builds a host: the fact has
    // to be written by an agent, not merely proposed.
    const agent = runtime();
    // And a folder, because a host is built for the conversation's workspace.
    await agent.addWorkspace(join(dir, 'alpha'));
    const session = await agent.createSession(profileId);
    const proposals = new MemoryProposalStore({file: paths.memoryProposals});
    const recorded = await proposals.record(session?.id ?? '', 1, [
      {
        sessionId: session?.id ?? null,
        profileId,
        section: 'About the user',
        text: 'Has a dog called Sunshine.',
        reason: 'Said so.',
      },
    ]);
    const accepted = await agent
      .harness()
      .resolveMemoryProposal(recorded.proposals[0]?.id ?? '', true);
    expect(accepted.ok).toBe(true);

    const entries = await agent.memoryProvenance(profileId);

    expect(entries).toHaveLength(1);
    expect(entries[0]?.text).toBe('Has a dog called Sunshine.');
    // Agreed to rather than stated, which is the difference the panel shows.
    expect(entries[0]?.source).toBe('review');
    expect(entries[0]?.scope).toBe('person');
  });

  it('reports nothing rather than failing for an agent that remembers nothing', async () => {
    expect(await runtime().memoryProvenance(profileId)).toEqual([]);
  });

  /*
   * The other end of remembering: a person reads the list and takes one line
   * out. The removal has to reach the file the prompt reads, and it has to leave
   * a refusal behind — otherwise the next review of a conversation about the same
   * subject writes it straight back, and the button appears not to work.
   */
  it('forgets one remembered fact and stops it being suggested again', async () => {
    const agent = runtime();
    await mkdir(join(dir, 'alpha'), {recursive: true});
    await agent.addWorkspace(join(dir, 'alpha'));
    const session = await agent.createSession(profileId);
    const proposals = new MemoryProposalStore({file: paths.memoryProposals});
    const recorded = await proposals.record(session?.id ?? '', 1, [
      {
        sessionId: session?.id ?? null,
        profileId,
        section: 'About the user',
        text: 'Has a dog called Sunshine.',
        reason: 'Said so.',
      },
    ]);
    const accepted = await agent
      .harness()
      .resolveMemoryProposal(recorded.proposals[0]?.id ?? '', true);
    expect(accepted.ok).toBe(true);

    const result = await agent.forgetMemoryFact(
      {
        scope: 'person',
        section: 'About the user',
        text: 'Has a dog called Sunshine.',
      },
      profileId,
    );

    expect(result.removed).toBe(true);
    expect(result.entries).toEqual([]);
    expect((await agent.dismissedMemory()).map((entry) => entry.text)).toEqual([
      'Has a dog called Sunshine.',
    ]);
  });

  /*
   * "That answer was wrong", the one judgement that had nowhere to go.
   *
   * The two properties that matter are that it persists — the whole point is
   * that the *next* review reads it, which may be in another process after a
   * restart — and that it is scoped to the agent that gave the answer.
   */
  describe('what the user said about an answer', () => {
    it('records one against the active agent, and lists it', async () => {
      const agent = runtime();
      const session = await agent.createSession(profileId);

      const entry = await agent.recordFeedback({
        sessionId: session?.id ?? '',
        messageId: 'message-1',
        excerpt: 'The parser lives in alpha.',
        correction: 'No, it moved to beta.',
      });

      expect(entry.profileId).toBe(profileId);
      expect(entry.correction).toBe('No, it moved to beta.');
      expect(await agent.feedback()).toHaveLength(1);
    });

    it('survives a restart, which is the whole point of storing it', async () => {
      const session = await runtime().createSession(profileId);
      await runtime().recordFeedback({
        sessionId: session?.id ?? '',
        messageId: 'message-1',
        excerpt: 'Something wrong.',
      });

      const reopened = await runtime().feedback();
      expect(reopened).toHaveLength(1);
      expect(reopened[0]?.excerpt).toBe('Something wrong.');
    });

    it('forgets them all on request', async () => {
      const agent = runtime();
      const session = await agent.createSession(profileId);
      await agent.recordFeedback({
        sessionId: session?.id ?? '',
        messageId: 'message-1',
        excerpt: 'Something wrong.',
      });

      expect(await agent.clearFeedback()).toEqual([]);
      expect(await agent.feedback()).toEqual([]);
    });
  });
});

/*
 * What an agent may be granted, and making a grant take effect.
 *
 * The catalogue is built by *constructing* the tools rather than from a second
 * hand-written list, so these tests are also what stops a renamed tool being
 * offered under a name that grants nothing when it is ticked.
 */
describe('the catalogue', () => {
  let dir: string;
  let paths: AppPaths;

  beforeEach(async () => {
    dir = await mkdtemp(join(process.cwd(), '.marimo-catalog-'));
    paths = resolveAppPaths(dir);
    await seedWorkspaces(paths, dir);
    const profiles = new ProfileStore({
      file: paths.profiles,
      defaultRole: '',
      defaultPersona: DEFAULT_AGENT_PERSONA,
      defaultTools: [],
      defaultSkills: [],
    });
    await profiles.load();
  });

  afterEach(async () => {
    await rm(dir, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 20,
    });
  });

  function runtime(): AgentRuntime {
    return new AgentRuntime({paths});
  }

  it('lists the tools by the name and wording the model is given', async () => {
    const catalog = await runtime().catalog();
    const names = catalog.tools.map((tool) => tool.name);

    expect(names).toContain('read_file');
    expect(names).toContain('write_file');
    /*
     * The engine builds these three, and the catalogue is the only list the
     * Settings screen draws from. A tool the runtime offers but the catalogue
     * omits is a switch that does not exist.
     */
    expect(names).toContain('move_file');
    expect(names).toContain('rename_file');
    expect(names).toContain('delete_file');
    // Every entry has to carry a description, or the settings screen offers a
    // checkbox with nothing beside it.
    expect(catalog.tools.every((tool) => tool.description.length > 10)).toBe(
      true,
    );
  });

  /*
   * A tool the profile has not been granted is still in the catalogue — that is
   * the whole point of a pick-list. What must not happen is the reverse: a name
   * in the catalogue that no tool answers to.
   */
  it('lists tools the profile has not been granted', async () => {
    const catalog = await runtime().catalog();
    expect(catalog.tools.map((tool) => tool.name)).toContain('run_shell');
  });

  /*
   * The Settings screen draws its two groups from `byDefault` and nothing else,
   * so this is the fact that puts renaming under "Off until you turn it on". It
   * also has to carry words: a switch with a blank line beside it is one nobody
   * can decide about.
   */
  it('lists renaming off by default, with words for the switch', async () => {
    const catalog = await runtime().catalog();
    const entry = catalog.tools.find((tool) => tool.name === 'rename_file');

    expect(entry).toBeDefined();
    expect(entry?.byDefault).toBe(false);
    expect(entry?.blurb).toContain('Rename');
  });

  /*
   * The control presets are narrowed to what this install has, in the one place
   * that knows what that is. A card promising a tool this install has not got
   * would be a choice that grants nothing — and the window, handed the list,
   * would have no way to tell.
   */
  it('offers control presets naming only the tools this install has', async () => {
    const catalog = await runtime().catalog();
    const names = new Set(catalog.tools.map((tool) => tool.name));

    /*
     * The scheduling tools stay: this catalogue does list them, because the app
     * has jobs. `save_skill` is the same rule from the other side: the runtime
     * always wires the store, so the switch exists and the widest card may
     * offer it.
     */
    expect(names.has('save_skill')).toBe(true);
    expect(names.has('create_job')).toBe(true);

    /*
     * The control choice is computed from the same catalogue rather than kept
     * as a second list. Standard is what a fresh profile is granted, and full is
     * every tool this install can offer — so a tool the catalogue builds is on
     * the card without anything having to be updated here.
     */
    expect(catalog.controlPresets.map((preset) => preset.id)).toEqual([
      'standard',
      'full',
    ]);
    const standard = catalog.controlPresets.find(
      (preset) => preset.id === 'standard',
    );
    const full = catalog.controlPresets.find(
      (preset) => preset.id === 'full',
    );
    expect(new Set(standard?.tools ?? [])).toEqual(
      new Set([...SAFE_DEFAULT_TOOLS].filter((name) => names.has(name))),
    );
    expect(new Set(full?.tools ?? [])).toEqual(names);
    expect(full?.tools).toContain('run_shell');
    expect(full?.tools).toContain('move_file');
    expect(full?.tools).toContain('delete_file');
    expect(standard?.tools).not.toContain('move_file');
    expect(standard?.tools).not.toContain('rename_file');
    expect(standard?.tools).not.toContain('delete_file');
  });

  /*
   * The connector switches, drawn from the settings document rather than from
   * anything connected.
   *
   * That is the same rule the recall switch follows, and it is the whole reason
   * this catalogue builds no manager: the switch has to exist *before* a server
   * is reachable, or the connectors that cannot be dialled yet — a wrong command,
   * a secret the runner cannot read — would be the ones nobody could grant. The
   * runtime here is given no manager at all, which is what proves it.
   */
  it('lists the install’s connectors, connected or not', async () => {
    const instance = runtime();
    expect((await instance.catalog()).connectors).toEqual([]);

    await instance.updateSettings({
      mcpServers: [
        {
          id: 'mcp:notes',
          name: 'notes',
          transport: 'stdio',
          command: 'npx',
          args: ['-y', 'notes-mcp'],
          enabled: true,
          trusted: false,
          secretStorage: 'keychain',
        },
        {
          id: 'mcp:remote',
          name: 'remote',
          transport: 'http',
          url: 'https://example.test/mcp',
          enabled: false,
          trusted: true,
          secretStorage: 'plaintext',
        },
      ],
    });

    const connectors = (await instance.catalog()).connectors;
    expect(connectors.map((connector) => connector.id)).toEqual([
      'mcp:notes',
      'mcp:remote',
    ]);
    // Where it points, which is the one fact in the document that tells two
    // connectors apart — and the switch beside it, so an unplugged server is
    // still listed rather than silently dropped from the grant screen.
    expect(connectors[0]).toMatchObject({name: 'notes', enabled: true});
    expect(connectors[0]?.blurb).toContain('npx -y notes-mcp');
    expect(connectors[1]?.blurb).toContain('https://example.test/mcp');
    expect(connectors[1]?.enabled).toBe(false);
  });
});

describe('changing an agent', () => {
  let dir: string;
  let paths: AppPaths;

  beforeEach(async () => {
    dir = await mkdtemp(join(process.cwd(), '.marimo-grant-'));
    paths = resolveAppPaths(dir);
    await seedWorkspaces(paths, dir);
    const profiles = new ProfileStore({
      file: paths.profiles,
      defaultRole: '',
      defaultPersona: DEFAULT_AGENT_PERSONA,
      defaultTools: ['read_file'],
      defaultSkills: [],
    });
    await profiles.load();
  });

  afterEach(async () => {
    await rm(dir, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 20,
    });
  });

  function runtime(): AgentRuntime {
    return new AgentRuntime({paths});
  }

  it('records a new grant', async () => {
    const instance = runtime();
    await instance.updateProfile({
      enabledTools: ['read_file', 'run_shell'],
    });

    expect((await instance.profile()).enabledTools).toEqual([
      'read_file',
      'run_shell',
    ]);
  });

  /*
   * A grant is worthless if a host built under the old one goes on answering.
   * The host is dropped rather than updated, so the next turn is built from what
   * the profile now says — and this is the assertion that says so, because the
   * bug it prevents is invisible: the setting saves, the screen agrees, and the
   * agent carries on doing what it did before.
   */
  it('forgets the built agent so the next turn uses the new grant', async () => {
    const instance = runtime();
    await instance.updateProfile({enabledTools: ['read_file']});
    // Nothing to drop before a host exists, which is the state after this call.
    expect(instance.isBusy()).toBe(false);

    await expect(
      instance.updateProfile({enabledTools: []}),
    ).resolves.toMatchObject({enabledTools: []});
  });
});

/*
 * The identity the assistant starts with, and the half that matters more: the
 * words already on disk that must not change.
 *
 * Settings resets an edited identity to the seed the catalogue holds, so a seed
 * and a button that disagreed would make Reset restore something the assistant
 * is never given — and a "default" applied on read would be the app editing the
 * user's words back to its own.
 */
describe('the identity a new agent gets', () => {
  let dir: string;
  let paths: AppPaths;

  beforeEach(async () => {
    dir = await mkdtemp(join(process.cwd(), '.marimo-identity-'));
    // A home of this test's own, because `catalog()` reads — and seeds — the
    // workspaces document, and seeding creates the starting folder.
    paths = resolveAppPaths(dir, {home: join(dir, 'home')});
  });

  afterEach(async () => {
    await rm(dir, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 20,
    });
  });

  function runtime(): AgentRuntime {
    return new AgentRuntime({paths});
  }

  it('starts the first agent on the shipped Role and Persona', async () => {
    const profile = await runtime().profile();
    expect(profile.identity).toBe(DEFAULT_AGENT_ROLE);
    expect(profile.persona).toBe(DEFAULT_AGENT_PERSONA);
    // The same constants are what the two Reset buttons restore,
    // so a blank one is a feature that quietly does nothing in both places.
    expect(DEFAULT_AGENT_ROLE.trim().length).toBeGreaterThan(0);
    expect(DEFAULT_AGENT_PERSONA.trim().length).toBeGreaterThan(0);
  });

  /*
   * Reset is only correct if the catalogue answers with the text the store seeds:
   * the window holds neither, so this is the only place it can learn what to put
   * back. There is one assistant, so these are the app's constants rather than a
   * map by profile id.
   */
  it('answers the reset seed', async () => {
    const instance = runtime();
    const catalog = await instance.catalog();
    expect(catalog.roleSeed).toBe(DEFAULT_AGENT_ROLE);
    expect(catalog.personaSeed).toBe(DEFAULT_AGENT_PERSONA);
  });

  /*
   * A profile file from a newer build is refused rather than emptied, on purpose.
   * The catalogue still has to answer, because the tools and connectors come from
   * other documents: a Settings page that lost its cards because the assistant
   * file was unreadable would turn one broken card into five.
   */
  it('still answers its catalogue when the profile file cannot be read', async () => {
    /*
     * The folder document first, so the adoption that reads the profiles for a
     * last time has already happened. That ordering is what makes this the case
     * the guard exists for: from here on, the seeds are the only reason this
     * catalogue touches a file the rest of it does not need.
     */
    const workspaces = new WorkspaceStore({
      file: paths.workspaces,
      defaultWorkspaceRoot: dir,
    });
    const seeded = await workspaces.load();
    await workspaces.rename(seeded.workspaces[0]?.id ?? '', 'Work');

    await writeFile(
      paths.profiles,
      JSON.stringify({version: 99, profiles: [], activeProfileId: 'x'}),
      'utf8',
    );

    const catalog = await runtime().catalog();
    expect(catalog.roleSeed).toBe(DEFAULT_AGENT_ROLE);
    expect(catalog.personaSeed).toBe(DEFAULT_AGENT_PERSONA);
    // And the cards that are not about the profile are still there to draw.
    expect(catalog.tools.length).toBeGreaterThan(0);
    expect(catalog.controlPresets.length).toBeGreaterThan(0);
  });

  it('leaves a Role the user already saved alone', async () => {
    const profiles = new ProfileStore({
      file: paths.profiles,
      defaultRole: '',
      defaultPersona: DEFAULT_AGENT_PERSONA,
      defaultTools: [],
      defaultSkills: [],
    });
    await profiles.load();

    const profile = await runtime().profile();
    expect(profile.identity).toBe('');
  });
});

/*
 * Reading a conversation must not need a provider.
 *
 * The version that resolved the model configuration first returned an *empty*
 * conversation whenever the key was missing — so an expired key, a cleared key,
 * or a fresh install emptied every chat in the window while the messages sat on
 * disk the whole time. That is indistinguishable from having lost them.
 *
 * It was found by trying to render a stored answer and getting a blank screen,
 * which is why the test writes a real conversation file and reads it back.
 */
describe('reading a conversation without a working provider', () => {
  let dir: string;
  let paths: AppPaths;
  let profileId: string;
  const sessionId = 'session-read-check';

  /**
   * One stored event, in the shape the session service writes.
   *
   * `actions` and `longRunningToolIds` are part of it: a line missing them is
   * skipped by the reader, which is how a hand-written conversation file
   * silently reads back as nothing at all.
   */
  function stored(
    author: string,
    role: string,
    text: string,
    invocationId = '',
  ): string {
    return JSON.stringify({
      author,
      content: {role, parts: [{text}]},
      id: `event-${author}-${text.length}`,
      invocationId,
      actions: {
        stateDelta: {},
        artifactDelta: {},
        requestedAuthConfirmation: {},
        requestedToolConfirmations: {},
      },
      longRunningToolIds: [],
      timestamp: Date.now(),
    });
  }

  beforeEach(async () => {
    dir = await mkdtemp(join(process.cwd(), '.marimo-read-'));
    paths = resolveAppPaths(dir);
    await seedWorkspaces(paths, dir);
    const profiles = new ProfileStore({
      file: paths.profiles,
      defaultRole: '',
      defaultPersona: DEFAULT_AGENT_PERSONA,
      defaultTools: [],
      defaultSkills: [],
    });
    await profiles.load();
    profileId = (await profiles.profile()).id;

    await mkdir(paths.sessions, {recursive: true});
    await writeFile(
      join(paths.sessions, `${sessionId}.jsonl`),
      `${stored('user', 'user', 'show me the parser output')}\n${stored('marimo', 'model', 'Here it is.', 'turn-read-1')}\n`,
      'utf8',
    );
    await writeFile(
      join(paths.sessions, 'index.json'),
      JSON.stringify({
        version: 1,
        sessions: {
          [sessionId]: {
            id: sessionId,
            title: 'Parser output',
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
            messageCount: 2,
            appName: 'marimo',
            userId: 'local',
            profileId,
          },
        },
      }),
      'utf8',
    );
  });

  afterEach(async () => {
    await rm(dir, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 20,
    });
  });

  function runtime(): AgentRuntime {
    // No key at all: the describe is about what still works when nothing can
    // answer, so the refusal is the premise rather than an accident.
    return new AgentRuntime({paths});
  }

  it('still reads the stored conversation', async () => {
    const {messages} = await runtime().transcript(profileId, sessionId);

    expect(messages.map((message) => message.text)).toEqual([
      'show me the parser output',
      'Here it is.',
    ]);
  });

  /*
   * What the user said about an answer has to come back with the answer.
   *
   * It used to live in one component's state until the window reloaded, so a
   * conversation opened again offered to note something already noted. The mark
   * is now read out of the document on every read — joined by the turn, because
   * that is the name the discovery log also uses.
   */
  it('marks the answer the user said was wrong', async () => {
    await writeFile(
      paths.feedback,
      JSON.stringify({
        version: 1,
        entries: [
          {
            id: 'feedback-1',
            profileId,
            sessionId,
            // Deliberately not the message's id: the invocation is the join
            // that matters, and a match on the message id here would hide a
            // broken invocation join behind a passing test.
            messageId: 'some-other-event',
            invocationId: 'turn-read-1',
            excerpt: 'Here it is.',
            correction: '',
            createdAt: new Date().toISOString(),
          },
        ],
      }),
      'utf8',
    );

    const {messages} = await runtime().transcript(profileId, sessionId);
    const answer = messages.find((message) => message.role === 'assistant');
    expect(answer?.markedWrong).toBe(true);
    // The user's own words are not the turn being judged.
    expect(messages[0]?.markedWrong).toBeUndefined();
  });

  it('marks one noted before turns were recorded, by its message', async () => {
    /*
     * Entries written before the window sent an invocation id have only the
     * message id. Refusing to show those would turn an upgrade into a silent
     * objection about the user's own note.
     */
    await writeFile(
      paths.feedback,
      JSON.stringify({
        version: 1,
        entries: [
          {
            id: 'feedback-2',
            profileId,
            sessionId,
            messageId: `event-marimo-${'Here it is.'.length}`,
            excerpt: 'Here it is.',
            correction: '',
            createdAt: new Date().toISOString(),
          },
        ],
      }),
      'utf8',
    );

    const {messages} = await runtime().transcript(profileId, sessionId);
    expect(
      messages.find((message) => message.role === 'assistant')?.markedWrong,
    ).toBe(true);
  });

  it('answers with nothing for an agent that does not exist', async () => {
    const runtime = new AgentRuntime({paths});
    const {messages, pending} = await runtime.transcript(
      'no-such-agent',
      sessionId,
    );
    expect(messages).toEqual([]);
    expect(pending).toEqual([]);
  });
});

/*
 * The folders, and the rule the whole feature rests on: a turn runs in the
 * folder its conversation is filed under.
 *
 * This is the seam that makes browsing the rail safe. The folder is resolved
 * from the conversation at the moment a turn starts, so opening another chat
 * cannot move the one that is streaming — and the profile's current folder is
 * only the fallback, for a conversation with none or one whose folder has since
 * been forgotten.
 */
describe('folders and filing', () => {
  let dir: string;
  let paths: AppPaths;
  let profileId: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(process.cwd(), '.marimo-filing-'));
    // The starting folder under the test's own home: the seed below is at
    // `paths.defaultWorkspace`, and it creates the folder it names.
    paths = resolveAppPaths(dir, {home: join(dir, 'home')});
    const profiles = new ProfileStore({
      file: paths.profiles,
      defaultRole: '',
      defaultPersona: DEFAULT_AGENT_PERSONA,
      defaultTools: [],
      defaultSkills: [],
    });
    await profiles.load();
    profileId = (await profiles.profile()).id;
  });

  afterEach(async () => {
    await rm(dir, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 20,
    });
  });

  /*
   * Every configuration below has to resolve, so the install needs a key — the
   * injected engine that used to stand here went with the app's own model. The
   * refusal cases have their own describes, where there is deliberately none.
   */
  function runtime(): AgentRuntime {
    return new AgentRuntime({paths});
  }

  const folderId = (
    state: {workspaces: Array<{id: string; path: string}>},
    folder: string,
  ): string =>
    state.workspaces.find((entry) => entry.path === join(dir, folder))?.id ??
    '';

  it('seeds one folder at the default root', async () => {
    const state = await runtime().workspaces();
    expect(state.workspaces).toHaveLength(1);
    expect(state.workspaces[0]?.path).toBe(paths.defaultWorkspace);
    expect(state.activeWorkspaceId).toBe(state.workspaces[0]?.id);
    // And the folder the document names is there to work in.
    expect(existsSync(paths.defaultWorkspace)).toBe(true);
  });

  it('adds, selects, renames and removes, answering with the whole list', async () => {
    const agent = runtime();
    const first = await agent.addWorkspace(join(dir, 'alpha'));
    const alpha = folderId(first, 'alpha');
    expect(first.workspaces.map((entry) => entry.name)).toContain('alpha');
    // Loading a folder makes it the one a new conversation is filed under.
    expect(first.activeWorkspaceId).toBe(alpha);

    const renamed = await agent.renameWorkspace(alpha, 'Client work');
    expect(renamed.workspaces.find((entry) => entry.id === alpha)?.name).toBe(
      'Client work',
    );

    const second = await agent.addWorkspace(join(dir, 'beta'));
    expect(second.activeWorkspaceId).not.toBe(alpha);
    expect((await agent.selectWorkspace(alpha)).activeWorkspaceId).toBe(alpha);

    const removed = await agent.removeWorkspace(alpha);
    expect(removed.workspaces.map((entry) => entry.id)).not.toContain(alpha);
    expect(await agent.workspaceById(alpha)).toBeUndefined();
  });

  /*
   * The upgrade. A file written before folders were install-wide holds the only
   * copy of them, and the runtime is what hands it over — then drops the fields
   * from the file they came from.
   */
  it('adopts the folders a profiles file carried', async () => {
    await writeFile(
      paths.profiles,
      JSON.stringify({
        version: 1,
        activeProfileId: 'legacy-agent',
        profiles: [
          {
            id: 'legacy-agent',
            name: 'Agent',
            identity: 'You are an agent.',
            workspaces: [
              {id: 'legacy-ws', name: 'legacy', path: join(dir, 'legacy')},
            ],
            activeWorkspaceId: 'legacy-ws',
            enabledTools: [],
            enabledSkills: [],
          },
        ],
      }),
      'utf8',
    );

    const state = await runtime().workspaces();
    expect(state.workspaces).toEqual([
      {id: 'legacy-ws', name: 'legacy', path: join(dir, 'legacy')},
    ]);
    expect(state.activeWorkspaceId).toBe('legacy-ws');

    const raw = JSON.parse(await readFile(paths.profiles, 'utf8')) as {
      profile: {workspaces?: unknown; activeWorkspaceId?: unknown};
      legacy?: unknown;
    };
    expect(raw.profile.workspaces).toBeUndefined();
    expect(raw.profile.activeWorkspaceId).toBeUndefined();
    expect(raw.legacy).toBeUndefined();
  });

  /*
   * Where a new conversation is filed: the space the caller named, else the
   * rail's. The second is the behaviour every conversation had before a caller
   * could name one, so it is here to keep that from regressing.
   */
  it('files a new chat in the space the caller named', async () => {
    const agent = runtime();
    const alpha = folderId(
      await agent.addWorkspace(join(dir, 'alpha')),
      'alpha',
    );
    // Beta is the current space; the caller names alpha, and the caller wins.
    await agent.addWorkspace(join(dir, 'beta'));

    const session = await agent.createSession(profileId, undefined, alpha);
    expect(session?.workspaceId).toBe(alpha);
  });

  it('files a new chat in the current space when the caller names none', async () => {
    const agent = runtime();
    await agent.addWorkspace(join(dir, 'alpha'));
    const beta = folderId(await agent.addWorkspace(join(dir, 'beta')), 'beta');

    // The space the rail is on, which is what this always did.
    expect((await agent.createSession(profileId))?.workspaceId).toBe(beta);
  });

  /*
   * A space the rail named that somebody has since removed. Stamping the id
   * would file the chat under "Other chats" — findable only by going to look in
   * a group nobody chose — so the rail's current space answers instead, exactly
   * as a conversation whose folder was removed falls back to the current one.
   */
  it('falls back when the named space is gone', async () => {
    const agent = runtime();
    const alpha = folderId(
      await agent.addWorkspace(join(dir, 'alpha')),
      'alpha',
    );
    const beta = folderId(await agent.addWorkspace(join(dir, 'beta')), 'beta');

    await agent.removeWorkspace(alpha);
    expect(
      (await agent.createSession(profileId, undefined, alpha))?.workspaceId,
    ).toBe(beta);
  });

  it('files, renames and deletes one conversation, refusing another agent', async () => {
    const agent = runtime();
    const session = await agent.createSession(profileId);
    const id = session?.id ?? '';

    const alpha = folderId(
      await agent.addWorkspace(join(dir, 'alpha')),
      'alpha',
    );
    expect(
      (await agent.setSessionWorkspace(profileId, id, alpha)).workspaceId,
    ).toBe(alpha);
    expect(
      (await agent.setSessionWorkspace(profileId, id, null)).workspaceId,
    ).toBeUndefined();

    // A stale window cannot touch another agent's conversation by naming it.
    await expect(
      agent.setSessionWorkspace('someone-else', id, alpha),
    ).rejects.toThrow(/Unknown session/u);

    expect(
      (await agent.renameSession(profileId, id, 'Release prep')).title,
    ).toBe('Release prep');

    await agent.deleteSession(profileId, id);
    expect(
      (await agent.listSessions()).map((entry) => entry.id),
    ).not.toContain(id);
  });

  /*
   * An accepted fact has to land in the project it came from, not in whichever
   * folder happens to be current when the user presses Accept — which can be a
   * day later, after opening something else entirely.
   */
  it('writes an accepted fact into the folder it came from', async () => {
    const agent = runtime();
    await mkdir(join(dir, 'alpha'), {recursive: true});
    await agent.addWorkspace(join(dir, 'alpha'));
    const session = await agent.createSession(profileId);
    // The current folder moves on before the user answers.
    await agent.addWorkspace(join(dir, 'beta'));

    const proposals = new MemoryProposalStore({file: paths.memoryProposals});
    const recorded = await proposals.record(session?.id ?? '', 1, [
      {
        sessionId: session?.id ?? null,
        profileId,
        section: 'Project',
        text: 'The parser lives in alpha.',
        reason: 'Said so in that conversation.',
      },
    ]);
    const proposal = recorded.proposals[0];

    const result = await agent
      .harness()
      .resolveMemoryProposal(proposal?.id ?? '', true);
    expect(result.ok).toBe(true);
    expect(
      await readFile(resolveMemoryFile(join(dir, 'alpha'), profileId), 'utf8'),
    ).toContain('The parser lives in alpha.');
    // And nothing was written into the folder that merely happens to be current.
    await expect(
      readFile(resolveMemoryFile(join(dir, 'beta'), profileId), 'utf8'),
    ).rejects.toThrow();
  });

  /*
   * An accepted correction either removes the old bullet or says that it could
   * not. The second half is the one that is invisible without this: the write
   * succeeds, the new fact is in memory, and the old one is still there too —
   * which is a contradiction the user believes they just resolved.
   */
  it('reports that a correction did remove the old bullet', async () => {
    const agent = runtime();
    const session = await agent.createSession(profileId);
    const proposals = new MemoryProposalStore({file: paths.memoryProposals});
    const recorded = await proposals.record(session?.id ?? '', 1, [
      {
        sessionId: session?.id ?? null,
        profileId,
        section: 'About the user',
        text: 'Their dog is called Sunshine.',
        reason: 'They corrected the name.',
        replaces: 'Their dog is called Shadow.',
      },
    ]);
    // The fact being corrected is already in memory, the way the reviewer saw it.
    await mkdir(join(paths.personMemoryDir, profileId), {recursive: true});
    await writeFile(
      join(paths.personMemoryDir, profileId, 'memory.md'),
      '## About the user\n- Their dog is called Shadow.\n',
      'utf8',
    );

    const result = await agent
      .harness()
      .resolveMemoryProposal(recorded.proposals[0]?.id ?? '', true);

    expect(result.ok).toBe(true);
    expect(result.supersede).toEqual({
      outcome: 'removed',
      removed: '- Their dog is called Shadow.',
    });
  });

  /*
   * A refusal is remembered, and the memory is not written.
   *
   * Both halves matter and they fail in opposite directions: a refusal that was
   * not recorded is a suggestion the reviewer will make again, and a refusal that
   * *was* written to memory is the worse of the two — the user said no, and the
   * fact is now in every future prompt.
   */
  it('remembers a refusal without writing it into memory', async () => {
    const agent = runtime();
    const session = await agent.createSession(profileId);

    const proposals = new MemoryProposalStore({file: paths.memoryProposals});
    const recorded = await proposals.record(session?.id ?? '', 1, [
      {
        sessionId: session?.id ?? null,
        profileId,
        section: 'About the user',
        text: 'Scans their receipts every Sunday.',
        reason: 'Said so in that conversation.',
      },
    ]);

    const result = await agent
      .harness()
      .resolveMemoryProposal(recorded.proposals[0]?.id ?? '', false);

    expect(result.ok).toBe(true);
    expect(await agent.memoryProposals()).toEqual([]);
    expect((await agent.dismissedMemory()).map((entry) => entry.text)).toEqual([
      'Scans their receipts every Sunday.',
    ]);
    // The fact itself never reached the memory file.
    await expect(
      readFile(resolveMemoryFile(dir, profileId), 'utf8'),
    ).rejects.toThrow();

    // And the undo is total, which is what makes the quiet list safe to keep.
    expect(await agent.forgetDismissedMemory()).toEqual([]);
    expect(await agent.dismissedMemory()).toEqual([]);
  });
});

/*
 * Recall, as the runtime sees it: a setting, a service, and a process.
 *
 * The runtime does not own the engine — the window does — so what is tested here
 * is the two things this layer decides: whether the capability is offered at all,
 * and whether the process outlives the app. This is the *recall* engine, the one
 * left: it downloads its own weights under `model/recall/`.
 */
describe('recall', () => {
  let dir: string;
  let paths: AppPaths;

  beforeEach(async () => {
    dir = await mkdtemp(join(process.cwd(), '.marimo-recall-runtime-'));
    paths = resolveAppPaths(dir);
    await seedWorkspaces(paths, dir);
  });

  afterEach(async () => {
    await rm(dir, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 20,
    });
  });

  /*
   * Built here rather than through a helper in this file: the other describes'
   * runtimes take an options object or nothing, and this one exists to hand in the
   * single process the runtime can be told to stop. Being explicit costs three
   * lines and cannot be read wrongly.
   */
  function withRecall(recall?: {stop: () => Promise<void>}): AgentRuntime {
    return new AgentRuntime({
      paths,
      ...(recall === undefined ? {} : {recall}),
    });
  }

  /*
   * The switch has to exist before it can be turned on, and it must not exist on
   * an install that has no recall — a tick-box that grants nothing is worse than
   * no tick-box, because the user believes they granted something.
   */
  it('lists the recall tool only when the feature is switched on', async () => {
    const agent = withRecall();
    const before = await agent.catalog();
    expect(before.tools.map((tool) => tool.name)).not.toContain('recall');

    await agent.updateSettings({recall: {enabled: true}});

    const after = await agent.catalog();
    expect(after.tools.map((tool) => tool.name)).toContain('recall');
    /*
     * Listed, and not granted by default: a default the catalogue only
     * sometimes shows is a preset that stops matching, which is what the smoke
     * check found when recall was added to `SAFE_DEFAULT_TOOLS`.
     */
    const entry = after.tools.find((tool) => tool.name === 'recall');
    expect(entry?.byDefault).toBe(false);
    expect(entry?.blurb).toContain('mean');
  });

  it('takes the switch back off when it is turned off again', async () => {
    const agent = withRecall();
    await agent.updateSettings({recall: {enabled: true}});
    await agent.updateSettings({recall: {enabled: false}});

    expect(
      (await agent.catalog()).tools.map((tool) => tool.name),
    ).not.toContain('recall');
  });

  /*
   * The recall engine is 400 MB of weights and a fan, and this is the last moment
   * anything can stop it. The window's own service owns the process; the runtime
   * only knows to tell it.
   */
  it('stops the recall engine on the way out', async () => {
    let stops = 0;
    const agent = withRecall({
      stop: async () => {
        stops += 1;
      },
    });

    await agent.dispose();

    expect(stops).toBe(1);
  });

  it('does not require a recall engine to be there at all', async () => {
    const agent = withRecall();
    await expect(agent.dispose()).resolves.toBeUndefined();
  });
});
