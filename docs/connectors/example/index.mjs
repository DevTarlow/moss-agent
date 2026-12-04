/*
 * A plugin that offers one connector and no tools.
 *
 * The host starts this process only because a plugin needs an entry; it never
 * calls a tool, and the connector below is added from the Plugins card as an
 * ordinary MCP server. The three methods are the whole protocol this plugin
 * needs to answer.
 */
const send = (message) => {
  process.stdout.write(`${JSON.stringify(message)}\n`);
};

let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let newline = buffer.indexOf('\n');
  while (newline >= 0) {
    const line = buffer.slice(0, newline).trim();
    buffer = buffer.slice(newline + 1);
    if (line.length > 0) {
      handle(JSON.parse(line));
    }
    newline = buffer.indexOf('\n');
  }
});

function handle(message) {
  if (message.method === 'initialize') {
    send({jsonrpc: '2.0', id: message.id, result: {name: 'dashboard', version: '1.0.0'}});
    return;
  }
  if (message.method === 'shutdown') {
    send({jsonrpc: '2.0', id: message.id, result: null});
    process.exit(0);
  }
  if (message.id !== undefined) {
    send({
      jsonrpc: '2.0',
      id: message.id,
      error: {code: -32601, message: `Unknown method: ${String(message.method)}`},
    });
  }
}
