/*
 * The smallest useful hook: read the event, allow it.
 *
 * A real PreToolUse hook should decide from the JSON it is given. This one
 * exists to show the protocol and to prove a plugin's command runs at all.
 */
let input = '';
process.stdin.on('data', (chunk) => {
  input += chunk;
});
process.stdin.on('end', () => {
  JSON.parse(input);
  process.stdout.write(`${JSON.stringify({decision: 'allow'})}\n`);
});
