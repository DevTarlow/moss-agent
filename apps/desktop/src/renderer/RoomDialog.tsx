import {useEffect, useRef, useState} from 'react';

import type {Agent} from './useAgent';

/**
 * Native modal `<dialog>` for creating a multi-bot Team Room.
 */
export function RoomDialog({
  agent,
  onClose,
}: {
  agent: Agent;
  onClose: () => void;
}) {
  const [name, setName] = useState('');
  const [spaceId, setSpaceId] = useState(agent.shownSpaceId ?? '');
  const [selected, setSelected] = useState<string[]>(() =>
    agent.bots.slice(0, 2).map((b) => b.id),
  );
  const [leadBotId, setLeadBotId] = useState<string>(
    () => agent.bots[0]?.id ?? 'moss',
  );
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string>();

  const dialogRef = useRef<HTMLDialogElement>(null);
  const closeRef = useRef(onClose);
  useEffect(() => {
    closeRef.current = onClose;
  });
  useEffect(() => {
    const node = dialogRef.current;
    if (node === null) {
      return;
    }
    node.showModal();
    const closed = (): void => {
      closeRef.current();
    };
    node.addEventListener('close', closed);

    // Fallback for engines without declarative `closedby="any"` support (e.g. WebKitGTK).
    const onBackdropClick = (event: MouseEvent): void => {
      if (event.target !== node) {
        return;
      }
      const rect = node.getBoundingClientRect();
      const inside =
        rect.top <= event.clientY &&
        event.clientY <= rect.top + rect.height &&
        rect.left <= event.clientX &&
        event.clientX <= rect.left + rect.width;
      if (!inside) {
        node.close();
      }
    };
    const needsFallback = !('closedBy' in HTMLDialogElement.prototype);
    if (needsFallback) {
      node.addEventListener('click', onBackdropClick);
    }

    return () => {
      node.removeEventListener('close', closed);
      if (needsFallback) {
        node.removeEventListener('click', onBackdropClick);
      }
    };
  }, []);

  const toggleMember = (botId: string): void => {
    setSelected((prev) => {
      const next = prev.includes(botId)
        ? prev.filter((id) => id !== botId)
        : [...prev, botId];
      if (!next.includes(leadBotId) && next[0] !== undefined) {
        setLeadBotId(next[0]);
      }
      return next;
    });
  };

  const submit = async (): Promise<void> => {
    if (name.trim().length === 0) {
      setProblem('Give this Team Room a name.');
      return;
    }
    if (selected.length < 2) {
      setProblem('Pick at least two bots for a Team Room.');
      return;
    }
    setBusy(true);
    setProblem(undefined);
    try {
      await agent.createRoom({
        name: name.trim(),
        ...(spaceId.length === 0 ? {} : {spaceId}),
        memberBotIds: selected,
        leadBotId,
      });
      onClose();
    } catch (error) {
      setProblem(String((error as Error).message));
    } finally {
      setBusy(false);
    }
  };

  return (
    <dialog
      className="sheet-dialog"
      ref={dialogRef}
      aria-labelledby="new-room-title"
      {...({closedby: 'any'} as Record<string, string>)}
    >
      <div className="sheet">
        <div className="sheet-head">
          <h2 id="new-room-title">New Team Room</h2>
          <button type="button" className="button-quiet" onClick={onClose}>
            Close
          </button>
        </div>

        <p className="sheet-note">
          Bots in a room share a Space and a room memory. Mention teammates with{' '}
          <code>@Name</code> to call on them, or post without a mention to ask
          the lead bot.
        </p>

        {problem === undefined ? null : (
          <p className="status-bad" role="alert">
            {problem}
          </p>
        )}

        <section className="group">
          <div className="field-row">
            <label className="field">
              <span>Room name</span>
              <input
                className="field-input"
                value={name}
                placeholder="Release prep"
                onChange={(event) => {
                  setName(event.target.value);
                }}
              />
            </label>
            <label className="field">
              <span>Space (optional)</span>
              <select
                className="field-input"
                value={spaceId}
                onChange={(event) => {
                  setSpaceId(event.target.value);
                }}
              >
                <option value="">No folder</option>
                {agent.spaces.spaces.map((space) => (
                  <option key={space.id} value={space.id}>
                    {space.name}
                  </option>
                ))}
              </select>
            </label>
          </div>

          <fieldset className="room-members-fieldset">
            <legend>Members (choose at least 2)</legend>
            {agent.bots.length < 2 ? (
              <p className="group-note">
                Create at least one specialist bot first so two bots can work
                together in a room.
              </p>
            ) : (
              <div className="room-member-list">
                {agent.bots.map((bot) => (
                  <label key={bot.id} className="room-member-check">
                    <input
                      type="checkbox"
                      checked={selected.includes(bot.id)}
                      onChange={() => {
                        toggleMember(bot.id);
                      }}
                    />
                    <span
                      className={`bot-dot bot-dot-xs bot-color-${bot.avatar.color}`}
                      aria-hidden="true"
                    >
                      {bot.avatar.glyph}
                    </span>
                    <span>
                      {bot.name}
                      {bot.role.length > 0 ? (
                        <span className="status-quiet"> · {bot.role}</span>
                      ) : null}
                    </span>
                  </label>
                ))}
              </div>
            )}
          </fieldset>

          {selected.length >= 2 ? (
            <label className="field">
              <span>Lead bot (answers when nobody is @mentioned)</span>
              <select
                className="field-input"
                value={leadBotId}
                onChange={(event) => {
                  setLeadBotId(event.target.value);
                }}
              >
                {selected.map((id) => {
                  const bot = agent.bots.find((b) => b.id === id);
                  return (
                    <option key={id} value={id}>
                      {bot?.name ?? id}
                    </option>
                  );
                })}
              </select>
            </label>
          ) : null}

          <div className="sheet-actions">
            <button
              type="button"
              className="button-primary"
              disabled={busy || name.trim().length === 0 || selected.length < 2}
              onClick={() => {
                void submit();
              }}
            >
              {busy ? 'Creating…' : 'Create room'}
            </button>
          </div>
        </section>
      </div>
    </dialog>
  );
}
