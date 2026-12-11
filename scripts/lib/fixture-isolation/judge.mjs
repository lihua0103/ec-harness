// judge.mjs —— 汇总判定：把「资产列举 + 生成侧引用 + scripts 引用比对允许清单 + 清单声明」
// 四步串起来，三类问题全部为空判 PASS，否则 FAIL。允许清单从入参传入，不在本文件写死。
import { listReviewerAssets } from './assets.mjs';
import { scanGenerationSide, scanScripts } from './scan.mjs';
import { checkManifests } from './manifest.mjs';

/** 契约：脚本引用是否已登记在 allowedConsumers（按相对仓库根的 posix 路径精确匹配 file 字段）。 */
function isAllowedConsumer(scriptFile, allowedConsumers) {
  return allowedConsumers.some((entry) => entry.file === scriptFile);
}

/** 契约：汇总评阅侧资产隔离检查；生成侧引用、未登记脚本引用、清单声明三类全空 → verdict 为 PASS。 */
export function judgeFixtureIsolation({ root, fixturesRoot, allowedConsumers }) {
  const reviewerAssets = listReviewerAssets(fixturesRoot);
  const generationReferences = scanGenerationSide(root);
  const unallowedScriptReferences = scanScripts(root).filter((hit) => !isAllowedConsumer(hit.file, allowedConsumers));
  const manifestProblems = checkManifests(fixturesRoot, reviewerAssets);
  const allClear = generationReferences.length === 0
    && unallowedScriptReferences.length === 0
    && manifestProblems.length === 0;
  return {
    verdict: allClear ? 'PASS' : 'FAIL',
    reviewerAssets,
    generationReferences,
    unallowedScriptReferences,
    manifestProblems,
  };
}
