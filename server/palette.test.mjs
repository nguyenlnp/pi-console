import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');

test('every theme in src/palette.ts is applied by public/theme.js and styled in tokens.css', () => {
  const ids = [...read('src/palette.ts').matchAll(/\{ id: '([a-z0-9-]+)'/g)].map((m) => m[1]);
  assert.ok(ids.includes('neutral') && ids.length > 1, 'could not read the PALETTES ids from src/palette.ts');
  const themeJs = read('public/theme.js');
  const tokens = read('src/styles/tokens.css');
  for (const id of ids.filter((i) => i !== 'neutral')) {
    assert.ok(themeJs.includes(`'${id}'`), `palette '${id}' is missing from the allow-list in public/theme.js: add it there, or remove it from PALETTES`);
    assert.ok(tokens.includes(`[data-palette='${id}']`), `palette '${id}' has no [data-palette='${id}'] rules in src/styles/tokens.css: add them, or remove it from PALETTES`);
  }
});
