// ISO-01 本机取证的主机探针：完整性级别与管理员组（whoami /groups）、NTFS 拒写实测（Everyone
// SID 的 deny ACE + PowerShell 写入）、域 SID 拒写对照（预期 1789，本机域信任故障，不算证据）。
// 全部免管理员；每一步的命令与退出码写进 host-probes.log。临时目录只建/只删自己 mkdtemp 出来的。
import { spawn } from 'node:child_process';
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

// 契约：ADMINISTRATORS_GROUP_SID / INTEGRITY_SID_PATTERN → 解析 whoami 输出用的固定 SID 依据，
// 与本地化文案无关。
const ADMINISTRATORS_GROUP_SID = 'S-1-5-32-544';
const INTEGRITY_SID_PATTERN = /S-1-16-\d+/;
const EVERYONE_DENY_ACE = '*S-1-1-0:(OI)(CI)(W)';
const EVERYONE_SID = '*S-1-1-0';

/** 契约：systemTool(name) → System32 下的工具全路径。必须用全路径：从 Git Bash 环境起子进程时
 *  裸 `whoami` 会被 Git Bash 自带的 Unix whoami 截胡（不认 /groups），Windows 工具一律走 System32。 */
const systemTool = (name) => join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', name);

/** 契约：runCommand(command, args) → { exitCode, output }。子进程 stdout 与 stderr 合并；起不来
 *  按 exitCode null 记录（探针失败是证据的一部分，如实记录，不抛）。 */
function runCommand(command, args) {
  return new Promise((resolvePromise) => {
    const child = spawn(command, args, { windowsHide: true });
    const chunks = [];
    const collect = (chunk) => chunks.push(chunk);
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);
    const finish = (exitCode) => resolvePromise({ exitCode, output: Buffer.concat(chunks).toString('utf8') });
    child.on('error', () => finish(null));
    child.on('close', (code) => finish(code));
  });
}

// 契约：runPowerShell(script) → 同 runCommand；固定 -NoProfile -NonInteractive，避免加载用户配置。
const runPowerShell = (script) => runCommand('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script]);

/** 契约：psSingleQuoted(text) → PowerShell 单引号字面量（内部 ' 翻倍转义）。 */
const psSingleQuoted = (text) => `'${text.replace(/'/g, "''")}'`;

// 契约：writeScript(dir) / listScript(dir) / readScript(file) → 三段探测 PowerShell：写（预期
// DENIED）、列目录与读拒写前就存在的文件（预期 ALLOWED，拒写只拒 W 不拒 R）。每个 cmdlet 都要
// -ErrorAction Stop：PowerShell 的访问拒绝默认是非终止错误，不拦下来 catch 就会误报 ALLOWED
// （首轮实测踩过：Get-ChildItem 被拒仍打印 count=0）。
const writeScript = (dir) => `try { Set-Content -LiteralPath ${psSingleQuoted(join(dir, 'probe-write.txt'))} -Value 'x' -ErrorAction Stop; 'WRITE_ALLOWED' } catch { 'WRITE_DENIED: ' + $_.Exception.GetType().FullName }`;
const listScript = (dir) => `try { $count = @(Get-ChildItem -LiteralPath ${psSingleQuoted(dir)} -Force -ErrorAction Stop).Count; 'LIST_ALLOWED count=' + $count } catch { 'LIST_DENIED: ' + $_.Exception.GetType().FullName }`;
const readScript = (file) => `try { $text = Get-Content -Raw -LiteralPath ${psSingleQuoted(file)} -ErrorAction Stop; 'READ_ALLOWED len=' + $text.Length } catch { 'READ_DENIED: ' + $_.Exception.GetType().FullName }`;

/** 契约：parseWhoamiGroups(output) → { integrity: { sid, label } | null, isAdminGroup }。
 *  integrity 取含 S-1-16-* 的那一行（完整性级别），label 是该行组名 \ 后到连续空白前的文本；
 *  isAdminGroup 按 SID 判断，不看本地化组名。 */
export function parseWhoamiGroups(output) {
  const line = output.split(/\r?\n/).find((candidate) => INTEGRITY_SID_PATTERN.test(candidate)) ?? null;
  const integrity = line
    ? { sid: INTEGRITY_SID_PATTERN.exec(line)[0], label: /\\(.+?)\s{2,}/.exec(line)?.[1] ?? null }
    : null;
  return { integrity, isAdminGroup: output.includes(ADMINISTRATORS_GROUP_SID) };
}

/** 契约：extractDomainSid(output) → 当前用户 SID 去掉最后一节 RID（域 SID），解析不出返回 null。
 *  本机 SID（如 S-1-5-18，节不足 5）不当作有域 SID。 */
export function extractDomainSid(output) {
  const sid = /S-1-\d+(?:-\d+)+/.exec(output)?.[0] ?? null;
  if (!sid) return null;
  const parts = sid.split('-');
  return parts.length >= 5 ? parts.slice(0, -1).join('-') : null;
}

// 契约：probeNtfsDenyWrite(log) → NTFS 拒写实测。在系统临时目录 mkdtemp 建一个目录，先放一个
// readme.txt（拒写前的既有文件），加 Everyone deny 写 ACE 后依次实测：写入（预期 DENIED）、
// 列目录与读（预期 ALLOWED）；再 remove ACE。finally 只删这一个临时目录。writeDenied=true 才算
// 「拒写生效」。
async function probeNtfsDenyWrite(log) {
  const dir = mkdtempSync(join(tmpdir(), 'iso01-ntfs-deny-'));
  try {
    const readmePath = join(dir, 'readme.txt');
    writeFileSync(readmePath, 'iso-01 ntfs deny probe\n');
    log(`[NTFS拒写] 临时目录 ${dir}（收尾只删这一个）`);
    const deny = await runCommand(systemTool('icacls.exe'), [dir, '/deny', EVERYONE_DENY_ACE]);
    log(`[NTFS拒写] icacls <dir> /deny "${EVERYONE_DENY_ACE}" → exit=${deny.exitCode}`);
    const write = await runPowerShell(writeScript(dir));
    log(`[NTFS拒写] 写入 → ${write.output.trim()}（exit=${write.exitCode}）`);
    const list = await runPowerShell(listScript(dir));
    log(`[NTFS拒写] 列目录 → ${list.output.trim()}（exit=${list.exitCode}）`);
    const read = await runPowerShell(readScript(readmePath));
    log(`[NTFS拒写] 读既有 readme.txt → ${read.output.trim()}（exit=${read.exitCode}）`);
    const remove = await runCommand(systemTool('icacls.exe'), [dir, '/remove:d', EVERYONE_SID]);
    log(`[NTFS拒写] icacls <dir> /remove:d "${EVERYONE_SID}" → exit=${remove.exitCode}`);
    const writeResult = write.output.trim();
    return {
      denyAce: EVERYONE_DENY_ACE,
      icaclsDenyExitCode: deny.exitCode,
      writeResult,
      listResult: list.output.trim(),
      readResult: read.output.trim(),
      removeAceExitCode: remove.exitCode,
      writeDenied: writeResult.startsWith('WRITE_DENIED:'),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// 契约：probeDomainSidDeny({ log, domainSid }) → 域 SID 拒写对照。同样 mkdtemp 一个目录，按当前
// 用户的域 SID 加拒写；本机域信任故障时 icacls 返回 1789、拒绝加不上，写入不受影响——如实记录，
// 注明「未生效，不算证据」。finally 只删这一个临时目录。
async function probeDomainSidDeny({ log, domainSid }) {
  if (!domainSid) {
    log('[域SID对照] 未解析出当前用户域 SID，对照未执行');
    return { domainSid: null, icaclsDenyExitCode: null, writeResult: 'SKIPPED', effective: false, note: '未解析出当前用户域 SID，对照未执行，不算证据' };
  }
  const dir = mkdtempSync(join(tmpdir(), 'iso01-domain-deny-'));
  try {
    writeFileSync(join(dir, 'readme.txt'), 'iso-01 domain sid deny probe\n');
    const deny = await runCommand(systemTool('icacls.exe'), [dir, '/deny', `*${domainSid}:(OI)(CI)(W)`]);
    log(`[域SID对照] icacls <dir> /deny "*${domainSid}:(OI)(CI)(W)" → exit=${deny.exitCode}（预期 1789：本机域信任故障）`);
    const write = await runPowerShell(writeScript(dir));
    log(`[域SID对照] 写入 → ${write.output.trim()}（exit=${write.exitCode}）`);
    const effective = deny.exitCode === 0 && write.output.trim().startsWith('WRITE_DENIED:');
    return {
      domainSid,
      icaclsDenyExitCode: deny.exitCode,
      writeResult: write.output.trim(),
      effective,
      note: effective ? '域 SID 拒写生效（与本机历史 1789 不符）' : `icacls 退出码 ${deny.exitCode}（非 0），拒绝未生效，不算证据`,
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// 契约：runHostProbes(logPath) → { integrityLevel, isAdminGroup, ntfsDenyWrite, domainSidDeny }。
// 每一步的命令、输出与退出码追加进 logPath（host-probes.log）。不做需要管理员或第二个账户的项。
export async function runHostProbes(logPath) {
  const log = (text) => appendFileSync(logPath, `${text}\n`);
  log(`# ISO-01 主机探针 ${new Date().toISOString()}`);
  const groups = await runCommand(systemTool('whoami.exe'), ['/groups']);
  log(`[whoami /groups] exit=${groups.exitCode}\n${groups.output.trim()}`);
  const parsedGroups = parseWhoamiGroups(groups.output);
  const user = await runCommand(systemTool('whoami.exe'), ['/user']);
  log(`[whoami /user] exit=${user.exitCode}\n${user.output.trim()}`);
  const domainSid = extractDomainSid(user.output);
  log(`[域SID] 当前用户域 SID=${domainSid ?? '未解析出'}`);
  const ntfsDenyWrite = await probeNtfsDenyWrite(log);
  const domainSidDeny = await probeDomainSidDeny({ log, domainSid });
  log('[探针完成] 需要管理员或第二个账户的项（低权账户创建、跨用户读、系统防火墙、Job Object 部署）未做，进 limitations');
  return { integrityLevel: parsedGroups.integrity, isAdminGroup: parsedGroups.isAdminGroup, ntfsDenyWrite, domainSidDeny };
}
