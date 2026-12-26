import {useCallback, useEffect, useRef, useState} from 'react';

import type {
  AgentCallParams,
  AppInfo,
  BotProfile,
  BotTemplate,
  ModelStatus,
  PendingGate,
  QuestionRequested,
  ReferenceServer,
  RestoreResult,
  SessionEvent,
  SessionSummary,
  Settings,
  SpaceTree,
  SpacesInfo,
  TurnMode,
} from '@moss/core';

import type {ConfirmRequest} from './ConfirmDialog';
import {latestUiEvent, onUiEvent} from './events';
import {callTauri} from './tauri';

/** Text that has arrived but is not in the log yet. */
export interface Live {
  text: string;
  reasoning: string;
  /**
   * When the reasoning began, and how long it had taken by the first word.
   *
   * Timed from the same deltas the harness times its own number from, so the folded
   * bubble says the same thing while the answer is still streaming as it does a
   * second later, when the message lands and its stored `reasoningMs` takes over.
   */
  thoughtStartedAt?: number;
  thoughtMs?: number;
}

const NO_LIVE: Live = {text: '', reasoning: ''};

/** Sync `<meta name="color-scheme">` so CSS `light-dark()` follows Settings immediately on WebKitGTK. */
export function applyThemeMeta(theme?: Settings['theme']): void {
  if (typeof document === 'undefined') {
    return;
  }
  const meta = document.querySelector<HTMLMetaElement>(
    'meta[name="color-scheme"]',
  );
  if (meta === null) {
    return;
  }
  meta.content = theme === 'light' || theme === 'dark' ? theme : 'dark light';
}

/**
 * The window's whole state, in one hook.
 *
 * Two things it deliberately does not do. It does not keep a transcript of its
 * own: the events it draws are the log, read back from the main process or
 * appended as the main process writes them, so a reload cannot show anything the
 * conversation does not contain. And it does not remember which deltas it has
 * seen in a way that survives a stored message — the streamed copy is thrown away
 * the moment the finished message lands.
 */
export type Agent = ReturnType<typeof useAgent>;

export function useAgent() {
  const [info, setInfo] = useState<AppInfo>();
  const [status, setStatus] = useState<string>();
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [selectedId, setSelectedId] = useState<string>();
  const [events, setEvents] = useState<SessionEvent[]>([]);
  const [gates, setGates] = useState<PendingGate[]>([]);
  const [questions, setQuestions] = useState<QuestionRequested[]>([]);
  const [interrupted, setInterrupted] = useState(false);
  const [planMode, setPlanMode] = useState(false);
  const [live, setLive] = useState<Live>(NO_LIVE);
  const [runningBySession, setRunningBySession] = useState<
    Record<string, boolean>
  >({});
  const [draftRunning, setDraftRunning] = useState(false);
  const [problem, setProblem] = useState<string>();
  const [model, setModel] = useState<ModelStatus>();
  const [spaces, setSpaces] = useState<SpacesInfo>({spaces: []});
  const [bots, setBots] = useState<BotProfile[]>([]);
  const [botTemplates, setBotTemplates] = useState<readonly BotTemplate[]>([]);
  const [activeBotId, setActiveBotId] = useState<string>('moss');
  const [startServer, setStartServer] = useState<ReferenceServer>();
  const [confirmRequest, setConfirmRequest] = useState<ConfirmRequest>();
  /*
   * The last thing the application menu was asked for.
   *
   * The menu is where `Ctrl`/`Cmd`+`N` is discoverable, and the menu cannot reach into
   * React — so it arrives here as a fact and the rail, which knows which folder a new
   * conversation lands in, decides what it means. The counter is there so that asking
   * for the same thing twice is two requests rather than no change at all.
   */
  const [command, setCommand] = useState<{
    name: 'new-conversation' | 'find-conversation' | 'command-palette';
    nonce: number;
  }>();
  const commands = useRef(0);

  /** The listener is registered once, so it reads the selection from a ref. */
  const selected = useRef<string | undefined>(undefined);
  const openSeq = useRef(0);
  const draftRunningRef = useRef(false);
  const adoptedDuringSendRef = useRef<string | undefined>(undefined);
  const seen = useRef<Set<string>>(new Set());

  const setRunningFor = useCallback((sessionId: string, next: boolean) => {
    setRunningBySession((prev) =>
      (prev[sessionId] === true) === next ? prev : {...prev, [sessionId]: next},
    );
  }, []);

  const clearProblem = useCallback(() => {
    setProblem(undefined);
  }, []);
  const infoRef = useRef(info);
  const sessionsRef = useRef(sessions);
  const spacesRef = useRef(spaces);
  const botsRef = useRef(bots);
  const activeBotIdRef = useRef(activeBotId);
  infoRef.current = info;
  sessionsRef.current = sessions;
  spacesRef.current = spaces;
  botsRef.current = bots;
  activeBotIdRef.current = activeBotId;

  const confirmResolver = useRef<((confirmed: boolean) => void) | undefined>(
    undefined,
  );
  const confirmSeq = useRef(0);

  const resolveConfirm = useCallback((confirmed: boolean) => {
    const resolve = confirmResolver.current;
    confirmResolver.current = undefined;
    setConfirmRequest(undefined);
    resolve?.(confirmed);
  }, []);

  const askConfirm = useCallback(
    (request: Omit<ConfirmRequest, 'id'>): Promise<boolean> => {
      if (confirmResolver.current !== undefined) {
        confirmResolver.current(false);
        confirmResolver.current = undefined;
      }
      confirmSeq.current += 1;
      const id = confirmSeq.current;
      return new Promise<boolean>((resolve) => {
        confirmResolver.current = resolve;
        setConfirmRequest({id, ...request});
      });
    },
    [],
  );

  useEffect(() => {
    return () => {
      confirmResolver.current?.(false);
      confirmResolver.current = undefined;
    };
  }, []);

  /*
   * Streamed text, collected and applied once per animation frame.
   *
   * A delta is one token, and one token used to be one render of the whole window: the
   * rail's grouping and sort, the transcript's two maps, a date formatted per row. A
   * small model streaming a paragraph is a thousand renders of a window that had nothing
   * to change but one string. The tokens are accumulated here instead and committed on
   * the next frame, which is the fastest the person can see them anyway.
   *
   * The two timestamps are taken when the token *arrives*, not when the frame is drawn,
   * because `reasoningMs` is the interval between two moments in the stream and a frame
   * boundary is not one of them.
   */
  const liveRef = useRef<Live>(NO_LIVE);
  const batch = useRef<{
    text: string;
    reasoning: string;
    began?: number;
    spoke?: number;
  }>({text: '', reasoning: ''});
  const frame = useRef<number | undefined>(undefined);

  /*
   * These three only touch refs and a setter React guarantees to be stable, so the copy
   * a `useCallback` captured on the first render is still correct years later — which is
   * why `open` and `startNew` can keep their empty dependency lists.
   */
  const applyLive = (next: Live): void => {
    liveRef.current = next;
    setLive(next);
  };

  const resetLive = (): void => {
    batch.current = {text: '', reasoning: ''};
    if (frame.current !== undefined) {
      cancelAnimationFrame(frame.current);
      frame.current = undefined;
    }
    applyLive(NO_LIVE);
  };

  const commitLive = (): void => {
    if (frame.current !== undefined) {
      return;
    }
    frame.current = requestAnimationFrame(() => {
      frame.current = undefined;
      const {text, reasoning, began, spoke} = batch.current;
      batch.current = {text: '', reasoning: ''};
      if (text.length === 0 && reasoning.length === 0) {
        return;
      }
      const previous = liveRef.current;
      const started = previous.thoughtStartedAt ?? began;
      /* The first word ends the thinking: from here the bubble is a record of something
         that is over, so the number is measured once and then kept. */
      const spent =
        previous.thoughtMs ??
        (spoke === undefined || started === undefined
          ? undefined
          : spoke - started);
      applyLive({
        text: previous.text + text,
        reasoning: previous.reasoning + reasoning,
        ...(started === undefined ? {} : {thoughtStartedAt: started}),
        ...(spent === undefined ? {} : {thoughtMs: spent}),
      });
    });
  };

  useEffect(() => {
    return () => {
      if (frame.current !== undefined) {
        cancelAnimationFrame(frame.current);
      }
    };
  }, []);

  const refresh = useCallback(async () => {
    /*
     * Guarded, because this runs on a broadcast. An unhandled rejection here left the
     * rail showing the list it had before and nothing on screen saying it was stale.
     */
    try {
      setSessions(await callTauri('sessions.list', undefined));
    } catch (error) {
      setProblem((error as Error).message);
    }
  }, []);

  const open = useCallback(
    async (sessionId: string) => {
      const reqId = ++openSeq.current;
      try {
        const transcript = await callTauri('sessions.get', {sessionId});
        if (openSeq.current !== reqId) {
          return;
        }
        seen.current = new Set(transcript.events.map((event) => event.id));
        selected.current = sessionId;
        setSelectedId(sessionId);
        setEvents(transcript.events);
        setGates(transcript.pendingGates);
        setQuestions(transcript.pendingQuestions ?? []);
        setInterrupted(transcript.interrupted === true);
        setRunningFor(sessionId, transcript.running);
        resetLive();
        setProblem(undefined);
      } catch (error) {
        if (openSeq.current === reqId) {
          setProblem(String((error as Error).message));
        }
      }
    },
    [setRunningFor],
  );

  const startNew = useCallback(() => {
    openSeq.current += 1;
    selected.current = undefined;
    seen.current = new Set();
    setSelectedId(undefined);
    setEvents([]);
    setGates([]);
    setQuestions([]);
    setInterrupted(false);
    resetLive();
    setProblem(undefined);
  }, []);

  useEffect(() => {
    void (async () => {
      /*
       * Two attempts rather than one. `app.info` was the first call and the only one
       * with no guard: a rejection there stopped the whole block, so the session list
       * never loaded and the window sat on "Starting" for ever with nothing saying why.
       */
      try {
        setInfo(await callTauri('app.info', undefined));
      } catch (error) {
        setProblem((error as Error).message);
      }
      // Apply the saved theme as soon as the window mounts so WebKitGTK honors Light/Dark overrides.
      void callTauri('settings.get', undefined).then(
        (doc) => {
          applyThemeMeta(doc.theme);
        },
        () => undefined,
      );
      // The badge: one probe at launch, then only when the address changes.
      void callTauri('model.status', undefined).then(
        (first) => {
          setModel(first);
          if (!first.ok) {
            void loadStart();
          }
        },
        () => undefined,
      );
      void callTauri('spaces.list', undefined).then(setSpaces, () => undefined);
      void callTauri('bots.list', undefined).then(
        (res) => {
          setBots(res.bots);
          setBotTemplates(res.templates);
        },
        () => undefined,
      );
      try {
        const listed = await callTauri('sessions.list', undefined);
        setSessions(listed);
        /*
         * Open the newest conversation on launch. A card that is waiting belongs to
         * one, and a window that opened on an empty composer would leave the person
         * to find it — the card exists in the log, but nothing on screen says so.
         */
        const newest = listed[0];
        if (newest !== undefined) {
          await open(newest.id);
        }
      } catch (error) {
        setProblem((error as Error).message);
      }
    })();
  }, [open]);

  useEffect(() => {
    const first = latestUiEvent();
    if (first?.type === 'app.status') {
      setStatus(first.text);
    }

    return onUiEvent((event) => {
      if (event.type === 'app.status') {
        setStatus(event.text);
        return;
      }
      if (event.type === 'app.command') {
        commands.current += 1;
        setCommand({name: event.command, nonce: commands.current});
        return;
      }
      if (event.type === 'session.changed') {
        void refresh();
        return;
      }
      /*
       * The conversation this window's own draft just became.
       *
       * It is adopted here, synchronously and before the filter below, because the turn
       * that created it is already writing: waiting for `turn.start` to answer would
       * wait for the whole turn, and every event of it would be dropped as belonging to
       * a conversation that is not open. Only a draft adopts one — an existing
       * conversation sends its own id, so main never announces a conversation this
       * window did not just create.
       */
      if (event.type === 'session.opened') {
        if (selected.current !== undefined) {
          return;
        }
        openSeq.current += 1;
        selected.current = event.sessionId;
        seen.current = new Set();
        setSelectedId(event.sessionId);
        setEvents([]);
        setGates([]);
        setQuestions([]);
        setInterrupted(false);
        if (draftRunningRef.current) {
          adoptedDuringSendRef.current = event.sessionId;
          draftRunningRef.current = false;
          setDraftRunning(false);
          setRunningFor(event.sessionId, true);
        }
        return;
      }
      if (event.type === 'turn.delta') {
        setRunningFor(event.sessionId, true);
      } else {
        const storedType = event.event.type;
        if (storedType === 'turn.started') {
          setRunningFor(event.sessionId, true);
        } else if (
          storedType === 'turn.completed' ||
          storedType === 'turn.failed' ||
          storedType === 'turn.aborted' ||
          storedType === 'approval.requested' ||
          storedType === 'question.requested'
        ) {
          setRunningFor(event.sessionId, false);
        }
      }
      if (event.sessionId !== selected.current) {
        return;
      }

      if (event.type === 'turn.delta') {
        if (event.channel === 'reasoning') {
          batch.current.reasoning += event.text;
          batch.current.began ??= Date.now();
        } else {
          batch.current.text += event.text;
          batch.current.spoke ??= Date.now();
        }
        commitLive();
        return;
      }

      const stored = event.event;
      if (seen.current.has(stored.id)) {
        return;
      }
      seen.current.add(stored.id);
      setEvents((previous) => [...previous, stored]);

      if (stored.type === 'assistant.message') {
        // The finished message replaces whatever streamed towards it.
        resetLive();
      }
      if (stored.type === 'approval.requested') {
        setGates((previous) => [
          ...previous.filter((gate) => gate.callId !== stored.callId),
          /*
           * The stored event, as it is. Listing its fields out by hand is how the
           * preview reached the reloaded card and not the live one: the event had
           * grown a field this line had never heard of.
           */
          stored,
        ]);
      }
      if (stored.type === 'approval.decided' || stored.type === 'tool.result') {
        setGates((previous) =>
          previous.filter((gate) => gate.callId !== stored.callId),
        );
      }
      if (stored.type === 'question.requested') {
        setQuestions((previous) => [
          ...previous.filter((q) => q.callId !== stored.callId),
          stored,
        ]);
      }
      if (
        stored.type === 'question.answered' ||
        stored.type === 'tool.result'
      ) {
        setQuestions((previous) =>
          previous.filter((q) => q.callId !== stored.callId),
        );
      }
    });
  }, [refresh, setRunningFor]);

  const send = useCallback(
    async (text: string, modeOverride?: TurnMode) => {
      const targetSession = selected.current;
      let startedSessionId: string | undefined;
      adoptedDuringSendRef.current = undefined;
      setProblem(undefined);
      setInterrupted(false);
      if (targetSession === undefined) {
        draftRunningRef.current = true;
        setDraftRunning(true);
      } else {
        setRunningFor(targetSession, true);
      }
      const mode: TurnMode = modeOverride ?? (planMode ? 'plan' : 'normal');
      try {
        /*
         * A new conversation is born in the selected space, and records it, so the
         * folder its tools work in survives a reload and a click on another
         * conversation. An existing one keeps the space its log already names, which
         * is why nothing is sent for it.
         */
        const started = await callTauri('turn.start', {
          ...(targetSession === undefined ? {} : {sessionId: targetSession}),
          ...(targetSession === undefined && spaces.activeId !== undefined
            ? {spaceId: spaces.activeId}
            : {}),
          ...(targetSession === undefined ? {botId: activeBotId} : {}),
          mode,
          text,
        });
        startedSessionId = started.sessionId;
        /*
         * The conversation was already adopted while it ran — `session.opened` arrives
         * before the turn's first event — so this is the fallback for a window that
         * somehow missed the announcement, not the ordinary path. Reading the transcript
         * back mid-turn would also be the wrong answer: it replaces the events that are
         * already on screen with a copy read a moment ago.
         */
        if (selected.current === undefined) {
          await open(started.sessionId);
        }
        await refresh();
      } catch (error) {
        setProblem(String((error as Error).message));
      } finally {
        const resolvedId =
          targetSession ?? startedSessionId ?? adoptedDuringSendRef.current;
        if (resolvedId !== undefined) {
          setRunningFor(resolvedId, false);
        }
        if (targetSession === undefined) {
          draftRunningRef.current = false;
          setDraftRunning(false);
        }
        adoptedDuringSendRef.current = undefined;
      }
    },
    [activeBotId, open, planMode, refresh, setRunningFor, spaces.activeId],
  );

  const answerQuestion = useCallback(
    async (callId: string, answerText: string) => {
      const sessionId = selected.current;
      if (sessionId === undefined) {
        return;
      }
      setRunningFor(sessionId, true);
      try {
        await callTauri('turn.answerQuestion', {
          sessionId,
          callId,
          answer: answerText,
        });
      } catch (error) {
        setProblem(String((error as Error).message));
      } finally {
        setRunningFor(sessionId, false);
        await refresh();
      }
    },
    [refresh, setRunningFor],
  );

  const steer = useCallback(async (text: string) => {
    const sessionId = selected.current;
    if (sessionId === undefined) {
      return;
    }
    try {
      await callTauri('turn.steer', {sessionId, text});
    } catch (error) {
      setProblem(String((error as Error).message));
    }
  }, []);

  const dismissInterrupted = useCallback(async () => {
    const sessionId = selected.current;
    if (sessionId === undefined) {
      return;
    }
    try {
      const transcript = await callTauri('turn.dismissInterrupted', {
        sessionId,
      });
      seen.current = new Set(transcript.events.map((event) => event.id));
      setEvents(transcript.events);
      setGates(transcript.pendingGates);
      setInterrupted(transcript.interrupted === true);
    } catch (error) {
      setProblem(String((error as Error).message));
    }
  }, []);

  const undoCheckpoint = useCallback(
    async (checkpointId: string, force = false): Promise<RestoreResult> => {
      const sessionId = selected.current;
      if (sessionId === undefined) {
        return {ok: false, message: 'No conversation is open.'};
      }
      try {
        const res = await callTauri('checkpoints.undo', {
          sessionId,
          checkpointId,
          force,
        });
        if (!res.ok && res.drifted !== true && res.message !== undefined) {
          setProblem(res.message);
        }
        return res;
      } catch (error) {
        const message = String((error as Error).message);
        setProblem(message);
        return {ok: false, message};
      }
    },
    [],
  );

  const answer = useCallback(
    async (callId: string, confirmed: boolean) => {
      const sessionId = selected.current;
      if (sessionId === undefined) {
        return;
      }
      setRunningFor(sessionId, true);
      try {
        await callTauri('turn.approve', {sessionId, callId, confirmed});
      } catch (error) {
        setProblem(String((error as Error).message));
      } finally {
        setRunningFor(sessionId, false);
        await refresh();
      }
    },
    [refresh, setRunningFor],
  );

  /**
   * The folders the tools are confined to, and which one a new conversation lands
   * in.
   *
   * The list is the settings document's, so it survives a reload; the tree the pane
   * draws is view state and lives there. Every one of these answers with the whole
   * list, because adding a folder also selects it and removing one can move the
   * selection — a caller that patched its own copy would be a second rule about
   * which space is active, and the copy that drifts is the one nobody reads.
   */
  const reloadSpaces = useCallback(async () => {
    setSpaces(await callTauri('spaces.list', undefined));
  }, []);

  const addSpace = useCallback(async () => {
    try {
      setSpaces(await callTauri('spaces.add', undefined));
    } catch (error) {
      setProblem(String((error as Error).message));
    }
  }, []);

  const removeSpace = useCallback(
    async (spaceId: string) => {
      const space = spacesRef.current.spaces.find((s) => s.id === spaceId);
      if (space === undefined) {
        return;
      }
      const filedCount = sessionsRef.current.filter(
        (s) => s.spaceId === spaceId,
      ).length;
      const countLine =
        filedCount === 0
          ? 'No conversation is filed under it.'
          : `${String(filedCount)} conversation${filedCount === 1 ? '' : 's'} stay where they are under "No folder" and lose their file tools until this path is added again.`;
      const confirmed = await askConfirm({
        title: `Forget ${space.name}?`,
        path: space.path,
        notes: [countLine, 'Nothing on disk is removed.'],
        confirmLabel: 'Forget the folder',
        cancelLabel: 'Keep it',
        danger: true,
      });
      if (!confirmed) {
        return;
      }
      try {
        setSpaces(await callTauri('spaces.remove', {spaceId}));
      } catch (error) {
        setProblem(String((error as Error).message));
      }
    },
    [askConfirm],
  );

  /** Renames a folder in the rail. Nothing it points at moves. */
  const renameSpace = useCallback(async (spaceId: string, name: string) => {
    try {
      setSpaces(await callTauri('spaces.rename', {spaceId, name}));
    } catch (error) {
      setProblem(String((error as Error).message));
    }
  }, []);

  /**
   * Moves a space to a position in the list.
   *
   * The whole list comes back, because the order *is* the list: a window that reordered
   * its own copy would disagree with the document the moment two moves crossed.
   */
  const moveSpace = useCallback(async (spaceId: string, toIndex: number) => {
    try {
      setSpaces(await callTauri('spaces.move', {spaceId, toIndex}));
    } catch (error) {
      setProblem(String((error as Error).message));
    }
  }, []);

  /** Shows a folder in the desktop's own file manager. */
  const revealSpace = useCallback(async (spaceId: string) => {
    try {
      await callTauri('spaces.reveal', {spaceId});
    } catch (error) {
      setProblem(String((error as Error).message));
    }
  }, []);

  const selectSpace = useCallback(async (spaceId: string) => {
    try {
      setSpaces(await callTauri('spaces.select', {spaceId}));
    } catch (error) {
      setProblem(String((error as Error).message));
    }
  }, []);

  /** One folder of one space, for the tree. Answers; it holds nothing. */
  const readTree = useCallback(
    async (spaceId: string, path?: string): Promise<SpaceTree> =>
      callTauri('spaces.tree', {
        spaceId,
        ...(path === undefined ? {} : {path}),
      }),
    [],
  );

  /** Capped, read-only preview of a file inside a Space. */
  const readFilePreview = useCallback(
    async (spaceId: string, path: string) =>
      callTauri('spaces.readPreview', {spaceId, path}),
    [],
  );

  /** Full-text search across stored conversations. */
  const searchSessions = useCallback(
    async (query: string, limit?: number) =>
      callTauri('sessions.search', {
        query,
        ...(limit === undefined ? {} : {limit}),
      }),
    [],
  );

  /**
   * Saves an address and reports what is there.
   *
   * The status is kept rather than polled: a provider is somebody else's service,
   * and a window that asks every twenty seconds for a badge nobody requested is
   * traffic the person pays for.
   */
  /**
   * The launch line for the server this app is built around, read when nothing
   * answered.
   *
   * Only then: on a working server the card has a profile and draws the same command,
   * and asking a question whose answer nobody is waiting for is a probe for nothing.
   */
  const loadStart = useCallback(async () => {
    try {
      const report = await callTauri('model.setup', undefined);
      setStartServer(report.start);
    } catch {
      // A report that cannot be read costs the panel its command, not the window.
    }
  }, []);

  /**
   * A fresh probe, for the panel's "Test connection again".
   *
   * `model.status` probes rather than reading the cache, and a failed probe is never
   * cached, so pressing this after starting a server is answered by that server.
   */
  const retryModel = useCallback(async () => {
    try {
      const again = await callTauri('model.status', undefined);
      setModel(again);
      if (!again.ok) {
        await loadStart();
      }
    } catch {
      // The badge says the server is not answering; a thrown probe adds nothing to it.
    }
  }, [loadStart]);

  const testModel = useCallback(async (url: string) => {
    const status = await callTauri('model.set', {url});
    setModel(status);
    return status;
  }, []);

  /** The diagnosis behind that status, read only when somebody asks for it. */
  const setupReport = useCallback(
    async () => callTauri('model.setup', undefined),
    [],
  );

  /** The settings document, the memory file and the writes for both. */
  const settings = useCallback(
    async (): Promise<Settings> => callTauri('settings.get', undefined),
    [],
  );
  const saveSettings = useCallback(
    async (patch: AgentCallParams<'settings.save'>): Promise<Settings> => {
      const saved = await callTauri('settings.save', patch);
      applyThemeMeta(saved.theme);
      return saved;
    },
    [],
  );
  const memory = useCallback(
    async () => callTauri('memory.get', undefined),
    [],
  );
  const saveMemory = useCallback(
    async (text: string) => callTauri('memory.set', {text}),
    [],
  );
  const listPlugins = useCallback(
    async () => callTauri('plugins.list', undefined),
    [],
  );
  const setPluginEnabled = useCallback(
    async (params: AgentCallParams<'plugins.setEnabled'>) =>
      callTauri('plugins.setEnabled', params),
    [],
  );
  const reloadPlugins = useCallback(
    async () => callTauri('plugins.reload', undefined),
    [],
  );
  const listChannels = useCallback(
    async () => callTauri('channels.list', undefined),
    [],
  );
  const saveChannels = useCallback(
    async (params: AgentCallParams<'channels.save'>) =>
      callTauri('channels.save', params),
    [],
  );
  const upsertEndpoint = useCallback(
    async (params: AgentCallParams<'endpoints.upsert'>) =>
      callTauri('endpoints.upsert', params),
    [],
  );
  const removeEndpoint = useCallback(
    async (id: string) => callTauri('endpoints.remove', {id}),
    [],
  );
  const setDefaultEndpoint = useCallback(async (id: string) => {
    const res = await callTauri('endpoints.setDefault', {id});
    setModel(res.status);
    return res;
  }, []);
  const testEndpoint = useCallback(
    async (id: string) => callTauri('endpoints.test', {id}),
    [],
  );
  const reloadBots = useCallback(async () => {
    const res = await callTauri('bots.list', undefined);
    setBots(res.bots);
    setBotTemplates(res.templates);
    return res.bots;
  }, []);
  const selectBot = useCallback(
    (botId: string) => {
      setActiveBotId(botId);
      startNew();
    },
    [startNew],
  );
  const createBot = useCallback(
    async (input: AgentCallParams<'bots.create'>) => {
      const created = await callTauri('bots.create', input);
      await reloadBots();
      setActiveBotId(created.id);
      startNew();
      return created;
    },
    [reloadBots, startNew],
  );
  const updateBot = useCallback(
    async (botId: string, patch: AgentCallParams<'bots.update'>['patch']) => {
      const updated = await callTauri('bots.update', {botId, patch});
      await reloadBots();
      return updated;
    },
    [reloadBots],
  );
  const removeBot = useCallback(
    async (botId: string) => {
      const target = botsRef.current.find((b) => b.id === botId);
      if (target === undefined) {
        return botsRef.current;
      }
      const confirmed = await askConfirm({
        title: `Delete bot "${target.name}"?`,
        notes: [
          'Its profile and private memory file will be removed. Past conversations stay readable in the rail.',
        ],
        confirmLabel: `Delete ${target.name}`,
        cancelLabel: 'Keep it',
        danger: true,
      });
      if (!confirmed) {
        return botsRef.current;
      }
      try {
        const remaining = await callTauri('bots.remove', {botId});
        setBots(remaining);
        if (activeBotIdRef.current === botId) {
          setActiveBotId('moss');
        }
        return remaining;
      } catch (error) {
        setProblem(String((error as Error).message));
        return botsRef.current;
      }
    },
    [askConfirm],
  );
  const getBotMemory = useCallback(
    async (botId: string) => callTauri('bots.memoryGet', {botId}),
    [],
  );
  const setBotMemory = useCallback(
    async (botId: string, text: string) =>
      callTauri('bots.memorySet', {botId, text}),
    [],
  );
  const createRoom = useCallback(
    async (input: AgentCallParams<'rooms.create'>) => {
      const room = await callTauri('rooms.create', input);
      await refresh();
      await open(room.sessionId);
      return room;
    },
    [open, refresh],
  );
  const getRoomMemory = useCallback(
    async (sessionId: string) => callTauri('rooms.memoryGet', {sessionId}),
    [],
  );
  const setRoomMemory = useCallback(
    async (sessionId: string, text: string) =>
      callTauri('rooms.memorySet', {sessionId, text}),
    [],
  );

  /**
   * A conversation's three verbs.
   *
   * Each answers with the whole list, so the rail is set from the reply rather than
   * patched: the app's rule about what a list contains lives in one process, and a
   * window that filtered its own copy would be a second one.
   */
  const renameSession = useCallback(
    async (sessionId: string, title: string) => {
      try {
        setSessions(await callTauri('sessions.rename', {sessionId, title}));
      } catch (error) {
        setProblem(String((error as Error).message));
      }
    },
    [],
  );

  const archiveSession = useCallback(
    async (sessionId: string, archived: boolean) => {
      try {
        const listed = await callTauri('sessions.archive', {
          sessionId,
          archived,
        });
        setSessions(listed);
        /*
         * Putting away the conversation on screen leaves the transcript showing
         * something the rail no longer lists, so the window starts a draft instead —
         * the same place a deleted conversation leaves it.
         */
        if (archived && selected.current === sessionId) {
          startNew();
        }
      } catch (error) {
        setProblem(String((error as Error).message));
      }
    },
    [startNew],
  );

  const removeSession = useCallback(
    async (sessionId: string) => {
      const entry = sessionsRef.current.find((row) => row.id === sessionId);
      if (entry === undefined) {
        return;
      }
      if (entry.running) {
        setProblem(
          'A turn is running in this conversation. Stop it, then delete the conversation.',
        );
        return;
      }
      const dataDir = infoRef.current?.dataDir;
      const sep = dataDir?.includes('\\') ? '\\' : '/';
      const filePath =
        dataDir !== undefined && dataDir.length > 0
          ? `${dataDir}${sep}sessions${sep}${sessionId}.jsonl`
          : `${sessionId}.jsonl`;
      const confirmed = await askConfirm({
        title: `Delete "${entry.title}"?`,
        path: filePath,
        notes: [
          'The conversation and everything said in it are removed for good. There is no bin to get it back from — "Archive" hides it instead and keeps the file.',
        ],
        confirmLabel: 'Delete the conversation',
        cancelLabel: 'Keep it',
        danger: true,
      });
      if (!confirmed) {
        return;
      }
      try {
        const listed = await callTauri('sessions.remove', {sessionId});
        setSessions(listed);
        if (selected.current !== sessionId) {
          return;
        }
        /*
         * What replaces it: the newest conversation still in the rail, or a draft when
         * the file that went was the last one. Leaving the selection pointing at a
         * deleted conversation would show a transcript that no longer exists.
         */
        const next = listed.find((row) => row.archived !== true);
        if (next === undefined) {
          startNew();
        } else {
          await open(next.id);
        }
      } catch (error) {
        setProblem(String((error as Error).message));
      }
    },
    [askConfirm, open, startNew],
  );

  const stop = useCallback(async () => {
    const sessionId = selected.current;
    if (sessionId === undefined) {
      return;
    }
    /* The one control a person reaches for when a model loops. It must not be the one
       that throws an unhandled rejection and changes nothing. */
    try {
      await callTauri('turn.abort', {sessionId});
    } catch (error) {
      setProblem((error as Error).message);
    }
  }, []);

  /*
   * The space whose files the window is showing.
   *
   * Derived, not stored: it is the space of the conversation on screen, and the
   * selected one when what is on screen is a new conversation. Deriving it is what
   * makes clicking a conversation change the file pane, and it also means a reload
   * answers the same question from the same facts rather than from a second copy of
   * the answer.
   */
  const shownSpaceId =
    sessions.find((session) => session.id === selectedId)?.spaceId ??
    spaces.activeId;
  const shownBotId =
    sessions.find((session) => session.id === selectedId)?.botId ?? activeBotId;
  const running =
    selectedId !== undefined
      ? runningBySession[selectedId] === true
      : draftRunning;

  return {
    info,
    status,
    sessions,
    command,
    shownSpaceId,
    shownBotId,
    selectedId,
    events,
    gates,
    questions,
    interrupted,
    planMode,
    setPlanMode,
    live,
    running,
    problem,
    clearProblem,
    model,
    startServer,
    retryModel,
    spaces,
    bots,
    botTemplates,
    activeBotId,
    open,
    startNew,
    send,
    steer,
    dismissInterrupted,
    undoCheckpoint,
    answer,
    answerQuestion,
    stop,
    renameSession,
    archiveSession,
    removeSession,
    testModel,
    setupReport,
    settings,
    saveSettings,
    memory,
    saveMemory,
    listPlugins,
    setPluginEnabled,
    reloadPlugins,
    listChannels,
    saveChannels,
    upsertEndpoint,
    removeEndpoint,
    setDefaultEndpoint,
    testEndpoint,
    reloadBots,
    selectBot,
    createBot,
    updateBot,
    removeBot,
    getBotMemory,
    setBotMemory,
    createRoom,
    getRoomMemory,
    setRoomMemory,
    reloadSpaces,
    addSpace,
    removeSpace,
    renameSpace,
    moveSpace,
    revealSpace,
    selectSpace,
    readTree,
    readFilePreview,
    searchSessions,
    confirmRequest,
    resolveConfirm,
  };
}
