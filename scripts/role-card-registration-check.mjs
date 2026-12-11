// WP-04 角色卡逐包注册门禁入口：只做接线——读每个插件的应用与知识清单、加载平台字典与 2.0 卡、
// 调用纯校验（scripts/lib/role-card-registration.mjs）并按结果给退出码；不含任何规则逻辑。
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { checkRoleCardRegistrations } from './lib/role-card-registration.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const libPath = join(repoRoot, 'packages', 'platform-knowledge', 'lib', 'role-cards', 'index.js');

function loadJson(path, label, problems) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    problems.push(`${label}: 无法读取或解析（${error.message}）`);
    return null;
  }
}

async function loadPlatformRoleCards() {
  // 与 scripts/clinical-qc-readiness.mjs 同一方式加载构建产物；缺失时提示先构建。
  if (!existsSync(libPath)) {
    return { failure: 'packages/platform-knowledge/lib/role-cards/index.js 缺失，请先在 packages/platform-knowledge 执行 npm run build' };
  }
  const roleCards = await import(pathToFileURL(libPath).href);
  const dictionary = roleCards.loadRoleDictionary();
  const cards = roleCards.ROLE_CARDS_V2.map((card) => roleCards.parseRoleCardV2(card, dictionary));
  return { dictionary, cards };
}

function loadPlugins() {
  const pluginsRoot = join(repoRoot, 'plugins');
  const problems = [];
  const plugins = readdirSync(pluginsRoot).sort().flatMap((directory) => {
    const application = loadJson(join(pluginsRoot, directory, 'application.json'), `${directory}/application.json`, problems);
    const manifest = loadJson(join(pluginsRoot, directory, 'knowledge', 'manifest.json'), `${directory}/knowledge/manifest.json`, problems);
    if (!application || !manifest) return [];
    return [{
      pluginId: manifest.pluginId,
      applicationId: application.appId,
      knowledgePluginId: application.knowledgePluginId,
      requirements: manifest.clinicalRoleRequirements ?? [],
    }];
  });
  return { plugins, problems };
}

async function main() {
  const roleCardInputs = await loadPlatformRoleCards();
  if (roleCardInputs.failure) {
    console.error(`role-card-registration-check: FAIL — ${roleCardInputs.failure}`);
    return 1;
  }
  const { plugins, problems: readProblems } = loadPlugins();
  const problems = [
    ...readProblems,
    ...checkRoleCardRegistrations({ dictionary: roleCardInputs.dictionary, cards: roleCardInputs.cards, plugins }),
  ];
  for (const plugin of plugins) {
    const summary = plugin.requirements.map((requirement) => `${requirement.id}@${requirement.version}`).join(', ') || '无角色需求';
    console.log(`role-card-registration-check: ${plugin.pluginId}（${plugin.applicationId}）→ ${summary}`);
  }
  if (problems.length === 0) {
    console.log(`role-card-registration-check: PASS（${plugins.length} 个插件、${roleCardInputs.cards.length} 张 2.0 卡、字典 ${roleCardInputs.dictionary.roles.length} 个岗位）`);
    return 0;
  }
  for (const problem of problems) console.error(`role-card-registration-check: FAIL — ${problem}`);
  return 1;
}

process.exit(await main());
