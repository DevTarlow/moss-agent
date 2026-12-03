/*
 * A memory store that keeps its document in this file's own folder.
 *
 * It is deliberately simple — a real provider would use a database or a
 * vault — but it shows the five operations and the JSON on each side.
 */
import {readFile, writeFile} from 'node:fs/promises';
import {join} from 'node:path';

const file = join(import.meta.dirname, 'memory.md');

async function read() {
  try {
    return await readFile(file, 'utf8');
  } catch {
    return '';
  }
}

let input = '';
process.stdin.on('data', (chunk) => {
  input += chunk;
});
process.stdin.on('end', async () => {
  const request = JSON.parse(input);
  if (request.op === 'read') {
    process.stdout.write(JSON.stringify({content: await read()}));
    return;
  }
  if (request.op === 'update') {
    const content = `${await read()}\n- ${request.request.content}`.trimStart();
    await writeFile(file, content, 'utf8');
    process.stdout.write(JSON.stringify({content}));
    return;
  }
  if (request.op === 'prune') {
    await writeFile(file, request.request.content, 'utf8');
    process.stdout.write(JSON.stringify({content: request.request.content}));
    return;
  }
  if (request.op === 'forget') {
    process.stdout.write(JSON.stringify({content: await read(), removed: false}));
    return;
  }
  process.stdout.write(JSON.stringify({entries: []}));
});
