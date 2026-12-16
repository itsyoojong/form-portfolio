import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { PUBLIC_MODULES } from './scripts/public-files.mjs';

const files = new Map([
  ['/', 'index.html'], ['/index.html', 'index.html'], ['/styles.css', 'styles.css'],
  ['/voice-capture-worklet.js', 'voice-capture-worklet.js'],
  ...PUBLIC_MODULES.map(name => [`/dist/${name}.js`, `dist/${name}.js`]),
]);
const types = { html: 'text/html', css: 'text/css', js: 'text/javascript' };
const port = Number(process.env.PORT || 4174);
createServer(async (request, response) => {
  const file = files.get(request.url?.split('?')[0]);
  if (request.method !== 'GET' || !file) return response.writeHead(404).end();
  try {
    const body = await readFile(new URL('./site/' + file, import.meta.url));
    response.writeHead(200, {
      'Content-Type': types[file.split('.').pop()] + '; charset=utf-8',
      'Cache-Control': 'no-store',
      'Permissions-Policy': 'microphone=(self), camera=()',
    }).end(body);
  } catch {
    response.writeHead(500).end('Build the demo first with npm run build:demo');
  }
}).listen(port, '127.0.0.1', () => console.log(`FORM http://127.0.0.1:${port}`));
