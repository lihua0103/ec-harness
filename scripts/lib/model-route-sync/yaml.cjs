// 从上游 config-editor 包目录解析 yaml 库（仓库根按 scripts 目录位置计算，不随 --root 变化）。
const { createRequire } = require('node:module');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');

function loadYaml() {
  const anchor = path.join(
    REPO_ROOT,
    'upstream',
    'deepseek-harness-git',
    'packages',
    'boot',
    'config-editor',
    'package.json',
  );
  return createRequire(anchor)('yaml');
}

module.exports = { loadYaml };
