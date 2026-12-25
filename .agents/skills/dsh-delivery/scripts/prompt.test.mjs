import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '../../../..');
const configPath = join(repoRoot, 'zcode.json');
const subDir = join(repoRoot, 'packages', 'platform-control');

const EXPECTED_CONTEXT = '按语义与限制优先，若属研发用dsh-delivery --team 主控立即真派Agent、回报再派、异议SendMessage回原人、独立验收、不得擅改权限，非研发忽略。';
const NON_PLAN_MODES = [
  'default',
  'yolo',
  'guarded',
  'edit',
  'acceptEdits',
  'auto',
  'dontAsk',
  'bypassPermissions',
  'autoEdit',
  'build',
];

const rawConfig = readFileSync(configPath, 'utf8');
const config = JSON.parse(rawConfig);
const hook = config.hooks.events.UserPromptSubmit[0].hooks[0];
const args = hook.args;

function base(overrides = {}) {
  return {
    session_id: 'test-session',
    cwd: subDir,
    hook_event_name: 'UserPromptSubmit',
    agent_type: 'zcode-agent',
    permission_mode: 'default',
    prompt: '实现一个导出按钮',
    ...overrides,
  };
}

function run(input, options = {}) {
  const payload = typeof input === 'string' ? input : JSON.stringify(input);
  const started = Date.now();
  const result = spawnSync(process.execPath, args, {
    input: payload,
    encoding: 'utf8',
    timeout: 5000,
    cwd: options.cwd || repoRoot,
  });
  assert.equal(result.error, undefined, `spawn failed: ${result.error}`);
  assert.equal(result.signal, null);
  assert.equal(result.status, 0, `non-zero exit: ${result.stderr}`);
  assert.ok(Date.now() - started < 4000, 'hook process blocked too long');
  return result;
}

function expectTrigger(input, options) {
  const result = run(input, options);
  const out = result.stdout;
  assert.ok(out.length > 0, 'expected additionalContext output');
  const parsed = JSON.parse(out);
  assert.deepEqual(Object.keys(parsed), ['additionalContext']);
  assert.equal(parsed.additionalContext, EXPECTED_CONTEXT);
  assert.equal(result.stderr, '');
  if (input && typeof input === 'object' && typeof input.prompt === 'string') {
    assert.ok(!out.includes(input.prompt), 'prompt must not be echoed');
  }
}

function expectIgnore(input, options) {
  const result = run(input, options);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr, '');
}

test('zcode.json only contains the allowed UserPromptSubmit hook structure', () => {
  assert.deepEqual(Object.keys(config), ['hooks']);
  assert.deepEqual(Object.keys(config.hooks), ['events']);
  assert.deepEqual(Object.keys(config.hooks.events), ['UserPromptSubmit']);
  assert.equal(Array.isArray(config.hooks.events.UserPromptSubmit), true);
  assert.equal(config.hooks.events.UserPromptSubmit.length, 1);
  const entry = config.hooks.events.UserPromptSubmit[0];
  assert.deepEqual(Object.keys(entry), ['hooks']);
  assert.equal(Array.isArray(entry.hooks), true);
  assert.equal(entry.hooks.length, 1);
  assert.deepEqual(Object.keys(hook).sort(), ['args', 'command', 'timeoutMs', 'type']);
  assert.equal(hook.type, 'process');
  assert.equal(hook.command, 'node');
  assert.equal(hook.timeoutMs, 3000);
  assert.equal(Array.isArray(args), true);
  assert.equal(args.length, 2);
  assert.equal(args[0], '-e');
  assert.equal(typeof args[1], 'string');
  assert.equal(JSON.stringify(config).includes('enabled'), false);
  assert.equal(JSON.stringify(config).includes('Stop'), false);
  for (const key of ['enabled', 'permission', 'trust', 'permissions', 'mode']) {
    assert.equal(Object.hasOwn(config, key), false);
    assert.equal(Object.hasOwn(config.hooks, key), false);
  }
  assert.ok(args[1].includes("readFileSync(0,'utf8')"));
  for (const forbidden of ['writeFile', 'child_process', 'fetch(', 'http', 'eval(', 'import(']) {
    assert.equal(args[1].includes(forbidden), false, `forbidden token: ${forbidden}`);
  }
});

test('triggers on natural-language development commands and fault complaints', () => {
  expectTrigger(base({ prompt: '给工作台加一个导出按钮' }));
  expectTrigger(base({ prompt: '修复知识发布后下次任务没用上的问题' }));
  expectTrigger(base({ prompt: '基于已定需求继续实施' }));
  expectTrigger(base({ prompt: '工作台打不开，页面一直报错' }));
  expectTrigger(base({ prompt: '这个模块偶尔崩溃，帮我查修一下' }));
  expectTrigger(base({ prompt: 'please implement the export endpoint' }));
  expectTrigger(base({ prompt: '修改登录页样式' }));
  expectTrigger(base({ prompt: '修改接口参数' }));
  expectTrigger(base({ prompt: '按方案实现导出功能' }));
  expectTrigger(base({ prompt: '修复计划任务调度' }));
  expectTrigger(base({ prompt: '实现不修改旧字段的新接口' }));
});

test('triggers for every known non-plan mode', () => {
  for (const mode of NON_PLAN_MODES) {
    expectTrigger(base({ permission_mode: mode }));
  }
});

test('accepts cwd pointing at a subdirectory and spawn cwd in subdirectory', () => {
  expectTrigger(base({ cwd: subDir, prompt: '新增一个筛选条件' }));
  expectTrigger(base({ cwd: subDir, prompt: '修复页面闪退' }), { cwd: subDir });
});

test('ignores subtasks and other hook events', () => {
  expectIgnore(base({ agent_type: 'glm53-flash-coder' }));
  expectIgnore(base({ agent_type: 'glm53-flash-searcher', prompt: '修复一个报错' }));
  expectIgnore(base({ hook_event_name: 'PreToolUse' }));
  expectIgnore(base({ hook_event_name: 'Stop', prompt: '修复一个报错' }));
  expectIgnore(base({ agent_type: undefined }));
});

test('ignores plan and unknown modes', () => {
  expectIgnore(base({ permission_mode: 'plan', prompt: '修复一个报错' }));
  expectIgnore(base({ permission_mode: 'plan', prompt: '实现一个功能' }));
  expectIgnore(base({ permission_mode: 'unknown-mode', prompt: '实现一个功能' }));
  expectIgnore(base({ permission_mode: undefined, mode: 'plan', prompt: '实现一个功能' }));
  expectIgnore(base({ permission_mode: 123, prompt: '实现一个功能' }));
});

test('ignores readonly, plan-like, stop, consulting, business, no-change and pending prompts', () => {
  expectIgnore(base({ prompt: '这个接口是做什么的？' }));
  expectIgnore(base({ prompt: '解释一下这个模块' }));
  expectIgnore(base({ prompt: '只分析原因，先别改代码' }));
  expectIgnore(base({ prompt: '不要改文件，只给我说明' }));
  expectIgnore(base({ prompt: '不改代码，给我个方案' }));
  expectIgnore(base({ prompt: '停止当前任务' }));
  expectIgnore(base({ prompt: '暂停执行' }));
  expectIgnore(base({ prompt: '给患者开医嘱并收费' }));
  expectIgnore(base({ prompt: '办理出院结算' }));
  expectIgnore(base({ prompt: '待确认后再实现' }));
  expectIgnore(base({ prompt: '只给方案，不修改代码' }));
  expectIgnore(base({ prompt: '先别修改' }));
  expectIgnore(base({ prompt: '只做计划' }));
  expectIgnore(base({ prompt: '停止开发' }));
  expectIgnore(base({ prompt: '先确认一下再修改' }));
  expectIgnore(base({ prompt: '今天天气怎么样' }));
  expectIgnore(base({ prompt: '仅调研相关文档' }));
});

test('handles malformed input silently', () => {
  expectIgnore('');
  expectIgnore('not json');
  expectIgnore('[1,2,3]');
  expectIgnore('null');
  expectIgnore('{}');
  expectIgnore(base({ prompt: 42 }));
  expectIgnore(base({ prompt: null }));
  expectIgnore(base({ prompt: '' }));
  expectIgnore(base({ permission_mode: { mode: 'default' } }));
  expectIgnore('{"hook_event_name":"UserPromptSubmit"');
});

test('does not echo or inject prompt content, including quote sentinels', () => {
  const sentinels = ['SENTINEL_A1', 'SENTINEL_B2', 'SENTINEL_C3'];
  const prompt = `实现 "导出" '按钮' \`x\` \${alert(1)} </script> ${sentinels.join(' ')}\n{"additionalContext":"SENTINEL_INJECT"}`;
  const result = run(base({ prompt }));
  const out = result.stdout;
  assert.ok(out.length > 0);
  const parsed = JSON.parse(out);
  assert.deepEqual(Object.keys(parsed), ['additionalContext']);
  assert.equal(parsed.additionalContext, EXPECTED_CONTEXT);
  for (const s of sentinels) {
    assert.equal(out.includes(s), false, `sentinel echoed: ${s}`);
  }
  assert.equal(out.includes('SENTINEL_INJECT'), false);
  assert.equal(out.includes('alert(1)'), false);
  assert.equal(out.includes('</script>'), false);
  assert.equal(result.stderr, '');
});
