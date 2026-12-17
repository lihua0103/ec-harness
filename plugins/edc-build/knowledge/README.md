# edc-build 知识种子

来源：2026-12-15 起，真实 DBD 人工 ALS 与 AI 版对比沉淀的经验（安全抽象）。处理方式一致度以 `edc_build_benchmark` 现行盲定义口径为准，实测数字见插件 README「基准与实测」；早期自拟清单得出的数字已作废，不再引用。种子为安全抽象（不含项目号、受试者、真实业务值、文件路径），经 `captureSafeAbstract` 入库止于 CANDIDATE（platform-knowledge/src/access.ts:72），激活另走 claims/coverage 与操作者验收。族标签在 `src/knowledge-seeds.ts` 的 `cardMeta.appliesTo.edcFamilies`（EDC_BUILD_SEED_FAMILIES），manifest 只列 knowledgeId/topics；检索侧 `filterDeclaredEdc` 按族收窄。三工具均有方法知识，故 `noMethodKnowledge` 为空数组。

## 种子清单

| knowledgeId | topics | 族 | validator |
|---|---|---|---|
| edc-build.rave.structure-draft-first | edc-build, database-design, convention | rave | V_CONV_DRAFT |
| edc-build.rave.pretext-only | edc-build, convention | rave | V_CONV_PRETEXT |
| edc-build.convention.conventional-controls | edc-build, convention | any | — |
| edc-build.rave.other-paired-specify | edc-build, database-design | rave | — |
| edc-build.rave.two-matrices | edc-build, database-design | rave | — |
| edc-build.convention.draft-naming | edc-build, convention | any | — |
| edc-build.convention.oid-and-structure | edc-build, database-design, convention | any | V_OID_LEN |
| edc-build.rave.spreadsheetml-index-shift | edc-build, parsing | rave | — |

## 按族适用矩阵

| 种子 | rave | taimei/zelta/cims/clinflash/trialmaster/baiaozhi/shanglvda/openclinica |
|---|---|---|
| structure-draft-first / pretext-only / other-paired-specify / two-matrices / spreadsheetml-index-shift | 适用 | 不适用（rave 专属） |
| conventional-controls / draft-naming / oid-and-structure | 适用 | 适用（通用，标注文案按族调整） |

## goldenSet 用法

`goldenSet.cases` 供检索回归：query 为自然语言（中英各半），`expect` 指向 knowledgeId 或 topic；`expectEmpty: true` 断言换族不串（如非 rave 族问 Specify 列、太美问两矩阵不得命中 rave 专属种子）。改种子或检索后重跑 goldenSet，期望差异按 `draft_expected` 规则推断。
