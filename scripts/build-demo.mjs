import { mkdir, copyFile, writeFile, rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { PUBLIC_MODULES, assertPublicFiles } from './public-files.mjs';
const root = fileURLToPath(new URL('../', import.meta.url));
const out = join(root, 'site');
// Only generated site/ is replaced. No source or private file is traversed.
await rm(out, { recursive: true, force: true }); await mkdir(join(out, 'dist'), { recursive: true });
for (const name of ['index.html', 'styles.css']) await copyFile(join(root,name),join(out,name));
await copyFile(join(root,'public/voice-capture-worklet.js'),join(out,'voice-capture-worklet.js'));
for (const name of PUBLIC_MODULES) await copyFile(join(root,'dist',name+'.js'),join(out,'dist',name+'.js'));
await writeFile(join(out,'.nojekyll'),'');
await writeFile(join(out,'_headers'), '/*\n  X-Content-Type-Options: nosniff\n  Permissions-Policy: microphone=(self), camera=()\n  Referrer-Policy: no-referrer\n');
await assertPublicFiles(out);
console.log('Public demo built in site/ — no server, models, recordings or environment files.');
