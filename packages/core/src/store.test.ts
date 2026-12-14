import {mkdtemp, readdir, readFile, rm, writeFile} from 'node:fs/promises';
import {join} from 'node:path';

import {afterEach, beforeEach, describe, expect, it} from 'vitest';

import {FileSessionStore, SessionLogError} from './store.js';

let root: string;
let store: FileSessionStore;

beforeEach(async () => {
  root = await mkdtemp(join(process.cwd(), '.moss-store-'));
  store = new FileSessionStore(root);
});

afterEach(async () => {
  await rm(root, {recursive: true, force: true});
});

/** A conversation id of the shape the generator makes, since a filename is validated. */
function idFor(index: number): string {
  return `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`;
}

const at = '2024-01-01T00:00:00.000Z';

/** A conversation with a title and one message, written the way a turn writes it. */
async function conversation(sessionId: string, title: string): Promise<void> {
  await store.append(sessionId, [
    {id: `${sessionId}-1`, sessionId, at, type: 'session.created', title},
    {
      id: `${sessionId}-2`,
      sessionId,
      at,
      turnId: 'turn',
      type: 'user.message',
      text: title,
    },
  ]);
}

describe('the conversation files', () => {
  it('keeps the created title when nothing renamed it', async () => {
    await conversation(idFor(1), 'Say hello');
    const listed = await store.list();
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({
      title: 'Say hello',
      archived: false,
      messageCount: 1,
    });
  });

  /*
   * A rename is appended, never a rewrite.
   *
   * The first line still holds the message that started the conversation, and the name
   * is the newest `session.renamed` — which is why the file can be appended to for the
   * rest of its life. A build that rewrote line one would be a build that could lose a
   * card raised before a compaction.
   */
  it('takes a rename as the newest fact and leaves the created line alone', async () => {
    const sessionId = idFor(2);
    await conversation(sessionId, 'Say hello');
    await store.rename(sessionId, 'A better name');
    await store.rename(sessionId, 'The best name');

    const listed = await store.list();
    expect(listed[0]?.title).toBe('The best name');
    const events = await store.read(sessionId);
    expect(events[0]).toMatchObject({type: 'session.created', title: 'Say hello'});
    expect(events.filter((event) => event.type === 'session.renamed')).toHaveLength(2);
  });

  it('archives and puts back, without losing the file', async () => {
    const sessionId = idFor(3);
    await conversation(sessionId, 'Say hello');
    await store.archive(sessionId, true);
    expect((await store.list())[0]?.archived).toBe(true);

    await store.archive(sessionId, false);
    const listed = await store.list();
    expect(listed[0]?.archived).toBe(false);
    expect(listed[0]?.title).toBe('Say hello');
  });

  it('deletes the file, and deleting it twice is not an error', async () => {
    const sessionId = idFor(4);
    await conversation(sessionId, 'Say hello');
    expect(await readdir(root)).toHaveLength(1);

    await store.remove(sessionId);
    expect(await readdir(root)).toHaveLength(0);
    await expect(store.remove(sessionId)).resolves.toBeUndefined();
  });

  /*
   * A damaged conversation is listed with its line number rather than skipped.
   *
   * Skipping it made the report unreachable: the sentence that names the line is what
   * opening the conversation answers with, and a conversation that is not in the list
   * cannot be opened.
   */
  it('lists a damaged conversation instead of leaving a hole where it was', async () => {
    const sessionId = idFor(5);
    await store.append(sessionId, [
      {id: 'a', sessionId, at, type: 'session.created', title: 'Broken'},
    ]);
    await writeFile(
      join(root, `${sessionId}.jsonl`),
      `{"type":"session.created","id":"a","sessionId":"${sessionId}","at":"${at}","title":"Broken"}\n{not json}\n`,
      'utf8',
    );

    const listed = await store.list();
    expect(listed).toHaveLength(1);
    expect(listed[0]?.title).toBe('Damaged conversation');
    expect(listed[0]?.problem).toContain('line 2');
    // And opening it is what turns that into a sentence the person can act on.
    await expect(store.read(sessionId)).rejects.toBeInstanceOf(SessionLogError);
  });

  /*
   * The two signals a row needs and a file can answer: is a card waiting, and did the
   * newest turn die. Both are read from the log the rail already reads.
   */
  it('counts the calls waiting for an answer, and only in the newest turn', async () => {
    const sessionId = idFor(7);
    await store.append(sessionId, [
      {id: 'a', sessionId, at, type: 'session.created', title: 'Parked'},
      {id: 'b', sessionId, at, turnId: 't1', type: 'user.message', text: 'go'},
      {id: 'c', sessionId, at, turnId: 't1', type: 'turn.started', agentName: 'Moss'},
      {
        id: 'd',
        sessionId,
        at,
        turnId: 't1',
        type: 'approval.requested',
        callId: 'call_1',
        tool: 'delete_file',
        args: {},
      },
    ]);
    expect((await store.list())[0]?.waiting).toBe(1);

    await store.append(sessionId, [
      {
        id: 'e',
        sessionId,
        at,
        turnId: 't1',
        type: 'approval.decided',
        callId: 'call_1',
        confirmed: true,
      },
      {
        id: 'f',
        sessionId,
        at,
        turnId: 't1',
        type: 'tool.result',
        callId: 'call_1',
        tool: 'delete_file',
        ok: true,
        result: 'Deleted.',
      },
      {id: 'g', sessionId, at, turnId: 't1', type: 'turn.completed'},
    ]);
    const listed = await store.list();
    expect(listed[0]?.waiting).toBe(0);
    expect(listed[0]?.lastTurn).toBeUndefined();
  });

  it('marks the newest turn when it ended badly, and drops the mark after a good one', async () => {
    const sessionId = idFor(8);
    await conversation(sessionId, 'Say hello');
    await store.append(sessionId, [
      {
        id: 'a',
        sessionId,
        at,
        turnId: 't1',
        type: 'turn.failed',
        message: 'The model returned no reply.',
      },
    ]);
    expect((await store.list())[0]?.lastTurn).toBe('failed');

    await store.append(sessionId, [
      {id: 'b', sessionId, at, turnId: 't2', type: 'turn.completed'},
    ]);
    // The answer is about the end of the conversation, not its history.
    expect((await store.list())[0]?.lastTurn).toBeUndefined();
  });

  /*
   * The memo is keyed by the file, not by a promise that nothing changed.
   *
   * `list()` runs on every turn start, approval and compaction, and re-reading every
   * conversation each time is megabytes of JSON per message on a full install. The cache
   * is invalidated by mtime and size, so a file written by another program — which is what
   * this test does — is still read.
   */
  it('answers from the last read until the file itself changes', async () => {
    const sessionId = idFor(9);
    await conversation(sessionId, 'Say hello');
    expect((await store.list())[0]?.messageCount).toBe(1);

    const file = store.filePath(sessionId);
    const body = await readFile(file, 'utf8');
    await writeFile(
      file,
      `${body}${JSON.stringify({
        id: 'later',
        sessionId,
        at,
        turnId: 't2',
        type: 'user.message',
        text: 'and another thing',
      })}\n`,
      'utf8',
    );
    expect((await store.list())[0]?.messageCount).toBe(2);
  });

  it('names the file a conversation lives in, for the sentence that deletes it', async () => {
    const sessionId = idFor(6);
    await conversation(sessionId, 'Say hello');
    expect(store.filePath(sessionId)).toBe(join(root, `${sessionId}.jsonl`));
    const body = await readFile(store.filePath(sessionId), 'utf8');
    expect(body.endsWith('\n')).toBe(true);
  });

  it('searches conversation titles and message bodies and returns snippets', async () => {
    const s1 = idFor(11);
    const s2 = idFor(12);
    await conversation(s1, 'Discuss quantum widgets');
    await store.append(s1, [
      {
        id: 'm2',
        sessionId: s1,
        at,
        turnId: 't1',
        type: 'assistant.message',
        author: 'Moss',
        text: 'The calibration factor is 42.5 megahertz.',
      },
    ]);
    await conversation(s2, 'Grocery list');

    const hits = await store.search('megahertz');
    expect(hits).toHaveLength(1);
    expect(hits[0]?.sessionId).toBe(s1);
    expect(hits[0]?.snippet).toContain('42.5 megahertz');

    const titleHits = await store.search('grocery');
    expect(titleHits).toHaveLength(1);
    expect(titleHits[0]?.sessionId).toBe(s2);
  });
});
