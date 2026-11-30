/** Test-only source remapping; never build or load this workspace's shared lib artifacts. */
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
export async function resolve(specifier, context, nextResolve) {
  if (context.parentURL && (specifier.startsWith('.') || specifier.startsWith('file:'))) {
    const url = new URL(specifier, context.parentURL);
    if (url.protocol === 'file:' && /\/(packages|plugins)\/[^/]+\/lib\//.test(url.pathname)) {
      const source = new URL(url.href.replace('/lib/', '/src/').replace(/\.js$/, '.ts'));
      if (existsSync(fileURLToPath(source))) return nextResolve(source.href, context);
      throw new Error('SOURCE_TEST_MAPPING_MISSING:' + source.pathname);
    }
  }
  return nextResolve(specifier, context);
}
