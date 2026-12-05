/**
 * The desktop pet.
 *
 * A moss ball with a chat bar, answers floating up above it, and nothing else:
 * no rail, no header, no second window. It is the app, not a smaller copy of
 * one — Settings is the compact panel it opens when somebody needs to change
 * something, and the first run is the only other window that exists.
 *
 * It shares the conversation with nothing, because there is nothing else to
 * share it with: the thread, its history, the folders the assistant works in and
 * the approval mode of this chat are all here.
 *
 * **The order of the three pieces is the whole layout: answers, then the moss,
 * then the bar.** A question is typed at the bottom, the answer arrives directly
 * above the moss, and the moss sits between the two so the conversation reads
 * upwards from the thing that is talking. The status pills sit between the moss
 * and the bar, where their labels are read before the box somebody types into.
 *
 * **It is mostly transparent, and it tells the main process where it is not.**
 * The window is a fixed 340×460 rectangle over whatever the user is working in,
 * and without click-through that rectangle swallows every click on the things
 * behind it. So the renderer reports whether the pointer is over something
 * real, and the window stops accepting the mouse when it is not. That is what
 * makes it sit *on* the desktop instead of in a box on top of it.
 */
import {useEffect, useRef, useState} from 'react';

import {
  COMMANDS,
  defaultCompanionSettings,
  defaultListenSettings,
  defaultSpeechSettings,
  MAX_ATTACHMENTS,
  readAttachedFiles,
  voiceMayApprove,
} from '@marimo/protocol';
import type {
  AppInfo,
  CompanionSettings,
  ListenSettings,
  PermissionMode,
  PickedFile,
  SpeechSettings,
  Theme,
  TranscriptMessage,
} from '@marimo/protocol';

import {composeMessage, describeSkipped} from './attachments.js';
import {MODEL_SERVER_SECTION} from './components/ModelServerSection.js';
import {Copy, Markdown} from './components/Markdown.js';
import {ImageViewer, MessageFiles} from './components/MessageFiles.js';
import type {MessageSpace, PreviewTarget} from './components/MessageFiles.js';
import {MicButton} from './components/MicButton.js';
import {Popover, PopoverItem} from './components/Popover.js';
import type {PopoverAnchor} from './components/Popover.js';
import {VOICE_INPUT_SECTION} from './components/VoiceInput.js';
import {describe} from './describe.js';
import {gateCopy} from './gate-copy.js';
import {
  needsRiskConfirmation,
  PERMISSION_DESCRIPTIONS,
  PERMISSION_LABELS,
  PERMISSION_ORDER,
  permissionLabel,
  permissionTitle,
} from './permission-copy.js';
import {parseVoiceDecision} from './voice-decision.js';
import {useAgent} from './hooks/useAgent.js';
import {useSpokenReplies} from './hooks/useSpokenReplies.js';
import {useVoiceInput} from './hooks/useVoiceInput.js';
import {useVoiceSession} from './hooks/useVoiceSession.js';
import {appendTranscript} from './voice-insert.js';

/** How much history the drawer draws. The whole thread lives in memory; a cap
 *  keeps a year-old conversation from building a thousand nodes on one click. */
const HISTORY_LIMIT = 200;

export function Pet(): React.JSX.Element {
  const agent = useAgent({surface: 'pet'});
  const [draft, setDraft] = useState('');
  /**
   * The files picked for the next message.
   *
   * A path travels, never the bytes: the agent has its own confined reader, and
   * the message names the file so the transcript says what was attached without
   * holding a copy of it.
   */
  const [attached, setAttached] = useState<PickedFile[]>([]);
  /** One line about the last pick, a refusal, or a command that did nothing. */
  const [note, setNote] = useState<{text: string; failed: boolean} | null>(
    null,
  );
  /**
   * Whether the app can answer at all, from the same settings read below.
   *
   * True until a payload says otherwise, which is the shape this window had
   * before the question existed: a companion that refused to be typed into for
   * the first frame of every launch would be a box that looks broken, and a
   * question typed in that moment is answered by the same refusal it would have
   * met a second later.
   */
  const [canAnswer, setCanAnswer] = useState(true);
  /*
   * How much of the conversation floats above the moss, and how the window
   * behaves — the user's answers from Settings, which is in its own window.
   * Seeded with the defaults so the first paint is the shape this window always
   * had rather than an empty frame waiting on an IPC round trip.
   */
  const [settings, setSettings] = useState<CompanionSettings>(
    defaultCompanionSettings,
  );
  /*
   * The spoken-replies preference, read with the companion's. It is separate
   * from the block above because it travels to the hook rather than to the
   * window's layout: the defaults are what the pet showed before the first read
   * lands, and the event below is how a change in Settings arrives without
   * reopening this window.
   */
  const [speech, setSpeech] = useState<SpeechSettings>(defaultSpeechSettings);
  /* The voice-input preference, read with the other two blocks. */
  const [listen, setListen] = useState<ListenSettings>(defaultListenSettings);
  /** The conversation's replies, oldest first, when the drawer is open. */
  const [historyOpen, setHistoryOpen] = useState(false);
  /** Which menu is open, anchored to the control that opened it. */
  const [spaceMenu, setSpaceMenu] = useState<PopoverAnchor | null>(null);
  const [modeMenu, setModeMenu] = useState<PopoverAnchor | null>(null);
  const [addMenu, setAddMenu] = useState<PopoverAnchor | null>(null);
  /** A picture opened larger, from a message's attachments. */
  const [preview, setPreview] = useState<PreviewTarget | null>(null);
  const column = useRef<HTMLDivElement>(null);
  const historyColumn = useRef<HTMLDivElement>(null);
  /*
   * Read inside the mouse listener, which is registered once. Without this the
   * listener would close over the first render's settings forever, and turning
   * click-through off would go on being reported as on.
   */
  const clickThrough = useRef(settings.clickThrough);
  clickThrough.current = settings.clickThrough;

  const spoken = useSpokenReplies({
    enabled: speech.enabled,
    surface: 'pet',
    turn: agent.lastTurn,
    // The hook asks for a count, not the calls: one started is enough to know
    // the preamble is complete.
    live:
      agent.live === null
        ? null
        : {
            messageId: agent.live.messageId,
            text: agent.live.text,
            toolCalls: agent.live.toolCalls.length,
            ...(agent.live.origin === undefined
              ? {}
              : {origin: agent.live.origin}),
          },
  });
  const busy = agent.busy;
  const voice = useVoiceInput({
    surface: 'pet',
    settings: listen,
    onBargeIn: spoken.stop,
    onSetup: () => undefined,
    onTranscript: (text) => {
      if (listen.autoSend && canAnswer && !busy) {
        void agent.send(text, 'pet').then((ok) => {
          if (!ok) {
            setDraft((current) => appendTranscript(current, text));
          }
        });
        return;
      }
      setDraft((current) => appendTranscript(current, text));
    },
  });

  /*
   * Always-listening: the session opens with the window rather than with a
   * press. It is the same microphone the button below uses, so only one of the
   * two can hold it at a time and the button is hidden while a session is open.
   */
  const session = useVoiceSession({
    settings: listen,
    onTranscript: (text) => {
      /*
       * An approval card is the one thing a spoken sentence may answer, and only
       * for a tool whose effect the turn kept a copy of. The list is checked here
       * so the answer can say the right thing, and again in the main process,
       * because a sentence is not a permission.
       */
      const gate = agent.pending[0];
      if (gate !== undefined && speech.approval === 'safe') {
        const decision = parseVoiceDecision(text);
        if (decision !== 'unclear') {
          if (decision === 'approve' && !voiceMayApprove(gate.tool)) {
            void spoken.speak('That one needs the button.', 'gate-unsafe');
            return;
          }
          void agent.decide(gate.callId, decision === 'approve');
          return;
        }
      }
      // A spoken turn, not a typed one: it gets the voice instruction and the
      // preamble, and the window that speaks it is this one.
      void agent.send(text, 'voice').then((ok) => {
        if (!ok) {
          setDraft((current) => appendTranscript(current, text));
        }
      });
    },
    onSpeech: spoken.stop,
    busy,
    /*
     * Half-duplex against the reply, not against the turn. Without echo
     * cancellation the app would transcribe its own voice; muting the turn as
     * well would lose the second half of somebody's answer while the first half
     * was being thought about.
     */
    muted: spoken.speaking,
  });
  /**
   * Whether the switch has already opened a session.
   *
   * A session the host released is not reopened automatically: the only ways
   * that happens in a live window are the switch being turned off and the
   * microphone permission being withdrawn, and both of those want the person to
   * decide, not a retry loop.
   */
  const autoStarted = useRef(false);
  const sessionListening = session.listening;
  /**
   * The gate already read aloud, so a card that stays pending is not re-read on
   * every render.
   */
  const spokenGate = useRef<string | null>(null);
  const pendingGate = agent.pending[0] ?? null;
  useEffect(() => {
    if (
      !sessionListening ||
      pendingGate === null ||
      speech.approval !== 'safe' ||
      spokenGate.current === pendingGate.callId
    ) {
      return;
    }
    spokenGate.current = pendingGate.callId;
    void spoken.speak(
      `${gateCopy(pendingGate).heading}. Say yes or no.`,
      `gate-${pendingGate.callId}`,
    );
    // The gate's id is the fact that changed; `spoken` is stable enough here.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionListening, pendingGate, speech.approval]);

  useEffect(() => {
    const wanted =
      listen.enabled && listen.alwaysListen && voice.installed && canAnswer;
    if (!wanted) {
      autoStarted.current = false;
      if (sessionListening) {
        void session.stop();
      }
      return;
    }
    if (autoStarted.current) {
      return;
    }
    autoStarted.current = true;
    void session.start();
    // `session` is rebuilt every render; the switch and the two flags are the
    // facts the effect reads.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [listen.enabled, listen.alwaysListen, voice.installed, canAnswer, sessionListening]);

  /**
   * The colours.
   *
   * `system` is resolved against what the OS reported, so a machine that
   * switches to dark at sunset takes the moss with it. The moss is the app now,
   * and it used to render the dark block regardless of the preference because
   * the other window did this for itself.
   */
  const [systemTheme, setSystemTheme] = useState<Theme>('dark');
  const theme: Theme =
    agent.themeMode === 'system' ? systemTheme : agent.themeMode;
  useEffect(() => {
    document.documentElement.dataset['theme'] = theme;
  }, [theme]);

  useEffect(() => {
    let cancelled = false;
    const read = async (): Promise<void> => {
      try {
        const {settings: loaded} = await window.marimo.call('settings.get', {});
        if (!cancelled) {
          setSettings(loaded.companion);
          setSpeech(loaded.speech);
          setListen(loaded.listen);
          /*
           * The one thing this window does about the app being unable to
           * answer: its ask bar goes quiet and offers the card that fixes it.
           */
          setCanAnswer(loaded.modelReady);
        }
      } catch {
        // The defaults are what this window showed before any of this was
        // adjustable, so a failed read is a pet that works rather than one that
        // refuses to draw.
      }
      try {
        const info: AppInfo = await window.marimo.call('app.info', {});
        if (!cancelled) {
          setSystemTheme(info.theme);
        }
      } catch {
        // The OS answer is a colour; the dark default is the wrong answer only
        // cosmetically.
      }
    };
    void read();
    const off = window.marimo.onEvent((event) => {
      if (event.type === 'companion.changed') {
        setSettings(event.settings);
      } else if (event.type === 'speech.changed') {
        setSpeech(event.settings);
      } else if (event.type === 'listen.changed') {
        setListen(event.settings);
      } else if (event.type === 'companion.greeting') {
        setWelcome(event.text);
        window.setTimeout(() => {
          setWelcome(null);
        }, 12_000);
      } else if (event.type === 'model.status') {
        // The server is started outside both windows. Without this the moss
        // would stay quiet until it was reopened, while Settings' card had
        // already cleared.
        setCanAnswer(event.status.state === 'ready');
      }
    });
    return () => {
      cancelled = true;
      off();
    };
  }, []);

  /*
   * `Ctrl/Cmd+K` is the search shortcut everywhere in this app. It is
   * window-scoped rather than a global hotkey, because an OS-wide `Ctrl+K`
   * takes the key from every other application on the machine. The panel lives
   * in the Settings window, so the moss's job is to open it on Search.
   */
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        void window.marimo.call('companion.openSettings', {search: true});
      }
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
    };
  }, []);

  /*
   * Reports whether the pointer is over anything. `closest` rather than a
   * per-element handler, because the answer has to be right for everything
   * inside a bubble as well — a link, a code block, a copy button.
   *
   * With click-through off the answer is always "the window has the mouse",
   * which is what the setting means: an ordinary small window over whatever is
   * behind it. Sending `over: true` rather than not sending at all is what keeps
   * the main process's view of the window in step if the setting is turned back
   * on later.
   */
  useEffect(() => {
    const report = (event: MouseEvent): void => {
      const target = event.target as Element | null;
      const over =
        !clickThrough.current ||
        target?.closest('.pet, .pet-input, .pet-bubble, .pet-gate') != null;
      void window.marimo
        .call('companion.pointer', {over, enabled: clickThrough.current})
        .catch(() => undefined);
    };
    window.addEventListener('mousemove', report);
    return () => {
      window.removeEventListener('mousemove', report);
    };
  }, []);

  /*
   * One line after the first run, shown once and then forgotten.
   *
   * Not a stored message and not a turn: it is the app saying hello, and a
   * greeting in somebody's transcript is a message they cannot delete.
   */
  const [welcome, setWelcome] = useState<string | null>(null);
  const shown: TranscriptMessage[] = agent.messages.slice(
    -settings.visibleMessages,
  );
  const history: TranscriptMessage[] = agent.messages.slice(-HISTORY_LIMIT);

  /*
   * The answer the note would be about, when there is one to judge.
   *
   * `markedWrong` is asked rather than remembered, because this is the only
   * surface on the conversation now: an answer noted here is the same answer.
   */
  const noteable = lastStoredAnswer(shown);

  /*
   * The outbox is in the dependencies as well as the stored messages: the echo
   * is a bubble that has to be visible without scrolling as soon as it exists,
   * and the transcript it will be replaced by has not grown yet.
   */
  useEffect(() => {
    const element = column.current;
    if (element !== null) {
      element.scrollTop = element.scrollHeight;
    }
  }, [shown.length, agent.outbox, agent.live?.text.length]);

  /* Opening the drawer lands on the newest reply, like the column does. */
  useEffect(() => {
    if (!historyOpen) {
      return;
    }
    const element = historyColumn.current;
    if (element !== null) {
      element.scrollTop = element.scrollHeight;
    }
  }, [historyOpen]);

  const space = agent.workspaces.find(
    (entry) => entry.id === agent.activeWorkspaceId,
  );
  const conversation: MessageSpace | null =
    agent.profile === undefined || agent.sessionId === null
      ? null
      : {profileId: agent.profile.id, sessionId: agent.sessionId};
  /*
   * The mode cannot move under a turn that already resolved its tools, which is
   * the lock the old window applied to the same control.
   */
  const modeLocked = busy || agent.pending.length > 0;

  const anchorOf = (element: HTMLElement): PopoverAnchor => {
    const rect = element.getBoundingClientRect();
    return {top: rect.top, bottom: rect.bottom, left: rect.left};
  };

  /**
   * Adds files to the next message.
   *
   * The picker is the main process's (a native dialog cannot live in a renderer),
   * and a refusal — a file outside the Space, one over the cap — is a sentence
   * rather than a silent drop. The cap is the protocol's, so the message cannot
   * be composed over the limit.
   */
  const pickFiles = async (): Promise<void> => {
    setAddMenu(null);
    if (conversation === null) {
      setNote({text: 'This conversation has no folder yet.', failed: true});
      return;
    }
    try {
      const {files, skipped} = await window.marimo.call('files.pick', {
        profileId: conversation.profileId,
        sessionId: conversation.sessionId,
      });
      if (files.length > 0) {
        setAttached((current) => {
          const room = MAX_ATTACHMENTS - current.length;
          if (files.length > room) {
            setNote({
              text: `At most ${String(MAX_ATTACHMENTS)} files per message.`,
              failed: true,
            });
          }
          return [...current, ...files.slice(0, Math.max(0, room))];
        });
      }
      const refused = describeSkipped(skipped);
      if (refused !== null) {
        setNote({text: `Not attached — ${refused}`, failed: true});
      }
    } catch (failure) {
      setNote({text: describe(failure), failed: true});
    }
  };

  /** Compacts the older part of this conversation into a summary. */
  const compact = async (): Promise<void> => {
    setAddMenu(null);
    if (conversation === null) {
      return;
    }
    try {
      const result = await window.marimo.call('sessions.compact', {
        profileId: conversation.profileId,
        sessionId: conversation.sessionId,
      });
      if (!result.compacted) {
        setNote({
          text: result.reason ?? 'There is nothing old enough to compact yet.',
          failed: true,
        });
        return;
      }
      await agent.refresh();
    } catch (failure) {
      setNote({text: describe(failure), failed: true});
    }
  };

  /** Asks the assistant to turn the repeatable part of this chat into a skill. */
  const learn = (): void => {
    setAddMenu(null);
    const instruction = COMMANDS.learn.instruction;
    if (instruction !== undefined) {
      void agent.send(instruction, 'pet');
    }
  };

  /** Switches the active folder, and follows the answer the agent gets. */
  const chooseSpace = (workspaceId: string): void => {
    setSpaceMenu(null);
    void agent.selectWorkspace(workspaceId);
  };

  /**
   * Loads a folder into the list and switches to it.
   *
   * The answer says whether a folder was actually chosen: a cancelled picker is
   * a person deciding not to, not a failure to report.
   */
  const loadSpace = async (): Promise<void> => {
    setSpaceMenu(null);
    try {
      const result = await agent.loadWorkspace();
      if (!result.added) {
        return;
      }
    } catch (failure) {
      setNote({text: describe(failure), failed: true});
    }
  };

  /** Applies an approval mode to this conversation, asking first for the open one. */
  const chooseMode = (mode: PermissionMode): void => {
    setModeMenu(null);
    if (needsRiskConfirmation(mode)) {
      const confirmed = window.confirm(
        `Enable ${PERMISSION_LABELS[mode]} for this chat?\n\n${PERMISSION_DESCRIPTIONS[mode]}`,
      );
      if (!confirmed) {
        return;
      }
    }
    void agent.setPermission(mode);
  };

  const submit = (): void => {
    const text = draft.trim();
    if (
      busy ||
      agent.profile === undefined ||
      agent.sessionId === null ||
      (text.length === 0 && attached.length === 0)
    ) {
      return;
    }
    /*
     * Through the window's own send rather than by posting `chat.send` here.
     * The origin is still the one extra fact this turn needs — asked at the
     * moss, the agent answers more briefly than a typed question at a desk —
     * but passing it in buys the local echo that puts the question on screen
     * the moment it is asked. A rejected call is reported the way `useAgent`
     * reports its own, as the error line in the column above.
     */
    setNote(null);
    void agent
      .send(composeMessage(text, attached), 'pet', attached)
      .then((ok) => {
        if (ok) {
          setDraft('');
          setAttached([]);
        }
      });
  };

  const canSend =
    canAnswer && (draft.trim().length > 0 || attached.length > 0);

  return (
    <div
      className="pet"
      onContextMenu={(event) => {
        event.preventDefault();
        void window.marimo.call('companion.menu', {});
      }}>
      <div className="pet-column" ref={column}>
        {welcome !== null && (
          <div className="pet-bubble pet-assistant pet-welcome">
            <Markdown text={welcome} />
          </div>
        )}
        {shown.map((message) => (
          <PetMessage
            key={message.id}
            message={message}
            space={conversation}
            speakingId={spoken.speakingId}
            onSpeak={(text, key) => {
              void spoken.speak(text, key);
            }}
            onStop={spoken.stop}
            onPreview={setPreview}
          />
        ))}

        {agent.outbox !== null && (
          <div className="pet-bubble pet-user">
            <UserWords text={agent.outbox} space={conversation} onPreview={setPreview} />
          </div>
        )}

        {agent.live !== null && agent.live.text.length > 0 && (
          <div className="pet-bubble pet-assistant">
            <Markdown text={agent.live.text} />
          </div>
        )}

        {busy && (agent.live?.text.length ?? 0) === 0 && (
          <div
            className="pet-bubble pet-assistant pet-thinking"
            aria-label="Working"
          >
            <span />
            <span />
            <span />
          </div>
        )}

        {/*
          A gate is the one thing worth interrupting for — an unattended run that
          stops on one will not proceed and will not give up — so the companion
          shows it rather than leaving the answer to be found in the window.
        */}
        {agent.pending.map((gate) => {
          const copy = gateCopy(gate);
          /*
           * The bubble is small, so it names the action and the one thing it is
           * about rather than the whole card the old window drew — the first
           * line of a preview, not a file's contents.
           */
          const line = copy.hint ?? copy.primary?.split('\n')[0] ?? '';
          return (
            <div className="pet-bubble pet-gate" key={gate.callId}>
              <strong>{copy.heading}</strong>
              <span className="pet-gate-hint">{line}</span>
              <div className="pet-gate-actions">
                <button
                  type="button"
                  className="pet-button"
                  onClick={() => {
                    void agent.decide(gate.callId, false);
                  }}
                >
                  Deny
                </button>
                <button
                  type="button"
                  className="pet-button pet-button-go"
                  onClick={() => {
                    void agent.decide(gate.callId, true);
                  }}
                >
                  Allow
                </button>
              </div>
            </div>
          );
        })}

        {agent.error !== null && (
          <div className="pet-bubble pet-error">{agent.error}</div>
        )}
      </div>

      {/*
        The drawer is an overlay rather than a second window: the moss is a fixed
        340×460 rectangle over somebody's work, and a reply read in a window that
        had to be found would be the workbench again. It stays inside `.pet`, so
        the click-through rule sees it as something the pointer is over.
      */}
      {historyOpen && (
        <div className="pet-drawer" role="dialog" aria-label="Conversation history">
          <div className="pet-drawer-head">
            <strong>History</strong>
            <button
              type="button"
              className="pet-drawer-action"
              disabled={busy || agent.profile === undefined}
              onClick={() => {
                void agent.newSession();
                setHistoryOpen(false);
              }}
            >
              New chat
            </button>
            <button
              type="button"
              className="pet-drawer-action"
              onClick={() => {
                setHistoryOpen(false);
              }}
            >
              Close
            </button>
          </div>
          <div className="pet-drawer-body" ref={historyColumn}>
            {history.length === 0 ? (
              <p className="pet-drawer-empty">Nothing said in this chat yet.</p>
            ) : (
              history.map((message) => (
                <PetMessage
                  key={message.id}
                  message={message}
                  space={conversation}
                  speakingId={spoken.speakingId}
                  onSpeak={(text, key) => {
                    void spoken.speak(text, key);
                  }}
                  onStop={spoken.stop}
                  onPreview={setPreview}
                />
              ))
            )}
          </div>
        </div>
      )}

      {/*
        The moss, and the handle for moving the window. Dragging is the window's
        own gesture — `-webkit-app-region` in the stylesheet — rather than a
        mousedown handler, because the OS already knows how to move a window and
        reimplementing it is how a drag comes to feel wrong.

        It sits below the conversation and above the bar, which is the order the
        three are read in: ask at the bottom, the answer appears above the pet
        that gave it.
      */}
      <div className="pet-moss" title="Drag to move">
        <img src="./marimo-logo.png" alt="Marimo Bot" draggable={false} />
        <div className="pet-hover-actions">
          <Copy text={lastAnswer(shown, agent.live?.text)} what="last answer" />
          {/*
            The history button, on hover like the other two: a permanent toolbar
            would turn the moss back into a window. It is the way back to the
            replies that scrolled out of the bubble column.
          */}
          <button
            type="button"
            className="pet-note"
            title="Older replies in this conversation"
            onClick={() => {
              setHistoryOpen((open) => !open);
            }}
          >
            History
          </button>
          {/*
            The same note the old window offered, for the same reason it is worth
            having at all — and offered only once the answer has stopped
            arriving. A turn still streaming has no stored message to record
            against, and an answer halfway written is not one to judge.
          */}
          {!busy && noteable !== undefined && noteable.markedWrong !== true && (
            <button
              type="button"
              className="pet-note"
              onClick={() => {
                void agent.noteCorrection(noteable).then((ok) => {
                  /*
                   * Re-read rather than hide locally: the note is stored, and
                   * the next read is what says so — the same rule the window
                   * followed, applied once here instead of a second flag that
                   * could disagree with the file.
                   */
                  if (ok) {
                    void agent.refresh();
                  }
                });
              }}
            >
              Not quite
            </button>
          )}
        </div>
      </div>

      {voice.note !== null && (
        <div className="pet-voice-note" role="status">
          {voice.note}
        </div>
      )}

      {note !== null && (
        <div
          className={
            note.failed ? 'pet-note-line is-failed' : 'pet-note-line'
          }
          role="status"
        >
          {note.text}
        </div>
      )}

      {attached.length > 0 && (
        <div className="pet-chips">
          {attached.map((file, index) => (
            <span className="pet-chip" key={`${file.relative}:${String(index)}`}>
              <span className="pet-chip-name">{file.name}</span>
              <button
                type="button"
                className="pet-chip-remove"
                aria-label={`Remove ${file.name}`}
                onClick={() => {
                  setAttached((current) =>
                    current.filter((entry) => entry !== file),
                  );
                }}
              >
                ×
              </button>
            </span>
          ))}
        </div>
      )}

      {/*
        The two facts a message needs that are not its words: the folder the
        assistant works in, and how much it may do without asking. They sit
        between the moss and the bar, where they are read before the box, and
        each opens the menu the old window drew on a badge or a chooser.
      */}
      <div className="pet-status">
        <button
          type="button"
          className="pet-pill"
          title="The folder the assistant works in"
          onClick={(event) => {
            /*
             * Measured before the state write, never inside the updater: an
             * updater can run during a later render, when `currentTarget` is
             * null, and that threw away the whole tree when this was written the
             * other way round.
             */
            const anchor = anchorOf(event.currentTarget);
            setModeMenu(null);
            setAddMenu(null);
            setSpaceMenu((open) => (open === null ? anchor : null));
          }}
        >
          {space?.name ?? 'No folder'}
          <span className="pet-pill-chevron" aria-hidden="true">
            ▾
          </span>
        </button>
        <button
          type="button"
          className="pet-pill"
          title={permissionTitle(agent.sessionPermission)}
          disabled={modeLocked}
          onClick={(event) => {
            const anchor = anchorOf(event.currentTarget);
            setSpaceMenu(null);
            setAddMenu(null);
            setModeMenu((open) => (open === null ? anchor : null));
          }}
        >
          {permissionLabel(agent.sessionPermission)}
          <span className="pet-pill-chevron" aria-hidden="true">
            ▾
          </span>
        </button>
        {!canAnswer && (
          <button
            type="button"
            className="pet-pill pet-pill-go"
            title="The model server is not answering. Open the card that fixes it."
            onClick={() => {
              void window.marimo.call('companion.openSettings', {
                section: MODEL_SERVER_SECTION,
              });
            }}
          >
            Set up the model server
          </button>
        )}
      </div>

      <div className="pet-bar">
        {/*
          Files and commands, at the leading edge. The old window's composer put
          the same two things behind the same glyph; a moss that could not take a
          screenshot or compact a long chat would be the workbench shaped like a
          ball.
        */}
        <button
          type="button"
          className="pet-add"
          aria-label="Add files or run a command"
          title="Add files or run a command"
          disabled={agent.profile === undefined}
          onClick={(event) => {
            const anchor = anchorOf(event.currentTarget);
            setSpaceMenu(null);
            setModeMenu(null);
            setAddMenu((open) => (open === null ? anchor : null));
          }}
        >
          +
        </button>
        <input
          className="pet-input"
          value={draft}
          placeholder={
            !canAnswer
              ? 'Start your model server'
              : busy
                ? 'Working…'
                : 'Ask Marimo Bot…'
          }
          aria-label="Message"
          title={
            canAnswer
              ? undefined
              : 'The model server is not answering. Start it, then open Settings if the address needs changing.'
          }
          disabled={!canAnswer}
          onChange={(event) => {
            setDraft(event.target.value);
          }}
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              event.preventDefault();
              submit();
            }
            if (event.key === 'Escape') {
              event.currentTarget.blur();
            }
          }}
        />
        {/*
          Settings, beside the box rather than only in the right-click menu.
          The moss is often the only surface on screen, and a control reached
          by a menu nobody told you about is a control that does not exist.
        */}
        <button
          type="button"
          className="pet-settings"
          aria-label="Settings"
          title="Settings"
          onClick={() => {
            void window.marimo.call('companion.openSettings', {});
          }}
        >
          ⚙
        </button>
        {sessionListening ? (
          <button
            type="button"
            className="pet-listening"
            title={
              session.note ??
              `Listening for “${listen.wakePhrase}”. Click to stop.`
            }
            onClick={() => {
              void session.stop();
            }}
          >
            <span
              className="pet-listening-dot"
              style={{opacity: 0.45 + Math.min(0.55, session.level)}}
            />
            Listening
          </button>
        ) : (
          listen.enabled &&
          !listen.alwaysListen &&
          voice.installed &&
          canAnswer && (
            <MicButton
              phase={voice.phase}
              level={voice.level}
              elapsedMs={voice.elapsedMs}
              remoteSurface={voice.remoteSurface}
              compact
              onStart={() => {
                void voice.start();
              }}
              onStop={() => {
                void voice.stop();
              }}
              onCancel={voice.cancel}
              onSetup={() => {
                void window.marimo.call('companion.openSettings', {
                  section: VOICE_INPUT_SECTION,
                });
              }}
            />
          )
        )}
        {spoken.speaking && (
          <button
            type="button"
            className="pet-speak"
            aria-label="Stop speaking"
            title="Stop speaking"
            onClick={spoken.stop}
          >
            ■
          </button>
        )}
        {busy ? (
          <button
            type="button"
            className="pet-send"
            aria-label="Stop"
            onClick={() => {
              void agent.stop();
            }}
          >
            ■
          </button>
        ) : (
          <button
            type="button"
            className="pet-send"
            aria-label="Send"
            disabled={!canSend}
            onClick={submit}
          >
            ↑
          </button>
        )}
      </div>

      {/*
        The Space menu. Switching one is a fact about the agent rather than a
        route, so it is a menu of the folders the install already holds and one
        way to add another — the same pair the tray and the moss's native menu
        offer, because a person should not have to learn two vocabularies.
      */}
      {spaceMenu !== null && (
        <Popover
          anchor={spaceMenu}
          label="Switch folder"
          onClose={() => {
            setSpaceMenu(null);
          }}
        >
          {agent.workspaces.length === 0 ? (
            <PopoverItem onSelect={() => undefined} disabled>
              No folders yet
            </PopoverItem>
          ) : (
            agent.workspaces.map((entry) => (
              <PopoverItem
                key={entry.id}
                active={entry.id === agent.activeWorkspaceId}
                onSelect={() => {
                  chooseSpace(entry.id);
                }}
              >
                {entry.name}
              </PopoverItem>
            ))
          )}
          <PopoverItem
            onSelect={() => {
              void loadSpace();
            }}
          >
            Load a folder…
          </PopoverItem>
        </Popover>
      )}

      {/*
        The approval-mode menu. It says what each mode does to the tools the
        profile already has rather than promising a capability it never granted,
        and the hands-off one asks before it applies.
      */}
      {modeMenu !== null && (
        <Popover
          anchor={modeMenu}
          label="Approval mode"
          onClose={() => {
            setModeMenu(null);
          }}
        >
          {PERMISSION_ORDER.map((mode) => (
            <PopoverItem
              key={mode}
              active={mode === (agent.sessionPermission ?? 'workspace-write')}
              danger={needsRiskConfirmation(mode)}
              onSelect={() => {
                chooseMode(mode);
              }}
            >
              {PERMISSION_LABELS[mode]}
            </PopoverItem>
          ))}
        </Popover>
      )}

      {/* Files and the two commands the build carries. */}
      {addMenu !== null && (
        <Popover
          anchor={addMenu}
          label="Add files or run a command"
          onClose={() => {
            setAddMenu(null);
          }}
        >
          <PopoverItem
            onSelect={() => {
              void pickFiles();
            }}
          >
            Add files…
          </PopoverItem>
          <PopoverItem
            disabled={busy || conversation === null}
            onSelect={() => {
              void compact();
            }}
          >
            {COMMANDS.compact.label}
          </PopoverItem>
          {agent.profile?.enabledTools.includes('save_skill') === true && (
            <PopoverItem
              disabled={busy || conversation === null}
              onSelect={learn}
            >
              {COMMANDS.learn.label}
            </PopoverItem>
          )}
        </Popover>
      )}

      <ImageViewer
        target={preview}
        onClose={() => {
          setPreview(null);
        }}
      />
    </div>
  );
}

/**
 * One stored message, as a bubble.
 *
 * The same component in the floating column and in the history drawer, so the
 * two cannot render the same message differently. A user message's files are
 * read back out of its text — the transcript holds paths, not a second copy —
 * and drawn as chips or thumbnails rather than as the block the composer wrote.
 */
function PetMessage({
  message,
  space,
  speakingId,
  onSpeak,
  onStop,
  onPreview,
}: {
  message: TranscriptMessage;
  space: MessageSpace | null;
  speakingId: string | null;
  onSpeak: (text: string, key: string) => void;
  onStop: () => void;
  onPreview: (target: PreviewTarget) => void;
}): React.JSX.Element {
  if (message.role === 'user') {
    return (
      <div className="pet-bubble pet-user">
        <UserWords text={message.text} space={space} onPreview={onPreview} />
      </div>
    );
  }
  const key = message.invocationId ?? message.id;
  const speaking = speakingId === key;
  return (
    <div className="pet-bubble pet-assistant">
      <Markdown text={message.text} />
      {message.error === undefined ? null : (
        <div className="pet-bubble-error">{message.error}</div>
      )}
      {message.text.length === 0 ? null : (
        <button
          type="button"
          className="pet-speak-inline"
          onClick={() => {
            if (speaking) {
              onStop();
            } else {
              onSpeak(message.text, key);
            }
          }}
        >
          {speaking ? 'Stop' : 'Speak'}
        </button>
      )}
    </div>
  );
}

/**
 * A user's message: their words, then the files the message names.
 *
 * The stored text carries the attachment block because that is what the model
 * was sent; the person is shown the words and the files, not the block.
 */
function UserWords({
  text,
  space,
  onPreview,
}: {
  text: string;
  space: MessageSpace | null;
  onPreview: (target: PreviewTarget) => void;
}): React.JSX.Element {
  const {body, files} = readAttachedFiles(text);
  return (
    <>
      {body.length === 0 ? null : <span>{body}</span>}
      <MessageFiles files={files} space={space} onPreview={onPreview} />
    </>
  );
}

/**
 * The most recent answer the agent *finished*, for the correction button.
 *
 * Separate from `lastAnswer` because the two want different things: Copy should
 * offer whatever is on screen, including a half-written answer, while a
 * correction has to be recorded against a stored message with an id.
 */
function lastStoredAnswer(
  messages: readonly TranscriptMessage[],
): TranscriptMessage | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.role === 'assistant' && message.text.length > 0) {
      return message;
    }
  }
  return undefined;
}

/** The most recent thing the agent said, for the copy button. */
function lastAnswer(
  messages: readonly TranscriptMessage[],
  live: string | undefined,
): string {
  if (live !== undefined && live.length > 0) {
    return live;
  }
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.role === 'assistant' && message.text.length > 0) {
      return message.text;
    }
  }
  return '';
}
