/** 人工 ALS 基线母本登记：复用通用模板登记逻辑，插件固定为 edc-build。 */
import { ensureBaselineTemplate, sha256OfFile } from '../dvp-learning-round/baseline.mjs';

export { sha256OfFile };

export function ensureEdcBaseline({ client, baselinePath, sourceProject, sha256 }) {
  return ensureBaselineTemplate({
    client,
    baselinePath,
    sourceProject,
    sha256,
    pluginId: 'edc-build',
    note: `${sourceProject} EDC 学习轮人工 ALS 基线`,
  });
}
