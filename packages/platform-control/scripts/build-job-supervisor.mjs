// Builds the Windows Job-Object execution-domain supervisor from native/PlatformJobSupervisor.cs.
//
// The helper is a native Windows component (CreateProcess suspended → Job Object assign → resume →
// ActiveProcesses accounting). It is compiled here so the platform can bind a real execution domain
// before a worker runner starts. Reproducible: same source + same compiler ⇒ same behaviour, and
// the script is idempotent (it rebuilds only when the source is newer than the binary).
//
// Usage:
//   node scripts/build-job-supervisor.mjs [--force]
//
// Exit codes: 0 = built (or already current), non-zero = the helper is unavailable. A deployment
// that cannot build it must run without a declared execution domain (fail-closed UNKNOWN on
// teardown) — never by pretending the domain was supervised.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const source = resolve(here, '..', 'native', 'PlatformJobSupervisor.cs');
const output = resolve(here, 'bin', 'platform-job-supervisor.exe');

function compilerCandidates() {
  const candidates = [];
  if (process.env.PLATFORM_JOB_SUPERVISOR_CSC) candidates.push(process.env.PLATFORM_JOB_SUPERVISOR_CSC);
  const windowsRoot = process.env.WINDIR || 'C:/Windows';
  candidates.push(join(windowsRoot, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'));
  candidates.push(join(windowsRoot, 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe'));
  return candidates;
}

function findCompiler() {
  for (const candidate of compilerCandidates()) {
    if (candidate && existsSync(candidate)) return candidate;
  }
  return null;
}

function main() {
  const force = process.argv.includes('--force');
  if (!existsSync(source)) {
    process.stderr.write(`job supervisor source missing: ${source}\n`);
    return 2;
  }
  if (process.platform !== 'win32') {
    process.stderr.write('job supervisor is a Windows-only component; nothing to build on this platform\n');
    return 3;
  }
  if (!force && existsSync(output)) {
    try {
      if (statSync(output).mtimeMs >= statSync(source).mtimeMs) {
        process.stdout.write(`${output}\n`);
        return 0;
      }
    } catch {
      // fall through to a rebuild
    }
  }
  const compiler = findCompiler();
  if (!compiler) {
    process.stderr.write(
      'no C# compiler found (looked for csc.exe under the Windows .NET Framework and ' +
      'PLATFORM_JOB_SUPERVISOR_CSC); the execution-domain helper is unavailable\n',
    );
    return 4;
  }
  mkdirSync(dirname(output), { recursive: true });
  const result = spawnSync(
    compiler,
    ['/nologo', '/target:exe', '/optimize+', '/platform:anycpu', `/out:${output}`, source],
    { encoding: 'utf8', windowsHide: true },
  );
  if (result.status !== 0 || !existsSync(output)) {
    process.stderr.write(`csc failed (${result.status}): ${(result.stderr || result.stdout || '').trim()}\n`);
    return 5;
  }
  process.stdout.write(`${output}\n`);
  return 0;
}

process.exit(main());
