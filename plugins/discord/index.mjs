/**
 * The Discord example plugin.
 *
 * It is deliberately one small file: two tools, the Discord REST calls they
 * need, and a sentence for every way the call can fail. The app runs it as a
 * child process and speaks JSON-RPC to it; nothing here imports the app.
 *
 * The bot token is a password. It arrives in `initialize.secrets`, lives in
 * this process, and is sent only in the `Authorization` header to
 * `discord.com`. It is never logged.
 */
import {definePlugin, serve} from '@marimo/plugin-sdk';

const API = 'https://discord.com/api/v10';
const REQUEST_TIMEOUT_MS = 15_000;
const MAX_MESSAGE_LENGTH = 2_000;
const MAX_READ = 100;
const DEFAULT_READ = 10;

const plugin = definePlugin({
  tools: {
    send_message: {
      description:
        'Send a message to a Discord channel. Give the channel id and the text. The channel id can be left out when a default channel is set in Settings.',
      run: async (args, context) => {
        const token = tokenOf(context);
        if (token === undefined) {
          return missingToken();
        }
        const channel = channelOf(args, context);
        if (channel.ok === false) {
          return channel;
        }
        const text = typeof args.text === 'string' ? args.text : '';
        if (text.trim().length === 0) {
          return failure('Give the message some text.');
        }
        if (text.length > MAX_MESSAGE_LENGTH) {
          return failure(
            `A Discord message is at most ${MAX_MESSAGE_LENGTH} characters; this one is ${text.length}.`,
          );
        }

        const answer = await discord(
          token,
          `/channels/${channel.content}/messages`,
          {method: 'POST', body: JSON.stringify({content: text})},
        );
        if (!answer.ok) {
          return failure(`The message was not sent. ${answer.reason}`);
        }
        const id =
          answer.body !== null &&
          typeof answer.body === 'object' &&
          typeof answer.body.id === 'string'
            ? answer.body.id
            : undefined;
        return success(
          `Sent the message to channel ${channel.content}${id === undefined ? '' : ` as message ${id}`}.`,
        );
      },
    },

    read_messages: {
      description:
        'Read the most recent messages in a Discord channel, oldest first. Give the channel id and how many to read. The channel id can be left out when a default channel is set in Settings.',
      readOnly: true,
      run: async (args, context) => {
        const token = tokenOf(context);
        if (token === undefined) {
          return missingToken();
        }
        const channel = channelOf(args, context);
        if (channel.ok === false) {
          return channel;
        }
        const limit = limitOf(args.limit);
        if (limit.ok === false) {
          return limit;
        }

        const answer = await discord(
          token,
          `/channels/${channel.content}/messages?limit=${limit.content}`,
          {method: 'GET'},
        );
        if (!answer.ok) {
          return failure(`The messages were not read. ${answer.reason}`);
        }
        if (!Array.isArray(answer.body)) {
          return failure(
            'Discord answered with something that is not a list of messages.',
          );
        }
        if (answer.body.length === 0) {
          return success(`Channel ${channel.content} has no messages.`);
        }

        /*
         * Discord returns newest first. A transcript is read oldest first, so
         * the model sees the order the conversation happened in.
         */
        const lines = answer.body.slice().reverse().map(formatMessage);
        return success(
          `The last ${answer.body.length} messages in channel ${channel.content}, oldest first:\n${lines.join('\n')}`,
        );
      },
    },
  },
});

serve(plugin);

/**
 * Reads the bot token, which the app keeps in the secret store.
 *
 * A missing token is a sentence rather than a crash: the card may have been
 * switched on before the token was pasted, and the person needs to know what
 * to do next.
 */
function tokenOf(context) {
  const token = context.secrets.bot_token;
  return typeof token === 'string' && token.trim().length > 0
    ? token.trim()
    : undefined;
}

function missingToken() {
  return failure(
    'No Discord bot token is set. Paste one in Settings, then switch the plugin off and on again.',
  );
}

/**
 * Resolves the channel id, preferring the one in the call.
 *
 * The id is a snowflake: 18 or 19 digits, more than a JavaScript number can
 * hold exactly. A number would already have lost digits by the time it
 * arrived, so it is refused rather than sent as the wrong channel.
 */
function channelOf(args, context) {
  const given =
    typeof args.channel_id === 'string' ? args.channel_id.trim() : '';
  if (
    args.channel_id !== undefined &&
    args.channel_id !== null &&
    typeof args.channel_id !== 'string'
  ) {
    return failure(
      'Give the channel id as a string of digits, not a number, so no digits are lost.',
    );
  }
  const fallback =
    typeof context.config.default_channel === 'string'
      ? context.config.default_channel.trim()
      : '';
  const channel = given.length > 0 ? given : fallback;
  if (channel.length === 0) {
    return failure('Give a channel id, or set Default channel id in Settings.');
  }
  if (!/^\d{5,25}$/u.test(channel)) {
    return failure(
      `"${channel}" is not a Discord channel id. It is a long number; turn on Developer Mode in Discord to copy it.`,
    );
  }
  return success(channel);
}

function limitOf(value) {
  if (value === undefined || value === null || value === '') {
    return success(DEFAULT_READ);
  }
  let limit = Number.NaN;
  if (typeof value === 'number') {
    limit = value;
  } else if (typeof value === 'string' && value.trim().length > 0) {
    limit = Number(value);
  }
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_READ) {
    return failure(`Read a whole number of messages from 1 to ${MAX_READ}.`);
  }
  return success(limit);
}

/**
 * One Discord REST call.
 *
 * Everything is answered, including a timeout and a DNS failure, because a
 * thrown error ends the tool call without a result the model can use.
 */
async function discord(token, path, init) {
  let response;
  try {
    response = await fetch(`${API}${path}`, {
      ...init,
      headers: {
        Authorization: `Bot ${token}`,
        'Content-Type': 'application/json',
      },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    return {
      ok: false,
      reason: `The request to Discord failed: ${describe(error)}.`,
    };
  }

  let body;
  try {
    body = await response.text();
  } catch (error) {
    return {
      ok: false,
      reason: `The answer from Discord was cut off: ${describe(error)}.`,
    };
  }
  if (!response.ok) {
    return {
      ok: false,
      reason: `Discord answered ${response.status} ${response.statusText}${detailOf(body)}.`,
    };
  }
  if (body.length === 0) {
    return {ok: true, body: null};
  }
  try {
    return {ok: true, body: JSON.parse(body)};
  } catch {
    return {
      ok: false,
      reason: 'Discord answered with something that is not JSON.',
    };
  }
}

/**
 * Pulls Discord's own explanation out of an error body, without echoing a
 * response that could be large or shaped differently.
 */
function detailOf(body) {
  try {
    const parsed = JSON.parse(body);
    if (
      parsed !== null &&
      typeof parsed === 'object' &&
      typeof parsed.message === 'string' &&
      parsed.message.length > 0
    ) {
      const message = parsed.message.replace(/\s+/gu, ' ').slice(0, 300);
      return `: ${message}`;
    }
  } catch {
    // A body that is not JSON is not worth printing; the status says enough.
  }
  return '';
}

function formatMessage(message) {
  const author =
    message !== null &&
    typeof message === 'object' &&
    message.author !== null &&
    typeof message.author === 'object' &&
    typeof message.author.username === 'string'
      ? message.author.username
      : 'unknown';
  const content =
    message !== null &&
    typeof message === 'object' &&
    typeof message.content === 'string' &&
    message.content.trim().length > 0
      ? message.content.trim()
      : '(no text)';
  const flat = content.replace(/\s+/gu, ' ');
  const clipped = flat.length > 300 ? `${flat.slice(0, 300)}...` : flat;
  return `${author}: ${clipped}`;
}

function describe(error) {
  if (error instanceof Error && error.name === 'TimeoutError') {
    return `Discord did not answer within ${REQUEST_TIMEOUT_MS / 1_000} seconds`;
  }
  if (
    error !== null &&
    typeof error === 'object' &&
    error.cause instanceof Error
  ) {
    return error.cause.message;
  }
  return error instanceof Error ? error.message : String(error);
}

function success(content) {
  return {ok: true, content};
}

function failure(content) {
  return {ok: false, content};
}
