import {useCallback, useEffect, useState} from 'react';

import type {FilePreview, SpaceTree} from '@moss/core';

import {RefreshIcon} from './icons';
import type {Agent} from './useAgent';

function normalizePathForRel(raw: string): string {
  const slashed = raw.replace(/\\/g, '/');
  // Strip Rust's Windows canonicalize() extended-length prefix (`\\?\`).
  const unprefixed = slashed.startsWith('//?/') ? slashed.slice(4) : slashed;
  return unprefixed.replace(/\/+$/g, '');
}

function joinChildPath(parent: string, name: string): string {
  const sep = parent.includes('\\') && !parent.includes('/') ? '\\' : '/';
  return parent.endsWith('/') || parent.endsWith('\\')
    ? `${parent}${name}`
    : `${parent}${sep}${name}`;
}

/**
 * Compute a forward-slash relative path inside a Space, handling Windows backslashes,
 * `\\?\` extended-length prefixes, and symlinked/canonicalized Space roots.
 */
export function relativeSpacePath(
  childPath: string,
  spaceRoot: string,
  canonicalRoot?: string,
): string {
  const normChild = normalizePathForRel(childPath);
  const roots = [canonicalRoot, spaceRoot].filter(
    (r): r is string => r !== undefined && r.length > 0,
  );
  for (const root of roots) {
    const normRoot = normalizePathForRel(root);
    if (normRoot.length === 0) {
      continue;
    }
    const prefix = `${normRoot}/`;
    const isWinDrive = /^[a-zA-Z]:\//.test(normRoot);
    if (isWinDrive) {
      if (normChild.toLowerCase().startsWith(prefix.toLowerCase())) {
        return normChild.slice(prefix.length);
      }
    } else if (normChild.startsWith(prefix)) {
      return normChild.slice(prefix.length);
    }
  }
  return normChild;
}

/** One row's left edge, by depth: a tree reads by its indentation and nothing else. */
const indent = (depth: number) => ({
  paddingLeft: `${String(8 + depth * 12)}px`,
});

/**
 * A folder that could not be read, as a tree that says so.
 *
 * Both reads used to swallow the error and leave the key absent, and `Branch` draws an
 * absent key as "Reading…" — so a folder that could not be read stayed "Reading…" for
 * the rest of the session, and looked exactly like one that had not answered yet. The
 * pane already has a row for a folder's own complaint; this is the same row.
 */
function couldNotRead(request: string, error: unknown): SpaceTree {
  return {
    path: request,
    entries: [],
    problem: error instanceof Error ? error.message : String(error),
  };
}

/**
 * The files in the space the selected conversation works in.
 *
 * A file manager and nothing more: which folder, and what is in it, one directory at
 * a time. The folder is not chosen here — it belongs to the space, and the space
 * belongs to the conversation — so this pane has one subject and no list of its own,
 * which is what makes clicking a conversation on the left change the right.
 *
 * Everything held here is view state: which folders are open, and what each of them
 * answered. A reload draws the same pane from the same folder because the folder is
 * the settings document's and the tree is read from disk.
 */
export function FilesPane({
  agent,
  onMentionFile,
}: {
  agent: Agent;
  onMentionFile?: (relativePath: string) => void;
}) {
  const [nodes, setNodes] = useState<Record<string, SpaceTree>>({});
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const [busy, setBusy] = useState(false);
  const [preview, setPreview] = useState<FilePreview>();
  const [previewLoading, setPreviewLoading] = useState(false);

  /*
   * The one folder on screen, and no falling back to the first.
   *
   * The subject is derived from the conversation: a conversation whose folder has been
   * forgotten names an id this list no longer has, and that is a fact to show rather
   * than a gap to fill with whichever space happens to be first. The rule the turn uses
   * is the same one, so the pane cannot show one folder while a tool writes in another.
   */
  const active = agent.spaces.spaces.find(
    (space) => space.id === agent.shownSpaceId,
  );

  const load = useCallback(
    async (spaceId: string, request: string) => {
      const key = `${spaceId}:${request}`;
      try {
        const tree = await agent.readTree(
          spaceId,
          request.length === 0 ? undefined : request,
        );
        setNodes((previous) => ({...previous, [key]: tree}));
      } catch (error) {
        setNodes((previous) => ({
          ...previous,
          [key]: couldNotRead(request, error),
        }));
      }
    },
    // The reader, not `agent`: every streamed token produced a new `agent`, so this
    // callback — and the effect below that depends on it — was rebuilt per token.
    [agent.readTree],
  );

  const spaceId = active?.id;
  useEffect(() => {
    setPreview(undefined);
  }, [spaceId]);

  const openPreview = useCallback(
    async (sid: string, relativePath: string) => {
      setPreviewLoading(true);
      try {
        const res = await agent.readFilePreview(sid, relativePath);
        setPreview(res);
      } catch (error) {
        setPreview({
          path: relativePath,
          text: '',
          bytes: 0,
          truncated: false,
          problem: error instanceof Error ? error.message : String(error),
        });
      } finally {
        setPreviewLoading(false);
      }
    },
    [agent.readFilePreview],
  );
  useEffect(() => {
    if (spaceId === undefined) {
      return;
    }
    let cancelled = false;
    void (async () => {
      try {
        const tree = await agent.readTree(spaceId);
        if (!cancelled) {
          setNodes((previous) => ({...previous, [`${spaceId}:`]: tree}));
        }
      } catch (error) {
        if (!cancelled) {
          setNodes((previous) => ({
            ...previous,
            [`${spaceId}:`]: couldNotRead('', error),
          }));
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [agent.readTree, spaceId]);

  const toggle = useCallback(
    async (space: string, request: string) => {
      const key = `${space}:${request}`;
      const opening = open[key] !== true;
      setOpen((previous) => ({...previous, [key]: opening}));
      if (opening && nodes[key] === undefined) {
        await load(space, request).catch(() => undefined);
      }
    },
    [load, nodes, open],
  );

  /**
   * Reads every folder that is on screen again.
   *
   * Every open one, not just the root: the button is for a file another program
   * added, and it may be four levels down in a folder somebody is looking at. A
   * folder that has since gone answers with its own complaint rather than vanishing.
   */
  const refresh = useCallback(async () => {
    if (spaceId === undefined) {
      return;
    }
    setBusy(true);
    try {
      const wanted = Object.keys(nodes).filter((key) =>
        key.startsWith(`${spaceId}:`),
      );
      await Promise.all(
        (wanted.length === 0 ? [`${spaceId}:`] : wanted).map((key) =>
          load(spaceId, key.slice(spaceId.length + 1)),
        ),
      );
    } catch {
      // A folder that cannot be read answers with its problem; the pane stays.
    } finally {
      setBusy(false);
    }
  }, [load, nodes, spaceId]);

  return (
    <>
      <div className="pane-head">
        <h2>Files</h2>
        <button
          type="button"
          className={busy ? 'icon-button is-busy' : 'icon-button'}
          title="Read the folder again"
          aria-label="Refresh the files"
          disabled={spaceId === undefined}
          onClick={() => {
            void refresh();
          }}
        >
          <RefreshIcon />
        </button>
      </div>

      {active === undefined ? (
        <p className="empty">
          {agent.spaces.spaces.length === 0
            ? 'No folder chosen. Add one on the left, and every file tool is confined to it — a path that leaves it is refused rather than resolved.'
            : 'This conversation was started in a folder that is no longer in the list, so its file tools are off. Add that path again and the conversation finds it — a space is its folder, so the same path is the same space.'}
        </p>
      ) : (
        <>
          <p className="files-name">{active.name}</p>
          {active.problem === undefined ? null : (
            <p className="space-problem" style={indent(0)}>
              {active.problem}
            </p>
          )}
          <div className="files-tree">
            <Branch
              spaceId={active.id}
              spaceRoot={active.path}
              canonicalRoot={nodes[`${active.id}:`]?.path}
              request=""
              depth={0}
              nodes={nodes}
              open={open}
              onToggle={toggle}
              onSelectFile={(relPath) => {
                void openPreview(active.id, relPath);
              }}
            />
          </div>
          {preview !== undefined || previewLoading ? (
            <div
              className="file-preview"
              role="region"
              aria-label="File preview"
            >
              <div className="file-preview-head">
                <span className="file-preview-path" title={preview?.path ?? ''}>
                  {preview?.path ?? 'Loading…'}
                </span>
                <div className="file-preview-actions">
                  {preview !== undefined && onMentionFile !== undefined ? (
                    <button
                      type="button"
                      className="button-quiet"
                      onClick={() => {
                        onMentionFile(preview.path);
                      }}
                    >
                      Mention in chat
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className="button-quiet"
                    aria-label="Close file preview"
                    onClick={() => {
                      setPreview(undefined);
                    }}
                  >
                    Close
                  </button>
                </div>
              </div>
              {previewLoading ? (
                <p className="space-quiet">Reading file…</p>
              ) : preview?.problem !== undefined ? (
                <p className="space-problem">{preview.problem}</p>
              ) : preview?.binary === true ? (
                <p className="space-quiet">
                  Binary file ({String(preview.bytes)} bytes) — preview skipped.
                </p>
              ) : preview !== undefined ? (
                <>
                  <pre className="file-preview-body">
                    {preview.text || '(empty file)'}
                  </pre>
                  {preview.truncated ? (
                    <p className="space-quiet">
                      Showing first 16 KB of {String(preview.bytes)} bytes.
                    </p>
                  ) : null}
                </>
              ) : null}
            </div>
          ) : null}
        </>
      )}

      <div className="pane-foot files-path" title={active?.path ?? ''}>
        {active?.path ?? 'No folder'}
      </div>
    </>
  );
}

/**
 * One folder's rows, and the folders inside it.
 *
 * Recursive rather than flattened, because the depth is what tells a person which
 * part of a project they are looking at. `request` is the path that was asked for —
 * the empty string at the space's root — and each child's is the parent's real path
 * joined with its own name, so a row whose folder has moved is answered by the path
 * it was read from rather than by a name guessed here.
 */
function Branch({
  spaceId,
  spaceRoot,
  canonicalRoot,
  request,
  depth,
  nodes,
  open,
  onToggle,
  onSelectFile,
}: {
  spaceId: string;
  spaceRoot: string;
  canonicalRoot?: string;
  request: string;
  depth: number;
  nodes: Record<string, SpaceTree>;
  open: Record<string, boolean>;
  onToggle: (spaceId: string, request: string) => Promise<void>;
  onSelectFile: (relativePath: string) => void;
}) {
  const tree = nodes[`${spaceId}:${request}`];

  if (tree === undefined) {
    return (
      <p className="space-quiet" style={indent(depth)}>
        Reading…
      </p>
    );
  }
  if (tree.problem !== undefined) {
    return (
      <p className="space-problem" style={indent(depth)}>
        {tree.problem}
      </p>
    );
  }
  if (tree.entries.length === 0) {
    return (
      <p className="space-quiet" style={indent(depth)}>
        Empty.
      </p>
    );
  }

  return (
    <ul className="space-branch">
      {tree.entries.map((entry) => {
        const base = request.length === 0 ? tree.path : request;
        const child = joinChildPath(base, entry.name);
        const expanded = entry.dir && open[`${spaceId}:${child}`] === true;
        return (
          <li key={entry.name}>
            <div
              className={entry.dir ? 'space-leaf is-dir' : 'space-leaf'}
              style={indent(depth)}
              title={entry.link === true ? `${child} — a link` : child}
            >
              {entry.dir ? (
                <>
                  <button
                    type="button"
                    className="space-twisty"
                    aria-expanded={expanded}
                    aria-label={
                      expanded ? 'Fold this folder' : 'Open this folder'
                    }
                    onClick={() => {
                      void onToggle(spaceId, child);
                    }}
                  >
                    {expanded ? '▾' : '▸'}
                  </button>
                  <span className="space-leaf-name">{entry.name}</span>
                </>
              ) : (
                <>
                  <span className="space-twisty" aria-hidden="true">
                    ·
                  </span>
                  <button
                    type="button"
                    className="space-leaf-name space-leaf-button"
                    onClick={() => {
                      onSelectFile(
                        relativeSpacePath(child, spaceRoot, canonicalRoot),
                      );
                    }}
                  >
                    {entry.name}
                  </button>
                </>
              )}
            </div>
            {expanded ? (
              <Branch
                spaceId={spaceId}
                spaceRoot={spaceRoot}
                canonicalRoot={canonicalRoot}
                request={child}
                depth={depth + 1}
                nodes={nodes}
                open={open}
                onToggle={onToggle}
                onSelectFile={onSelectFile}
              />
            ) : null}
          </li>
        );
      })}
      {tree.more === undefined ? null : (
        <li className="space-quiet" style={indent(depth)}>
          …and {tree.more} more, not sent. A folder this size is easier to read
          from the transcript than from here.
        </li>
      )}
    </ul>
  );
}
