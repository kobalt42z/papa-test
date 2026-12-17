import { defineConfig, type Plugin } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, sep } from 'node:path';

// Keeps third-party license notices in the build, as their licenses require:
// - the full JsSIP MIT notice at the top of every JS chunk;
// - THIRD-PARTY-LICENSES.txt with the license of every npm package that ends up in the bundle.
function licenses(): Plugin {
  const jssip = JSON.parse(readFileSync('node_modules/jssip/package.json', 'utf8'));
  const jssipText = readFileSync('node_modules/jssip/LICENSE.md', 'utf8').trim();
  const banner = `/*! JsSIP ${jssip.version}\n\n${jssipText.replace(/\*\//g, '* /')}\n*/\n`;

  // Finds the package folder (the one with package.json) of a module file in node_modules.
  const pkgDir = (file: string): string | null => {
    const i = file.lastIndexOf(sep + 'node_modules' + sep);
    if (i < 0) return null;
    const rest = file.slice(i + 14).split(sep);
    const dir = file.slice(0, i + 14) + (rest[0].startsWith('@') ? rest[0] + sep + rest[1] : rest[0]);
    return existsSync(join(dir, 'package.json')) ? dir : dirname(dir);
  };

  return {
    name: 'third-party-licenses',
    apply: 'build',
    generateBundle(_o, bundle) {
      const dirs = new Set<string>();
      for (const f of Object.values(bundle)) {
        if (f.type !== 'chunk') continue;
        f.code = banner + f.code;
        for (const id of Object.keys(f.modules)) {
          const d = pkgDir(id.replace(/^\0/, '').split('?')[0]);
          if (d) dirs.add(d);
        }
      }
      const parts = [...dirs].sort().map((d) => {
        const p = JSON.parse(readFileSync(join(d, 'package.json'), 'utf8'));
        const lic = readdirSync(d).find((n) => /^(licen[cs]e|copying)/i.test(n));
        const text = lic ? readFileSync(join(d, lic), 'utf8').trim() : `License: ${p.license ?? 'see package'}`;
        return `${p.name} ${p.version}${p.homepage ? ` (${p.homepage})` : ''}\n\n${text}\n`;
      });
      this.emitFile({ type: 'asset', fileName: 'THIRD-PARTY-LICENSES.txt', source: parts.join('\n' + '-'.repeat(72) + '\n\n') });
    },
  };
}

export default defineConfig({
  plugins: [svelte(), licenses()],
  base: './',
  build: { target: 'es2022', sourcemap: false },
});
