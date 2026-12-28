/** dm_dvp_methods 的 topic 归类：不设硬枚举，把枚举值、别名、自然语言归入方法主题，归不进去检索全部主题。
 *  背景（2026-11-24 真实会话）：topic 只接受 5 个枚举值，模型 15 次传入自然语言描述被 INVALID_ARGS 挡回并反复重试。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolveMethodTopic, ALL_METHOD_TOPICS, METHOD_TOPICS, METHOD_TOPIC_MAP } from '../src/knowledge-seeds.js';

test('枚举值精确命中', () => {
  for (const topic of METHOD_TOPICS) {
    assert.deepEqual(resolveMethodTopic(topic), { topic, matched: 'exact', topics: METHOD_TOPIC_MAP[topic] });
  }
  assert.equal(resolveMethodTopic('  Template ').topic, 'template', '大小写与首尾空白不敏感');
});

test('别名与自然语言描述按关键词归类，不报错', () => {
  const cases: Array<[unknown, string]> = [
    ['fire-when 方言', 'firewhen'],
    ['fire when 怎么写', 'firewhen'],
    ['模板里 Edit Checks 的列语义', 'template'],
    ['方案 PDF 抽取要注意什么', 'protocol'],
    ['UAT 用例和边界', 'uat'],
    ['帮我看看用例设计', 'cases'],
    ['请检索 template 相关的写法', 'template'],
  ];
  for (const [raw, topic] of cases) {
    const r = resolveMethodTopic(raw);
    assert.equal(r.topic, topic, `${JSON.stringify(raw)} → ${topic}`);
    assert.equal(r.matched, 'alias');
    assert.deepEqual(r.topics, METHOD_TOPIC_MAP[topic as keyof typeof METHOD_TOPIC_MAP]);
  }
});

test('没给或归不进去：检索全部主题并如实标记', () => {
  for (const raw of [undefined, null, '', '   ', '日期核对的最佳实践是什么']) {
    const r = resolveMethodTopic(raw);
    assert.equal(r.topic, null, `${JSON.stringify(raw)} 不强行归类`);
    assert.equal(r.matched, 'all');
    assert.deepEqual(r.topics, ALL_METHOD_TOPICS);
  }
  // 2026-12-27：主题全集以插件知识清单（manifest taxonomy.topics）为准，不在代码里写死；
  // 此前写死的 5 组并集漏掉 standards 与 change-mark，属于真实检索缺口。
  const manifest = JSON.parse(readFileSync(new URL('../knowledge/manifest.json', import.meta.url), 'utf8')) as { taxonomy: { topics: string[] } };
  assert.deepEqual(ALL_METHOD_TOPICS, manifest.taxonomy.topics, '全部主题 = 清单声明');
  for (const topic of ['standards', 'change-mark']) assert.ok(ALL_METHOD_TOPICS.includes(topic), `清单主题 ${topic} 必须在全部主题里`);
});

test('清单声明但不在 5 个方法主题组里的知识主题按精确值命中（声明多少认多少）', () => {
  for (const topic of ['standards', 'change-mark', 'design', 'writer']) {
    assert.deepEqual(resolveMethodTopic(topic), { topic, matched: 'exact', topics: [topic] });
  }
  // 方法主题组名保持原口径：组名精确值展开为组内全部知识主题。
  assert.deepEqual(resolveMethodTopic('template'), { topic: 'template', matched: 'exact', topics: METHOD_TOPIC_MAP.template });
});

test('方法主题组来自 manifest taxonomy.topicGroups（数据驱动，不在代码写死常量）', () => {
  const manifest = JSON.parse(readFileSync(new URL('../knowledge/manifest.json', import.meta.url), 'utf8')) as {
    taxonomy: { topics: string[]; topicGroups: Record<string, string[]> };
  };
  assert.deepEqual([...METHOD_TOPICS], Object.keys(manifest.taxonomy.topicGroups), '组名顺序与清单一致');
  assert.deepEqual(METHOD_TOPIC_MAP, manifest.taxonomy.topicGroups, '组内容与清单一致');
  for (const topics of Object.values(manifest.taxonomy.topicGroups)) {
    assert.ok(topics.length > 0);
    for (const topic of topics) {
      assert.ok(manifest.taxonomy.topics.includes(topic), `组内主题 ${topic} 必须在 taxonomy.topics 声明`);
    }
  }
  const source = readFileSync(new URL('../src/knowledge-seeds.ts', import.meta.url), 'utf8');
  assert.equal(source.includes("['template', 'firewhen', 'protocol', 'uat', 'cases']"), false, '不再硬编码 5 组常量');
  assert.ok(source.includes('taxonomy?.topicGroups'), '组定义改读 manifest');
});

test('工具参数不再用 enum/required 把校验挡在执行之前', () => {
  const host = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8');
  const block = host.slice(host.indexOf("name: 'dm_dvp_methods'"), host.indexOf("name: 'dm_dvp_materialize_card'"));
  const topicParam = block.slice(block.indexOf('topic: {'), block.indexOf('scenarioFamily: {'));
  assert.ok(topicParam.length > 0, '找到 topic 参数定义');
  assert.ok(!/enum:/.test(topicParam), 'topic 不再是硬枚举');
  assert.ok(!/required: true/.test(topicParam), 'topic 不再必填');
  assert.match(topicParam, /自然语言/, '参数说明告知可以直接描述');
  assert.match(block, /resolveMethodTopic\(args\.topic\)/, '执行时归类');
  assert.match(block, /validTopics/, '结果如实给出可选主题名');
});
