/**
 * External channel adapter seam (`ctx.registerChannel`).
 *
 * Core ships zero chat-platform SDKs or network daemons. Instead, messaging bridges
 * (like Discord, Telegram, or Slack) mount as optional plugins through this tiny
 * contract, inherit a Bot's Space and permission preset, and enforce deny-by-default
 * sender pairing so unapproved external users can never reach your local machine.
 */

export interface ChannelBinding {
  id: string;
  /** Adapter type, e.g. 'discord'. */
  channelType: string;
  targetKind: 'bot' | 'room';
  targetId: string;
  spaceId?: string;
  /**
   * Explicit allowlist of external user IDs paired by the person.
   * Empty means deny all — never open by default.
   */
  allowedSenderIds: string[];
  /** Optional restriction to specific channel/DM/thread IDs. */
  allowedChannelIds?: string[];
}

export interface ChannelInboundMessage {
  channelId: string;
  senderId: string;
  senderName?: string;
  text: string;
  messageId?: string;
}

export interface ChannelDispatchResult {
  handled: boolean;
  reason?: string;
  sessionId?: string;
  replyText?: string;
  waitingForApproval?: boolean;
}

export interface ChannelRuntime {
  bindingsFor(channelType: string): ChannelBinding[];
  dispatchInbound(
    bindingId: string,
    message: ChannelInboundMessage,
  ): Promise<ChannelDispatchResult>;
}

/** The live connection state a bridge adapter can report to the UI. */
export interface ChannelAdapterStatus {
  state:
    | 'starting'
    | 'connecting'
    | 'connected'
    | 'reconnecting'
    | 'stopped'
    | 'error';
  /** Consecutive reconnect attempts while not connected. */
  attempts?: number;
  /** Why it last dropped or failed, for the Settings row. */
  lastError?: string;
}

export interface ChannelAdapter {
  readonly type: string;
  readonly label: string;
  /**
   * Starts listening (e.g. opens a Gateway WebSocket) and returns a teardown
   * function invoked automatically when the plugin unloads or disables.
   */
  start(runtime: ChannelRuntime): Promise<() => Promise<void> | void>;
  /** Optional live state, exposed through `channels.list` so Settings can show it. */
  status?(): ChannelAdapterStatus;
}

export interface ChannelAdapterInfo {
  type: string;
  label: string;
  pluginName: string;
  running: boolean;
  status?: ChannelAdapterStatus;
}

export type InboundHandler = (
  binding: ChannelBinding,
  message: ChannelInboundMessage,
) => Promise<ChannelDispatchResult>;

/** Deny-by-default pairing check for inbound external messages. */
export function isSenderAllowed(
  binding: ChannelBinding,
  senderId: string,
  channelId?: string,
): boolean {
  if (binding.allowedSenderIds.length === 0) {
    return false;
  }
  if (!binding.allowedSenderIds.includes(senderId)) {
    return false;
  }
  if (
    binding.allowedChannelIds !== undefined &&
    binding.allowedChannelIds.length > 0 &&
    (channelId === undefined || !binding.allowedChannelIds.includes(channelId))
  ) {
    return false;
  }
  return true;
}

export class ChannelRegistry {
  private readonly adapters = new Map<
    string,
    {adapter: ChannelAdapter; pluginName: string; stop?: () => Promise<void> | void}
  >();
  private bindings: ChannelBinding[] = [];
  private handler?: InboundHandler;

  setHandler(handler: InboundHandler): void {
    this.handler = handler;
  }

  setBindings(bindings: readonly ChannelBinding[]): void {
    this.bindings = [...bindings];
  }

  bindingsFor(channelType: string): ChannelBinding[] {
    return this.bindings.filter((b) => b.channelType === channelType);
  }

  listAdapters(): ChannelAdapterInfo[] {
    return [...this.adapters.values()].map((entry) => {
      let status: ChannelAdapterStatus | undefined;
      if (entry.adapter.status !== undefined) {
        try {
          status = entry.adapter.status();
        } catch {
          status = {state: 'error', lastError: 'Adapter status failed.'};
        }
      }
      return {
        type: entry.adapter.type,
        label: entry.adapter.label,
        pluginName: entry.pluginName,
        running: entry.stop !== undefined,
        ...(status === undefined ? {} : {status}),
      };
    });
  }

  register(pluginName: string, adapter: ChannelAdapter): () => Promise<void> {
    if (this.adapters.has(adapter.type)) {
      throw new Error(`Channel adapter "${adapter.type}" is already registered.`);
    }
    this.adapters.set(adapter.type, {adapter, pluginName});
    return async () => {
      await this.stopAdapter(adapter.type);
      this.adapters.delete(adapter.type);
    };
  }

  async startAdapter(type: string): Promise<void> {
    const entry = this.adapters.get(type);
    if (entry === undefined || entry.stop !== undefined) {
      return;
    }
    const runtime: ChannelRuntime = {
      bindingsFor: (channelType) => this.bindingsFor(channelType),
      dispatchInbound: (bindingId, message) =>
        this.dispatchInbound(bindingId, message),
    };
    entry.stop = await entry.adapter.start(runtime);
  }

  async stopAdapter(type: string): Promise<void> {
    const entry = this.adapters.get(type);
    if (entry?.stop === undefined) {
      return;
    }
    const stop = entry.stop;
    entry.stop = undefined;
    await stop();
  }

  async dispatchInbound(
    bindingId: string,
    message: ChannelInboundMessage,
  ): Promise<ChannelDispatchResult> {
    const binding = this.bindings.find((b) => b.id === bindingId);
    if (binding === undefined) {
      return {handled: false, reason: 'Unknown channel binding.'};
    }
    if (!isSenderAllowed(binding, message.senderId, message.channelId)) {
      return {handled: false, reason: 'Sender is not paired for this binding.'};
    }
    if (this.handler === undefined) {
      return {handled: false, reason: 'No channel inbound handler is attached.'};
    }
    return this.handler(binding, message);
  }
}
