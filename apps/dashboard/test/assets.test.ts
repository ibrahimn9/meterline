import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

const copy = new URL('../assets/', import.meta.url);
const design = new URL('../../../system-design/05-ui-ux/assets/', import.meta.url);

/** Every file below `dir`, as paths relative to it. */
function files(dir: URL, prefix = ''): string[] {
  return readdirSync(new URL(prefix, dir)).flatMap((name) => {
    const path = `${prefix}${name}`;
    return statSync(new URL(path, dir)).isDirectory() ? files(dir, `${path}/`) : [path];
  });
}

// The public repository is published without system-design/, so there the copy is the only one.
describe.runIf(existsSync(design))('dashboard assets (CLAUDE.md §6: design tokens only)', () => {
  it('are byte-for-byte the files of the design assets folder', () => {
    for (const path of files(copy)) {
      expect(readFileSync(new URL(path, copy)), path).toEqual(readFileSync(new URL(path, design)));
    }
  });

  it('include every token, font, icon, logo and licence the design ships', () => {
    const shipped = ['tokens.css', 'fonts/', 'icons/', 'logo/', 'licenses/'];
    const wanted = files(design).filter((path) => shipped.some((p) => path.startsWith(p)));
    expect(files(copy).sort()).toEqual(wanted.sort());
  });
});
