import { build } from 'esbuild';
import { copyFile, mkdir } from 'node:fs/promises';

const node = { bundle: true, platform: 'node', format: 'cjs', external: ['electron'], sourcemap: true };

await Promise.all([
  build({ ...node, entryPoints: ['src/main/main.ts'], outfile: 'dist/main/main.js' }),
  build({ ...node, entryPoints: ['src/preload.ts'], outfile: 'dist/preload.js' }),
  build({
    bundle: true,
    platform: 'browser',
    format: 'iife',
    sourcemap: true,
    entryPoints: ['src/renderer/overlay.ts'],
    outfile: 'dist/renderer/overlay.js',
  }),
]);

await mkdir('dist/renderer', { recursive: true });
await Promise.all(
  ['index.html', 'overlay.css', 'pcm-worklet.js'].map((file) => copyFile(`src/renderer/${file}`, `dist/renderer/${file}`)),
);
