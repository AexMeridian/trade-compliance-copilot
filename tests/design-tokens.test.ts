import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync, existsSync } from 'node:fs';
import { join } from 'node:path';

// The site has one look (docs/DESIGN-TOKENS.md). The old navy values and the retired one-off classes must not come back.
const root = join(import.meta.dirname, '..', 'frontend', 'src');
const files: string[] = [];
const walk = (d: string) => {
  for (const n of readdirSync(d)) {
    const p = join(d, n);
    if (statSync(p).isDirectory()) walk(p);
    else if (/\.(css|tsx?)$/.test(n)) files.push(p);
  }
};
walk(root);

const banned = [/#0e1a33/i, /#13264a/i, /#0a1226/i, /#1d3a73/i, /stage-graphite/, /theme-midnight/, /look="graphite"/];
for (const f of files) {
  const text = readFileSync(f, 'utf8');
  for (const re of banned) assert.ok(!re.test(text), `${f} contains retired design value ${re}`);
}
assert.ok(existsSync(join(root, 'theme-graphite.css')), 'theme-graphite.css exists');
console.log('design-tokens ok');
