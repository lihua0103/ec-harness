#!/usr/bin/env node
/** Runs this package's tests against the TypeScript sources.
 *
 *  The tests import `src/*.ts` directly and `../lib/*.js` where the source layout
 *  still mirrors the built layout; `tests/src-loader.mjs` remaps the latter to the
 *  matching source file. Both loaders therefore need absolute file URLs: a relative
 *  `--loader ./tests/src-loader.mjs` is resolved against the process working
 *  directory and fails with ERR_INVALID_FILE_URL_PATH on Windows.
 *
 *  `tsx` is a declared devDependency of this package, so the TypeScript loader is
 *  resolved from the package itself instead of a sibling package's node_modules.
 */
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const requireFromPackage = createRequire(import.meta.url);

let tsxLoader;
try {
  tsxLoader = requireFromPackage.resolve('tsx');
} catch {
  console.error('tsx is not installed for this package. Run `pnpm install` in packages/platform-knowledge.');
  process.exit(1);
}

const sourceLoader = pathToFileURL(join(packageRoot, 'tests', 'src-loader.mjs')).href;
const patterns = process.argv.slice(2);
const files = patterns.length > 0 ? patterns : ['tests/*.test.mjs'];

const result = spawnSync(
  process.execPath,
  ['--import', pathToFileURL(tsxLoader).href, '--loader', sourceLoader, '--test', ...files],
  { cwd: packageRoot, stdio: 'inherit', env: process.env },
);
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
