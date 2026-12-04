/**
 * Settings persistence.
 *
 * Settings are non-secret, so they live in a plain JSON file that a user can
 * read and edit. Reads are forgiving: an unknown or malformed field falls back
 * to its default instead of discarding every other setting.
 *
 * Every value here is now a preference: the model server's address and model,
 * the companion's behaviour, the layout and the escape hatches. Whether the
 * server answers is a fact about a process, kept in the live status rather than
 * written here; a settings file that claimed it would be a card describing a
 * server nobody had started.
 */
import {mkdir, readFile, rename, writeFile} from 'node:fs/promises';
import {dirname} from 'node:path';

import {
  assertWritable,
  DocumentTooNewError,
  readVersionedDocument,
} from '@marimo/agent';
import type {DocumentMigration, ReadVersionedOptions} from '@marimo/agent';

import {
  appearanceSchema,
  companionSettingsSchema,
  computerSettingsSchema,
  defaultCapabilities,
  defaultComputerSettings,
  defaultAppearance,
  defaultModelServerSettings,
  defaultRecallSettings,
  defaultCompanionSettings,
  defaultListenSettings,
  defaultPricingSettings,
  defaultPluginSettings,
  defaultRoutingSettings,
  defaultSpeechSettings,
  DEFAULT_MEMORY_REVIEW_EVENTS,
  DEFAULT_MEMORY_SOFT_LIMIT_BYTES,
  defaultWindowState,
  defaultDiscordSettings,
  discordSettingsSchema,
  listenSettingsSchema,
  MODEL_PROVIDER_IDS,
  modelServerSettingsSchema,
  pricingSettingsSchema,
  pluginSettingsSchema,
  recallSettingsSchema,
  routingSettingsSchema,
  settingsPatchSchema,
  settingsSchema,
  speechSettingsSchema,
  windowStateSchema,
} from '@marimo/protocol';
import type {
  Capabilities,
  CapabilitiesPatch,
  ModelServerPatch,
  ModelServerSettings,
  SettingsPatch,
  StoredSettings,
} from '@marimo/protocol';
import {mergePricingSettings, mergeRoutingSettings} from '@marimo/protocol';

import {CAPABILITY_KINDS} from './capabilities.js';

export function defaultStoredSettings(): StoredSettings {
  return {
    /*
     * The model endpoint this install talks to. A preference rather than a fact
     * about a download: the app owns no chat weights, so the endpoint, the
     * address and the model name are the person's, and the live status is read
     * from that endpoint.
     */
    modelServer: defaultModelServerSettings(),
    // Off, with no tier assigned: one endpoint answers every turn until the
    // person says which model is the quick one and which is the deep one.
    routing: defaultRoutingSettings(),
    // Nothing chosen: pictures go to the model answering the turn, and there is
    // no picture maker until one is named.
    capabilities: defaultCapabilities(),
    // Off, and off means the two tools do not exist: no catalogue entry, no
    // tool in a turn, nothing to grant.
    computer: defaultComputerSettings(),
    // Nothing priced. OpenRouter reports its own; every other provider needs
    // the person to say, and an empty list means "not known", never zero.
    pricing: defaultPricingSettings(),
    plugins: defaultPluginSettings(),
    memoryProvider: '',
    appearance: defaultAppearance(),
    allowPrivateNetworkFetch: false,
    mcpServers: [],
    // Discord is off until the user pastes a bot token, so a fresh install makes
    // no network calls it was not asked to make.
    discord: defaultDiscordSettings(),
    // How the moss ball answers and behaves. Defaults here rather than in the
    // window that draws it, because two of the four change what the agent is
    // told and a default the renderer owned would be a default the agent could
    // not see.
    companion: defaultCompanionSettings(),
    // Spoken replies are off until the person downloads the voice model; the
    // spoken length starts brief because a sentence read aloud costs time that
    // the same words on screen do not.
    speech: defaultSpeechSettings(),
    // Voice input is off until the person downloads its model and presses the
    // microphone. A fresh install makes no microphone permission request on its
    // own; the device is the OS default until somebody chooses another.
    listen: defaultListenSettings(),
    // Match the design tokens, so the first launch looks like the stylesheet says
    // it should, and a later drag starts from wherever the user left it.
    sidebarWidth: 272,
    filesWidth: 320,
    // The drawer's default, and the width the stylesheet uses before the stored
    // preference has loaded. Wide enough for a markdown preview, narrow enough
    // to leave the conversation most of a 1180px window.
    documentsWidth: 420,
    // How much of the drawer the file list keeps when a file is open, matching
    // the stylesheet's first paint. The library is for finding a file; the
    // editor is where the time goes, so the split starts in the editor's favour
    // and the divider is what changes it.
    documentsLibraryShare: 0.34,
    // The file tree opens folded, like the notes: the to-do list is the rail a
    // fresh install starts with, and it should not have to share the column.
    filesOpen: false,
    // Nothing opened: every section of the dialog starts folded, so a fresh
    // install opens on the list of headings rather than on eight cards.
    expandedSections: [],
    // Nothing switched off. A command that exists is offered, and one the user
    // turns off stays off — which is why the stored list is the *disabled* half.
    disabledCommands: [],
    // The size the window opened at before it remembered one, placed by the OS.
    window: defaultWindowState(),
    // Where the agent starts being told that memory.md is getting full. Well
    // under the hard cap, so the warning arrives while there is room to prune.
    memorySoftLimitBytes: DEFAULT_MEMORY_SOFT_LIMIT_BYTES,
    // How much unreviewed conversation a session may hold before the memory look
    // stops waiting for it to go quiet. The default reads a long conversation
    // back in stretches rather than only after it ends, which is what stops a
    // fact mentioned early from going unremembered for as long as somebody keeps
    // typing.
    memoryReviewEvents: DEFAULT_MEMORY_REVIEW_EVENTS,
    // Recall off: it downloads a model and starts an engine, and neither is
    // something a fresh install should do without being asked.
    recall: defaultRecallSettings(),
    /*
     * The setup flow has not run: a file that says nothing is either a fresh
     * install or one from a build before the flow existed, and both want to be
     * asked once. What this must not be is a claim about readiness — a user who
     * declined is `setupSeen: true` and still unable to answer.
     */
    setupSeen: false,
  };
}

/**
 * The settings document version.
 *
 * Settings were version-less until version 1. Version 2 moved every task to the
 * Omni model. Version 3 moved them to Qwen2.5-VL and dropped the Vision and
 * Voice split down to Chat and Images on one model. Version 4 drops the model
 * catalogue entirely: the chat model is a server the person runs, so the block
 * that named a downloaded model becomes an address, a name and a window. Version
 * 5 adds the spoken-replies block: the switch, the voice and the spoken length.
 * Version 6 adds the speed the voice speaks at. Version 7 adds local voice
 * input: the switch, the microphone, auto-send and auto-stop. Version 8 adds
 * hosted model providers beside the local endpoint: the block becomes an active
 * endpoint and one config per endpoint. Version 9 adds model routing (three
 * named tiers, off) and the price list (empty). Version 10 adds the routing
 * rules and the long-context threshold, defaulted to what version 9 did. Version
 * 11 adds the computer-use switch, off. Version 12 adds the plugin switches,
 * off, and the memory provider choice, empty for the app's own files. Version 13
 * adds the always-listening session: the switch off, the wake phrase and the
 * follow-up window, so a file from before it behaves exactly as it did. Version
 * 14 adds the spoken-approval choice, defaulted to the recoverable tools only.
 * Version 15 adds the capabilities block — a picture reader and a picture maker,
 * both absent — and the `voice` routing rule, set to Standard so it does not
 * fire. A settings file is still read
 * leniently, but a newer version is refused so a future build's file is not
 * overwritten by this one.
 */
const SETTINGS_VERSION = 15;

/**
 * The versions below this one, step by step.
 *
 * The `1 -> 2` step stays as history: a file from before the Omni build still
 * has to travel through it before `2 -> 3` can understand the result.
 */
const SETTINGS_MIGRATIONS: readonly DocumentMigration[] = [
  {
    from: 1,
    to: 2,
    summary: 'made the Omni model the default for Chat, Images and Voice',
    migrate(document) {
      const localModels = document['localModels'];
      if (
        localModels === null ||
        typeof localModels !== 'object' ||
        Array.isArray(localModels)
      ) {
        return document;
      }
      return {
        ...document,
        localModels: {
          ...localModels,
          tasks: {
            chat: 'lfm3-omni-2b',
            vision: 'lfm3-omni-2b',
            voice: 'lfm3-omni-2b',
          },
        },
      };
    },
  },
  {
    from: 2,
    to: 3,
    summary: 'moved Chat and Images to Qwen2.5 VL',
    migrate(document) {
      const localModels = document['localModels'];
      if (
        localModels === null ||
        typeof localModels !== 'object' ||
        Array.isArray(localModels)
      ) {
        return document;
      }
      const block = localModels as Record<string, unknown>;
      return {
        ...document,
        localModels: {
          // The two preferences that are still meaningful survive the move; the
          // task assignments are the part this build changed.
          ...(block['idleMinutes'] === undefined
            ? {}
            : {idleMinutes: block['idleMinutes']}),
          ...(block['engineBackend'] === undefined
            ? {}
            : {engineBackend: block['engineBackend']}),
          tasks: {
            chat: 'qwen2.5-vl-7b',
            vision: 'qwen2.5-vl-7b',
          },
        },
      };
    },
  },
  {
    from: 3,
    to: 4,
    summary: 'replaced the downloaded chat model with a local model server',
    migrate(document) {
      const rest = {...document};
      delete rest['localModels'];
      return {
        ...rest,
        // The old model's files are still on disk and are listed as leftovers
        // by the Model server card; carrying the old task assignments would name
        // a model no server is running.
        modelServer: defaultModelServerSettings(),
      };
    },
  },
  {
    from: 4,
    to: 5,
    summary: 'added spoken replies, off with a brief default',
    migrate(document) {
      return {
        ...document,
        /*
         * The block did not exist before this version, so the only sensible
         * value is the default: off, the first English voice, and short. A file
         * that had a speech block from the Omni build is not trusted for it —
         * that model's voice keys are gone and its audio model was removed.
         */
        speech: defaultSpeechSettings(),
      };
    },
  },
  {
    from: 5,
    to: 6,
    summary: 'added the speed the voice speaks at',
    migrate(document) {
      const speech = document['speech'];
      if (
        speech === null ||
        typeof speech !== 'object' ||
        Array.isArray(speech)
      ) {
        return {...document, speech: defaultSpeechSettings()};
      }
      return {
        ...document,
        speech: {
          ...speech,
          // Existing choice is speed 1: the model's own default, and what the
          // v5 build always passed.
          speed: (speech as {speed?: unknown}).speed ?? 1,
        },
      };
    },
  },
  {
    from: 6,
    to: 7,
    summary: 'added local voice input, off, on the OS default microphone',
    migrate(document) {
      return {
        ...document,
        /*
         * The block did not exist before this version, so the only sensible
         * value is the default: off, the system microphone, insert rather than
         * send, and no silence guess. A file that already has one is not
         * trusted for it — this version is the first that knows what the keys
         * mean.
         */
        listen: defaultListenSettings(),
      };
    },
  },
  {
    from: 7,
    to: 8,
    summary: 'added hosted providers beside the local model server',
    migrate(document) {
      const defaults = defaultModelServerSettings();
      const raw = asRecord(document['modelServer']);
      /*
       * The old block was one endpoint: an address, a model and a fallback
       * window. It becomes the `local` config, and every other endpoint starts
       * from its catalogue default. A hand-edited public address is copied here
       * as it was; the block's own validation then refuses it and falls back to
       * the local default, which is the same direction version 4 chose.
       */
      return {
        ...document,
        modelServer: {
          ...defaults,
          configs: {
            ...defaults.configs,
            local: {
              ...defaults.configs.local,
              ...(typeof raw['url'] === 'string' ? {url: raw['url']} : {}),
              ...(typeof raw['model'] === 'string'
                ? {model: raw['model']}
                : {}),
              ...(typeof raw['contextTokens'] === 'number'
                ? {contextTokens: raw['contextTokens']}
                : {}),
            },
          },
        },
      };
    },
  },
  {
    from: 8,
    to: 9,
    summary: 'added model routing and a price list',
    migrate(document) {
      return {
        ...document,
        /*
         * Neither block existed before this version, and both defaults are
         * exactly what version 8 did: one endpoint answers every turn, and no
         * model has a price the app could show.
         */
        routing: defaultRoutingSettings(),
        // Nothing chosen: pictures go to the model answering the turn, and there is
        // no picture maker until one is named.
        capabilities: defaultCapabilities(),
        pricing: defaultPricingSettings(),
      };
    },
  },
  {
    from: 9,
    to: 10,
    summary: 'added the routing rules and the long-context threshold',
    migrate(document) {
      return {
        ...document,
        /*
         * The rules reproduce version 9 exactly — pictures and planning are
         * Deep, a short Read Only question is Quick, a background look is
         * Standard, long context is off — so upgrading changes no turn's route.
         */
        routing: fillBlock(
          routingSettingsSchema,
          defaultRoutingSettings(),
          document['routing'],
        ),
      };
    },
  },
  {
    from: 10,
    to: 11,
    summary: 'added the computer-use switch, off',
    migrate(document) {
      return {
        ...document,
        /*
         * Off is the whole migration: a version 10 install has no tools to
         * offer and keeps every other preference exactly as it was.
         */
        computer: defaultComputerSettings(),
      };
    },
  },
  {
    from: 11,
    to: 12,
    summary: 'added the plugin switches and the memory provider choice',
    migrate(document) {
      return {
        ...document,
        /*
         * No plugin is enabled and memory is the app's own files, which is
         * exactly what version 11 did.
         */
        plugins: defaultPluginSettings(),
        memoryProvider: '',
      };
    },
  },
  {
    from: 12,
    to: 13,
    summary: 'added the always-listening voice session',
    migrate(document) {
      const stored = document['listen'];
      return {
        ...document,
        /*
         * Merged rather than replaced: a person who chose a microphone and
         * turned on **Send the transcript immediately** keeps both. The three
         * new fields come from the default block, and the default session is
         * off — which is what version 12 did, a microphone on a press only.
         */
        listen: {
          ...defaultListenSettings(),
          ...(stored !== null &&
          typeof stored === 'object' &&
          !Array.isArray(stored)
            ? stored
            : {}),
        },
      };
    },
  },
  {
    from: 13,
    to: 14,
    summary: 'added the spoken-approval choice',
    migrate(document) {
      const stored = document['speech'];
      return {
        ...document,
        /*
         * Merged, because version 13 speech has a voice, a speed and a length
         * the person chose. The new field is the only thing this step answers,
         * and its default is the behaviour a version 13 install already had:
         * nothing was answerable by a spoken word.
         */
        speech: {
          ...defaultSpeechSettings(),
          ...(stored !== null &&
          typeof stored === 'object' &&
          !Array.isArray(stored)
            ? stored
            : {}),
        },
      };
    },
  },

  {
    from: 14,
    to: 15,
    summary: 'added the capability providers and the voice routing rule',
    migrate(document) {
      return {
        ...document,
        /*
         * No picture reader and no picture maker, which is exactly what version
         * 14 did: pictures go to the model answering the turn, and `generate_image`
         * does not exist. The routing block is left alone because its rule
         * schema supplies `voice: standard` on read, and Standard is the rule
         * that does not fire.
         */
        capabilities: defaultCapabilities(),
      };
    },
  },
];

/** One place for how the settings document is read and checked for writing. */
const SETTINGS_READ: ReadVersionedOptions = {
  label: 'The settings file',
  current: SETTINGS_VERSION,
  missingVersion: 1,
  migrations: SETTINGS_MIGRATIONS,
};

/**
 * Values a pre-profile settings file may still hold.
 *
 * `workspaceRoot` and `systemPrompt` moved into the agent profile, so they are
 * no longer part of the settings schema — which means the parser strips them on
 * read. This looks at the raw file once, before anything rewrites it, so an
 * upgrade keeps the folder and the prompt the user already had.
 */
export async function readLegacyProfileSeed(file: string): Promise<{
  workspaceRoot?: string;
  systemPrompt?: string;
}> {
  try {
    const raw = JSON.parse(await readFile(file, 'utf8')) as Record<
      string,
      unknown
    >;
    const workspaceRoot = raw['workspaceRoot'];
    const systemPrompt = raw['systemPrompt'];
    return {
      // Trimmed only for the emptiness test: a real folder name may contain
      // spaces, but a blank one must not win over the app's default.
      ...(typeof workspaceRoot === 'string' && workspaceRoot.trim().length > 0
        ? {workspaceRoot}
        : {}),
      ...(typeof systemPrompt === 'string' && systemPrompt.trim().length > 0
        ? {systemPrompt}
        : {}),
    };
  } catch {
    return {};
  }
}

export class SettingsStore {
  private cache: StoredSettings | undefined;

  constructor(private readonly file: string) {}

  async load(): Promise<StoredSettings> {
    if (this.cache) {
      return this.cache;
    }

    /*
     * Versioned like every other document, and refused when it is newer.
     *
     * The leniency below is deliberate — a hand-edited block falls back on its
     * own rather than resetting everything — but leniency plus a write is how a
     * user's data disappears, and a settings file from a future build is exactly
     * the case where the read has to guess. Throwing here stops the guess from
     * becoming a write.
     */
    const read = await readVersionedDocument(this.file, SETTINGS_READ);
    if (read.state === 'too-new') {
      throw new DocumentTooNewError(
        'The settings file',
        read.found,
        read.supported,
      );
    }
    const raw: unknown =
      read.state === 'current' || read.state === 'migrated'
        ? read.document
        : undefined;

    if (read.state === 'migrated') {
      // Written back once, so the upgrade is not repeated on every launch.
      const upgraded = settingsSchema.safeParse({
        ...defaultStoredSettings(),
        ...(raw as Record<string, unknown>),
      });
      if (upgraded.success) {
        await this.write(upgraded.data);
      }
    }

    const defaults = defaultStoredSettings();
    /*
     * The nested blocks are filled in before the file is parsed as a whole.
     *
     * Each is a sub-object inside an otherwise flat document, and each is what a
     * hand-edited file or a file written by an older build gets slightly wrong —
     * which, without this, would fail the settings schema and reset *every*
     * setting. Filling them block by block means a bad block falls back on its
     * own and the model, the folder widths and the API-key choice survive.
     */
    const rawObject =
      raw !== null && typeof raw === 'object'
        ? (raw as Record<string, unknown>)
        : undefined;
    const filled = rawObject
      ? {
          ...rawObject,
          // A block that does not validate is replaced whole rather than
          // field-by-field: half of a hand-edited block is a second, quieter
          // schema, and the defaults are at least a state the app can describe.
          discord: fillBlock(
            discordSettingsSchema,
            defaults.discord,
            rawObject['discord'],
          ),
          companion: fillBlock(
            companionSettingsSchema,
            defaults.companion,
            rawObject['companion'],
          ),
          /*
           * Spoken replies are a block for the same reason: a hand-edited voice
           * must cost the voice, not every other setting. A file from before
           * version 5 has no block at all and gets the off default here as well
           * as through its migration.
           */
          speech: fillBlock(
            speechSettingsSchema,
            defaults.speech,
            rawObject['speech'],
          ),
          /*
           * Voice input is a block for the same reason: a hand-edited device id
           * must cost the microphone, not every other setting. A file from
           * before version 7 has no block at all and gets the off default here
           * as well as through its migration.
           */
          listen: fillBlock(
            listenSettingsSchema,
            defaults.listen,
            rawObject['listen'],
          ),
          appearance: fillBlock(
            appearanceSchema,
            defaults.appearance,
            rawObject['appearance'],
          ),
          /*
           * The window block, filled the same way, for the same reason: a
           * hand-edited bounds value must cost the user the position, not every
           * other setting they have. It is also what a file written before the
           * app remembered its window gets.
           */
          window: fillBlock(
            windowStateSchema,
            defaults.window,
            rawObject['window'],
          ),
          /*
           * And recall, which has the same problem as the rest: it is a block, and
           * a hand-edited switch inside it must cost that block rather than every
           * other setting the user has. It is also what a file written before the
           * feature existed gets, which is the off state.
           */
          recall: fillBlock(
            recallSettingsSchema,
            defaults.recall,
            rawObject['recall'],
          ),
          /*
           * The model endpoint block, filled over its defaults the same way. A
           * hand-edited local address that is not loopback costs the block, not
           * the rest of the document, and a file from the previous build has no
           * block at all, so it gets llama.cpp's default address and every
           * provider's catalogue default.
           */
          modelServer: fillBlock(
            modelServerSettingsSchema,
            defaults.modelServer,
            rawObject['modelServer'],
          ),
          /*
           * Routing and the price list are blocks for the same reason: a
           * hand-edited tier or a malformed price must cost that block, not
           * every other preference in the file.
           */
          routing: fillBlock(
            routingSettingsSchema,
            defaults.routing,
            rawObject['routing'],
          ),
          pricing: fillBlock(
            pricingSettingsSchema,
            defaults.pricing,
            rawObject['pricing'],
          ),
          computer: fillBlock(
            computerSettingsSchema,
            defaults.computer,
            rawObject['computer'],
          ),
          plugins: fillBlock(
            pluginSettingsSchema,
            defaults.plugins,
            rawObject['plugins'],
          ),
        }
      : raw;

    const partial = settingsPatchSchema.safeParse(filled ?? {});
    const candidate: Record<string, unknown> = partial.success
      ? {...defaults, ...definedOnly(partial.data)}
      : {...defaults};

    const result = settingsSchema.safeParse(candidate);
    this.cache = result.success ? result.data : defaults;
    return this.cache;
  }

  async patch(patch: SettingsPatch): Promise<StoredSettings> {
    return await this.enqueue(async () => {
      const current = await this.load();
      const defined = definedOnly(patch);
      /*
       * The nested blocks are merged rather than replaced.
       *
       * Their patch schemas accept any subset — that is the point, so flipping one
       * switch does not mean sending the channel name and the bot's name back —
       * but a shallow spread would then store the partial block and throw away
       * the fields the window did not mention.
       */
      const discord = defined.discord
        ? {...current.discord, ...definedOnly(defined.discord)}
        : current.discord;
      const companion = defined.companion
        ? {...current.companion, ...definedOnly(defined.companion)}
        : current.companion;
      const speech = defined.speech
        ? {...current.speech, ...definedOnly(defined.speech)}
        : current.speech;
      const listen = defined.listen
        ? {...current.listen, ...definedOnly(defined.listen)}
        : current.listen;
      const appearance = defined.appearance
        ? {...current.appearance, ...definedOnly(defined.appearance)}
        : current.appearance;
      const recall = defined.recall
        ? {...current.recall, ...definedOnly(defined.recall)}
        : current.recall;
      /*
       * The model server block is merged field by field. Saving a new address
       * must not send back a model name from a window whose copy predates a
       * discovery made in another one.
       */
      const modelServer = defined.modelServer
        ? mergeModelServer(current.modelServer, defined.modelServer)
        : current.modelServer;
      /*
       * A tier set to null removes it, and a price set to null forgets the pair;
       * both are merged rather than replaced so a second window's stale copy
       * cannot drop what it never saw.
       */
      const routing = defined.routing
        ? mergeRoutingSettings(current.routing, defined.routing)
        : current.routing;
      const pricing = defined.pricing
        ? mergePricingSettings(current.pricing, defined.pricing)
        : current.pricing;
      /*
       * The capability rows are merged the same way, and `null` is the patch's
       * own word for "clear this row": the settings document stores an absent
       * row as absence, so a shallow spread would either fail the schema on the
       * null or replace the other row with nothing.
       */
      const capabilities = defined.capabilities
        ? mergeCapabilities(current.capabilities, defined.capabilities)
        : current.capabilities;
      const merged = settingsSchema.parse({
        ...current,
        ...defined,
        discord,
        companion,
        speech,
        listen,
        appearance,
        recall,
        modelServer,
        routing,
        pricing,
        capabilities,
      });
      await this.write(merged);
      this.cache = merged;
      return merged;
    });
  }

  /**
   * The tail of the write queue.
   *
   * Every mutation here is a read-modify-write, and two of them can arrive in the
   * same tick: the settings dialog saves a text box when it loses focus and the
   * menu that took the focus in the same gesture, which is two `settings.set`
   * calls from one click. Both would read the state from before either wrote, and
   * the second write would drop the first edit — silently, because both writes
   * succeed and neither caller is told.
   */
  private writes: Promise<unknown> = Promise.resolve();

  /** Runs one mutation after every mutation queued before it, in that order. */
  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    const queued = this.writes.then(work);
    /*
     * The queue keeps moving after a failed write: one refused patch must not
     * wedge every save after it. The caller still sees its own rejection, because
     * this is the chain's tail rather than the promise handed back.
     */
    this.writes = queued.catch(() => undefined);
    return queued;
  }

  private async write(settings: StoredSettings): Promise<void> {
    // Refused before anything is written: a lenient read plus a write is how a
    // user's settings disappear.
    await assertWritable(this.file, SETTINGS_READ);
    await mkdir(dirname(this.file), {recursive: true});
    const temporary = `${this.file}.tmp`;
    await writeFile(
      temporary,
      // Stamped from here on, so the next build can tell an old file from one
      // written before versioning existed — which is what `missingVersion` was
      // for, and what stops it being needed twice.
      `${JSON.stringify({version: SETTINGS_VERSION, ...settings}, null, 2)}\n`,
      'utf8',
    );
    await rename(temporary, this.file);
  }
}

function definedOnly<T extends object>(value: T): Partial<T> {
  const output: Partial<T> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (entry !== undefined) {
      output[key as keyof T] = entry as T[keyof T];
    }
  }
  return output;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/**
 * Fills one nested block over its defaults, or falls back to them whole.
 *
 * The rule the Discord block always used, generalised: a block that does not
 * validate is replaced rather than merged field-by-field, because half of a
 * hand-edited block is a second, quieter schema.
 */
function fillBlock<T extends object>(
  schema: {
    safeParse: (value: unknown) => {success: boolean; data?: T};
  },
  defaults: T,
  raw: unknown,
): T {
  const parsed = schema.safeParse({...defaults, ...asRecord(raw)});
  return parsed.success && parsed.data ? parsed.data : defaults;
}

/**
 * Applies a model-server patch over what is stored.
 *
 * One endpoint at a time, for the reason the store merges any block: saving a new
 * address must not send back a model name from a window whose copy predates a
 * discovery in another one, and choosing a provider must not rewrite the config
 * of the one it is replacing. The URL is normalised by the patch schema, and the
 * merged block is validated as a whole in `settingsSchema.parse`, so a
 * hand-edited local address that is not loopback cannot survive a write.
 */
export function mergeModelServer(
  current: ModelServerSettings,
  patch: ModelServerPatch,
): ModelServerSettings {
  const configs = {...current.configs};
  for (const provider of MODEL_PROVIDER_IDS) {
    const entry = patch.configs?.[provider];
    if (entry === undefined) {
      continue;
    }
    configs[provider] = {...configs[provider], ...definedOnly(entry)};
  }
  return {
    active: patch.active ?? current.active,
    configs,
  };
}

/**
 * Applies a capabilities patch over what is stored.
 *
 * One row at a time, because the two rows are two different questions and a
 * shallow spread was silently replacing the picture maker whenever the picture
 * reader was set. `null` is the patch schema's word for "clear this row", and
 * the document's word for a cleared row is absence, so it deletes rather than
 * stores: a stored `null` would fail the schema and refuse the whole write,
 * which is what the Capabilities card's "not set up" option used to do.
 */
export function mergeCapabilities(
  current: Capabilities,
  patch: CapabilitiesPatch,
): Capabilities {
  const merged: Capabilities = {...current};
  for (const kind of CAPABILITY_KINDS) {
    const value = patch[kind];
    if (value === undefined) {
      continue;
    }
    if (value === null) {
      delete merged[kind];
    } else {
      merged[kind] = value;
    }
  }
  return merged;
}
