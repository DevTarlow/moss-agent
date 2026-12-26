// @vitest-environment jsdom
import {act} from 'react';
import {createRoot, type Root} from 'react-dom/client';
import {afterEach, beforeAll, describe, expect, it, vi} from 'vitest';

import type {
  AgentUiEvent,
  BotProfile,
  BotTemplate,
  RestoreResult,
  SessionEvent,
  SessionTranscript,
} from '@moss/core';

vi.mock('../../src/renderer/tauri', () => ({
  callTauri: vi.fn(),
}));

const uiListeners = new Set<(event: AgentUiEvent) => void>();
vi.mock('../../src/renderer/events', () => ({
  latestUiEvent: () => undefined,
  onUiEvent: (fn: (event: AgentUiEvent) => void) => {
    uiListeners.add(fn);
    return () => {
      uiListeners.delete(fn);
    };
  },
}));

import {BotDialog} from '../../src/renderer/BotDialog';
import {ErrorBoundary} from '../../src/renderer/ErrorBoundary';
import {relativeSpacePath} from '../../src/renderer/FilesPane';
import {ActivityPanel} from '../../src/renderer/InspectorPane';
import {Rail} from '../../src/renderer/Rail';
import {RoomDialog} from '../../src/renderer/RoomDialog';
import {callTauri} from '../../src/renderer/tauri';
import {useAgent, type Agent} from '../../src/renderer/useAgent';

(globalThis as {IS_REACT_ACT_ENVIRONMENT?: boolean}).IS_REACT_ACT_ENVIRONMENT =
  true;

const mockedCallTauri = vi.mocked(callTauri);

let roots: Root[] = [];
let containers: HTMLElement[] = [];

function mount(node: React.ReactNode): {container: HTMLElement; root: Root} {
  const container = document.createElement('div');
  document.body.appendChild(container);
  containers.push(container);
  const root = createRoot(container);
  roots.push(root);
  act(() => {
    root.render(node);
  });
  return {container, root};
}

function makeFakeAgent(overrides: Partial<Agent> = {}): Agent {
  return {
    sessions: [],
    spaces: {
      spaces: [{id: 'sp1', name: 'Repo', path: '/tmp/repo', exists: true}],
      activeId: 'sp1',
    },
    bots: [
      {
        id: 'moss',
        name: 'Moss',
        role: 'Main',
        avatar: {glyph: 'M', color: 'moss'},
        instructions: '',
        isMain: true,
        permissionPreset: 'ask-writes',
        enabledPlugins: [],
      },
      {
        id: 'ada',
        name: 'Ada',
        role: 'Code',
        avatar: {glyph: 'A', color: 'sky'},
        instructions: '',
        isMain: false,
        permissionPreset: 'ask-writes',
        enabledPlugins: [],
      },
    ],
    botTemplates: [],
    selectedId: 's1',
    shownSpaceId: 'sp1',
    shownBotId: 'moss',
    events: [],
    open: vi.fn(async () => undefined),
    startNew: vi.fn(),
    selectSpace: vi.fn(async () => undefined),
    addSpace: vi.fn(async () => undefined),
    removeSpace: vi.fn(async () => undefined),
    renameSpace: vi.fn(async () => undefined),
    moveSpace: vi.fn(async () => undefined),
    revealSpace: vi.fn(async () => undefined),
    selectBot: vi.fn(),
    createBot: vi.fn(async () => ({}) as BotProfile),
    createRoom: vi.fn(async () => ({})),
    renameSession: vi.fn(async () => undefined),
    archiveSession: vi.fn(async () => undefined),
    removeSession: vi.fn(async () => undefined),
    undoCheckpoint: vi.fn(async (): Promise<RestoreResult> => ({ok: true})),
    ...overrides,
  } as unknown as Agent;
}

beforeAll(() => {
  if (typeof HTMLDialogElement !== 'undefined') {
    if (typeof HTMLDialogElement.prototype.showModal !== 'function') {
      HTMLDialogElement.prototype.showModal = function showModal(
        this: HTMLDialogElement,
      ) {
        this.open = true;
      };
    }
    if (typeof HTMLDialogElement.prototype.close !== 'function') {
      HTMLDialogElement.prototype.close = function close(
        this: HTMLDialogElement,
      ) {
        this.open = false;
        this.dispatchEvent(new Event('close'));
      };
    }
  }
});

afterEach(() => {
  act(() => {
    for (const root of roots) {
      root.unmount();
    }
  });
  for (const container of containers) {
    container.remove();
  }
  roots = [];
  containers = [];
  uiListeners.clear();
  mockedCallTauri.mockReset();
});

describe('Rail command handling', () => {
  it('does NOT call startNew when command-palette command arrives', () => {
    const startNew = vi.fn();
    const agent = makeFakeAgent({
      startNew,
      command: {name: 'command-palette', nonce: 1},
    });
    const {root} = mount(<Rail agent={agent} />);
    expect(startNew).not.toHaveBeenCalled();

    act(() => {
      root.render(
        <Rail
          agent={makeFakeAgent({
            startNew,
            command: {name: 'new-conversation', nonce: 2},
          })}
        />,
      );
    });
    expect(startNew).toHaveBeenCalledTimes(1);
  });

  it('keeps archived twisty aria-expanded in sync during search', () => {
    const agent = makeFakeAgent({
      sessions: [
        {
          id: 'arch-1',
          title: 'Old note',
          spaceId: 'sp1',
          messageCount: 2,
          updatedAt: '2026-06-01T12:00:00.000Z',
          archived: true,
          running: false,
          waiting: 0,
        },
      ],
      command: {name: 'find-conversation', nonce: 1},
    });
    const {container} = mount(<Rail agent={agent} />);
    const twisty = [
      ...container.querySelectorAll<HTMLButtonElement>('button'),
    ].find((b) =>
      b.getAttribute('aria-label')?.includes('archived conversations'),
    );
    expect(twisty?.getAttribute('aria-expanded')).toBe('true');
  });
});

describe('useAgent per-session running and stale open guard', () => {
  it('tracks running from transcript.running and ignores out-of-order open() responses', async () => {
    let resolveSlow!: (t: SessionTranscript) => void;
    const slowPromise = new Promise<SessionTranscript>((resolve) => {
      resolveSlow = resolve;
    });

    mockedCallTauri.mockImplementation(async (method, params) => {
      if (method === 'app.info') {
        return {
          name: 'Moss Agent',
          version: '0.2.1-beta',
          coreVersion: '0.2.1-beta',
          modelUrl: 'http://127.0.0.1:8080/v1',
          dataDir: '/tmp/moss',
          scripted: false,
        };
      }
      if (method === 'settings.get') {
        return {version: 4, modelUrl: 'http://127.0.0.1:8080/v1', spaces: []};
      }
      if (method === 'model.status') {
        return {
          url: 'http://127.0.0.1:8080/v1',
          ok: true,
          checkedAt: '2026-06-01T12:00:00.000Z',
        };
      }
      if (method === 'spaces.list') {
        return {spaces: []};
      }
      if (method === 'bots.list') {
        return {bots: [], templates: []};
      }
      if (method === 'sessions.list') {
        return [];
      }
      if (method === 'sessions.get') {
        const sid = (params as {sessionId: string}).sessionId;
        if (sid === 'slow-a') {
          return slowPromise;
        }
        return {
          sessionId: sid,
          events: [
            {
              id: `e-${sid}`,
              sessionId: sid,
              at: '2026-06-01T12:00:00.000Z',
              turnId: 't1',
              type: 'user.message',
              text: `msg in ${sid}`,
            },
          ],
          pendingGates: [],
          running: sid === 'fast-b',
        } satisfies SessionTranscript;
      }
      return undefined as never;
    });

    let latest!: Agent;
    function Harness() {
      latest = useAgent();
      return null;
    }
    mount(<Harness />);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });

    // Fire slow open for A, then fast open for B (which is running).
    let openA!: Promise<void>;
    await act(async () => {
      openA = latest.open('slow-a');
      await latest.open('fast-b');
    });
    expect(latest.selectedId).toBe('fast-b');
    expect(latest.running).toBe(true);

    // Resolve slow A afterwards: must NOT overwrite B!
    await act(async () => {
      resolveSlow({
        sessionId: 'slow-a',
        events: [],
        pendingGates: [],
        running: false,
      });
      await openA;
    });
    expect(latest.selectedId).toBe('fast-b');
    expect(latest.running).toBe(true);
  });
});

describe('ActivityPanel Undo drift confirmation', () => {
  it('shows drift confirmation and retries with force=true', async () => {
    const undoCheckpoint = vi.fn(
      async (_id: string, force?: boolean): Promise<RestoreResult> =>
        force === true
          ? {ok: true, restored: ['app.ts']}
          : {ok: false, drifted: true, message: 'app.ts drifted externally.'},
    );
    const events: SessionEvent[] = [
      {
        id: 'cp1',
        sessionId: 's1',
        at: '2026-06-01T12:00:00.000Z',
        turnId: 't1',
        type: 'checkpoint.created',
        checkpointId: 'ckpt-42',
        callId: 'c1',
        tool: 'edit_file',
        paths: ['app.ts'],
      },
    ];
    const {container} = mount(
      <ActivityPanel agent={makeFakeAgent({events, undoCheckpoint})} />,
    );
    const undoBtn = [...container.querySelectorAll('button')].find(
      (b) => b.textContent?.trim() === 'Undo',
    )!;
    await act(async () => {
      undoBtn.click();
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(undoCheckpoint).toHaveBeenCalledWith('ckpt-42');
    expect(container.textContent).toContain('app.ts drifted externally.');

    const forceBtn = [...container.querySelectorAll('button')].find(
      (b) => b.textContent?.trim() === 'Undo anyway',
    )!;
    await act(async () => {
      forceBtn.click();
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(undoCheckpoint).toHaveBeenCalledWith('ckpt-42', true);
  });
});

describe('FilesPane relativeSpacePath', () => {
  it('handles Windows backslashes, extended-length prefix, and symlinked roots', () => {
    expect(relativeSpacePath('C:\\repo\\sub\\a.ts', 'C:\\repo')).toBe(
      'sub/a.ts',
    );
    expect(relativeSpacePath('\\\\?\\C:\\repo\\sub\\a.ts', 'c:\\repo\\')).toBe(
      'sub/a.ts',
    );
    expect(
      relativeSpacePath(
        '/mnt/data/real-proj/src/index.ts',
        '/home/user/symlink-proj',
        '/mnt/data/real-proj',
      ),
    ).toBe('src/index.ts');
  });
});

describe('BotDialog & RoomDialog', () => {
  it('preserves tpl.enabledPlugins when applying a template and dismisses on backdrop click', async () => {
    const tpl: BotTemplate = {
      id: 'researcher',
      name: 'Researcher',
      role: 'Web research',
      avatar: {glyph: 'R', color: 'teal'},
      instructions: 'Check sources carefully.',
      permissionPreset: 'read-only',
      enabledPlugins: ['plugin-web', 'plugin-team'],
    };
    const createBot = vi.fn(async () => ({}) as BotProfile);
    const onClose = vi.fn();
    const {container} = mount(
      <BotDialog
        agent={makeFakeAgent({botTemplates: [tpl], createBot})}
        onClose={onClose}
      />,
    );
    const tplBtn =
      container.querySelector<HTMLButtonElement>('.template-card')!;
    await act(async () => {
      tplBtn.click();
    });
    const submitBtn = [...container.querySelectorAll('button')].find(
      (b) => b.textContent?.trim() === 'Create bot',
    )!;
    await act(async () => {
      submitBtn.click();
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(createBot).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'Researcher',
        enabledPlugins: ['plugin-web', 'plugin-team'],
      }),
    );

    const dialog = container.querySelector('dialog')!;
    dialog.getBoundingClientRect = () =>
      ({
        left: 100,
        top: 100,
        width: 400,
        height: 300,
        right: 500,
        bottom: 400,
      }) as DOMRect;
    await act(async () => {
      dialog.dispatchEvent(
        new MouseEvent('click', {bubbles: true, clientX: 10, clientY: 10}),
      );
    });
    expect(onClose).toHaveBeenCalled();
  });

  it('dismisses RoomDialog on backdrop click when closedBy is absent', async () => {
    const onClose = vi.fn();
    const {container} = mount(
      <RoomDialog agent={makeFakeAgent()} onClose={onClose} />,
    );
    const dialog = container.querySelector('dialog')!;
    dialog.getBoundingClientRect = () =>
      ({
        left: 100,
        top: 100,
        width: 400,
        height: 300,
        right: 500,
        bottom: 400,
      }) as DOMRect;
    await act(async () => {
      dialog.dispatchEvent(
        new MouseEvent('click', {bubbles: true, clientX: 5, clientY: 5}),
      );
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe('ErrorBoundary', () => {
  it('catches render errors and renders the recovery alert', () => {
    const errSpy = vi
      .spyOn(console, 'error')
      .mockImplementation(() => undefined);
    function Boom(): React.ReactNode {
      throw new Error('render boom');
    }
    const {container} = mount(
      <ErrorBoundary>
        <Boom />
      </ErrorBoundary>,
    );
    expect(container.querySelector('[role="alert"]')).not.toBeNull();
    expect(container.textContent).toContain('render boom');
    expect(container.textContent).toContain('Reload the window');
    errSpy.mockRestore();
  });
});
