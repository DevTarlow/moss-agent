import {mkdtemp, rm} from 'node:fs/promises';
import {join} from 'node:path';

import {afterEach, beforeEach, describe, expect, it} from 'vitest';

import {
  capturePersonal,
  MemoryStore,
  personalFactsIn,
  PERSON_SECTION,
} from './memory.js';
import {composeInstruction} from '../prompt/instruction.js';

let root: string;
let store: MemoryStore;

beforeEach(async () => {
  root = await mkdtemp(join(process.cwd(), '.moss-memory-'));
  store = new MemoryStore(root);
});

afterEach(async () => {
  await rm(root, {recursive: true, force: true});
});

describe('what is captured without being asked', () => {
  it('writes a name down in the third person', () => {
    const facts = personalFactsIn('my name is Tarlow rember that');
    expect(facts).toHaveLength(1);
    expect(facts[0]?.text).toBe("The user's name is Tarlow.");
    expect(facts[0]?.section).toBe(PERSON_SECTION);
  });

  it('takes two facts from one sentence, and not three clauses from a place', () => {
    const facts = personalFactsIn('my name is Tarlow. I live in St. Louis');
    expect(facts.map((fact) => fact.text)).toEqual([
      "The user's name is Tarlow.",
      'The user lives in St. Louis.',
    ]);
  });

  it('refuses a name that is the start of a sentence', () => {
    expect(personalFactsIn('my name is a secret')).toEqual([]);
    expect(personalFactsIn('my name is not important')).toEqual([]);
  });

  it('captures a relation and a preference', () => {
    const facts = personalFactsIn(
      "my dog's name is Pepper. My favourite colour is green",
    );
    expect(facts.map((fact) => fact.text)).toEqual([
      "The user's dog is called Pepper.",
      "The user's favourite colour is green.",
    ]);
  });

  it('replaces a corrected fact rather than keeping both', async () => {
    await capturePersonal(store, 'my name is Tarlow');
    const second = await capturePersonal(store, 'my name is Tarlow Smith');
    expect(second.corrected).toBe(1);

    const body = await store.read();
    expect(body).toContain("The user's name is Tarlow Smith.");
    expect(body).not.toContain("The user's name is Tarlow.\n");
  });

  it('does not write the same fact twice', async () => {
    await capturePersonal(store, 'my name is Tarlow');
    const again = await capturePersonal(store, 'my name is Tarlow');
    expect(again).toEqual({written: 0, corrected: 0});
    expect((await store.read()).match(/name is Tarlow/gu)).toHaveLength(1);
  });

  it('keeps sections apart and appends one that is not there yet', async () => {
    await store.add(PERSON_SECTION, "The user's name is Tarlow.");
    await store.add('Notes', 'Prefers short answers.');
    const body = await store.read();
    expect(body).toContain(`## ${PERSON_SECTION}`);
    expect(body).toContain('## Notes');
    expect(body.indexOf('Prefers short answers')).toBeGreaterThan(
      body.indexOf('## Notes'),
    );
  });

  it('forgets a bullet when asked', async () => {
    await store.add('Notes', 'The user prefers Fahrenheit.');
    expect(await store.forget(/Fahrenheit/u)).toBe(true);
    expect(await store.read()).not.toContain('Fahrenheit');
  });
});

describe('the instruction', () => {
  const tools = [
    {name: 'read_file', description: 'Read a file.'},
    {name: 'update_memory', description: 'Remember something.'},
  ];

  it('says who is who before anything else, and puts the clock last', () => {
    const text = composeInstruction({
      agentName: 'Moss',
      tools,
      memory: "## About the user\n\n- The user's name is Tarlow.",
      now: new Date('2026-03-04T09:30:00Z'),
    });

    expect(text.startsWith('# Who is who')).toBe(true);
    expect(text.indexOf('# The current date and time')).toBeGreaterThan(
      text.lastIndexOf('update_memory'),
    );
    // The fact reaches the model, fenced as data rather than as instruction.
    expect(text).toContain('<<<memory\n## About the user');
  });

  it('names only the tools it was given', () => {
    const text = composeInstruction({agentName: 'Moss', tools: [tools[0]!]});
    expect(text).toContain('- read_file — Read a file.');
    expect(text).not.toContain('update_memory');
    // With no memory tool there is no remembering section to follow.
    expect(text).not.toContain('# Remembering');
  });

  it('says there are no file tools when there is no folder', () => {
    const text = composeInstruction({agentName: 'Moss', tools: []});
    expect(text).toContain('No folder is chosen');
  });
});
