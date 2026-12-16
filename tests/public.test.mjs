import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assertPublicFiles } from '../scripts/public-files.mjs';

test('static artifact rejects unexpected files and network calls', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'form-demo-'));
  try {
    await writeFile(join(dir, 'index.html'), '<p>Mock</p>');
    await assertPublicFiles(dir);
    await writeFile(join(dir, 'index.html'), 'fetch("/upload")');
    await assert.rejects(assertPublicFiles(dir));
    await writeFile(join(dir, 'index.html'), '<p>Mock</p>');
    await writeFile(join(dir, '.env'), 'synthetic');
    await assert.rejects(assertPublicFiles(dir));
  } finally { await rm(dir, {recursive:true, force:true}); }
});
