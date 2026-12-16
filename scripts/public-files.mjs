import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
export const PUBLIC_MODULES = ['acoustics', 'app', 'audio-resampling', 'core', 'feedback-policy', 'guided-practice', 'guided-practice-ui', 'measurement', 'measurement-ui', 'microphone', 'mini-game', 'mini-game-ui', 'voice-control'];
export async function assertPublicFiles(root) {
  const allowed = new Set(['index.html','styles.css','voice-capture-worklet.js','.nojekyll','_headers',...PUBLIC_MODULES.map(n=>'dist/'+n+'.js')]);
  async function walk(dir, prefix='') {
    for (const entry of await readdir(dir,{withFileTypes:true})) {
      const path=prefix+entry.name;
      if (entry.isSymbolicLink()) throw Error('No links in public artifact');
      if (entry.isDirectory()) { if(path !== 'dist') throw Error('Unexpected public directory'); await walk(join(dir,entry.name),path+'/'); }
      else {
        if (!allowed.has(path)) throw Error('Unexpected public file: '+path);
        const text=await readFile(join(dir,entry.name),'utf8');
        if (/\/Users\/|trainingSourceHashes|trainingUnits|MODEL_HASH|fetch\s*\(|sendBeacon|XMLHttpRequest|WebSocket/.test(text)) throw Error('Private metadata in public file');
      }
    }
  }
  await walk(root);
}
