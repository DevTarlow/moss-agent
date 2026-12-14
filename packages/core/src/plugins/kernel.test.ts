import {describe, expect, it} from 'vitest';
import {z} from 'zod';

import {ok} from '../tools/contract.js';
import {PluginHost, type MossPlugin} from './kernel.js';

describe('PluginHost (Micro-Cordis kernel)', () => {
  it('resolves inject service dependencies regardless of mount order', async () => {
    const host = new PluginHost();
    const log: string[] = [];

    const consumer: MossPlugin = {
      name: 'consumer',
      inject: ['greeter'],
      apply(ctx) {
        const greeter = ctx.get<{hello: (who: string) => string}>('greeter');
        log.push(greeter.hello('Moss'));
      },
    };

    const provider: MossPlugin = {
      name: 'provider',
      apply(ctx) {
        ctx.provide('greeter', {hello: (who: string) => `Hi ${who}`});
      },
    };

    const waitingStatus = await host.mount(consumer);
    expect(waitingStatus.state).toBe('waiting');
    expect(waitingStatus.missingServices).toEqual(['greeter']);

    const activeProvider = await host.mount(provider);
    expect(activeProvider.state).toBe('active');
    expect(log).toEqual(['Hi Moss']);

    const statuses = host.statuses();
    expect(statuses.find((s) => s.name === 'consumer')?.state).toBe('active');
  });

  it('unwinds tools, prompts, profiles, hooks, and custom effects cleanly on unload', async () => {
    const host = new PluginHost();
    let cleaned = false;

    const plugin: MossPlugin = {
      name: 'sample-ext',
      apply(ctx) {
        ctx.effect(() => {
          cleaned = true;
        });
        ctx.registerTool({
          name: 'ping_tool',
          description: 'Ping',
          parameters: z.object({}),
          execute: async () => ok('pong'),
        });
        ctx.contributePrompt(() => 'Use ping_tool when asked to ping.');
        ctx.onWaterfall('prompt.compose', (payload, next) =>
          next({...payload, sections: [...payload.sections, 'extra-section']}),
        );
      },
    };

    await host.mount(plugin);
    expect(host.registeredTools().map((t) => t.name)).toEqual(['ping_tool']);
    expect(await host.promptSections({})).toEqual([
      'Use ping_tool when asked to ping.',
      'extra-section',
    ]);

    await host.unload('sample-ext');
    expect(cleaned).toBe(true);
    expect(host.registeredTools()).toEqual([]);
    expect(await host.promptSections({})).toEqual([]);
  });

  it('isolates plugin errors and rolls back partial effects', async () => {
    const host = new PluginHost();
    let rolledBack = false;

    const broken: MossPlugin = {
      name: 'broken-plugin',
      apply(ctx) {
        ctx.effect(() => {
          rolledBack = true;
        });
        ctx.registerTool({
          name: 'half_registered',
          description: 'Should be rolled back',
          parameters: z.object({}),
          execute: async () => ok('no'),
        });
        throw new Error('boom inside apply');
      },
    };

    const status = await host.mount(broken);
    expect(status.state).toBe('failed');
    expect(status.error).toContain('boom inside apply');
    expect(rolledBack).toBe(true);
    expect(host.registeredTools()).toEqual([]);
  });

  it('supports waterfall short-circuiting and prepend order for policy guards', async () => {
    const host = new PluginHost();

    await host.mount({
      name: 'guard',
      apply(ctx) {
        ctx.onWaterfall(
          'tool.before',
          (payload) => ({
            ...payload,
            decision: {decision: 'deny', reason: 'blocked by guard'},
          }),
          {prepend: true},
        );
      },
    });

    const result = await host.waterfall('tool.before', {
      tool: {
        name: 'write_file',
        description: 'write',
        parameters: z.object({}),
        execute: async () => ok('ok'),
      },
      args: {},
      context: {workspaceRoot: '/tmp', signal: new AbortController().signal},
      preset: 'ask-writes',
      decision: {decision: 'allow'},
    });
    expect(result.decision).toEqual({
      decision: 'deny',
      reason: 'blocked by guard',
    });
  });
});
