/**
 * The assistant's profile.
 *
 * One agent: its Role (the stored system prompt), its Persona, and the tools and
 * skills it may use. The app used to hold a roster of bots with their own icons,
 * memories and conversations; that is gone, and this document is now a single
 * `profile` rather than a list with an active pointer.
 *
 * The folder is deliberately *not* here. The app owns one folder for the whole
 * install, and a profile is a fact about the assistant rather than about where
 * the files are. A v1 file may still carry old per-profile folder fields; the
 * migration drops them, because the folder is no longer a choice.
 *
 * Memory is the exception and stays where the user asked for it:
 * `~/Marimo/.marimo/<profileId>/memory.md`.
 */
import {randomUUID} from 'node:crypto';
import {mkdir, rename, writeFile} from 'node:fs/promises';
import {dirname} from 'node:path';

import {
  assertWritable,
  DocumentTooNewError,
  readVersionedDocument,
} from '@marimo/agent';
import type {ReadVersionedOptions} from '@marimo/agent';

import {
  agentProfileSchema,
  profilePatchSchema,
} from '@marimo/protocol';
import type {AgentProfile, ProfilePatch} from '@marimo/protocol';

/** Legacy values from `settings.json`, from before profiles existed. */
export interface ProfileSeed {
  systemPrompt?: string;
}

export interface ProfileStoreOptions {
  file: string;
  /** Role a fresh install starts with. */
  defaultRole: string;
  /** Persona a fresh install starts with. */
  defaultPersona: string;
  /** Tool names a fresh install starts with. */
  defaultTools: string[];
  /** Skill names a fresh install starts with. */
  defaultSkills: string[];
}

/** The on-disk shape: the profile plus a format version. */
export interface ProfileFile {
  version: 2;
  profile: AgentProfile;
}

const PROFILE_VERSION = 2;

export class ProfileStore {
  private cache: ProfileFile | undefined;
  /**
   * The read in flight, memoised as a *promise* rather than as a value.
   *
   * Two callers that arrive before the first read has finished would otherwise
   * both find no file — which is what a fresh install looks like — both create a
   * profile, and both write. Each gets a profile with its own random id, only one
   * ends up on disk, and the other caller is left holding an assistant that does
   * not exist.
   */
  private loading: Promise<ProfileFile> | undefined;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly options: ProfileStoreOptions) {}

  /**
   * Reads the profile file, seeding one on first run or when the file cannot be
   * understood. `seed` carries the legacy settings prompt so an upgrade keeps
   * the text the user already had.
   */
  async load(seed?: ProfileSeed): Promise<ProfileFile> {
    if (this.cache) {
      return this.cache;
    }
    const inFlight = (this.loading ??= this.readOrCreate(seed));
    try {
      return await inFlight;
    } finally {
      if (this.loading === inFlight) {
        this.loading = undefined;
      }
    }
  }

  private async readOrCreate(seed?: ProfileSeed): Promise<ProfileFile> {
    if (this.cache) {
      return this.cache;
    }

    /*
     * Read through the version machinery, and *refuse* a file from a newer build
     * rather than treating it as a stranger. Without the check, a future build's
     * file either parses and is then overwritten as this version — silently
     * dropping whatever that build added — or fails to parse and is quarantined,
     * which renames the user's assistant out of the way and starts fresh.
     */
    const read = await readVersionedDocument(this.options.file, READ_OPTIONS);
    if (read.state === 'too-new') {
      throw new DocumentTooNewError(
        'The profile file',
        read.found,
        read.supported,
      );
    }

    const raw =
      read.state === 'current' || read.state === 'migrated'
        ? read.document
        : undefined;
    const parsed = parseFile(raw);
    if (parsed) {
      this.cache = parsed;
      /*
       * A file that was upgraded is written back now rather than at the next
       * edit. Leaving it means the upgrade runs again on every launch, and a
       * user who never edits anything never gets the newer format.
       */
      if (read.state === 'migrated') {
        await this.writeFile(parsed);
      }
      return parsed;
    }
    /*
     * A file we cannot read is preserved before anything replaces it: the
     * profile it held is the user's assistant, and a parse bug must not be the
     * end of it.
     */
    if (raw !== undefined || read.state === 'unreadable') {
      await rename(
        this.options.file,
        `${this.options.file}.unreadable-${Date.now()}`,
      ).catch(() => undefined);
    }
    const created = this.freshFile(seed);
    await this.writeFile(created);
    this.cache = created;
    return created;
  }

  /** The one assistant. */
  async profile(): Promise<AgentProfile> {
    return (await this.load()).profile;
  }

  async update(patch: ProfilePatch): Promise<AgentProfile> {
    return await this.withLock(async () => {
      const file = await this.load();
      const parsed = profilePatchSchema.safeParse(patch);
      const clean = parsed.success ? parsed.data : {};
      const updated: AgentProfile = {
        ...file.profile,
        ...(clean.name !== undefined ? {name: clean.name} : {}),
        ...(clean.identity !== undefined ? {identity: clean.identity} : {}),
        /*
         * An empty string is kept rather than dropped: "clear it" and "leave it
         * alone" are different requests, and only one of them arrives as
         * `undefined`. A cleared Persona is a real answer, and the prompt builder
         * treats blank as absent.
         */
        ...(clean.persona !== undefined ? {persona: clean.persona} : {}),
        ...(clean.enabledTools !== undefined
          ? {enabledTools: [...new Set(clean.enabledTools)]}
          : {}),
        ...(clean.enabledSkills !== undefined
          ? {enabledSkills: [...new Set(clean.enabledSkills)]}
          : {}),
      };
      await this.writeFile({...file, profile: updated});
      return updated;
    });
  }

  private freshFile(seed?: ProfileSeed): ProfileFile {
    return {
      version: PROFILE_VERSION,
      profile: {
        id: randomUUID(),
        name: 'Marimo Bot',
        identity: seed?.systemPrompt?.trim() || this.options.defaultRole,
        persona: this.options.defaultPersona,
        enabledTools: [...this.options.defaultTools],
        enabledSkills: [...this.options.defaultSkills],
      },
    };
  }

  private async writeFile(file: ProfileFile): Promise<void> {
    /*
     * Refused before anything is written. A lenient read plus a write is how a
     * user's data disappears, and "the read was lenient" is precisely what a
     * newer file causes.
     */
    await assertWritable(this.options.file, READ_OPTIONS);
    await mkdir(dirname(this.options.file), {recursive: true});
    const target = `${this.options.file}.${randomUUID()}.tmp`;
    await writeFile(
      target,
      `${JSON.stringify(toDocument(file), null, 2)}\n`,
      'utf8',
    );
    await rename(target, this.options.file);
    this.cache = file;
  }

  private async withLock<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task, task);
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return await run;
  }
}

/**
 * The ladder a v1 file travels: the roster collapses to its active profile.
 *
 * The kept profile is the active one, because that is who the person was talking
 * to; the rest are left in the quarantined original rather than deleted, and
 * their conversations and jobs are still on disk. Dropped fields are the ones
 * that belonged to a roster: the icon, the template it was made from, the draft
 * card, the connector grant, the per-agent folder and the per-agent voice.
 */
const PROFILE_MIGRATIONS = [
  {
    from: 1,
    to: 2,
    summary: 'kept the active bot as the one assistant',
    migrate(document: Record<string, unknown>): Record<string, unknown> {
      const entries = Array.isArray(document['profiles'])
        ? (document['profiles'] as unknown[])
        : [];
      const parsed: AgentProfile[] = [];
      for (const entry of entries) {
        const result = agentProfileSchema.safeParse(entry);
        if (result.success) {
          parsed.push(result.data);
        }
      }
      const activeId =
        typeof document['activeProfileId'] === 'string'
          ? document['activeProfileId']
          : undefined;
      const active =
        parsed.find((profile) => profile.id === activeId) ?? parsed[0];
      if (active === undefined) {
        return document;
      }
      const {preferences, ...rest} = active;
      const persona = adoptPersona(rest.persona, preferences);
      const profile: AgentProfile = {
        ...rest,
        ...(persona === undefined ? {} : {persona}),
      };
      return {
        version: 2,
        profile,
      };
    },
  },
] as const;

const READ_OPTIONS: ReadVersionedOptions = {
  label: 'The profile file',
  current: PROFILE_VERSION,
  migrations: [...PROFILE_MIGRATIONS],
};

/**
 * Reads a v2 document, and a v1 one that the migration has already collapsed.
 *
 * A hand-edited file that carries neither shape is undefined, which the caller
 * treats as unreadable and preserves.
 */
function parseFile(raw: unknown): ProfileFile | undefined {
  if (!raw || typeof raw !== 'object') {
    return undefined;
  }
  const candidate = raw as {profile?: unknown};
  if (candidate.profile === undefined) {
    return undefined;
  }
  const parsed = agentProfileSchema.safeParse(candidate.profile);
  if (!parsed.success) {
    return undefined;
  }
  const {preferences, ...rest} = parsed.data;
  const persona = adoptPersona(rest.persona, preferences);
  return {
    version: PROFILE_VERSION,
    profile: {
      ...rest,
      ...(persona === undefined ? {} : {persona}),
    },
  };
}

/**
 * The Persona a profile has, with the old "How to talk to me" text folded in.
 *
 * A profile written before the split has only `preferences`, and one written
 * after has only `persona`. Both at once is a hand-edited file, and losing
 * either would be losing words the person wrote — so they are kept, with the old
 * text under a heading that says what it is.
 */
function adoptPersona(
  persona: string | undefined,
  preferences: string | undefined,
): string | undefined {
  const own = persona?.trim() ?? '';
  const old = preferences?.trim() ?? '';
  if (own.length === 0) {
    return old.length === 0 ? undefined : old;
  }
  if (old.length === 0) {
    return own;
  }
  return `${own}\n\n## How I want to be spoken to\n\n${old}`;
}

/** The document as it goes to disk. */
function toDocument(file: ProfileFile): Record<string, unknown> {
  return {
    version: PROFILE_VERSION,
    profile: file.profile,
  };
}
