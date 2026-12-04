/**
 * The assistant's profile on disk.
 *
 * One profile, stored as `{version: 2, profile, legacy?}`. The interesting parts
 * are the invariants: a fresh install always has an assistant, a v1 roster
 * collapses to the bot the person was actually talking to, a newer file is
 * refused rather than rewritten, and the folders a pre-workspaces file carried
 * are preserved until the store that now owns them has taken them.
 */
import {mkdtemp, readFile, readdir, rm, writeFile} from 'node:fs/promises';
import {join} from 'node:path';

import {afterEach, beforeEach, describe, expect, it} from 'vitest';

import {DEFAULT_AGENT_PERSONA} from '@marimo/protocol';

import {ProfileStore} from './profiles.js';

const TOOLS = ['read_file', 'write_file', 'run_shell'];
const SKILLS = ['reasoning', 'memory'];

describe('ProfileStore', () => {
  let dir: string;
  let file: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(process.cwd(), '.marimo-profiles-'));
    file = join(dir, 'profiles.json');
  });

  afterEach(async () => {
    await rm(dir, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 20,
    });
  });

  function store(): ProfileStore {
    return new ProfileStore({
      file,
      defaultRole: 'You are an agent.',
      defaultPersona: DEFAULT_AGENT_PERSONA,
      defaultTools: TOOLS,
      defaultSkills: SKILLS,
    });
  }

  it('seeds one profile with the app defaults on first run', async () => {
    const snapshot = await store().load();
    expect(snapshot.version).toBe(2);
    expect(snapshot.profile.name).toBe('Marimo Bot');
    expect(snapshot.profile.identity).toBe('You are an agent.');
    expect(snapshot.profile.enabledTools).toEqual(TOOLS);
    expect(snapshot.profile.enabledSkills).toEqual(SKILLS);
    expect(snapshot.legacy).toBeUndefined();
  });

  it('answers with the one assistant', async () => {
    const profiles = store();
    expect((await profiles.profile()).id).toBe((await profiles.load()).profile.id);
  });

  it('keeps the prompt a pre-profile install had', async () => {
    const snapshot = await store().load({
      systemPrompt: 'You are the old prompt.',
    });
    expect(snapshot.profile.identity).toBe('You are the old prompt.');
  });

  it('persists across stores', async () => {
    const first = store();
    await first.update({name: 'Research'});
    const reopened = await store().load();
    expect(reopened.profile.name).toBe('Research');
  });

  it('updates identity, tools and skills without duplicating names', async () => {
    const profiles = store();
    await profiles.load();
    const updated = await profiles.update({
      identity: 'You are a researcher.',
      enabledTools: ['read_file', 'read_file'],
      enabledSkills: [],
    });
    expect(updated.identity).toBe('You are a researcher.');
    expect(updated.enabledTools).toEqual(['read_file']);
    expect(updated.enabledSkills).toEqual([]);
  });

  it("keeps the person's Persona beside the app's Role", async () => {
    const profiles = store();
    const profile = await profiles.profile();
    const updated = await profiles.update({
      persona: 'Call me Tarlow. Skip the emoji.',
    });
    expect(updated.persona).toBe('Call me Tarlow. Skip the emoji.');
    // The Role is the app's text and writing Persona does not touch it: Reset
    // has to be able to restore one without touching the other.
    expect(updated.identity).toBe(profile.identity);
  });

  it('tells a cleared Persona apart from one never mentioned', async () => {
    const profiles = store();
    await profiles.profile();
    await profiles.update({persona: 'Be blunt.'});
    // A patch that says nothing about it leaves it alone.
    const renamed = await profiles.update({name: 'Other'});
    expect(renamed.persona).toBe('Be blunt.');
    // An empty string is the person clearing the box, and it lands as empty
    // rather than as a no-op on the way to the store.
    const cleared = await profiles.update({persona: ''});
    expect(cleared.persona).toBe('');
  });

  it('preserves an unreadable file instead of overwriting it', async () => {
    const original = '{ "profile": "not an object" }';
    await writeFile(file, original, 'utf8');
    await store().load();
    // The unusable file is kept under another name, so a parse bug can never be
    // the end of a user's assistant.
    const entries = await readdir(dir);
    expect(entries.some((entry) => entry.includes('unreadable'))).toBe(true);
  });

  /*
   * The first-run race.
   *
   * The window and the headless runner — or simply two calls from one of them —
   * can ask for the profile file before either has read it. Both then find no
   * file, both create a profile, and both write: each holds a profile with its
   * own random id, only one is on disk, and the other caller is left with an
   * agent that does not exist. It showed up as "there is no agent called <id>"
   * from a window that had been handed that id a moment earlier.
   *
   * Memoising the read as a *promise* rather than as a value is the fix: the
   * second caller waits for the first instead of starting its own.
   */
  it('gives concurrent first reads the same profile', async () => {
    const instance = store();
    const [first, second, third] = await Promise.all([
      instance.load(),
      instance.load(),
      instance.load(),
    ]);

    expect(first.profile.id).toBe(second.profile.id);
    expect(second.profile.id).toBe(third.profile.id);
  });

  it('leaves exactly one profile on disk after concurrent first reads', async () => {
    const instance = store();
    await Promise.all([instance.load(), instance.load()]);

    // Re-read from a fresh store, so this is what was actually written rather
    // than what a cache remembers.
    const reread = await store().load();
    expect(reread.version).toBe(2);
    expect(reread.profile.name).toBe('Marimo Bot');
  });

  it('recovers from a corrupt file by seeding a fresh profile', async () => {
    await writeFile(file, '{ not json', 'utf8');
    const snapshot = await store().load();
    expect(snapshot.profile.name).toBe('Marimo Bot');
    // And the file is usable again.
    const repaired = JSON.parse(await readFile(file, 'utf8')) as {
      version: number;
      profile: {name: string};
    };
    expect(repaired.version).toBe(2);
    expect(repaired.profile.name).toBe('Marimo Bot');
  });
});

/*
 * A v1 roster collapses to the profile the person was talking to.
 *
 * The roster is gone, and the bot that was active is the one whose words, Role
 * and grants the person expects to keep. The rest are still in the quarantined
 * original and their conversations remain on disk; this file keeps the active
 * one rather than dropping everything because the shape moved.
 */
describe('a v1 roster', () => {
  let dir: string;
  let file: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(process.cwd(), '.marimo-v1-'));
    file = join(dir, 'profiles.json');
  });

  afterEach(async () => {
    await rm(dir, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 20,
    });
  });

  function store(): ProfileStore {
    return new ProfileStore({
      file,
      defaultRole: 'You are an agent.',
      defaultPersona: DEFAULT_AGENT_PERSONA,
      defaultTools: TOOLS,
      defaultSkills: SKILLS,
    });
  }

  async function writeV1(document: Record<string, unknown>): Promise<void> {
    await writeFile(file, JSON.stringify({version: 1, ...document}), 'utf8');
  }

  it('keeps the active profile rather than the first in the list', async () => {
    await writeV1({
      activeProfileId: 'writer',
      profiles: [
        {
          id: 'lead',
          name: 'Marimo Bot',
          identity: 'You are the lead.',
          enabledTools: [],
          enabledSkills: [],
        },
        {
          id: 'writer',
          name: 'Writer',
          identity: 'You are Writer.',
          enabledTools: ['read_file'],
          enabledSkills: [],
        },
      ],
    });

    const snapshot = await store().load();
    expect(snapshot.version).toBe(2);
    expect(snapshot.profile.id).toBe('writer');
    expect(snapshot.profile.name).toBe('Writer');

    // And the upgrade is written back, so it runs once rather than on every
    // launch.
    const raw = JSON.parse(await readFile(file, 'utf8')) as {version: number};
    expect(raw.version).toBe(2);
  });

  it('falls back to the first profile when the stored active one is gone', async () => {
    await writeV1({
      activeProfileId: 'ghost',
      profiles: [
        {
          id: 'real',
          name: 'Real',
          identity: '',
          enabledTools: [],
          enabledSkills: [],
        },
      ],
    });
    expect((await store().load()).profile.id).toBe('real');
  });

  it('drops a profile that does not match the schema', async () => {
    await writeV1({
      activeProfileId: 'bad',
      profiles: [
        {
          id: 'good',
          name: 'Good',
          identity: '',
          enabledTools: [],
          enabledSkills: [],
        },
        {id: 'bad', name: '', identity: 42},
      ],
    });
    const snapshot = await store().load();
    expect(snapshot.profile.id).toBe('good');
  });

  /*
   * The old "How to talk to me" text is moved into Persona on the way in, not
   * dropped and not left in a field this build no longer writes. A read that
   * never writes still shows the words; the next write persists the move.
   */
  it('adopts old preferences into Persona on read', async () => {
    await writeV1({
      activeProfileId: 'agent',
      profiles: [
        {
          id: 'agent',
          name: 'Agent',
          identity: 'You are an agent.',
          preferences: 'Call me Tarlow. Skip the emoji.',
          enabledTools: [],
          enabledSkills: [],
        },
      ],
    });

    const loaded = await store().load();
    expect(loaded.profile.persona).toBe('Call me Tarlow. Skip the emoji.');
    expect(loaded.profile.preferences).toBeUndefined();
  });

  it('reads a profile written before an agent had a space', async () => {
    await writeV1({
      activeProfileId: 'writer',
      profiles: [
        {
          id: 'writer',
          name: 'Writer',
          identity: '',
          enabledTools: [],
          enabledSkills: [],
        },
      ],
    });
    const snapshot = await store().load();
    // Parsed rather than skipped: a field added to the schema may not cost a
    // user the agent that predates it.
    expect(snapshot.profile.id).toBe('writer');
  });
});

/*
 * Invariant 12, for the file that holds the user's assistant.
 *
 * Both failures here look alike and are not. A profile file from a newer build
 * either parses and is then overwritten as version 2 — silently dropping
 * whatever that build added — or fails to parse and is quarantined, which renames
 * the user's assistant out of the way and starts fresh. The second looks exactly
 * like having lost it.
 */
describe('a profile file from a newer build', () => {
  let dir: string;
  let file: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(process.cwd(), '.marimo-too-new-'));
    file = join(dir, 'profiles.json');
  });

  afterEach(async () => {
    await rm(dir, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 20,
    });
  });

  function store(): ProfileStore {
    return new ProfileStore({
      file,
      defaultRole: 'You are an agent.',
      defaultPersona: DEFAULT_AGENT_PERSONA,
      defaultTools: TOOLS,
      defaultSkills: SKILLS,
    });
  }

  /** A file a future build wrote: a version this one does not know. */
  async function writeFuture(): Promise<void> {
    await writeFile(
      file,
      JSON.stringify({
        version: 99,
        profile: {id: 'someone', name: 'Their agent'},
      }),
      'utf8',
    );
  }

  it('refuses to open it, saying which version it is', async () => {
    await writeFuture();
    await expect(store().load()).rejects.toThrow(/newer version/u);
  });

  /*
   * The important half. A refusal that has already renamed the file is not a
   * refusal, and "unreadable-<timestamp>" beside a fresh profiles.json is
   * indistinguishable from the assistant having been deleted.
   */
  it('leaves the file exactly where it is', async () => {
    await writeFuture();
    const before = await readFile(file, 'utf8');

    await store()
      .load()
      .catch(() => undefined);

    const entries = await readdir(dir);
    expect(entries.filter((entry) => entry.includes('unreadable'))).toEqual([]);
    expect(await readFile(file, 'utf8')).toBe(before);
  });

  it('refuses to write over it, even for a change that would otherwise work', async () => {
    await writeFuture();
    const profiles = store();

    await expect(profiles.update({name: 'Another'})).rejects.toThrow(
      /newer version/u,
    );

    // And the file is still the newer build's.
    const after = JSON.parse(await readFile(file, 'utf8')) as {version: number};
    expect(after.version).toBe(99);
  });
});

/*
 * A profile file with no version at all.
 *
 * This app has always stamped one — `freshFile` writes `version: 2` — so a file
 * without one is something else: a truncated write, another program's file, or a
 * hand-edit. The version machinery refuses to guess, which is the safe half of
 * the trade, and the store preserves the file rather than replacing it.
 *
 * Worth being precise about, because an earlier version of this test asserted the
 * profile came back named "Marimo Bot" — which a *freshly created* profile is also
 * called, so it passed while the file was being thrown away.
 */
describe('a profile file with no version', () => {
  let dir: string;
  let file: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(process.cwd(), '.marimo-unversioned-'));
    file = join(dir, 'profiles.json');
  });

  afterEach(async () => {
    await rm(dir, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 20,
    });
  });

  it('preserves it rather than replacing it, and carries on with a fresh one', async () => {
    const original = JSON.stringify({
      profiles: [
        {
          id: 'someone-elses-agent',
          name: 'Theirs',
          identity: 'You are an agent.',
          enabledTools: [],
          enabledSkills: [],
        },
      ],
      activeProfileId: 'someone-elses-agent',
    });
    await writeFile(file, original, 'utf8');

    const snapshot = await new ProfileStore({
      file,
      defaultRole: '',
      defaultPersona: DEFAULT_AGENT_PERSONA,
      defaultTools: TOOLS,
      defaultSkills: SKILLS,
    }).load();

    // A fresh assistant, and *not* the id from the file — which is the
    // assertion the earlier version of this test was missing.
    expect(snapshot.profile.id).not.toBe('someone-elses-agent');

    // And the original is still on disk under another name, not gone.
    const entries = await readdir(dir);
    const kept = entries.find((entry) => entry.includes('unreadable'));
    expect(kept).toBeDefined();
    expect(await readFile(join(dir, kept ?? ''), 'utf8')).toBe(original);
  });
});

/*
 * The folders a pre-workspaces file carried.
 *
 * They are another document's data now, and this is the half that matters: a
 * profile edited during the upgrade — a rename, a new tool — must not be the
 * write that drops them, because until the workspaces store has written its own
 * document they are the only copy.
 */
describe('the folders a pre-workspaces file carried', () => {
  let dir: string;
  let file: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(process.cwd(), '.marimo-legacy-ws-'));
    file = join(dir, 'profiles.json');
  });

  afterEach(async () => {
    await rm(dir, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 20,
    });
  });

  function store(): ProfileStore {
    return new ProfileStore({
      file,
      defaultRole: 'You are an agent.',
      defaultPersona: DEFAULT_AGENT_PERSONA,
      defaultTools: TOOLS,
      defaultSkills: SKILLS,
    });
  }

  async function writeLegacy(): Promise<void> {
    await writeFile(
      file,
      JSON.stringify({
        version: 1,
        activeProfileId: 'agent',
        profiles: [
          {
            id: 'agent',
            name: 'Agent',
            identity: 'You are an agent.',
            workspaces: [
              {id: 'ws-a', name: 'alpha', path: join(dir, 'alpha')},
              {id: 'ws-b', name: 'beta', path: join(dir, 'beta')},
            ],
            activeWorkspaceId: 'ws-b',
            enabledTools: [],
            enabledSkills: [],
          },
        ],
      }),
      'utf8',
    );
  }

  it('reads them off the file without putting them on the profile', async () => {
    await writeLegacy();
    const profiles = store();
    const legacy = await profiles.legacyWorkspaces();
    expect(legacy).toEqual([
      {
        profileId: 'agent',
        workspaces: [
          {id: 'ws-a', name: 'alpha', path: join(dir, 'alpha')},
          {id: 'ws-b', name: 'beta', path: join(dir, 'beta')},
        ],
        activeWorkspaceId: 'ws-b',
      },
    ]);
    // The profile itself carries no `workspaces` field any more.
    expect((await profiles.profile()).id).toBe('agent');
    expect((await profiles.load()).profile).not.toHaveProperty('workspaces');
  });

  it('keeps them on disk through an unrelated profile edit', async () => {
    await writeLegacy();
    const profiles = store();
    await profiles.update({name: 'Renamed'});

    const raw = JSON.parse(await readFile(file, 'utf8')) as {
      profile: {name: string; workspaces?: unknown[]};
      legacy?: Array<{workspaces?: unknown[]}>;
    };
    expect(raw.profile.name).toBe('Renamed');
    expect(raw.profile.workspaces).toBeUndefined();
    expect(raw.legacy?.[0]?.workspaces).toHaveLength(2);
  });

  it('drops them only when told the adoption is done', async () => {
    await writeLegacy();
    const profiles = store();
    await profiles.clearLegacy();

    const raw = JSON.parse(await readFile(file, 'utf8')) as {
      legacy?: unknown;
      profile: {workspaces?: unknown[]; activeWorkspaceId?: unknown};
    };
    expect(raw.legacy).toBeUndefined();
    expect(raw.profile.workspaces).toBeUndefined();
    expect(raw.profile.activeWorkspaceId).toBeUndefined();
    // And nothing is left to adopt, so a second call is a no-op.
    expect(await profiles.legacyWorkspaces()).toBeUndefined();
  });

  it('answers nothing when there are no folders to adopt', async () => {
    const profiles = store();
    await profiles.load();
    expect(await profiles.legacyWorkspaces()).toBeUndefined();
  });
});
