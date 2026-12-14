import {describe, expect, it} from 'vitest';

import {isSenderAllowed, type ChannelBinding} from './channels.js';
import {PluginHost} from './kernel.js';

const BINDING: ChannelBinding = {
  id: 'bind-1',
  channelType: 'discord',
  targetKind: 'bot',
  targetId: 'moss',
  allowedSenderIds: ['user-42'],
  allowedChannelIds: ['chan-9'],
};

describe('ChannelRegistry & ChannelAdapter seam', () => {
  it('denies all senders when allowlist is empty and enforces paired sender/channel ids', () => {
    expect(
      isSenderAllowed({...BINDING, allowedSenderIds: []}, 'user-42', 'chan-9'),
    ).toBe(false);
    expect(isSenderAllowed(BINDING, 'stranger', 'chan-9')).toBe(false);
    expect(isSenderAllowed(BINDING, 'user-42', 'wrong-chan')).toBe(false);
    expect(isSenderAllowed(BINDING, 'user-42', 'chan-9')).toBe(true);
  });

  it('mounts via ctx.registerChannel, dispatches paired messages, and disconnects on unload', async () => {
    const host = new PluginHost();
    let stopped = false;
    const received: string[] = [];

    host.channels.setBindings([BINDING]);
    host.channels.setHandler(async (_binding, msg) => {
      received.push(msg.text);
      return {handled: true, replyText: `echo: ${msg.text}`};
    });

    await host.mount({
      name: 'mock-discord',
      apply(ctx) {
        ctx.registerChannel({
          type: 'discord',
          label: 'Discord',
          async start() {
            return () => {
              stopped = true;
            };
          },
        });
      },
    });

    await host.channels.startAdapter('discord');
    expect(host.channels.listAdapters()).toEqual([
      {
        type: 'discord',
        label: 'Discord',
        pluginName: 'mock-discord',
        running: true,
      },
    ]);

    const denied = await host.channels.dispatchInbound('bind-1', {
      channelId: 'chan-9',
      senderId: 'unpaired',
      text: 'hi',
    });
    expect(denied.handled).toBe(false);

    const okRes = await host.channels.dispatchInbound('bind-1', {
      channelId: 'chan-9',
      senderId: 'user-42',
      text: 'hello bot',
    });
    expect(okRes).toEqual({handled: true, replyText: 'echo: hello bot'});
    expect(received).toEqual(['hello bot']);

    await host.unload('mock-discord');
    expect(stopped).toBe(true);
    expect(host.channels.listAdapters()).toEqual([]);
  });
});
