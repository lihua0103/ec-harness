/** Windows execution-domain supervision (D15/R2).
 *
 *  A child process tree is only an "execution domain" when the OS can prove it stopped. This module
 *  binds a native supervisor BEFORE the worker runner starts: the helper creates the target
 *  suspended, assigns it to a Windows Job Object, resumes it and then reports the job's live
 *  process accounting. The only accepted proof that a domain stopped is the OS statement
 *  "ActiveProcesses == 0" for that job, produced by the supervisor this process spawned.
 *
 *  Fail-closed rules (all of them keep the run UNKNOWN rather than guessing):
 *   - a missing helper binary refuses the launch before anything starts (a provable refusal);
 *   - an unconfirmed start, an unreadable control record, a helper that dies without a drain
 *     record, or a non-zero supervisor exit all mean "not proven";
 *   - the supervisor is never asked to prove a domain it did not create (PID/launch identity is
 *     matched against the control record it wrote).
 *
 *  Scope: this is process-tree containment and teardown evidence, NOT a security sandbox. Windows
 *  ACLs, a dedicated execution account, egress/firewall control and cross-restart spawn permits
 *  remain deployment responsibilities (see the package README).
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { readFile, stat, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PlatformError, WorkerLaunchUncertainError, WorkerNotStartedError } from './registry.js';

export interface ExecutionDomainConfig {
  /** `windows-job` (verified on this repo's Windows host) or `posix-process-group` (C4; declared
   *  integration tests run on POSIX hosts and SKIP on Windows instead of pretending). */
  kind: 'windows-job' | 'posix-process-group';
  /** Absolute path to the compiled native supervisor; defaults to the packaged helper. */
  helperPath?: string;
  /** Bound for the supervisor to report the started target. */
  startTimeoutMs?: number;
}

export interface DomainProof {
  /** True only when the OS reported zero active processes in this job for this target. */
  drained: boolean;
  /** Last observed live process count in the job (null when no record was readable). */
  activeProcesses: number | null;
  /** Exit code the supervisor observed for the worker target. */
  exitCode: number | null;
  /** Exit code of the supervisor process itself (0 means it completed its contract). */
  supervisorExit: number | null;
}

export interface DomainLaunch {
  /** The supervisor process. Its stdio belong to the worker target by handle inheritance. */
  child: ChildProcess;
  /** PID of the worker target inside the job. */
  pid: number;
  /** PID of the supervisor process itself. */
  supervisorPid: number;
  /** Ask the OS to terminate the complete job. */
  terminate(): void;
  /** Resolve once the supervisor process ended. */
  supervisorExit(): Promise<number | null>;
  /** The OS proof for this domain; memoized so a late reader cannot lose the record. */
  proof(): Promise<DomainProof>;
}

interface ControlRecord {
  type?: string;
  pid?: number;
  supervisorPid?: number;
  activeProcesses?: number;
  exitCode?: number;
  phase?: string;
  error?: string;
  uncertain?: boolean;
  at?: string;
}

const CONTROL_FILE = 'domain-control.ndjson';
/** Public name: the supervisor's control file is the cross-restart read model (A2). */
export const DOMAIN_CONTROL_FILE = CONTROL_FILE;
const delay = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

/** 契约：每次调用现场读 EC_CLINICAL_WORKER_START_TIMEOUT_MS（不在模块加载期读死），解析为整数且
 *  ≥1000 才生效；缺省、非数字、<1000 一律返回 undefined，交回调用方缺省值。 */
function envWorkerStartTimeoutMs(): number | undefined {
  const raw = process.env.EC_CLINICAL_WORKER_START_TIMEOUT_MS;
  const parsed = raw === undefined ? Number.NaN : Number.parseInt(raw, 10);
  return Number.isInteger(parsed) && parsed >= 1000 ? parsed : undefined;
}

const packageRoot = (): string => resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** Absolute path of the packaged native supervisor (built by scripts/build-job-supervisor.mjs). */
export function defaultJobSupervisorPath(): string {
  return join(packageRoot(), 'scripts', 'bin', 'platform-job-supervisor.exe');
}

/** Compile the native supervisor with the Windows C# compiler. Reproducible and idempotent.
 *  Returns the helper path, or throws when no compiler is available — the caller then keeps the
 *  platform without a declared execution domain (fail-closed), never a simulated one. */
export async function buildJobSupervisor(): Promise<string> {
  const script = join(packageRoot(), 'scripts', 'build-job-supervisor.mjs');
  const { spawnSync } = await import('node:child_process');
  const result = spawnSync(process.execPath, [script], { encoding: 'utf8', windowsHide: true });
  if (result.status !== 0) {
    throw new PlatformError(
      'WORKER_DOMAIN_SUPERVISOR_BUILD_FAILED',
      (result.stderr || result.stdout || 'job supervisor build failed').trim().slice(0, 500),
    );
  }
  return defaultJobSupervisorPath();
}

export class WindowsJobSupervisor {
  constructor(private readonly config: ExecutionDomainConfig) {}

  private helperPath(): string {
    const configured = this.config.helperPath;
    if (configured !== undefined) {
      if (!isAbsolute(configured)) {
        throw new WorkerNotStartedError('WORKER_DOMAIN_SUPERVISOR_INVALID', 'helperPath 必须是绝对路径');
      }
      return resolve(configured);
    }
    return defaultJobSupervisorPath();
  }

  /** Create the job, start the target inside it and return the bound domain handle.
   *  Any refusal raised here happens BEFORE the target exists and is therefore a provable
   *  "not started" receipt; an unconfirmed start is raised as an ordinary (uncertain) error. */
  async launch(
    command: string,
    args: string[],
    options: { cwd: string; env: NodeJS.ProcessEnv; controlDir: string },
  ): Promise<DomainLaunch> {
    if (process.platform !== 'win32') {
      throw new WorkerNotStartedError(
        'WORKER_DOMAIN_SUPERVISOR_UNSUPPORTED',
        'windows-job 执行域只在 Windows 上可用',
      );
    }
    const helper = this.helperPath();
    const helperFile = await stat(helper).then((info) => info.isFile()).catch(() => false);
    if (!helperFile) {
      throw new WorkerNotStartedError('WORKER_DOMAIN_SUPERVISOR_MISSING', helper);
    }
    const controlPath = join(options.controlDir, CONTROL_FILE);
    const terminatePath = `${controlPath}.terminate`;
    const child = spawn(
      helper,
      ['--control', controlPath, '--terminate-file', terminatePath, '--', command, ...args],
      {
        cwd: options.cwd,
        env: options.env,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      },
    );
    const supervisorPid = child.pid ?? 0;
    // The helper never writes to stdout/stderr on its own contract path; a diagnostic line appears
    // only when it must refuse before the target exists (e.g. control file cannot be opened, or
    // CreateProcess failed). Capturing the tail makes a failed launch diagnosable instead of an
    // anonymous "no start receipt" UNKNOWN. Worker logs inherit the same handle, so keep it small.
    let supervisorStderr = '';
    child.stderr?.on('data', (chunk: Buffer) => {
      supervisorStderr = `${supervisorStderr}${chunk.toString('utf8')}`.slice(-2000);
    });
    const supervisorTail = (): string => {
      const text = supervisorStderr.replace(/\s+/g, ' ').trim();
      return text ? ` stderr=${text.slice(-500)}` : '';
    };
    const supervisorExit = new Promise<number | null>((done) => {
      child.once('close', (code) => done(code));
    });
    const spawned = new Promise<void>((done, failed) => {
      child.once('spawn', () => done());
      child.once('error', (error) => failed(new WorkerNotStartedError(
        'WORKER_DOMAIN_SUPERVISOR_SPAWN_FAILED',
        error.message.slice(0, 300),
      )));
    });
    try {
      await spawned;
    } catch (error) {
      throw error;
    }

    const timeout = this.config.startTimeoutMs ?? envWorkerStartTimeoutMs() ?? 15_000;
    const deadline = Date.now() + timeout;
    let targetPid = 0;
    while (Date.now() < deadline) {
      const records = await readControlRecords(controlPath);
      const started = records.find((record) => record.type === 'started');
      if (started && typeof started.pid === 'number' && started.pid > 0) {
        targetPid = started.pid;
        break;
      }
      const failure = records.find((record) => record.type === 'error');
      if (failure) {
        const detail = `${failure.phase ?? 'unknown'}:${failure.error ?? 'unknown'}${supervisorTail()}`.slice(0, 1000);
        // The helper only reports a non-uncertain error after it proved the target never ran
        // (creation/assignment/resume failed and the suspended process was terminated).
        if (failure.uncertain !== true) {
          throw new WorkerNotStartedError('WORKER_DOMAIN_START_REFUSED', detail);
        }
        await killSupervisor(child, supervisorPid);
        // The target may have run before the receipt was lost: this is an uncertain launch, never
        // a "not started" refusal.
        throw new WorkerLaunchUncertainError('WORKER_DOMAIN_START_UNCONFIRMED', detail);
      }
      if (child.exitCode !== null || child.signalCode !== null) {
        throw new WorkerLaunchUncertainError(
          'WORKER_DOMAIN_START_UNCONFIRMED',
          `supervisor exited before reporting the target (code=${child.exitCode ?? 'null'})${supervisorTail()}`.slice(0, 1000),
        );
      }
      await delay(25);
    }
    if (!targetPid) {
      await killSupervisor(child, supervisorPid);
      throw new WorkerLaunchUncertainError(
        'WORKER_DOMAIN_START_UNCONFIRMED',
        `no start receipt within ${timeout}ms${supervisorTail()}`.slice(0, 1000),
      );
    }

    let memoized: DomainProof | undefined;
    const proof = async (): Promise<DomainProof> => {
      if (memoized) return memoized;
      const exit = await supervisorExit;
      const records = await readControlRecords(controlPath);
      const drained = records.filter(
        (record) => record.type === 'drained' && record.pid === targetPid,
      ).at(-1);
      const drainedOk = drained !== undefined && drained.activeProcesses === 0;
      memoized = {
        drained: drainedOk && exit === 0,
        activeProcesses: drained?.activeProcesses ?? null,
        exitCode: typeof drained?.exitCode === 'number' ? drained.exitCode : null,
        supervisorExit: exit,
      };
      return memoized;
    };

    return {
      child,
      pid: targetPid,
      supervisorPid,
      terminate: () => {
        // The supervisor watches for this marker and calls TerminateJobObject on the whole job.
        void writeFile(terminatePath, 'terminate').catch(() => undefined);
      },
      supervisorExit: () => supervisorExit,
      proof,
    };
  }
}

async function readControlRecords(path: string): Promise<ControlRecord[]> {
  let text = '';
  try {
    text = await readFile(path, 'utf8');
  } catch {
    return [];
  }
  const records: ControlRecord[] = [];
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as ControlRecord;
      if (parsed && typeof parsed === 'object') records.push(parsed);
    } catch {
      // A partially written record is not evidence; keep reading.
    }
  }
  return records;
}

/** Last-resort teardown of a supervisor that must not keep running. Killing the supervisor closes
 *  its job handle, which tears the job down (KILL_ON_JOB_CLOSE) — but without a drain record the
 *  domain stays UNPROVEN, so this is a containment action, never a proof. */
async function killSupervisor(child: ChildProcess, supervisorPid: number): Promise<void> {
  child.kill('SIGKILL');
  if (supervisorPid > 0) {
    const { execFile } = await import('node:child_process');
    await new Promise<void>((done) => {
      execFile('taskkill', ['/pid', String(supervisorPid), '/T', '/F'], { windowsHide: true }, () => done());
    });
  }
}

// ── A2: cross-restart domain evidence ─────────────────────────────────────────────────────────
// The supervisor's control file lives on disk next to the job it supervises. A RESTARTED control
// process therefore needs no OS handle: it reads the records to learn whether the domain is still
// alive (periodic accounting), already drained (OS proof of stop), or was never started. Taking
// over a LIVE domain goes through the terminate file, which the running supervisor watches.
export function domainControlPathFor(dshHome: string, runId: string, launchId: string): string {
  return join(dshHome, 'run-home', runId, 'platform-jobs', launchId, DOMAIN_CONTROL_FILE);
}

export function domainTerminatePathFor(controlPath: string): string {
  return `${controlPath}.terminate`;
}

export interface DomainEvidence {
  /** Absent when no attempt/domain was recorded at all. */
  controlPath?: string;
  /** False when the file is missing or unreadable: no claim either way, never a guess. */
  available: boolean;
  started?: { pid: number; supervisorPid?: number; at?: string };
  latestAccounting?: { activeProcesses: number; at?: string };
  drained?: { pid: number; activeProcesses: number; exitCode: number; at?: string };
  terminateRequested?: { activeProcesses: number; at?: string };
  errors: Array<{ phase?: string; error?: string; uncertain?: boolean; at?: string }>;
  /** OS proof that this domain stopped (drained record present). */
  drainedProven: boolean;
  /** Best-effort liveness: accounting exists, nothing drained yet, and the last count is > 0.
   *  A stale file with a low count is still "alive" until a drain record appears — only the OS
   *  statement in the records counts, never file age or process scanning. */
  aliveLikely: boolean;
}

export async function readDomainEvidence(controlPath: string): Promise<DomainEvidence> {
  const records = await readControlRecords(controlPath);
  const startedRecord = records.find((record) => record.type === 'started');
  const accountingRecords = records.filter((record) => record.type === 'accounting');
  const drainedRecord = records.find((record) => record.type === 'drained');
  const terminateRecord = records.find((record) => record.type === 'terminate-requested');
  const errorRecords = records.filter((record) => record.type === 'error');
  const available = records.length > 0;
  const latestAccounting = accountingRecords.length
    ? {
        activeProcesses: Number(accountingRecords.at(-1)?.activeProcesses ?? 0),
        ...(accountingRecords.at(-1)?.at !== undefined ? { at: String(accountingRecords.at(-1)?.at) } : {}),
      }
    : undefined;
  return {
    controlPath,
    available,
    ...(startedRecord && typeof startedRecord.pid === 'number'
      ? {
          started: {
            pid: startedRecord.pid,
            ...(typeof startedRecord.supervisorPid === 'number' ? { supervisorPid: startedRecord.supervisorPid } : {}),
            ...(startedRecord.at !== undefined ? { at: String(startedRecord.at) } : {}),
          },
        }
      : {}),
    ...((latestAccounting) ? { latestAccounting } : {}),
    ...(drainedRecord && typeof drainedRecord.pid === 'number'
      ? {
          drained: {
            pid: drainedRecord.pid,
            activeProcesses: Number(drainedRecord.activeProcesses ?? 0),
            exitCode: typeof drainedRecord.exitCode === 'number' ? drainedRecord.exitCode : 0,
            ...(drainedRecord.at !== undefined ? { at: String(drainedRecord.at) } : {}),
          },
        }
      : {}),
    ...(terminateRecord
      ? { terminateRequested: { activeProcesses: Number(terminateRecord.activeProcesses ?? 0), ...(terminateRecord.at !== undefined ? { at: String(terminateRecord.at) } : {}) } }
      : {}),
    errors: errorRecords.map((record) => ({
      ...(record.phase !== undefined ? { phase: String(record.phase) } : {}),
      ...(record.error !== undefined ? { error: String(record.error) } : {}),
      ...(record.uncertain !== undefined ? { uncertain: record.uncertain === true } : {}),
      ...(record.at !== undefined ? { at: String(record.at) } : {}),
    })),
    drainedProven: drainedRecord !== undefined,
    aliveLikely: available && drainedRecord === undefined && (latestAccounting?.activeProcesses ?? 0) > 0,
  };
}

/** Ask the LIVE supervisor to terminate its job. Safe on a restarted process: the running helper
 *  polls this marker file; if no supervisor is alive the file is simply never consumed. */
export async function requestDomainTerminate(controlPath: string): Promise<void> {
  await writeFile(domainTerminatePathFor(controlPath), 'terminate');
}

/** Synchronous reader for reconcilers (they are sync by contract). Same parse rules as the
 *  async reader: a missing/partial file yields available:false, never a guess. */
export function readDomainEvidenceSync(controlPath: string): DomainEvidence {
  let text = '';
  try {
    text = readFileSync(controlPath, 'utf8');
  } catch {
    return { controlPath, available: false, errors: [], drainedProven: false, aliveLikely: false };
  }
  const records: Array<Record<string, unknown>> = [];
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      if (parsed && typeof parsed === 'object') records.push(parsed);
    } catch {
      // A partially written record is not evidence; keep reading.
    }
  }
  const startedRecord = records.find((record) => record.type === 'started');
  const accountingRecords = records.filter((record) => record.type === 'accounting');
  const drainedRecord = records.find((record) => record.type === 'drained');
  const terminateRecord = records.find((record) => record.type === 'terminate-requested');
  const errorRecords = records.filter((record) => record.type === 'error');
  const lastAccounting = accountingRecords.at(-1);
  return {
    controlPath,
    available: records.length > 0,
    ...(startedRecord && typeof startedRecord.pid === 'number'
      ? {
          started: {
            pid: startedRecord.pid,
            ...(typeof startedRecord.supervisorPid === 'number' ? { supervisorPid: startedRecord.supervisorPid } : {}),
            ...(startedRecord.at !== undefined ? { at: String(startedRecord.at) } : {}),
          },
        }
      : {}),
    ...(lastAccounting
      ? { latestAccounting: { activeProcesses: Number(lastAccounting.activeProcesses ?? 0), ...(lastAccounting.at !== undefined ? { at: String(lastAccounting.at) } : {}) } }
      : {}),
    ...(drainedRecord && typeof drainedRecord.pid === 'number'
      ? {
          drained: {
            pid: drainedRecord.pid,
            activeProcesses: Number(drainedRecord.activeProcesses ?? 0),
            exitCode: typeof drainedRecord.exitCode === 'number' ? drainedRecord.exitCode : 0,
            ...(drainedRecord.at !== undefined ? { at: String(drainedRecord.at) } : {}),
          },
        }
      : {}),
    ...(terminateRecord
      ? {
          terminateRequested: {
            activeProcesses: Number(terminateRecord.activeProcesses ?? 0),
            ...(terminateRecord.at !== undefined ? { at: String(terminateRecord.at) } : {}),
          },
        }
      : {}),
    errors: errorRecords.map((record) => ({
      ...(record.phase !== undefined ? { phase: String(record.phase) } : {}),
      ...(record.error !== undefined ? { error: String(record.error) } : {}),
      ...(record.uncertain !== undefined ? { uncertain: record.uncertain === true } : {}),
      ...(record.at !== undefined ? { at: String(record.at) } : {}),
    })),
    drainedProven: drainedRecord !== undefined,
    aliveLikely: records.length > 0 && drainedRecord === undefined && Number(lastAccounting?.activeProcesses ?? 0) > 0,
  };
}


// ── C4: POSIX process-group execution domain ──────────────────────────────────────────────────
// Containment contract, mirroring the Windows job supervisor: the target starts as a session
// leader (detached spawn ⇒ pgid == pid), teardown kills the whole `-pid` group, and "drained" is
// the OS-observed exit PLUS a failed `kill(-pid, 0)` liveness check afterwards. This is process-tree
// containment evidence, not a sandbox. The integration test runs on POSIX hosts and declares SKIP
// on Windows — this repo's gate never claims it verified.
export class PosixProcessGroupSupervisor {
  async launch(
    command: string,
    args: string[],
    options: { cwd: string; env: NodeJS.ProcessEnv },
  ): Promise<DomainLaunch> {
    if (process.platform === 'win32') {
      throw new WorkerNotStartedError('WORKER_DOMAIN_SUPERVISOR_UNSUPPORTED', 'posix-process-group 执行域只在 POSIX 上可用');
    }
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: true, // new session: the child leads its own process group (pgid == pid)
    });
    const pid = child.pid ?? 0;
    if (pid <= 0) {
      const error = new WorkerNotStartedError('WORKER_DOMAIN_SUPERVISOR_SPAWN_FAILED', 'no pid for detached target');
      child.once('error', () => undefined);
      child.kill('SIGKILL');
      throw error;
    }
    const supervisorExit = new Promise<number | null>((done) => {
      child.once('close', (code) => done(code));
    });
    let memoized: DomainProof | undefined;
    const proof = async (): Promise<DomainProof> => {
      if (memoized) return memoized;
      const exitCode = await supervisorExit;
      // Group liveness: ESRCH means nothing in the group remains (drained); EPERM means something
      // exists we may not signal (treat as alive); anything else is also alive.
      let groupAlive = false;
      try { process.kill(-pid, 0); groupAlive = true; } catch (error) {
        groupAlive = error instanceof Error && 'code' in error && (error as { code?: string }).code !== 'ESRCH';
      }
      memoized = {
        drained: exitCode !== null && !groupAlive,
        activeProcesses: groupAlive ? 1 : 0,
        exitCode,
        supervisorExit: exitCode,
      };
      return memoized;
    };
    return {
      child,
      pid,
      supervisorPid: pid, // the launcher IS the supervisor on POSIX (no helper process)
      terminate: () => {
        try { process.kill(-pid, 'SIGKILL'); } catch { /* already gone */ }
        try { child.kill('SIGKILL'); } catch { /* already gone */ }
      },
      supervisorExit: () => supervisorExit,
      proof,
    };
  }
}
// ── RUN-07: managed/native execution-domain governance ────────────────────────────────────────
// ADR-0014 的两个执行域：受管 Run 域由控制面独占治理（派发、凭据、审计、OS 排空证据），原生会话
// 域只承认 WorkSessionBindingRepository 的绑定关系，没有 OS 排空证明。两域不得交叉：受管 Run 只能
// 由受管域派发，原生会话不得写入受管 Run 事实。违规一律抛稳定码 RUN_EXECUTION_DOMAIN_VIOLATION
// （失败关闭，不猜测归属）。
export const EXECUTION_DOMAINS = ['managed', 'native'] as const;
export type ExecutionDomain = (typeof EXECUTION_DOMAINS)[number];
export const RUN_EXECUTION_DOMAIN_VIOLATION = 'RUN_EXECUTION_DOMAIN_VIOLATION';

/** Run 事实所属的执行域。记录体没有落库的执行域列：控制面创建的 Run 一直是受管 Run，缺省即
 *  managed；原生会话记录必须显式声明 native。未声明的其他值不是「缺省受管」，而是违规。 */
export function domainOfRun(run: object | null | undefined): ExecutionDomain {
  const declared = (run as { executionDomain?: unknown } | null | undefined)?.executionDomain;
  if (declared === undefined) return 'managed';
  if (declared === 'managed' || declared === 'native') return declared;
  throw new PlatformError(
    RUN_EXECUTION_DOMAIN_VIOLATION,
    `unknown executionDomain: ${String(declared)}`,
  );
}

/** 派发守卫：只有受管域可以派发受管 Run。原生会话域派发、或原生 Run 被控制面派发，都是越界。 */
export function assertDomainDispatch(
  run: object | null | undefined,
  domain: ExecutionDomain,
): void {
  const runDomain = domainOfRun(run);
  if (domain === 'managed' && runDomain === 'managed') return;
  throw new PlatformError(
    RUN_EXECUTION_DOMAIN_VIOLATION,
    `dispatch: domain=${domain} run=${runDomain}`,
  );
}

/** 写入守卫：Run 事实只能由它所属的执行域写入。原生会话写受管 Run（或受管域写原生会话事实）
 *  一律拒绝，绑定关系是原生会话产物进入治理的唯一入口。 */
export function assertDomainWrite(
  run: object | null | undefined,
  domain: ExecutionDomain,
): void {
  const runDomain = domainOfRun(run);
  if (runDomain === domain) return;
  throw new PlatformError(
    RUN_EXECUTION_DOMAIN_VIOLATION,
    `write: domain=${domain} run=${runDomain}`,
  );
}
