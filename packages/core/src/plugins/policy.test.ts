import {describe, expect, it} from 'vitest';

import {
  ALL_TOOLS,
  deleteFileTool,
  editFileTool,
  readFileTool,
  writeFileTool,
} from '../tools/core-tools.js';
import {evaluatePolicy, filterToolsForPolicy} from './policy.js';

const ctx = {workspaceRoot: '/tmp', signal: new AbortController().signal};

describe('Permission Policy Engine', () => {
  it('omits mutating tools under read-only preset', () => {
    const offered = filterToolsForPolicy(ALL_TOOLS, 'read-only').map(
      (t) => t.name,
    );
    expect(offered).toContain('read_file');
    expect(offered).toContain('search_files');
    expect(offered).not.toContain('write_file');
    expect(offered).not.toContain('edit_file');
    expect(offered).not.toContain('delete_file');
  });

  it('denies mutating calls in read-only preset even if invoked directly', () => {
    expect(
      evaluatePolicy({
        preset: 'read-only',
        tool: editFileTool,
        args: {path: 'a.txt', find: 'x', replace: 'y'},
        context: ctx,
        defaultNeedsApproval: true,
      }),
    ).toMatchObject({decision: 'deny'});

    expect(
      evaluatePolicy({
        preset: 'read-only',
        tool: readFileTool,
        args: {path: 'a.txt'},
        context: ctx,
        defaultNeedsApproval: false,
      }),
    ).toEqual({decision: 'allow'});
  });

  it('auto-allows workspace edits in workspace-auto while keeping delete_file gated', () => {
    expect(
      evaluatePolicy({
        preset: 'workspace-auto',
        tool: editFileTool,
        args: {},
        context: ctx,
        defaultNeedsApproval: true,
      }),
    ).toEqual({decision: 'allow'});

    expect(
      evaluatePolicy({
        preset: 'workspace-auto',
        tool: writeFileTool,
        args: {},
        context: ctx,
        defaultNeedsApproval: true,
      }),
    ).toEqual({decision: 'allow'});

    expect(
      evaluatePolicy({
        preset: 'workspace-auto',
        tool: deleteFileTool,
        args: {},
        context: ctx,
        defaultNeedsApproval: true,
      }),
    ).toEqual({decision: 'ask'});
  });
});
