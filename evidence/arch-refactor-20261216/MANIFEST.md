# 审计证据包 MANIFEST — arch-refactor-20261216

- 采集时间：2026-12-16 09:12:32
- 补充采集：2026-12-16 09:23:35（W5第13轮）
- 补录复核：2026-12-16（补录首轮采集后新增证据 50 份并复核既有 40 份 sha256/字节/mtime；同日终局 delta 更新 run=538363d589f9，见文末「补充说明（2026-12-16 修订）」）
- HEAD：46713f071ff04f3e94d7be1a14f981a0710efc8b
- 分支：dev
- 工作树变更文件数（`git status --porcelain | wc -l`）：791

## 采集与筛选说明

- 候选来源 `D:/tmp`：`run-live-*.json`、`knowledge-loop-w5*.json`、`*.run.log`、`w5*-logs/`、`w6-*-logs/`、`run-console.log`（顶层 run-console.log 不存在；唯一一份在 `w6-final-logs/` 内，一并入库）。
- 入库前敏感扫描（`grep -i -n -E "api[_-]?key|secret|password|bearer |ZAI_CODING|postgres://[^ ]*:[^ ]*@|credential"`）：38 个候选全部 0 命中，无"含敏感内容未入库"文件。
- 未入库：`credential.txt`（首轮采集时不存在；2026-12-16 修订时 `test-runs/run-live-kept/credential.txt` 已存在，凭据文件按规则不入库，不记录其哈希与内容）；`*.pid` 一律不入库（w5f-watch.pid、w5j-watch.pid、w6-dd-watcher.pid、w6-watcher.pid、w6-exit-logs/watcher.pid、w6-reason-logs/watcher.pid）；`knowledge-loop-w5m.run.log`（w5m.* 在途，不入库）；`w5j-logs/`、`w5k-logs/` 为空目录无文件。
- 复制保持原文件名；同名日志（control-plane.log 等）按来源目录分入 `logs/<原目录名>/` 避免覆盖。全部 38 份复制件经 sha256 与源逐一比对一致，mtime 保留。

## 入库清单（114 份）

（首轮 40 份 + 2026-12-16 补录 50 份 + 终局 delta 新增 14 份；见下方「补录条目」与「终局 delta」表）

| 入库文件 | 来源路径 | 字节 | sha256 | mtime | 对应run id | 证明什么 |
|---|---|---|---|---|---|---|
| reports/run-live-w6-report.json | D:/tmp/run-live-w6-report.json | 2554 | 6560db4988b9093e54c2bdd4ca3075f96ae15df1a45536952ad3d1dee7c156f3 | 2026-12-16 00:41 | adf66ddcc501 | 首次S1-S6真跑，无模型凭据，S1-S3 PASS/S4-S6 FAIL |
| reports/run-live-s4-forensics.json | D:/tmp/run-live-s4-forensics.json | 2553 | 403151eb8ae75266e10d16c9d584c3796ab0066bb0fc2d446246b9e9ecd51c4b | 2026-12-16 00:45 | 1551cc64634f | S4复现 |
| reports/run-live-w6-real.json | D:/tmp/run-live-w6-real.json | 4199 | a3b15579fdf76e73dffa38b93fc44f91a5b24dfcb62add15c10d3c13ee5ec3f1 | 2026-12-16 01:12 | 90c7f86b30b7 | 真实模型，S4重启前works total=1重启后0 |
| reports/run-live-w6-fix.json | D:/tmp/run-live-w6-fix.json | 4224 | e7e5d95acc8046d4fc805954de9d00b7da33927149a5dd1a47ff923d2d7ed21e | 2026-12-16 01:31 | 753f58dfe4a3 | 大小写归一后复跑 |
| reports/run-live-w6-diag.json | D:/tmp/run-live-w6-diag.json | 2528 | c88c65d898b8ce7da2698f36ace520924eb3cef1eb02c7709a627a3feaddc51f | 2026-12-16 02:24 | 3c953ba5573a | 带诊断，S4重启健康检查超时 |
| reports/run-live-w6-keep.json | D:/tmp/run-live-w6-keep.json | 2458 | 34406a32c2ce1aa71b8dea2e3314d370bbfcd4ef0b19b51b4bf12d0128ea58ae | 2026-12-16 02:37 | c5b04a9d5bf6 | RUN_LIVE_PORT_NOT_RELEASED 4310证据 |
| reports/run-live-w6-s4fix.json | D:/tmp/run-live-w6-s4fix.json | 2611 | f12431c66dd19c7588f8a421d07990dbed519311c712ba007ff7d93d0ffe20f3 | 2026-12-16 02:54 | 266292f6f0f4 | 重启健康检查120秒超时（writer租约30秒未过期即重启的证据） |
| reports/run-live-w6-lease.json | D:/tmp/run-live-w6-lease.json | 2635 | 7c02e0d5d5e40b5dc698a5bf3e16f8543d3bef99b3046e399e0f640ac2c58494 | 2026-12-16 03:01 | 3ed816f6ef1b | 租约等待生效S5 PASS，S4默认发布指针409 |
| reports/run-live-w6-final.json | D:/tmp/run-live-w6-final.json | 2486 | a7f9e60f8912476b81ed1894f7a0ede692b19c5d832775ad2c5d829e140ffce4 | 2026-12-16 03:12 | 634534cb90a1 | S1/S4/S5 PASS，S6 409 |
| reports/run-live-w6-dd.json | D:/tmp/run-live-w6-dd.json | 2484 | 5152abcaf5d44c12a3c9cbd1f877538bff17b2219c5ca2a13d05e79d197d4d4a | 2026-12-16 03:35 | 8902bdfaab6d | 注入developmentDouble后S1仍UNKNOWN |
| reports/run-live-w6-reason.json | D:/tmp/run-live-w6-reason.json | 2484 | 8a4a9d213400fb88f6f57141b5e92410ff17a49df68d7ad5416e10514fa411c7 | 2026-12-16 03:58 | b9e8acf002c1与01c0b2e49148 | 两轮：run1 S2-S6全PASS，run2 S1 UNKNOWN=EXIT_SCOPE_INSUFFICIENT |
| reports/run-live-w6-exit.json | D:/tmp/run-live-w6-exit.json | 2506 | abb7848c98722d1054d44c20723d3245a4829a63bc539c5316dd29681e6c010a | 2026-12-16 04:10 | 9b5c59516854 | 退出域豁免后5 PASS/0 FAIL，S1真实终态FAILED |
| reports/run-live-w6-s1fail.json | D:/tmp/run-live-w6-s1fail.json | 2532 | 8ccc956bed3869c330cfbfb8649e41080489a3d67018b3f36d512c2529d7ab55 | 2026-12-16 04:23 | 1a6af5c7b7dc | exit_scope_development_double_exempt留痕，S2-S6 PASS |
| reports/knowledge-loop-w5.json | D:/tmp/knowledge-loop-w5.json | 3501 | 0ce7e65c94b0bd5b1182c8d9f97942c1ee269573cae6196336fd7475a36fee9b | 2026-12-16 04:27 | 52da5edd0dad | W5首跑WORK FAIL(只扫顶层) |
| reports/knowledge-loop-w5c.json | D:/tmp/knowledge-loop-w5c.json | 4087 | aa106a95eafa431eb24493cfac13a8059f6018827933ebf6d2a452d80da149fa | 2026-12-16 04:52 | cf622d72f1aa | R1轮询超时 |
| reports/knowledge-loop-w5d.json | D:/tmp/knowledge-loop-w5d.json | 4125 | 8e381dd5b438be2065b10cdfb3826b4eb3299cdc2f65677f983fa68ef63c94d8 | 2026-12-16 05:10 | 27f7e46f7f7e | R1 FAILED 467s |
| reports/knowledge-loop-w5e.json | D:/tmp/knowledge-loop-w5e.json | 4367 | fe58f020fe29b0acadd0de82841d7f6ca425b60a3c188adcae8fa571326cbe71 | 2026-12-16 05:49 | b570c486efe5 | R1 FAILED且findings/events为空 |
| reports/knowledge-loop-w5f.json | D:/tmp/knowledge-loop-w5f.json | 4367 | be96d0299b9d1f207b92d4feb77bbaea95bd267e3d7c1fb922bbc65c47481998 | 2026-12-16 05:59 | 06939a108348 | R1 FAILED且findings/events为空 |
| reports/knowledge-loop-w5g.json | D:/tmp/knowledge-loop-w5g.json | 4365 | 9a99d91da750debf1e24f7d885b9a3ffff8be98a0e09cf30a6bc8ddd6bc057d4 | 2026-12-16 06:16 | f42fec7f1cbc | R1 FAILED且findings/events为空 |
| reports/knowledge-loop-w5h.json | D:/tmp/knowledge-loop-w5h.json | 4703 | 8b59ad8052fbf9a521d4e18f4e8b5ae47a034d2bcaf1835da83e4a585ccb327d | 2026-12-16 06:34 | b2e700e19c63 | attempts.detail=NO_PROGRESS:STEP_LIMIT_EXCEEDED |
| reports/knowledge-loop-w5k.json | D:/tmp/knowledge-loop-w5k.json | 4218 | 2f87f89a8f488aa48f13663af2c610872d7e583566f8833ad2b0d75f02ca076f | 2026-12-16 08:09 | 5f8b5466be1f | R1跑满30分钟仍RUNNING |
| reports/knowledge-loop-w5l.json | D:/tmp/knowledge-loop-w5l.json | 4490 | 1d245591324289132c3494ef2173e53eb445b442d5b19ca3c0f0cae8c3a4f1d3 | 2026-12-16 08:25 | 478c89dc0ed3 | ENV/APP/WORK/R1 PASS(R1 SUCCEEDED 792s)，DIFF FAIL |
| reports/knowledge-loop-w5m.json | D:/tmp/knowledge-loop-w5m.json | 5428 | abe5b1ccc1b5849e7ff62f2dce4e91e29630c5d081b1d7eed09060db0d4e6215 | 2026-12-16 09:19 | 342a9608772a | W5真跑：环境/选应用/暂存/R1/差异证据/沉淀六步通过（R1终态SUCCEEDED，差异1663处，沉淀知识id e728b516-7f91-471f-8130-5060a28629b3修订1），激活步FAIL（KNOWLEDGE_REVIEW_EVIDENCE_REQUIRED），R2与检索引用未执行 |
| logs/knowledge-loop-w5m.run.log | D:/tmp/knowledge-loop-w5m.run.log | 3394 | e2a8747ff3707286a2cbc4c0ee0924d0731a3ddbe5636476e8fb7edebb6e3893 | 2026-12-16 09:19 | 342a9608772a | 同上，控制台输出 |
| logs/knowledge-loop-w5i.run.log | D:/tmp/knowledge-loop-w5i.run.log | 1610 | 676f4ba2c49ecf725ec3b127c4f321c758313a1a673665fbeb7757acf0b1480e | 2026-12-16 07:11 | 217f1a5eda34 | R1跑满30分钟被外层子命令30分钟硬墙终止 |
| logs/knowledge-loop-w5j.run.log | D:/tmp/knowledge-loop-w5j.run.log | 659 | fb187ad474facdc385648e8d9813635e8df2c578ed7fbefedac218382daa3d68 | 2026-12-16 07:26 | a12a71664d29与57d832eeb193 | CLI路径循环require回归致包装器拒绝启动 |
| logs/knowledge-loop-w5k.run.log | D:/tmp/knowledge-loop-w5k.run.log | 2032 | e7364ba48c6a5f9675d9150782cd7b3ab5fc6617abc80417102954c758e69832 | 2026-12-16 08:09 | 5f8b5466be1f | R1轮询30分钟仍RUNNING |
| logs/knowledge-loop-w5l.run.log | D:/tmp/knowledge-loop-w5l.run.log | 2260 | 330c07d55b82cd38d9338307a7c72bbf1ea609beaf03679577adbfef16a4cbf3 | 2026-12-16 08:25 | 478c89dc0ed3 | R1 SUCCEEDED 792秒那轮控制台输出 |
| logs/w5d-logs/server.log | D:/tmp/w5d-logs/server.log | 3264 | b4ec5bd5cfd3b4cf48603a4a9a5e2df1493863f282514aede12bbf9b76139804 | 2026-12-16 10:18 | 27f7e46f7f7e | 服务日志副本（server）（复核更新 2026-12-16：首轮记录为 3271 字节 / sha256 6c07c9d1d606…7abb5b9 / mtime 05:35，现内容有变化，见补充说明） |
| logs/w5f-logs/run-06939a108348_dsh-run-live-rnt3sV_control-plane.log | D:/tmp/w5f-logs/run-06939a108348_dsh-run-live-rnt3sV_control-plane.log | 62534 | ab3aa5ecc2f8e69a354b146b9f9704a93b6103c6a965c645cad6b261a59a2885 | 2026-12-16 05:59 | 06939a108348 | 控制面日志副本 |
| logs/w5f-logs/run-06939a108348_dsh-run-live-rnt3sV_knowledge-service.log | D:/tmp/w5f-logs/run-06939a108348_dsh-run-live-rnt3sV_knowledge-service.log | 191 | d63ffecadc597b9a843494c01d30f1ad14da534872005080700cad084974dd2b | 2026-12-16 05:59 | 06939a108348 | 知识服务日志副本 |
| logs/w5i-logs/control-plane.log | D:/tmp/w5i-logs/control-plane.log | 227795 | 19345f809a951e856edfcfe7667ba998f8d2669d483f192324e0c8c2cea79205 | 2026-12-16 07:13 | 217f1a5eda34 | 控制面日志副本 |
| logs/w6-dd-logs/control-plane.log | D:/tmp/w6-dd-logs/control-plane.log | 202614 | fa9b45bc64c322a390589076c5dfa91609335d182723eb127d3d50bfd04a3e6a | 2026-12-16 03:35 | 8902bdfaab6d | 控制面日志副本 |
| logs/w6-exit-logs/run.log | D:/tmp/w6-exit-logs/run.log | 4153 | aa2868821c62225be5818add8ad8af2e6b2fbad7f6d9e1efeaf87987de47b3d2 | 2026-12-16 04:10 | 9b5c59516854 | 退出域豁免后真跑控制台输出 |
| logs/w6-final-logs/run-634534cb90a1__tmp__dsh-run-live-4awuch__control-plane.log | D:/tmp/w6-final-logs/run-634534cb90a1__tmp__dsh-run-live-4awuch__control-plane.log | 147224 | a3f529178da938d906f3d7e0e54f1a6901831c09f5e96fbd5889e876603bfdf9 | 2026-12-16 03:12 | 634534cb90a1 | 控制面日志副本 |
| logs/w6-final-logs/run-console.log | D:/tmp/w6-final-logs/run-console.log | 4124 | 15a7c510a82f9ec0ec43dc5b63b0834766fad5690008c17fd1153a7f46d2e91a | 2026-12-16 03:12 | 634534cb90a1 | S1/S4/S5通过那轮控制台输出 |
| logs/w6-keep-logs/control-plane.log | D:/tmp/w6-keep-logs/control-plane.log | 201513 | f8c0d7f064a95a105578f00535be3194b23fe8814189e568c11108256d82b3c8 | 2026-12-16 02:41 | c5b04a9d5bf6 | 控制面日志副本 |
| logs/w6-keep-logs/knowledge-service.log | D:/tmp/w6-keep-logs/knowledge-service.log | 191 | 9c225f9c30c1656081c56428db1c74b66320c5513ebb382f49f1fbe710845065 | 2026-12-16 02:41 | c5b04a9d5bf6 | 知识服务日志副本 |
| logs/w6-reason-logs/run-01c0b2e49148__dsh-run-live-7XcJTt__control-plane.log | D:/tmp/w6-reason-logs/run-01c0b2e49148__dsh-run-live-7XcJTt__control-plane.log | 119868 | 0011023fbb545cf7c0274c228320c467cbbc67d056150c1ea6d53fb319b6cc11 | 2026-12-16 03:58 | 01c0b2e49148 | 控制面日志副本 |
| logs/w6-s1fail-logs/control-plane.log | D:/tmp/w6-s1fail-logs/control-plane.log | 233411 | 162973fc6e480da1ec9bc98a015f85412eab768068e06bf50109e79e66437d07 | 2026-12-16 04:23 | 1a6af5c7b7dc | 控制面日志副本 |

### 补录条目（2026-12-16 第二轮采集，50 份）

均为首轮采集（09:12/09:23）之后生成或新增的文件：test-runs/ 与 reports/final/ 下文件在本证据目录内生成；run-live-kept/ 内文件由 capture-live.mjs 从隔离环境保留。列含义同上表；「—」表示该文件不对应单独 run id。

| 入库文件 | 来源路径 | 字节 | sha256 | mtime | 对应run id | 证明什么 |
|---|---|---|---|---|---|---|
| reports/final/run-live-final-attempt1.json | 证据目录内生成（第一轮报告归档） | 2515 | e8a67b4e314eda0d138fb3e231ab8c55a7a42f8842cd63033c1f422e7fcb5942 | 2026-12-16 10:18 | 83a0b2d6ac28 | 第一轮真跑报告：6 场景 5 PASS / 0 FAIL / 1 NOT_RUN，exitCode=1 |
| reports/final/run-live-final.json | 证据目录内生成（capture-live.mjs 写入） | 2529 | a17e95add5bc5016b27835cb767ae1e6c8cfa9b4cf223fd8c892abc61afe2cba | 2026-12-16 11:46 | 538363d589f9 | round6 终局真跑报告：S1-S6 全部 PASS（summary {"total":6,"pass":6,"fail":0,"notRun":0,"exitCode":0}），rootDir=...\run-538363d589f9\tmp\dsh-run-live-LnVt88（复核更新 终局：原 round5 失败快照 3486 字节 / sha256 3144d470cac4…204b9a5e697 / mtime 11:27） |
| test-runs/SUMMARY.txt | 证据目录内生成 | 560 | 8b4dff35d8779d6100052ab677b5453ecb7e008fe2d0b3fd1e0aca7f50650214 | 2026-12-16 10:48 | — | 第二轮批次各步骤 EXIT/耗时汇总（除 real-run-live EXIT=1 外全 EXIT=0） |
| test-runs/build-platform-control.log | 证据目录内生成 | 38 | 46d1ef09afb8430516b666162a81cd9abe72900e6c3bb9a5b53154487fc8e45c | 2026-12-16 10:33 | — | 平台控制 bundle 构建 EXIT=0 |
| test-runs/tsc-platform-control.log | 证据目录内生成 | 7 | 418a5c17f33c70e99b0cc0a07fce69191489cfedc94164bfa903785777c5bd4b | 2026-12-16 10:33 | — | tsc platform-control EXIT=0 |
| test-runs/tsc-platform-knowledge.log | 证据目录内生成 | 7 | 418a5c17f33c70e99b0cc0a07fce69191489cfedc94164bfa903785777c5bd4b | 2026-12-16 10:33 | — | tsc platform-knowledge EXIT=0 |
| test-runs/dev-standard.log | 证据目录内生成 | 6238 | 5682e0a80a6a13430fea37d415eb2eaedeee4796528ff0bfd5c62c1fda6c6415 | 2026-12-16 10:33 | — | check-development-standard EXIT=0 |
| test-runs/scripts-unit.log | 证据目录内生成 | 8774 | 7fd7f59e9b79ea2074068bb78ad2d1456d8b24a80ec2743b55750dcb2e045ba9 | 2026-12-16 10:33 | — | scripts 单测 EXIT=0 |
| test-runs/scripts-verify-all-unit.log | 证据目录内生成 | 4466 | eb2f5013af5dfa5d6fd6c0d4e664b195097c9229a45baab1acdb242e8b2f0b81 | 2026-12-16 10:34 | — | scripts verify-all 单测 EXIT=0 |
| test-runs/control-admission.log | 证据目录内生成 | 4943 | ede0d8308a89d51417364750873c2070539ad9bd123ea9abc0349fda93045e4e | 2026-12-16 10:35 | — | control 门禁 admission EXIT=0 |
| test-runs/control-command-protocol.log | 证据目录内生成 | 1763 | c47d7fe48e5810e70e0a6862d4d31b59ae97bbb3ca041cc498a6f0d75cafcfe9 | 2026-12-16 10:35 | — | control 门禁 command-protocol EXIT=0 |
| test-runs/control-withdrawal-recall.log | 证据目录内生成 | 5121 | 6b8bc37c146a4d617ba0dd0da56552366c1282c5e9ce924e5eb501679537105c | 2026-12-16 10:38 | — | control 门禁 withdrawal-recall EXIT=0 |
| test-runs/control-observability.log | 证据目录内生成 | 6341 | 93c1c3ec2d862be1e1f267af68099773887ca208d9d1df68cb7423db94be8cbe | 2026-12-16 10:40 | — | control 门禁 observability EXIT=0 |
| test-runs/control-recovery-budget.log | 证据目录内生成 | 14029 | 54b511d95c7381fc3f80ad422c9cdbfe617e03a04f9e1cf8426bb621f8208137 | 2026-12-16 10:44 | — | control 门禁 recovery-budget EXIT=0 |
| test-runs/control-rls-coverage.log | 证据目录内生成 | 338 | 5c3097fb60b8dabe329e1d8e84add00e2cd1d803f21b7cf3eb6a37dbe4f3a83a | 2026-12-16 10:44 | — | control 门禁 rls-coverage EXIT=0（本轮新增门禁） |
| test-runs/control-recall-rls.log | 证据目录内生成 | 604 | e44a380a7b2809475277e49f70ab5efc2a1369b4bcbc11b5570c6fcc55265a7c | 2026-12-16 10:45 | — | control 门禁 recall-rls EXIT=0（本轮新增门禁） |
| test-runs/knowledge-operator-acceptance.log | 证据目录内生成 | 735 | e6e7e14c760624edbd80283ab2d4f12f3e5265fbcd69c76c5da78161d5041a50 | 2026-12-16 10:46 | — | 知识操作员验收 EXIT=0（本轮新增） |
| test-runs/knowledge-pg.log | 证据目录内生成 | 4402 | 8ef552817a3daf90f9bb3686a077a1f7062b83d021fb49aa53dbc07d9d0b62bc | 2026-12-16 10:48 | — | knowledge-pg 门禁 EXIT=0 |
| test-runs/run-all-steps.sh | 证据目录内生成 | 5454 | a341890829e152c8a3bc98b05b49bfe1c4dcbc71720104f9f6e9655746bc04b9 | 2026-12-16 10:32 | — | 第二轮批次驱动脚本 |
| test-runs/capture-live.mjs | 证据目录内生成 | 4555 | 317aed0caab1fa48fbf91386e1ef938ba2d28236b7a77d0d84aacfa716b5e31a | 2026-12-16 11:24 | — | 真跑证据留存 wrapper：同步 tee 完整 stderr、报告写 reports/final/run-live-final.json、--keep 保留隔离环境到 run-live-kept/ 后清理残留 |
| test-runs/real-run-live.failed-round2.log | 证据目录内生成 | 3605 | 9fae01201186fd9c07d519749874d7e239fc1b05df9abd7aa5ab7a70bbf78361 | 2026-12-16 10:59 | ad0db74e9bb8 | round2 失败：Error: KNOWLEDGE_MANIFEST_UNKNOWN_FIELD:appliesTo，14 秒 EXIT=1 |
| test-runs/real-run-live.failed-round3.log | 证据目录内生成 | 3132 | 346d576fccb7061b4813c5d08972320eac39cecfba045d38386c21a2e223ad4e | 2026-12-16 11:19 | 3e9d95b22d09 | round3 失败：3197 控制面健康检查超时 120s，S1-S6 NOT_RUN |
| test-runs/real-run-live.failed-round4.log | 证据目录内生成 | 371 | 2731da985862d37661f3d79309756951632fb2211d74ccb4701b91d592ed9480 | 2026-12-16 11:25 | b4443179052d | round4 失败（START 11:19:49）：同 round3，S1-S6 NOT_RUN |
| test-runs/real-run-live.log | 证据目录内生成 | 1223 | 8da5e3a4a4877648963a2ee52ee56ad46ae37f09472842e9657a9b6b89af1971 | 2026-12-16 11:54 | b4443179052d、8a23a1a3a145 与 538363d589f9 | round4+round5+round6 wrapper 输出；round6（11:42:06–11:54:59）S1-S6 全 PASS，END EXIT=1 系 --keep 进程写完报告后不退出、被 taskkill /F 终止（非场景失败）；round4+round5 段已归档为 real-run-live.failed-round5.log（复核更新 终局：原 797 字节 / sha256 176a516fee37…a660744a9a8 / mtime 11:28） |
| test-runs/run-live-stderr-full.log | 证据目录内生成 | 4263 | 2cfe9228660fc63bde95fcfce9438a982156f2cb50d72c3dd9e2b13ac7b44ebc | 2026-12-16 11:46 | 538363d589f9 | round6 完整 stderr（不截断 tee），S1-S6 全 PASS 过程留痕（复核更新 终局：原 round5 版 2841 字节 / sha256 d645e133fc3a…f195d6a2d / mtime 11:27） |
| test-runs/run-live-kept/control-plane.log | 隔离环境保留（capture-live.mjs --keep） | 1030 | eb8b0656299e18300e763114bb75e69339d065edcff8f9596116c1cf8c5d7a13 | 2026-12-16 11:46 | 538363d589f9 | round6 控制面完整日志（全 PASS 轮）；round5 根因日志已归档 run-live-kept-round5/（复核更新 终局：原 round5 版 1002 字节 / sha256 fad02245d9b3…3582652e0a / mtime 11:26） |
| test-runs/run-live-kept/knowledge-service.log | 隔离环境保留 | 191 | 9124535b38c6c53686f69553b5ed06e049f19130d675cc89ae22ab590cf33f84 | 2026-12-16 11:42 | 538363d589f9 | 知识权威服务监听记录（port 4310）（复核更新 终局：原 round5 版 sha256 ce2a1f5de271…1a34a8e740 / mtime 11:25，已归档 run-live-kept-round5/） |
| test-runs/run-live-kept/deployment/knowledge-service.json | 隔离环境保留 | 454 | c2886ec4c04d854fd695bb6dcd10d45bc96e72a587022adcc4c6990f9414fb68 | 2026-12-16 11:42 | 538363d589f9 | round6 隔离部署清单副本（敏感扫描 0 命中）（复核更新 终局：round5 版 sha256 52201b38859f…feeebcfbf8，已归档 run-live-kept-round5/） |
| test-runs/run-live-kept/deployment/release-dm-dvp.json | 隔离环境保留 | 5963 | f700a0d0949ded79c275d7dd1cd2e89413d1d7ea71b82f68cc889b1e77e94a22 | 2026-12-16 11:42 | 538363d589f9 | 同上（复核更新 终局：round5 版 sha256 32ab1a7caf59…9b59f62f01，已归档 run-live-kept-round5/） |
| test-runs/run-live-kept/deployment/release-dm-listing.json | 隔离环境保留 | 6235 | c6b6017893fd967d4793b93b1378416e878e12b8f686faa1b73cbfa16630a9ee | 2026-12-16 11:42 | 538363d589f9 | 同上（复核更新 终局：round5 版 sha256 430c999d8455…22c72fe120，已归档 run-live-kept-round5/） |
| test-runs/run-live-kept/deployment/release-dm-participants.json | 隔离环境保留 | 6332 | d86835bf8cb0150517315b810025295be99762031170dbdf86d610c5edf566f0 | 2026-12-16 11:42 | 538363d589f9 | 同上（复核更新 终局：round5 版 sha256 fa959129b5b9…7ab687eb8，已归档 run-live-kept-round5/） |
| test-runs/run-live-kept/deployment/release-dm-viz.json | 隔离环境保留 | 5683 | a1f70dd924745cfcb65c78e391a47b940b3bdeec98f5a05d70c9c3a79f94f846 | 2026-12-16 11:42 | 538363d589f9 | 同上（复核更新 终局：round5 版 sha256 78588684786e…f45c8770，已归档 run-live-kept-round5/） |
| test-runs/run-live-kept/deployment/release-edc-build.json | 隔离环境保留 | 5781 | ba0a7ed4508267426beade404910e91545ad1730b5da261844e491cf2606e181 | 2026-12-16 11:42 | 538363d589f9 | 同上（复核更新 终局：round5 版 5817 字节 / sha256 f28d3359fb40…1e68d2705ef，已归档 run-live-kept-round5/） |
| test-runs/run-live-kept/deployment/release-policy.json | 隔离环境保留 | 218 | b33ed976800d4ed4dbfe9b40827d1492a23f5025dafa9ecf23d8d5dd901ed0b5 | 2026-12-16 11:42 | 538363d589f9 | 同上（复核更新 终局：round5 版 sha256 1e063ac5ffcf…c2c6e0e37，已归档 run-live-kept-round5/） |
| test-runs/attempt1/SUMMARY.txt | 第一轮归档 | 448 | 6999c83f8a8910dd1b8a9b098450b079cd9a621c054da642e958ec933f792417 | 2026-12-16 10:18 | — | 第一轮批次汇总：scripts-unit 与 scripts-verify-all-unit EXIT=1，real-run-live EXIT=1 |
| test-runs/attempt1/build-platform-control.log | 第一轮归档 | 38 | 46d1ef09afb8430516b666162a81cd9abe72900e6c3bb9a5b53154487fc8e45c | 2026-12-16 10:18 | — | 第一轮构建 EXIT=0 |
| test-runs/attempt1/control-admission.log | 第一轮归档 | 4943 | 223b1e532df1f73baf032967928549f8a1057374c8d64781702901666f396995 | 2026-12-16 10:18 | — | 第一轮 admission EXIT=0 |
| test-runs/attempt1/control-command-protocol.log | 第一轮归档 | 1764 | 0ffed388afdf1435a7d10fff92534036efe7703cb6fd4bb665b543a972b4b3b6 | 2026-12-16 10:18 | — | 第一轮 command-protocol EXIT=0 |
| test-runs/attempt1/control-observability.log | 第一轮归档 | 6349 | 5ec877a4e0a20d15f499a5dac43db11c9ff671bfac6cf160ea2c5ba78aee1769 | 2026-12-16 10:18 | — | 第一轮 observability EXIT=0 |
| test-runs/attempt1/control-recovery-budget.log | 第一轮归档 | 14032 | 9fec77cd780d43cc6236caa4ba93b75d9011790bc5f8d22e3bdc8cec64948135 | 2026-12-16 10:18 | — | 第一轮 recovery-budget EXIT=0 |
| test-runs/attempt1/control-withdrawal-recall.log | 第一轮归档 | 5124 | 0ca179961fd82be5e95548dcb4825c8b290317c4cb60eda4c96dc1bd8196a562 | 2026-12-16 10:18 | — | 第一轮 withdrawal-recall EXIT=0 |
| test-runs/attempt1/dev-standard.log | 第一轮归档 | 6238 | bf123bef79f47b267c840d821e28c104a314ebc828cbb912003d10244bd7b20e | 2026-12-16 10:18 | — | 第一轮开发规范检查 EXIT=0 |
| test-runs/attempt1/knowledge-pg.log | 第一轮归档 | 4404 | f1a7c50350d0118936e1b66b32f3c512d07b9771ec45d9789f9290f4c114de36 | 2026-12-16 10:18 | — | 第一轮 knowledge-pg EXIT=0 |
| test-runs/attempt1/real-run-live.log | 第一轮归档 | 4338 | 36849631e2e66bac564e6b2aff7d2bc2c83f278f855dbb7f2524af05cc1f469b | 2026-12-16 10:18 | 83a0b2d6ac28 | 第一轮真跑：6 场景 PASS=5 FAIL=0 NOT_RUN=1，EXIT=1，3197/4310 无残留监听 |
| test-runs/attempt1/run-all-steps.sh | 第一轮归档 | 4725 | 12cd2deb626bd86374778ac67de371d4fbee37d71695592e6a3a5a9fec00a684 | 2026-12-16 10:18 | — | 第一轮批次驱动脚本 |
| test-runs/attempt1/scripts-unit.log | 第一轮归档 | 7251 | ae6cb6b862e25db3135de050f515b3b78f466546333a9ca5096e82ec7c4e22b0 | 2026-12-16 10:18 | — | 第一轮 scripts 单测 EXIT=1（失败留痕） |
| test-runs/attempt1/scripts-verify-all-unit.log | 第一轮归档 | 7158 | 84d7afb876be6652a8966b38adb9b32a06d9fab788371d9e57b509c585e6c75f | 2026-12-16 10:18 | — | 第一轮 scripts verify-all 单测 EXIT=1（失败留痕） |
| test-runs/attempt1/tsc-platform-control.log | 第一轮归档 | 7 | 418a5c17f33c70e99b0cc0a07fce69191489cfedc94164bfa903785777c5bd4b | 2026-12-16 10:18 | — | 第一轮 tsc EXIT=0 |
| test-runs/attempt1/tsc-platform-knowledge.log | 第一轮归档 | 7 | 418a5c17f33c70e99b0cc0a07fce69191489cfedc94164bfa903785777c5bd4b | 2026-12-16 10:18 | — | 第一轮 tsc EXIT=0 |
| test-runs/attempt1/watch-sum.sh | 第一轮归档 | 541 | 8810b1045f87b37182e2ea3f2b508a90226566535b799427c9be525471aa1359 | 2026-12-16 10:18 | — | 第一轮 SUMMARY 监控脚本 |

### 终局 delta（2026-12-16，run=538363d589f9，新增 14 份）

round6 真跑成功后新增/存档的文件；同时更新既有条目 12 行（见上表「复核更新 终局」标注）。round5 隔离环境在 run-live-kept/ 被 round6 覆盖前存档至 run-live-kept-round5/（其中 credential.txt 凭据不入库，deployment 3 份敏感命中不入库）。run-live-kept/output/ 与 run-live-kept/deployment/runs/ 为空目录，无文件可入库。

| 入库文件 | 来源路径 | 字节 | sha256 | mtime | 对应run id | 证明什么 |
|---|---|---|---|---|---|---|
| test-runs/real-run-live.failed-round5.log | 证据目录内生成（原 real-run-live.log 归档改名） | 797 | 176a516fee3765a803951fa101153d08c514bc0d192b69f1cef39a660744a9a8 | 2026-12-16 11:42 | b4443179052d 与 8a23a1a3a145 | round4+round5 wrapper 输出归档（round5 失败留痕） |
| test-runs/run-live-kept-round5/control-plane.log | round5 隔离环境存档 | 1002 | fad02245d9b3cc61a112fd31a8b96e8d00edb6b6b9b37efdef30e63582652e0a | 2026-12-16 11:26 | 8a23a1a3a145 | round5 根因：PlatformError: edc.build（code APP_SCENARIO_UNKNOWN，defaultScenario 未登记） |
| test-runs/run-live-kept-round5/knowledge-service.log | round5 隔离环境存档 | 191 | ce2a1f5de271ab255826298301e3d94f0806ef2b5a648fec23bf651a34a8e740 | 2026-12-16 11:25 | 8a23a1a3a145 | round5 知识权威服务监听记录（port 4310） |
| test-runs/run-live-kept-round5/deployment/knowledge-service.json | round5 隔离环境存档 | 454 | 52201b38859f83000afd05e40963a4703125872eb14f1b4f9e29fffeeebcfbf8 | 2026-12-16 11:25 | 8a23a1a3a145 | round5 隔离部署清单副本（敏感扫描 0 命中） |
| test-runs/run-live-kept-round5/deployment/release-dm-dvp.json | round5 隔离环境存档 | 5963 | 32ab1a7caf591b94af36a1358739bf471326116da874c182c776609b59f62f01 | 2026-12-16 11:25 | 8a23a1a3a145 | 同上 |
| test-runs/run-live-kept-round5/deployment/release-dm-listing.json | round5 隔离环境存档 | 6235 | 430c999d8455cb7d05a195134695481fe29f3c1f880e85468ce62a22c72fe120 | 2026-12-16 11:25 | 8a23a1a3a145 | 同上 |
| test-runs/run-live-kept-round5/deployment/release-dm-participants.json | round5 隔离环境存档 | 6332 | fa959129b5b9596d770cd62e9ae7186a474ad01ced567d54bfc9c987ab687eb8 | 2026-12-16 11:25 | 8a23a1a3a145 | 同上 |
| test-runs/run-live-kept-round5/deployment/release-dm-viz.json | round5 隔离环境存档 | 5683 | 78588684786e9a88b919455bfc2c4d077474b6e58334dfe815e151b7f45c8770 | 2026-12-16 11:25 | 8a23a1a3a145 | 同上 |
| test-runs/run-live-kept-round5/deployment/release-edc-build.json | round5 隔离环境存档 | 5817 | f28d3359fb40cb24936eb827138047a8bb9a02cfa014ac509fd881e68d2705ef | 2026-12-16 11:25 | 8a23a1a3a145 | 同上 |
| test-runs/run-live-kept-round5/deployment/release-policy.json | round5 隔离环境存档 | 218 | 1e063ac5ffcfa6174924791102acdbdfabac1972cae20f6d82ce202c2c6e0e37 | 2026-12-16 11:25 | 8a23a1a3a145 | 同上 |
| test-runs/run-live-kept/workspace/.platform/runs/27a7a75d-0919-4470-a731-2c3c01a28055/dvp-candidate-rules.csv | round6 工作区保留件 | 4293 | 75ffc71e4539b8f00c4f86707980d2654904de4b6ac75b394db6ed8d585b84e1 | 2026-12-16 11:45 | 538363d589f9 | round6 沉淀产物：DVP 候选规则 CSV |
| test-runs/run-live-kept/workspace/.platform/runs/27a7a75d-0919-4470-a731-2c3c01a28055/dvp-candidate-rules.json | round6 工作区保留件 | 17313 | 8af066702e9d9680b50c663b6003916b13683ddfc2a593cab4485e4e533fe499 | 2026-12-16 11:45 | 538363d589f9 | 同上（JSON 版） |
| test-runs/run-live-kept/workspace/.platform/runs/27a7a75d-0919-4470-a731-2c3c01a28055/dvp-candidate-rules.md | round6 工作区保留件 | 4150 | 25f9e996f27d9db2e625b2aa153b30438506167addb680937cd7f3534fd343dc | 2026-12-16 11:45 | 538363d589f9 | 同上（MD 版） |
| test-runs/run-live-kept/workspace/.platform/runs/27a7a75d-0919-4470-a731-2c3c01a28055/platform-result.json | round6 工作区保留件 | 1595 | f6871a8650a0efae8cb44caa5bf3b83eb5d74f886943d70dc3bad5d56f7d28d0 | 2026-12-16 11:45 | 538363d589f9 | round6 运行结果保留件 |

### 门禁日志补录（2026-12-16 全量门禁整轮，新增 10 份）

全量门禁 verify-all 整轮（51 个目标，2026-12-16）51/51 通过、EXIT=0、用时约 48 分钟；single-*/rest-* 各行为定预算的分段实测。字节、sha256、mtime 取自盘上文件实值。

| 入库文件 | 来源路径 | 字节 | sha256 | mtime | 对应run id | 证明什么 |
|---|---|---|---|---|---|---|
| test-runs/verify-all-final.log | 证据目录内生成 | 243476 | 34f266f479502cdd0b0a6811402501649db9b7c8ef05db6b34c6c209412942f8 | 2026-12-17 02:02 | — | 全量门禁 verify-all 整轮（2847 行）：51/51 通过、EXIT=0（:2843「51/51 verification commands passed」）；platform-control 2819 条过 2818/败 0/跳 1、platform-knowledge 696/696；库峰值 644、体量峰值 13.43GiB、回收 999 个 schema 0 失败，预算 1300 库 / 24GiB 无中止 |
| test-runs/verify-all-final-r5-failed.log | 证据目录内生成（旧 r5 全量门禁中止日志归档改名） | 208120 | a4cbd8534bf638d4b69d196406b5768a0daf5029e3c984b2ddc9d238ac15e445 | 2026-12-16 17:50 | — | 旧 r5 全量门禁中止留痕（2579 行，EXIT=1 失败留痕） |
| test-runs/single-pc-via-gate-r7.log | 证据目录内生成 | 36975 | 92148d5ce76f2f5a5c86b8ec74ba86d156111241fcc1ba0c499ecce397c38b8f | 2026-12-17 00:00 | — | 定预算分段实测：platform-control 单包经门禁 2819 条过 2818/败 0/跳 1、EXIT=0（120 库 / 4.77GiB） |
| test-runs/single-pc-via-gate-r6.log | 证据目录内生成 | 35384 | 39d09928140ca5ac62a1f64393755e81d3ce58fba559ee1374d21cf1bdfc7f0d | 2026-12-16 23:11 | — | 修复前 platform-control 单包经门禁：2819 条过 2816/败 2/跳 1、EXIT=1（120 库 / 4.25GiB，失败留痕） |
| test-runs/single-pk-via-gate-r1.log | 证据目录内生成 | 40752 | 743b775c8f05d2a62763cd0ff829707985b6d2a0877ab2bf0800ea5fae7bad73 | 2026-12-17 00:42 | — | 定预算分段实测：platform-knowledge 单包经门禁 696/696、EXIT=0（387 库 / 4.87GiB） |
| test-runs/rest-49-via-gate-r1.log | 证据目录内生成 | 178673 | a85ac6ccd769d4acbb5f9303fdcf32cc61f6e282cda6aadc55dd833f3c73dd0b | 2026-12-17 01:01 | — | 定预算分段实测：其余目标批跑 46/46、EXIT=0（141 库 / 2.30GiB） |
| test-runs/rest-dvp-selftests-r1.log | 证据目录内生成 | 4966 | 6285ebe0e381cf4619c33a450a1ef4858338e6b7fbbabc643fe3475ff7af3560 | 2026-12-17 01:04 | — | 定预算分段实测：三条 DVP 自测 3/3、EXIT=0（不建库） |
| test-runs/audit-doc-citations-after-backfill.log | 证据目录内生成 | 5249 | b3ed1e29f5806f6f234436bf3edbcf8961e14cffc8d729612802e9eecc23b9a9 | 2026-12-17 02:09 | — | 回填后首跑两文档引用审计（75 行）：退出码 1，架构文档摘录败 57、证据文件败 1，需求文档证据文件败 1（失败留痕） |
| test-runs/audit-doc-citations-final.log | 证据目录内生成 | 846 | 0da50ed4a556043b1a3c8c9023df6ce3c6896d064d990c5888aa5e345cfa0ff0 | 2026-12-17 02:19 | — | 修正后重跑两文档引用审计（24 行）：退出码 0，架构与需求文档锚点/摘录/证据文件失败均 0 |
| reports/dispatch-replay-20261217.json | 证据目录内生成 | 1462 | 5d0d84e38d617d3398d2904b2ac4aa58c21ae3e739c72a1364af08f3c60330ed | 2026-12-17 02:05 | — | dsh-delivery 派发台账用真实证据重放：mode=fix、areas=ops/data/knowledge/plugin、state=BLOCKED、blocked=[ai-eval]、failed=[] |

## 补充说明（2026-12-16 修订）

- 本清单首轮采集 40 份（09:12:32 / 09:23:35），本节为首轮采集后的补录与复核：补录 50 份、复核既有 40 份；同日终局 delta（run=538363d589f9）更新 12 行（标注「复核更新 终局」）、新增 14 份，合计 114 份（含门禁日志补录 10 份）；未删除任何既有条目。
- 复核结论：首轮 40 份中 39 份 sha256 复核一致、内容未变；`logs/w5d-logs/server.log` 内容有变化（3271→3264 字节），该行已标注「复核更新」并保留首轮原值。
- mtime 说明：上表既有条目的 mtime 列保留首轮采集时记录的原值；受下述 stash 事件影响，首轮 40 份文件 mtime 实际均已被刷新为 2026-12-16 10:18。
- 未入库（按既有规则排除）：`test-runs/run-live-kept/credential.txt` 与 `test-runs/run-live-kept-round5/credential.txt`（凭据文件按规则不入库）；`test-runs/run-live-kept/deployment/` 与 `run-live-kept-round5/deployment/` 下同名 3 份 `deployment.json`、`model-route.patch.yml`、`release-envelope.json`（敏感扫描命中 apiKey/ZAI_CODING/API_KEY 字段名，沿用首轮「0 命中才入库」规则）；`run-live-kept/output/` 与 `run-live-kept/deployment/runs/` 为空目录，无文件可入库。
- attempt1：`test-runs/attempt1/` 为第一轮真跑与门禁的归档（run-all-steps.sh 驱动）。第一轮 scripts-unit、scripts-verify-all-unit EXIT=1；real-run-live（run=83a0b2d6ac28）6 场景 5 PASS / 1 NOT_RUN、EXIT=1，其报告即 `reports/final/run-live-final-attempt1.json`（原写入 run-live-final.json，后归档改名）。
- real-run-live 多轮（run id 均以日志内 `[isolated-pg] run=` 为准）：
  - round1：attempt1 归档，run=83a0b2d6ac28，5 PASS / 1 NOT_RUN，EXIT=1；
  - round2（failed-round2.log）：run=ad0db74e9bb8，14 秒即失败，`Error: KNOWLEDGE_MANIFEST_UNKNOWN_FIELD:appliesTo`，EXIT=1；
  - round3（failed-round3.log）：run=3e9d95b22d09，3197 控制面健康检查超时 120s，S1-S6 NOT_RUN；
  - round4（failed-round4.log / real-run-live.log 前段）：run=b4443179052d（START 11:19:49），同 round3；
  - round5（real-run-live.failed-round5.log，11:25:39 起）：run=8a23a1a3a145，S1-S6 NOT_RUN，根因见 `run-live-kept-round5/control-plane.log`：`PlatformError: edc.build`（code APP_SCENARIO_UNKNOWN，defaultScenario 未登记）；隔离环境已归档至 `test-runs/run-live-kept-round5/`（run-live-kept/ 后被 round6 覆盖）。
  - round6（终局，real-run-live.log 末段，11:42:06–11:54:59）：run=538363d589f9，S1-S6 全部 PASS，summary {"total":6,"pass":6,"fail":0,"notRun":0,"exitCode":0}，报告 environment.rootDir=...\run-538363d589f9\tmp\dsh-run-live-LnVt88；wrapper 日志 END EXIT=1 系 --keep 进程写完报告后不退出、被 taskkill /F 终止（非场景失败）；隔离环境保留至 `test-runs/run-live-kept/`，沉淀产物见 workspace/.platform/runs/27a7a75d-…/。
  - `test-runs/real-run-live.log` 与 `reports/final/run-live-final.json` 为终局快照（round6，6/6 PASS）；本清单已按 2026-12-16 终局 delta 更新至与目录现状一致。
- capture-live.mjs：真跑证据留存 wrapper，经 isolated-pg 调起 run-live；stdout/stderr 同步 tee 到 `run-live-stderr-full.log`（不截断），报告写 `reports/final/run-live-final.json`，--keep 时将隔离环境（控制面/知识服务日志、部署清单）保留到 `run-live-kept/` 后清理残留。
- 10:16–10:19 mtime 刷新披露：本方一名 coder 在工作区做了全仓 `git stash -u` + pop（输出丢 /dev/null）；无内容损坏；约 890 文件 mtime 刷新、22 个 packages/platform-knowledge/lib/* 已暂存、遗留 1 条 stash@{0}（与现状重复）；处置待用户，本清单不自行 drop/restore。
