/**
 * The calls that create, rename and delete conversations.
 *
 * The shapes the main process checks every inbound call against, tested where
 * the parsing happens rather than through a window: a blank title is refused
 * here rather than written, and a call that names no conversation cannot reach
 * the store.
 */
import {describe, expect, it} from 'vitest';

import {
  agentCallSchemas,
  agentProfileSchema,
} from './index.js';

describe('the profile schema', () => {
  it('does not carry folders any more', () => {
    // A file from before folders were install-wide parses, and the fields it
    // used to hold are dropped rather than reaching the renderer as profile
    // fields it might act on.
    const parsed = agentProfileSchema.parse({
      id: 'agent',
      name: 'Agent',
      identity: 'You are an agent.',
      workspaces: [{id: 'ws', name: 'project', path: '/home/someone/project'}],
      activeWorkspaceId: 'ws',
      enabledTools: [],
      enabledSkills: [],
    });
    expect(parsed).toEqual({
      id: 'agent',
      name: 'Agent',
      identity: 'You are an agent.',
      enabledTools: [],
      enabledSkills: [],
    });
  });

  /*
   * `persona` is optional on purpose, and this is the test that keeps it so:
   * `ProfileStore.parseFile` skips a profile that fails this schema, and a file
   * whose every profile was skipped is quarantined and replaced with a fresh one.
   * A required field here would lose every existing agent on upgrade.
   */
  it('reads a profile written before Persona existed', () => {
    const parsed = agentProfileSchema.safeParse({
      id: 'agent',
      name: 'Agent',
      identity: 'You are an agent.',
      enabledTools: [],
      enabledSkills: [],
    });
    expect(parsed.success).toBe(true);
    expect(parsed.success ? parsed.data.persona : 'unparsed').toBeUndefined();
  });

  it('carries the Persona the person wrote', () => {
    const parsed = agentProfileSchema.parse({
      id: 'agent',
      name: 'Agent',
      identity: 'You are an agent.',
      persona: 'Dry and precise. Call me Tarlow.',
      enabledTools: [],
      enabledSkills: [],
    });
    expect(parsed.persona).toBe('Dry and precise. Call me Tarlow.');
  });

  /*
   * The old field is still readable because existing files have it and the store
   * adopts it on the way in. This build does not write it; keeping it on the
   * schema is what lets an upgrade read the words instead of quarantining the
   * roster.
   */
  it('still reads the old preferences field', () => {
    const parsed = agentProfileSchema.parse({
      id: 'agent',
      name: 'Agent',
      identity: 'You are an agent.',
      preferences: 'Call me Tarlow. Skip the emoji.',
      enabledTools: [],
      enabledSkills: [],
    });
    expect(parsed.preferences).toBe('Call me Tarlow. Skip the emoji.');
  });

  it('lets a patch clear Persona with an empty string', () => {
    const parsed = agentCallSchemas['profiles.update'].parse({
      patch: {persona: ''},
    });
    // Not `undefined`: "clear it" and "say nothing about it" are different
    // requests, and the store tells them apart by exactly this.
    expect(parsed.patch.persona).toBe('');
  });

});

describe('the conversation calls', () => {
  it('starts a conversation in the app folder, with no folder named', () => {
    const parsed = agentCallSchemas['sessions.create'].parse({profileId: 'p'});
    expect(parsed.profileId).toBe('p');
    /*
     * A window from before this build sent a `spaceId`; the schema strips the
     * unknown field rather than refusing the call, because there is one folder
     * and the id no longer decides anything.
     */
    expect(
      agentCallSchemas['sessions.create'].safeParse({
        profileId: 'p',
        spaceId: 'ws-website',
      }).success,
    ).toBe(true);
  });

  it('trims a new title and refuses a blank one', () => {
    const parsed = agentCallSchemas['sessions.rename'].parse({
      profileId: 'p',
      sessionId: 's',
      title: '  Release prep  ',
    });
    expect(parsed.title).toBe('Release prep');
    expect(
      agentCallSchemas['sessions.rename'].safeParse({
        profileId: 'p',
        sessionId: 's',
        title: '   ',
      }).success,
    ).toBe(false);
  });

  it('names the conversation to delete', () => {
    expect(
      agentCallSchemas['sessions.delete'].safeParse({
        profileId: 'p',
        sessionId: 's',
      }).success,
    ).toBe(true);
    expect(
      agentCallSchemas['sessions.delete'].safeParse({profileId: 'p'}).success,
    ).toBe(false);
  });

  it('names the conversation a command acts on', () => {
    expect(
      agentCallSchemas['sessions.compact'].safeParse({
        profileId: 'p',
        sessionId: 's',
      }).success,
    ).toBe(true);
    // No text: a command is not something the user said, and a body would be one
    // more field the window has to fill in for nothing.
    expect(
      agentCallSchemas['sessions.compact'].safeParse({profileId: 'p'}).success,
    ).toBe(false);
  });
});
