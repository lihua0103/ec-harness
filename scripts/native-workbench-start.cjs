'use strict';
// Start a native-workbench deployment from a validated descriptor (T08).
//
// local  — one control process bound to the descriptor's home/workspace/port. The operator principal
//          is the trust boundary; this is not enterprise SSO.
// hosted — exactly one authoritative control process owns the control store. A second process pointed
//          at the same store is refused rather than letting two hosts share one SQLite file. Execution
//          domains attach to the authoritative service through the authenticated entry; this script
//          does not start a domain proxy (that entry is part of the deployment, see the doc).
//
// F09 — the native descriptor is an ENTRY descriptor, not the control execution config. The control
// service therefore receives its `--deployment` explicitly (CLI, descriptor.controlDeployment, or
// PLATFORM_WORKBENCH_DEPLOYMENT, in that order); the inherited variable is removed from the child
// environment so an unrelated shell setting cannot silently select a different identity/executor.
// A declared `workspace` is wired (passed as `--workspace` and checked against the control config's
// worker.workspace) or the start is refused — it is never accepted and then ignored.
//
// No credential is read or written here; the worker environment supplies provider keys.

const { readFileSync, statSync } = require('node:fs');
const { spawn } = require('node:child_process');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const args = process.argv.slice(2);
const value = (name) => {
  const index = args.indexOf(`--${name}`);
  return index >= 0 && args[index + 1] ? args[index + 1] : undefined;
};

const fail = (message) => {
  console.error(message);
  process.exit(1);
};

const deploymentPath = value('deployment') ?? process.env.NATIVE_WORKBENCH_DEPLOYMENT;
if (!deploymentPath) {
  console.error('--deployment <native-workbench.deployment.json> is required');
  process.exit(1);
}

let descriptor;
try {
  descriptor = JSON.parse(readFileSync(deploymentPath, 'utf8'));
} catch (error) {
  console.error(`Cannot read deployment: ${error.message}`);
  process.exit(1);
}

// An explicit control execution config, resolved once and passed by argument only.
const controlDeployment = (() => {
  const candidate = value('control-deployment') ?? descriptor.controlDeployment ?? process.env.PLATFORM_WORKBENCH_DEPLOYMENT;
  return candidate ? path.resolve(candidate) : undefined;
})();

const readControlConfig = () => {
  try {
    return JSON.parse(readFileSync(controlDeployment, 'utf8'));
  } catch (error) {
    fail(`Cannot read control deployment ${controlDeployment}: ${error.message}`);
  }
  return undefined;
};

/** The child learns configuration from explicit arguments; inherited deployment selectors are
 *  removed so a shell variable cannot silently override the descriptor's intent. */
const childEnv = (home) => {
  const env = { ...process.env, DSH_HOME: home };
  delete env.PLATFORM_WORKBENCH_DEPLOYMENT;
  delete env.NATIVE_WORKBENCH_DEPLOYMENT;
  return env;
};

const startControl = (childArgs, home) => {
  const pc = path.join(root, 'packages', 'platform-control');
  const child = spawn(process.execPath, ['--import', 'tsx/esm', path.join(pc, 'src', 'api-cli.ts'), ...childArgs], {
    // tsx and the @deepseek-ai links resolve from the platform-control package.
    cwd: pc,
    env: childEnv(home),
    stdio: 'inherit',
  });
  child.on('exit', (code) => { process.exitCode = code ?? 1; });
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => child.kill(signal));
};

const requireDirectory = (field, directory) => {
  if (!path.isAbsolute(directory) || !statSync(directory, { throwIfNoEntry: false })?.isDirectory()) {
    fail(`local deployment ${field} must be an existing absolute directory: ${directory}`);
  }
};

if (descriptor.mode === 'local') {
  if (!descriptor.home || !descriptor.workspace) {
    console.error('local deployment must name absolute home and workspace');
    process.exit(1);
  }
  requireDirectory('home', descriptor.home);
  requireDirectory('workspace', descriptor.workspace);
  let control;
  if (controlDeployment) {
    control = readControlConfig();
    const workerWorkspace = control?.config?.worker?.workspace;
    if (typeof workerWorkspace === 'string' && path.resolve(workerWorkspace) !== path.resolve(descriptor.workspace)) {
      fail(
        `declared workspace ${descriptor.workspace} disagrees with the control config worker.workspace ${workerWorkspace}; ` +
        'refusing to start with two different workspaces',
      );
    }
  } else {
    console.error(
      'warning: no control execution config named (--control-deployment / descriptor.controlDeployment); ' +
      'the control service starts without an executor or identity binding (settings-only).',
    );
  }
  const childArgs = [
    '--entry', 'local',
    '--port', String(descriptor.port),
    '--store', path.join(descriptor.home, 'platform', 'native-workbench.sqlite'),
  ];
  if (controlDeployment) {
    // Only an executor-bearing config can wire a workspace; the control service verifies the path
    // against worker.workspace and refuses a disagreement instead of ignoring this field.
    childArgs.push('--workspace', descriptor.workspace, '--deployment', controlDeployment);
  }
  startControl(childArgs, descriptor.home);
} else if (descriptor.mode === 'hosted') {
  const role = value('role');
  if (role !== 'control') {
    // A domain proxy is part of the deployment's authenticated entry, not this local script.
    console.error(
      'Hosted deployment: run exactly one authoritative control process with --role control.\n' +
      'Execution domains are reached through the deployment\'s authenticated, Origin-checked entry,\n' +
      'which proxies only allow-listed services and never a user-supplied URL. This script does not\n' +
      'start that entry, and it will not start a second process against the same control store.',
    );
    process.exit(1);
  }
  // Hosted has no local trust boundary: the control service must be told which execution/identity
  // configuration it runs under, before it opens the store or starts reconciling/dispatching.
  if (!controlDeployment) {
    fail(
      'hosted deployment must name the control execution config (--control-deployment, ' +
      'descriptor.controlDeployment, or PLATFORM_WORKBENCH_DEPLOYMENT); the native entry descriptor ' +
      'alone does not configure identity or execution',
    );
  }
  const home = value('home') ?? path.join(root, '.runtime', 'native-workbench-hosted');
  startControl(
    [
      '--entry', 'hosted',
      '--port', String(descriptor.port),
      '--store', path.join(home, 'platform', 'native-workbench.sqlite'),
      '--deployment', controlDeployment,
    ],
    home,
  );
} else {
  console.error(`Unsupported deployment mode: ${descriptor.mode}`);
  process.exit(1);
}
