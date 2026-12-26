import {useEffect, useMemo, useRef, useState} from 'react';
import type {KeyboardEvent as ReactKeyboardEvent} from 'react';

import type {SessionSearchHit} from '@moss/core';

import type {SettingsSection} from './SettingsCard';
import type {Agent} from './useAgent';

interface PaletteItem {
  id: string;
  group: 'Actions' | 'Bots' | 'Spaces' | 'Rooms & chats' | 'Search results';
  title: string;
  subtitle?: string;
  run: () => void;
}

/**
 * Keyboard-first Command Palette (`Ctrl/Cmd+K`) built on native modal `<dialog>`.
 *
 * Applies `light-dismiss-a-dialog` (`closedby="any"` + `showModal()` + backdrop-rect
 * fallback) and `ime-safe-enter-submit` (`isComposing || keyCode === 229`) so IME users
 * never trigger an action while confirming composition candidates.
 */
export function CommandPalette({
  agent,
  onClose,
  onOpenSettings,
  onNewBot,
  onNewRoom,
}: {
  agent: Agent;
  onClose: () => void;
  onOpenSettings: (section?: SettingsSection) => void;
  onNewBot: () => void;
  onNewRoom: () => void;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const closeRef = useRef(onClose);
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const [searchHits, setSearchHits] = useState<SessionSearchHit[]>([]);

  useEffect(() => {
    closeRef.current = onClose;
  });

  useEffect(() => {
    const dialog = dialogRef.current;
    if (dialog === null) {
      return;
    }
    dialog.showModal();
    inputRef.current?.focus();

    const onClosed = (): void => {
      closeRef.current();
    };
    dialog.addEventListener('close', onClosed);

    // Fallback for engines without declarative `closedby="any"` support.
    const onBackdropClick = (event: MouseEvent): void => {
      if (event.target !== dialog) {
        return;
      }
      const rect = dialog.getBoundingClientRect();
      const inside =
        rect.top <= event.clientY &&
        event.clientY <= rect.top + rect.height &&
        rect.left <= event.clientX &&
        event.clientX <= rect.left + rect.width;
      if (!inside) {
        dialog.close();
      }
    };
    const needsFallback = !('closedBy' in HTMLDialogElement.prototype);
    if (needsFallback) {
      dialog.addEventListener('click', onBackdropClick);
    }

    return () => {
      dialog.removeEventListener('close', onClosed);
      if (needsFallback) {
        dialog.removeEventListener('click', onBackdropClick);
      }
    };
  }, []);

  // Debounced cross-session full-text search when query >= 2 chars.
  useEffect(() => {
    const trimmed = query.trim();
    if (trimmed.length < 2) {
      setSearchHits([]);
      return;
    }
    let cancelled = false;
    const timer = setTimeout(() => {
      void agent
        .searchSessions(trimmed, 10)
        .then((hits) => {
          if (!cancelled) {
            setSearchHits(hits);
          }
        })
        .catch(() => undefined);
    }, 120);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [agent.searchSessions, query]);

  const dismiss = (): void => {
    dialogRef.current?.close();
  };

  const items = useMemo<PaletteItem[]>(() => {
    const needle = query.trim().toLowerCase();
    const matches = (title: string, subtitle?: string): boolean =>
      needle.length === 0 ||
      title.toLowerCase().includes(needle) ||
      (subtitle?.toLowerCase().includes(needle) ?? false);

    const out: PaletteItem[] = [];

    const actions: PaletteItem[] = [
      {
        id: 'act:new-chat',
        group: 'Actions',
        title: 'New conversation',
        subtitle: 'Start a fresh chat in the active Space',
        run: () => {
          agent.startNew();
          dismiss();
        },
      },
      {
        id: 'act:plan-mode',
        group: 'Actions',
        title: agent.planMode ? 'Turn off Plan mode' : 'Turn on Plan mode',
        subtitle: 'Read-only planning before making edits',
        run: () => {
          agent.setPlanMode((prev) => !prev);
          dismiss();
        },
      },
      {
        id: 'act:new-bot',
        group: 'Actions',
        title: 'Create specialist bot',
        subtitle: 'Add a focused bot with its own role and memory',
        run: () => {
          dismiss();
          onNewBot();
        },
      },
      {
        id: 'act:new-room',
        group: 'Actions',
        title: 'Create Team Room',
        subtitle: 'Start a multi-bot group chat with @mentions',
        run: () => {
          dismiss();
          onNewRoom();
        },
      },
      {
        id: 'act:settings',
        group: 'Actions',
        title: 'Open Settings',
        subtitle: 'Appearance, models, budgets, memory, spaces, and plugins',
        run: () => {
          dismiss();
          onOpenSettings('appearance');
        },
      },
      {
        id: 'act:settings-model',
        group: 'Actions',
        title: 'Settings: Models & endpoints',
        subtitle: 'Server address, diagnostics, and additional model servers',
        run: () => {
          dismiss();
          onOpenSettings('model');
        },
      },
      {
        id: 'act:settings-turns',
        group: 'Actions',
        title: 'Settings: Budgets & sampling',
        subtitle: 'Sampling profile, model steps, tool calls, and timeout',
        run: () => {
          dismiss();
          onOpenSettings('turns');
        },
      },
      {
        id: 'act:settings-memory',
        group: 'Actions',
        title: 'Settings: Memory',
        subtitle: 'Edit persistent facts included in every prompt',
        run: () => {
          dismiss();
          onOpenSettings('memory');
        },
      },
      {
        id: 'act:settings-spaces',
        group: 'Actions',
        title: 'Settings: Spaces',
        subtitle: 'Add or forget workspace folders',
        run: () => {
          dismiss();
          onOpenSettings('spaces');
        },
      },
      {
        id: 'act:settings-plugins',
        group: 'Actions',
        title: 'Settings: Plugins & Discord',
        subtitle: 'Enable plugins, search endpoint, JSON config, and Discord',
        run: () => {
          dismiss();
          onOpenSettings('plugins');
        },
      },
    ];
    for (const act of actions) {
      if (matches(act.title, act.subtitle)) {
        out.push(act);
      }
    }

    for (const bot of agent.bots) {
      if (matches(bot.name, bot.role)) {
        out.push({
          id: `bot:${bot.id}`,
          group: 'Bots',
          title: `Talk to ${bot.name}`,
          subtitle: bot.role,
          run: () => {
            agent.selectBot(bot.id);
            dismiss();
          },
        });
      }
    }

    for (const space of agent.spaces.spaces) {
      if (matches(space.name, space.path)) {
        out.push({
          id: `space:${space.id}`,
          group: 'Spaces',
          title: `Switch Space: ${space.name}`,
          subtitle: space.path,
          run: () => {
            void agent.selectSpace(space.id);
            agent.startNew();
            dismiss();
          },
        });
      }
    }

    const visibleSessions = agent.sessions.filter(
      (s) => !s.archived && s.kind !== 'delegation',
    );
    const addedSessionIds = new Set<string>();
    for (const session of visibleSessions.slice(0, 12)) {
      if (matches(session.title)) {
        addedSessionIds.add(session.id);
        out.push({
          id: `session:${session.id}`,
          group: 'Rooms & chats',
          title: session.kind === 'room' ? `# ${session.title}` : session.title,
          subtitle: `${String(session.messageCount)} messages`,
          run: () => {
            void agent.open(session.id);
            dismiss();
          },
        });
      }
    }

    for (const hit of searchHits) {
      if (addedSessionIds.has(hit.sessionId) && hit.snippet === hit.title) {
        continue;
      }
      out.push({
        id: `hit:${hit.sessionId}`,
        group: 'Search results',
        title: hit.title,
        subtitle: hit.snippet,
        run: () => {
          void agent.open(hit.sessionId);
          dismiss();
        },
      });
    }

    return out;
  }, [agent, onNewBot, onNewRoom, onOpenSettings, query, searchHits]);

  useEffect(() => {
    setActiveIndex(0);
  }, [query, searchHits.length]);

  const onInputKeyDown = (
    event: ReactKeyboardEvent<HTMLInputElement>,
  ): void => {
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      setActiveIndex((idx) =>
        items.length === 0 ? 0 : (idx + 1) % items.length,
      );
      return;
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault();
      setActiveIndex((idx) =>
        items.length === 0 ? 0 : (idx - 1 + items.length) % items.length,
      );
      return;
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      // IME-safe check: never activate while confirming CJK/IME composition.
      if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) {
        return;
      }
      items[activeIndex]?.run();
    }
  };

  return (
    <dialog
      ref={dialogRef}
      className="sheet-dialog palette-dialog"
      aria-label="Command palette"
      {...({closedby: 'any'} as Record<string, string>)}
    >
      <div className="sheet palette-sheet">
        <div className="palette-head">
          <label className="sr-only" htmlFor="palette-input">
            Search commands, bots, spaces, and conversations
          </label>
          <input
            ref={inputRef}
            id="palette-input"
            className="palette-input"
            type="search"
            role="combobox"
            aria-expanded="true"
            aria-controls="palette-listbox"
            aria-autocomplete="list"
            aria-activedescendant={
              items[activeIndex] !== undefined
                ? `palette-opt-${String(activeIndex)}`
                : undefined
            }
            value={query}
            placeholder="Search conversations, switch bots or spaces, run actions…"
            onChange={(event) => {
              setQuery(event.target.value);
            }}
            onKeyDown={onInputKeyDown}
          />
          <button type="button" className="button-quiet" onClick={dismiss}>
            Close
          </button>
        </div>

        <div
          id="palette-listbox"
          className="palette-list"
          role="listbox"
          aria-label="Matching items"
        >
          {items.length === 0 ? (
            <p className="palette-empty">Nothing matched “{query}”.</p>
          ) : (
            items.map((item, idx) => (
              <button
                key={item.id}
                id={`palette-opt-${String(idx)}`}
                type="button"
                role="option"
                aria-selected={idx === activeIndex}
                className={
                  idx === activeIndex
                    ? 'palette-item is-active'
                    : 'palette-item'
                }
                onMouseEnter={() => {
                  setActiveIndex(idx);
                }}
                onClick={() => {
                  item.run();
                }}
              >
                <span className="palette-item-group">{item.group}</span>
                <span className="palette-item-title">{item.title}</span>
                {item.subtitle === undefined ? null : (
                  <span className="palette-item-sub">{item.subtitle}</span>
                )}
              </button>
            ))
          )}
        </div>
      </div>
    </dialog>
  );
}
