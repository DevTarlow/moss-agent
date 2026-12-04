#!/usr/bin/env node
/*
 * A dashboard, as an MCP tool server with no dependencies.
 *
 * This is the worked example from `docs/connectors.md`: no package.json, no SDK,
 * and the whole wire protocol written out so nothing about it is hidden behind a
 * library. It exists to be copied into a project that already has a dashboard
 * and a reason to be reachable from a conversation — which is why it stores its
 * tasks in a file beside itself and does nothing else.
 *
 * It speaks newline-delimited JSON-RPC 2.0 over stdio, which is what the MCP
 * client in this app reads and writes for a `stdio` connector. Point it at
 * another file with `MARIMO_DASHBOARD_FILE` and the example stops writing into
 * the repository.
 */
import {randomUUID} from 'node:crypto';
import {readFile, writeFile} from 'node:fs/promises';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const store = process.env.MARIMO_DASHBOARD_FILE ?? join(here, 'tasks.json');

/**
 * What the model is told it can call.
 *
 * `description` is the whole of the model's knowledge of this server, so it says
 * what the tool does rather than how it is implemented. `inputSchema` is JSON
 * Schema and has to be closed (`additionalProperties: false`): an open schema
 * invites an argument the server will ignore, and the model reads the silence as
 * success.
 */
const TOOLS = [
  {
    name: 'add_task',
    description: 'Add a task to the dashboard. One line, starting with a verb.',
    inputSchema: {
      type: 'object',
      properties: {
        text: {type: 'string', description: 'What to do, in one line.'},
      },
      required: ['text'],
      additionalProperties: false,
    },
  },
  {
    name: 'list_tasks',
    description: 'List the tasks on the dashboard, open ones first.',
    inputSchema: {type: 'object', properties: {}, additionalProperties: false},
  },
];

async function readTasks() {
  let raw;
  try {
    raw = await readFile(store, 'utf8');
  } catch (failure) {
    /*
     * A missing file is an empty dashboard. Anything else — a permission
     * problem, a file that is not text — is a dashboard this example cannot
     * repair, and answering "empty" would hide the reason from the person.
     */
    if (failure.code === 'ENOENT') {
      return [];
    }
    throw failure;
  }
  const parsed = JSON.parse(raw);
  return Array.isArray(parsed.tasks) ? parsed.tasks : [];
}

async function writeTasks(tasks) {
  await writeFile(
    store,
    `${JSON.stringify({version: 1, tasks}, null, 2)}\n`,
    'utf8',
  );
}

function textOut(text, isError = false) {
  return {
    content: [{type: 'text', text}],
    ...(isError ? {isError: true} : {}),
  };
}

async function callTool(name, args) {
  if (name === 'add_task') {
    const text = String(args?.text ?? '').trim();
    if (text.length === 0) {
      return textOut('A task needs some text.', true);
    }
    const tasks = await readTasks();
    tasks.push({
      id: randomUUID(),
      text,
      done: false,
      createdAt: new Date().toISOString(),
    });
    await writeTasks(tasks);
    const open = tasks.filter((task) => !task.done).length;
    return textOut(`Added “${text}”. ${open} still to do.`);
  }

  if (name === 'list_tasks') {
    const tasks = await readTasks();
    if (tasks.length === 0) {
      return textOut('The dashboard is empty.');
    }
    const open = tasks.filter((task) => !task.done);
    const done = tasks.filter((task) => task.done);
    const line = (task) => `${task.done ? '[x]' : '[ ]'} ${task.text}`;
    return textOut([...open, ...done].map(line).join('\n'));
  }

  /*
   * A refused call is a result with `isError`, not a JSON-RPC error. The client
   * turns this into text the model can act on; a protocol error is a connection
   * problem and looks the same as the server being down.
   */
  return textOut(`There is no tool called ${name}.`, true);
}

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

async function handle(line) {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  const {id, method, params} = message;
  /*
   * A notification has no id and gets no reply. Answering one is the classic
   * hang: the client is not waiting for a result, and the server has now sent
   * one nobody will consume.
   */
  if (id === undefined) {
    return;
  }

  if (method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id,
      result: {
        /*
         * Echo what the client asked for, and claim only `tools`. A capability
         * claimed and not answered is a call the client will make and wait on.
         */
        protocolVersion: params?.protocolVersion ?? '2024-11-05',
        capabilities: {tools: {}},
        serverInfo: {name: 'dashboard', version: '1.0.0'},
      },
    });
    return;
  }

  if (method === 'tools/list') {
    send({jsonrpc: '2.0', id, result: {tools: TOOLS}});
    return;
  }

  if (method === 'tools/call') {
    try {
      send({
        jsonrpc: '2.0',
        id,
        result: await callTool(params?.name, params?.arguments ?? {}),
      });
    } catch (failure) {
      /*
       * The turn must still get an answer. A thrown tool leaves the model's call
       * unanswered, and that fails this turn and every later one.
       */
      send({jsonrpc: '2.0', id, result: textOut(String(failure), true)});
    }
    return;
  }

  if (method === 'ping') {
    send({jsonrpc: '2.0', id, result: {}});
    return;
  }

  send({
    jsonrpc: '2.0',
    id,
    error: {code: -32601, message: `There is no method called ${method}.`},
  });
}

let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let index = buffer.indexOf('\n');
  while (index !== -1) {
    const line = buffer.slice(0, index).replace(/\r$/u, '');
    buffer = buffer.slice(index + 1);
    if (line.trim().length > 0) {
      void handle(line);
    }
    index = buffer.indexOf('\n');
  }
});
process.stdin.on('end', () => process.exit(0));
