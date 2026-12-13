import {describe, expect, it} from 'vitest';

import {composeInstruction} from './instruction.js';
import type {PromptTool} from './instruction.js';

const named = (name: string): PromptTool => ({
  name,
  description: `${name} does its thing.`,
});

const promptFor = (names: readonly string[]): string =>
  composeInstruction({
    agentName: 'Moss',
    workspaceRoot: '/space',
    tools: names.map(named),
  });

describe('what the prompt says about changing a file', () => {
  it('names edit_file rather than a whole-file write when the turn has both', () => {
    /*
     * The failure this prevents is a model that re-emits a 100 KB file to change one
     * line: it costs the file's tokens a second time and drifts while it does. The
     * whole-file sentence stays, narrowed to what a whole write is actually for.
     */
    const text = promptFor(['read_file', 'edit_file', 'write_file']);
    expect(text).toContain('call `edit_file` with the smallest piece of text');
    expect(text).toContain('To create a file, or to replace a short one outright');
    expect(text).not.toContain('call `write_file` with the complete new text');
  });

  it('keeps the whole-file sentence when edit_file was not granted', () => {
    // A rule naming a tool the turn was not given is a call the model cannot make.
    const text = promptFor(['read_file', 'write_file']);
    expect(text).toContain('call `write_file` with the complete new text');
    expect(text).not.toContain('`edit_file` with the smallest piece of text');
  });

  it('tells the model not to read the same beginning twice', () => {
    expect(promptFor(['read_file'])).toContain(
      'never read the same beginning twice',
    );
  });
});
