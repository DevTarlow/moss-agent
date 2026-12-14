/**
 * First-party `plugin-team`: specialist bot collaboration & Main Bot coordination.
 *
 * Dogfoods the exact Micro-Cordis `MossPlugin` API (`inject`, `registerTool`,
 * `contributePrompt`, reversible `effect()` teardown) so third-party plugins have
 * complete parity with built-in capabilities.
 */
import {z} from 'zod';

import {DEFAULT_BOT_ID, type BotAccentColor} from '../../bots/presets.js';
import type {BotStore} from '../../bots/store.js';
import type {TeamOrchestrator} from '../../team/orchestrator.js';
import {failed, ok} from '../../tools/contract.js';
import {proposeSkillTool} from '../../tools/skill-capture.js';
import type {MossPlugin} from '../kernel.js';
import type {PermissionPreset} from '../policy.js';

export const TEAM_PLUGIN_NAME = 'plugin-team';

export const teamPlugin: MossPlugin = {
  name: TEAM_PLUGIN_NAME,
  version: '1.0.0',
  description:
    'Enables specialist bot delegation (`delegate_work`), silent teammate notes (`note_bot`), and Main Bot team setup (`propose_bot`, `propose_room`).',
  inject: ['bots', 'team'],

  apply(ctx) {
    const bots = ctx.get<BotStore>('bots');
    const team = ctx.get<TeamOrchestrator>('team');

    ctx.registerTool({
      name: 'delegate_work',
      description:
        'Hand a focused sub-task to another specialist Bot on your team and receive its result. ' +
        'Name the specialist by `botId`, state the exact goal and any files to inspect, and avoid ' +
        'delegating trivial one-step lookups you can do yourself.',
      parameters: z.object({
        botId: z.string().min(1).describe('The target specialist bot id (from your teammates list).'),
        task: z.string().min(1).max(2000).describe('Clear, scoped task for the specialist to complete.'),
        context: z
          .string()
          .max(2000)
          .optional()
          .describe('Optional concise background or file paths the specialist needs.'),
      }),
      execute: async (args, context) => {
        const fromBotId = context.botId ?? DEFAULT_BOT_ID;
        const toBotId = typeof args.botId === 'string' ? args.botId.trim() : '';
        const task = typeof args.task === 'string' ? args.task.trim() : '';
        const extra = typeof args.context === 'string' ? args.context : undefined;
        if (toBotId.length === 0 || task.length === 0) {
          return failed('delegate_work needs both botId and task.');
        }
        const parentSessionId = context.sessionId ?? '';
        if (parentSessionId.length === 0) {
          return failed('Delegation requires an active conversation session.');
        }
        const res = await team.delegateWork({
          fromBotId,
          toBotId,
          task,
          ...(extra === undefined ? {} : {context: extra}),
          parentSessionId,
          parentCallId: `del_${Date.now().toString(36)}`,
          ...(context.spaceId === undefined ? {} : {spaceId: context.spaceId}),
          signal: context.signal,
        });
        return res.ok ? ok(res.reply) : failed(res.reply);
      },
    });

    ctx.registerTool({
      name: 'note_bot',
      description:
        'Leave a short, silent note for another Bot without starting a turn immediately. ' +
        'The note will appear in that Bot’s instructions the next time it runs.',
      parameters: z.object({
        botId: z.string().min(1).describe('The recipient bot id.'),
        note: z.string().min(1).max(400).describe('One concise note for your teammate.'),
      }),
      execute: async (args, context) => {
        const fromBotId = context.botId ?? DEFAULT_BOT_ID;
        const toBotId = typeof args.botId === 'string' ? args.botId.trim() : '';
        const note = typeof args.note === 'string' ? args.note.trim() : '';
        if (toBotId.length === 0 || note.length === 0) {
          return failed('note_bot needs both botId and note.');
        }
        const recipient = await bots.get(toBotId);
        if (recipient === undefined) {
          return failed(`There is no bot with id "${toBotId}".`);
        }
        const sender = await bots.get(fromBotId);
        await team.inbox.leaveNote(toBotId, {
          fromBotId,
          fromName: sender?.name ?? fromBotId,
          note,
          at: new Date().toISOString(),
        });
        return ok(`Left a note for ${recipient.name}.`);
      },
    });

    ctx.registerTool({
      name: 'propose_bot',
      description:
        'Main Bot only: propose creating a new specialist Bot for the user. ' +
        'Always pauses for user approval showing the name, role, permissions, and instructions.',
      parameters: z.object({
        name: z.string().min(1).max(48).describe('Display name for the new specialist bot.'),
        role: z.string().min(1).max(80).describe('Short role subtitle, e.g. "Python Reviewer".'),
        instructions: z.string().min(1).max(2000).describe('Focused instructions for this specialist.'),
        permissionPreset: z
          .enum(['read-only', 'ask-writes', 'workspace-auto'])
          .optional()
          .describe('Defaults to ask-writes; read-only for reviewers/researchers.'),
        color: z
          .enum(['moss', 'sky', 'amber', 'rose', 'violet', 'teal'])
          .optional(),
      }),
      needsApproval: () => true,
      execute: async (args, context) => {
        const caller = await bots.get(context.botId ?? DEFAULT_BOT_ID);
        if (caller?.isMain !== true) {
          return failed('Only a Main Bot can create new specialist bots.');
        }
        const created = await bots.create({
          name: String(args.name ?? ''),
          role: String(args.role ?? ''),
          instructions: String(args.instructions ?? ''),
          permissionPreset:
            (args.permissionPreset as PermissionPreset | undefined) ??
            'ask-writes',
          ...(typeof args.color === 'string'
            ? {avatar: {color: args.color as BotAccentColor}}
            : {}),
          ...(context.spaceId === undefined
            ? {}
            : {defaultSpaceId: context.spaceId}),
          enabledPlugins: [TEAM_PLUGIN_NAME],
        });
        return ok(
          `Created specialist bot "${created.name}" (id: ${created.id}, permissions: ${created.permissionPreset}).`,
        );
      },
    });

    ctx.registerTool({
      name: 'propose_room',
      description:
        'Main Bot only: propose creating a shared Team Room (group chat) where multiple bots ' +
        'collaborate in the current Space. Always asks the user for approval first.',
      parameters: z.object({
        name: z.string().min(1).max(80).describe('Name for the Team Room.'),
        memberBotIds: z
          .array(z.string().min(1))
          .min(2)
          .describe('At least two bot ids to include in the room.'),
        leadBotId: z
          .string()
          .optional()
          .describe('Which bot answers by default when no @mention is used.'),
      }),
      needsApproval: () => true,
      execute: async (args, context) => {
        const caller = await bots.get(context.botId ?? DEFAULT_BOT_ID);
        if (caller?.isMain !== true) {
          return failed('Only a Main Bot can create Team Rooms.');
        }
        const memberBotIds = Array.isArray(args.memberBotIds)
          ? args.memberBotIds.filter((x): x is string => typeof x === 'string')
          : [];
        const room = await team.createRoom({
          name: String(args.name ?? ''),
          memberBotIds,
          ...(typeof args.leadBotId === 'string'
            ? {leadBotId: args.leadBotId}
            : {}),
          ...(context.spaceId === undefined ? {} : {spaceId: context.spaceId}),
        });
        return ok(
          `Created Team Room "${room.title}" (session: ${room.sessionId}) with ${room.memberBotIds.join(', ')}.`,
        );
      },
    });

    ctx.registerTool(proposeSkillTool);

    ctx.contributePrompt(async ({botId}) => {
      const currentId = botId ?? DEFAULT_BOT_ID;
      const all = await bots.list();
      const teammates = all.filter(
        (b) => b.id !== currentId && b.archived !== true,
      );
      const notes = await team.inbox.drain(currentId);
      const blocks: string[] = [];

      if (teammates.length > 0) {
        blocks.push(
          [
            '## Teammate bots you can collaborate with',
            'Use `delegate_work` for scoped specialist work or `note_bot` for a quiet heads-up:',
            ...teammates.map(
              (b) =>
                `- \`${b.id}\` (${b.name})${b.role.length > 0 ? ` — ${b.role}` : ''} [${b.permissionPreset}]`,
            ),
          ].join('\n'),
        );
      }

      if (notes.length > 0) {
        blocks.push(
          [
            '## Notes left for you by teammates',
            ...notes.map((n) => `- From ${n.fromName}: ${n.note}`),
          ].join('\n'),
        );
      }

      return blocks.length === 0 ? undefined : blocks.join('\n\n');
    });
  },
};
