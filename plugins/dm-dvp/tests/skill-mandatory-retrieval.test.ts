/** 智能体说明（skill）合同：写簿前强制完成知识检索并留痕、临床业务标准口径、移除旧的按需检索口径；
 *  正文不含 token/密码与本机路径。测试只检查随包注册的技能文本，不读外部文件或真实项目数据。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import type { Context } from '@deepseek-ai/cordis';
import { apply } from '../src/index.ts';

interface SkillRegistration {
  name: string;
  description: string;
  content: string;
  source?: string;
  invocation?: { modelInvocable: boolean; userInvocable: boolean };
}

function registeredSkill(): SkillRegistration {
  const skills: SkillRegistration[] = [];
  const ctx = {
    clinicalKnowledge: {
      registerContribution: () => () => {},
      registerValidator: () => () => {},
      registerAgentManifest: () => {},
      importSeeds: () => ({}),
    },
    effect: () => {},
    inject: () => {},
    skills: {
      register: (skill: SkillRegistration) => {
        skills.push(skill);
        return () => {};
      },
    },
    tools: { register: () => {} },
  };
  apply(ctx as unknown as Context);
  const skill = skills.find((entry) => entry.name === 'dm-dvp');
  assert.ok(skill, 'apply 必须注册 dm-dvp 技能');
  return skill;
}

test('skill 要求写任何规则前先完成五个主题检索并如实记录零命中', () => {
  const content = registeredSkill().content;
  for (const phrase of [
    '必须先完成知识检索',
    '五个主题',
    'template、firewhen、protocol、uat、cases',
    'platform_knowledge_search（pluginId=dm-dvp）',
    '零命中',
    '已检索、零命中',
    '未完成检索不得调用 dm_dvp_write_workbook 与 dm_dvp_coverage_plan',
  ]) {
    assert.ok(content.includes(phrase), `skill 正文缺少必需内容：${phrase}`);
  }
});

test('skill 把工具顺序改为写簿与写应写清单前的硬约束', () => {
  const content = registeredSkill().content;
  assert.ok(content.includes('能力与顺序可自选'));
  assert.ok(content.includes('硬约束'));
  assert.ok(content.includes('dm_dvp_write_workbook 与 dm_dvp_coverage_plan 会校验本 Run 的检索记录'));
  assert.ok(content.includes('没有记录会拒绝'));
});

test('skill 写明临床业务标准口径（SDTM 命名、ISO 8601、受控术语、编码链与访视）', () => {
  const content = registeredSkill().content;
  for (const phrase of [
    'DVP 字段 OID 命名遵循 SDTM 变量名',
    '2 位域代码前缀 + 后缀',
    '不超过 8 字符',
    'ISO 8601',
    '部分日期',
    '日期核查不得假定必为完整日期',
    '--STAT 用 NOT DONE',
    'F / M / INTERSEX / U',
    '单位取值用 UCUM 规范化子集',
    '访视名由申办方自定义，同一项目内保持一致',
    'AETERM → AEMODIFY → AEDECOD',
    'MedDRA 首选术语',
    'AEBODSYS',
  ]) {
    assert.ok(content.includes(phrase), `skill 正文缺少标准口径：${phrase}`);
  }
  for (const stale of ['CDISC UNIT 码表', '访视名由项目自定义、全库一致']) {
    assert.equal(content.includes(stale), false, `skill 正文不得保留未核实口径：${stale}`);
  }
});

test('skill 不再保留按需检索与无适用方法可直接编写留空的旧口径', () => {
  const content = registeredSkill().content;
  assert.equal(content.includes('可直接编写，知识引用留空'), false, '旧的留空豁免必须移除');
  assert.equal(content.includes('没有必须遵循的工具调用流水线'), false, '旧的无流水线表述必须替换');
  assert.equal(content.includes('按需检索本 Run 固定快照中的 ACTIVE 方法'), false, '按需检索口径必须替换');
});

test('skill 正文不含 token、密码或本机文件系统路径', () => {
  const content = registeredSkill().content;
  assert.doesNotMatch(content, /token|密码|password|passwd|secret|api[_-]?key|bearer/i);
  assert.doesNotMatch(content, /[A-Za-z]:[\\/]/);
  assert.doesNotMatch(content, /(?:^|[\s`'"(])(?:\/Users\/|\/home\/|\/tmp\/|\/var\/)/);
  assert.doesNotMatch(content, /file:\/\//);
});
