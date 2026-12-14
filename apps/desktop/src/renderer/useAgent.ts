import {useCallback, useEffect, useRef, useState} from 'react';

import type {
  AgentCallParams,
  AppInfo,
  ModelStatus,
  PendingGate,
  ReferenceServer,
  SessionEvent,
  SessionSummary,
  Settings,
  SpaceInfo,
} from '@moss/core';

import {latestUiEvent, onUiEvent} from './events';

/** Text that has arrived but is not in the log yet. */
interface Live {
  text: string;
  reasoning: string;
}

const NO_LIVE: Live = {text: '', reasoning: ''};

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
  const [live, setLive] = useState<Live>(NO_LIVE);
  const [running, setRunning] = useState(false);
  const [problem, setProblem] = useState<string>();
  const [model, setModel] = useState<ModelStatus>();
  const [space, setSpace] = useState<SpaceInfo>({entries: []});
  const [startServer, setStartServer] = useState<ReferenceServer>();

  /** The listener is registered once, so it reads the selection from a ref. */
  const selected = useRef<string | undefined>(undefined);
  const seen = useRef<Set<string>>(new Set());

  const refresh = useCallback(async () => {
    setSessions(await window.moss.call('sessions.list', undefined));
  }, []);

  const open = useCallback(async (sessionId: string) => {
    try {
      const transcript = await window.moss.call('sessions.get', {sessionId});
      seen.current = new Set(transcript.events.map((event) => event.id));
      selected.current = sessionId;
      setSelectedId(sessionId);
      setEvents(transcript.events);
      setGates(transcript.pendingGates);
      setLive(NO_LIVE);
      setProblem(undefined);
    } catch (error) {
      setProblem(String((error as Error).message));
    }
  }, []);

  const startNew = useCallback(() => {
    selected.current = undefined;
    seen.current = new Set();
    setSelectedId(undefined);
    setEvents([]);
    setGates([]);
    setLive(NO_LIVE);
    setProblem(undefined);
  }, []);

  useEffect(() => {
    void (async () => {
      setInfo(await window.moss.call('app.info', undefined));
      // The badge: one probe at launch, then only when the address changes.
      void window.moss.call('model.status', undefined).then((first) => {
        setModel(first);
        if (!first.ok) {
          void loadStart();
        }
      }, () => undefined);
      void window.moss
        .call('space.info', undefined)
        .then(setSpace, () => undefined);
      const listed = await window.moss.call('sessions.list', undefined);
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
      if (event.type === 'session.changed') {
        void refresh();
        return;
      }
      if (event.sessionId !== selected.current) {
        return;
      }

      if (event.type === 'turn.delta') {
        setLive((previous) =>
          event.channel === 'text'
            ? {...previous, text: previous.text + event.text}
            : {...previous, reasoning: previous.reasoning + event.text},
        );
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
        setLive(NO_LIVE);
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
    });
  }, [refresh]);

  const send = useCallback(
    async (text: string) => {
      setProblem(undefined);
      setRunning(true);
      try {
        const started = await window.moss.call('turn.start', {
          ...(selected.current === undefined
            ? {}
            : {sessionId: selected.current}),
          text,
        });
        if (selected.current === undefined) {
          await open(started.sessionId);
        }
        await refresh();
      } catch (error) {
        setProblem(String((error as Error).message));
      } finally {
        setRunning(false);
      }
    },
    [open, refresh],
  );

  const answer = useCallback(
    async (callId: string, confirmed: boolean) => {
      const sessionId = selected.current;
      if (sessionId === undefined) {
        return;
      }
      setRunning(true);
      try {
        await window.moss.call('turn.approve', {sessionId, callId, confirmed});
      } catch (error) {
        setProblem(String((error as Error).message));
      } finally {
        setRunning(false);
        await refresh();
      }
    },
    [refresh],
  );

  /**
   * The folder the tools are confined to.
   *
   * Kept here rather than derived from the transcript, because it is a fact about
   * the install rather than about any one conversation: two conversations in the
   * same Space share it.
   */
  const chooseSpace = useCallback(async () => {
    try {
      setSpace(await window.moss.call('space.choose', undefined));
    } catch (error) {
      setProblem(String((error as Error).message));
    }
  }, []);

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
      const report = await window.moss.call('model.setup', undefined);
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
      const again = await window.moss.call('model.status', undefined);
      setModel(again);
      if (!again.ok) {
        await loadStart();
      }
    } catch {
      // The badge says the server is not answering; a thrown probe adds nothing to it.
    }
  }, [loadStart]);

  const testModel = useCallback(async (url: string) => {
    const status = await window.moss.call('model.set', {url});
    setModel(status);
    return status;
  }, []);

  /** The diagnosis behind that status, read only when somebody asks for it. */
  const setupReport = useCallback(
    async () => window.moss.call('model.setup', undefined),
    [],
  );

  /** The settings document, the memory file and the writes for both. */
  const settings = useCallback(
    async (): Promise<Settings> => window.moss.call('settings.get', undefined),
    [],
  );
  const saveSettings = useCallback(
    async (patch: AgentCallParams<'settings.save'>): Promise<Settings> =>
      window.moss.call('settings.save', patch),
    [],
  );
  const memory = useCallback(
    async () => window.moss.call('memory.get', undefined),
    [],
  );
  const saveMemory = useCallback(
    async (text: string) => window.moss.call('memory.set', {text}),
    [],
  );

  const stop = useCallback(async () => {
    const sessionId = selected.current;
    if (sessionId === undefined) {
      return;
    }
    await window.moss.call('turn.abort', {sessionId});
  }, []);

  return {
    info,
    status,
    sessions,
    selectedId,
    events,
    gates,
    live,
    running,
    problem,
    model,
    startServer,
    retryModel,
    space,
    open,
    startNew,
    send,
    answer,
    stop,
    testModel,
    setupReport,
    settings,
    saveSettings,
    memory,
    saveMemory,
    chooseSpace,
  };
}
