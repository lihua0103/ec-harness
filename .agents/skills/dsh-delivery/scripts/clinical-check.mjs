// 临床 Agent 研发管线结构校验 CLI：stdin 读严格 JSON {run,revision,events}，按序重放完成事件。
// 管线固定：ac→arch∥cases→answer→archCheck∥caseCheck→feasible→build→review→eval∥product。
// 仅做结构检查（版本递增、按 ID 一人一岗绑定、依赖顺序、证据全历史唯一），不派工、不验真。
// 复用 team.validateEventShape（attempt 由内部构造，外部不接收）与 team.depsPass。
import { validateEventShape, depsPass } from './team.mjs';
import process from 'node:process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const RUN_RE = /^R[1-9]\d*$/;
const AGENT_RE = /^A[1-9]\d*$/;
const INPUT_KEYS = ['run', 'revision', 'events'];
const EVENT_KEYS = ['id', 'revision', 'actor', 'status', 'evidence'];
// 临床管线只接收完成事件；START/REOPEN 不入内
const COMPLETION_STATUSES = ['PASS', 'FAIL', 'BLOCKED'];
// 阶段 id → 岗位与直接依赖；岗位与 actor 1:1 绑定，绑定跨版本持续有效（旧开发不得换岗）
const PIPELINE = {
  ac: { role: 'product', needs: [] },
  arch: { role: 'architecture', needs: ['ac'] },
  cases: { role: 'testing', needs: ['ac'] },
  answer: { role: 'product', needs: ['arch', 'cases'] },
  archCheck: { role: 'architecture', needs: ['answer'] },
  caseCheck: { role: 'testing', needs: ['answer'] },
  feasible: { role: 'development', needs: ['archCheck', 'caseCheck'] },
  build: { role: 'development', needs: ['feasible'] },
  review: { role: 'review', needs: ['build'] },
  eval: { role: 'testing', needs: ['review'] },
  product: { role: 'product', needs: ['review'] },
};
const NODE_IDS = Object.keys(PIPELINE);
const STATE_READY = 'READY_FOR_HUMAN_REVIEW';
const STATE_PROGRESS = 'IN_PROGRESS';
const STATE_INVALID = 'INVALID';

const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);
const isPositiveInt = (value) => typeof value === 'number' && Number.isInteger(value) && value >= 1;
// 错误文案固定，不携带任何输入值
const fail = () => { throw new Error('临床管线结构校验未通过'); };

/** 顶层输入校验：仅 {run,revision,events}，run 与 revision 受控。 */
function validateClinicalInput(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) fail();
  for (const key of Object.keys(input)) if (!INPUT_KEYS.includes(key)) fail();
  for (const key of INPUT_KEYS) if (!hasOwn(input, key)) fail();
  if (typeof input.run !== 'string' || !RUN_RE.test(input.run)) fail();
  if (!isPositiveInt(input.revision)) fail();
  if (!Array.isArray(input.events)) fail();
  return input;
}

/** 单个事件校验：仅完成事件，attempt 在内部构造后交 team.validateEventShape 复核形状。 */
function normalizeClinicalEvent(run, raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail();
  for (const key of Object.keys(raw)) if (!EVENT_KEYS.includes(key)) fail();
  for (const key of EVENT_KEYS) if (!hasOwn(raw, key)) fail();
  if (!COMPLETION_STATUSES.includes(raw.status)) fail();
  if (!isPositiveInt(raw.revision)) fail();
  if (!NODE_IDS.includes(raw.id)) fail();
  // 严格 string 判定：数组经 toString 协变会绕过正则；evidence 的 E 格式规则仍由 team.validateEventShape 执行
  if (typeof raw.actor !== 'string' || !AGENT_RE.test(raw.actor)) fail();
  if (typeof raw.evidence !== 'string') fail();
  validateEventShape({
    id: raw.id,
    status: raw.status,
    attempt: `${run}/${raw.id}/${raw.revision}`,
    actor: raw.actor,
    evidence: raw.evidence,
  });
  return raw;
}

function createClinicalNodes() {
  const nodes = new Map();
  for (const id of NODE_IDS) nodes.set(id, { id, needs: PIPELINE[id].needs, status: null });
  return nodes;
}

/** 按序重放：返回 {latest,complete,missing}；非法结构一律抛错。 */
function replayClinical(events, run) {
  const nodes = createClinicalNodes();
  const nodeActor = new Map(); // 阶段 id → actor：按 ID 绑定一人，跨版本不复绑
  const actorRole = new Map(); // 一人一岗：actor → 岗位
  const roleActor = new Map(); // 一岗一人：岗位 → actor（build 须与 feasible 同人、eval 须原测试）
  const evidence = new Set(); // 证据全历史唯一，跨版本旧 E 禁复用
  let current = null;
  let sealed = false; // 当前版本已出现 FAIL/BLOCKED，不能继续放行
  for (const raw of events) {
    const event = normalizeClinicalEvent(run, raw);
    if (current === null) {
      if (event.revision !== 1 || event.id !== 'ac') fail(); // 首版为 1 且从 ac 起步
      current = event.revision;
    } else if (event.revision === current + 1) {
      if (event.id !== 'ac') fail(); // 新版只能 revision+1 且从 ac 起步
      current = event.revision;
      sealed = false;
      for (const node of nodes.values()) node.status = null; // 作废旧版所有节点
    } else if (event.revision !== current) {
      fail(); // 版本回退或跳号
    }
    if (sealed) fail(); // 失败/阻塞版本不能继续放行
    const node = nodes.get(event.id);
    const { role } = PIPELINE[event.id];
    if (node.status !== null) fail(); // 同版本重复节点
    if (nodeActor.has(event.id) && nodeActor.get(event.id) !== event.actor) fail(); // 错人
    if (actorRole.has(event.actor) && actorRole.get(event.actor) !== role) fail(); // 一人一岗
    if (roleActor.has(role) && roleActor.get(role) !== event.actor) fail(); // 一岗一人
    if (evidence.has(event.evidence)) fail(); // 旧 E 禁复用
    if (!depsPass(nodes, node)) fail(); // 跳步/依赖未收齐
    node.status = event.status;
    nodeActor.set(event.id, event.actor);
    actorRole.set(event.actor, role);
    roleActor.set(role, event.actor);
    evidence.add(event.evidence);
    if (event.status !== 'PASS') sealed = true;
  }
  const missing = NODE_IDS.filter((id) => nodes.get(id).status !== 'PASS');
  return { latest: current, complete: missing.length === 0, missing };
}

/** 入口纯函数：{run,revision,events} → {complete,missing}；非法结构抛固定错误。 */
export function checkClinical(input) {
  const { run, revision, events } = validateClinicalInput(input);
  const replayed = replayClinical(events, run);
  const latest = events.length > 0 ? replayed.latest : 1;
  if (revision !== latest) fail(); // 外层 revision 必须等于最新版本
  return { complete: replayed.complete, missing: replayed.missing };
}

function readStdin() {
  return new Promise((resolveChunk, reject) => {
    let raw = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => {
      raw += chunk;
    });
    process.stdin.on('error', () => reject(new Error()));
    process.stdin.on('end', () => resolveChunk(raw));
  });
}

/** CLI 薄入口：stdin JSON → checkClinical → 固定状态 JSON；非法/缺步均非 0 退出。 */
export async function main() {
  let result = null;
  try {
    result = checkClinical(JSON.parse(await readStdin()));
  } catch {
    result = null;
  }
  if (!result) {
    process.stdout.write(`${JSON.stringify({ state: STATE_INVALID })}\n`);
    process.exitCode = 2;
    return;
  }
  if (result.complete) {
    process.stdout.write(`${JSON.stringify({ state: STATE_READY })}\n`);
    return;
  }
  process.stdout.write(`${JSON.stringify({ state: STATE_PROGRESS, missing: result.missing })}\n`);
  process.exitCode = 1;
}

const invokedDirectly = Boolean(process.argv[1]) && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) main();
