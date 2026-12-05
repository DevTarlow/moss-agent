/**
 * Settings.
 *
 * The screen that makes "every capability is something the user turns on" true
 * rather than a description of a state nobody can leave. Until this existed the
 * grants were a hardcoded default with no way to change them.
 *
 * There is one screen now. It used to come in two sizes, with a switch between
 * them; that switch made "the everyday settings" a mode somebody had to leave to
 * change the assistant's identity, and it made the app look like two products.
 * Every
 * capability is still a switch, and every switch is here.
 *
 * **Five areas that stay open, and cards that fold inside them.** Every area has
 * its own card group, and each card folds under its own title: one screen where
 * every control lives, and headings to scan rather than twenty cards in a row.
 * `SettingsArea` draws the area and `SettingsSection` the card.
 *
 * The screen has a window of its own now. It used to be a view inside the app's
 * chat window, with a **Back to chat** button that closed it and a first-run
 * fallback that could replace it; the app is the moss ball, so this is a compact
 * Settings window opened from the moss's cog, the tray or a shortcut, and the
 * window frame is the way out.
 *
 * The repair that matters most is first in spirit. The app carries no model, so
 * a fresh install cannot answer until its server is connected — and the card
 * that does it, the Model server card, is where a launch with the server off
 * sends somebody. Connectors are on the same screen for the same reason from the
 * other end:
 * the card is where a server is added and trusted, and a capability nobody can
 * see is one nobody turns on.
 *
 * The tool list is drawn in two groups, and the grouping is the point. Twenty
 * checkboxes with no distinction between reading a file and running a shell
 * command is a list nobody can make a decision from — so the ones that merely
 * look are separated from the ones that can change something, and the second
 * group says what is at stake. The setup flow asks the same question on its
 * access step, because that is the moment the choice is made.
 *
 * Above the switches, the same two control choices the first run asks about are
 * offered for the assistant. They are a shortcut over the one grant,
 * not a mode: picking one writes `enabledTools`, every switch below stays
 * visible, and a switch turned afterwards simply makes the grant custom.
 *
 * **One assistant, one profile.** There is no roster to switch between, so the
 * screen edits the single `AgentProfile` that `settings.profile` names. The IPC
 * namespace still says `profiles` because renaming it means migrating the
 * document rather than changing copy.
 *
 * Saving is immediate per switch rather than behind a Save button. Each toggle
 * is one independent fact, and a form that can be abandoned leaves the screen
 * disagreeing with the file.
 */
import {useEffect, useState} from 'react';

import type {
  AgentProfile,
  AppInfo,
  CatalogTool,
  CompanionAnswerLength,
  McpStatus,
  ProfileCatalog,
  PublicSettings,
  SkillDraft,
  SkillHistoryEntry,
  StoredSkill,
  UpdateCheck,
} from '@marimo/protocol';

import {
  COMPANION_ANSWER_LENGTHS,
  SKILL_DESCRIPTION_MAX,
  SKILL_INSTRUCTIONS_MAX,
  THEME_MODES,
} from '@marimo/protocol';

import {ANSWER_LENGTH_LABELS} from '../answer-length.js';
import {chosenPreset} from '../capabilities.js';
import {describe} from '../describe.js';
import {Connectors} from './Connectors.js';
import {ControlChoice} from './ControlChoice.js';
import {Computer} from './Computer.js';
import {Jobs} from './Jobs.js';
import {Memory} from './Memory.js';
import {Capabilities} from './Capabilities.js';
import {ModelServerSection} from './ModelServerSection.js';
import {Plugins} from './Plugins.js';
import {Recall} from './Recall.js';
import {ResetMarimo} from './ResetMarimo.js';
import {SettingsArea} from './SettingsGroup.js';
import {SettingsSection} from './SettingsSection.js';
import {Speech} from './Speech.js';
import {VoiceInput} from './VoiceInput.js';

interface Loaded {
  settings: PublicSettings;
  catalog: ProfileCatalog;
  /** Version and shortcuts, for the About footer. */
  info: AppInfo;
  /**
   * The skills on disk, as files.
   *
   * Read here rather than through `catalog.skills`, which carries only the name
   * and description the prompt advertises: the card edits the instructions and
   * needs the folder id, and a second read of the same folder would be a second
   * answer to what is in it.
   */
  skills: StoredSkill[];
  profile: AgentProfile | undefined;
  statuses: Record<string, McpStatus>;
  /** Whether the floating companion is on screen. */
  companionVisible: boolean;
}

export function Settings({
  openSection,
}: {
  /**
   * A card to open on the first read, for a caller that sent the user here.
   *
   * Added to whatever the file already had open rather than replacing it: this
   * is somebody arriving with one question, not somebody rearranging the page.
   */
  openSection?: string;
}): React.JSX.Element {
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  /**
   * The fields being edited. Committed on blur, not on every letter.
   *
   * `persona` is a string here and optional on the profile, because a text box
   * has no way to show "absent" and `''` is what an empty one means. `identity`
   * is the stored Role, and the field is labelled Role everywhere the person
   * reads it.
   */
  const [draft, setDraft] = useState<{
    name: string;
    identity: string;
    persona: string;
  } | null>(null);
  /**
   * The sections the user has opened, by title.
   *
   * Here rather than inside each panel because the file stores the list whole:
   * one write carries every open section, and a panel writing only its own name
   * would fold all the others. `null` until the file has been read, so an empty
   * list — every section folded — is never confused with not having looked yet.
   */
  const [openSections, setOpenSections] = useState<string[] | null>(null);
  /**
   * Whether the Persona field is asking before replacing the person's words.
   *
   * The Role's Reset is a button anybody can press without fear: it restores
   * text the app wrote. The Persona's template text is different — pressing it
   * would replace something only the person wrote — so it asks first, in place.
   */
  const [confirmingPersona, setConfirmingPersona] = useState(false);
  const load = async (): Promise<void> => {
    try {
      const {settings} = await window.marimo.call('settings.get', {});
      const info = await window.marimo.call('app.info', {});
      const profile = settings.profile;
      const catalog = await window.marimo.call('profiles.catalog', {});
      const {skills} = await window.marimo.call('skills.list', {});
      const statuses = await window.marimo.call('mcp.statuses', {});
      const companion = await window.marimo.call('companion.status', {});
      setLoaded({
        settings,
        catalog,
        info,
        profile,
        skills,
        statuses,
        companionVisible: companion.visible,
      });
      setDraft(
        profile === undefined
          ? null
          : {
              name: profile.name,
              identity: profile.identity,
              persona: profile.persona ?? '',
            },
      );
      /*
       * Seeded once. Every later read is the reload that follows a write, and
       * that write came from the list already on screen — taking the file's copy
       * instead would be taking the same list back, or throwing away the fold
       * somebody just made if the write was slower than the read.
       */
      setOpenSections(
        (current) =>
          current ??
          (openSection === undefined
            ? settings.expandedSections
            : [...new Set([...settings.expandedSections, openSection])]),
      );
    } catch (failure) {
      setProblem(describe(failure));
    }
  };

  useEffect(() => {
    void load();
  }, []);

  /*
   * The model server is started and stopped outside this window, so the card's
   * status is a live fact rather than a copy of the last settings read. The old
   * window folded these events into the payload it passed down; there is one
   * window now, so the screen itself listens.
   */
  useEffect(() => {
    const off = window.marimo.onEvent((event) => {
      if (event.type !== 'model.status') {
        return;
      }
      setLoaded((current) => {
        if (current === null) {
          return current;
        }
        const ready = event.status.state === 'ready';
        const next: PublicSettings = {
          ...current.settings,
          modelServerStatus: event.status,
          modelReady: ready,
        };
        if (ready) {
          delete next.modelProblem;
        } else {
          next.modelProblem =
            event.status.detail ??
            'The model server is not answering. Open Settings → Model server.';
        }
        return {...current, settings: next};
      });
    });
    return off;
  }, []);

  /*
   * A card named by the caller — the moss's cog sends the Model server card
   * when the app cannot answer, and the tray sends Memory or Jobs — is merged
   * into what is already open, then scrolled into view.
   *
   * Merged only once the stored list has been read, because the first visit's
   * seed is `load`'s job: doing it here would replace the persisted fold state
   * with this one card.
   */
  useEffect(() => {
    if (openSection === undefined) {
      return;
    }
    setOpenSections((current) =>
      current === null || current.includes(openSection)
        ? current
        : [...current, openSection],
    );
    /*
     * After the frame that opens the card, so the element exists and is at its
     * open height when it is scrolled to. A targeted card low on the screen
     * would otherwise open off-screen and look ignored.
     */
    const frame = window.requestAnimationFrame(() => {
      const cards = document.querySelectorAll('details.settings-section');
      for (const card of cards) {
        if (card.querySelector('h3')?.textContent !== openSection) {
          continue;
        }
        card.scrollIntoView({block: 'center'});
        return;
      }
    });
    return () => {
      window.cancelAnimationFrame(frame);
    };
  }, [openSection]);

  /**
   * Runs a change, and says so when it fails rather than pretending.
   *
   * Answers whether it landed, because the skills editor has a draft to keep:
   * closing it on a refused save would throw away what the person wrote and
   * leave only the sentence at the top of the screen.
   */
  const change = async (work: () => Promise<unknown>): Promise<boolean> => {
    setSaving(true);
    setProblem(null);
    try {
      await work();
      await load();
      return true;
    } catch (failure) {
      setProblem(describe(failure));
      return false;
    } finally {
      setSaving(false);
    }
  };

  /**
   * Takes a write's own answer into the screen.
   *
   * The Model server card's form, its advisor and the routing card each answer
   * with a fresh payload; storing it here is what makes the card that wrote and
   * the status beside it one fact rather than two waiting for a reload.
   */
  const applySettings = (next: PublicSettings): void => {
    setLoaded((current) =>
      current === null ? current : {...current, settings: next},
    );
  };

  /**
   * Opens or folds one section, and stores the fact.
   *
   * The only control on this screen drawn before it is written. Every other
   * switch here is a fact about how the agent behaves; this is a fact about
   * where somebody is looking, and a panel that spent a round trip deciding
   * whether to close would feel like it had missed the click. A refused write
   * puts the list back where it was, so the dialog never disagrees with the
   * file about what is open.
   *
   * Deliberately not the `saving` flag the other writes set: that flag disables
   * every switch on the screen, and a fold changes none of them. Raising it here
   * greyed out the whole dialog — including the section being opened — for the
   * duration of a write about where a panel sits.
   */
  const fold = (title: string, expanded: boolean): void => {
    const before = openSections ?? [];
    const after = expanded
      ? [...new Set([...before, title])]
      : before.filter((name) => name !== title);
    setOpenSections(after);
    setProblem(null);
    void window.marimo
      .call('settings.set', {patch: {expandedSections: after}})
      .then(() => load())
      .catch((failure) => {
        setOpenSections(before);
        setProblem(describe(failure));
      });
  };

  const toggle = (tool: CatalogTool, on: boolean): void => {
    const profile = loaded?.profile;
    if (profile === undefined) {
      return;
    }
    const enabled = new Set(profile.enabledTools);
    if (on) {
      enabled.add(tool.name);
    } else {
      enabled.delete(tool.name);
    }
    writeTools([...enabled]);
  };

  /** Writes a grant, whoever asked for it — a switch or one of the cards. */
  const writeTools = (enabledTools: string[]): void => {
    void change(async () => {
      await window.marimo.call('profiles.update', {patch: {enabledTools}});
    });
  };

  /**
   * Switches one skill on or off for the assistant.
   *
   * The grant is the skill's name, so the switch and the prompt are the same
   * fact: a skill that is off is neither advertised nor loadable.
   */
  const toggleSkill = (name: string, on: boolean): void => {
    const profile = loaded?.profile;
    if (profile === undefined) {
      return;
    }
    const enabled = new Set(profile.enabledSkills);
    if (on) {
      enabled.add(name);
    } else {
      enabled.delete(name);
    }
    void change(async () => {
      await window.marimo.call('profiles.update', {
        patch: {enabledSkills: [...enabled]},
      });
    });
  };

  if (loaded === null) {
    return (
      <div className="settings">
        <div className="settings-inner">
          <p className="settings-muted">
            {problem ?? 'Reading your settings…'}
          </p>
        </div>
      </div>
    );
  }

  const granted = new Set(loaded.profile?.enabledTools ?? []);
  const opened = new Set(openSections ?? []);
  /*
   * The two seeds, read from the catalogue rather than imported: the catalogue
   * answers them for the one assistant this install has, so Reset restores
   * exactly what a fresh install was seeded with.
   */
  const resetRole = loaded.catalog.roleSeed;
  const resetPersona = loaded.catalog.personaSeed;
  /*
   * Reset would be a no-op only when the box already shows that text *and* that
   * is what is stored. A box showing the default it has not saved yet is a
   * change waiting to happen, and the button is how it gets saved.
   */
  const roleAtDefault =
    loaded.profile !== undefined &&
    draft?.identity === resetRole &&
    loaded.profile.identity === resetRole;
  /*
   * Grouped by the grant itself, which is the one fact about a tool that cannot
   * be out of date — it is the same value the switch is drawn from. An earlier
   * version grouped by a hand-written "looking" or "acting" classification, and
   * that list had already drifted from the tools it described.
   */
  const onByDefault = loaded.catalog.tools.filter((tool) => tool.byDefault);
  const offByDefault = loaded.catalog.tools.filter((tool) => !tool.byDefault);
  /*
   * The high-level choice, derived from the same grant the switches below read.
   * It is never stored: an assistant granted exactly one of these lists is that
   * card, and one with a switch changed is neither, which is the honest
   * answer rather than a second place for the choice to disagree with the grant.
   */
  const controlPresets = loaded.catalog.controlPresets;
  const chosenControl = chosenPreset(
    controlPresets,
    loaded.profile?.enabledTools ?? [],
  );
  return (
    <div className="settings">
      <div className="settings-inner">
        <header className="settings-head">
          <h2>Settings</h2>
        </header>

        {problem !== null && (
          <div className="error" role="alert">
            <span>{problem}</span>
          </div>
        )}

        {/*
          What answers.

          It is not tuning: a fresh install has nothing to think with until its
          server answers, and the card a first run's notice sends somebody to has
          to be able to fix that. The form writes into the loaded payload so the
          status beside the fields moves without a full reload.
        */}
        <SettingsArea
          title="Model server"
          blurb={
            'The program that answers: where it listens, which model it ' +
            'reports, and the key when it is a hosted provider.'
          }
        >
          <ModelServerSection
            settings={loaded.settings}
            opened={opened}
            onToggle={fold}
            onSettings={applySettings}
            onSaved={load}
          />
        </SettingsArea>

        <SettingsArea
          title="Capabilities, computer & connectors"
          blurb={
            'Who reads pictures, whether this app may look at the screen and use ' +
            'the pointer, and which tool servers it can reach. The computer card ' +
            'also says whether this session has the accessibility tree and an ' +
            'input backend.'
          }
        >
          <Capabilities
            opened={opened}
            onToggle={fold}
            settings={loaded.settings}
            saving={saving}
            onPatch={(patch) =>
              change(async () => {
                await window.marimo.call('settings.set', {patch});
              })
            }
          />

          {/*
            The install's own permission to see the screen and touch the pointer.
            In this area because it is the second half of the same question the
            picture rows ask: one says who reads a picture, this says whether
            anything may look at or touch the screen at all.
          */}
          <Computer
            enabled={loaded.settings.computer.enabled}
            opened={opened}
            onToggle={fold}
            onChange={() => {
              void load();
            }}
          />
          {/*
            Which connectors exist is not tuning: an install where nothing can be
            reached until a server is added would look like an app with no such
            feature. The per-agent grant lives with the agent, above; this card is
            the install's own list, and it is where a server is dialled.
          */}
          <Connectors
            servers={loaded.settings.mcpServers}
            statuses={loaded.statuses}
            encryptionAvailable={loaded.settings.encryptionAvailable}
            opened={opened}
            onToggle={fold}
            onChange={() => {
              void load();
            }}
          />

          <Plugins
            opened={opened}
            onToggle={fold}
            encryptionAvailable={loaded.settings.encryptionAvailable}
          />
        </SettingsArea>

        <SettingsArea
          title="Companion, voice & recall"
          blurb={
            'The surfaces that are not a chat: the floating moss, spoken ' +
            'replies, voice input, and Recall.'
          }
        >
          <SettingsSection
            title="Desktop companion"
            opened={opened}
            onToggle={fold}
          >
            <p className="settings-muted">
              A moss ball that floats above your other windows with its own chat
              bar, so you can ask something without opening this one. It shares
              this conversation — anything you say to it is here too.
            </p>
            <label className="settings-check">
              <input
                type="checkbox"
                checked={loaded.companionVisible}
                disabled={saving}
                onChange={(event) => {
                  const visible = event.target.checked;
                  void change(async () => {
                    await window.marimo.call('companion.setVisible', {visible});
                  });
                }}
              />
              <span>
                Show the companion
                <em className="settings-why">
                  Drag it by the moss to move it. Clicking through to whatever is
                  behind works anywhere there is nothing to click.
                </em>
              </span>
            </label>

            <h4 className="settings-group">How it answers</h4>
            <p className="settings-muted">
              How long the answers are when you ask at the moss. This travels
              with the question rather than with the conversation, so a spoken
              question does not make the next typed answer terse as well.
            </p>
            <select
              className="settings-input"
              value={loaded.settings.companion.answerLength}
              disabled={saving}
              aria-label="Answer length"
              onChange={(event) => {
                const answerLength = event.target.value as CompanionAnswerLength;
                void change(async () => {
                  await window.marimo.call('settings.set', {
                    patch: {companion: {answerLength}},
                  });
                });
              }}
            >
              {COMPANION_ANSWER_LENGTHS.map((length) => (
                <option key={length} value={length}>
                  {ANSWER_LENGTH_LABELS[length]}
                </option>
              ))}
            </select>

            <h4 className="settings-group">How much it shows</h4>
            <label className="settings-field">
              <span>
                Messages above the moss
                <em className="settings-why">
                  Older ones are in the moss's History. Fewer keeps the pet to
                  the answer that just arrived.
                </em>
              </span>
              <input
                className="settings-input"
                type="number"
                min={1}
                max={20}
                value={loaded.settings.companion.visibleMessages}
                disabled={saving}
                onChange={(event) => {
                  const visibleMessages = Number(event.target.value);
                  /*
                   * A field being cleared, or a keypress that would leave a 0 or a
                   * 40 in it, passes through values the schema refuses. Writing one
                   * would be a failed call and an error line under a spinner, so
                   * the field is allowed to disagree with the stored number for as
                   * long as it takes to type a good one — and the stored number is
                   * what is still in force.
                   */
                  if (
                    !Number.isInteger(visibleMessages) ||
                    visibleMessages < 1 ||
                    visibleMessages > 20
                  ) {
                    return;
                  }
                  void change(async () => {
                    await window.marimo.call('settings.set', {
                      patch: {companion: {visibleMessages}},
                    });
                  });
                }}
              />
            </label>

            <label className="settings-check">
              <input
                type="checkbox"
                checked={loaded.settings.companion.alwaysOnTop}
                disabled={saving}
                onChange={(event) => {
                  const alwaysOnTop = event.target.checked;
                  void change(async () => {
                    await window.marimo.call('settings.set', {
                      patch: {companion: {alwaysOnTop}},
                    });
                  });
                }}
              />
              <span>
                Float above other windows
                <em className="settings-why">
                  Turn this off while presenting or watching something
                  full-screen, and the moss stops covering it. It can then go
                  behind the window you are working in, so it may need moving back
                  out.
                </em>
              </span>
            </label>

            <label className="settings-check">
              <input
                type="checkbox"
                checked={loaded.settings.companion.clickThrough}
                disabled={saving}
                onChange={(event) => {
                  const clickThrough = event.target.checked;
                  void change(async () => {
                    await window.marimo.call('settings.set', {
                      patch: {companion: {clickThrough}},
                    });
                  });
                }}
              />
              <span>
                Clicks pass through where there is nothing to click
                <em className="settings-why">
                  On is what makes the moss sit on the desktop rather than in a
                  box over it. Turn it off if the moss ever stops responding to
                  the mouse — the window then keeps the mouse everywhere inside
                  it, including the empty space around the moss.
                </em>
              </span>
            </label>
          </SettingsSection>

          <Speech
            opened={opened}
            onToggle={fold}
            settings={loaded.settings}
            saving={saving}
            onPatch={(patch) =>
              change(async () => {
                await window.marimo.call('settings.set', {patch});
              })
            }
          />

          <VoiceInput
            opened={opened}
            onToggle={fold}
            settings={loaded.settings}
            saving={saving}
            onPatch={(patch) =>
              change(async () => {
                await window.marimo.call('settings.set', {patch});
              })
            }
          />

          {/*
            Recall sits with the surfaces because it is a way of finding things
            across the app — the folder, memory, the conversations — and not a
            fact about the assistant. Memory, which it indexes, is in Assistant
            & memory below.
          */}
          <Recall opened={opened} onToggle={fold} />

        </SettingsArea>

        <SettingsArea
          title="Assistant"
          blurb={
            'The assistant talking to you: its name, Role and Persona, its ' +
            'abilities, and the skills it can load.'
          }
        >
          {draft !== null && loaded.profile !== undefined && (
            <SettingsSection title="Assistant" opened={opened} onToggle={fold}>
              <label className="settings-field">
                <span>Name</span>
                <input
                  className="settings-input"
                  value={draft.name}
                  disabled={saving}
                  onChange={(event) => {
                    setDraft({...draft, name: event.target.value});
                  }}
                  onBlur={() => {
                    const name = draft.name.trim();
                    if (name.length === 0 || name === loaded.profile?.name) {
                      // Put back rather than saved: an agent with no name is one
                      // nobody can pick out of the list, and the field is the only
                      // place that says so.
                      setDraft({...draft, name: loaded.profile?.name ?? ''});
                      return;
                    }
                    void change(async () => {
                      await window.marimo.call('profiles.update', {
                        patch: {name},
                      });
                    });
                  }}
                />
              </label>
{/*
               * Persona first, because it is the field the person is here for.
               * The Role below is the app's brief: real, editable, and reset in
               * one press, but not something most people need to touch.
               *
               * Not a `<label>` around either field, because both hold buttons: a
               * click anywhere inside a label focuses its control, so the buttons
               * below would have been clicks on the text box. The names are
               * carried by `aria-label` instead.
               */}
              <div className="settings-field">
                <span>Persona</span>
                <em className="settings-why">
                  Who this assistant is, what it is for, and how you want to be spoken
                  to. This is your text; the app seeds it once and never resets it
                  on its own.
                </em>
                <textarea
                  className="settings-input settings-preferences"
                  rows={6}
                  aria-label="Persona"
                  placeholder="Dry and precise, never flatters me. Call me Tarlow, and say when you are unsure rather than guessing."
                  value={draft.persona}
                  disabled={saving}
                  onChange={(event) => {
                    setDraft({...draft, persona: event.target.value});
                  }}
                  onBlur={() => {
                    const stored = loaded.profile?.persona ?? '';
                    if (draft.persona === stored) {
                      return;
                    }
                    const persona = draft.persona;
                    void change(async () => {
                      await window.marimo.call('profiles.update', {
                        patch: {persona},
                      });
                    });
                  }}
                />
                {/*
                 * The template text is a seed, not a default: pressing this
                 * replaces words only the person wrote, so it asks first. The
                 * Role's Reset below does not need to, because everything it
                 * restores is the app's.
                 */}
                {resetPersona !== undefined &&
                  resetPersona.length > 0 &&
                  draft.persona !== resetPersona && (
                    <div className="settings-row">
                      {confirmingPersona ? (
                        <>
                          <span className="settings-muted">
                            Replace your persona with the starter text?
                          </span>
                          <button
                            type="button"
                            className="button button-quiet button-small"
                            disabled={saving}
                            onClick={() => {
                              setConfirmingPersona(false);
                            }}
                          >
                            Cancel
                          </button>
                          <button
                            type="button"
                            className="button button-danger button-small"
                            disabled={saving}
                            onClick={() => {
                              setConfirmingPersona(false);
                              setDraft({...draft, persona: resetPersona});
                              void change(async () => {
                                await window.marimo.call('profiles.update', {
                                  patch: {persona: resetPersona},
                                });
                              });
                            }}
                          >
                            Replace
                          </button>
                        </>
                      ) : (
                        <button
                          type="button"
                          className="button button-quiet"
                          disabled={saving}
                          onClick={() => {
                            setConfirmingPersona(true);
                          }}
                        >
                          Use the starter text
                        </button>
                      )}
                    </div>
                  )}
              </div>
              <div className="settings-field">
                <span>Role</span>
                <em className="settings-why">
                  The app&rsquo;s brief for the assistant: what it is for, what it
                  may claim, and how it works. You can change it, but most people
                  do not need it touched.
                </em>
                <textarea
                  className="settings-input settings-identity"
                  rows={6}
                  aria-label="Role"
                  value={draft.identity}
                  disabled={saving}
                  onChange={(event) => {
                    setDraft({...draft, identity: event.target.value});
                  }}
                  onBlur={() => {
                    if (draft.identity === loaded.profile?.identity) {
                      return;
                    }
                    const identity = draft.identity;
                    void change(async () => {
                      await window.marimo.call('profiles.update', {
                        patch: {identity},
                      });
                    });
                  }}
                />
                <div className="settings-row">
                  {/*
                   * Saved in the click rather than left to a blur: the blur fires
                   * first when the button takes focus, and would write whatever
                   * the box held *before* the reset. The store serialises the
                   * two, so the default is what lands.
                   */}
                  <button
                    type="button"
                    className="button button-quiet"
                    disabled={saving || roleAtDefault}
                    onClick={() => {
                      setDraft({...draft, identity: resetRole});
                      void change(async () => {
                        await window.marimo.call('profiles.update', {
                          patch: {identity: resetRole},
                        });
                      });
                    }}
                  >
                    Reset to default
                  </button>
                </div>
              </div>
            </SettingsSection>
          )}

          {/*
            What the agent may do. The two control choices are the same grant the
            setup flow asks about, as a shortcut over the switches below — not a
            mode, because every switch is still here. Both write the same
            `enabledTools`, so the profile remains the one truth.
          */}
          <SettingsSection
            title={`What ${loaded.profile?.name ?? 'the assistant'} can do`}
            opened={opened}
            onToggle={fold}
          >
            <h4 className="settings-group">How much can it do?</h4>
            <ControlChoice
              presets={controlPresets}
              chosenId={chosenControl?.id}
              disabled={saving || loaded.profile === undefined}
              onChoose={(preset) => {
                if (
                  loaded.profile === undefined ||
                  chosenControl?.id === preset.id
                ) {
                  return;
                }
                writeTools([...preset.tools]);
              }}
            />
            <p className="settings-why">
              This sets every switch below at once. Change any of them afterwards
              and it keeps your own mix.
            </p>
            {chosenControl === undefined && (
              <p className="settings-muted">
                It has its own mix of tools. Picking a card above replaces
                it.
              </p>
            )}

            <p className="settings-muted">
              A tool that is switched off is not offered to the model at all — it
              is not a suggestion it might ignore.
            </p>

            <h4 className="settings-group">On to begin with</h4>
            {onByDefault.map((tool) => (
              <ToolRow
                key={tool.name}
                tool={tool}
                on={granted.has(tool.name)}
                disabled={saving}
                onChange={toggle}
              />
            ))}

            <h4 className="settings-group">Off until you turn it on</h4>
            {offByDefault.map((tool) => (
              <ToolRow
                key={tool.name}
                tool={tool}
                on={granted.has(tool.name)}
                disabled={saving}
                onChange={toggle}
              />
            ))}

          </SettingsSection>

          {/*
            The procedures the assistant can load.

            Separate from the tool list because a skill is not a tool: it is prompt
            text the model reads when a task matches, and the grant is per name.
            The editor is here so a person can write one without asking the model,
            and the save tool above is the other way in.
          */}
          <SettingsSection title="Skills" opened={opened} onToggle={fold}>
            <SkillsCard
              skills={loaded.skills}
              granted={new Set(loaded.profile?.enabledSkills ?? [])}
              canWrite={
                loaded.profile?.enabledTools.includes('save_skill') ?? false
              }
              disabled={saving}
              onGrant={toggleSkill}
              onSave={async (draft, id) =>
                await change(async () => {
                  await window.marimo.call('skills.save', {
                    ...(id === undefined ? {} : {id}),
                    draft,
                  });
                })
              }
              onRemove={async (id) =>
                await change(async () => {
                  await window.marimo.call('skills.remove', {id});
                })
              }
              onHistory={async (id) => {
                try {
                  const {entries} = await window.marimo.call('skills.history', {
                    id,
                  });
                  return entries;
                } catch {
                  return null;
                }
              }}
              onRestore={async (id, entryId) =>
                await change(async () => {
                  await window.marimo.call('skills.restore', {id, entryId});
                })
              }
            />
          </SettingsSection>

        </SettingsArea>

        <SettingsArea
          title="Memory & jobs"
          blurb={
            'What the assistant remembers, and the work it has been asked to ' +
            'run on a schedule.'
          }
        >
          {/*
            The assistant's scheduled work, in one place.

            It lives beside Skills because a job is something the assistant
            does on its own. The card is a reader first: a job belongs to the
            conversation that made it, and the person should not have to
            remember which one that was.
          */}
          <Jobs
            opened={opened}
            onToggle={fold}
          />

          <Memory
            opened={opened}
            onToggle={fold}
            onChange={() => {
              void load();
            }}
          />
        </SettingsArea>

        <SettingsArea
          title="Appearance & About"
          blurb={
            'How the app looks, which version you are on, and the two ways to ' +
            'start over.'
          }
        >
          <SettingsSection title="Appearance" opened={opened} onToggle={fold}>
            <div className="settings-field">
              <span>Theme</span>
              <div className="theme-switch" role="group" aria-label="Theme">
                {THEME_MODES.map((mode) => (
                  <button
                    key={mode}
                    type="button"
                    className="theme-button"
                    /* Pressed means "this is the preference", not "this is the
                       colour" — with System chosen, neither Light nor Dark is
                       pressed even though one of them is what you are looking at. */
                    aria-pressed={loaded.settings.appearance.theme === mode}
                    disabled={saving}
                    onClick={() => {
                      void change(async () => {
                        await window.marimo.call('settings.set', {
                          patch: {appearance: {theme: mode}},
                        });
                      });
                    }}
                  >
                    {mode}
                  </button>
                ))}
              </div>
              <em className="settings-why">
                System uses this computer’s light or dark setting. Light and Dark
                pin one.
              </em>
            </div>
          </SettingsSection>

          {/*
            Updates and Reset are about the install rather than about the
            assistant or its work, so they sit together at the bottom.

            The reset is last because it is the thing fewest people want, and
            because a card that erases the rest should not sit above any of it.
            `saving` is passed as well as the card's own state: a settings write
            already in flight can land after the folder is emptied, and a
            `settings.json` that comes back is a reset that silently undid itself.
          */}
          <Updates opened={opened} onToggle={fold} info={loaded.info} />

          <ResetMarimo
            opened={opened}
            onToggle={fold}
            disabled={saving}
            folder={loaded.info.userData}
          />
        </SettingsArea>
      </div>
    </div>
  );
}

function SkillsCard({
  skills,
  granted,
  canWrite,
  disabled,
  onGrant,
  onSave,
  onRemove,
  onHistory,
  onRestore,
}: {
  skills: StoredSkill[];
  granted: Set<string>;
  canWrite: boolean;
  disabled: boolean;
  onGrant: (name: string, on: boolean) => void;
  onSave: (draft: SkillDraft, id?: string) => Promise<boolean>;
  onRemove: (id: string) => Promise<boolean>;
  onHistory: (id: string) => Promise<SkillHistoryEntry[] | null>;
  onRestore: (id: string, entryId: string) => Promise<boolean>;
}): React.JSX.Element {
  const [editing, setEditing] = useState<{
    id?: string;
    draft: SkillDraft;
  } | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);
  const [writing, setWriting] = useState(false);
  const [history, setHistory] = useState<{
    id: string;
    entries: SkillHistoryEntry[];
    error: string | null;
  } | null>(null);
  const [restoring, setRestoring] = useState<string | null>(null);

  const blank = (): SkillDraft => ({
    name: '',
    description: '',
    instructions: '',
  });
  const draft = editing?.draft;
  const ready =
    draft !== undefined &&
    draft.name.trim().length > 0 &&
    draft.description.trim().length > 0 &&
    draft.instructions.trim().length > 0 &&
    draft.description.length <= SKILL_DESCRIPTION_MAX &&
    draft.instructions.length <= SKILL_INSTRUCTIONS_MAX;
  const busy = disabled || writing;

  const save = async (): Promise<void> => {
    if (editing === null || !ready) {
      return;
    }
    setWriting(true);
    const saved = await onSave(
      {
        name: editing.draft.name.trim(),
        description: editing.draft.description.trim(),
        instructions: editing.draft.instructions.trim(),
      },
      editing.id,
    );
    setWriting(false);
    // On a refusal the draft stays open: the sentence at the top of Settings is
    // the explanation, and the text is the thing the person would otherwise have
    // to write again.
    if (saved) {
      setEditing(null);
    }
  };

  return (
    <div className="skills-card">
      <p className="settings-muted">
        A skill is instructions the assistant loads when a task matches one. It sees
        each skill&rsquo;s name and one-line description in every conversation,
        and reads the procedure only when it needs it.
      </p>
      <p className="settings-why">
        {canWrite
          ? 'It may also write a skill itself: ask it to remember a way of working, or run /learn after a conversation.'
          : 'It cannot write a skill itself. Switch on “save_skill” above if you want it to, or write one here.'}
      </p>

      {editing === null ? (
        <div className="settings-row">
          <button
            type="button"
            className="button"
            disabled={disabled}
            onClick={() => {
              setEditing({draft: blank()});
            }}
          >
            New skill
          </button>
        </div>
      ) : (
        <div className="skills-editor">
          <label className="settings-field">
            <span>Name</span>
            <input
              className="settings-input"
              value={editing.draft.name}
              disabled={busy}
              placeholder="weekly-inbox-triage"
              onChange={(event) => {
                setEditing({
                  ...editing,
                  draft: {...editing.draft, name: event.target.value},
                });
              }}
            />
            <em className="settings-why">
              Short and kebab-case. It becomes the folder name and the name the
              assistant loads.
            </em>
          </label>

          <label className="settings-field">
            <span>Description</span>
            <input
              className="settings-input"
              value={editing.draft.description}
              disabled={busy}
              maxLength={SKILL_DESCRIPTION_MAX}
              placeholder="Sort the inbox every Monday morning."
              onChange={(event) => {
                setEditing({
                  ...editing,
                  draft: {...editing.draft, description: event.target.value},
                });
              }}
            />
            <em className="settings-why">
              One line saying when to use it. This is what it sees on every
              turn, so keep it to the trigger.
            </em>
          </label>

          <label className="settings-field">
            <span>Instructions</span>
            <textarea
              className="settings-input skills-instructions"
              value={editing.draft.instructions}
              disabled={busy}
              maxLength={SKILL_INSTRUCTIONS_MAX}
              rows={12}
              placeholder={
                '1. Read the unread mail.\n2. Group it by sender.\n3. …'
              }
              onChange={(event) => {
                setEditing({
                  ...editing,
                  draft: {...editing.draft, instructions: event.target.value},
                });
              }}
            />
            <em className="settings-why">
              The procedure, in the imperative. This text is loaded only when
              the skill is used.
            </em>
          </label>

          <p className="settings-muted">
            {editing.draft.instructions.length.toLocaleString()} /{' '}
            {SKILL_INSTRUCTIONS_MAX.toLocaleString()} characters
          </p>

          <div className="settings-row">
            <button
              type="button"
              className="button"
              disabled={!ready || busy}
              onClick={() => {
                void save();
              }}
            >
              {editing.id === undefined ? 'Save skill' : 'Save changes'}
            </button>
            <button
              type="button"
              className="button button-quiet"
              disabled={busy}
              onClick={() => {
                setEditing(null);
              }}
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      {skills.length === 0 ? (
        <p className="settings-muted">
          No skills yet. Write one above, or ask it to remember a way of
          working after a conversation.
        </p>
      ) : (
        <div className="skills-list">
          {skills.map((skill) => (
            <div className="skills-row" key={skill.id}>
              <label className="settings-check">
                <input
                  type="checkbox"
                  checked={granted.has(skill.name)}
                  disabled={disabled}
                  onChange={(event) => {
                    onGrant(skill.name, event.target.checked);
                  }}
                />
                <span>
                  <code className="settings-tool">{skill.name}</code>
                  <em className="settings-why">{skill.description}</em>
                  {skill.origin === undefined ? null : (
                    <em className="settings-muted">
                      From the “{skill.origin}” plugin; read-only.
                    </em>
                  )}
                </span>
              </label>
              {skill.readOnly === true ? null : (
              <div className="skills-actions">
                <button
                  type="button"
                  className="button button-quiet"
                  disabled={disabled}
                  onClick={() => {
                    setEditing({
                      id: skill.id,
                      draft: {
                        name: skill.name,
                        description: skill.description,
                        instructions: skill.instructions,
                      },
                    });
                  }}
                >
                  Edit
                </button>
                <button
                  type="button"
                  className="button button-quiet"
                  disabled={busy}
                  onClick={() => {
                    if (history?.id === skill.id) {
                      setHistory(null);
                      return;
                    }
                    void onHistory(skill.id).then((entries) => {
                      setHistory(
                        entries === null
                          ? {
                              id: skill.id,
                              entries: [],
                              error: 'Could not read the saved versions.',
                            }
                          : {id: skill.id, entries, error: null},
                      );
                    });
                  }}
                >
                  History
                </button>
                {removing === skill.id ? (
                  <>
                    <button
                      type="button"
                      className="button button-quiet"
                      disabled={disabled}
                      onClick={() => {
                        void onRemove(skill.id).then((removed) => {
                          if (removed) {
                            setRemoving(null);
                          }
                        });
                      }}
                    >
                      Remove it
                    </button>
                    <button
                      type="button"
                      className="button button-quiet"
                      disabled={disabled}
                      onClick={() => {
                        setRemoving(null);
                      }}
                    >
                      Keep
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    className="button button-quiet"
                    disabled={disabled}
                    onClick={() => {
                      setRemoving(skill.id);
                    }}
                  >
                    Remove
                  </button>
                )}
              </div>
              )}
              {history?.id === skill.id && (
                <div className="skills-history">
                  {history.error !== null ? (
                    <p className="settings-muted">{history.error}</p>
                  ) : history.entries.length === 0 ? (
                    <p className="settings-muted">
                      No earlier versions yet. Each save keeps the body it
                      replaces.
                    </p>
                  ) : (
                    history.entries.map((entry) => (
                      <div className="skills-history-row" key={entry.id}>
                        <div>
                          <strong>
                            {new Date(entry.savedAt).toLocaleString()}
                          </strong>
                          <em className="settings-why">{entry.description}</em>
                          <p className="settings-muted">
                            {entry.instructions.slice(0, 240)}
                            {entry.instructions.length > 240 ? '…' : ''}
                          </p>
                        </div>
                        <button
                          type="button"
                          className="button button-quiet"
                          disabled={busy || restoring !== null}
                          onClick={() => {
                            setRestoring(entry.id);
                            void onRestore(skill.id, entry.id).then(
                              (restored) => {
                                setRestoring(null);
                                if (restored) {
                                  setHistory(null);
                                }
                              },
                            );
                          }}
                        >
                          {restoring === entry.id ? 'Restoring…' : 'Restore'}
                        </button>
                      </div>
                    ))
                  )}
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function ToolRow({
  tool,
  on,
  disabled,
  onChange,
}: {
  tool: CatalogTool;
  on: boolean;
  disabled: boolean;
  onChange: (tool: CatalogTool, on: boolean) => void;
}): React.JSX.Element {
  return (
    <label className="settings-check">
      <input
        type="checkbox"
        checked={on}
        disabled={disabled}
        onChange={(event) => {
          onChange(tool, event.target.checked);
        }}
      />
      <span>
        <code className="settings-tool">{tool.name}</code>
        <em className="settings-why">{tool.blurb}</em>
      </span>
    </label>
  );
}

function Updates({
  opened,
  onToggle,
  info,
}: {
  opened: ReadonlySet<string>;
  onToggle: (title: string, expanded: boolean) => void;
  info: AppInfo;
}): React.JSX.Element {
  const [result, setResult] = useState<UpdateCheck | null>(null);
  const [checking, setChecking] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  const check = async (): Promise<void> => {
    setChecking(true);
    setProblem(null);
    try {
      setResult(await window.marimo.call('updates.check', {}));
    } catch (failure) {
      setProblem(describe(failure));
    } finally {
      setChecking(false);
    }
  };

  return (
    <SettingsSection title="About" opened={opened} onToggle={onToggle}>
      {/*
        The install-level warning, kept on screen rather than only in the log.
        It is the one message whose only other symptom is a feature quietly not
        doing anything — the app and the job runner resolving different
        user-data directories is the case it exists for — and the old window
        drew it in a banner the Settings window no longer has.
      */}
      {info.warning === undefined ? null : (
        <p className="warning" role="alert">
          {info.warning}
        </p>
      )}
      <p className="settings-muted">
        {info.name} {info.version} · Electron {info.electron} · Chromium{' '}
        {info.chrome} · Node {info.node}
      </p>
      <p className="settings-muted">
        From anywhere: <code>{info.shortcuts.toggleCompanion}</code> shows or
        hides the moss, and <code>{info.shortcuts.openSettings}</code> opens
        Settings.
      </p>
      <p className="settings-muted">
        This build checks the published releases only when you ask. It does not
        download or install an update; a new version is a link you choose to
        open.
      </p>
      <div className="settings-row">
        <button
          type="button"
          className="button button-quiet"
          disabled={checking}
          onClick={() => {
            void check();
          }}
        >
          {checking ? 'Checking…' : 'Check for updates'}
        </button>
      </div>
      {problem !== null ? (
        <p className="settings-muted">{problem}</p>
      ) : result === null ? null : result.error !== undefined ? (
        <p className="settings-muted">{result.error}</p>
      ) : result.available ? (
        <p className="settings-muted">
          {result.latestVersion} is available; this build is{' '}
          {result.currentVersion}.{' '}
          {result.url === undefined ? null : (
            <a href={result.url} target="_blank" rel="noreferrer">
              Read the release
            </a>
          )}
        </p>
      ) : (
        <p className="settings-muted">
          This build is {result.currentVersion}
          {result.latestVersion === undefined
            ? '.'
            : `, and ${result.latestVersion} is the latest published release.`}
        </p>
      )}
    </SettingsSection>
  );
}
