# 失败原因码集中登记（FAL-14）

- schema：dsh.reason-code-registry/1
- 生成时间：2026-12-13T00:45:10.349Z
- gitHead：b6e4749f33d12f786551df77daf784a22075bfa3
- 扫描范围：packages/*/src, plugins/*/src
- 不同码总数：1472（65 个已登记于 G0 §3；G0 表中代码未出现 29 个）

新增原因码必须先登记于 G0 登记册 §3，再用 `node scripts/reason-code-register.mjs build` 更新本清单。

| 失败码 | G0 §3 | 语义 | HTTP | 出现位置 |
|---|---|---|---|---|
| `ACCEPTANCE_CHECK_NOT_A_CLAIM` | 否 |  |  | packages/platform-knowledge/src/acceptance.ts:146 (error-arg) |
| `ACCEPTANCE_CHECKS_REQUIRED` | 否 |  |  | packages/platform-knowledge/src/acceptance.ts:140 (error-arg) |
| `ACCEPTANCE_CLAIM_WITH_MULTIPLE_CHECKS` | 否 |  |  | packages/platform-knowledge/src/acceptance.ts:147 (error-arg) |
| `ACCEPTANCE_CLAIM_WITHOUT_CHECK` | 否 |  |  | packages/platform-knowledge/src/acceptance.ts:151 (error-arg) |
| `ACCEPTANCE_EVIDENCE_DIGEST_MISSING` | 否 |  |  | packages/platform-knowledge/src/acceptance.ts:168 (error-arg) |
| `ACCEPTANCE_EVIDENCE_MISSING` | 否 |  |  | packages/platform-knowledge/src/acceptance.ts:166 (error-arg)<br>packages/platform-knowledge/src/acceptance.ts:209 (error-arg) |
| `ACCEPTANCE_EVIDENCE_NOT_JSON` | 否 |  |  | packages/platform-knowledge/src/acceptance.ts:215 (error-arg) |
| `ACCEPTANCE_GUARD_DUPLICATE` | 否 |  |  | packages/platform-knowledge/src/acceptance.ts:158 (error-arg) |
| `ACCEPTANCE_GUARD_GROUP_INVALID` | 否 |  |  | packages/platform-knowledge/src/acceptance.ts:159 (error-arg) |
| `ACCEPTANCE_GUARD_ID_INVALID` | 否 |  |  | packages/platform-knowledge/src/acceptance.ts:157 (error-arg) |
| `ACCEPTANCE_GUARDS_INCOMPLETE` | 否 |  |  | packages/platform-knowledge/src/acceptance.ts:163 (error-arg) |
| `ACCEPTANCE_NO_CLAIMS` | 否 |  |  | packages/platform-knowledge/src/acceptance.ts:133 (error-arg) |
| `ACCEPTANCE_OP_INVALID` | 否 |  |  | packages/platform-knowledge/src/acceptance.ts:169 (error-arg) |
| `ACCEPTANCE_POINTER_INVALID` | 否 |  |  | packages/platform-knowledge/src/acceptance.ts:67 (error-arg) |
| `ACCEPTANCE_SPEC_INVALID` | 否 |  |  | packages/platform-knowledge/src/acceptance.ts:134 (error-arg) |
| `ACCEPTANCE_SUITE_ID_INVALID` | 否 |  |  | packages/platform-knowledge/src/acceptance.ts:136 (error-arg) |
| `ACCEPTANCE_SUITE_VERSION_INVALID` | 否 |  |  | packages/platform-knowledge/src/acceptance.ts:139 (error-arg) |
| `ACCEPTANCE_VALUE_REQUIRED` | 否 |  |  | packages/platform-knowledge/src/acceptance.ts:170 (error-arg) |
| `ACCESS_REVOKED` | 否 |  |  | packages/platform-control/src/identity/tenant-channel.ts:167 (error-arg)<br>packages/platform-identity/src/enterprise/revocation.ts:66 (error-arg) |
| `ACTIVATION_AUDIENCE_MISSING` | 否 |  |  | packages/platform-knowledge/src/consumption/activation.ts:72 (code-property) |
| `ACTIVATION_OWNER_MISSING` | 否 |  |  | packages/platform-knowledge/src/consumption/activation.ts:59 (code-property) |
| `ACTIVATION_REQUIRES_A1` | 否 |  |  | packages/platform-knowledge/src/consumption/activation.ts:61 (code-property) |
| `ACTIVATION_SCOPE_INCOMPLETE` | 否 |  |  | packages/platform-knowledge/src/consumption/activation.ts:69 (code-property) |
| `ACTIVATION_TIER_INVALID` | 否 |  |  | packages/platform-knowledge/src/consumption/activation.ts:55 (code-property) |
| `ACTIVATION_VALIDITY_INVALID` | 否 |  |  | packages/platform-knowledge/src/consumption/activation.ts:75 (code-property) |
| `ADMISSION_GRANT_ALREADY_REVOKED` | 否 |  |  | packages/platform-identity/src/enterprise/admission.ts:208 (error-arg) |
| `ADMISSION_GRANT_INVALID` | 否 |  |  | packages/platform-identity/src/enterprise/admission.ts:154 (error-arg)<br>packages/platform-identity/src/enterprise/admission.ts:156 (error-arg)<br>packages/platform-identity/src/enterprise/admission.ts:164 (error-arg)<br>packages/platform-identity/src/enterprise/admission.ts:168 (error-arg)<br>packages/platform-identity/src/enterprise/admission.ts:176 (error-arg)<br>packages/platform-identity/src/enterprise/admission.ts:179 (error-arg) |
| `ADMISSION_GRANT_NOT_FOUND` | 否 |  |  | packages/platform-identity/src/enterprise/admission.ts:207 (error-arg) |
| `ADMISSION_LOOKUP_INVALID` | 否 |  |  | packages/platform-identity/src/enterprise/admission.ts:221 (error-arg) |
| `ADMISSION_REQUEST_INVALID` | 否 |  |  | packages/platform-identity/src/enterprise/admission.ts:265 (error-arg) |
| `ADMISSION_REVOKE_INVALID` | 否 |  |  | packages/platform-identity/src/enterprise/admission.ts:204 (error-arg) |
| `ALERT_CHANNEL_INVALID` | 是 | 告警 webhook 地址不是 http(s) 形状，按配置错误拒绝投递（OPS-01） | 400 | packages/platform-control/src/ops/alert-delivery.ts:96 (error-arg) |
| `ALS_SUMMARY_FAILED` | 否 |  |  | plugins/dm-dvp/src/inputs.ts:216 (error-arg) |
| `ANSWER_OPTION_UNKNOWN` | 否 |  |  | packages/platform-workbench/src/forms.ts:190 (error-arg) |
| `ANSWER_QUESTION_DUPLICATE` | 否 |  |  | packages/platform-workbench/src/forms.ts:179 (error-arg) |
| `ANSWER_QUESTION_INVALID` | 否 |  |  | packages/platform-workbench/src/forms.ts:178 (error-arg) |
| `ANSWER_QUESTIONS_EMPTY` | 否 |  |  | packages/platform-workbench/src/forms.ts:175 (error-arg) |
| `ANSWER_REQUIRED` | 否 |  |  | packages/platform-workbench/src/forms.ts:182 (error-arg)<br>packages/platform-workbench/src/forms.ts:194 (error-arg) |
| `ANSWER_SINGLE_SELECT` | 否 |  |  | packages/platform-workbench/src/forms.ts:192 (error-arg) |
| `API_ROUTE_NOT_FOUND` | 否 |  |  | packages/platform-control/src/http.ts:2670 (code-property) |
| `APP_ACCOUNTABILITY_INCOMPLETE` | 否 |  |  | packages/platform-control/src/registry.ts:193 (error-arg)<br>packages/platform-control/src/registry.ts:196 (error-arg)<br>packages/platform-control/src/registry.ts:199 (error-arg)<br>packages/platform-control/src/registry.ts:205 (error-arg) |
| `APP_APPROVAL_DIGEST_MISMATCH` | 否 |  |  | packages/platform-control/src/service.ts:2739 (error-arg)<br>packages/platform-control/src/service.ts:3508 (error-arg) |
| `APP_APPROVAL_INVALID` | 否 |  |  | packages/platform-control/src/service.ts:2743 (error-arg)<br>packages/platform-control/src/service.ts:2751 (error-arg)<br>packages/platform-control/src/service.ts:2755 (error-arg)<br>packages/platform-control/src/service.ts:2953 (error-arg) |
| `APP_APPROVAL_NOT_FOUND` | 否 |  |  | packages/platform-control/src/service.ts:2950 (error-arg) |
| `APP_APPROVAL_SEPARATION_OF_DUTIES` | 否 |  |  | packages/platform-control/src/service.ts:2746 (error-arg) |
| `APP_APPROVAL_SIGNATURE_INTENT_INVALID` | 否 |  |  | packages/platform-control/src/service.ts:2766 (error-arg) |
| `APP_APPROVAL_SIGNOFF_INVALID` | 否 |  |  | packages/platform-control/src/service.ts:2774 (error-arg) |
| `APP_APPROVAL_SIGNOFF_REQUIRED` | 否 |  |  | packages/platform-control/src/service.ts:2778 (error-arg) |
| `APP_DEFAULT_RELEASE_MISSING` | 否 |  |  | packages/platform-control/src/service.ts:3675 (error-arg)<br>packages/platform-control/src/service.ts:5097 (error-arg)<br>packages/platform-control/src/service.ts:5360 (error-arg) |
| `APP_DEFAULT_REVISION_INVALID` | 否 |  |  | packages/platform-control/src/service.ts:4840 (error-arg) |
| `APP_DEFAULT_REVISION_STALE` | 否 |  |  | packages/platform-control/src/service.ts:2930 (error-arg)<br>packages/platform-control/src/service.ts:3678 (error-arg)<br>packages/platform-control/src/service.ts:3688 (error-arg)<br>packages/platform-control/src/service.ts:4868 (error-arg) |
| `APP_DESCRIPTOR_INVALID` | 否 |  |  | packages/platform-control/src/input-schema.ts:35 (error-arg)<br>packages/platform-control/src/input-schema.ts:38 (error-arg)<br>packages/platform-control/src/input-schema.ts:41 (error-arg)<br>packages/platform-control/src/input-schema.ts:44 (error-arg)<br>packages/platform-control/src/input-schema.ts:49 (error-arg)<br>packages/platform-control/src/input-schema.ts:53 (error-arg)<br>packages/platform-control/src/input-schema.ts:59 (error-arg)<br>packages/platform-control/src/input-schema.ts:62 (error-arg)<br>packages/platform-control/src/input-schema.ts:65 (error-arg)<br>packages/platform-control/src/registry.ts:75 (error-arg)<br>packages/platform-control/src/registry.ts:86 (error-arg)<br>packages/platform-control/src/registry.ts:127 (error-arg)<br>packages/platform-control/src/registry.ts:132 (error-arg)<br>packages/platform-control/src/registry.ts:136 (error-arg)<br>packages/platform-control/src/registry.ts:138 (error-arg)<br>packages/platform-control/src/registry.ts:142 (error-arg)<br>packages/platform-control/src/registry.ts:145 (error-arg)<br>packages/platform-control/src/registry.ts:149 (error-arg)<br>packages/platform-control/src/registry.ts:153 (error-arg)<br>packages/platform-control/src/registry.ts:160 (error-arg)<br>packages/platform-control/src/registry.ts:166 (error-arg)<br>packages/platform-control/src/registry.ts:171 (error-arg)<br>packages/platform-control/src/registry.ts:174 (error-arg)<br>packages/platform-control/src/registry.ts:179 (error-arg)<br>packages/platform-control/src/registry.ts:182 (error-arg)<br>packages/platform-control/src/registry.ts:241 (error-arg)<br>packages/platform-control/src/registry.ts:258 (error-arg)<br>packages/platform-control/src/registry.ts:261 (error-arg)<br>packages/platform-control/src/registry.ts:266 (error-arg)<br>packages/platform-control/src/release-manifest.ts:58 (error-arg)<br>packages/platform-control/src/release-manifest.ts:68 (error-arg)<br>packages/platform-control/src/release-manifest.ts:76 (error-arg)<br>packages/platform-control/src/release-manifest.ts:79 (error-arg)<br>packages/platform-control/src/release-manifest.ts:85 (error-arg)<br>packages/platform-control/src/release-manifest.ts:159 (error-arg)<br>packages/platform-control/src/release-manifest.ts:165 (error-arg)<br>packages/platform-control/src/release-manifest.ts:169 (error-arg) |
| `APP_ISSUE_BUSINESS_KEYS_INVALID` | 否 |  |  | packages/platform-control/src/registry.ts:298 (error-arg)<br>packages/platform-control/src/review/issue-business-key-policy.ts:18 (error-arg)<br>packages/platform-control/src/review/issue-ledger-service.ts:22 (error-arg)<br>packages/platform-control/src/review/issue-ledger-service.ts:26 (error-arg) |
| `APP_ISSUE_CATEGORIES_INVALID` | 否 |  |  | packages/platform-control/src/registry.ts:304 (error-arg)<br>packages/platform-control/src/registry.ts:309 (error-arg)<br>packages/platform-control/src/review/issue-business-key-policy.ts:25 (error-arg)<br>packages/platform-control/src/review/issue-business-key-policy.ts:29 (error-arg) |
| `APP_NOT_FOUND` | 否 |  |  | packages/platform-control/src/registry.ts:469 (error-arg)<br>packages/platform-control/src/service.ts:4144 (error-arg) |
| `APP_PROVENANCE_INVALID` | 否 |  |  | packages/platform-control/src/registry.ts:319 (error-arg)<br>packages/platform-control/src/registry.ts:324 (error-arg)<br>packages/platform-control/src/registry.ts:329 (error-arg)<br>packages/platform-control/src/registry.ts:334 (error-arg)<br>packages/platform-control/src/registry.ts:340 (error-arg) |
| `APP_RECORD_CHANGED` | 否 |  |  | packages/platform-control/src/pg/store/work-crud.ts:78 (error-arg)<br>packages/platform-control/src/registry.ts:481 (error-arg)<br>packages/platform-control/src/store.ts:2218 (error-arg) |
| `APP_RELEASE_APPROVAL_EXPIRED` | 否 |  |  | packages/platform-control/src/fault/fault-catalog.ts:70 (code-property)<br>packages/platform-control/src/service.ts:3511 (error-arg) |
| `APP_RELEASE_BANNED` | 否 |  |  | packages/platform-control/src/service.ts:8697 (error-arg)<br>packages/platform-control/src/service.ts:10733 (error-arg) |
| `APP_RELEASE_CAPABILITIES_REQUIRED` | 否 |  |  | packages/platform-control/src/registry.ts:283 (error-arg) |
| `APP_RELEASE_CONFLICT` | 否 |  |  | packages/platform-control/src/registry.ts:444 (error-arg) |
| `APP_RELEASE_INVALID` | 否 |  |  | packages/platform-control/src/registry.ts:239 (error-arg) |
| `APP_RELEASE_NOT_ACTIVE` | 否 |  |  | packages/platform-control/src/registry.ts:488 (error-arg)<br>packages/platform-control/src/service.ts:2737 (error-arg)<br>packages/platform-control/src/service.ts:3671 (error-arg)<br>packages/platform-control/src/service.ts:4843 (error-arg)<br>packages/platform-control/src/service.ts:5812 (error-arg)<br>packages/platform-control/src/service.ts:8724 (error-arg) |
| `APP_RELEASE_NOT_APPROVED` | 否 |  |  | packages/platform-control/src/service.ts:3505 (error-arg) |
| `APP_RELEASE_PLAN_INVALID` | 否 |  |  | packages/platform-control/src/registry.ts:406 (error-arg) |
| `APP_RELEASE_PROVIDERS_REQUIRED` | 否 |  |  | packages/platform-control/src/registry.ts:286 (error-arg) |
| `APP_RELEASE_REVOKED` | 否 |  |  | packages/platform-control/src/registry.ts:416 (error-arg)<br>packages/platform-control/src/service.ts:10744 (error-arg) |
| `APP_REQUIRED_ROLES_INVALID` | 否 |  |  | packages/platform-control/src/registry.ts:220 (error-arg)<br>packages/platform-control/src/registry.ts:225 (error-arg) |
| `APP_REQUIRED_ROLES_MISSING` | 否 |  |  | packages/platform-control/src/registry.ts:216 (error-arg) |
| `APP_ROLE_UNKNOWN` | 否 |  |  | packages/platform-control/src/registry.ts:228 (error-arg)<br>packages/platform-control/src/registry.ts:234 (error-arg) |
| `APP_ROLLBACK_INVALID` | 否 |  |  | packages/platform-control/src/service.ts:3667 (error-arg)<br>packages/platform-control/src/service.ts:3669 (error-arg) |
| `APP_SCENARIO_UNKNOWN` | 否 |  |  | packages/platform-control/src/registry.ts:209 (error-arg) |
| `APP_STATE_INVALID` | 否 |  |  | packages/platform-control/src/registry.ts:494 (error-arg) |
| `APP_UPGRADE_GATE_BLOCKED` | 否 |  |  | packages/platform-control/src/release/upgrade-gate.ts:130 (error-arg) |
| `ARBITRATION_EVIDENCE_REQUIRED` | 是 | 仲裁未附证据引用（ORC-05） | 422 | packages/platform-control/src/review/arbitration-scope.ts:46 (error-arg) |
| `ARBITRATION_NO_PENDING` | 是 | 没有待裁的死锁发现（ORC-05） | 409 | packages/platform-control/src/review/arbitration-scope.ts:30 (error-arg) |
| `ARBITRATION_SCOPE_VIOLATION` | 是 | 仲裁越过范围：多裁、裁不在待裁清单或方向非法（ORC-05） | 422 | packages/platform-control/src/review/arbitration-scope.ts:33 (error-arg)<br>packages/platform-control/src/review/arbitration-scope.ts:36 (error-arg)<br>packages/platform-control/src/review/arbitration-scope.ts:39 (error-arg)<br>packages/platform-control/src/review/arbitration-scope.ts:42 (error-arg) |
| `ARBITRATION_TARGET_NOT_FOUND` | 否 |  |  | packages/platform-runtime/src/repair/dispute-levels.ts:160 (error-arg) |
| `ARCHIVE_COMMIT_CLEANUP_FAILED` | 否 |  |  | plugins/dm-listing/src/archive.ts:218 (error-arg) |
| `ARCHIVE_DESTINATION_NOT_EMPTY` | 否 |  |  | plugins/dm-listing/src/archive.ts:198 (error-arg) |
| `ARCHIVE_EMPTY` | 否 |  |  | plugins/dm-listing/src/archive.ts:281 (error-arg) |
| `ARCHIVE_OPEN_FAILED` | 否 |  |  | plugins/dm-listing/src/archive.ts:145 (error-arg) |
| `ARCHIVE_READ_FAILED` | 否 |  |  | plugins/dm-listing/src/archive.ts:174 (error-arg)<br>plugins/dm-listing/src/archive.ts:184 (error-arg) |
| `ARCHIVE_TOO_LARGE` | 否 |  |  | packages/platform-workbook/src/index.js:71 (error-arg)<br>packages/platform-workbook/src/index.ts:60 (error-arg) |
| `ARM_COMPARISON_DUPLICATE_ARM` | 否 |  |  | packages/platform-control/src/training/arm-comparison-protocol.ts:90 (error-arg) |
| `ARM_COMPARISON_MISSING_KIND` | 否 |  |  | packages/platform-control/src/training/arm-comparison-protocol.ts:85 (error-arg) |
| `ARM_COMPARISON_TOO_FEW_ARMS` | 否 |  |  | packages/platform-control/src/training/arm-comparison-protocol.ts:81 (error-arg) |
| `ARTIFACT_CHANGED` | 否 |  |  | plugins/dm-listing/src/runner.ts:42 (error-arg)<br>plugins/dm-listing/src/runner.ts:43 (error-arg)<br>plugins/dm-listing/src/runner.ts:45 (error-arg)<br>plugins/dm-listing/src/runner.ts:56 (error-arg) |
| `ARTIFACT_DIGEST_MISMATCH` | 否 |  |  | packages/platform-workbench/src/client/host-hardening.ts:225 (code-property)<br>packages/platform-workbench/src/client/host-hardening.ts:264 (code-property) |
| `ARTIFACT_DIGEST_MISSING` | 否 |  |  | packages/platform-workbench/src/client/host-hardening.ts:224 (code-property)<br>packages/platform-workbench/src/client/host-hardening.ts:256 (code-property) |
| `ARTIFACT_EXECUTION_INVALID` | 否 |  |  | packages/platform-viz/src/artifacts.ts:41 (error-arg) |
| `ARTIFACT_LIMIT_INVALID` | 否 |  |  | plugins/dm-listing/src/runner.ts:31 (error-arg) |
| `ARTIFACT_NAME_INVALID` | 否 |  |  | packages/platform-viz/src/artifacts.ts:49 (error-arg) |
| `ARTIFACT_NOT_RECORDED` | 否 |  |  | packages/platform-workbench/src/client/WorkbenchPage.tsx:714 (error-arg) |
| `ARTIFACT_NOT_REGULAR` | 否 |  |  | plugins/dm-listing/src/runner.ts:34 (error-arg) |
| `ARTIFACT_PATH_INVALID` | 否 |  |  | packages/platform-workbench/src/reports.ts:82 (error-arg)<br>plugins/dm-listing/src/service.ts:134 (error-arg)<br>plugins/dm-listing/src/service.ts:172 (error-arg)<br>plugins/dm-listing/src/service.ts:248 (error-arg) |
| `ARTIFACT_SESSION_INVALID` | 否 |  |  | packages/platform-viz/src/artifacts.ts:33 (error-arg) |
| `ARTIFACT_TOO_LARGE` | 否 |  |  | plugins/dm-listing/src/runner.ts:55 (error-arg) |
| `ARTIFACT_VERIFICATION_FAILED` | 否 |  |  | packages/platform-viz/src/artifacts.ts:92 (error-arg) |
| `ASSEMBLY_BASE_INVALID` | 否 |  |  | packages/platform-control/src/assembly.ts:87 (error-arg) |
| `ASSEMBLY_BUNDLE_CONFLICT` | 否 |  |  | packages/platform-control/src/assembly.ts:95 (error-arg)<br>packages/platform-control/src/assembly.ts:159 (error-arg) |
| `ASSEMBLY_BUNDLE_INVALID` | 否 |  |  | packages/platform-control/src/assembly.ts:42 (error-arg)<br>packages/platform-control/src/assembly.ts:113 (error-arg) |
| `ASSEMBLY_INPUT_INVALID` | 否 |  |  | packages/platform-control/src/assembly.ts:84 (error-arg)<br>packages/platform-control/src/assembly.ts:101 (error-arg) |
| `ASSEMBLY_NON_JSON_VALUE` | 否 |  |  | packages/platform-control/src/assembly.ts:30 (error-arg) |
| `ASSEMBLY_PACKAGE_CONFLICT` | 否 |  |  | packages/platform-control/src/assembly.ts:139 (error-arg) |
| `ASSEMBLY_PACKAGE_INVALID` | 否 |  |  | packages/platform-control/src/assembly.ts:36 (error-arg) |
| `ASSEMBLY_PROVIDER_CONFLICT` | 否 |  |  | packages/platform-control/src/assembly.ts:116 (error-arg) |
| `ASSEMBLY_PROVIDER_INVALID` | 否 |  |  | packages/platform-control/src/assembly.ts:104 (error-arg)<br>packages/platform-control/src/assembly.ts:106 (error-arg)<br>packages/platform-control/src/assembly.ts:109 (error-arg) |
| `ASSEMBLY_PROVIDER_MISSING` | 否 |  |  | packages/platform-control/src/assembly.ts:126 (error-arg) |
| `ASSERTION_AUDIENCE_MISMATCH` | 否 |  |  | packages/platform-identity/src/enterprise/assertion.ts:88 (code-property) |
| `ASSERTION_EXPIRED` | 否 |  |  | packages/platform-identity/src/enterprise/assertion.ts:93 (code-property) |
| `ASSERTION_ISSUER_UNTRUSTED` | 否 |  |  | packages/platform-identity/src/enterprise/assertion.ts:85 (code-property) |
| `ASSERTION_MISSING` | 否 |  |  | packages/platform-identity/src/enterprise/assertion.ts:81 (code-property) |
| `ASSERTION_NOT_YET_VALID` | 否 |  |  | packages/platform-identity/src/enterprise/assertion.ts:92 (code-property) |
| `ASSET_CATALOG_EXISTS` | 否 |  |  | packages/platform-control/src/enterprise/asset-catalog.ts:94 (error-arg) |
| `ASSET_CATALOG_NOT_FOUND` | 否 |  |  | packages/platform-control/src/enterprise/asset-catalog.ts:82 (error-arg) |
| `ASSET_CATALOG_RETIRED` | 否 |  |  | packages/platform-control/src/enterprise/asset-catalog.ts:100 (error-arg) |
| `ASSET_ID_INVALID` | 否 |  |  | packages/platform-knowledge/src/pg/store/templates.ts:22 (error-arg)<br>packages/platform-knowledge/src/store.ts:3422 (error-arg) |
| `ASSET_IMPACT_INVALID` | 是 | 资产影响清单不是 JSON 数组、元素不是 `kind:id` 或 kind 不在封闭词汇表内（ENT-04） | 400 | packages/platform-control/src/enterprise/asset-impact.ts:57 (error-arg)<br>packages/platform-control/src/enterprise/asset-impact.ts:59 (error-arg)<br>packages/platform-control/src/enterprise/asset-impact.ts:62 (error-arg)<br>packages/platform-control/src/enterprise/asset-impact.ts:68 (error-arg)<br>packages/platform-control/src/enterprise/asset-impact.ts:70 (error-arg) |
| `AUDIT_EXPORT_RANGE_INVALID` | 否 |  |  | packages/platform-control/src/http.ts:1638 (error-arg) |
| `AUDIT_PAGE_INVALID` | 否 |  |  | packages/platform-control/src/autonomy/audit-routes.ts:124 (error-arg)<br>packages/platform-control/src/service.ts:8212 (error-arg) |
| `AUTO_DISPOSITION_BASIS_REQUIRED` | 否 |  |  | packages/platform-control/src/autonomy/auto-disposition-recorder.ts:105 (error-arg) |
| `AUTONOMY_AUDIT_EVENT_INVALID` | 否 |  |  | packages/platform-control/src/autonomy/audit-recorder.ts:28 (error-arg)<br>packages/platform-control/src/autonomy/auto-disposition-recorder.ts:87 (error-arg) |
| `AUTONOMY_AUDIT_EXTRA_INVALID` | 否 |  |  | packages/platform-control/src/autonomy/audit-recorder.ts:77 (error-arg)<br>packages/platform-control/src/autonomy/audit-recorder.ts:80 (error-arg) |
| `AUTONOMY_AUDIT_QUERY_INVALID` | 否 |  |  | packages/platform-control/src/autonomy-audit-store.ts:141 (error-arg)<br>packages/platform-control/src/autonomy-audit-store.ts:144 (error-arg)<br>packages/platform-control/src/autonomy/audit-routes.ts:128 (error-arg)<br>packages/platform-control/src/pg/store/autonomy-attempts.ts:594 (error-arg)<br>packages/platform-control/src/pg/store/autonomy-attempts.ts:597 (error-arg) |
| `AUTONOMY_DECISION_ERRONEOUS` | 否 |  |  | packages/platform-control/src/fault/fault-catalog.ts:117 (code-property) |
| `AUTONOMY_DECISION_EVENT_INVALID` | 否 |  |  | packages/platform-control/src/autonomy/autonomy-audit-events.ts:55 (error-arg)<br>packages/platform-control/src/autonomy/autonomy-audit-events.ts:95 (error-arg) |
| `AUTONOMY_DECISION_UNAUDITED` | 否 |  |  | packages/platform-control/src/fault/fault-catalog.ts:118 (code-property) |
| `AUTONOMY_RELAX_INVALID` | 是 | 放宽申请的角色/场景/动作/上限/阈值字段不合法（AUT-05） | 400 | packages/platform-control/src/autonomy/relax-confirmation.ts:38 (error-arg)<br>packages/platform-control/src/service.ts:6811 (error-arg)<br>packages/platform-control/src/service.ts:6812 (error-arg)<br>packages/platform-control/src/service.ts:6813 (error-arg)<br>packages/platform-control/src/service.ts:6814 (error-arg)<br>packages/platform-control/src/service.ts:6818 (error-arg) |
| `AUTONOMY_THRESHOLD_FORBIDDEN` | 否 |  |  | packages/platform-runtime/src/decision/track-record.ts:297 (error-arg) |
| `BACKUP_AUDIT_ANCHOR_MISSING` | 否 |  |  | packages/platform-control/src/backup-pg.ts:359 (error-arg)<br>packages/platform-control/src/backup.ts:242 (error-arg) |
| `BACKUP_ENGINE_MISMATCH` | 否 |  |  | packages/platform-control/src/backup-pg.ts:307 (error-arg) |
| `BACKUP_MANIFEST_MISSING` | 否 |  |  | packages/platform-control/src/backup.ts:284 (error-arg)<br>packages/platform-control/src/recovery/guarded-restore-pg.ts:249 (error-arg)<br>packages/platform-control/src/recovery/guarded-restore-pg.ts:252 (error-arg) |
| `BACKUP_STALE_OVER_NEW_FACTS` | 否 |  |  | packages/platform-control/src/recovery/guarded-restore-pg.ts:154 (code-property)<br>packages/platform-control/src/recovery/restore-guard.ts:47 (code-property) |
| `BACKUP_TARGET_NOT_EMPTY` | 否 |  |  | packages/platform-control/src/backup-pg.ts:317 (error-arg)<br>packages/platform-control/src/backup.ts:178 (error-arg) |
| `BACKUP_VERIFY_FAILED` | 否 |  |  | packages/platform-control/src/backup-pg.ts:417 (error-arg)<br>packages/platform-control/src/backup-pg.ts:438 (error-arg)<br>packages/platform-control/src/backup-pg.ts:444 (error-arg)<br>packages/platform-control/src/backup.ts:496 (error-arg)<br>packages/platform-control/src/backup.ts:535 (error-arg)<br>packages/platform-control/src/backup.ts:542 (error-arg)<br>packages/platform-control/src/fault/fault-catalog.ts:48 (code-property) |
| `BACKUP_WATERMARK_UNKNOWN` | 否 |  |  | packages/platform-control/src/recovery/guarded-restore-pg.ts:143 (code-property)<br>packages/platform-control/src/recovery/guarded-restore-pg.ts:149 (code-property)<br>packages/platform-control/src/recovery/restore-guard.ts:40 (code-property) |
| `BINDING_DOMAIN_REQUIRED` | 否 |  |  | packages/platform-workbench/src/work-context.ts:215 (error-arg) |
| `BINDING_INVALID` | 否 |  |  | packages/platform-control/src/session-bindings.ts:125 (error-arg)<br>packages/platform-control/src/session-bindings.ts:131 (error-arg)<br>packages/platform-control/src/session-bindings.ts:133 (error-arg)<br>packages/platform-control/src/session-bindings.ts:154 (error-arg) |
| `BINDING_RELEASE_DIGEST_MISSING` | 否 |  |  | packages/platform-workbench/src/work-context.ts:216 (error-arg) |
| `BINDING_REVISION_STALE` | 否 |  |  | packages/platform-control/src/session-bindings.ts:147 (error-arg) |
| `BINDING_SESSION_CONFLICT` | 否 |  |  | packages/platform-control/src/session-bindings.ts:137 (error-arg) |
| `BINDING_SESSION_REQUIRED` | 否 |  |  | packages/platform-workbench/src/work-context.ts:214 (error-arg) |
| `BINDING_WORKSPACE_REQUIRED` | 否 |  |  | packages/platform-workbench/src/client/WorkbenchPage.tsx:5263 (error-arg)<br>packages/platform-workbench/src/work-context.ts:213 (error-arg) |
| `BUDGET_AMOUNT_INVALID` | 否 |  |  | packages/platform-runtime/src/execution-limits/budget-ledger.ts:63 (error-arg) |
| `BUDGET_EXHAUSTED` | 是 | 预算耗尽 | 429 | packages/platform-control/src/fault/fault-catalog.ts:96 (code-property)<br>packages/platform-control/src/service.ts:10984 (error-arg) |
| `BUDGET_EXTENSION_INVALID` | 是 | 预算扩限维度为空、原因为空或新值未上调（ORC-06，只允许上调） | 400 | packages/platform-control/src/autonomy/budget-extension.ts:49 (error-arg)<br>packages/platform-control/src/autonomy/budget-extension.ts:52 (error-arg)<br>packages/platform-control/src/autonomy/budget-extension.ts:55 (error-arg)<br>packages/platform-control/src/autonomy/budget-extension.ts:58 (error-arg)<br>packages/platform-control/src/autonomy/budget-extension.ts:61 (error-arg)<br>packages/platform-control/src/service.ts:6724 (error-arg)<br>packages/platform-control/src/service.ts:6727 (error-arg) |
| `BUDGET_EXTENSION_UNAUDITED` | 否 |  |  | packages/platform-runtime/src/execution-limits/budget-ledger.ts:187 (error-arg)<br>packages/platform-runtime/src/execution-limits/budget-ledger.ts:191 (error-arg) |
| `BUDGET_SCOPE_ALREADY_RESERVED` | 否 |  |  | packages/platform-runtime/src/execution-limits/budget-ledger.ts:149 (error-arg) |
| `BUILD_REQUIRED` | 否 |  |  | plugins/dm-participants/src/index.ts:521 (error-arg)<br>plugins/dm-participants/src/index.ts:586 (error-arg)<br>plugins/dm-participants/src/index.ts:619 (error-arg)<br>plugins/dm-participants/src/index.ts:640 (error-arg) |
| `BULK_DIRECTORY_NOT_FOUND` | 否 |  |  | plugins/dm-dvp/src/input.ts:408 (error-arg)<br>plugins/dm-dvp/src/input.ts:430 (error-arg) |
| `BULK_FILE_BAD_JSON` | 否 |  |  | plugins/dm-dvp/src/input.ts:442 (error-arg) |
| `BULK_FILE_NOT_ARRAY` | 否 |  |  | plugins/dm-dvp/src/input.ts:443 (error-arg) |
| `BULK_FILE_NOT_FOUND` | 否 |  |  | plugins/dm-dvp/src/input.ts:435 (error-arg)<br>plugins/dm-dvp/src/input.ts:436 (error-arg) |
| `BULK_FILE_TOO_LARGE` | 否 |  |  | plugins/dm-dvp/src/input.ts:437 (error-arg) |
| `BULK_REF_OUTSIDE_DIRECTORY` | 否 |  |  | plugins/dm-dvp/src/input.ts:433 (error-arg) |
| `CANCEL_TIMEOUT_INVALID` | 否 |  |  | packages/platform-control/src/service.ts:1425 (error-arg) |
| `CANDIDATE_FREEZE_INVALID` | 否 |  |  | packages/platform-control/src/workbench-deploy.ts:261 (error-arg)<br>packages/platform-control/src/workbench-deploy.ts:276 (error-arg)<br>packages/platform-control/src/workbench-deploy.ts:282 (error-arg)<br>packages/platform-control/src/workbench-deploy.ts:288 (error-arg)<br>packages/platform-control/src/workbench-deploy.ts:305 (error-arg)<br>packages/platform-control/src/workbench-deploy.ts:309 (error-arg)<br>packages/platform-control/src/workbench-deploy.ts:311 (error-arg)<br>packages/platform-control/src/workbench-deploy.ts:370 (error-arg)<br>packages/platform-control/src/workbench-deploy.ts:378 (error-arg) |
| `CANDIDATE_FREEZE_SECRET_LEAK` | 否 |  |  | packages/platform-control/src/workbench-deploy.ts:270 (error-arg) |
| `CANDIDATE_PROVENANCE_INPUT_INVALID` | 否 |  |  | packages/platform-control/src/delivery/candidate-provenance-model.ts:388 (error-arg)<br>packages/platform-control/src/delivery/candidate-provenance-model.ts:394 (error-arg)<br>packages/platform-control/src/delivery/candidate-provenance-routes.ts:60 (error-arg)<br>packages/platform-control/src/delivery/candidate-provenance-service.ts:66 (error-arg)<br>packages/platform-control/src/delivery/candidate-provenance-service.ts:71 (error-arg) |
| `CANDIDATE_PROVENANCE_NOT_FOUND` | 否 |  |  | packages/platform-control/src/delivery/candidate-provenance-service.ts:97 (error-arg) |
| `CANDIDATE_PROVENANCE_ROW_INVALID` | 否 |  |  | packages/platform-control/src/delivery/candidate-provenance-store.ts:39 (error-arg)<br>packages/platform-control/src/delivery/candidate-provenance-store.ts:42 (error-arg) |
| `CANDIDATE_PROVENANCE_RUN_NOT_FOUND` | 否 |  |  | packages/platform-control/src/delivery/candidate-provenance-service.ts:106 (error-arg) |
| `CAPTURE_EMPTY_DIFF_REFUSED` | 否 |  |  | plugins/dm-dvp/src/index.ts:220 (error-arg) |
| `CATALOG_PAGE_INVALID` | 否 |  |  | packages/platform-control/src/service.ts:5044 (error-arg)<br>packages/platform-control/src/service.ts:5046 (error-arg) |
| `CELL_REFERENCE_DUPLICATE` | 否 |  |  | packages/platform-workbook/src/index.js:249 (error-arg)<br>packages/platform-workbook/src/index.js:314 (error-arg)<br>packages/platform-workbook/src/index.ts:183 (error-arg)<br>packages/platform-workbook/src/index.ts:230 (error-arg) |
| `CELL_REFERENCE_INVALID` | 否 |  |  | packages/platform-workbook/src/index.js:27 (error-arg)<br>packages/platform-workbook/src/index.js:30 (error-arg)<br>packages/platform-workbook/src/index.js:254 (error-arg)<br>packages/platform-workbook/src/index.js:303 (error-arg)<br>packages/platform-workbook/src/index.js:312 (error-arg)<br>packages/platform-workbook/src/index.js:349 (error-arg)<br>packages/platform-workbook/src/index.js:352 (error-arg)<br>packages/platform-workbook/src/index.js:358 (error-arg)<br>packages/platform-workbook/src/index.ts:22 (error-arg)<br>packages/platform-workbook/src/index.ts:24 (error-arg)<br>packages/platform-workbook/src/index.ts:185 (error-arg)<br>packages/platform-workbook/src/index.ts:223 (error-arg)<br>packages/platform-workbook/src/index.ts:229 (error-arg)<br>packages/platform-workbook/src/index.ts:256 (error-arg)<br>packages/platform-workbook/src/index.ts:258 (error-arg)<br>packages/platform-workbook/src/index.ts:263 (error-arg) |
| `CELL_TOO_LARGE` | 否 |  |  | packages/platform-workbook/src/index.js:275 (error-arg)<br>packages/platform-workbook/src/index.js:325 (error-arg)<br>packages/platform-workbook/src/index.js:337 (error-arg)<br>packages/platform-workbook/src/index.js:401 (error-arg)<br>packages/platform-workbook/src/index.ts:200 (error-arg)<br>packages/platform-workbook/src/index.ts:236 (error-arg)<br>packages/platform-workbook/src/index.ts:246 (error-arg)<br>packages/platform-workbook/src/index.ts:295 (error-arg) |
| `CENTRAL_EXTRACT_EMPTY` | 否 |  |  | plugins/dm-viz/src/central.ts:163 (error-arg) |
| `CHANGE_REPORT_FACT_INVALID` | 否 |  |  | packages/platform-control/src/delivery/change-facts.ts:50 (error-arg) |
| `CHANGE_REPORT_TARGET_INVALID` | 否 |  |  | packages/platform-control/src/delivery/change-report-routes.ts:65 (error-arg) |
| `CHANGE_REPORT_TARGET_REQUIRED` | 否 |  |  | packages/platform-control/src/delivery/change-report-routes.ts:62 (error-arg) |
| `CHART_PRESET_UNKNOWN` | 否 |  |  | packages/platform-viz/src/catalog.ts:182 (error-arg) |
| `CHART_TYPE_UNKNOWN` | 否 |  |  | packages/platform-viz/src/catalog.ts:175 (error-arg) |
| `CHECKER_VERSION_STALE` | 否 |  |  | plugins/dm-listing/src/service.ts:262 (error-arg) |
| `CITATION_DIGEST_STALE` | 否 |  |  | packages/platform-runtime/src/review/citation-check.ts:82 (code-property)<br>packages/platform-runtime/src/review/citation-check.ts:116 (code-property)<br>packages/platform-runtime/src/review/citation-check.ts:123 (code-property) |
| `CITATION_INPUT_NOT_FOUND` | 否 |  |  | packages/platform-runtime/src/review/citation-check.ts:75 (code-property) |
| `CITATION_INVALID` | 否 |  |  | packages/platform-control/src/fault/fault-catalog.ts:86 (code-property)<br>packages/platform-runtime/src/review/citation-check.ts:59 (error-arg)<br>packages/platform-runtime/src/review/citation-check.ts:61 (error-arg)<br>packages/platform-runtime/src/review/citation-check.ts:64 (error-arg)<br>packages/platform-runtime/src/review/citation-check.ts:67 (error-arg) |
| `CITATION_KNOWLEDGE_NOT_FOUND` | 否 |  |  | packages/platform-runtime/src/review/citation-check.ts:94 (code-property) |
| `CITATION_METHOD_AS_RULING` | 否 |  |  | packages/platform-runtime/src/review/citation-check.ts:137 (code-property) |
| `CITATION_NOT_IN_BINDING` | 否 |  |  | packages/platform-runtime/src/review/citation-check.ts:102 (code-property)<br>packages/platform-runtime/src/review/citation-check.ts:109 (code-property)<br>packages/platform-runtime/src/review/citation-check.ts:130 (code-property) |
| `CITATION_PREMISE_MISSING` | 否 |  |  | packages/platform-runtime/src/review/citation-check.ts:156 (code-property) |
| `CLAIM_ID_DUPLICATE` | 否 |  |  | packages/platform-knowledge/src/claims/claim-digest.ts:70 (error-arg) |
| `CLAIM_ID_INVALID` | 否 |  |  | packages/platform-knowledge/src/claims/claim-digest.ts:69 (error-arg) |
| `CLAIM_SET_EMPTY` | 否 |  |  | packages/platform-knowledge/src/claims/claim-digest.ts:66 (error-arg) |
| `CONSULT_CONCLUSION_INVALID` | 是 | 会诊结论缺总述、议题、异议清单或证据引用（SCN-09） | 422 | packages/platform-control/src/scenarios/consult-conclusion.ts:46 (error-arg)<br>packages/platform-control/src/scenarios/consult-conclusion.ts:53 (error-arg)<br>packages/platform-control/src/scenarios/consult-conclusion.ts:60 (error-arg)<br>packages/platform-control/src/scenarios/consult-conclusion.ts:71 (error-arg)<br>packages/platform-control/src/scenarios/consult-conclusion.ts:82 (error-arg) |
| `CONSULT_CONCLUSION_NOT_CONSULT` | 是 | 非会诊队形的 Run 登记会诊结论（SCN-09） | 409 | packages/platform-control/src/service.ts:6907 (error-arg) |
| `CONTEXT_BUDGET_INVALID` | 否 |  |  | packages/platform-runtime/src/orchestration/context-budget.ts:54 (error-arg)<br>packages/platform-runtime/src/orchestration/context-budget.ts:65 (error-arg) |
| `CONTEXT_SEGMENT_SOURCE_MISSING` | 是 | 装入片段无法固定来源（缺文档标识/修订/摘要，ORC-11，KNW-23） | 409 | packages/platform-control/src/orchestration/context-source.ts:16 (code-property)<br>packages/platform-control/src/orchestration/context-source.ts:24 (code-property)<br>packages/platform-control/src/orchestration/context-source.ts:26 (code-property)<br>packages/platform-control/src/orchestration/context-source.ts:29 (code-property)<br>packages/platform-control/src/orchestration/context-source.ts:32 (code-property) |
| `CONTEXT_SUMMARY_INCOMPLETE` | 是 | 压缩摘要缺强制内容（禁用条件/反例/许可/缺证动作/续读定位，ORC-11） | 422 | packages/platform-control/src/fault/fault-catalog.ts:85 (code-property)<br>packages/platform-control/src/service.ts:6773 (error-arg)<br>packages/platform-runtime/src/orchestration/context-budget.ts:127 (error-arg)<br>packages/platform-runtime/src/orchestration/context-budget.ts:135 (error-arg) |
| `CONTROL_RUNTIME_UNAVAILABLE` | 否 |  |  | packages/platform-control/src/http.ts:708 (error-arg) |
| `CONTROLLED_FILES_DUPLICATE` | 否 |  |  | packages/platform-control/src/controlled-files.ts:63 (error-arg) |
| `CONTROLLED_FILES_INVALID` | 否 |  |  | packages/platform-control/src/controlled-files.ts:44 (error-arg)<br>packages/platform-control/src/controlled-files.ts:45 (error-arg)<br>packages/platform-control/src/controlled-files.ts:47 (error-arg)<br>packages/platform-control/src/controlled-files.ts:51 (error-arg)<br>packages/platform-control/src/controlled-files.ts:55 (error-arg)<br>packages/platform-control/src/controlled-files.ts:57 (error-arg)<br>packages/platform-control/src/controlled-files.ts:60 (error-arg) |
| `COST_CENTER_INVALID` | 否 |  |  | packages/platform-control/src/enterprise/cost-center.ts:71 (error-arg)<br>packages/platform-control/src/enterprise/cost-center.ts:73 (error-arg)<br>packages/platform-control/src/enterprise/cost-center.ts:81 (error-arg)<br>packages/platform-control/src/enterprise/cost-center.ts:87 (error-arg)<br>packages/platform-control/src/enterprise/cost-center.ts:95 (error-arg)<br>packages/platform-control/src/enterprise/cost-center.ts:97 (error-arg) |
| `COST_CENTER_LEDGER_UNAVAILABLE` | 否 |  |  | packages/platform-control/src/http.ts:856 (error-arg) |
| `COST_MULTIPLIER_EXCEEDED` | 否 |  |  | packages/platform-runtime/src/execution-limits/cost-report.ts:40 (code-property)<br>packages/platform-runtime/src/execution-limits/cost-report.ts:98 (code-property) |
| `COUNTER_EVIDENCE_REQUIRED` | 否 |  |  | packages/platform-runtime/src/decision/decision-package.ts:128 (error-arg) |
| `COVERAGE_FILE_NOT_FOUND` | 否 |  |  | plugins/dm-dvp/src/index.ts:1445 (error-arg)<br>plugins/dm-dvp/src/input.ts:413 (error-arg)<br>plugins/dm-dvp/src/input.ts:414 (error-arg) |
| `COVERAGE_FILE_TOO_LARGE` | 否 |  |  | plugins/dm-dvp/src/input.ts:415 (error-arg) |
| `COVERAGE_GUARDRAIL_FAIL` | 否 |  |  | plugins/dm-dvp/src/write.ts:634 (error-arg) |
| `COVERAGE_MANIFEST_INVALID` | 否 |  |  | plugins/dm-dvp/src/coverage.ts:67 (error-arg)<br>plugins/dm-dvp/src/coverage.ts:69 (error-arg)<br>plugins/dm-dvp/src/coverage.ts:71 (error-arg)<br>plugins/dm-dvp/src/coverage.ts:73 (error-arg)<br>plugins/dm-dvp/src/coverage.ts:77 (error-arg)<br>plugins/dm-dvp/src/coverage.ts:82 (error-arg)<br>plugins/dm-dvp/src/coverage.ts:87 (error-arg)<br>plugins/dm-dvp/src/coverage.ts:91 (error-arg)<br>plugins/dm-dvp/src/coverage.ts:93 (error-arg)<br>plugins/dm-dvp/src/coverage.ts:94 (error-arg)<br>plugins/dm-dvp/src/coverage.ts:96 (error-arg)<br>plugins/dm-dvp/src/coverage.ts:102 (error-arg)<br>plugins/dm-dvp/src/coverage.ts:104 (error-arg)<br>plugins/dm-dvp/src/coverage.ts:105 (error-arg)<br>plugins/dm-dvp/src/coverage.ts:106 (error-arg)<br>plugins/dm-dvp/src/coverage.ts:107 (error-arg)<br>plugins/dm-dvp/src/coverage.ts:108 (error-arg)<br>plugins/dm-dvp/src/coverage.ts:111 (error-arg)<br>plugins/dm-dvp/src/coverage.ts:113 (error-arg)<br>plugins/dm-dvp/src/coverage.ts:115 (error-arg)<br>plugins/dm-dvp/src/coverage.ts:116 (error-arg)<br>plugins/dm-dvp/src/coverage.ts:119 (error-arg)<br>plugins/dm-dvp/src/coverage.ts:121 (error-arg)<br>plugins/dm-dvp/src/coverage.ts:123 (error-arg)<br>plugins/dm-dvp/src/coverage.ts:125 (error-arg)<br>plugins/dm-dvp/src/coverage.ts:127 (error-arg)<br>plugins/dm-dvp/src/coverage.ts:267 (error-arg)<br>plugins/dm-dvp/src/index.ts:1451 (error-arg)<br>plugins/dm-dvp/src/index.ts:1454 (error-arg) |
| `COVERAGE_REF_OUTSIDE_DIRECTORY` | 否 |  |  | plugins/dm-dvp/src/index.ts:1439 (error-arg)<br>plugins/dm-dvp/src/input.ts:411 (error-arg) |
| `COVERAGE_REF_REQUIRES_DIRECTORY` | 否 |  |  | plugins/dm-dvp/src/input.ts:406 (error-arg) |
| `DATA_SCOPE_NOT_VISIBLE` | 否 |  |  | packages/platform-runtime/src/credential/verify.ts:71 (error-arg) |
| `DATASET_NOT_FOUND` | 否 |  |  | plugins/dm-viz/src/index.ts:736 (error-arg) |
| `DATASET_SAMPLE_INVALID` | 否 |  |  | plugins/dm-listing/src/datasets.ts:210 (error-arg) |
| `DECISION_ACTOR_NOT_ROUTED` | 否 |  |  | packages/platform-runtime/src/decision/decision-package.ts:178 (error-arg) |
| `DECISION_BASIS_NOT_FOUND` | 否 |  |  | packages/platform-control/src/autonomy/signature-invalidation.ts:200 (error-arg) |
| `DECISION_INVALIDATION_EVENT_UNKNOWN` | 否 |  |  | packages/platform-control/src/autonomy/decision-outcome.ts:340 (error-arg) |
| `DECISION_INVALIDATION_INPUT_INVALID` | 否 |  |  | packages/platform-control/src/autonomy/signature-invalidation.ts:169 (error-arg)<br>packages/platform-control/src/autonomy/signature-invalidation.ts:174 (error-arg)<br>packages/platform-control/src/autonomy/signature-invalidation.ts:183 (error-arg)<br>packages/platform-control/src/autonomy/signature-invalidation.ts:187 (error-arg)<br>packages/platform-control/src/autonomy/signature-invalidation.ts:229 (error-arg)<br>packages/platform-control/src/autonomy/signature-invalidation.ts:257 (error-arg)<br>packages/platform-control/src/autonomy/signature-invalidation.ts:260 (error-arg) |
| `DECISION_PACKAGE_CHANGED` | 否 |  |  | packages/platform-control/src/autonomy/decision-package-flow.ts:224 (error-arg)<br>packages/platform-control/src/decision-package-store.ts:114 (error-arg)<br>packages/platform-control/src/pg/store/formation-decision.ts:585 (error-arg) |
| `DECISION_PACKAGE_CLOSED` | 否 |  |  | packages/platform-control/src/decision-package-store.ts:112 (error-arg)<br>packages/platform-control/src/pg/store/formation-decision.ts:583 (error-arg)<br>packages/platform-runtime/src/decision/decision-package.ts:175 (error-arg)<br>packages/platform-runtime/src/decision/decision-package.ts:194 (error-arg)<br>packages/platform-runtime/src/decision/decision-routing.ts:113 (error-arg) |
| `DECISION_PACKAGE_DOCUMENT_INVALID` | 否 |  |  | packages/platform-control/src/autonomy/decision-package-flow.ts:184 (error-arg)<br>packages/platform-control/src/autonomy/decision-package-flow.ts:187 (error-arg)<br>packages/platform-control/src/decision-package-store.ts:39 (error-arg)<br>packages/platform-control/src/pg/store/autonomy-attempts.ts:546 (error-arg)<br>packages/platform-control/src/pg/store/formation-decision.ts:57 (error-arg) |
| `DECISION_PACKAGE_EXPIRED` | 否 |  |  | packages/platform-control/src/autonomy/decision-package-flow.ts:263 (error-arg)<br>packages/platform-control/src/fault/fault-catalog.ts:71 (code-property)<br>packages/platform-runtime/src/decision/decision-package.ts:172 (error-arg)<br>packages/platform-runtime/src/decision/decision-package.ts:191 (error-arg)<br>packages/platform-runtime/src/decision/decision-routing.ts:110 (error-arg) |
| `DECISION_PACKAGE_NOT_FOUND` | 否 |  |  | packages/platform-control/src/autonomy/decision-package-flow.ts:206 (error-arg)<br>packages/platform-control/src/autonomy/decision-package-flow.ts:221 (error-arg)<br>packages/platform-control/src/autonomy/decision-package-service.ts:217 (error-arg) |
| `DECISION_PACKAGE_QUERY_INVALID` | 否 |  |  | packages/platform-control/src/decision-package-store.ts:185 (error-arg)<br>packages/platform-control/src/decision-package-store.ts:188 (error-arg)<br>packages/platform-control/src/http.ts:372 (error-arg)<br>packages/platform-control/src/pg/store/formation-decision.ts:464 (error-arg)<br>packages/platform-control/src/pg/store/formation-decision.ts:467 (error-arg) |
| `DECISION_PACKAGE_RUN_REQUIRED` | 否 |  |  | packages/platform-control/src/autonomy/decision-package-flow.ts:199 (error-arg) |
| `DECISION_PAGE_INVALID` | 否 |  |  | packages/platform-control/src/autonomy/decision-package-service.ts:198 (error-arg) |
| `DECISION_POLICY_INVALID` | 否 |  |  | packages/platform-control/src/autonomy/decision-policy.ts:52 (error-arg)<br>packages/platform-control/src/fault/fault-catalog.ts:116 (code-property)<br>packages/platform-control/src/pg/store/formation-decision.ts:424 (error-arg)<br>packages/platform-control/src/service.ts:3327 (error-arg)<br>packages/platform-control/src/store.ts:3618 (error-arg)<br>packages/platform-runtime/src/decision/decision-policy.ts:45 (error-arg) |
| `DECISION_POLICY_VERSION_STALE` | 否 |  |  | packages/platform-control/src/service.ts:3331 (error-arg) |
| `DECISION_WAIT_POLICY_INVALID` | 否 |  |  | packages/platform-runtime/src/decision/decision-package.ts:142 (error-arg) |
| `DEFECT_PATTERN_ALREADY_DECIDED` | 是 | 缺陷模式已决，不再重复验证/驳回（ORC-07） | 409 | packages/platform-control/src/review/defect-pattern-store.ts:135 (error-arg) |
| `DEFECT_PATTERN_INPUT_INVALID` | 否 |  |  | packages/platform-control/src/review/defect-pattern.ts:71 (error-arg)<br>packages/platform-control/src/review/defect-pattern.ts:74 (error-arg) |
| `DEFECT_PATTERN_INVALID` | 是 | 缺陷模式候选字段不合法（ORC-07） | 400 | packages/platform-control/src/review/defect-pattern-store.ts:98 (error-arg)<br>packages/platform-control/src/service.ts:6564 (error-arg) |
| `DEFECT_PATTERN_NOT_FOUND` | 是 | 缺陷模式候选未登记（ORC-07） | 404 | packages/platform-control/src/review/defect-pattern-store.ts:134 (error-arg) |
| `DEFECT_PATTERN_NOTE_REQUIRED` | 否 |  |  | packages/platform-control/src/review/defect-pattern.ts:98 (error-arg) |
| `DEFECT_PATTERN_SELF_VERIFIED` | 否 |  |  | packages/platform-control/src/review/defect-pattern.ts:95 (error-arg) |
| `DEGRADATION_NOT_APPROVED` | 否 |  |  | packages/platform-runtime/src/formation/degradation.ts:16 (code-property) |
| `DEGRADATION_NOT_PENDING` | 否 |  |  | packages/platform-runtime/src/formation/degradation.ts:18 (code-property) |
| `DEGRADE_PROTECTED` | 否 |  |  | packages/platform-runtime/src/execution-limits/degrade-order.ts:88 (error-arg) |
| `DELIVERY_ACCEPTANCE_REQUIRED` | 否 |  |  | packages/platform-viz/src/deliver.ts:72 (error-arg) |
| `DELIVERY_DIGEST_MISMATCH` | 否 |  |  | packages/platform-viz/src/deliver.ts:158 (error-arg) |
| `DELIVERY_DIRECTORY_INVALID` | 否 |  |  | packages/platform-viz/src/deliver.ts:131 (error-arg) |
| `DELIVERY_FACT_INVALID` | 否 |  |  | packages/platform-control/src/delivery/delivery-facts-routes.ts:72 (error-arg)<br>packages/platform-control/src/delivery/delivery-facts-service.ts:116 (error-arg) |
| `DELIVERY_FACT_PACKAGE_NOT_ACTIVE` | 否 |  |  | packages/platform-control/src/delivery/delivery-facts-service.ts:241 (error-arg) |
| `DELIVERY_FACT_QUERY_INVALID` | 否 |  |  | packages/platform-control/src/delivery/delivery-facts-routes.ts:88 (error-arg)<br>packages/platform-control/src/delivery/delivery-facts-routes.ts:110 (error-arg)<br>packages/platform-control/src/delivery/delivery-facts-service.ts:211 (error-arg)<br>packages/platform-control/src/delivery/delivery-facts-service.ts:214 (error-arg)<br>packages/platform-control/src/delivery/delivery-facts-store.ts:142 (error-arg)<br>packages/platform-control/src/delivery/delivery-facts-store.ts:145 (error-arg) |
| `DELIVERY_FACT_ROW_INVALID` | 否 |  |  | packages/platform-control/src/delivery/delivery-facts-store.ts:50 (error-arg)<br>packages/platform-control/src/delivery/delivery-facts-store.ts:60 (error-arg)<br>packages/platform-control/src/delivery/delivery-facts-store.ts:63 (error-arg) |
| `DELIVERY_FILE_INVALID` | 否 |  |  | packages/platform-viz/src/deliver.ts:136 (error-arg) |
| `DELIVERY_MANIFEST_INCOMPLETE` | 否 |  |  | packages/platform-viz/src/deliver.ts:162 (error-arg) |
| `DELIVERY_MANIFEST_INVALID` | 否 |  |  | packages/platform-control/src/delivery/versioned-delivery-adapter.ts:64 (error-arg)<br>packages/platform-control/src/delivery/versioned-delivery-adapter.ts:69 (error-arg)<br>packages/platform-control/src/delivery/versioned-delivery-adapter.ts:75 (error-arg)<br>packages/platform-control/src/delivery/versioned-delivery-adapter.ts:84 (error-arg)<br>packages/platform-control/src/delivery/versioned-delivery-adapter.ts:109 (error-arg)<br>packages/platform-viz/src/deliver.ts:144 (error-arg)<br>packages/platform-viz/src/deliver.ts:150 (error-arg)<br>packages/platform-viz/src/deliver.ts:154 (error-arg) |
| `DELIVERY_MANIFEST_MISMATCH` | 否 |  |  | packages/platform-viz/src/deliver.ts:104 (error-arg) |
| `DELIVERY_METADATA_MISMATCH` | 否 |  |  | packages/platform-viz/src/deliver.ts:171 (error-arg) |
| `DELIVERY_NOT_PUBLISHED` | 否 |  |  | packages/platform-viz/src/deliver.ts:124 (error-arg) |
| `DELIVERY_PACKAGE_APPROVAL_REQUIRED` | 否 |  |  | packages/platform-control/src/service.ts:3846 (error-arg) |
| `DELIVERY_PACKAGE_INVALID` | 否 |  |  | packages/platform-control/src/delivery.ts:21 (error-arg)<br>packages/platform-control/src/delivery.ts:23 (error-arg)<br>packages/platform-control/src/delivery.ts:191 (error-arg)<br>packages/platform-control/src/service.ts:3828 (error-arg)<br>packages/platform-control/src/service.ts:3831 (error-arg)<br>packages/platform-control/src/service.ts:3833 (error-arg)<br>packages/platform-control/src/service.ts:3838 (error-arg) |
| `DELIVERY_PACKAGE_NOT_FOUND` | 否 |  |  | packages/platform-control/src/delivery.ts:60 (error-arg)<br>packages/platform-control/src/delivery.ts:130 (error-arg)<br>packages/platform-control/src/delivery.ts:194 (error-arg)<br>packages/platform-control/src/delivery/delivery-facts-service.ts:239 (error-arg)<br>packages/platform-control/src/service.ts:3887 (error-arg)<br>packages/platform-control/src/service.ts:3893 (error-arg) |
| `DELIVERY_PACKAGE_NOT_SUCCEEDED` | 否 |  |  | packages/platform-control/src/service.ts:3834 (error-arg) |
| `DELIVERY_PACKAGE_REASON_REQUIRED` | 否 |  |  | packages/platform-control/src/delivery.ts:145 (error-arg) |
| `DELIVERY_PACKAGE_REVISION_STALE` | 否 |  |  | packages/platform-control/src/delivery.ts:69 (error-arg)<br>packages/platform-control/src/delivery.ts:201 (error-arg) |
| `DELIVERY_PACKAGE_STATE` | 否 |  |  | packages/platform-control/src/delivery.ts:196 (error-arg) |
| `DELIVERY_PACKAGE_SUPERSEDE_INVALID` | 否 |  |  | packages/platform-control/src/delivery.ts:163 (error-arg)<br>packages/platform-control/src/delivery.ts:166 (error-arg)<br>packages/platform-control/src/delivery.ts:171 (error-arg)<br>packages/platform-control/src/service.ts:4081 (error-arg) |
| `DELIVERY_PRIMARY_PAGE_INVALID` | 否 |  |  | packages/platform-viz/src/deliver.ts:78 (error-arg)<br>packages/platform-viz/src/deliver.ts:146 (error-arg) |
| `DELIVERY_RELEASE_WITHDRAWN` | 否 |  |  | packages/platform-control/src/delivery.ts:98 (error-arg) |
| `DELIVERY_ROOT_MISMATCH` | 否 |  |  | packages/platform-viz/src/deliver.ts:82 (error-arg) |
| `DELIVERY_SEAL_FAILED` | 否 |  |  | packages/platform-control/src/delivery/versioned-delivery-adapter.ts:170 (code-property)<br>packages/platform-control/src/fault/fault-catalog.ts:49 (code-property) |
| `DELIVERY_UNEXPECTED_FILES` | 否 |  |  | packages/platform-viz/src/deliver.ts:166 (error-arg) |
| `DELIVERY_WITHDRAWN` | 否 |  |  | packages/platform-runtime/src/delivery/versioned-delivery.ts:207 (code-property) |
| `DEPLOYMENT_APPLICATION_INVALID` | 否 |  |  | packages/platform-control/src/deployment.ts:27 (error-arg) |
| `DEPLOYMENT_APPLICATIONS_REQUIRED` | 否 |  |  | packages/platform-control/src/deployment.ts:24 (error-arg) |
| `DEPLOYMENT_CLINICAL_ROLES_MISSING` | 否 |  |  | packages/platform-control/src/release-manifest.ts:41 (error-arg) |
| `DEPLOYMENT_INVALID` | 否 |  |  | packages/platform-control/src/deployment.ts:20 (error-arg)<br>packages/platform-control/src/workbench-deploy.ts:60 (error-arg)<br>packages/platform-control/src/workbench-deploy.ts:66 (error-arg)<br>packages/platform-control/src/workbench-deploy.ts:71 (error-arg)<br>packages/platform-control/src/workbench-deploy.ts:94 (error-arg)<br>packages/platform-control/src/workbench-deploy.ts:112 (error-arg)<br>packages/platform-control/src/workbench-deploy.ts:116 (error-arg)<br>packages/platform-control/src/workbench-deploy.ts:119 (error-arg)<br>packages/platform-control/src/workbench-deploy.ts:126 (error-arg)<br>packages/platform-control/src/workbench-deploy.ts:128 (error-arg)<br>packages/platform-control/src/workbench-deploy.ts:141 (error-arg) |
| `DEPLOYMENT_RUNTIME_MISMATCH` | 否 |  |  | packages/platform-control/src/deployment.ts:36 (error-arg) |
| `DEPLOYMENT_URL_HAS_CREDENTIALS` | 否 |  |  | packages/platform-control/src/workbench-deploy.ts:83 (error-arg) |
| `DEPLOYMENT_URL_HAS_QUERY` | 否 |  |  | packages/platform-control/src/workbench-deploy.ts:84 (error-arg) |
| `DEPLOYMENT_URL_INVALID` | 否 |  |  | packages/platform-control/src/workbench-deploy.ts:81 (error-arg) |
| `DEPLOYMENT_WORKER_REQUIRED` | 否 |  |  | packages/platform-control/src/deployment.ts:23 (error-arg) |
| `DESIGN_BROWSER_ABORTED` | 否 |  |  | packages/platform-viz/src/design.ts:149 (error-arg)<br>packages/platform-viz/src/design.ts:168 (error-arg) |
| `DESIGN_BROWSER_EXITED` | 否 |  |  | packages/platform-viz/src/design.ts:188 (error-arg) |
| `DESIGN_BROWSER_FAILED` | 否 |  |  | packages/platform-viz/src/design.ts:183 (error-arg) |
| `DESIGN_BROWSER_REQUIRED` | 否 |  |  | plugins/dm-participants/src/index.ts:555 (error-arg)<br>plugins/dm-viz/src/index.ts:571 (error-arg) |
| `DESIGN_BROWSER_TIMEOUT` | 否 |  |  | packages/platform-viz/src/design.ts:165 (error-arg) |
| `DESIGN_CDP_CONNECT_FAILED` | 否 |  |  | packages/platform-viz/src/design-notes.ts:88 (error-arg)<br>packages/platform-viz/src/design.ts:202 (error-arg)<br>plugins/dm-viz/src/central.ts:144 (error-arg) |
| `DESIGN_CDP_ERROR` | 否 |  |  | packages/platform-viz/src/design.ts:114 (error-arg) |
| `DESIGN_EXTRACT_EMPTY` | 否 |  |  | packages/platform-viz/src/design.ts:237 (error-arg) |
| `DESIGN_NOTES_EMPTY` | 否 |  |  | packages/platform-viz/src/design-notes.ts:103 (error-arg) |
| `DIFF_BASELINE_UNVERIFIABLE` | 否 |  |  | plugins/dm-dvp/src/index.ts:862 (error-arg)<br>plugins/dm-dvp/src/index.ts:865 (error-arg) |
| `DIFF_GENERATED_NOT_FOUND` | 否 |  |  | plugins/dm-dvp/src/index.ts:190 (error-arg) |
| `DIFF_GENERATED_OUTSIDE_DIRECTORY` | 否 |  |  | plugins/dm-dvp/src/index.ts:184 (error-arg) |
| `DIFF_MANIFEST_INVALID` | 否 |  |  | plugins/dm-dvp/src/index.ts:151 (error-arg)<br>plugins/dm-dvp/src/index.ts:153 (error-arg)<br>plugins/dm-dvp/src/index.ts:155 (error-arg)<br>plugins/dm-dvp/src/index.ts:156 (error-arg)<br>plugins/dm-dvp/src/index.ts:157 (error-arg)<br>plugins/dm-dvp/src/index.ts:160 (error-arg)<br>plugins/dm-dvp/src/index.ts:163 (error-arg)<br>plugins/dm-dvp/src/index.ts:164 (error-arg)<br>plugins/dm-dvp/src/index.ts:166 (error-arg)<br>plugins/dm-dvp/src/index.ts:168 (error-arg)<br>plugins/dm-dvp/src/index.ts:198 (error-arg)<br>plugins/dm-dvp/src/index.ts:201 (error-arg)<br>plugins/dm-dvp/src/index.ts:203 (error-arg)<br>plugins/dm-dvp/src/index.ts:205 (error-arg)<br>plugins/dm-dvp/src/index.ts:208 (error-arg)<br>plugins/dm-dvp/src/index.ts:222 (error-arg)<br>plugins/dm-dvp/src/index.ts:225 (error-arg)<br>plugins/dm-dvp/src/index.ts:226 (error-arg)<br>plugins/dm-dvp/src/index.ts:232 (error-arg) |
| `DIFF_MANIFEST_NOT_FOUND` | 否 |  |  | plugins/dm-dvp/src/index.ts:145 (error-arg) |
| `DIFF_MANIFEST_OUTSIDE_DIRECTORY` | 否 |  |  | plugins/dm-dvp/src/index.ts:139 (error-arg) |
| `DIRECTORY_NOT_FOUND` | 否 |  |  | plugins/dm-dvp/src/index.ts:857 (error-arg)<br>plugins/dm-dvp/src/index.ts:1431 (error-arg)<br>plugins/dm-dvp/src/inputs.ts:136 (error-arg)<br>plugins/dm-dvp/src/parse.ts:61 (error-arg)<br>plugins/dm-dvp/src/write.ts:549 (error-arg) |
| `DISPATCH_BINDING_MISMATCH` | 否 |  |  | packages/platform-control/src/service.ts:8954 (run-failure-reason)<br>packages/platform-control/src/service.ts:8957 (error-arg) |
| `DISPATCH_FAILED` | 否 |  |  | packages/platform-control/src/fault/fault-catalog.ts:50 (code-property)<br>packages/platform-control/src/service.ts:4498 (code-property) |
| `DISPUTE_ROUNDS_INVALID` | 否 |  |  | packages/platform-runtime/src/repair/dispute-levels.ts:105 (error-arg) |
| `DOCUMENT_PAYLOAD_TOO_LARGE` | 否 |  |  | plugins/dm-dvp/src/input.ts:360 (error-arg) |
| `DOMAIN_INVALID` | 否 |  |  | packages/platform-control/src/http.ts:2042 (error-arg)<br>packages/platform-control/src/session-bindings.ts:28 (error-arg)<br>packages/platform-control/src/session-bindings.ts:44 (error-arg)<br>packages/platform-control/src/session-bindings.ts:45 (error-arg)<br>packages/platform-control/src/session-bindings.ts:49 (error-arg)<br>packages/platform-control/src/session-bindings.ts:54 (error-arg)<br>packages/platform-control/src/session-bindings.ts:89 (error-arg) |
| `DOMAIN_NAMESPACE_REQUIRED` | 否 |  |  | packages/platform-control/src/autonomy/decision-policy.ts:233 (code-property) |
| `DOMAIN_NOT_FOUND` | 否 |  |  | packages/platform-control/src/session-bindings.ts:79 (error-arg) |
| `DOMAIN_REVISION_STALE` | 否 |  |  | packages/platform-control/src/session-bindings.ts:95 (error-arg) |
| `DOWNLOAD_NOT_AUTHORIZED` | 否 |  |  | packages/platform-runtime/src/delivery/versioned-delivery.ts:206 (code-property) |
| `DVP_CARD_VISIT_SEED_MISSING` | 否 |  |  | plugins/dm-dvp/src/knowledge-validators.ts:49 (error-arg) |
| `DVP_CARD_WINDOW_SEED_MISSING` | 否 |  |  | plugins/dm-dvp/src/knowledge-validators.ts:51 (error-arg) |
| `DVP_CHANGEMARK_SEED_MISSING` | 否 |  |  | plugins/dm-dvp/src/knowledge-validators.ts:43 (error-arg) |
| `DVP_FIREWHEN_SEED_MISSING` | 否 |  |  | plugins/dm-dvp/src/knowledge-validators.ts:45 (error-arg) |
| `DVP_OPERATION_CANCELLED` | 否 |  |  | plugins/dm-dvp/src/index.ts:456 (error-arg) |
| `DVP_PREVIEW_MISMATCH` | 否 |  |  | plugins/dm-dvp/src/write.ts:740 (error-arg) |
| `DVP_UAT_SEED_MISSING` | 否 |  |  | plugins/dm-dvp/src/knowledge-validators.ts:47 (error-arg) |
| `EMERGENCY_BAN_APP_REQUIRED` | 否 |  |  | packages/platform-control/src/release/emergency-ban.ts:35 (error-arg) |
| `EMERGENCY_BAN_LEVEL_INVALID` | 否 |  |  | packages/platform-control/src/release/emergency-ban.ts:38 (error-arg) |
| `EMERGENCY_BAN_REASON_REQUIRED` | 否 |  |  | packages/platform-control/src/release/emergency-ban.ts:37 (error-arg) |
| `EMERGENCY_BAN_VERSION_REQUIRED` | 否 |  |  | packages/platform-control/src/release/emergency-ban.ts:36 (error-arg) |
| `EMPTY_LOGIC` | 否 |  |  | plugins/dm-dvp/src/firewhen.ts:81 (code-property) |
| `ENCRYPTED_PDF_UNSUPPORTED` | 否 |  |  | plugins/dm-dvp/src/protocol.ts:441 (error-arg) |
| `ENTRY_TOO_LARGE` | 否 |  |  | packages/platform-workbook/src/index.js:114 (error-arg)<br>packages/platform-workbook/src/index.ts:90 (error-arg) |
| `EPISODE_NOT_FOUND` | 否 |  |  | packages/platform-control/src/service.ts:10974 (error-arg)<br>packages/platform-control/src/service.ts:11006 (error-arg)<br>packages/platform-control/src/service.ts:11031 (error-arg)<br>packages/platform-control/src/service.ts:11072 (error-arg) |
| `EPISODE_PROJECT_ACCESS_DENIED` | 否 |  |  | packages/platform-control/src/service.ts:10941 (error-arg) |
| `EPISODE_RUN_NOT_TERMINAL` | 否 |  |  | packages/platform-control/src/service.ts:10927 (error-arg) |
| `EPISODE_SIGNAL_CONFLICT` | 否 |  |  | packages/platform-control/src/service.ts:10932 (error-arg)<br>packages/platform-control/src/service.ts:10935 (error-arg) |
| `EVALUATION_BELOW_THRESHOLD` | 否 |  |  | packages/platform-control/src/fault/fault-catalog.ts:89 (code-property)<br>packages/platform-control/src/training/evaluation-set.ts:150 (code-property) |
| `EVALUATION_HOLDOUT_UNPAIRED` | 否 |  |  | packages/platform-control/src/training/evaluation-set.ts:146 (code-property) |
| `EVALUATION_LOW_SAMPLE` | 否 |  |  | packages/platform-control/src/training/evaluation-set.ts:134 (code-property) |
| `EVALUATION_RUN_NOT_FOUND` | 否 |  |  | packages/platform-control/src/service.ts:4272 (error-arg) |
| `EVALUATION_SET_ARCHIVED` | 否 |  |  | packages/platform-control/src/service.ts:4209 (error-arg) |
| `EVALUATION_SET_BLIND_PAIR_INCOMPLETE` | 否 |  |  | packages/platform-control/src/training/evaluation-set.ts:93 (code-property) |
| `EVALUATION_SET_EMPTY` | 否 |  |  | packages/platform-control/src/training/evaluation-set.ts:77 (code-property) |
| `EVALUATION_SET_HOLDOUT_LEAK` | 否 |  |  | packages/platform-control/src/training/evaluation-set.ts:96 (code-property) |
| `EVALUATION_SET_HOLDOUT_UNKNOWN` | 否 |  |  | packages/platform-control/src/training/evaluation-set.ts:86 (code-property) |
| `EVALUATION_SET_INVALID` | 否 |  |  | packages/platform-control/src/service.ts:4108 (error-arg)<br>packages/platform-control/src/service.ts:4112 (error-arg)<br>packages/platform-control/src/service.ts:4120 (error-arg)<br>packages/platform-control/src/service.ts:4126 (error-arg)<br>packages/platform-control/src/service.ts:4133 (error-arg)<br>packages/platform-control/src/service.ts:4140 (error-arg)<br>packages/platform-control/src/service.ts:4147 (error-arg)<br>packages/platform-control/src/service.ts:4149 (error-arg)<br>packages/platform-control/src/service.ts:4151 (error-arg)<br>packages/platform-control/src/service.ts:4156 (error-arg)<br>packages/platform-control/src/service.ts:4158 (error-arg)<br>packages/platform-control/src/service.ts:4210 (error-arg) |
| `EVALUATION_SET_KEY_MISSING` | 否 |  |  | packages/platform-control/src/training/evaluation-set.ts:83 (code-property) |
| `EVALUATION_SET_NOT_FOUND` | 否 |  |  | packages/platform-control/src/service.ts:4187 (error-arg)<br>packages/platform-control/src/service.ts:4196 (error-arg)<br>packages/platform-control/src/service.ts:4207 (error-arg) |
| `EVALUATION_SET_NOT_LOCKED` | 否 |  |  | packages/platform-control/src/training/evaluation-set.ts:130 (code-property) |
| `EVALUATION_SET_ROLE_SCENARIO_MISMATCH` | 否 |  |  | packages/platform-control/src/training/evaluation-set.ts:79 (code-property) |
| `EVIDENCE_REF_INVALID` | 否 |  |  | packages/platform-runtime/src/decision/decision-package.ts:130 (error-arg) |
| `EVIDENCE_TAG_PROJECT_IDENTITY` | 否 |  |  | packages/platform-knowledge/src/applicability/evidence-tags.ts:20 (code-property) |
| `EXECUTION_EVIDENCE_INVALID` | 否 |  |  | plugins/dm-listing/src/service.ts:268 (error-arg) |
| `EXECUTION_IN_PROGRESS` | 否 |  |  | plugins/dm-listing/src/service.ts:119 (error-arg)<br>plugins/dm-listing/src/service.ts:140 (error-arg)<br>plugins/dm-listing/src/service.ts:154 (error-arg)<br>plugins/dm-listing/src/service.ts:170 (error-arg)<br>plugins/dm-listing/src/service.ts:252 (error-arg) |
| `EXECUTION_LOG_WRITE_FAILED` | 否 |  |  | plugins/dm-listing/src/runner.ts:149 (error-arg) |
| `EXECUTION_NOT_APPROVED` | 否 |  |  | plugins/dm-listing/src/service.ts:176 (error-arg) |
| `EXECUTION_RECEIPT_CHANGED` | 否 |  |  | plugins/dm-listing/src/service.ts:259 (error-arg)<br>plugins/dm-listing/src/service.ts:261 (error-arg) |
| `EXECUTION_VERSION_STALE` | 否 |  |  | plugins/dm-listing/src/service.ts:187 (error-arg) |
| `EXECUTOR_NOT_CONFIGURED` | 否 |  |  | packages/platform-control/src/service.ts:4441 (error-arg)<br>packages/platform-control/src/service.ts:8981 (error-arg) |
| `EXECUTOR_UNAVAILABLE` | 否 |  |  | packages/platform-control/src/service.ts:8732 (error-arg) |
| `EXIT_SCOPE_INSUFFICIENT` | 是 | 退出证明 scope 不足（required 下仅 runtime-process） | 409 | packages/platform-control/src/service.ts:10053 (run-failure-reason) |
| `EXPERIMENT_HOLDOUT_EMPTY` | 是 | 留出集为空或未给出可配对样本（TRN-01） | 400 | packages/platform-control/src/training/experiment-attribution.ts:109 (code-property) |
| `EXPERIMENT_HOLDOUT_NOT_MARKED` | 是 | 留出集样本未标 HELDOUT 可见性（TRN-01） | 400 | packages/platform-control/src/training/experiment-attribution.ts:111 (code-property) |
| `EXPERIMENT_HOLDOUT_UNPAIRED` | 是 | 留出集样本缺配对键（pairWith）（TRN-01） | 400 | packages/platform-control/src/training/experiment-attribution.ts:115 (code-property) |
| `EXPERIMENT_KNOWLEDGE_LOCK_BASE_MISMATCH` | 是 | 知识收益实验锁定的底座版本与本实验底座不一致（TRN-01） | 400 | packages/platform-control/src/training/experiment-attribution.ts:127 (code-property) |
| `EXPERIMENT_KNOWLEDGE_LOCK_MISSING` | 是 | 知识收益实验缺「同底座、仅知识版本变化」的锁定版本（TRN-01） | 400 | packages/platform-control/src/training/experiment-attribution.ts:123 (code-property) |
| `EXPERIMENT_LANE_INVALID` | 是 | 训练实验的收益归属不在 KNOWLEDGE/MODEL/COLLABORATION 三类内（TRN-01） | 400 | packages/platform-control/src/training/experiment-attribution.ts:106 (code-property) |
| `EXPERIMENT_LOCK_NOT_APPLICABLE` | 是 | 对抗非 KNOWLEDGE 实验做锁版本复算（TRN-01） | 400 | packages/platform-control/src/training/experiment-attribution.ts:208 (code-property) |
| `EXPERIMENT_LOCK_VERSION_MISMATCH` | 是 | 按锁定版本复算时请求版本与登记版本不一致（TRN-01） | 409 | packages/platform-control/src/training/experiment-attribution.ts:211 (code-property) |
| `EXPERIMENT_MASTER_REF_MISSING` | 是 | 隔离评分母本缺引用或摘要（只记引用不记正文）（TRN-01） | 400 | packages/platform-control/src/training/experiment-attribution.ts:118 (code-property) |
| `EXPERIMENT_MODEL_SWITCHED` | 是 | 同一实验内更换模型底座：模型收益必须另开实验（TRN-01） | 409 | packages/platform-control/src/training/experiment-attribution.ts:158 (code-property) |
| `EXTERNAL_HANDOFF_INPUT_INVALID` | 否 |  |  | packages/platform-runtime/src/delivery/external-handoff.ts:66 (error-arg) |
| `EXTERNAL_HANDOFF_RETURN_DIGEST_MISMATCH` | 否 |  |  | packages/platform-runtime/src/delivery/external-handoff.ts:114 (code-property)<br>packages/platform-runtime/src/delivery/external-handoff.ts:120 (code-property) |
| `EXTERNAL_HANDOFF_RETURN_EVIDENCE_MISSING` | 否 |  |  | packages/platform-runtime/src/delivery/external-handoff.ts:123 (code-property) |
| `EXTERNAL_HANDOFF_STAGE_EVIDENCE_MISMATCH` | 否 |  |  | packages/platform-runtime/src/delivery/external-handoff.ts:96 (error-arg) |
| `EXTERNAL_HANDOFF_STAGE_OUT_OF_ORDER` | 否 |  |  | packages/platform-runtime/src/delivery/external-handoff.ts:91 (error-arg)<br>packages/platform-runtime/src/delivery/external-handoff.ts:103 (error-arg) |
| `EXTERNAL_PROJECT_BINDING_INVALID` | 否 |  |  | packages/platform-identity/src/enterprise/tenant-directory.ts:188 (error-arg) |
| `FAIR_QUEUE_POLICY_INVALID` | 否 |  |  | packages/platform-runtime/src/delivery/fair-queue.ts:68 (error-arg) |
| `FEEDBACK_CORRECTION_CODE_INVALID` | 否 |  |  | packages/platform-knowledge/src/feedback.ts:65 (error-arg) |
| `FEEDBACK_CORRECTION_CODE_REQUIRED` | 否 |  |  | packages/platform-knowledge/src/feedback.ts:67 (error-arg) |
| `FEEDBACK_CORRECTION_CODE_UNEXPECTED` | 否 |  |  | packages/platform-knowledge/src/feedback.ts:64 (error-arg) |
| `FEEDBACK_CORRECTION_PRINCIPAL_INVALID` | 否 |  |  | packages/platform-knowledge/src/feedback-ledger.ts:41 (error-arg) |
| `FEEDBACK_KIND_INVALID` | 否 |  |  | packages/platform-knowledge/src/feedback.ts:56 (error-arg) |
| `FEEDBACK_REVISION_INVALID` | 否 |  |  | packages/platform-knowledge/src/feedback.ts:55 (error-arg) |
| `FEEDBACK_RUN_INVALID` | 否 |  |  | packages/platform-knowledge/src/feedback.ts:59 (error-arg) |
| `FEEDBACK_RUN_REQUIRED` | 否 |  |  | packages/platform-knowledge/src/feedback.ts:62 (error-arg) |
| `FEEDBACK_SHAPE_INVALID` | 否 |  |  | packages/platform-knowledge/src/feedback.ts:49 (error-arg)<br>packages/platform-knowledge/src/feedback.ts:52 (error-arg) |
| `FEEDBACK_VALIDATION_EVIDENCE_REQUIRED` | 否 |  |  | packages/platform-knowledge/src/feedback-ledger.ts:38 (error-arg) |
| `FETCH_UNAVAILABLE` | 否 |  |  | packages/platform-workbench/src/api.ts:879 (error-arg) |
| `FORMATION_ACTIVE_EXISTS` | 否 |  |  | packages/platform-control/src/formation-executor/formation-service.ts:256 (error-arg) |
| `FORMATION_DECLARATION_INVALID` | 否 |  |  | packages/platform-control/src/scenario-catalog.ts:251 (error-arg) |
| `FORMATION_DISABLED` | 否 |  |  | packages/platform-control/src/formation-executor/formation-service.ts:242 (error-arg) |
| `FORMATION_INITIATOR_MISSING` | 否 |  |  | packages/platform-control/src/formation-executor/formation-ports.ts:73 (error-arg)<br>packages/platform-control/src/formation-executor/formation-ports.ts:77 (error-arg)<br>packages/platform-control/src/formation-executor/formation-service.ts:168 (error-arg) |
| `FORMATION_NOT_FOUND` | 否 |  |  | packages/platform-control/src/formation-executor/formation-service.ts:439 (error-arg)<br>packages/platform-control/src/formation-executor/formation-service.ts:446 (error-arg)<br>packages/platform-control/src/formation-executor/formation-service.ts:448 (error-arg) |
| `FORMATION_PLAN_ATTEMPT_INVALID` | 是 | 计划重出次数越界（ORC-12，只接受 0–2 的整数） | 400 | packages/platform-control/src/formation-executor/formation-service.ts:246 (error-arg) |
| `FORMATION_PLAN_CYCLIC` | 否 |  |  | packages/platform-runtime/src/formation/formation-state.ts:151 (error-arg) |
| `FORMATION_PLAN_DEPENDENCY_UNKNOWN` | 否 |  |  | packages/platform-runtime/src/formation/formation-state.ts:143 (error-arg) |
| `FORMATION_PLAN_INVALID` | 否 |  |  | packages/platform-runtime/src/formation/formation-state.ts:165 (error-arg) |
| `FORMATION_ROW_INVALID` | 否 |  |  | packages/platform-control/src/formation-store.ts:163 (error-arg)<br>packages/platform-control/src/formation-store.ts:165 (error-arg)<br>packages/platform-control/src/pg/store/formation-decision.ts:76 (error-arg)<br>packages/platform-control/src/pg/store/formation-decision.ts:78 (error-arg) |
| `FORMATION_SCENARIO_INVALID` | 否 |  |  | packages/platform-runtime/src/formation/formation-state.ts:206 (error-arg)<br>packages/platform-runtime/src/formation/formation-state.ts:210 (error-arg) |
| `FORMATION_SCENARIO_UNKNOWN` | 否 |  |  | packages/platform-control/src/formation-executor/formation-executor.ts:197 (error-arg)<br>packages/platform-control/src/formation-executor/formation-service.ts:262 (error-arg)<br>packages/platform-control/src/formation-executor/formation-service.ts:264 (error-arg) |
| `FORMATION_STEP_RUN_REQUEST_INVALID` | 否 |  |  | packages/platform-control/src/service.ts:6454 (error-arg)<br>packages/platform-control/src/service.ts:6474 (error-arg) |
| `FORMULA_REQUIRES_LOCAL_REVIEW` | 否 |  |  | packages/platform-workbook/src/index.js:258 (error-arg)<br>packages/platform-workbook/src/index.js:388 (error-arg)<br>packages/platform-workbook/src/index.ts:187 (error-arg)<br>packages/platform-workbook/src/index.ts:285 (error-arg) |
| `FS_PICKER_UNAVAILABLE` | 否 |  |  | packages/platform-control/src/http.ts:430 (error-arg) |
| `GLOBAL_STOP_ALREADY_ACTIVE` | 否 |  |  | packages/platform-runtime/src/decision/global-stop.ts:52 (error-arg) |
| `GLOBAL_STOP_DISPATCH_BLOCKED` | 否 |  |  | packages/platform-runtime/src/decision/global-stop.ts:99 (error-arg) |
| `GLOBAL_STOP_NOT_ACTIVE` | 否 |  |  | packages/platform-runtime/src/decision/global-stop.ts:66 (error-arg) |
| `GLOBAL_STOP_RELEASE_UNCONFIRMED` | 否 |  |  | packages/platform-control/src/http.ts:1618 (error-arg)<br>packages/platform-runtime/src/decision/global-stop.ts:69 (error-arg) |
| `GOVERNED_SUBJECT_INVALID` | 是 | 治理主体登记字段不合法或状态域越界（会话治理，ADR-0014 §5） | 400 | packages/platform-control/src/http.ts:2100 (error-arg)<br>packages/platform-control/src/http.ts:2111 (error-arg)<br>packages/platform-control/src/session-governance.ts:23 (error-arg)<br>packages/platform-control/src/session-governance.ts:29 (error-arg)<br>packages/platform-control/src/session-governance.ts:43 (error-arg)<br>packages/platform-control/src/session-governance.ts:104 (error-arg) |
| `GOVERNED_SUBJECT_NOT_FOUND` | 是 | 治理主体未登记（撤权/恢复指向不存在的登记） | 404 | packages/platform-control/src/service.ts:5749 (error-arg)<br>packages/platform-control/src/session-governance.ts:107 (error-arg) |
| `GOVERNED_SUBJECT_REVISION_STALE` | 是 | 治理主体修订 CAS 冲突（并发撤权/恢复） | 409 | packages/platform-control/src/session-governance.ts:61 (error-arg)<br>packages/platform-control/src/session-governance.ts:71 (error-arg)<br>packages/platform-control/src/session-governance.ts:109 (error-arg)<br>packages/platform-control/src/session-governance.ts:117 (error-arg) |
| `HANDOFF_ALREADY_EXISTS` | 否 |  |  | packages/platform-control/src/delivery/handoff-service.ts:223 (error-arg) |
| `HANDOFF_CONTENT_NOT_STRUCTURED` | 否 |  |  | packages/platform-runtime/src/handoff/handoff-schema.ts:65 (error-arg)<br>packages/platform-runtime/src/handoff/handoff-schema.ts:136 (error-arg) |
| `HANDOFF_DIGEST_MISMATCH` | 否 |  |  | packages/platform-runtime/src/handoff/handoff-schema.ts:142 (error-arg) |
| `HANDOFF_IMPORT_INVALID` | 否 |  |  | packages/platform-control/src/delivery/handoff-routes.ts:160 (error-arg) |
| `HANDOFF_INPUT_INVALID` | 否 |  |  | packages/platform-control/src/delivery/handoff-routes.ts:157 (error-arg)<br>packages/platform-control/src/delivery/handoff-service.ts:102 (error-arg)<br>packages/platform-control/src/delivery/handoff-service.ts:214 (error-arg)<br>packages/platform-control/src/delivery/handoff-service.ts:247 (error-arg)<br>packages/platform-control/src/delivery/handoff-service.ts:281 (error-arg)<br>packages/platform-control/src/delivery/handoff-validation.ts:28 (error-arg)<br>packages/platform-control/src/delivery/handoff-validation.ts:32 (error-arg) |
| `HANDOFF_INVALID` | 否 |  |  | packages/platform-runtime/src/handoff/accept.ts:44 (error-arg)<br>packages/platform-runtime/src/handoff/accept.ts:47 (error-arg)<br>packages/platform-runtime/src/handoff/handoff-schema.ts:89 (error-arg)<br>packages/platform-runtime/src/handoff/handoff-schema.ts:91 (error-arg)<br>packages/platform-runtime/src/handoff/handoff-schema.ts:94 (error-arg)<br>packages/platform-runtime/src/handoff/handoff-schema.ts:97 (error-arg)<br>packages/platform-runtime/src/handoff/handoff-schema.ts:99 (error-arg)<br>packages/platform-runtime/src/handoff/handoff-schema.ts:102 (error-arg)<br>packages/platform-runtime/src/handoff/handoff-schema.ts:109 (error-arg)<br>packages/platform-runtime/src/handoff/handoff-schema.ts:111 (error-arg)<br>packages/platform-runtime/src/handoff/handoff-schema.ts:114 (error-arg)<br>packages/platform-runtime/src/handoff/handoff-schema.ts:117 (error-arg)<br>packages/platform-runtime/src/handoff/handoff-schema.ts:120 (error-arg)<br>packages/platform-runtime/src/handoff/handoff-schema.ts:122 (error-arg)<br>packages/platform-runtime/src/handoff/handoff-schema.ts:124 (error-arg)<br>packages/platform-runtime/src/handoff/handoff-schema.ts:126 (error-arg)<br>packages/platform-runtime/src/handoff/handoff-schema.ts:129 (error-arg)<br>packages/platform-runtime/src/handoff/handoff-schema.ts:132 (error-arg)<br>packages/platform-runtime/src/handoff/handoff-schema.ts:139 (error-arg)<br>packages/platform-runtime/src/handoff/review-validity.ts:25 (error-arg)<br>packages/platform-runtime/src/handoff/review-validity.ts:27 (error-arg)<br>packages/platform-runtime/src/handoff/review-validity.ts:30 (error-arg) |
| `HANDOFF_NOT_FOUND` | 否 |  |  | packages/platform-control/src/delivery/handoff-routes.ts:215 (error-arg)<br>packages/platform-control/src/delivery/handoff-routes.ts:225 (error-arg)<br>packages/platform-control/src/delivery/handoff-service.ts:204 (error-arg) |
| `HANDOFF_REVISION_REQUIRED` | 否 |  |  | packages/platform-control/src/delivery/handoff-store.ts:44 (error-arg)<br>packages/platform-control/src/pg/store/handoff-issue-recovery.ts:55 (error-arg) |
| `HANDOFF_REVISION_STALE` | 否 |  |  | packages/platform-control/src/delivery/handoff-store.ts:40 (error-arg)<br>packages/platform-control/src/fault/fault-catalog.ts:92 (code-property)<br>packages/platform-control/src/pg/store/handoff-issue-recovery.ts:51 (error-arg) |
| `HANDOFF_STAGE_EVIDENCE_MISMATCH` | 否 |  |  | packages/platform-control/src/delivery/handoff-service.ts:107 (error-arg) |
| `HANDOFF_STAGE_OUT_OF_ORDER` | 否 |  |  | packages/platform-control/src/delivery/handoff-service.ts:104 (error-arg)<br>packages/platform-control/src/delivery/handoff-service.ts:237 (error-arg) |
| `HEADERS_INVALID` | 否 |  |  | plugins/dm-listing/src/index.ts:207 (error-arg) |
| `HEADERS_TOO_LARGE` | 否 |  |  | plugins/dm-listing/src/index.ts:203 (error-arg) |
| `HOST_RESTARTED_RECONCILIATION_REQUIRED` | 否 |  |  | packages/platform-control/src/service.ts:9260 (run-failure-reason) |
| `HYGIENE_REJECTED` | 否 |  |  | packages/platform-knowledge/src/service.ts:369 (code-property) |
| `IDEMPOTENCY_KEY_CONFLICT` | 否 |  |  | packages/platform-control/src/pg/pg-platform-store.ts:593 (error-arg)<br>packages/platform-control/src/pg/pg-platform-store.ts:656 (error-arg)<br>packages/platform-control/src/projects.ts:71 (error-arg)<br>packages/platform-control/src/store.ts:3286 (error-arg)<br>packages/platform-control/src/store.ts:3431 (error-arg)<br>packages/platform-control/src/works.ts:86 (error-arg) |
| `IDENTITY_ASSERTION_EXPIRED` | 否 |  |  | packages/platform-control/src/fault/fault-catalog.ts:72 (code-property)<br>packages/platform-control/src/identity/tenant-channel.ts:95 (error-arg)<br>packages/platform-identity/src/assertion.ts:257 (error-arg)<br>packages/platform-identity/src/index.ts:74 (error-arg) |
| `IDENTITY_ASSERTION_INVALID` | 否 |  |  | packages/platform-control/src/identity/tenant-channel.ts:86 (error-arg)<br>packages/platform-identity/src/assertion.ts:100 (error-arg)<br>packages/platform-identity/src/assertion.ts:105 (error-arg)<br>packages/platform-identity/src/assertion.ts:107 (error-arg)<br>packages/platform-identity/src/assertion.ts:137 (error-arg)<br>packages/platform-identity/src/assertion.ts:144 (error-arg)<br>packages/platform-identity/src/assertion.ts:148 (error-arg)<br>packages/platform-identity/src/assertion.ts:150 (error-arg)<br>packages/platform-identity/src/assertion.ts:159 (error-arg)<br>packages/platform-identity/src/assertion.ts:163 (error-arg)<br>packages/platform-identity/src/assertion.ts:168 (error-arg)<br>packages/platform-identity/src/assertion.ts:174 (error-arg)<br>packages/platform-identity/src/index.ts:55 (error-arg)<br>packages/platform-identity/src/index.ts:57 (error-arg)<br>packages/platform-identity/src/index.ts:63 (error-arg)<br>packages/platform-identity/src/index.ts:65 (error-arg)<br>packages/platform-identity/src/index.ts:67 (error-arg)<br>packages/platform-identity/src/index.ts:69 (error-arg)<br>packages/platform-identity/src/index.ts:72 (error-arg)<br>packages/platform-identity/src/transport.ts:83 (error-arg)<br>packages/platform-identity/src/transport.ts:87 (error-arg)<br>packages/platform-identity/src/transport.ts:109 (error-arg) |
| `IDENTITY_ASSERTION_LIFETIME_EXCEEDED` | 否 |  |  | packages/platform-identity/src/assertion.ts:254 (error-arg) |
| `IDENTITY_ASSERTION_MISSING` | 否 |  |  | packages/platform-control/src/identity/tenant-channel.ts:77 (error-arg)<br>packages/platform-identity/src/transport.ts:102 (error-arg) |
| `IDENTITY_ASSERTION_NOT_YET_VALID` | 否 |  |  | packages/platform-control/src/identity/tenant-channel.ts:96 (error-arg)<br>packages/platform-identity/src/assertion.ts:256 (error-arg)<br>packages/platform-identity/src/index.ts:73 (error-arg) |
| `IDENTITY_AUDIENCE_MISMATCH` | 否 |  |  | packages/platform-control/src/identity/tenant-channel.ts:92 (error-arg)<br>packages/platform-identity/src/assertion.ts:258 (error-arg) |
| `IDENTITY_BLOCKER_EVIDENCE_MISSING` | 否 |  |  | packages/platform-control/src/fault/fault-catalog.ts:62 (code-property)<br>packages/platform-control/src/identity/tenant-channel.ts:226 (error-arg) |
| `IDENTITY_BLOCKER_UNKNOWN` | 否 |  |  | packages/platform-control/src/fault/fault-catalog.ts:63 (code-property)<br>packages/platform-control/src/identity/tenant-channel.ts:223 (error-arg) |
| `IDENTITY_BLOCKERS_OPEN` | 否 |  |  | packages/platform-control/src/fault/fault-catalog.ts:61 (code-property)<br>packages/platform-control/src/identity/tenant-channel.ts:192 (error-arg) |
| `IDENTITY_DEVELOPMENT_DOUBLE_FORBIDDEN` | 否 |  |  | packages/platform-identity/src/transport.ts:152 (error-arg) |
| `IDENTITY_DEVELOPMENT_DOUBLE_REQUIRED` | 否 |  |  | packages/platform-identity/src/transport.ts:170 (error-arg) |
| `IDENTITY_DIRECTORY_UNAVAILABLE` | 否 |  |  | packages/platform-control/src/identity-access.ts:89 (error-arg) |
| `IDENTITY_ENTERPRISE_CONFIG_INVALID` | 否 |  |  | packages/platform-identity/src/transport.ts:158 (error-arg)<br>packages/platform-identity/src/transport.ts:165 (error-arg) |
| `IDENTITY_GRANT_EXPIRED` | 否 |  |  | packages/platform-identity/src/index.ts:147 (error-arg) |
| `IDENTITY_GRANT_INVALID` | 否 |  |  | packages/platform-identity/src/index.ts:119 (error-arg)<br>packages/platform-identity/src/index.ts:120 (error-arg)<br>packages/platform-identity/src/index.ts:123 (error-arg)<br>packages/platform-identity/src/index.ts:126 (error-arg) |
| `IDENTITY_GRANT_MISSING` | 否 |  |  | packages/platform-identity/src/index.ts:145 (error-arg) |
| `IDENTITY_ISSUER_KEY_INVALID` | 否 |  |  | packages/platform-identity/src/assertion.ts:219 (error-arg)<br>packages/platform-identity/src/assertion.ts:223 (error-arg) |
| `IDENTITY_ISSUER_UNTRUSTED` | 否 |  |  | packages/platform-control/src/identity/tenant-channel.ts:89 (error-arg)<br>packages/platform-identity/src/assertion.ts:263 (error-arg) |
| `IDENTITY_LOCAL_FALLBACK_REJECTED` | 否 |  |  | packages/platform-control/src/fault/fault-catalog.ts:67 (code-property)<br>packages/platform-control/src/identity/tenant-channel.ts:80 (error-arg) |
| `IDENTITY_MEMBERSHIP_EXPIRED` | 否 |  |  | packages/platform-identity/src/index.ts:143 (error-arg) |
| `IDENTITY_MEMBERSHIP_INVALID` | 否 |  |  | packages/platform-identity/src/index.ts:108 (error-arg) |
| `IDENTITY_ORG_INVALID` | 否 |  |  | packages/platform-identity/src/index.ts:86 (error-arg) |
| `IDENTITY_PROJECT_DENIED` | 否 |  |  | packages/platform-identity/src/index.ts:138 (error-arg)<br>packages/platform-identity/src/index.ts:141 (error-arg) |
| `IDENTITY_PROJECT_INVALID` | 否 |  |  | packages/platform-identity/src/index.ts:106 (error-arg)<br>packages/platform-identity/src/index.ts:137 (error-arg) |
| `IDENTITY_REPLAY_CAPACITY` | 否 |  |  | packages/platform-identity/src/assertion.ts:196 (error-arg)<br>packages/platform-identity/src/assertion.ts:202 (error-arg) |
| `IDENTITY_REPLAY_UNAVAILABLE` | 否 |  |  | packages/platform-identity/src/assertion.ts:306 (error-arg) |
| `IDENTITY_REPLAYED` | 否 |  |  | packages/platform-identity/src/assertion.ts:308 (error-arg) |
| `IDENTITY_REVOCATION_UNAVAILABLE` | 否 |  |  | packages/platform-identity/src/assertion.ts:284 (error-arg)<br>packages/platform-identity/src/assertion.ts:296 (error-arg) |
| `IDENTITY_REVOKED` | 否 |  |  | packages/platform-identity/src/assertion.ts:298 (error-arg) |
| `IDENTITY_RUN_ID_INVALID` | 否 |  |  | packages/platform-identity/src/index.ts:85 (error-arg) |
| `IDENTITY_SIGNATURE_INVALID` | 否 |  |  | packages/platform-identity/src/assertion.ts:269 (error-arg)<br>packages/platform-identity/src/assertion.ts:272 (error-arg)<br>packages/platform-identity/src/assertion.ts:279 (error-arg) |
| `IDENTITY_TEST_ADAPTER_FORBIDDEN` | 否 |  |  | packages/platform-control/src/identity-access.ts:97 (error-arg)<br>packages/platform-identity/src/transport.ts:155 (error-arg) |
| `IDENTITY_VERIFIER_INVALID` | 否 |  |  | packages/platform-identity/src/assertion.ts:233 (error-arg)<br>packages/platform-identity/src/assertion.ts:236 (error-arg)<br>packages/platform-identity/src/assertion.ts:239 (error-arg)<br>packages/platform-identity/src/assertion.ts:243 (error-arg)<br>packages/platform-identity/src/assertion.ts:247 (error-arg)<br>packages/platform-identity/src/transport.ts:116 (error-arg) |
| `IMPORT_PROVENANCE_MISSING` | 否 |  |  | plugins/dm-participants/src/index.ts:472 (error-arg) |
| `IMPORT_REQUIRED` | 否 |  |  | plugins/dm-participants/src/index.ts:427 (error-arg)<br>plugins/dm-participants/src/index.ts:470 (error-arg) |
| `INCOMPLETE_REQUIREMENT` | 否 |  |  | plugins/dm-listing/src/service.ts:143 (error-arg) |
| `INPUT_BASELINE_INVALID` | 否 |  |  | packages/platform-control/src/input-baselines.ts:24 (error-arg)<br>packages/platform-control/src/input-baselines.ts:25 (error-arg)<br>packages/platform-control/src/input-baselines.ts:27 (error-arg)<br>packages/platform-control/src/input-baselines.ts:30 (error-arg) |
| `INPUT_CHANGE_EVENT_DUPLICATE` | 否 |  |  | packages/platform-runtime/src/input-change/apply-event.ts:107 (error-arg) |
| `INPUT_CHANGE_EVENT_OUT_OF_ORDER` | 否 |  |  | packages/platform-runtime/src/input-change/apply-event.ts:110 (code-property) |
| `INPUT_CHANGE_GENERATION_STALE` | 否 |  |  | packages/platform-control/src/fault/fault-catalog.ts:109 (code-property)<br>packages/platform-runtime/src/input-change/apply-event.ts:38 (code-property)<br>packages/platform-runtime/src/input-change/apply-event.ts:116 (code-property)<br>packages/platform-runtime/src/input-change/notices.ts:34 (error-arg) |
| `INPUT_CHANGE_SPEND_INVALID` | 否 |  |  | packages/platform-runtime/src/input-change/state.ts:159 (error-arg) |
| `INPUT_CHANGE_TARGET_MISMATCH` | 否 |  |  | packages/platform-runtime/src/input-change/apply-event.ts:113 (code-property) |
| `INPUT_FILE_UNREADABLE` | 否 |  |  | packages/platform-control/src/fault/fault-catalog.ts:107 (code-property) |
| `INPUT_GENERATION_INACTIVE` | 否 |  |  | packages/platform-runtime/src/input-change/consumption.ts:9 (code-property)<br>packages/platform-runtime/src/input-change/consumption.ts:23 (code-property)<br>packages/platform-runtime/src/input-change/consumption.ts:28 (code-property) |
| `INPUT_RELEASE_BLOCKED` | 否 |  |  | packages/platform-control/src/fault/fault-catalog.ts:106 (code-property)<br>packages/platform-runtime/src/input-change/release-cas.ts:21 (code-property) |
| `INPUT_RELEASE_CAS_STALE` | 否 |  |  | packages/platform-runtime/src/input-change/release-cas.ts:17 (code-property) |
| `INPUT_RESULT_MERGE_BLOCKED` | 否 |  |  | packages/platform-runtime/src/input-change/consumption.ts:36 (code-property) |
| `INPUT_STEP_PAUSED` | 否 |  |  | packages/platform-runtime/src/input-change/consumption.ts:27 (code-property) |
| `INTEGRATION_CLINICAL_WRITE_CLOSED` | 否 |  |  | packages/platform-control/src/integration/connector-contract.ts:91 (error-arg) |
| `INTEGRATION_CONNECTOR_INVALID` | 否 |  |  | packages/platform-control/src/integration/connector-store.ts:107 (error-arg) |
| `INTEGRATION_CONNECTOR_STORE_UNAVAILABLE` | 否 |  |  | packages/platform-control/src/http.ts:776 (error-arg) |
| `INTEGRATION_INPUTS_PENDING` | 否 |  |  | packages/platform-runtime/src/formation/scheduling.ts:59 (code-property)<br>packages/platform-runtime/src/formation/scheduling.ts:61 (code-property) |
| `INTEGRATION_RATE_LIMITED` | 否 |  |  | packages/platform-control/src/integration/outbound-throttle.ts:90 (error-arg) |
| `INTEGRATION_REVISION_MISMATCH` | 否 |  |  | packages/platform-runtime/src/formation/scheduling.ts:62 (code-property) |
| `INTEGRATION_SHARED_SCOPE_INVALID` | 否 |  |  | packages/platform-control/src/integration/shared-knowledge-scope.ts:25 (error-arg) |
| `INTEGRATION_SHARED_SCOPE_WIDENING` | 否 |  |  | packages/platform-control/src/integration/shared-knowledge-scope.ts:51 (error-arg) |
| `INTEGRATION_TARGET_NOT_APPROVED` | 否 |  |  | packages/platform-control/src/integration/connector-contract.ts:94 (error-arg) |
| `INTEGRATION_THROTTLE_INVALID` | 否 |  |  | packages/platform-control/src/integration/outbound-throttle.ts:51 (error-arg) |
| `INTEGRATION_WRITE_UNKNOWN` | 否 |  |  | packages/platform-control/src/integration/pg-write-ledger.ts:77 (error-arg)<br>packages/platform-control/src/integration/pg-write-ledger.ts:92 (error-arg)<br>packages/platform-control/src/integration/write-ledger.ts:76 (error-arg)<br>packages/platform-control/src/integration/write-ledger.ts:87 (error-arg) |
| `INTERACTION_ANSWER_INVALID` | 否 |  |  | packages/platform-control/src/service.ts:10493 (error-arg)<br>packages/platform-control/src/service.ts:10498 (error-arg)<br>packages/platform-control/src/service.ts:10503 (error-arg)<br>packages/platform-control/src/service.ts:10507 (error-arg)<br>packages/platform-control/src/service.ts:10510 (error-arg)<br>packages/platform-control/src/service.ts:10514 (error-arg)<br>packages/platform-control/src/service.ts:10517 (error-arg)<br>packages/platform-control/src/service.ts:10518 (error-arg) |
| `INTERACTION_NOT_FOUND` | 否 |  |  | packages/platform-control/src/service.ts:8109 (error-arg) |
| `INTERACTION_NOT_PENDING` | 否 |  |  | packages/platform-control/src/service.ts:8116 (error-arg) |
| `INVALID_DOCUMENT_JSON` | 否 |  |  | plugins/dm-dvp/src/input.ts:362 (error-arg) |
| `INVALID_IR_JSON` | 否 |  |  | plugins/dm-listing/src/index.ts:645 (error-arg)<br>plugins/dm-listing/src/index.ts:659 (error-arg) |
| `INVALID_REQUIREMENT_SET` | 否 |  |  | plugins/dm-listing/src/service.ts:142 (error-arg) |
| `INVALID_RULES_JSON` | 否 |  |  | plugins/dm-dvp/src/rules.ts:244 (error-arg) |
| `INVALID_SCENARIO` | 否 |  |  | plugins/dm-listing/src/knowledge.ts:17 (error-arg) |
| `INVALID_SHEET_NAME` | 否 |  |  | packages/platform-workbook/src/index.js:139 (error-arg)<br>packages/platform-workbook/src/index.ts:108 (error-arg)<br>plugins/dm-dvp/src/input.ts:469 (error-arg)<br>plugins/dm-dvp/src/input.ts:471 (error-arg) |
| `INVALID_SHEET_PATH` | 否 |  |  | packages/platform-workbook/src/index.js:133 (error-arg)<br>packages/platform-workbook/src/index.js:136 (error-arg)<br>packages/platform-workbook/src/index.ts:104 (error-arg)<br>packages/platform-workbook/src/index.ts:106 (error-arg) |
| `INVALID_SHEET_RELATIONSHIP` | 否 |  |  | packages/platform-workbook/src/index.js:130 (error-arg)<br>packages/platform-workbook/src/index.ts:102 (error-arg) |
| `INVALID_SHEET_VISIBILITY` | 否 |  |  | packages/platform-workbook/src/index.js:142 (error-arg)<br>packages/platform-workbook/src/index.ts:110 (error-arg) |
| `INVALID_STRING_REFERENCE` | 否 |  |  | packages/platform-workbook/src/index.js:207 (error-arg)<br>packages/platform-workbook/src/index.js:271 (error-arg)<br>packages/platform-workbook/src/index.js:333 (error-arg)<br>packages/platform-workbook/src/index.js:397 (error-arg)<br>packages/platform-workbook/src/index.ts:159 (error-arg)<br>packages/platform-workbook/src/index.ts:197 (error-arg)<br>packages/platform-workbook/src/index.ts:243 (error-arg)<br>packages/platform-workbook/src/index.ts:292 (error-arg) |
| `INVALID_TASK_OWNER` | 否 |  |  | plugins/dm-listing/src/storage.ts:24 (error-arg) |
| `INVALID_WORKSHEET` | 否 |  |  | packages/platform-workbook/src/index.js:288 (error-arg)<br>packages/platform-workbook/src/index.ts:211 (error-arg) |
| `INVALID_XLSX` | 否 |  |  | packages/platform-workbook/src/index.js:75 (error-arg)<br>packages/platform-workbook/src/index.ts:63 (error-arg) |
| `INVALID_XML_CHARACTER` | 否 |  |  | packages/platform-workbook/src/index.js:47 (error-arg)<br>packages/platform-workbook/src/index.ts:47 (error-arg) |
| `IR_TOO_LARGE` | 否 |  |  | plugins/dm-listing/src/index.ts:640 (error-arg) |
| `ISOLATION_EVIDENCE_UNAVAILABLE` | 否 |  |  | packages/platform-control/src/http.ts:793 (error-arg)<br>packages/platform-control/src/http.ts:816 (error-arg) |
| `ISSUE_ALREADY_CLOSED` | 否 |  |  | packages/platform-runtime/src/review/issue-ledger.ts:401 (error-arg) |
| `ISSUE_ANSWER_INVALID` | 否 |  |  | packages/platform-control/src/api-data/issue-answer-routes.ts:81 (error-arg)<br>packages/platform-control/src/api-data/issue-answer-store.ts:76 (error-arg) |
| `ISSUE_FILTER_REQUIRED` | 否 |  |  | packages/platform-control/src/api-data/run-data-service.ts:150 (error-arg) |
| `ISSUE_LEDGER_CORRUPT` | 否 |  |  | packages/platform-control/src/pg/store/handoff-issue-recovery.ts:43 (error-arg)<br>packages/platform-control/src/review/issue-ledger-store.ts:22 (error-arg) |
| `ISSUE_LEDGER_INPUT_INVALID` | 否 |  |  | packages/platform-runtime/src/review/issue-ledger.ts:89 (error-arg) |
| `ISSUE_NOT_FOUND` | 否 |  |  | packages/platform-control/src/api-data/issue-answer-routes.ts:71 (error-arg)<br>packages/platform-control/src/api-data/issue-answer-routes.ts:98 (error-arg)<br>packages/platform-control/src/api-data/issue-answer-store.ts:82 (error-arg)<br>packages/platform-runtime/src/review/issue-ledger.ts:319 (error-arg)<br>packages/platform-runtime/src/review/issue-ledger.ts:343 (error-arg)<br>packages/platform-runtime/src/review/issue-ledger.ts:398 (error-arg) |
| `ISSUE_REEVALUATE_NOT_PENDING` | 否 |  |  | packages/platform-runtime/src/review/issue-ledger.ts:322 (error-arg) |
| `ISSUE_REVISION_INVALID` | 否 |  |  | packages/platform-control/src/api-data/issue-answer-routes.ts:84 (error-arg) |
| `KNOWLEDGE_ACTIVATION_EVIDENCE_INCOMPLETE` | 否 |  |  | packages/platform-knowledge/src/claims/activation-evidence.ts:47 (error-arg) |
| `KNOWLEDGE_ACTIVATION_NOT_ALLOWED` | 否 |  |  | packages/platform-knowledge/src/validation.ts:129 (error-arg)<br>packages/platform-knowledge/src/validation.ts:131 (error-arg) |
| `KNOWLEDGE_ADOPTION_AUTHORIZATION_REQUIRED` | 否 |  |  | packages/platform-control/src/autonomy/decision-policy.ts:217 (code-property) |
| `KNOWLEDGE_AGENT_NOT_REGISTERED` | 否 |  |  | packages/platform-knowledge/src/manifest.ts:403 (error-arg) |
| `KNOWLEDGE_AGENT_VERSION_CONFLICT` | 否 |  |  | packages/platform-knowledge/src/manifest.ts:385 (error-arg) |
| `KNOWLEDGE_ALIAS_INVALID` | 否 |  |  | packages/platform-knowledge/src/service.ts:499 (error-arg) |
| `KNOWLEDGE_ASSET_BYTES_UNAVAILABLE` | 否 |  |  | packages/platform-knowledge/src/pg/store/templates.ts:94 (error-arg) |
| `KNOWLEDGE_AUDIT_ANCHOR_FILE_BROKEN` | 否 |  |  | packages/platform-knowledge/src/audit-anchor-file.ts:64 (error-arg)<br>packages/platform-knowledge/src/audit-anchor-file.ts:67 (error-arg)<br>packages/platform-knowledge/src/audit-anchor-file.ts:70 (error-arg) |
| `KNOWLEDGE_AUDIT_ANCHOR_FILE_INVALID` | 否 |  |  | packages/platform-knowledge/src/audit-anchor-file.ts:34 (error-arg) |
| `KNOWLEDGE_AUDIT_ANCHOR_FILE_REWRITTEN` | 否 |  |  | packages/platform-knowledge/src/pg/store/anchors.ts:136 (error-arg)<br>packages/platform-knowledge/src/store.ts:1583 (error-arg) |
| `KNOWLEDGE_AUDIT_ANCHOR_FILE_TRUNCATED` | 否 |  |  | packages/platform-knowledge/src/pg/store/anchors.ts:135 (error-arg)<br>packages/platform-knowledge/src/store.ts:1582 (error-arg) |
| `KNOWLEDGE_AUDIT_ANCHOR_FILE_UNREADABLE` | 否 |  |  | packages/platform-knowledge/src/audit-anchor-file.ts:54 (error-arg) |
| `KNOWLEDGE_AUDIT_ANCHOR_NOT_CONFIGURED` | 否 |  |  | packages/platform-knowledge/src/pg/store/anchors.ts:273 (error-arg)<br>packages/platform-knowledge/src/store.ts:1770 (error-arg) |
| `KNOWLEDGE_AUDIT_ANCHOR_PENDING` | 否 |  |  | packages/platform-knowledge/src/store.ts:1466 (error-arg) |
| `KNOWLEDGE_AUDIT_ANCHOR_REASON_INVALID` | 否 |  |  | packages/platform-knowledge/src/pg/store/anchors.ts:213 (error-arg)<br>packages/platform-knowledge/src/pg/store/anchors.ts:274 (error-arg)<br>packages/platform-knowledge/src/service.ts:3256 (error-arg)<br>packages/platform-knowledge/src/store.ts:1705 (error-arg)<br>packages/platform-knowledge/src/store.ts:1771 (error-arg) |
| `KNOWLEDGE_AUDIT_ANCHOR_REPLAY` | 否 |  |  | packages/platform-knowledge/src/pg/store/anchors.ts:139 (error-arg)<br>packages/platform-knowledge/src/store.ts:1586 (error-arg) |
| `KNOWLEDGE_AUDIT_ANCHOR_STORE_MISMATCH` | 否 |  |  | packages/platform-knowledge/src/pg/store/anchors.ts:133 (error-arg)<br>packages/platform-knowledge/src/pg/store/anchors.ts:279 (error-arg)<br>packages/platform-knowledge/src/store.ts:1580 (error-arg)<br>packages/platform-knowledge/src/store.ts:1776 (error-arg) |
| `KNOWLEDGE_AUDIT_ANCHOR_TICKET_REQUIRED` | 否 |  |  | packages/platform-knowledge/src/pg/store/anchors.ts:275 (error-arg)<br>packages/platform-knowledge/src/store.ts:1772 (error-arg) |
| `KNOWLEDGE_AUDIT_ANCHOR_UNWRITABLE` | 否 |  |  | packages/platform-knowledge/src/audit-anchor-file.ts:40 (error-arg)<br>packages/platform-knowledge/src/pg/store/anchors.ts:39 (code-property)<br>packages/platform-knowledge/src/store.ts:109 (code-property) |
| `KNOWLEDGE_AUDIT_EXPORT_RANGE_INVALID` | 否 |  |  | packages/platform-knowledge/src/service.ts:3280 (error-arg)<br>packages/platform-knowledge/src/service.ts:3282 (error-arg) |
| `KNOWLEDGE_AUDIT_FORBIDDEN` | 否 |  |  | packages/platform-knowledge/src/http.ts:619 (error-arg)<br>packages/platform-knowledge/src/http.ts:623 (error-arg)<br>packages/platform-knowledge/src/http.ts:627 (error-arg)<br>packages/platform-knowledge/src/http.ts:631 (error-arg) |
| `KNOWLEDGE_AUTH_REQUIRED` | 否 |  |  | packages/platform-knowledge/src/http.ts:28 (error-arg)<br>packages/platform-knowledge/src/http.ts:76 (error-arg) |
| `KNOWLEDGE_AUTH_SUBJECT_REQUIRED` | 否 |  |  | packages/platform-knowledge/src/http.ts:31 (error-arg) |
| `KNOWLEDGE_AUTO_ADOPTION_DISABLED` | 否 |  |  | packages/platform-control/src/autonomy/decision-policy.ts:216 (code-property) |
| `KNOWLEDGE_BACKUP_CONNECTION_REQUIRED` | 否 |  |  | packages/platform-knowledge/src/pg/store/backup.ts:129 (error-arg) |
| `KNOWLEDGE_BACKUP_PATH_INVALID` | 否 |  |  | packages/platform-knowledge/src/service.ts:3233 (error-arg) |
| `KNOWLEDGE_BIND_EXPIRED` | 否 |  |  | packages/platform-knowledge/src/service.ts:1650 (error-arg) |
| `KNOWLEDGE_BIND_IDEMPOTENCY_CONFLICT` | 否 |  |  | packages/platform-knowledge/src/service.ts:1828 (error-arg) |
| `KNOWLEDGE_BIND_NOT_FOUND` | 否 |  |  | packages/platform-knowledge/src/service.ts:1897 (error-arg)<br>packages/platform-knowledge/src/service.ts:1899 (error-arg)<br>packages/platform-knowledge/src/service.ts:1901 (error-arg) |
| `KNOWLEDGE_BIND_PLUGIN_MISMATCH` | 否 |  |  | packages/platform-knowledge/src/service.ts:1626 (error-arg) |
| `KNOWLEDGE_BIND_REQUEST_INVALID` | 否 |  |  | packages/platform-knowledge/src/binding.ts:139 (error-arg)<br>packages/platform-knowledge/src/binding.ts:141 (error-arg)<br>packages/platform-knowledge/src/binding.ts:198 (error-arg)<br>packages/platform-knowledge/src/pg/store/misc.ts:25 (error-arg)<br>packages/platform-knowledge/src/service.ts:1776 (error-arg)<br>packages/platform-knowledge/src/service.ts:1786 (error-arg)<br>packages/platform-knowledge/src/service.ts:1787 (error-arg)<br>packages/platform-knowledge/src/service.ts:1788 (error-arg)<br>packages/platform-knowledge/src/service.ts:1790 (error-arg)<br>packages/platform-knowledge/src/service.ts:1792 (error-arg)<br>packages/platform-knowledge/src/service.ts:1795 (error-arg)<br>packages/platform-knowledge/src/service.ts:1798 (error-arg)<br>packages/platform-knowledge/src/store.ts:2841 (error-arg) |
| `KNOWLEDGE_BIND_RUN_NOT_ASSOCIATED` | 否 |  |  | packages/platform-knowledge/src/service.ts:1629 (error-arg)<br>packages/platform-knowledge/src/service.ts:1644 (error-arg) |
| `KNOWLEDGE_BIND_SCOPE_MISMATCH` | 否 |  |  | packages/platform-knowledge/src/service.ts:1904 (error-arg) |
| `KNOWLEDGE_BIND_SERVICE_UNAVAILABLE` | 否 |  |  | packages/platform-knowledge/src/consume.ts:165 (code-property)<br>packages/platform-knowledge/src/service.ts:1850 (error-arg) |
| `KNOWLEDGE_BIND_STALE` | 否 |  |  | packages/platform-knowledge/src/service.ts:1549 (error-arg)<br>packages/platform-knowledge/src/service.ts:1652 (error-arg)<br>packages/platform-knowledge/src/service.ts:1655 (error-arg)<br>packages/platform-knowledge/src/service.ts:1827 (error-arg)<br>packages/platform-knowledge/src/service.ts:1830 (error-arg)<br>packages/platform-knowledge/src/service.ts:1836 (error-arg) |
| `KNOWLEDGE_BINDING_POLICY_INVALID` | 否 |  |  | packages/platform-control/src/service.ts:1809 (error-arg) |
| `KNOWLEDGE_BINDING_SERVICE_REQUIRED` | 否 |  |  | packages/platform-control/src/autonomy/decision-policy.ts:221 (code-property) |
| `KNOWLEDGE_BUSINESS_AUDIENCE_REQUIRED` | 否 |  |  | packages/platform-knowledge/src/consumption/business-decision.ts:94 (error-arg) |
| `KNOWLEDGE_BUSINESS_DECISION_FORBIDDEN` | 否 |  |  | packages/platform-knowledge/src/consumption/business-decision.ts:84 (error-arg)<br>packages/platform-knowledge/src/consumption/business-decision.ts:111 (error-arg) |
| `KNOWLEDGE_BUSINESS_DECISION_INVALID` | 否 |  |  | packages/platform-knowledge/src/consumption/business-decision.ts:96 (error-arg)<br>packages/platform-knowledge/src/http.ts:534 (error-arg) |
| `KNOWLEDGE_BUSINESS_DECISION_NOT_APPLICABLE` | 否 |  |  | packages/platform-knowledge/src/consumption/business-decision.ts:90 (error-arg)<br>packages/platform-knowledge/src/consumption/business-decision.ts:134 (error-arg) |
| `KNOWLEDGE_BUSINESS_DECISION_REJECTED` | 否 |  |  | packages/platform-knowledge/src/consumption/business-decision.ts:125 (error-arg) |
| `KNOWLEDGE_BUSINESS_OWNER_FORBIDDEN` | 否 |  |  | packages/platform-knowledge/src/service.ts:2425 (error-arg)<br>packages/platform-knowledge/src/service.ts:2434 (error-arg) |
| `KNOWLEDGE_BUSINESS_OWNER_MISSING` | 否 |  |  | packages/platform-knowledge/src/consumption/business-decision.ts:108 (error-arg) |
| `KNOWLEDGE_CANDIDATE_CHANNEL_CLOSED` | 否 |  |  | packages/platform-knowledge/src/lens/validation-lens.ts:99 (code-property) |
| `KNOWLEDGE_CAPTURE_RETRY` | 否 |  |  | packages/platform-control/src/service.ts:2464 (code-property)<br>packages/platform-knowledge/src/safety.ts:249 (code-property)<br>packages/platform-knowledge/src/service.ts:423 (code-property) |
| `KNOWLEDGE_CAPTURE_SINK_UNAVAILABLE` | 否 |  |  | packages/platform-control/src/cordis.ts:244 (error-arg) |
| `KNOWLEDGE_CARD_CONFLICT_TARGET_INVALID` | 否 |  |  | packages/platform-knowledge/src/service.ts:462 (error-arg)<br>packages/platform-knowledge/src/service.ts:464 (error-arg) |
| `KNOWLEDGE_CASE_GROUPS_INCOMPLETE` | 否 |  |  | packages/platform-knowledge/src/validation.ts:141 (error-arg)<br>packages/platform-knowledge/src/validation.ts:277 (error-arg)<br>packages/platform-knowledge/src/validation.ts:480 (error-arg) |
| `KNOWLEDGE_CASE_PAYLOAD_INVALID` | 否 |  |  | packages/platform-control/src/pg/pg-platform-store.ts:548 (error-arg)<br>packages/platform-control/src/store.ts:2711 (error-arg) |
| `KNOWLEDGE_CASE_SET_CHANGED` | 否 |  |  | packages/platform-knowledge/src/validation.ts:325 (error-arg)<br>packages/platform-knowledge/src/validation.ts:693 (error-arg) |
| `KNOWLEDGE_CASES_INVALID` | 否 |  |  | packages/platform-knowledge/src/service.ts:525 (error-arg) |
| `KNOWLEDGE_CATALOGUE_CONFIG_INVALID` | 否 |  |  | packages/platform-knowledge/src/catalogue.ts:130 (error-arg)<br>packages/platform-knowledge/src/catalogue.ts:134 (error-arg) |
| `KNOWLEDGE_CATALOGUE_INVALID` | 否 |  |  | packages/platform-knowledge/src/catalogue.ts:122 (error-arg) |
| `KNOWLEDGE_CATALOGUE_PATH_INVALID` | 否 |  |  | packages/platform-knowledge/src/catalogue.ts:111 (error-arg) |
| `KNOWLEDGE_CATALOGUE_UNREADABLE` | 否 |  |  | packages/platform-knowledge/src/catalogue.ts:116 (error-arg) |
| `KNOWLEDGE_CITATION_INVALID` | 否 |  |  | packages/platform-knowledge/src/cordis.ts:673 (error-arg)<br>packages/platform-knowledge/src/service.ts:1939 (error-arg)<br>packages/platform-knowledge/src/service.ts:1946 (error-arg) |
| `KNOWLEDGE_CITATIONS_REQUEST_INVALID` | 否 |  |  | packages/platform-knowledge/src/http.ts:642 (error-arg) |
| `KNOWLEDGE_CLAIM_CHECK_CASE_INVALID` | 否 |  |  | packages/platform-knowledge/src/service.ts:563 (error-arg) |
| `KNOWLEDGE_CLAIM_CHECK_DUPLICATE` | 否 |  |  | packages/platform-knowledge/src/service.ts:573 (error-arg)<br>packages/platform-knowledge/src/service.ts:575 (error-arg) |
| `KNOWLEDGE_CLAIM_CHECK_INVALID` | 否 |  |  | packages/platform-knowledge/src/service.ts:554 (error-arg)<br>packages/platform-knowledge/src/service.ts:556 (error-arg)<br>packages/platform-knowledge/src/service.ts:559 (error-arg) |
| `KNOWLEDGE_CLAIM_CHECK_NOT_A_CLAIM` | 否 |  |  | packages/platform-knowledge/src/service.ts:557 (error-arg) |
| `KNOWLEDGE_CLAIM_EVIDENCE_CASE_INVALID` | 否 |  |  | packages/platform-knowledge/src/service.ts:546 (error-arg) |
| `KNOWLEDGE_CLAIM_EVIDENCE_DUPLICATE` | 否 |  |  | packages/platform-knowledge/src/service.ts:550 (error-arg) |
| `KNOWLEDGE_CLAIM_EVIDENCE_INVALID` | 否 |  |  | packages/platform-knowledge/src/service.ts:543 (error-arg) |
| `KNOWLEDGE_CLAIMS_INVALID` | 否 |  |  | packages/platform-knowledge/src/schema.ts:271 (error-arg) |
| `KNOWLEDGE_CLAUSE_CONFLICT` | 否 |  |  | packages/platform-control/src/fault/fault-catalog.ts:101 (code-property) |
| `KNOWLEDGE_CONFIG_INVALID` | 否 |  |  | packages/platform-knowledge/src/cordis.ts:221 (error-arg) |
| `KNOWLEDGE_CONSUME_CONFLICT_LOCAL_SERVICE` | 否 |  |  | packages/platform-knowledge/src/cordis.ts:430 (error-arg) |
| `KNOWLEDGE_CONSUMER_INVALID` | 否 |  |  | packages/platform-knowledge/src/http.ts:224 (error-arg) |
| `KNOWLEDGE_CONSUMER_REQUIRED` | 否 |  |  | packages/platform-knowledge/src/consumption/read-guard.ts:74 (code-property) |
| `KNOWLEDGE_CONTEXT_MISMATCH` | 否 |  |  | packages/platform-knowledge/src/service.ts:851 (error-arg)<br>packages/platform-knowledge/src/service.ts:853 (error-arg)<br>packages/platform-knowledge/src/service.ts:855 (error-arg) |
| `KNOWLEDGE_COVERAGE_DIGEST_INVALID` | 否 |  |  | packages/platform-knowledge/src/service.ts:535 (error-arg) |
| `KNOWLEDGE_COVERAGE_DUPLICATE` | 否 |  |  | packages/platform-knowledge/src/service.ts:585 (error-arg) |
| `KNOWLEDGE_COVERAGE_FACTS_REQUEST_INVALID` | 否 |  |  | packages/platform-knowledge/src/http.ts:646 (error-arg)<br>packages/platform-knowledge/src/http.ts:651 (error-arg) |
| `KNOWLEDGE_COVERAGE_INVALID` | 否 |  |  | packages/platform-knowledge/src/service.ts:538 (error-arg) |
| `KNOWLEDGE_COVERAGE_TARGET_MISMATCH` | 否 |  |  | packages/platform-knowledge/src/service.ts:533 (error-arg) |
| `KNOWLEDGE_CROSS_REGION_DENIED` | 否 |  |  | packages/platform-knowledge/src/consumption/read-guard.ts:62 (code-property) |
| `KNOWLEDGE_DECISION_REF_REQUIRED` | 否 |  |  | packages/platform-knowledge/src/consumption/business-decision.ts:93 (error-arg) |
| `KNOWLEDGE_DECISION_SCOPE_INVALID` | 否 |  |  | packages/platform-knowledge/src/schema.ts:236 (error-arg) |
| `KNOWLEDGE_DELIVERY_FAILED` | 否 |  |  | packages/platform-control/src/fault/fault-catalog.ts:51 (code-property)<br>packages/platform-control/src/service.ts:9904 (code-property) |
| `KNOWLEDGE_DOC_BODY_INVALID` | 否 |  |  | packages/platform-knowledge/src/service.ts:3163 (error-arg) |
| `KNOWLEDGE_DOC_BODY_TOO_LARGE` | 否 |  |  | packages/platform-knowledge/src/service.ts:3164 (error-arg) |
| `KNOWLEDGE_DOC_PATH_INVALID` | 否 |  |  | packages/platform-knowledge/src/service.ts:3162 (error-arg) |
| `KNOWLEDGE_DRAFT_INVALID` | 否 |  |  | packages/platform-knowledge/src/learning-cases.ts:125 (error-arg)<br>packages/platform-knowledge/src/schema.ts:221 (error-arg) |
| `KNOWLEDGE_DRAFT_TOO_LARGE` | 否 |  |  | packages/platform-knowledge/src/cordis.ts:705 (error-arg)<br>packages/platform-knowledge/src/schema.ts:299 (error-arg) |
| `KNOWLEDGE_EDC_TAG_INVALID` | 否 |  |  | packages/platform-knowledge/src/learning/edc-tagging.ts:27 (error-arg)<br>packages/platform-knowledge/src/learning/edc-tagging.ts:32 (error-arg)<br>packages/platform-knowledge/src/learning/edc-tagging.ts:39 (error-arg)<br>packages/platform-knowledge/src/learning/edc-tagging.ts:55 (error-arg) |
| `KNOWLEDGE_EPOCH_INVALID` | 否 |  |  | packages/platform-knowledge/src/validation.ts:279 (error-arg)<br>packages/platform-knowledge/src/validation.ts:511 (error-arg)<br>packages/platform-knowledge/src/validation.ts:638 (error-arg) |
| `KNOWLEDGE_EVENT_CONTEXT_REQUIRED` | 否 |  |  | packages/platform-knowledge/src/service.ts:338 (error-arg)<br>packages/platform-knowledge/src/service.ts:868 (error-arg)<br>packages/platform-knowledge/src/service.ts:914 (error-arg) |
| `KNOWLEDGE_EVENT_REF_INVALID` | 否 |  |  | packages/platform-knowledge/src/schema.ts:213 (error-arg) |
| `KNOWLEDGE_EVIDENCE_INCOMPLETE` | 否 |  |  | packages/platform-control/src/fault/fault-catalog.ts:108 (code-property)<br>packages/platform-knowledge/src/validation-task.ts:136 (error-arg)<br>packages/platform-knowledge/src/validation.ts:136 (error-arg)<br>packages/platform-knowledge/src/validation.ts:271 (error-arg)<br>packages/platform-knowledge/src/validation.ts:474 (error-arg) |
| `KNOWLEDGE_FEEDBACK_CONFLICT` | 否 |  |  | packages/platform-knowledge/src/pg/store/core-crud.ts:118 (error-arg)<br>packages/platform-knowledge/src/store.ts:2444 (error-arg) |
| `KNOWLEDGE_FEEDBACK_POLICY_INVALID` | 否 |  |  | packages/platform-knowledge/src/service.ts:292 (error-arg) |
| `KNOWLEDGE_FORM_PROMOTION_CHANGE_REQUIRED` | 否 |  |  | packages/platform-knowledge/src/consumption/form-promotion.ts:116 (code-property) |
| `KNOWLEDGE_FORM_PROMOTION_INPUT_INVALID` | 否 |  |  | packages/platform-knowledge/src/consumption/form-promotion.ts:104 (code-property) |
| `KNOWLEDGE_FORM_PROMOTION_MODEL_DRIVEN` | 否 |  |  | packages/platform-knowledge/src/consumption/form-promotion.ts:107 (code-property) |
| `KNOWLEDGE_FORM_PROMOTION_NOT_AN_UPGRADE` | 否 |  |  | packages/platform-knowledge/src/consumption/form-promotion.ts:109 (code-property) |
| `KNOWLEDGE_FORM_PROMOTION_RELEASE_REQUIRED` | 否 |  |  | packages/platform-knowledge/src/consumption/form-promotion.ts:112 (code-property) |
| `KNOWLEDGE_I18N_INVALID` | 否 |  |  | packages/platform-knowledge/src/schema.ts:177 (error-arg)<br>packages/platform-knowledge/src/schema.ts:178 (error-arg)<br>packages/platform-knowledge/src/schema.ts:180 (error-arg)<br>packages/platform-knowledge/src/schema.ts:181 (error-arg)<br>packages/platform-knowledge/src/schema.ts:185 (error-arg)<br>packages/platform-knowledge/src/schema.ts:195 (error-arg) |
| `KNOWLEDGE_ID_INVALID` | 否 |  |  | packages/platform-knowledge/src/schema.ts:153 (error-arg) |
| `KNOWLEDGE_JURISDICTION_INVALID` | 否 |  |  | packages/platform-knowledge/src/service.ts:217 (error-arg) |
| `KNOWLEDGE_LENS_CASE_NOT_AUTHORIZED` | 否 |  |  | packages/platform-knowledge/src/lens/validation-lens.ts:109 (code-property) |
| `KNOWLEDGE_LENS_NOT_CANDIDATE` | 否 |  |  | packages/platform-knowledge/src/lens/lens-read.ts:96 (code-property) |
| `KNOWLEDGE_LENS_REQUEST_INVALID` | 否 |  |  | packages/platform-control/src/service.ts:2639 (error-arg)<br>packages/platform-knowledge/src/http.ts:541 (error-arg) |
| `KNOWLEDGE_LENS_ROLE_DENIED` | 否 |  |  | packages/platform-knowledge/src/lens/validation-lens.ts:106 (code-property) |
| `KNOWLEDGE_LENS_TENANT_MISMATCH` | 否 |  |  | packages/platform-knowledge/src/lens/validation-lens.ts:104 (code-property) |
| `KNOWLEDGE_LENS_VIEWER_DIRECTORY_EXPIRED` | 否 |  |  | packages/platform-knowledge/src/lens/lens-viewer-directory.ts:112 (error-arg) |
| `KNOWLEDGE_LENS_VIEWER_UNRESOLVED` | 否 |  |  | packages/platform-knowledge/src/lens/lens-read-service.ts:50 (error-arg) |
| `KNOWLEDGE_LIST_INVALID` | 否 |  |  | packages/platform-knowledge/src/schema.ts:261 (error-arg) |
| `KNOWLEDGE_LOCALE_INVALID` | 否 |  |  | packages/platform-knowledge/src/schema.ts:163 (error-arg) |
| `KNOWLEDGE_MANIFEST_UNREADABLE` | 否 |  |  | packages/platform-knowledge/src/manifest.ts:352 (error-arg) |
| `KNOWLEDGE_NON_JSON_VALUE` | 否 |  |  | packages/platform-knowledge/src/schema.ts:149 (error-arg) |
| `KNOWLEDGE_NOT_FOUND` | 否 |  |  | packages/platform-control/src/http.ts:1237 (error-arg)<br>packages/platform-knowledge/src/consumption/business-decision.ts:87 (error-arg)<br>packages/platform-knowledge/src/feedback-ledger.ts:33 (error-arg)<br>packages/platform-knowledge/src/feedback-ledger.ts:132 (error-arg)<br>packages/platform-knowledge/src/lens/lens-read-service.ts:57 (error-arg)<br>packages/platform-knowledge/src/lens/lens-read-service.ts:58 (error-arg)<br>packages/platform-knowledge/src/lens/lens-read-service.ts:59 (error-arg)<br>packages/platform-knowledge/src/pg/store/core-crud.ts:99 (error-arg)<br>packages/platform-knowledge/src/release.ts:294 (error-arg)<br>packages/platform-knowledge/src/review.ts:229 (error-arg)<br>packages/platform-knowledge/src/scope-promotion/promote.ts:84 (error-arg)<br>packages/platform-knowledge/src/service.ts:793 (error-arg)<br>packages/platform-knowledge/src/service.ts:2867 (error-arg)<br>packages/platform-knowledge/src/store.ts:2329 (error-arg)<br>packages/platform-knowledge/src/validation.ts:510 (error-arg)<br>packages/platform-knowledge/src/validation.ts:722 (error-arg)<br>packages/platform-knowledge/src/validation.ts:914 (error-arg) |
| `KNOWLEDGE_NOT_IN_BACKUP` | 否 |  |  | packages/platform-control/src/backup-pg.ts:423 (error-arg)<br>packages/platform-control/src/backup.ts:509 (error-arg) |
| `KNOWLEDGE_NOT_TECHNICAL_CANDIDATE` | 否 |  |  | packages/platform-knowledge/src/review.ts:234 (error-arg)<br>packages/platform-knowledge/src/validation-task.ts:133 (error-arg)<br>packages/platform-knowledge/src/validation.ts:134 (error-arg)<br>packages/platform-knowledge/src/validation.ts:268 (error-arg)<br>packages/platform-knowledge/src/validation.ts:471 (error-arg)<br>plugins/dm-dvp/src/index.ts:946 (error-arg) |
| `KNOWLEDGE_PAGE_INVALID` | 否 |  |  | packages/platform-knowledge/src/feedback-ledger.ts:101 (error-arg)<br>packages/platform-knowledge/src/service.ts:1181 (error-arg)<br>packages/platform-knowledge/src/service.ts:1380 (error-arg)<br>packages/platform-knowledge/src/service.ts:2552 (error-arg)<br>packages/platform-knowledge/src/service.ts:3176 (error-arg) |
| `KNOWLEDGE_PG_CONNECTION_REQUIRED` | 否 |  |  | packages/platform-knowledge/src/pg/pg-store-options.ts:26 (error-arg) |
| `KNOWLEDGE_PG_MODULE_NOT_FOUND` | 否 |  |  | packages/platform-knowledge/src/pg/pg-store-options.ts:33 (error-arg)<br>packages/platform-knowledge/src/pg/pg-store-options.ts:49 (error-arg) |
| `KNOWLEDGE_PLUGIN_ALREADY_REGISTERED` | 否 |  |  | packages/platform-knowledge/src/service.ts:495 (error-arg) |
| `KNOWLEDGE_POISONING_DETECTED` | 否 |  |  | packages/platform-control/src/fault/fault-catalog.ts:103 (code-property) |
| `KNOWLEDGE_PROFILE_CORRECTION_INVALID` | 否 |  |  | packages/platform-knowledge/src/http.ts:683 (error-arg) |
| `KNOWLEDGE_PROFILE_CORRECTION_NOT_ALLOWED` | 否 |  |  | packages/platform-knowledge/src/http.ts:671 (error-arg)<br>packages/platform-knowledge/src/service.ts:1042 (error-arg) |
| `KNOWLEDGE_PROJECT_PROFILE_NOT_FOUND` | 否 |  |  | packages/platform-knowledge/src/http.ts:660 (error-arg) |
| `KNOWLEDGE_PROJECT_PROFILE_REQUEST_INVALID` | 否 |  |  | packages/platform-knowledge/src/http.ts:658 (error-arg) |
| `KNOWLEDGE_PROJECTION_RETRY_REQUIRED` | 否 |  |  | packages/platform-control/src/service.ts:9891 (error-arg) |
| `KNOWLEDGE_PROMOTION_AUDIENCE_RESTRICTED` | 否 |  |  | packages/platform-knowledge/src/scope-promotion/promote.ts:169 (error-arg) |
| `KNOWLEDGE_PROMOTION_IDEMPOTENCY_CONFLICT` | 否 |  |  | packages/platform-knowledge/src/scope-promotion/promote.ts:161 (error-arg) |
| `KNOWLEDGE_PROMOTION_PROJECT_REFERENCE` | 否 |  |  | packages/platform-knowledge/src/scope-promotion/promote.ts:143 (error-arg) |
| `KNOWLEDGE_PROMOTION_REQUEST_INVALID` | 否 |  |  | packages/platform-knowledge/src/http.ts:559 (error-arg)<br>packages/platform-knowledge/src/scope-promotion/promote.ts:63 (error-arg) |
| `KNOWLEDGE_PROMOTION_REQUIRES_NEW_ID` | 否 |  |  | packages/platform-knowledge/src/pg/store/core-crud.ts:72 (error-arg)<br>packages/platform-knowledge/src/store.ts:2281 (error-arg) |
| `KNOWLEDGE_QUERY_REQUIRED` | 否 |  |  | packages/platform-knowledge/src/service.ts:3178 (error-arg) |
| `KNOWLEDGE_RECEIPT_ALREADY_APPLIED` | 否 |  |  | packages/platform-knowledge/src/validation.ts:368 (error-arg)<br>packages/platform-knowledge/src/validation.ts:682 (error-arg)<br>packages/platform-knowledge/src/validation.ts:725 (error-arg) |
| `KNOWLEDGE_RECEIPT_CASE_COUNT_MISMATCH` | 否 |  |  | packages/platform-knowledge/src/validation.ts:330 (error-arg)<br>packages/platform-knowledge/src/validation.ts:697 (error-arg) |
| `KNOWLEDGE_RECEIPT_CASE_MISMATCH` | 否 |  |  | packages/platform-knowledge/src/validation.ts:334 (error-arg)<br>packages/platform-knowledge/src/validation.ts:701 (error-arg) |
| `KNOWLEDGE_RECEIPT_COVERAGE_EMPTY` | 否 |  |  | packages/platform-knowledge/src/validation.ts:886 (error-arg) |
| `KNOWLEDGE_RECEIPT_EPOCH_MISMATCH` | 否 |  |  | packages/platform-knowledge/src/validation.ts:657 (error-arg) |
| `KNOWLEDGE_RECEIPT_EXECUTOR_MISMATCH` | 否 |  |  | packages/platform-knowledge/src/validation.ts:631 (error-arg)<br>packages/platform-knowledge/src/validation.ts:660 (error-arg) |
| `KNOWLEDGE_RECEIPT_EXPECTATION_MISMATCH` | 否 |  |  | packages/platform-knowledge/src/validation.ts:337 (error-arg)<br>packages/platform-knowledge/src/validation.ts:704 (error-arg) |
| `KNOWLEDGE_RECEIPT_FAKE_PASSED` | 否 |  |  | packages/platform-knowledge/src/validation.ts:707 (error-arg) |
| `KNOWLEDGE_RECEIPT_GROUP_MISMATCH` | 否 |  |  | packages/platform-knowledge/src/validation.ts:336 (error-arg)<br>packages/platform-knowledge/src/validation.ts:703 (error-arg) |
| `KNOWLEDGE_RECEIPT_ISSUE_NOT_ALLOWED` | 否 |  |  | packages/platform-knowledge/src/validation.ts:504 (error-arg)<br>packages/platform-knowledge/src/validation.ts:505 (error-arg) |
| `KNOWLEDGE_RECEIPT_PERMISSION_ABSENT` | 否 |  |  | packages/platform-knowledge/src/validation.ts:633 (error-arg)<br>packages/platform-knowledge/src/validation.ts:636 (error-arg)<br>packages/platform-knowledge/src/validation.ts:644 (error-arg)<br>packages/platform-knowledge/src/validation.ts:653 (error-arg) |
| `KNOWLEDGE_RECEIPT_PERMISSION_EXPIRED` | 否 |  |  | packages/platform-knowledge/src/validation.ts:655 (error-arg) |
| `KNOWLEDGE_RECEIPT_REVISION_DRIFT` | 否 |  |  | packages/platform-knowledge/src/validation.ts:885 (error-arg) |
| `KNOWLEDGE_RECORD_CHANGED` | 否 |  |  | packages/platform-knowledge/src/pg/store/core-crud.ts:28 (error-arg)<br>packages/platform-knowledge/src/pg/store/search.ts:27 (error-arg)<br>packages/platform-knowledge/src/store.ts:1986 (error-arg) |
| `KNOWLEDGE_REF_DIGEST_MISMATCH` | 否 |  |  | packages/platform-knowledge/src/service.ts:2939 (error-arg)<br>plugins/dm-dvp/src/index.ts:633 (error-arg)<br>plugins/dm-dvp/src/reconciliation.ts:287 (error-arg) |
| `KNOWLEDGE_REF_NOT_IN_SNAPSHOT` | 否 |  |  | packages/platform-knowledge/src/service.ts:2938 (error-arg)<br>plugins/dm-dvp/src/index.ts:630 (error-arg)<br>plugins/dm-dvp/src/reconciliation.ts:277 (error-arg) |
| `KNOWLEDGE_REF_SCENARIO_MISMATCH` | 否 |  |  | plugins/dm-dvp/src/index.ts:636 (error-arg) |
| `KNOWLEDGE_REQUEST_DIGEST_MISMATCH` | 否 |  |  | packages/platform-knowledge/src/validation.ts:320 (error-arg) |
| `KNOWLEDGE_REQUEST_TARGET_MISMATCH` | 否 |  |  | packages/platform-knowledge/src/validation.ts:318 (error-arg) |
| `KNOWLEDGE_REVALIDATION_NOT_ALLOWED` | 否 |  |  | packages/platform-knowledge/src/feedback-ledger.ts:121 (error-arg)<br>packages/platform-knowledge/src/feedback-ledger.ts:188 (error-arg) |
| `KNOWLEDGE_REVALIDATION_NOT_FOUND` | 否 |  |  | packages/platform-knowledge/src/feedback-ledger.ts:192 (error-arg) |
| `KNOWLEDGE_REVALIDATION_NOT_OPEN` | 否 |  |  | packages/platform-knowledge/src/store.ts:2547 (error-arg) |
| `KNOWLEDGE_REVALIDATION_NOTE_INVALID` | 否 |  |  | packages/platform-knowledge/src/feedback-ledger.ts:126 (error-arg)<br>packages/platform-knowledge/src/feedback-ledger.ts:128 (error-arg) |
| `KNOWLEDGE_REVALIDATION_REASON_INVALID` | 否 |  |  | packages/platform-knowledge/src/feedback-ledger.ts:124 (error-arg) |
| `KNOWLEDGE_REVIEW_EVIDENCE_REQUIRED` | 否 |  |  | packages/platform-knowledge/src/review.ts:244 (error-arg) |
| `KNOWLEDGE_REVIEW_REVISION_CONFLICT` | 否 |  |  | packages/platform-knowledge/src/review.ts:230 (error-arg) |
| `KNOWLEDGE_REVIEW_REVISION_INVALID` | 否 |  |  | packages/platform-knowledge/src/review.ts:225 (error-arg) |
| `KNOWLEDGE_REVIEW_SCOPE_REQUIRED` | 否 |  |  | packages/platform-knowledge/src/cordis.ts:523 (error-arg) |
| `KNOWLEDGE_REVIEW_STATE_INVALID` | 否 |  |  | packages/platform-knowledge/src/review.ts:232 (error-arg) |
| `KNOWLEDGE_REVISION_INVALID` | 否 |  |  | packages/platform-knowledge/src/feedback-ledger.ts:103 (error-arg)<br>packages/platform-knowledge/src/service.ts:790 (error-arg)<br>packages/platform-knowledge/src/service.ts:848 (error-arg) |
| `KNOWLEDGE_REVISION_STALE` | 否 |  |  | packages/platform-knowledge/src/pg/store/core-crud.ts:66 (error-arg)<br>packages/platform-knowledge/src/service.ts:3114 (error-arg)<br>packages/platform-knowledge/src/service.ts:3137 (error-arg)<br>packages/platform-knowledge/src/store.ts:2275 (error-arg) |
| `KNOWLEDGE_ROUTE_SCOPE_INVALID` | 否 |  |  | packages/platform-knowledge/src/service.ts:626 (error-arg) |
| `KNOWLEDGE_RUN_BINDING_UNAVAILABLE` | 是 | Run 绑定缺失/损坏（执行端失败关闭） | 404/400 | packages/platform-knowledge/src/service.ts:1588 (error-arg) |
| `KNOWLEDGE_RUN_ID_REQUIRED` | 否 |  |  | plugins/dm-dvp/src/index.ts:526 (error-arg)<br>plugins/dm-dvp/src/index.ts:596 (error-arg)<br>plugins/dm-dvp/src/index.ts:694 (error-arg)<br>plugins/dm-listing/src/index.ts:222 (code-property)<br>plugins/dm-listing/src/index.ts:294 (code-property)<br>plugins/dm-participants/src/index.ts:273 (code-property)<br>plugins/dm-viz/src/index.ts:282 (code-property) |
| `KNOWLEDGE_RUN_RULE_USAGE_INVALID` | 否 |  |  | packages/platform-control/src/service.ts:1106 (error-arg)<br>packages/platform-knowledge/src/service.ts:2912 (error-arg)<br>packages/platform-knowledge/src/service.ts:2914 (error-arg)<br>packages/platform-knowledge/src/service.ts:2920 (error-arg)<br>packages/platform-knowledge/src/service.ts:2928 (error-arg)<br>packages/platform-knowledge/src/service.ts:2931 (error-arg)<br>packages/platform-knowledge/src/service.ts:2934 (error-arg)<br>packages/platform-knowledge/src/service.ts:2936 (error-arg) |
| `KNOWLEDGE_RUN_USAGE_INVALID` | 否 |  |  | packages/platform-knowledge/src/service.ts:2859 (error-arg)<br>packages/platform-knowledge/src/service.ts:2863 (error-arg)<br>packages/platform-knowledge/src/service.ts:2865 (error-arg) |
| `KNOWLEDGE_RUN_USAGE_NOT_ALLOWED` | 否 |  |  | packages/platform-knowledge/src/service.ts:2856 (error-arg)<br>packages/platform-knowledge/src/service.ts:2909 (error-arg) |
| `KNOWLEDGE_SAFE_ABSTRACT_REQUIRED` | 否 |  |  | packages/platform-knowledge/src/personal.ts:14 (error-arg)<br>packages/platform-knowledge/src/service.ts:797 (error-arg)<br>packages/platform-knowledge/src/service.ts:839 (error-arg)<br>packages/platform-knowledge/src/service.ts:913 (error-arg)<br>packages/platform-knowledge/src/service.ts:1093 (error-arg) |
| `KNOWLEDGE_SAFE_CAPTURE_NOT_ALLOWED` | 否 |  |  | packages/platform-knowledge/src/access.ts:10 (error-arg)<br>packages/platform-knowledge/src/http.ts:248 (error-arg) |
| `KNOWLEDGE_SAFE_CATALOGUE_INVALID` | 否 |  |  | packages/platform-knowledge/src/safety.ts:236 (error-arg) |
| `KNOWLEDGE_SAFE_SHAPE_INVALID` | 否 |  |  | packages/platform-control/src/service.ts:2451 (code-property)<br>packages/platform-knowledge/src/cordis.ts:729 (code-property)<br>packages/platform-knowledge/src/cordis.ts:732 (code-property)<br>packages/platform-knowledge/src/http.ts:253 (code-property)<br>packages/platform-knowledge/src/service.ts:321 (code-property)<br>packages/platform-knowledge/src/service.ts:842 (error-arg)<br>packages/platform-knowledge/src/service.ts:1088 (error-arg)<br>plugins/dm-dvp/src/index.ts:76 (error-arg)<br>plugins/dm-dvp/src/index.ts:78 (error-arg)<br>plugins/dm-dvp/src/index.ts:80 (error-arg)<br>plugins/dm-dvp/src/index.ts:82 (error-arg)<br>plugins/dm-dvp/src/index.ts:87 (error-arg)<br>plugins/dm-dvp/src/index.ts:92 (error-arg)<br>plugins/dm-dvp/src/index.ts:94 (error-arg)<br>plugins/dm-dvp/src/index.ts:99 (error-arg)<br>plugins/dm-listing/src/index.ts:65 (error-arg)<br>plugins/dm-listing/src/index.ts:67 (error-arg)<br>plugins/dm-listing/src/index.ts:69 (error-arg)<br>plugins/dm-listing/src/index.ts:73 (error-arg)<br>plugins/dm-participants/src/index.ts:113 (error-arg)<br>plugins/dm-participants/src/index.ts:116 (error-arg)<br>plugins/dm-participants/src/index.ts:119 (error-arg)<br>plugins/dm-participants/src/index.ts:123 (error-arg)<br>plugins/dm-viz/src/index.ts:103 (error-arg)<br>plugins/dm-viz/src/index.ts:106 (error-arg)<br>plugins/dm-viz/src/index.ts:109 (error-arg)<br>plugins/dm-viz/src/index.ts:113 (error-arg) |
| `KNOWLEDGE_SAFETY_REJECTED` | 是 | 拒绝 | 422 | packages/platform-control/src/service.ts:2448 (code-property)<br>packages/platform-knowledge/src/safety.ts:247 (code-property)<br>packages/platform-knowledge/src/service.ts:379 (code-property)<br>packages/platform-knowledge/src/service.ts:382 (code-property)<br>packages/platform-knowledge/src/service.ts:846 (error-arg)<br>packages/platform-knowledge/src/service.ts:1096 (error-arg) |
| `KNOWLEDGE_SAFETY_UNAVAILABLE` | 是 | 卫生闸不可用 | 503 | packages/platform-control/src/service.ts:2452 (code-property)<br>packages/platform-knowledge/src/safety.ts:248 (code-property)<br>packages/platform-knowledge/src/service.ts:354 (code-property)<br>packages/platform-knowledge/src/service.ts:363 (code-property)<br>packages/platform-knowledge/src/service.ts:366 (code-property)<br>packages/platform-knowledge/src/service.ts:371 (code-property)<br>packages/platform-knowledge/src/service.ts:845 (error-arg)<br>packages/platform-knowledge/src/service.ts:1095 (error-arg)<br>packages/platform-knowledge/src/service.ts:1099 (error-arg) |
| `KNOWLEDGE_SCOPE_ESCALATION` | 否 |  |  | packages/platform-control/src/service.ts:2238 (error-arg)<br>packages/platform-control/src/service.ts:2241 (error-arg)<br>packages/platform-knowledge/src/access.ts:12 (error-arg)<br>packages/platform-knowledge/src/http.ts:209 (error-arg)<br>packages/platform-knowledge/src/http.ts:210 (error-arg)<br>packages/platform-knowledge/src/http.ts:420 (error-arg)<br>packages/platform-knowledge/src/http.ts:421 (error-arg)<br>packages/platform-knowledge/src/http.ts:427 (error-arg)<br>packages/platform-knowledge/src/http.ts:457 (error-arg)<br>packages/platform-knowledge/src/http.ts:458 (error-arg)<br>packages/platform-knowledge/src/http.ts:488 (error-arg)<br>packages/platform-knowledge/src/http.ts:502 (error-arg)<br>packages/platform-knowledge/src/service.ts:812 (error-arg)<br>packages/platform-knowledge/src/service.ts:813 (error-arg)<br>packages/platform-knowledge/src/service.ts:1775 (error-arg) |
| `KNOWLEDGE_SCOPE_IN_PLACE_CHANGE_REFUSED` | 否 |  |  | packages/platform-knowledge/src/scope-promotion/promote.ts:167 (error-arg) |
| `KNOWLEDGE_SCOPE_INVALID` | 否 |  |  | packages/platform-knowledge/src/schema.ts:227 (error-arg)<br>packages/platform-knowledge/src/schema.ts:229 (error-arg)<br>packages/platform-knowledge/src/schema.ts:233 (error-arg) |
| `KNOWLEDGE_SCOPE_UNAVAILABLE` | 否 |  |  | packages/platform-control/src/service.ts:2246 (error-arg)<br>packages/platform-knowledge/src/cordis.ts:516 (error-arg)<br>packages/platform-knowledge/src/cordis.ts:809 (error-arg)<br>packages/platform-knowledge/src/service.ts:1780 (error-arg) |
| `KNOWLEDGE_SCOPE_WRITE_FORBIDDEN` | 否 |  |  | packages/platform-knowledge/src/scope-promotion/promote.ts:154 (error-arg) |
| `KNOWLEDGE_SEED_SCOPE_INVALID` | 否 |  |  | packages/platform-knowledge/src/service.ts:1104 (error-arg) |
| `KNOWLEDGE_SEED_VERSION_CHANGED` | 否 |  |  | packages/platform-knowledge/src/pg/store/seeds.ts:14 (error-arg)<br>packages/platform-knowledge/src/store.ts:2803 (error-arg) |
| `KNOWLEDGE_SERVICE_UNAVAILABLE` | 否 |  |  | packages/platform-control/src/http.ts:1129 (error-arg)<br>packages/platform-control/src/service.ts:2286 (error-arg)<br>packages/platform-control/src/service.ts:2641 (error-arg) |
| `KNOWLEDGE_SNAPSHOT_CONTEXT_MISMATCH` | 否 |  |  | packages/platform-knowledge/src/service.ts:1359 (error-arg)<br>packages/platform-knowledge/src/service.ts:1600 (error-arg) |
| `KNOWLEDGE_SNAPSHOT_IMMUTABLE` | 否 |  |  | packages/platform-knowledge/src/pg/store/core-crud.ts:125 (error-arg)<br>packages/platform-knowledge/src/store.ts:2827 (error-arg) |
| `KNOWLEDGE_SNAPSHOT_INVALID` | 否 |  |  | packages/platform-knowledge/src/cordis.ts:790 (error-arg)<br>packages/platform-knowledge/src/service.ts:1349 (error-arg)<br>packages/platform-knowledge/src/service.ts:1350 (error-arg) |
| `KNOWLEDGE_SNAPSHOT_NOT_FOUND` | 否 |  |  | packages/platform-knowledge/src/pg/store/snapshots.ts:18 (error-arg)<br>packages/platform-knowledge/src/store.ts:2846 (error-arg) |
| `KNOWLEDGE_SNAPSHOT_UNAVAILABLE` | 否 |  |  | packages/platform-knowledge/src/service.ts:3222 (error-arg) |
| `KNOWLEDGE_SOURCE_CASE_REQUIRED` | 否 |  |  | packages/platform-knowledge/src/service.ts:337 (error-arg) |
| `KNOWLEDGE_SOURCE_INPUT_INVALID` | 否 |  |  | packages/platform-knowledge/src/http.ts:578 (error-arg)<br>packages/platform-knowledge/src/service.ts:661 (error-arg) |
| `KNOWLEDGE_SOURCE_LINK_INVALID` | 否 |  |  | packages/platform-knowledge/src/service.ts:650 (error-arg)<br>packages/platform-knowledge/src/service.ts:651 (error-arg) |
| `KNOWLEDGE_SOURCE_LINK_TARGET_UNKNOWN` | 否 |  |  | packages/platform-knowledge/src/service.ts:652 (error-arg) |
| `KNOWLEDGE_SOURCE_NOT_ALLOWED` | 否 |  |  | packages/platform-knowledge/src/http.ts:565 (error-arg) |
| `KNOWLEDGE_SOURCE_STORE_UNSUPPORTED` | 否 |  |  | packages/platform-knowledge/src/service.ts:665 (error-arg) |
| `KNOWLEDGE_STATE_INVALID` | 否 |  |  | packages/platform-knowledge/src/service.ts:1184 (error-arg)<br>packages/platform-knowledge/src/service.ts:1384 (error-arg) |
| `KNOWLEDGE_STORE_IDENTITY_MISMATCH` | 否 |  |  | packages/platform-knowledge/src/store.ts:704 (error-arg) |
| `KNOWLEDGE_STORE_OWNERSHIP_INVALID` | 否 |  |  | packages/platform-control/src/knowledge-ownership.ts:58 (error-arg)<br>packages/platform-control/src/knowledge-ownership.ts:61 (error-arg)<br>packages/platform-control/src/knowledge-ownership.ts:64 (error-arg) |
| `KNOWLEDGE_STORE_PATH_INVALID` | 否 |  |  | packages/platform-knowledge/src/store.ts:694 (error-arg) |
| `KNOWLEDGE_SUPERSEDE_INVALID` | 否 |  |  | packages/platform-knowledge/src/service.ts:3111 (error-arg) |
| `KNOWLEDGE_SUPERSEDE_TARGET_NOT_ACTIVE` | 否 |  |  | packages/platform-knowledge/src/service.ts:3116 (error-arg) |
| `KNOWLEDGE_TARGET_REQUIRED` | 否 |  |  | packages/platform-control/src/backup-pg.ts:420 (error-arg)<br>packages/platform-control/src/backup.ts:508 (error-arg) |
| `KNOWLEDGE_TAXONOMY_NOT_ALLOWED` | 否 |  |  | packages/platform-knowledge/src/http.ts:665 (error-arg)<br>packages/platform-knowledge/src/service.ts:1019 (error-arg) |
| `KNOWLEDGE_TAXONOMY_TERM_INVALID` | 否 |  |  | packages/platform-knowledge/src/http.ts:666 (error-arg) |
| `KNOWLEDGE_TAXONOMY_TERM_MISSING` | 否 |  |  | packages/platform-knowledge/src/service.ts:1024 (error-arg) |
| `KNOWLEDGE_TENANT_AMBIGUOUS` | 否 |  |  | packages/platform-knowledge/src/store.ts:2358 (error-arg) |
| `KNOWLEDGE_TENANT_CONFLICT` | 否 |  |  | packages/platform-knowledge/src/pg/store/core-crud.ts:65 (error-arg)<br>packages/platform-knowledge/src/store.ts:2274 (error-arg) |
| `KNOWLEDGE_TEXT_INVALID` | 否 |  |  | packages/platform-knowledge/src/schema.ts:243 (error-arg) |
| `KNOWLEDGE_TRANSITION_INVALID` | 否 |  |  | packages/platform-knowledge/src/service.ts:3132 (error-arg) |
| `KNOWLEDGE_TRIAGE_INPUT_INVALID` | 否 |  |  | packages/platform-knowledge/src/http.ts:605 (error-arg) |
| `KNOWLEDGE_TRIAGE_NOT_ALLOWED` | 否 |  |  | packages/platform-knowledge/src/http.ts:587 (error-arg) |
| `KNOWLEDGE_VALIDATION_FORBIDDEN` | 否 |  |  | packages/platform-knowledge/src/http.ts:523 (error-arg)<br>packages/platform-knowledge/src/http.ts:533 (error-arg)<br>packages/platform-knowledge/src/http.ts:539 (error-arg)<br>packages/platform-knowledge/src/http.ts:550 (error-arg)<br>packages/platform-knowledge/src/service.ts:806 (error-arg)<br>packages/platform-knowledge/src/service.ts:2387 (error-arg) |
| `KNOWLEDGE_VALIDATOR_ALREADY_REGISTERED` | 否 |  |  | packages/platform-knowledge/src/service.ts:515 (error-arg)<br>packages/platform-knowledge/src/service.ts:683 (error-arg) |
| `KNOWLEDGE_VALIDATOR_CHANGED` | 否 |  |  | packages/platform-knowledge/src/validation.ts:323 (error-arg)<br>packages/platform-knowledge/src/validation.ts:691 (error-arg) |
| `KNOWLEDGE_VALIDATOR_NOT_REGISTERED` | 否 |  |  | packages/platform-knowledge/src/validation-task.ts:139 (error-arg)<br>packages/platform-knowledge/src/validation.ts:138 (error-arg)<br>packages/platform-knowledge/src/validation.ts:274 (error-arg)<br>packages/platform-knowledge/src/validation.ts:316 (error-arg)<br>packages/platform-knowledge/src/validation.ts:477 (error-arg)<br>packages/platform-knowledge/src/validation.ts:689 (error-arg) |
| `KNOWLEDGE_VALIDATOR_TARGET_MISMATCH` | 否 |  |  | packages/platform-knowledge/src/validation.ts:139 (error-arg)<br>packages/platform-knowledge/src/validation.ts:275 (error-arg)<br>packages/platform-knowledge/src/validation.ts:478 (error-arg) |
| `KNOWLEDGE_VALIDATOR_TARGET_REQUIRED` | 否 |  |  | packages/platform-knowledge/src/service.ts:518 (error-arg) |
| `KNOWLEDGE_VARIANT_REQUIRES_NEW_ID` | 否 |  |  | packages/platform-knowledge/src/store.ts:2284 (error-arg) |
| `KNOWLEDGE_VERSION_STALE` | 否 |  |  | plugins/dm-listing/src/service.ts:37 (error-arg) |
| `KNOWLEDGE_VIEWER_KIND_INVALID` | 否 |  |  | packages/platform-knowledge/src/service.ts:215 (error-arg) |
| `KNOWLEDGE_WATERMARK_INVALID` | 否 |  |  | packages/platform-knowledge/src/revocation/watermark.ts:80 (error-arg)<br>packages/platform-knowledge/src/service.ts:808 (error-arg)<br>packages/platform-knowledge/src/service.ts:809 (error-arg)<br>packages/platform-knowledge/src/service.ts:810 (error-arg) |
| `KNOWLEDGE_WITHDRAWN` | 否 |  |  | packages/platform-control/src/fault/fault-catalog.ts:102 (code-property)<br>packages/platform-knowledge/src/lens/validation-lens.ts:96 (code-property) |
| `LAUNCH_ATTEMPT_NOT_FOUND` | 否 |  |  | packages/platform-control/src/pg/store/misc-crud.ts:593 (error-arg)<br>packages/platform-control/src/store.ts:1888 (error-arg) |
| `LAUNCH_LEASE_EXPIRED` | 否 |  |  | packages/platform-control/src/service.ts:9112 (run-failure-reason) |
| `LAUNCH_PERMIT_ALREADY_CONSUMED` | 否 |  |  | packages/platform-runtime/src/credential/launch-permit.ts:82 (code-property) |
| `LAUNCH_PERMIT_ALREADY_GRANTED` | 否 |  |  | packages/platform-runtime/src/credential/launch-permit.ts:61 (error-arg) |
| `LAUNCH_PERMIT_EPOCH_STALE` | 否 |  |  | packages/platform-runtime/src/credential/launch-permit.ts:75 (code-property) |
| `LAUNCH_PERMIT_INVALID` | 否 |  |  | packages/platform-runtime/src/credential/launch-permit.ts:43 (error-arg)<br>packages/platform-runtime/src/credential/launch-permit.ts:46 (error-arg) |
| `LAUNCH_PERMIT_NOT_FOUND` | 否 |  |  | packages/platform-runtime/src/credential/launch-permit.ts:80 (code-property)<br>packages/platform-runtime/src/credential/launch-permit.ts:94 (error-arg) |
| `LAUNCH_PERMIT_REVOKED` | 否 |  |  | packages/platform-runtime/src/credential/launch-permit.ts:81 (code-property) |
| `LAYOUT_COLUMNS_INVALID` | 否 |  |  | packages/platform-viz/src/spec.ts:289 (code-property) |
| `LAYOUT_INVALID` | 否 |  |  | packages/platform-viz/src/spec.ts:286 (code-property)<br>packages/platform-viz/src/spec.ts:330 (error-arg) |
| `LAYOUT_ITEM_KEY_DUPLICATE` | 否 |  |  | packages/platform-viz/src/spec.ts:296 (code-property) |
| `LAYOUT_ITEM_KEY_INVALID` | 否 |  |  | packages/platform-viz/src/spec.ts:295 (code-property) |
| `LAYOUT_ITEM_KIND_INVALID` | 否 |  |  | packages/platform-viz/src/spec.ts:288 (code-property) |
| `LAYOUT_ITEM_OUT_OF_GRID` | 否 |  |  | packages/platform-viz/src/spec.ts:303 (code-property) |
| `LAYOUT_ITEM_RECT_INVALID` | 否 |  |  | packages/platform-viz/src/spec.ts:300 (code-property)<br>packages/platform-viz/src/spec.ts:302 (code-property) |
| `LAYOUT_ORPHAN_SPEC` | 否 |  |  | packages/platform-viz/src/spec.ts:304 (code-property) |
| `LAYOUT_OVERLAP` | 否 |  |  | packages/platform-viz/src/spec.ts:309 (code-property) |
| `LAYOUT_PAGE_ID_INVALID` | 否 |  |  | packages/platform-viz/src/spec.ts:287 (code-property) |
| `LAYOUT_ROWHEIGHT_INVALID` | 否 |  |  | packages/platform-viz/src/spec.ts:290 (code-property) |
| `LEARNING_BUDGET_INVALID` | 否 |  |  | packages/platform-knowledge/src/learning/learning-budget-schema.ts:71 (error-arg)<br>packages/platform-knowledge/src/learning/learning-budget-schema.ts:72 (error-arg)<br>packages/platform-knowledge/src/learning/learning-budget-schema.ts:75 (error-arg)<br>packages/platform-knowledge/src/pg/store/usage-facts.ts:120 (error-arg)<br>packages/platform-knowledge/src/pg/store/usage-facts.ts:121 (error-arg)<br>packages/platform-knowledge/src/pg/store/usage-facts.ts:124 (error-arg)<br>packages/platform-knowledge/src/service.ts:284 (error-arg) |
| `LEARNING_BUDGET_NOT_FOUND` | 否 |  |  | packages/platform-knowledge/src/learning/learning-budget-schema.ts:82 (error-arg)<br>packages/platform-knowledge/src/pg/store/usage-facts.ts:132 (error-arg) |
| `LEARNING_CASE_ALREADY_PROPOSED` | 否 |  |  | packages/platform-knowledge/src/learning-cases.ts:94 (error-arg)<br>packages/platform-knowledge/src/service.ts:352 (error-arg)<br>packages/platform-knowledge/src/service.ts:395 (error-arg) |
| `LEARNING_CASE_INVALID` | 否 |  |  | packages/platform-knowledge/src/learning-cases.ts:45 (error-arg) |
| `LEARNING_CASE_NOT_FOUND` | 否 |  |  | packages/platform-knowledge/src/learning-cases.ts:27 (error-arg)<br>packages/platform-knowledge/src/pg/store/learning.ts:42 (error-arg)<br>packages/platform-knowledge/src/store.ts:3322 (error-arg) |
| `LEARNING_CASE_SOURCE_INVALID` | 否 |  |  | packages/platform-knowledge/src/learning.ts:53 (error-arg)<br>packages/platform-knowledge/src/learning.ts:63 (error-arg)<br>packages/platform-knowledge/src/learning.ts:67 (error-arg)<br>packages/platform-knowledge/src/learning.ts:69 (error-arg) |
| `LEARNING_CONTRIBUTION_NOT_CONFIRMED` | 否 |  |  | packages/platform-knowledge/src/learning-cases.ts:122 (error-arg) |
| `LEARNING_DISABLED` | 是 | 学习停用（NO_OUTPUT 终态） | 200（终态体） | packages/platform-control/src/service.ts:2461 (code-property)<br>packages/platform-knowledge/src/service.ts:2664 (error-arg)<br>packages/platform-knowledge/src/service.ts:2668 (error-arg) |
| `LEARNING_DISPOSITION_INVALID` | 否 |  |  | packages/platform-knowledge/src/cordis.ts:896 (error-arg)<br>packages/platform-knowledge/src/learning-cases.ts:95 (error-arg)<br>packages/platform-knowledge/src/learning-cases.ts:97 (error-arg) |
| `LEARNING_FLAG_CODE_INVALID` | 否 |  |  | packages/platform-knowledge/src/feedback.ts:85 (error-arg) |
| `LEARNING_FLAG_PRINCIPAL_INVALID` | 否 |  |  | packages/platform-knowledge/src/service.ts:2607 (error-arg)<br>packages/platform-knowledge/src/service.ts:2627 (error-arg) |
| `LEARNING_FLAG_TENANT_REQUIRED` | 否 |  |  | packages/platform-knowledge/src/service.ts:2617 (error-arg) |
| `LEARNING_FLAG_VALUE_INVALID` | 否 |  |  | packages/platform-knowledge/src/service.ts:2608 (error-arg)<br>packages/platform-knowledge/src/service.ts:2628 (error-arg) |
| `LEARNING_PROPOSAL_CONFLICT` | 否 |  |  | packages/platform-knowledge/src/learning-cases.ts:140 (error-arg) |
| `LEARNING_PROPOSAL_PROJECT_LEAK` | 否 |  |  | packages/platform-knowledge/src/learning-cases.ts:127 (error-arg) |
| `LEARNING_SCOPE_ESCALATION_NOT_ALLOWED` | 否 |  |  | packages/platform-knowledge/src/learning-cases.ts:128 (error-arg) |
| `LEARNING_SIGNAL_INVALID` | 否 |  |  | packages/platform-knowledge/src/learning/learning-signal-dispatch.ts:99 (error-arg) |
| `LEARNING_SIGNAL_KIND_INVALID` | 否 |  |  | packages/platform-knowledge/src/learning/learning-signal-dispatch.ts:92 (error-arg) |
| `LEARNING_STATE_OVERRIDE_NOT_ALLOWED` | 否 |  |  | packages/platform-knowledge/src/learning-cases.ts:126 (error-arg) |
| `LEASE_NOT_AVAILABLE` | 是 | 租约不可得 | 409 | packages/platform-control/src/service.ts:10986 (error-arg) |
| `LEDGER_NOT_FOUND` | 否 |  |  | packages/platform-control/src/service.ts:10866 (error-arg)<br>packages/platform-control/src/service.ts:10889 (error-arg)<br>packages/platform-control/src/service.ts:11058 (error-arg) |
| `LEDGER_PROJECT_UNRESOLVED` | 否 |  |  | packages/platform-control/src/service.ts:10823 (error-arg) |
| `LEDGER_REVISION_CONFLICT` | 是 | 修订冲突 | 409 | packages/platform-control/src/service.ts:10875 (error-arg)<br>packages/platform-control/src/service.ts:10902 (error-arg) |
| `LEDGER_RUN_NOT_TERMINAL` | 否 |  |  | packages/platform-control/src/service.ts:10819 (error-arg) |
| `LEDGER_SCOPE_ACCESS_DENIED` | 否 |  |  | packages/platform-control/src/service.ts:10826 (error-arg) |
| `LEDGER_SELF_APPROVAL_ACCESS_DENIED` | 否 |  |  | packages/platform-control/src/service.ts:10895 (error-arg) |
| `LEDGER_STATE_CONFLICT` | 否 |  |  | packages/platform-control/src/service.ts:10868 (error-arg)<br>packages/platform-control/src/service.ts:10891 (error-arg) |
| `LISTING_COMPARISON_SEED_MISSING` | 否 |  |  | plugins/dm-listing/src/knowledge-validators.ts:97 (error-arg) |
| `LISTING_INTAKE_SEED_MISSING` | 否 |  |  | plugins/dm-listing/src/knowledge-validators.ts:32 (error-arg) |
| `LISTING_OPERATION_CANCELLED` | 否 |  |  | plugins/dm-listing/src/index.ts:174 (error-arg) |
| `LIVE_AGENT_REQUIRED` | 否 |  |  | packages/platform-control/src/cordis.ts:54 (error-arg)<br>plugins/dm-listing/src/index.ts:124 (error-arg)<br>plugins/dm-participants/src/index.ts:148 (error-arg)<br>plugins/dm-participants/src/index.ts:158 (error-arg)<br>plugins/dm-viz/src/index.ts:138 (error-arg)<br>plugins/dm-viz/src/index.ts:148 (error-arg) |
| `LOCAL_IDENTITY_FALLBACK_REJECTED` | 否 |  |  | packages/platform-identity/src/enterprise/assertion.ts:83 (code-property) |
| `MANIFEST_INVALID` | 否 |  |  | packages/platform-control/src/delivery/versioned-delivery-adapter.ts:109 (code-property) |
| `MEMBERSHIP_CHANNEL_INVALID` | 否 |  |  | packages/platform-control/src/identity/tenant-channel.ts:127 (error-arg)<br>packages/platform-control/src/identity/tenant-channel.ts:141 (error-arg)<br>packages/platform-control/src/identity/tenant-channel.ts:144 (error-arg) |
| `METHOD_TOPIC_UNKNOWN` | 否 |  |  | plugins/dm-listing/src/scenario-methods.ts:10 (error-arg) |
| `MISSING_ARTIFACT` | 否 |  |  | plugins/dm-dvp/src/reconciliation.ts:300 (code-property) |
| `MISSING_EVIDENCE` | 否 |  |  | plugins/dm-dvp/src/reconciliation.ts:299 (code-property) |
| `MISSING_KNOWLEDGE` | 否 |  |  | packages/platform-control/src/fault/fault-catalog.ts:100 (code-property)<br>plugins/dm-dvp/src/reconciliation.ts:60 (code-property)<br>plugins/dm-dvp/src/reconciliation.ts:298 (code-property) |
| `MODEL_APPROVAL_EXPIRED` | 否 |  |  | packages/platform-control/src/fault/fault-catalog.ts:73 (code-property)<br>packages/platform-control/src/service.ts:3606 (error-arg) |
| `MODEL_APPROVAL_INVALID` | 否 |  |  | packages/platform-control/src/service.ts:3525 (error-arg)<br>packages/platform-control/src/service.ts:3528 (error-arg)<br>packages/platform-control/src/service.ts:3532 (error-arg)<br>packages/platform-control/src/service.ts:3536 (error-arg)<br>packages/platform-control/src/service.ts:3570 (error-arg) |
| `MODEL_APPROVAL_NOT_FOUND` | 否 |  |  | packages/platform-control/src/service.ts:3567 (error-arg) |
| `MODEL_APPROVAL_REQUIRED` | 否 |  |  | packages/platform-control/src/service.ts:3603 (error-arg) |
| `MODEL_APPROVAL_SELECTION_UNKNOWN` | 否 |  |  | packages/platform-control/src/service.ts:3541 (error-arg) |
| `MODEL_CATALOG_INVALID` | 否 |  |  | packages/platform-control/src/models.ts:103 (error-arg)<br>packages/platform-control/src/models.ts:117 (error-arg) |
| `MODEL_CATALOG_RUNTIME_MISMATCH` | 否 |  |  | packages/platform-control/src/service.ts:7738 (error-arg)<br>packages/platform-control/src/service.ts:8755 (error-arg)<br>packages/platform-control/src/service.ts:9393 (error-arg) |
| `MODEL_CATALOG_UNAVAILABLE` | 否 |  |  | packages/platform-control/src/service.ts:3539 (error-arg)<br>packages/platform-control/src/service.ts:7380 (error-arg)<br>packages/platform-control/src/service.ts:7405 (error-arg)<br>packages/platform-control/src/service.ts:7455 (error-arg)<br>packages/platform-control/src/service.ts:7736 (error-arg)<br>packages/platform-control/src/service.ts:8753 (error-arg)<br>packages/platform-control/src/service.ts:9391 (error-arg) |
| `MODEL_CONTRACT_INVALID` | 否 |  |  | packages/platform-runtime/src/failure/finish-reasons.ts:34 (code-property) |
| `MODEL_DEFAULT_GENERATION_STALE` | 否 |  |  | packages/platform-control/src/service.ts:7410 (error-arg) |
| `MODEL_EMPTY_REPLY` | 否 |  |  | packages/platform-control/src/fault/fault-catalog.ts:82 (code-property)<br>packages/platform-runtime/src/failure/finish-reasons.ts:31 (code-property) |
| `MODEL_FINISH_UNRECOGNIZED` | 否 |  |  | packages/platform-runtime/src/failure/finish-reasons.ts:45 (code-property) |
| `MODEL_GATEWAY_UNAVAILABLE` | 否 |  |  | packages/platform-control/src/fault/fault-catalog.ts:88 (code-property)<br>packages/platform-control/src/service.ts:10138 (code-property)<br>packages/platform-control/src/service.ts:10144 (run-failure-reason)<br>packages/platform-runtime/src/failure/gateway-failure.ts:18 (code-property)<br>packages/platform-runtime/src/failure/gateway-failure.ts:36 (code-property) |
| `MODEL_HEALTH_INVALID` | 否 |  |  | packages/platform-control/src/service.ts:7443 (error-arg)<br>packages/platform-control/src/service.ts:7446 (error-arg)<br>packages/platform-control/src/service.ts:7449 (error-arg)<br>packages/platform-control/src/service.ts:7452 (error-arg) |
| `MODEL_HEALTH_UNAVAILABLE` | 否 |  |  | packages/platform-control/src/service.ts:7487 (error-arg) |
| `MODEL_OPTION_UNAVAILABLE` | 否 |  |  | packages/platform-control/src/models.ts:322 (error-arg)<br>packages/platform-control/src/models.ts:327 (error-arg) |
| `MODEL_OUTPUT_TRUNCATED` | 否 |  |  | packages/platform-runtime/src/failure/finish-reasons.ts:40 (code-property) |
| `MODEL_PREFERENCE_UNAVAILABLE` | 否 |  |  | packages/platform-control/src/service.ts:9401 (error-arg) |
| `MODEL_REVIEW_FAMILY_UNKNOWN` | 否 |  |  | packages/platform-control/src/model/role-model-routing.ts:47 (error-arg) |
| `MODEL_ROUTE_CHANGED` | 否 |  |  | packages/platform-control/src/models.ts:366 (error-arg) |
| `MODEL_ROUTE_INVALID` | 是 | 角色级模型路由缺角色/模型/模型族字段（MDL-02） | 400 | packages/platform-control/src/service.ts:7075 (error-arg) |
| `MODEL_ROUTE_UNCONFIGURED` | 否 |  |  | packages/platform-control/src/model/role-model-routing.ts:39 (error-arg) |
| `MODEL_SELECTION_REQUIRED` | 否 |  |  | packages/platform-control/src/service.ts:6225 (error-arg)<br>packages/platform-control/src/service.ts:9388 (error-arg) |
| `MODEL_SELECTION_UNAVAILABLE` | 否 |  |  | packages/platform-control/src/models.ts:305 (error-arg) |
| `MODEL_SELECTION_UNKNOWN` | 否 |  |  | packages/platform-control/src/http.ts:969 (error-arg)<br>packages/platform-control/src/http.ts:977 (error-arg)<br>packages/platform-control/src/models.ts:303 (error-arg)<br>packages/platform-control/src/policy.ts:347 (error-arg)<br>packages/platform-control/src/service.ts:7336 (error-arg)<br>packages/platform-control/src/service.ts:7457 (error-arg)<br>packages/platform-control/src/service.ts:9372 (error-arg) |
| `MODEL_TURN_ERROR` | 否 |  |  | packages/platform-runtime/src/failure/finish-reasons.ts:43 (code-property) |
| `MULTI_STEP_MODE_DISABLED` | 否 |  |  | packages/platform-control/src/autonomy/decision-policy.ts:225 (code-property) |
| `NETWORK_PARTITION_UNCONFIRMED` | 否 |  |  | packages/platform-control/src/fault/fault-catalog.ts:111 (code-property) |
| `NO_COMPARISON` | 否 |  |  | plugins/dm-dvp/src/firewhen.ts:221 (code-property) |
| `NO_PROGRESS_IDENTICAL_CALLS` | 否 |  |  | packages/platform-control/src/service.ts:9530 (run-failure-reason) |
| `NO_QUALIFIED_ROUTE` | 否 |  |  | packages/platform-control/src/autonomy/decision-package-flow.ts:282 (error-arg)<br>packages/platform-runtime/src/decision/decision-routing.ts:26 (code-property)<br>packages/platform-runtime/src/decision/decision-routing.ts:43 (code-property)<br>packages/platform-runtime/src/decision/decision-routing.ts:51 (code-property) |
| `NOT_A_DIRECTORY` | 否 |  |  | plugins/dm-dvp/src/inputs.ts:137 (error-arg) |
| `NOT_STRUCTURED` | 否 |  |  | plugins/dm-dvp/src/firewhen.ts:226 (code-property) |
| `OPERATION_NOT_AUTHORIZED` | 否 |  |  | packages/platform-identity/src/enterprise/operation-authorization.ts:29 (error-arg)<br>packages/platform-identity/src/enterprise/operation-authorization.ts:33 (error-arg) |
| `OPERATOR_R_CONFIG_REQUIRED` | 否 |  |  | plugins/dm-listing/src/datasets.ts:14 (error-arg)<br>plugins/dm-listing/src/index.ts:689 (error-arg) |
| `OPTIONS_EMPTY` | 否 |  |  | packages/platform-runtime/src/decision/decision-package.ts:127 (error-arg) |
| `ORCHESTRATION_PLAN_INVALID` | 否 |  |  | packages/platform-control/src/fault/fault-catalog.ts:98 (code-property)<br>packages/platform-runtime/src/orchestration/plan-schema.ts:65 (error-arg) |
| `ORCHESTRATION_PLAN_NOT_FOUND` | 否 |  |  | packages/platform-control/src/api-data/plan-data-service.ts:93 (error-arg)<br>packages/platform-control/src/service.ts:7027 (error-arg)<br>packages/platform-control/src/service.ts:7029 (error-arg) |
| `ORCHESTRATION_PLAN_REPAIR_REQUIRED` | 是 | 计划未过派发前校验，须按问题清单重出（ORC-12，前两次为可修复拒绝） | 422 | packages/platform-control/src/formation-executor/formation-service.ts:299 (error-arg) |
| `OUTPUT_ARTIFACT_CHANGED` | 否 |  |  | plugins/dm-listing/src/service.ts:265 (error-arg)<br>plugins/dm-listing/src/service.ts:276 (error-arg) |
| `OUTPUT_COLUMNS_INVALID` | 否 |  |  | plugins/dm-listing/src/artifacts.ts:84 (error-arg) |
| `OUTPUT_CONTRACT_STALE` | 否 |  |  | plugins/dm-listing/src/service.ts:273 (error-arg) |
| `OUTPUT_CSV_INVALID` | 否 |  |  | plugins/dm-listing/src/checker.ts:21 (error-arg)<br>plugins/dm-listing/src/checker.ts:24 (error-arg)<br>plugins/dm-listing/src/checker.ts:26 (error-arg) |
| `OUTPUT_DIRECTORY_NOT_FOUND` | 否 |  |  | plugins/dm-dvp/src/write.ts:555 (error-arg) |
| `OUTPUT_LIMIT` | 否 |  |  | plugins/dm-listing/src/checker.ts:22 (error-arg) |
| `OUTPUT_NOT_XLSX` | 否 |  |  | plugins/dm-dvp/src/write.ts:551 (error-arg) |
| `OUTPUT_RDS_CONTRACT_FAILED` | 否 |  |  | plugins/dm-listing/src/artifacts.ts:71 (error-arg) |
| `OUTPUT_RDS_SERIALIZATION` | 否 |  |  | plugins/dm-listing/src/artifacts.ts:50 (error-arg) |
| `OUTPUT_RDS_VALUE_MISMATCH` | 否 |  |  | plugins/dm-listing/src/artifacts.ts:105 (error-arg) |
| `OUTPUT_TOO_LARGE` | 否 |  |  | plugins/dm-listing/src/checker.ts:9 (error-arg) |
| `OUTPUT_UNAVAILABLE` | 否 |  |  | plugins/dm-listing/src/runner.ts:166 (code-property) |
| `OUTPUT_XLSX_ACTIVE_CONTENT` | 否 |  |  | packages/platform-workbook/src/index.js:167 (error-arg)<br>packages/platform-workbook/src/index.ts:130 (error-arg) |
| `OUTPUT_XLSX_CELL_REFERENCE` | 否 |  |  | packages/platform-workbook/src/index.js:196 (error-arg)<br>packages/platform-workbook/src/index.ts:152 (error-arg) |
| `OUTPUT_XLSX_CELL_ROW_MISMATCH` | 否 |  |  | packages/platform-workbook/src/index.js:183 (error-arg)<br>packages/platform-workbook/src/index.ts:142 (error-arg) |
| `OUTPUT_XLSX_CELL_TYPE` | 否 |  |  | packages/platform-workbook/src/index.js:222 (error-arg)<br>packages/platform-workbook/src/index.ts:164 (error-arg) |
| `OUTPUT_XLSX_CONTRACT_FAILED` | 否 |  |  | plugins/dm-listing/src/artifacts.ts:94 (error-arg) |
| `OUTPUT_XLSX_EXTERNAL_REFERENCE` | 否 |  |  | packages/platform-workbook/src/index.js:155 (error-arg)<br>packages/platform-workbook/src/index.ts:121 (error-arg) |
| `OUTPUT_XLSX_EXTRA_CELLS` | 否 |  |  | plugins/dm-listing/src/artifacts.ts:97 (error-arg) |
| `OUTPUT_XLSX_FORMULA_OR_STYLE` | 否 |  |  | packages/platform-workbook/src/index.js:190 (error-arg)<br>packages/platform-workbook/src/index.ts:147 (error-arg) |
| `OUTPUT_XLSX_HIDDEN_CONTENT` | 否 |  |  | packages/platform-workbook/src/index.js:163 (error-arg)<br>packages/platform-workbook/src/index.js:169 (error-arg)<br>packages/platform-workbook/src/index.js:172 (error-arg)<br>packages/platform-workbook/src/index.ts:127 (error-arg)<br>packages/platform-workbook/src/index.ts:131 (error-arg)<br>packages/platform-workbook/src/index.ts:133 (error-arg) |
| `OUTPUT_XLSX_MISSING_MISMATCH` | 否 |  |  | plugins/dm-listing/src/artifacts.ts:93 (error-arg) |
| `OUTPUT_XLSX_ROW_REFERENCE` | 否 |  |  | packages/platform-workbook/src/index.js:178 (error-arg)<br>packages/platform-workbook/src/index.ts:138 (error-arg) |
| `OUTPUT_XLSX_SHEET_CONTRACT` | 否 |  |  | packages/platform-workbook/src/index.js:160 (error-arg)<br>packages/platform-workbook/src/index.ts:125 (error-arg) |
| `OUTPUT_XLSX_UNSAFE_TEXT` | 否 |  |  | packages/platform-workbook/src/index.js:224 (error-arg)<br>packages/platform-workbook/src/index.ts:165 (error-arg) |
| `OUTPUT_XLSX_UNSUPPORTED_PART` | 否 |  |  | packages/platform-workbook/src/index.js:151 (error-arg)<br>packages/platform-workbook/src/index.ts:118 (error-arg) |
| `OVERWRITE_NOT_ALLOWED` | 否 |  |  | plugins/dm-dvp/src/write.ts:556 (error-arg) |
| `PAGE_ID_INVALID` | 否 |  |  | plugins/dm-viz/src/index.ts:532 (error-arg)<br>plugins/dm-viz/src/index.ts:637 (error-arg)<br>plugins/dm-viz/src/index.ts:660 (error-arg) |
| `PAGE_INVALID` | 否 |  |  | packages/platform-control/src/http.ts:346 (error-arg) |
| `PAGE_WINDOW_INVALID` | 否 |  |  | plugins/dm-dvp/src/protocol.ts:483 (error-arg) |
| `PAGING_OFFSET_INVALID` | 否 |  |  | plugins/dm-dvp/src/parse.ts:412 (error-arg) |
| `PAGING_SECTION_INVALID` | 否 |  |  | plugins/dm-dvp/src/parse.ts:415 (error-arg) |
| `PAGING_SECTION_REQUIRED` | 否 |  |  | plugins/dm-dvp/src/parse.ts:413 (error-arg) |
| `PARTICIPANT_COLUMN_MISSING` | 否 |  |  | plugins/dm-participants/src/data.ts:146 (error-arg) |
| `PARTICIPANT_ID_DUPLICATE` | 否 |  |  | plugins/dm-participants/src/data.ts:142 (error-arg) |
| `PARTICIPANT_ROW_INVALID` | 否 |  |  | plugins/dm-participants/src/data.ts:78 (error-arg)<br>plugins/dm-participants/src/data.ts:141 (error-arg)<br>plugins/dm-participants/src/data.ts:151 (error-arg)<br>plugins/dm-participants/src/data.ts:192 (error-arg)<br>plugins/dm-participants/src/data.ts:206 (error-arg)<br>plugins/dm-participants/src/data.ts:210 (error-arg)<br>plugins/dm-participants/src/data.ts:246 (error-arg)<br>plugins/dm-participants/src/data.ts:271 (error-arg)<br>plugins/dm-participants/src/data.ts:275 (error-arg)<br>plugins/dm-participants/src/data.ts:313 (error-arg)<br>plugins/dm-participants/src/data.ts:331 (error-arg) |
| `PARTICIPANTS_EMPTY` | 否 |  |  | plugins/dm-participants/src/data.ts:136 (error-arg) |
| `PARTICIPANTS_SHEET_REQUIRED` | 否 |  |  | plugins/dm-participants/src/data.ts:135 (error-arg)<br>plugins/dm-participants/src/data.ts:459 (error-arg) |
| `PDF_STRUCTURE_UNREADABLE` | 否 |  |  | plugins/dm-dvp/src/protocol.ts:450 (error-arg)<br>plugins/dm-dvp/src/protocol.ts:451 (error-arg)<br>plugins/dm-dvp/src/protocol.ts:462 (error-arg) |
| `PEER_REVIEW_INPUT_INVALID` | 否 |  |  | packages/platform-control/src/review/peer-review-run.ts:82 (error-arg)<br>packages/platform-control/src/service.ts:7141 (error-arg) |
| `PEER_REVIEW_SELF_ASSIGNED` | 否 |  |  | packages/platform-control/src/review/peer-review-run.ts:86 (error-arg) |
| `PEER_REVIEW_TOOL_FACE_INVALID` | 否 |  |  | packages/platform-control/src/review/peer-review-run.ts:129 (error-arg) |
| `PERSONAL_DRAFT_INVALID` | 否 |  |  | packages/platform-knowledge/src/personal.ts:112 (error-arg)<br>packages/platform-knowledge/src/personal.ts:114 (error-arg)<br>packages/platform-knowledge/src/personal.ts:154 (error-arg)<br>packages/platform-knowledge/src/personal.ts:155 (error-arg) |
| `PERSONAL_DRAFT_NOT_FOUND` | 否 |  |  | packages/platform-knowledge/src/personal.ts:151 (error-arg)<br>packages/platform-knowledge/src/store.ts:3238 (error-arg)<br>packages/platform-knowledge/src/store.ts:3256 (error-arg) |
| `PERSONAL_DRAFT_REVISION_INVALID` | 否 |  |  | packages/platform-knowledge/src/personal.ts:145 (error-arg) |
| `PERSONAL_DRAFT_REVISION_STALE` | 否 |  |  | packages/platform-knowledge/src/store.ts:3239 (error-arg) |
| `PG_CONNECTION_STRING_REQUIRED` | 否 |  |  | packages/platform-control/src/pg/pg-store-options.ts:27 (error-arg) |
| `PG_TOOL_NOT_FOUND` | 否 |  |  | packages/platform-control/src/backup-pg.ts:123 (error-arg) |
| `PK_SUBTYPE_REQUIRED` | 否 |  |  | plugins/dm-listing/src/service.ts:49 (error-arg) |
| `PLAN_ARTIFACT_DIGEST_INVALID` | 否 |  |  | packages/platform-runtime/src/plan.ts:103 (error-arg) |
| `PLAN_BUDGET_EXCEEDED` | 否 |  |  | packages/platform-runtime/src/orchestration/plan-validate.ts:53 (code-property) |
| `PLAN_CAPABILITY_MISSING` | 否 |  |  | packages/platform-runtime/src/plan.ts:145 (error-arg) |
| `PLAN_CONTENT_MISMATCH` | 否 |  |  | packages/platform-runtime/src/plan.ts:246 (error-arg) |
| `PLAN_DEPENDENCY_CYCLE` | 否 |  |  | packages/platform-control/src/fault/fault-catalog.ts:97 (code-property)<br>packages/platform-runtime/src/orchestration/plan-validate.ts:115 (code-property)<br>packages/platform-runtime/src/plan.ts:143 (error-arg) |
| `PLAN_DEPTH_INVALID` | 是 | 计划依赖链指向未知步骤或成环，深度不可计算（ORC-06） | 422 | packages/platform-control/src/orchestration/plan-depth.ts:17 (error-arg)<br>packages/platform-control/src/orchestration/plan-depth.ts:19 (error-arg)<br>packages/platform-control/src/orchestration/plan-depth.ts:23 (error-arg) |
| `PLAN_DIGEST_MISMATCH` | 否 |  |  | packages/platform-runtime/src/plan.ts:239 (error-arg)<br>packages/platform-runtime/src/plan.ts:244 (error-arg) |
| `PLAN_IDENTIFIER_INVALID` | 否 |  |  | packages/platform-runtime/src/plan.ts:83 (error-arg) |
| `PLAN_IDENTITY_INVALID` | 否 |  |  | packages/platform-runtime/src/plan.ts:113 (error-arg)<br>packages/platform-runtime/src/plan.ts:119 (error-arg) |
| `PLAN_NON_JSON_VALUE` | 否 |  |  | packages/platform-runtime/src/plan.ts:94 (error-arg) |
| `PLAN_PLUGIN_VERSION_CONFLICT` | 否 |  |  | packages/platform-runtime/src/plan.ts:167 (error-arg) |
| `PLAN_PREDICATE_UNKNOWN` | 否 |  |  | packages/platform-runtime/src/orchestration/plan-validate.ts:123 (code-property) |
| `PLAN_PROVIDER_CONFLICT` | 否 |  |  | packages/platform-runtime/src/plan.ts:135 (error-arg) |
| `PLAN_REQUIRED_PREDICATE_MISSING` | 否 |  |  | packages/platform-runtime/src/orchestration/plan-validate.ts:135 (code-property) |
| `PLAN_ROLE_NOT_ALLOWED` | 否 |  |  | packages/platform-runtime/src/orchestration/plan-validate.ts:41 (code-property)<br>packages/platform-runtime/src/orchestration/plan-validate.ts:43 (code-property) |
| `PLAN_RUNTIME_DIGEST_INVALID` | 否 |  |  | packages/platform-runtime/src/plan.ts:128 (error-arg) |
| `PLAN_SELF_CERTIFYING_CONDITION` | 否 |  |  | packages/platform-runtime/src/orchestration/plan-validate.ts:147 (code-property) |
| `PLAN_UNKNOWN_DEPENDENCY` | 否 |  |  | packages/platform-runtime/src/orchestration/plan-validate.ts:74 (code-property) |
| `PLATFORM_APP_ACCESS_DENIED` | 否 |  |  | packages/platform-control/src/policy.ts:350 (error-arg) |
| `PLATFORM_AUTHORIZATION_DENIED` | 否 |  |  | packages/platform-control/src/backup.ts:654 (error-arg)<br>packages/platform-control/src/policy.ts:345 (error-arg) |
| `PLATFORM_CONFIG_INVALID` | 否 |  |  | packages/platform-control/src/autonomy/post-directory.ts:17 (error-arg)<br>packages/platform-control/src/autonomy/post-directory.ts:22 (error-arg)<br>packages/platform-control/src/autonomy/post-directory.ts:26 (error-arg)<br>packages/platform-control/src/autonomy/project-directory.ts:52 (error-arg)<br>packages/platform-control/src/autonomy/project-directory.ts:57 (error-arg)<br>packages/platform-control/src/autonomy/project-directory.ts:61 (error-arg)<br>packages/platform-control/src/config-autonomy.ts:31 (error-arg)<br>packages/platform-control/src/config-autonomy.ts:36 (error-arg)<br>packages/platform-control/src/config-autonomy.ts:41 (error-arg)<br>packages/platform-control/src/config-autonomy.ts:45 (error-arg)<br>packages/platform-control/src/config-autonomy.ts:49 (error-arg)<br>packages/platform-control/src/config-autonomy.ts:54 (error-arg)<br>packages/platform-control/src/config-autonomy.ts:71 (error-arg)<br>packages/platform-control/src/config-autonomy.ts:76 (error-arg)<br>packages/platform-control/src/config-autonomy.ts:81 (error-arg)<br>packages/platform-control/src/config-autonomy.ts:86 (error-arg)<br>packages/platform-control/src/config-autonomy.ts:100 (error-arg)<br>packages/platform-control/src/config-autonomy.ts:105 (error-arg)<br>packages/platform-control/src/config-autonomy.ts:113 (error-arg)<br>packages/platform-control/src/config.ts:147 (error-arg)<br>packages/platform-control/src/config.ts:152 (error-arg)<br>packages/platform-control/src/config.ts:156 (error-arg)<br>packages/platform-control/src/config.ts:160 (error-arg)<br>packages/platform-control/src/config.ts:169 (error-arg)<br>packages/platform-control/src/config.ts:174 (error-arg)<br>packages/platform-control/src/config.ts:191 (error-arg)<br>packages/platform-control/src/config.ts:223 (error-arg)<br>packages/platform-control/src/config.ts:227 (error-arg)<br>packages/platform-control/src/config.ts:230 (error-arg)<br>packages/platform-control/src/config.ts:233 (error-arg)<br>packages/platform-control/src/config.ts:236 (error-arg)<br>packages/platform-control/src/config.ts:245 (error-arg)<br>packages/platform-control/src/config.ts:254 (error-arg)<br>packages/platform-control/src/config.ts:259 (error-arg)<br>packages/platform-control/src/config.ts:263 (error-arg)<br>packages/platform-control/src/config.ts:266 (error-arg)<br>packages/platform-control/src/config.ts:269 (error-arg)<br>packages/platform-control/src/config.ts:272 (error-arg)<br>packages/platform-control/src/config.ts:278 (error-arg)<br>packages/platform-control/src/config.ts:287 (error-arg)<br>packages/platform-control/src/config.ts:290 (error-arg)<br>packages/platform-control/src/config.ts:293 (error-arg)<br>packages/platform-control/src/config.ts:302 (error-arg)<br>packages/platform-control/src/config.ts:306 (error-arg)<br>packages/platform-control/src/config.ts:311 (error-arg)<br>packages/platform-control/src/config.ts:315 (error-arg)<br>packages/platform-control/src/config.ts:319 (error-arg)<br>packages/platform-control/src/config.ts:323 (error-arg)<br>packages/platform-control/src/config.ts:333 (error-arg)<br>packages/platform-control/src/config.ts:342 (error-arg)<br>packages/platform-control/src/config.ts:348 (error-arg)<br>packages/platform-control/src/config.ts:353 (error-arg)<br>packages/platform-control/src/config.ts:363 (error-arg)<br>packages/platform-control/src/config.ts:369 (error-arg)<br>packages/platform-control/src/config.ts:372 (error-arg)<br>packages/platform-control/src/config.ts:378 (error-arg)<br>packages/platform-control/src/config.ts:382 (error-arg)<br>packages/platform-control/src/config.ts:386 (error-arg)<br>packages/platform-control/src/config.ts:421 (error-arg)<br>packages/platform-control/src/config.ts:426 (error-arg)<br>packages/platform-control/src/config.ts:430 (error-arg)<br>packages/platform-control/src/config.ts:438 (error-arg)<br>packages/platform-control/src/config.ts:448 (error-arg)<br>packages/platform-control/src/config.ts:453 (error-arg)<br>packages/platform-control/src/config.ts:457 (error-arg)<br>packages/platform-control/src/config.ts:468 (error-arg)<br>packages/platform-control/src/config.ts:473 (error-arg)<br>packages/platform-control/src/config.ts:476 (error-arg)<br>packages/platform-control/src/config.ts:487 (error-arg)<br>packages/platform-control/src/config.ts:491 (error-arg)<br>packages/platform-control/src/config.ts:495 (error-arg)<br>packages/platform-control/src/config.ts:501 (error-arg)<br>packages/platform-control/src/config.ts:509 (error-arg)<br>packages/platform-control/src/config.ts:523 (error-arg)<br>packages/platform-control/src/config.ts:540 (error-arg)<br>packages/platform-control/src/config.ts:545 (error-arg)<br>packages/platform-control/src/config.ts:556 (error-arg)<br>packages/platform-control/src/config.ts:567 (error-arg)<br>packages/platform-control/src/config.ts:575 (error-arg)<br>packages/platform-control/src/config.ts:581 (error-arg)<br>packages/platform-control/src/config.ts:586 (error-arg)<br>packages/platform-control/src/config.ts:590 (error-arg)<br>packages/platform-control/src/config.ts:593 (error-arg)<br>packages/platform-control/src/config.ts:596 (error-arg)<br>packages/platform-control/src/config.ts:619 (error-arg)<br>packages/platform-control/src/config.ts:661 (error-arg)<br>packages/platform-control/src/config.ts:666 (error-arg)<br>packages/platform-control/src/config.ts:671 (error-arg)<br>packages/platform-control/src/config.ts:675 (error-arg)<br>packages/platform-control/src/config.ts:680 (error-arg)<br>packages/platform-control/src/config.ts:684 (error-arg)<br>packages/platform-control/src/config.ts:689 (error-arg)<br>packages/platform-control/src/config.ts:694 (error-arg)<br>packages/platform-control/src/config.ts:698 (error-arg)<br>packages/platform-control/src/config.ts:702 (error-arg)<br>packages/platform-control/src/config.ts:706 (error-arg)<br>packages/platform-control/src/config.ts:713 (error-arg)<br>packages/platform-control/src/config.ts:718 (error-arg)<br>packages/platform-control/src/config.ts:723 (error-arg)<br>packages/platform-control/src/config.ts:732 (error-arg)<br>packages/platform-control/src/config.ts:735 (error-arg)<br>packages/platform-control/src/config.ts:743 (error-arg)<br>packages/platform-control/src/config.ts:746 (error-arg)<br>packages/platform-control/src/config.ts:750 (error-arg)<br>packages/platform-control/src/config.ts:759 (error-arg)<br>packages/platform-control/src/config.ts:762 (error-arg)<br>packages/platform-control/src/config.ts:765 (error-arg)<br>packages/platform-control/src/config.ts:769 (error-arg)<br>packages/platform-control/src/config.ts:778 (error-arg)<br>packages/platform-control/src/config.ts:780 (error-arg)<br>packages/platform-control/src/config.ts:796 (error-arg)<br>packages/platform-control/src/config.ts:810 (error-arg)<br>packages/platform-control/src/config.ts:817 (error-arg)<br>packages/platform-control/src/config.ts:822 (error-arg)<br>packages/platform-control/src/config.ts:826 (error-arg)<br>packages/platform-control/src/scenarios/relay-directory.ts:33 (error-arg)<br>packages/platform-control/src/scenarios/relay-directory.ts:38 (error-arg)<br>packages/platform-control/src/scenarios/relay-directory.ts:43 (error-arg)<br>packages/platform-control/src/security/data-security.ts:239 (error-arg)<br>packages/platform-control/src/security/data-security.ts:244 (error-arg)<br>packages/platform-control/src/security/data-security.ts:248 (error-arg) |
| `PLATFORM_IDENTIFIER_INVALID` | 否 |  |  | packages/platform-control/src/registry.ts:55 (error-arg) |
| `PLATFORM_NON_JSON_VALUE` | 否 |  |  | packages/platform-control/src/registry.ts:71 (error-arg)<br>packages/platform-control/src/release-manifest.ts:54 (error-arg) |
| `PLATFORM_OPERATION_FAILED` | 否 |  |  | packages/platform-control/src/cordis.ts:275 (code-property)<br>packages/platform-control/src/fault/fault-catalog.ts:52 (code-property)<br>packages/platform-control/src/http.ts:315 (code-property) |
| `PLATFORM_ORG_ACCESS_DENIED` | 否 |  |  | packages/platform-control/src/identity-access.ts:58 (error-arg)<br>packages/platform-control/src/policy.ts:360 (error-arg) |
| `PLATFORM_POLICY_UNAVAILABLE` | 否 |  |  | packages/platform-control/src/http.ts:696 (error-arg) |
| `PLATFORM_PROJECT_ACCESS_DENIED` | 否 |  |  | packages/platform-control/src/identity-access.ts:65 (error-arg)<br>packages/platform-control/src/identity-access.ts:73 (error-arg)<br>packages/platform-control/src/identity-access.ts:75 (error-arg)<br>packages/platform-control/src/policy.ts:356 (error-arg)<br>packages/platform-control/src/service.ts:5319 (error-arg)<br>packages/platform-control/src/service.ts:6135 (error-arg)<br>packages/platform-control/src/service.ts:11065 (error-arg) |
| `PLATFORM_STORE_IDENTITY_MISMATCH` | 否 |  |  | packages/platform-control/src/schema-ladder.ts:147 (error-arg)<br>packages/platform-control/src/store.ts:1124 (error-arg) |
| `PLATFORM_STORE_PATH_INVALID` | 否 |  |  | packages/platform-control/src/store.ts:1154 (error-arg) |
| `PLUGIN_AUDIENCE_REQUIRED` | 否 |  |  | packages/platform-control/src/autonomy/decision-policy.ts:243 (code-property) |
| `PLUGIN_SHARED_CHANNEL_DISABLED` | 否 |  |  | packages/platform-control/src/autonomy/decision-policy.ts:241 (code-property) |
| `POLICY_DENIED` | 否 |  |  | packages/platform-control/src/backup.ts:644 (code-property) |
| `POST_MAPPING_EXPIRED` | 否 |  |  | packages/platform-identity/src/enterprise/post-mapping.ts:40 (code-property)<br>packages/platform-identity/src/enterprise/post-mapping.ts:88 (code-property) |
| `POST_MAPPING_EXPIRY_MISSING` | 否 |  |  | packages/platform-identity/src/enterprise/post-mapping.ts:54 (error-arg) |
| `POST_MAPPING_HOLDER_INVALID` | 否 |  |  | packages/platform-identity/src/enterprise/post-mapping.ts:71 (error-arg)<br>packages/platform-identity/src/enterprise/post-mapping.ts:75 (error-arg) |
| `POST_MAPPING_NOT_MARKED_TRANSITIONAL` | 否 |  |  | packages/platform-identity/src/enterprise/post-mapping.ts:53 (error-arg) |
| `POST_MAPPING_POST_INVALID` | 否 |  |  | packages/platform-identity/src/enterprise/post-mapping.ts:61 (error-arg) |
| `POST_MAPPING_SHAPE_INVALID` | 否 |  |  | packages/platform-control/src/autonomy/post-directory.ts:42 (error-arg)<br>packages/platform-identity/src/enterprise/post-mapping.ts:51 (error-arg)<br>packages/platform-identity/src/enterprise/post-mapping.ts:55 (error-arg)<br>packages/platform-identity/src/enterprise/post-mapping.ts:56 (error-arg) |
| `POST_TIER_INPUT_INVALID` | 否 |  |  | packages/platform-runtime/src/formation/post-tier.ts:82 (error-arg) |
| `POST_UNKNOWN` | 否 |  |  | packages/platform-identity/src/enterprise/post-mapping.ts:90 (code-property) |
| `PREFERENCE_KEY_UNKNOWN` | 否 |  |  | packages/platform-knowledge/src/preferences.ts:46 (error-arg)<br>packages/platform-knowledge/src/preferences.ts:48 (error-arg) |
| `PREFERENCE_NOT_FOUND` | 否 |  |  | packages/platform-knowledge/src/store.ts:3181 (error-arg) |
| `PREFERENCE_PLUGIN_SCOPE_INVALID` | 否 |  |  | packages/platform-knowledge/src/personal.ts:41 (error-arg)<br>packages/platform-knowledge/src/personal.ts:83 (error-arg) |
| `PREFERENCE_REVISION_INVALID` | 否 |  |  | packages/platform-knowledge/src/personal.ts:45 (error-arg) |
| `PREFERENCE_REVISION_STALE` | 否 |  |  | packages/platform-knowledge/src/store.ts:3143 (error-arg)<br>packages/platform-knowledge/src/store.ts:3144 (error-arg)<br>packages/platform-knowledge/src/store.ts:3159 (error-arg) |
| `PREFERENCE_VALUE_INVALID` | 否 |  |  | packages/platform-knowledge/src/preferences.ts:55 (error-arg)<br>packages/platform-knowledge/src/preferences.ts:58 (error-arg)<br>packages/platform-knowledge/src/preferences.ts:61 (error-arg)<br>packages/platform-knowledge/src/preferences.ts:65 (error-arg) |
| `PROFILE_DOCUMENT_CORRUPT` | 否 |  |  | packages/platform-knowledge/src/pg/store/search.ts:86 (code-property) |
| `PROFILE_REVISION_NOT_FOUND` | 否 |  |  | packages/platform-knowledge/src/pg/store/search.ts:81 (code-property) |
| `PROGRAM_ARTIFACT_CHANGED` | 否 |  |  | plugins/dm-listing/src/service.ts:174 (error-arg)<br>plugins/dm-listing/src/service.ts:251 (error-arg) |
| `PROGRAM_REQUIRED` | 否 |  |  | plugins/dm-listing/src/service.ts:169 (error-arg)<br>plugins/dm-listing/src/service.ts:245 (error-arg) |
| `PROGRAM_REQUIREMENTS_STALE` | 否 |  |  | plugins/dm-listing/src/service.ts:246 (error-arg) |
| `PROGRAM_SIZE_INVALID` | 否 |  |  | plugins/dm-listing/src/service.ts:155 (error-arg) |
| `PROJECT_ACTIVATION_INPUT_INVALID` | 否 |  |  | packages/platform-control/src/project/activation.ts:25 (error-arg)<br>packages/platform-control/src/project/activation.ts:26 (error-arg) |
| `PROJECT_DEPTH_LIMIT` | 否 |  |  | plugins/dm-listing/src/project.ts:20 (error-arg) |
| `PROJECT_DIRECTORY_INVALID` | 否 |  |  | packages/platform-control/src/autonomy/project-directory.ts:46 (error-arg)<br>plugins/dm-listing/src/project.ts:47 (error-arg)<br>plugins/dm-listing/src/project.ts:49 (error-arg)<br>plugins/dm-listing/src/project.ts:51 (error-arg) |
| `PROJECT_FILE_INVALID` | 否 |  |  | plugins/dm-listing/src/project.ts:82 (error-arg) |
| `PROJECT_FILE_LIMIT` | 否 |  |  | plugins/dm-listing/src/project.ts:35 (error-arg)<br>plugins/dm-listing/src/project.ts:42 (error-arg) |
| `PROJECT_INPUT_INVALID` | 否 |  |  | packages/platform-control/src/projects.ts:35 (error-arg) |
| `PROJECT_NOT_FOUND` | 否 |  |  | packages/platform-control/src/projects.ts:87 (error-arg)<br>packages/platform-control/src/service.ts:5043 (error-arg)<br>packages/platform-control/src/service.ts:5094 (error-arg) |
| `PROJECT_PATH_INVALID` | 否 |  |  | plugins/dm-listing/src/project.ts:76 (error-arg) |
| `PROJECT_PATH_OUTSIDE_ROOT` | 否 |  |  | plugins/dm-listing/src/path-boundary.ts:21 (error-arg)<br>plugins/dm-listing/src/path-boundary.ts:23 (error-arg)<br>plugins/dm-listing/src/project.ts:79 (error-arg) |
| `PROJECT_PROFILE_INVALID` | 否 |  |  | packages/platform-control/src/project/profile.ts:94 (error-arg) |
| `PROJECT_PROFILE_SHAPE_INVALID` | 否 |  |  | packages/platform-control/src/api-data/project-profile-input.ts:105 (error-arg)<br>packages/platform-control/src/api-data/project-profile-input.ts:135 (error-arg)<br>packages/platform-control/src/api-data/project-profile-input.ts:137 (error-arg)<br>packages/platform-control/src/api-data/project-profile-input.ts:139 (error-arg) |
| `PROJECT_PROFILE_USAGE_FORBIDDEN` | 否 |  |  | packages/platform-control/src/project/profile.ts:252 (error-arg) |
| `PROJECT_PROFILE_VERSION_EXISTS` | 否 |  |  | packages/platform-control/src/project/profile.ts:344 (error-arg) |
| `PROJECT_PROFILE_VERSION_NOT_FOUND` | 是 | 按中心绑定方案版本时该版本未登记（PRJ-08） | 404 | packages/platform-control/src/project/profile.ts:302 (error-arg) |
| `PROJECT_SIMILARITY_FORBIDDEN` | 否 |  |  | packages/platform-knowledge/src/applicability/profile-guard.ts:18 (code-property) |
| `PROJECTION_CELL_TYPE_UNSUPPORTED` | 否 |  |  | packages/platform-workbook/src/index.js:260 (error-arg)<br>packages/platform-workbook/src/index.ts:188 (error-arg) |
| `PROJECTION_HIDDEN_CONTENT` | 否 |  |  | packages/platform-workbook/src/index.js:242 (error-arg)<br>packages/platform-workbook/src/index.js:256 (error-arg)<br>packages/platform-workbook/src/index.ts:179 (error-arg)<br>packages/platform-workbook/src/index.ts:186 (error-arg) |
| `PROJECTION_HIDDEN_SHEET` | 否 |  |  | packages/platform-workbook/src/index.js:235 (error-arg)<br>packages/platform-workbook/src/index.ts:174 (error-arg) |
| `PROJECTION_MISMATCH` | 是 | 派发前复核 Work 基线投影不符：基线缺失、摘要不符或内容不符（PLT-01，失败关闭） | 409 | packages/platform-control/src/service.ts:1949 (error-arg)<br>packages/platform-knowledge/src/baseline/work-baseline.ts:98 (code-property)<br>packages/platform-knowledge/src/baseline/work-baseline.ts:368 (code-property)<br>packages/platform-knowledge/src/baseline/work-baseline.ts:371 (code-property)<br>packages/platform-knowledge/src/baseline/work-baseline.ts:375 (code-property) |
| `PROJECTION_REGION_INVALID` | 否 |  |  | packages/platform-workbook/src/index.js:22 (error-arg)<br>packages/platform-workbook/src/index.js:296 (error-arg)<br>packages/platform-workbook/src/index.ts:18 (error-arg)<br>packages/platform-workbook/src/index.ts:217 (error-arg) |
| `PROJECTION_UNSUPPORTED_LAYOUT` | 否 |  |  | packages/platform-workbook/src/index.js:238 (error-arg)<br>packages/platform-workbook/src/index.ts:176 (error-arg) |
| `PROPOSAL_INVALID` | 否 |  |  | packages/platform-runtime/src/orchestration/proposal.ts:41 (error-arg) |
| `PROTOCOL_DIRECTORY_NOT_FOUND` | 否 |  |  | plugins/dm-dvp/src/protocol.ts:48 (error-arg) |
| `PROTOCOL_NOT_FOUND` | 否 |  |  | plugins/dm-dvp/src/protocol.ts:53 (error-arg) |
| `PROTOCOL_NOT_PDF` | 否 |  |  | plugins/dm-dvp/src/protocol.ts:51 (error-arg)<br>plugins/dm-dvp/src/protocol.ts:438 (error-arg) |
| `PROTOCOL_OUTSIDE_DIRECTORY` | 否 |  |  | plugins/dm-dvp/src/protocol.ts:50 (error-arg) |
| `PROTOCOL_TOO_LARGE` | 否 |  |  | plugins/dm-dvp/src/protocol.ts:54 (error-arg) |
| `PT_IO_ERROR` | 否 |  |  | plugins/dm-participants/src/index.ts:213 (error-arg) |
| `PT_OPERATION_CANCELLED` | 否 |  |  | plugins/dm-participants/src/index.ts:204 (error-arg) |
| `PT_OPERATION_FAILED` | 否 |  |  | plugins/dm-participants/src/index.ts:214 (error-arg) |
| `PT_PATH_NOT_FOUND` | 否 |  |  | plugins/dm-participants/src/index.ts:212 (error-arg) |
| `PT_PERMISSION_DENIED` | 否 |  |  | plugins/dm-participants/src/index.ts:211 (error-arg) |
| `QUOTA_POLICY_INVALID` | 否 |  |  | packages/platform-control/src/enterprise/quota-governor.ts:89 (error-arg) |
| `RBQM_CONFIG_DETAIL_MISSING` | 否 |  |  | packages/platform-viz/src/rbqm-http.ts:387 (error-arg) |
| `RBQM_CONFIG_MISSING` | 否 |  |  | packages/platform-viz/src/rbqm-http.ts:433 (error-arg) |
| `RBQM_CREDENTIALS_MISSING` | 否 |  |  | plugins/dm-viz/src/index.ts:716 (error-arg) |
| `RBQM_DIAGRAMS_SQL_FORBIDDEN` | 否 |  |  | packages/platform-viz/src/rbqm-http.ts:476 (error-arg)<br>packages/platform-viz/src/rbqm-http.ts:493 (error-arg) |
| `RBQM_ENV_FAILED` | 否 |  |  | packages/platform-viz/src/rbqm-http.ts:143 (error-arg)<br>packages/platform-viz/src/rbqm-http.ts:155 (error-arg) |
| `RBQM_LAYOUT_FAILED` | 否 |  |  | packages/platform-viz/src/rbqm-http.ts:443 (error-arg) |
| `RBQM_LAYOUT_READ_FAILED` | 否 |  |  | packages/platform-viz/src/rbqm-http.ts:449 (error-arg) |
| `RBQM_LOGIN_FAILED` | 否 |  |  | packages/platform-viz/src/rbqm-http.ts:137 (error-arg) |
| `RBQM_LOGIN_KEY_UNAVAILABLE` | 否 |  |  | packages/platform-viz/src/rbqm-http.ts:126 (error-arg) |
| `RBQM_RESPONSE_INVALID` | 否 |  |  | packages/platform-viz/src/rbqm-http.ts:107 (error-arg)<br>packages/platform-viz/src/rbqm-http.ts:117 (error-arg) |
| `RBQM_SESSION_KICKED` | 否 |  |  | packages/platform-viz/src/rbqm-http.ts:111 (error-arg)<br>packages/platform-viz/src/rbqm-http.ts:211 (error-arg) |
| `RBQM_TABLE_MISSING` | 否 |  |  | packages/platform-viz/src/rbqm-http.ts:278 (error-arg) |
| `RBQM_TYPE_MISSING` | 否 |  |  | packages/platform-viz/src/rbqm-http.ts:324 (error-arg) |
| `RBQM_TYPE_SAVE_FAILED` | 否 |  |  | packages/platform-viz/src/rbqm-http.ts:320 (error-arg) |
| `READ_FAILED` | 否 |  |  | plugins/dm-dvp/src/inputs.ts:228 (code-property)<br>plugins/dm-dvp/src/inputs.ts:233 (code-property) |
| `READ_RECEIPT_INVALID` | 否 |  |  | packages/platform-control/src/controlled-files.ts:119 (error-arg)<br>packages/platform-control/src/controlled-files.ts:122 (error-arg)<br>packages/platform-control/src/controlled-files.ts:127 (error-arg)<br>packages/platform-control/src/controlled-files.ts:130 (error-arg)<br>packages/platform-control/src/controlled-files.ts:131 (error-arg) |
| `READINESS_OBSERVATION_INVALID` | 否 |  |  | packages/platform-control/src/delivery/readiness-service.ts:118 (error-arg) |
| `READINESS_REASON_REQUIRED` | 否 |  |  | packages/platform-control/src/delivery/readiness-service.ts:181 (error-arg)<br>packages/platform-control/src/delivery/readiness-store.ts:189 (error-arg) |
| `READINESS_ROW_INVALID` | 否 |  |  | packages/platform-control/src/delivery/readiness-store.ts:83 (error-arg)<br>packages/platform-control/src/delivery/readiness-store.ts:85 (error-arg)<br>packages/platform-control/src/delivery/readiness-store.ts:92 (error-arg)<br>packages/platform-control/src/delivery/readiness-store.ts:103 (error-arg)<br>packages/platform-control/src/delivery/readiness-store.ts:106 (error-arg)<br>packages/platform-control/src/delivery/readiness-store.ts:116 (error-arg) |
| `READY_CONDITION_EXCEPTION_INVALID` | 否 |  |  | packages/platform-control/src/delivery/readiness-service.ts:114 (error-arg) |
| `READY_CONDITION_REQUIRED_INVALID` | 否 |  |  | packages/platform-control/src/delivery/readiness-service.ts:110 (error-arg) |
| `READY_CONDITION_VERSION_NOT_FOUND` | 否 |  |  | packages/platform-control/src/delivery/readiness-service.ts:258 (error-arg) |
| `READY_INPUT_INVALID` | 否 |  |  | packages/platform-control/src/delivery/readiness-routes.ts:83 (error-arg)<br>packages/platform-control/src/delivery/readiness-routes.ts:98 (error-arg)<br>packages/platform-control/src/delivery/readiness-routes.ts:106 (error-arg)<br>packages/platform-control/src/delivery/readiness-routes.ts:150 (error-arg) |
| `READY_WORK_NOT_FOUND` | 否 |  |  | packages/platform-control/src/delivery/readiness-service.ts:376 (error-arg)<br>packages/platform-control/src/delivery/readiness-service.ts:400 (error-arg) |
| `RECALL_CHANNEL_REJECTED` | 否 |  |  | packages/platform-control/src/delivery/recall-service.ts:236 (error-arg) |
| `RECALL_CHANNEL_UNAVAILABLE` | 否 |  |  | packages/platform-control/src/delivery/recall-service.ts:227 (error-arg) |
| `RECALL_DEFECT_REF_EMPTY` | 否 |  |  | packages/platform-runtime/src/delivery/recall-impact.ts:94 (error-arg) |
| `RECALL_DEFECT_REFERENCE_REQUIRED` | 否 |  |  | packages/platform-control/src/delivery/recall-service.ts:194 (error-arg)<br>packages/platform-control/src/delivery/recall-service.ts:203 (error-arg)<br>packages/platform-control/src/fault/fault-catalog.ts:114 (code-property) |
| `RECALL_TENANT_REQUIRED` | 否 |  |  | packages/platform-control/src/delivery/recall-service.ts:223 (error-arg) |
| `RECOMMENDATION_NOT_OPTION` | 否 |  |  | packages/platform-runtime/src/decision/decision-package.ts:133 (error-arg) |
| `RECONCILE_AUDIT_EVENT_INVALID` | 否 |  |  | packages/platform-control/src/autonomy/control-ports.ts:123 (error-arg)<br>packages/platform-control/src/autonomy/control-ports.ts:127 (error-arg)<br>packages/platform-control/src/autonomy/control-ports.ts:130 (error-arg) |
| `RECONCILE_INPUT_INVALID` | 否 |  |  | plugins/dm-dvp/src/index.ts:720 (error-arg)<br>plugins/dm-dvp/src/reconciliation.ts:88 (error-arg) |
| `RECONCILE_NOT_UNKNOWN` | 否 |  |  | packages/platform-runtime/src/failure/reconcile.ts:140 (error-arg) |
| `RECOVERY_EPOCH_CHAIN_INVALID` | 否 |  |  | packages/platform-control/src/recovery/recovery-epoch.ts:95 (code-property)<br>packages/platform-control/src/recovery/recovery-epoch.ts:99 (code-property)<br>packages/platform-control/src/recovery/recovery-epoch.ts:104 (code-property)<br>packages/platform-control/src/recovery/recovery-epoch.ts:108 (code-property)<br>packages/platform-control/src/recovery/recovery-epoch.ts:111 (code-property)<br>packages/platform-control/src/recovery/recovery-epoch.ts:114 (code-property) |
| `RECOVERY_EPOCH_INPUT_INVALID` | 否 |  |  | packages/platform-control/src/pg/store/handoff-issue-recovery.ts:162 (error-arg)<br>packages/platform-control/src/recovery/epoch-fence.ts:58 (error-arg)<br>packages/platform-control/src/recovery/recovery-epoch.ts:161 (error-arg) |
| `RECOVERY_EPOCH_INVALID` | 否 |  |  | packages/platform-control/src/recovery/epoch-fence.ts:87 (error-arg)<br>packages/platform-control/src/recovery/epoch-fence.ts:89 (error-arg)<br>packages/platform-runtime/src/operations/recovery-fence.ts:50 (error-arg) |
| `RECOVERY_EPOCH_TIME_INVALID` | 否 |  |  | packages/platform-control/src/recovery/recovery-epoch.ts:197 (error-arg)<br>packages/platform-control/src/recovery/recovery-epoch.ts:204 (error-arg) |
| `RECOVERY_FENCE_INCOMPLETE` | 否 |  |  | packages/platform-runtime/src/operations/recovery-fence.ts:67 (error-arg)<br>packages/platform-runtime/src/operations/recovery-fence.ts:90 (error-arg) |
| `RECOVERY_NOT_APPROVED` | 否 |  |  | plugins/dm-listing/src/service.ts:225 (error-arg) |
| `RECOVERY_NOT_RUNNING` | 否 |  |  | plugins/dm-listing/src/service.ts:209 (error-arg) |
| `RECOVERY_OWNER_UNVERIFIABLE` | 否 |  |  | plugins/dm-listing/src/service.ts:211 (error-arg) |
| `RECOVERY_TARGET_STILL_ACTIVE` | 否 |  |  | plugins/dm-listing/src/service.ts:222 (error-arg) |
| `RECOVERY_WRITER_UNKNOWN` | 否 |  |  | packages/platform-runtime/src/operations/recovery-fence.ts:81 (error-arg) |
| `REGION_AUTHORITY_CONFLICT` | 否 |  |  | packages/platform-control/src/enterprise/region-topology.ts:179 (error-arg) |
| `REGION_AUTHORITY_INVALID` | 否 |  |  | packages/platform-control/src/enterprise/region-topology.ts:171 (error-arg) |
| `REGION_AUTHORITY_NOT_FOUND` | 否 |  |  | packages/platform-control/src/enterprise/region-topology.ts:206 (error-arg) |
| `REGION_AUTHORITY_VERSION_CONFLICT` | 否 |  |  | packages/platform-control/src/enterprise/region-topology.ts:208 (error-arg)<br>packages/platform-control/src/enterprise/region-topology.ts:217 (error-arg) |
| `REGION_REPLICA_GRANT_EXISTS` | 否 |  |  | packages/platform-control/src/enterprise/region-topology.ts:249 (error-arg) |
| `REGION_REPLICA_GRANT_INVALID` | 否 |  |  | packages/platform-control/src/enterprise/region-topology.ts:240 (error-arg) |
| `REGION_REPLICA_GRANT_NOT_FOUND` | 否 |  |  | packages/platform-control/src/enterprise/region-topology.ts:267 (error-arg) |
| `REGION_TOPOLOGY_EXISTS` | 否 |  |  | packages/platform-control/src/enterprise/region-topology.ts:155 (error-arg) |
| `REGION_TOPOLOGY_NOT_FOUND` | 否 |  |  | packages/platform-control/src/enterprise/region-topology.ts:141 (error-arg) |
| `REJECTED_OPTION_UNKNOWN` | 否 |  |  | packages/platform-runtime/src/decision/decision-package.ts:136 (error-arg) |
| `RELAY_ALREADY_REGISTERED` | 否 |  |  | packages/platform-control/src/scenarios/relay-open.ts:70 (error-arg) |
| `RELAY_DIRECTORY_INVALID` | 否 |  |  | packages/platform-control/src/scenarios/relay-directory.ts:27 (error-arg) |
| `RELAY_DIRECTORY_UNREADABLE` | 否 |  |  | packages/platform-control/src/scenarios/relay-directory.ts:115 (error-arg) |
| `RELAY_HANDOFF_DUPLICATE` | 否 |  |  | packages/platform-control/src/scenarios/relay-open.ts:105 (error-arg) |
| `RELAY_HANDOFF_INVALID` | 是 | 接力交接留痕字段不合法（SCN-05） | 400 | packages/platform-control/src/scenarios/relay-wiring.ts:38 (error-arg) |
| `RELAY_INPUT_INVALID` | 否 |  |  | packages/platform-control/src/scenarios/relay-open.ts:54 (code-property)<br>packages/platform-control/src/scenarios/relay-open.ts:66 (error-arg)<br>packages/platform-control/src/scenarios/relay-open.ts:85 (code-property) |
| `RELAY_NOT_CROSS_APP` | 否 |  |  | packages/platform-control/src/scenarios/relay-open.ts:67 (error-arg) |
| `RELAY_NOT_REGISTERED` | 是 | 跨应用接力未在部署登记表按场景开放（SCN-05） | 403 | packages/platform-control/src/formation-executor/formation-service.ts:339 (code-property)<br>packages/platform-control/src/formation-executor/formation-service.ts:341 (error-arg)<br>packages/platform-control/src/formation-executor/formation-service.ts:355 (error-arg)<br>packages/platform-control/src/scenarios/relay-open.ts:94 (code-property) |
| `RELEASE_ALREADY_WITHDRAWN` | 否 |  |  | packages/platform-knowledge/src/release.ts:361 (error-arg) |
| `RELEASE_AUDIENCE_INVALID` | 否 |  |  | packages/platform-knowledge/src/release.ts:175 (error-arg) |
| `RELEASE_CANARY_SAMPLES_INSUFFICIENT` | 否 |  |  | packages/platform-knowledge/src/release.ts:137 (error-arg) |
| `RELEASE_COMPAT_WINDOW_EXISTS` | 否 |  |  | packages/platform-control/src/enterprise/release-compat-window.ts:94 (error-arg) |
| `RELEASE_DETERMINISTIC_RECEIPT_UNBOUND` | 否 |  |  | packages/platform-control/src/delivery/release-admission.ts:128 (error-arg) |
| `RELEASE_ENTRIES_INVALID` | 否 |  |  | packages/platform-knowledge/src/release.ts:185 (error-arg)<br>packages/platform-knowledge/src/release.ts:193 (error-arg) |
| `RELEASE_ENTRY_DUPLICATE` | 否 |  |  | packages/platform-knowledge/src/release.ts:194 (error-arg) |
| `RELEASE_ENTRY_NOT_ACTIVE` | 否 |  |  | packages/platform-knowledge/src/release.ts:197 (error-arg) |
| `RELEASE_ENTRY_PLUGIN_MISMATCH` | 否 |  |  | packages/platform-knowledge/src/release.ts:198 (error-arg) |
| `RELEASE_ENTRY_TENANT_MISMATCH` | 否 |  |  | packages/platform-knowledge/src/release.ts:200 (error-arg) |
| `RELEASE_EVAL_REF_INVALID` | 否 |  |  | packages/platform-knowledge/src/release.ts:179 (error-arg) |
| `RELEASE_EVAL_REF_TARGET_MISMATCH` | 否 |  |  | packages/platform-knowledge/src/release.ts:229 (error-arg) |
| `RELEASE_EVAL_REF_UNKNOWN` | 否 |  |  | packages/platform-knowledge/src/release.ts:227 (error-arg) |
| `RELEASE_EVAL_REF_UNTRUSTED` | 否 |  |  | packages/platform-knowledge/src/release.ts:182 (error-arg) |
| `RELEASE_METRICS_REGRESSED` | 否 |  |  | packages/platform-control/src/fault/fault-catalog.ts:112 (code-property)<br>packages/platform-knowledge/src/release.ts:134 (error-arg) |
| `RELEASE_NOT_FOUND` | 否 |  |  | packages/platform-knowledge/src/release.ts:360 (error-arg)<br>packages/platform-knowledge/src/release.ts:392 (error-arg)<br>packages/platform-knowledge/src/service.ts:2306 (error-arg) |
| `RELEASE_OBSERVATION_WINDOW_SHORT` | 否 |  |  | packages/platform-knowledge/src/release.ts:139 (error-arg) |
| `RELEASE_POINTER_GATES_MISSING` | 否 |  |  | packages/platform-control/src/wiring/release-wiring.ts:110 (error-arg) |
| `RELEASE_POINTER_MISSING` | 否 |  |  | packages/platform-knowledge/src/release.ts:385 (error-arg) |
| `RELEASE_POINTER_NOT_PROMOTED` | 否 |  |  | packages/platform-control/src/release/default-pointer.ts:171 (error-arg) |
| `RELEASE_POLICY_DENIED` | 是 | 发布策略拒绝 | 403 | packages/platform-knowledge/src/release.ts:148 (error-arg) |
| `RELEASE_POLICY_MISSING` | 否 |  |  | packages/platform-knowledge/src/service.ts:2285 (error-arg)<br>packages/platform-knowledge/src/service.ts:2304 (error-arg) |
| `RELEASE_POLICY_OVERRIDE_NOT_ALLOWED` | 否 |  |  | packages/platform-knowledge/src/service.ts:2281 (error-arg)<br>packages/platform-knowledge/src/service.ts:2301 (error-arg) |
| `RELEASE_REASON_INVALID` | 否 |  |  | packages/platform-knowledge/src/release.ts:352 (error-arg)<br>packages/platform-knowledge/src/release.ts:355 (error-arg)<br>packages/platform-knowledge/src/release.ts:381 (error-arg) |
| `RELEASE_ROLLBACK_TARGET_MISSING` | 否 |  |  | packages/platform-knowledge/src/release.ts:397 (error-arg) |
| `RELEASE_ROLLBACK_TARGET_WITHDRAWN` | 否 |  |  | packages/platform-knowledge/src/release.ts:398 (error-arg) |
| `RELEASE_ROLLOUT_STAGE_EXISTS` | 否 |  |  | packages/platform-control/src/enterprise/release-compat-window.ts:116 (error-arg) |
| `RELEASE_ROLLOUT_STAGE_NOT_FOUND` | 否 |  |  | packages/platform-control/src/enterprise/release-compat-window.ts:129 (error-arg) |
| `RELEASE_STAGE_INVALID` | 否 |  |  | packages/platform-knowledge/src/release.ts:130 (error-arg) |
| `RELEASE_STAGE_ORDER_INVALID` | 否 |  |  | packages/platform-knowledge/src/release.ts:131 (error-arg) |
| `RELEASE_STAGE_STALE` | 否 |  |  | packages/platform-knowledge/src/service.ts:2310 (error-arg) |
| `RELEASE_STATE_INVALID` | 否 |  |  | packages/platform-knowledge/src/release.ts:409 (error-arg) |
| `RELEASE_VERSION_INVALID` | 否 |  |  | packages/platform-knowledge/src/release.ts:187 (error-arg)<br>packages/platform-knowledge/src/release.ts:382 (error-arg) |
| `RELEASE_VERSION_STALE` | 否 |  |  | packages/platform-knowledge/src/pg/store/release.ts:74 (error-arg)<br>packages/platform-knowledge/src/pg/store/release.ts:81 (error-arg)<br>packages/platform-knowledge/src/release.ts:386 (error-arg)<br>packages/platform-knowledge/src/store.ts:3607 (error-arg)<br>packages/platform-knowledge/src/store.ts:3618 (error-arg) |
| `RELEASE_WITHDRAW_CONFLICT` | 否 |  |  | packages/platform-knowledge/src/pg/store/release.ts:90 (error-arg)<br>packages/platform-knowledge/src/store.ts:3630 (error-arg) |
| `RENDER_TARGET_UNKNOWN` | 否 |  |  | plugins/dm-dvp/src/render.ts:144 (error-arg) |
| `REPAIR_NO_FINDINGS` | 否 |  |  | packages/platform-runtime/src/repair/targeted-repair.ts:68 (error-arg) |
| `REPAIR_NOTE_EMPTY` | 否 |  |  | packages/platform-runtime/src/repair/targeted-repair.ts:144 (error-arg) |
| `REPAIR_REVISION_EMPTY` | 否 |  |  | packages/platform-runtime/src/repair/targeted-repair.ts:141 (error-arg) |
| `REPAIR_ROUNDS_INVALID` | 否 |  |  | packages/platform-runtime/src/repair/targeted-repair.ts:158 (error-arg) |
| `REPAIR_RUN_ID_COLLISION` | 否 |  |  | packages/platform-runtime/src/repair/targeted-repair.ts:96 (error-arg) |
| `REPAIR_SCOPE_VIOLATION` | 否 |  |  | packages/platform-runtime/src/repair/targeted-repair.ts:128 (error-arg) |
| `REQUEST_JSON_INVALID` | 否 |  |  | packages/platform-control/src/api-data/issue-answer-routes.ts:78 (error-arg)<br>packages/platform-control/src/http.ts:338 (error-arg)<br>packages/platform-control/src/http.ts:351 (error-arg)<br>packages/platform-control/src/http.ts:360 (error-arg)<br>packages/platform-control/src/http.ts:615 (error-arg)<br>packages/platform-control/src/http.ts:618 (error-arg)<br>packages/platform-control/src/http.ts:668 (error-arg)<br>packages/platform-control/src/http.ts:763 (error-arg)<br>packages/platform-control/src/http.ts:1076 (error-arg)<br>packages/platform-control/src/http.ts:1127 (error-arg)<br>packages/platform-control/src/http.ts:1138 (error-arg)<br>packages/platform-control/src/http.ts:1194 (error-arg)<br>packages/platform-control/src/http.ts:1201 (error-arg)<br>packages/platform-control/src/http.ts:1234 (error-arg)<br>packages/platform-control/src/http.ts:1314 (error-arg)<br>packages/platform-control/src/http.ts:1448 (error-arg)<br>packages/platform-control/src/http.ts:1451 (error-arg)<br>packages/platform-control/src/http.ts:1572 (error-arg)<br>packages/platform-control/src/http.ts:1590 (error-arg)<br>packages/platform-control/src/http.ts:1609 (error-arg)<br>packages/platform-control/src/http.ts:1825 (error-arg)<br>packages/platform-control/src/http.ts:1842 (error-arg)<br>packages/platform-control/src/http.ts:1893 (error-arg)<br>packages/platform-control/src/http.ts:1909 (error-arg)<br>packages/platform-control/src/http.ts:2215 (error-arg)<br>packages/platform-control/src/http.ts:2354 (error-arg)<br>packages/platform-control/src/http.ts:2455 (error-arg)<br>packages/platform-control/src/http.ts:2460 (error-arg)<br>packages/platform-control/src/service.ts:5125 (error-arg)<br>packages/platform-control/src/service.ts:9820 (error-arg) |
| `REQUEST_TOO_LARGE` | 否 |  |  | packages/platform-control/src/http.ts:325 (error-arg)<br>packages/platform-workbench/src/index.ts:163 (error-arg) |
| `REQUIREMENTS_NOT_READ` | 否 |  |  | plugins/dm-listing/src/service.ts:141 (error-arg) |
| `RESERVATION_ALREADY_SETTLED` | 否 |  |  | packages/platform-runtime/src/execution-limits/budget-ledger.ts:131 (error-arg) |
| `RESERVATION_NOT_FOUND` | 否 |  |  | packages/platform-runtime/src/execution-limits/budget-ledger.ts:129 (error-arg) |
| `RESOLUTION_EVIDENCE_REQUIRED` | 否 |  |  | packages/platform-runtime/src/formation/step-claim.ts:91 (code-property) |
| `RESTORE_ASSET_KIND_MISMATCH` | 否 |  |  | packages/platform-control/src/backup.ts:453 (error-arg) |
| `RESTORE_DRILL_INVALID` | 是 | 演练登记字段不合法：标识形状、时间不可解析、步数非正或通过数越界、证据引用空白（OPS-03） | 400 | packages/platform-control/src/cutover/restore-drill.ts:47 (error-arg) |
| `RESTORE_ENGINE_MISMATCH` | 否 |  |  | packages/platform-control/src/recovery/guarded-restore-pg.ts:263 (error-arg) |
| `RESTORE_TARGET_NOT_POSTGRESQL` | 否 |  |  | packages/platform-control/src/backup-pg.ts:426 (error-arg)<br>packages/platform-control/src/backup-pg.ts:449 (error-arg)<br>packages/platform-control/src/recovery/guarded-restore-pg.ts:259 (error-arg) |
| `RESTORE_TARGET_UNREACHABLE` | 否 |  |  | packages/platform-control/src/recovery/guarded-restore-pg.ts:89 (error-arg) |
| `RESTORE_WATERMARK_MISMATCH` | 否 |  |  | packages/platform-control/src/recovery/guarded-restore.ts:154 (error-arg) |
| `RESTORE_WRITER_ACTIVE` | 否 |  |  | packages/platform-control/src/recovery/guarded-restore.ts:127 (error-arg) |
| `RETENTION_CLASS_UNKNOWN` | 否 |  |  | packages/platform-control/src/ops/retention-policy.ts:99 (error-arg)<br>packages/platform-control/src/ops/retention-policy.ts:181 (error-arg) |
| `RETENTION_NOW_INVALID` | 否 |  |  | packages/platform-control/src/ops/retention-policy.ts:154 (error-arg)<br>packages/platform-control/src/ops/retention-policy.ts:201 (error-arg) |
| `RETENTION_UPDATE_INVALID` | 是 | 保留策略调整字段不合法：期限非正整数、恢复路径空白或监管依据非字符串（OPS-05） | 400 | packages/platform-control/src/ops/retention-policy.ts:183 (error-arg)<br>packages/platform-control/src/ops/retention-policy.ts:186 (error-arg)<br>packages/platform-control/src/ops/retention-policy.ts:189 (error-arg)<br>packages/platform-control/src/ops/retention-policy.ts:209 (error-arg) |
| `RETRY_INPUT_MISSING_HANDOFF` | 否 |  |  | packages/platform-runtime/src/failure/failure-handoff.ts:62 (error-arg)<br>packages/platform-runtime/src/failure/failure-handoff.ts:66 (error-arg) |
| `REVALIDATION_REQUIRED` | 是 | 待重验（旧回执不作新证据） | 409 | packages/platform-knowledge/src/feedback-ledger.ts:207 (error-arg) |
| `REVIEW_DEADLOCK` | 否 |  |  | packages/platform-control/src/fault/fault-catalog.ts:94 (code-property) |
| `REVIEW_FAILED_NOT_RELEASABLE` | 否 |  |  | packages/platform-runtime/src/formation/finalize.ts:26 (code-property) |
| `REVIEW_FINDING_INVALID` | 否 |  |  | packages/platform-runtime/src/review/finding.ts:66 (error-arg) |
| `REVIEW_RECORD_INVALID` | 是 | 仲裁/修订留痕字段不合法（ORC-05） | 400 | packages/platform-control/src/review/review-records.ts:64 (error-arg) |
| `REVIEW_RUN_ID_COLLISION` | 否 |  |  | packages/platform-runtime/src/review/review-run.ts:112 (error-arg) |
| `REVIEW_RUN_INPUT_INVALID` | 否 |  |  | packages/platform-runtime/src/review/review-run.ts:73 (error-arg)<br>packages/platform-runtime/src/review/review-run.ts:91 (error-arg) |
| `REVIEWER_NOT_INDEPENDENT` | 否 |  |  | packages/platform-runtime/src/review/review-run.ts:101 (error-arg) |
| `REVISION_CHANGE_NOTE_REQUIRED` | 是 | 候选修订缺修改说明（ORC-05） | 400 | packages/platform-control/src/review/revision-scope.ts:54 (error-arg) |
| `REVISION_FINDINGS_REQUIRED` | 是 | 候选修订未绑定任何发现（ORC-05） | 400 | packages/platform-control/src/review/revision-scope.ts:57 (error-arg)<br>packages/platform-control/src/service.ts:6681 (error-arg) |
| `REVISION_RANGE_INVALID` | 是 | 修订行区间越界或起止颠倒（ORC-05） | 400 | packages/platform-control/src/review/revision-scope.ts:61 (error-arg) |
| `REVISION_RECEIPT_MISMATCH` | 是 | 复核回执未通过或未绑定新修订的引用与摘要（ORC-05） | 409 | packages/platform-control/src/review/revision-scope.ts:100 (error-arg) |
| `REVISION_SCOPE_VIOLATION` | 是 | 修订动了发现位置以外的内容（ORC-05） | 422 | packages/platform-control/src/review/revision-scope.ts:79 (error-arg) |
| `REVISION_UNCHANGED_FINDING` | 是 | 发现指向的行区间实际未改（ORC-05） | 422 | packages/platform-control/src/review/revision-scope.ts:66 (error-arg) |
| `REVOCATION_CODE_INVALID` | 否 |  |  | packages/platform-knowledge/src/feedback.ts:79 (error-arg) |
| `REVOCATION_ENTRY_INVALID` | 否 |  |  | packages/platform-identity/src/enterprise/revocation.ts:51 (error-arg)<br>packages/platform-identity/src/enterprise/revocation.ts:54 (error-arg)<br>packages/platform-identity/src/enterprise/revocation.ts:84 (error-arg) |
| `ROLE_BINDING_CROSS_ROLE_DENIED` | 是 | 读他岗基线绑定：请求岗位不是该 Run 冻结的岗位（PLT-11） | 403 | packages/platform-control/src/service.ts:1881 (error-arg) |
| `ROLE_CARD_UNVERIFIED` | 是 | 未核验角色卡发起生产队形（ROL-08，部署注入核验读口后生效） | 403 | packages/platform-control/src/formation-executor/formation-service.ts:280 (error-arg) |
| `ROLE_CREDENTIAL_AUDIENCE_MISMATCH` | 否 |  |  | packages/platform-runtime/src/credential/verify.ts:41 (code-property) |
| `ROLE_CREDENTIAL_EPOCH_STALE` | 否 |  |  | packages/platform-runtime/src/credential/verify.ts:55 (code-property) |
| `ROLE_CREDENTIAL_EXPIRED` | 否 |  |  | packages/platform-runtime/src/credential/verify.ts:46 (code-property) |
| `ROLE_CREDENTIAL_INVALID` | 否 |  |  | packages/platform-control/src/identity/role-credential-wiring.ts:110 (error-arg)<br>packages/platform-control/src/identity/role-credential-wiring.ts:225 (error-arg)<br>packages/platform-runtime/src/credential/role-credential.ts:80 (error-arg)<br>packages/platform-runtime/src/credential/role-credential.ts:87 (error-arg)<br>packages/platform-runtime/src/credential/role-credential.ts:94 (error-arg)<br>packages/platform-runtime/src/credential/role-credential.ts:108 (error-arg)<br>packages/platform-runtime/src/credential/role-credential.ts:111 (error-arg)<br>packages/platform-runtime/src/credential/role-credential.ts:114 (error-arg)<br>packages/platform-runtime/src/credential/role-credential.ts:127 (error-arg) |
| `ROLE_CREDENTIAL_LAUNCH_MISMATCH` | 否 |  |  | packages/platform-runtime/src/credential/verify.ts:48 (code-property)<br>packages/platform-runtime/src/credential/verify.ts:50 (code-property)<br>packages/platform-runtime/src/credential/verify.ts:53 (code-property)<br>packages/platform-runtime/src/credential/verify.ts:56 (code-property) |
| `ROLE_CREDENTIAL_ROTATION_MISMATCH` | 否 |  |  | packages/platform-control/src/identity/role-credential-wiring.ts:214 (error-arg)<br>packages/platform-control/src/identity/role-credential-wiring.ts:217 (error-arg) |
| `ROLE_CREDENTIAL_ROTATION_WINDOW` | 否 |  |  | packages/platform-control/src/identity/role-credential-wiring.ts:228 (error-arg)<br>packages/platform-control/src/identity/role-credential-wiring.ts:231 (error-arg) |
| `ROLE_CREDENTIAL_SIGNATURE_INVALID` | 否 |  |  | packages/platform-runtime/src/credential/verify.ts:39 (code-property) |
| `ROLE_CREDENTIAL_TTL_EXCEEDS_RUN` | 否 |  |  | packages/platform-runtime/src/credential/role-credential.ts:130 (error-arg) |
| `ROLE_CREDENTIAL_TTL_TOO_LONG` | 否 |  |  | packages/platform-control/src/identity/role-credential-wiring.ts:104 (error-arg)<br>packages/platform-runtime/src/credential/role-credential.ts:133 (error-arg) |
| `ROLE_CREDENTIAL_UNKNOWN` | 否 |  |  | packages/platform-control/src/identity/role-credential-wiring.ts:184 (error-arg) |
| `ROLE_EVALUATION_INPUT_INVALID` | 否 |  |  | packages/platform-control/src/training/role-evaluation-routes.ts:122 (error-arg)<br>packages/platform-control/src/training/role-evaluation-service.ts:100 (error-arg) |
| `ROLE_EVALUATION_SET_NOT_FOUND` | 否 |  |  | packages/platform-control/src/training/role-evaluation-routes.ts:212 (error-arg)<br>packages/platform-control/src/training/role-evaluation-routes.ts:254 (error-arg)<br>packages/platform-control/src/training/role-evaluation-service.ts:173 (error-arg) |
| `ROLE_LENS_ROLE_UNKNOWN` | 否 |  |  | packages/platform-control/src/service.ts:9729 (error-arg) |
| `ROLE_NO_MATCH` | 否 |  |  | packages/platform-knowledge/src/clinicalRoles.ts:129 (code-property) |
| `ROLE_REQUIREMENT_UNMET` | 否 |  |  | packages/platform-knowledge/src/clinicalRoles.ts:112 (code-property) |
| `ROLE_VERSION_NOT_FOUND` | 否 |  |  | packages/platform-knowledge/src/clinicalRoles.ts:106 (code-property) |
| `ROLLBACK_WINDOW_DAYS_INVALID` | 否 |  |  | packages/platform-control/src/cutover/rollback-window.ts:88 (error-arg) |
| `ROLLBACK_WINDOW_OPEN_FAILED` | 否 |  |  | packages/platform-control/src/cutover/rollback-window.ts:98 (error-arg) |
| `ROLLBACK_WINDOW_STORE_UNAVAILABLE` | 否 |  |  | packages/platform-control/src/http.ts:701 (error-arg) |
| `ROLLBACK_WINDOW_TIME_INVALID` | 否 |  |  | packages/platform-control/src/cutover/rollback-window.ts:90 (error-arg)<br>packages/platform-control/src/cutover/rollback-window.ts:117 (error-arg) |
| `ROUTE_MANUAL_DISPATCH` | 否 |  |  | packages/platform-runtime/src/decision/decision-routing.ts:27 (code-property)<br>packages/platform-runtime/src/decision/decision-routing.ts:47 (code-property) |
| `RULE_NOT_OBJECT` | 否 |  |  | plugins/dm-dvp/src/rules.ts:202 (error-arg) |
| `RULE_USAGE_CHANNEL_UNAVAILABLE` | 否 |  |  | packages/platform-control/src/service.ts:5270 (error-arg) |
| `RULES_PAYLOAD_TOO_LARGE` | 否 |  |  | plugins/dm-dvp/src/rules.ts:242 (error-arg) |
| `RULES_SHAPE_UNSUPPORTED` | 否 |  |  | plugins/dm-dvp/src/rules.ts:250 (error-arg) |
| `RUN_ARTIFACT_CONFLICT` | 否 |  |  | packages/platform-control/src/service.ts:10620 (error-arg)<br>packages/platform-control/src/service.ts:10699 (error-arg)<br>packages/platform-control/src/service.ts:10715 (error-arg) |
| `RUN_ARTIFACT_DIGEST_MISMATCH` | 否 |  |  | packages/platform-control/src/service.ts:10678 (error-arg)<br>packages/platform-control/src/service.ts:10681 (error-arg)<br>packages/platform-control/src/service.ts:10683 (error-arg) |
| `RUN_ARTIFACT_NOT_FOUND` | 否 |  |  | packages/platform-control/src/http.ts:2543 (error-arg)<br>packages/platform-control/src/service.ts:10747 (error-arg) |
| `RUN_ARTIFACT_NOT_SEALED` | 否 |  |  | packages/platform-control/src/service.ts:10748 (error-arg) |
| `RUN_ARTIFACT_SEAL_FAILED` | 否 |  |  | packages/platform-control/src/fault/fault-catalog.ts:53 (code-property)<br>packages/platform-control/src/service.ts:10701 (error-arg)<br>packages/platform-control/src/service.ts:10716 (error-arg) |
| `RUN_ARTIFACT_SOURCE_INVALID` | 否 |  |  | packages/platform-control/src/service.ts:10666 (error-arg)<br>packages/platform-control/src/service.ts:10676 (error-arg) |
| `RUN_ARTIFACT_SOURCE_MISSING` | 否 |  |  | packages/platform-control/src/service.ts:10672 (error-arg) |
| `RUN_ARTIFACT_STORAGE_MISSING` | 否 |  |  | packages/platform-control/src/service.ts:10753 (error-arg) |
| `RUN_ARTIFACT_TAMPERED` | 否 |  |  | packages/platform-control/src/service.ts:10761 (error-arg)<br>packages/platform-control/src/service.ts:10771 (error-arg) |
| `RUN_ARTIFACTS_INVALID` | 否 |  |  | packages/platform-control/src/service.ts:10541 (error-arg)<br>packages/platform-control/src/service.ts:10552 (error-arg)<br>packages/platform-control/src/service.ts:10555 (error-arg)<br>packages/platform-control/src/service.ts:10558 (error-arg)<br>packages/platform-control/src/service.ts:10564 (error-arg)<br>packages/platform-control/src/service.ts:10567 (error-arg)<br>packages/platform-control/src/service.ts:10571 (error-arg)<br>packages/platform-control/src/service.ts:10641 (error-arg)<br>packages/platform-control/src/service.ts:10653 (error-arg) |
| `RUN_AUTHORIZATION_CONTEXT_INVALID` | 否 |  |  | packages/platform-control/src/http.ts:195 (error-arg) |
| `RUN_BARRIER_INVALID` | 否 |  |  | packages/platform-runtime/src/run.ts:60 (error-arg)<br>packages/platform-runtime/src/run.ts:62 (error-arg) |
| `RUN_BARRIER_STATE_INVALID` | 否 |  |  | packages/platform-runtime/src/run.ts:93 (error-arg) |
| `RUN_BATCH_INVALID` | 否 |  |  | packages/platform-control/src/service.ts:8982 (error-arg) |
| `RUN_CANCEL_FLAG_INVALID` | 否 |  |  | packages/platform-runtime/src/run.ts:52 (error-arg) |
| `RUN_CANCEL_NOT_REQUESTED` | 否 |  |  | packages/platform-runtime/src/run.ts:133 (error-arg) |
| `RUN_CANCEL_PENDING` | 否 |  |  | packages/platform-runtime/src/run.ts:98 (error-arg)<br>packages/platform-runtime/src/run.ts:125 (error-arg) |
| `RUN_CANCEL_REQUESTED` | 否 |  |  | packages/platform-control/src/fault/fault-catalog.ts:95 (code-property)<br>packages/platform-control/src/runs.ts:273 (error-arg)<br>packages/platform-control/src/service.ts:8701 (error-arg)<br>packages/platform-runtime/src/run.ts:79 (error-arg) |
| `RUN_CANCEL_SETTLE_STATE_INVALID` | 否 |  |  | packages/platform-runtime/src/run.ts:135 (error-arg) |
| `RUN_CLINICAL_ROLE_TOPICS_INVALID` | 否 |  |  | packages/platform-control/src/service.ts:6062 (error-arg)<br>packages/platform-control/src/service.ts:6067 (error-arg) |
| `RUN_COMMAND_HANDLER_DUPLICATE` | 否 |  |  | packages/platform-control/src/run-command/run-command-processor.ts:129 (error-arg) |
| `RUN_COMPLETION_BARRIER_INCOMPLETE` | 否 |  |  | packages/platform-runtime/src/run.ts:100 (error-arg) |
| `RUN_DECISION_PARKED` | 否 |  |  | packages/platform-control/src/fault/fault-catalog.ts:78 (code-property)<br>packages/platform-control/src/service.ts:4506 (code-property) |
| `RUN_DISPATCH_BLOCKED_BY_GLOBAL_STOP` | 否 |  |  | packages/platform-control/src/fault/fault-catalog.ts:64 (code-property)<br>packages/platform-control/src/service.ts:3221 (code-property) |
| `RUN_DISPATCH_DEAD_LETTERED` | 否 |  |  | packages/platform-control/src/fault/fault-catalog.ts:59 (code-property)<br>packages/platform-control/src/service.ts:4554 (code-property) |
| `RUN_DISPATCH_FENCE_REJECTED` | 否 |  |  | packages/platform-control/src/fault/fault-catalog.ts:68 (code-property)<br>packages/platform-control/src/service.ts:8720 (error-arg) |
| `RUN_DISPATCH_IN_PROGRESS` | 否 |  |  | packages/platform-control/src/service.ts:8782 (error-arg) |
| `RUN_DISPATCH_STATE_INVALID` | 否 |  |  | packages/platform-control/src/service.ts:8705 (error-arg)<br>packages/platform-runtime/src/run.ts:78 (error-arg) |
| `RUN_DOMAIN_ALIVE_AFTER_RESTART` | 否 |  |  | packages/platform-control/src/service.ts:9246 (code-property) |
| `RUN_DOMAIN_DRAINED_AFTER_RESTART` | 否 |  |  | packages/platform-control/src/service.ts:9220 (code-property) |
| `RUN_DOMAIN_TERMINATE_TIMEOUT` | 否 |  |  | packages/platform-control/src/service.ts:8497 (error-arg) |
| `RUN_DOMAIN_TERMINATE_UNAVAILABLE` | 否 |  |  | packages/platform-control/src/service.ts:8483 (error-arg) |
| `RUN_EVENT_CURSOR_INVALID` | 否 |  |  | packages/platform-control/src/http.ts:2257 (error-arg)<br>packages/platform-control/src/http.ts:2303 (error-arg) |
| `RUN_EVENT_INVALID` | 否 |  |  | packages/platform-runtime/src/run.ts:140 (error-arg) |
| `RUN_EVENTS_CHANGED_DURING_READ` | 否 |  |  | packages/platform-workbench/src/client/run-event-history.ts:41 (error-arg) |
| `RUN_EXIT_UNPROVEN` | 否 |  |  | packages/platform-runtime/src/run.ts:105 (error-arg) |
| `RUN_EXPIRED_LAUNCH_RECONCILED` | 否 |  |  | packages/platform-control/src/fault/fault-catalog.ts:74 (code-property)<br>packages/platform-control/src/service.ts:9126 (code-property) |
| `RUN_FAILURE_REASON_REQUIRED` | 否 |  |  | packages/platform-runtime/src/run.ts:110 (error-arg) |
| `RUN_FENCING_TOKEN_INVALID` | 否 |  |  | packages/platform-runtime/src/run.ts:54 (error-arg) |
| `RUN_FENCING_TOKEN_STALE` | 否 |  |  | packages/platform-runtime/src/run.ts:82 (error-arg) |
| `RUN_FINDING_INVALID` | 否 |  |  | packages/platform-control/src/http.ts:2529 (error-arg)<br>packages/platform-control/src/service.ts:583 (error-arg)<br>packages/platform-control/src/service.ts:588 (error-arg)<br>packages/platform-control/src/service.ts:592 (error-arg)<br>packages/platform-control/src/service.ts:595 (error-arg)<br>packages/platform-control/src/service.ts:598 (error-arg)<br>packages/platform-control/src/service.ts:601 (error-arg)<br>packages/platform-control/src/service.ts:604 (error-arg)<br>packages/platform-control/src/service.ts:609 (error-arg)<br>packages/platform-control/src/service.ts:612 (error-arg)<br>packages/platform-control/src/service.ts:616 (error-arg)<br>packages/platform-control/src/service.ts:619 (error-arg)<br>packages/platform-control/src/service.ts:627 (error-arg)<br>packages/platform-control/src/service.ts:634 (error-arg)<br>packages/platform-control/src/service.ts:638 (error-arg)<br>packages/platform-control/src/service.ts:640 (error-arg)<br>packages/platform-control/src/service.ts:648 (error-arg)<br>packages/platform-control/src/service.ts:655 (error-arg)<br>packages/platform-control/src/service.ts:662 (error-arg)<br>packages/platform-control/src/service.ts:666 (error-arg)<br>packages/platform-control/src/service.ts:10284 (error-arg)<br>packages/platform-control/src/service.ts:10301 (error-arg) |
| `RUN_FINISH_STATE_INVALID` | 否 |  |  | packages/platform-runtime/src/run.ts:97 (error-arg) |
| `RUN_GOAL_REQUIRED` | 否 |  |  | packages/platform-workbench/src/forms.ts:106 (error-arg) |
| `RUN_ID_INVALID` | 否 |  |  | packages/platform-runtime/src/run.ts:49 (error-arg)<br>packages/platform-runtime/src/run.ts:148 (error-arg) |
| `RUN_IDEMPOTENCY_CONFLICT` | 否 |  |  | packages/platform-control/src/service.ts:5930 (error-arg)<br>packages/platform-control/src/service.ts:6215 (error-arg)<br>packages/platform-control/src/service.ts:7537 (error-arg)<br>packages/platform-control/src/service.ts:7690 (error-arg) |
| `RUN_IDEMPOTENCY_KEY_INVALID` | 否 |  |  | packages/platform-control/src/service.ts:5878 (error-arg) |
| `RUN_INPUT_FROZEN_MISMATCH` | 否 |  |  | packages/platform-control/src/service.ts:6324 (error-arg) |
| `RUN_INPUT_INVALID` | 否 |  |  | packages/platform-control/src/input-schema.ts:73 (error-arg) |
| `RUN_INPUT_NOT_FOUND` | 否 |  |  | packages/platform-control/src/pg/store/run-artifacts.ts:445 (error-arg)<br>packages/platform-control/src/store.ts:1992 (error-arg) |
| `RUN_INPUT_TOO_LARGE` | 否 |  |  | packages/platform-control/src/fault/fault-catalog.ts:84 (code-property)<br>packages/platform-control/src/runs.ts:67 (error-arg)<br>packages/platform-control/src/runs.ts:267 (error-arg) |
| `RUN_KNOWLEDGE_BINDING_EXPIRED` | 否 |  |  | packages/platform-control/src/fault/fault-catalog.ts:75 (code-property)<br>packages/platform-control/src/service.ts:2201 (error-arg) |
| `RUN_KNOWLEDGE_BINDING_INVALID` | 否 |  |  | packages/platform-control/src/run-command/bind-attempt.ts:42 (code-property)<br>packages/platform-control/src/service.ts:2170 (error-arg)<br>packages/platform-control/src/service.ts:2173 (error-arg)<br>packages/platform-control/src/service.ts:2176 (error-arg)<br>packages/platform-control/src/service.ts:2179 (error-arg)<br>packages/platform-control/src/service.ts:2197 (error-arg)<br>packages/platform-control/src/service.ts:2204 (error-arg)<br>packages/platform-control/src/service.ts:2207 (error-arg)<br>packages/platform-control/src/service.ts:8604 (error-arg) |
| `RUN_KNOWLEDGE_BINDING_MISSING` | 否 |  |  | packages/platform-control/src/service.ts:4348 (code-property)<br>packages/platform-control/src/service.ts:4351 (code-property)<br>packages/platform-control/src/service.ts:8593 (error-arg) |
| `RUN_KNOWLEDGE_BINDING_SERVICE_UNAVAILABLE` | 是 | 中心绑定服务不可达（失败关闭，不回落） | 503 | packages/platform-control/src/fault/fault-catalog.ts:104 (code-property)<br>packages/platform-control/src/service.ts:8654 (error-arg) |
| `RUN_LAUNCH_ID_INVALID` | 否 |  |  | packages/platform-runtime/src/run.ts:57 (error-arg)<br>packages/platform-runtime/src/run.ts:80 (error-arg) |
| `RUN_NOT_FOUND` | 否 |  |  | packages/platform-control/src/pg/store/misc-crud.ts:241 (error-arg)<br>packages/platform-control/src/pg/store/misc-crud.ts:246 (error-arg)<br>packages/platform-control/src/pg/store/run-artifacts.ts:319 (error-arg)<br>packages/platform-control/src/pg/store/run-artifacts.ts:324 (error-arg)<br>packages/platform-control/src/pg/store/run-artifacts.ts:328 (error-arg)<br>packages/platform-control/src/pg/store/run-artifacts.ts:375 (error-arg)<br>packages/platform-control/src/pg/store/run-artifacts.ts:398 (error-arg)<br>packages/platform-control/src/runs.ts:201 (error-arg)<br>packages/platform-control/src/service.ts:9726 (error-arg)<br>packages/platform-control/src/service.ts:9822 (error-arg)<br>packages/platform-control/src/store.ts:1570 (error-arg)<br>packages/platform-control/src/store.ts:1575 (error-arg)<br>packages/platform-control/src/store.ts:1727 (error-arg)<br>packages/platform-control/src/store.ts:1731 (error-arg)<br>packages/platform-control/src/store.ts:1745 (error-arg)<br>packages/platform-control/src/store.ts:1764 (error-arg)<br>packages/platform-control/src/store.ts:1771 (error-arg)<br>packages/platform-control/src/wiring/change-report-wiring.ts:48 (error-arg) |
| `RUN_NOT_UNKNOWN` | 否 |  |  | packages/platform-control/src/service.ts:8527 (error-arg) |
| `RUN_ORPHAN_RECONCILED` | 否 |  |  | packages/platform-control/src/service.ts:9277 (code-property) |
| `RUN_PAGE_INVALID` | 否 |  |  | packages/platform-control/src/pg/store/run-artifacts.ts:240 (error-arg)<br>packages/platform-control/src/runs.ts:220 (error-arg)<br>packages/platform-control/src/runs.ts:262 (error-arg)<br>packages/platform-control/src/runs.ts:295 (error-arg)<br>packages/platform-control/src/runs.ts:309 (error-arg)<br>packages/platform-control/src/service.ts:5495 (error-arg)<br>packages/platform-control/src/service.ts:5497 (error-arg)<br>packages/platform-control/src/store.ts:1686 (error-arg) |
| `RUN_QUESTION_DUPLICATE` | 否 |  |  | packages/platform-control/src/service.ts:10421 (error-arg) |
| `RUN_QUESTION_INVALID` | 否 |  |  | packages/platform-control/src/service.ts:10383 (error-arg)<br>packages/platform-control/src/service.ts:10454 (error-arg)<br>packages/platform-control/src/service.ts:10459 (error-arg)<br>packages/platform-control/src/service.ts:10461 (error-arg)<br>packages/platform-control/src/service.ts:10464 (error-arg)<br>packages/platform-control/src/service.ts:10470 (error-arg) |
| `RUN_RECORD_CHANGED` | 否 |  |  | packages/platform-control/src/pg/pg-platform-store.ts:421 (error-arg)<br>packages/platform-control/src/pg/store/autonomy-attempts.ts:52 (error-arg)<br>packages/platform-control/src/pg/store/misc-crud.ts:67 (error-arg)<br>packages/platform-control/src/pg/store/run-artifacts.ts:21 (error-arg)<br>packages/platform-control/src/store.ts:2225 (error-arg) |
| `RUN_RETRY_NOT_TERMINAL_FAILURE` | 否 |  |  | packages/platform-control/src/fault/fault-catalog.ts:57 (code-property)<br>packages/platform-control/src/service.ts:7634 (error-arg) |
| `RUN_RETRY_REASON_REQUIRED` | 否 |  |  | packages/platform-runtime/src/run.ts:126 (error-arg) |
| `RUN_RETRY_STATE_INVALID` | 否 |  |  | packages/platform-runtime/src/run.ts:123 (error-arg) |
| `RUN_REVIEW_EXISTS` | 否 |  |  | packages/platform-control/src/service.ts:3723 (error-arg) |
| `RUN_REVIEW_INVALID` | 否 |  |  | packages/platform-control/src/service.ts:3709 (error-arg)<br>packages/platform-control/src/service.ts:3760 (error-arg)<br>packages/platform-control/src/service.ts:3763 (error-arg)<br>packages/platform-control/src/service.ts:3783 (error-arg)<br>packages/platform-control/src/service.ts:3784 (error-arg) |
| `RUN_REVIEW_NOT_FOUND` | 否 |  |  | packages/platform-control/src/service.ts:3766 (error-arg) |
| `RUN_REVIEW_NOT_OPEN` | 否 |  |  | packages/platform-control/src/service.ts:3781 (error-arg) |
| `RUN_REVIEW_NOT_SEALED` | 否 |  |  | packages/platform-control/src/service.ts:3714 (error-arg) |
| `RUN_REVIEW_NOT_SUCCEEDED` | 否 |  |  | packages/platform-control/src/service.ts:3707 (error-arg) |
| `RUN_REVIEW_REVISION_STALE` | 否 |  |  | packages/platform-control/src/service.ts:3796 (error-arg) |
| `RUN_REVIEW_TARGET_INVALID` | 否 |  |  | packages/platform-control/src/service.ts:3779 (error-arg) |
| `RUN_REVIEW_TARGET_MISMATCH` | 否 |  |  | packages/platform-control/src/service.ts:3775 (error-arg) |
| `RUN_REVIEW_TARGET_REQUIRED` | 否 |  |  | packages/platform-control/src/service.ts:3772 (error-arg) |
| `RUN_REVISION_INVALID` | 否 |  |  | packages/platform-control/src/http.ts:2362 (error-arg)<br>packages/platform-runtime/src/run.ts:51 (error-arg) |
| `RUN_REVISION_MISSING` | 否 |  |  | packages/platform-workbench/src/client/WorkbenchPage.tsx:1741 (error-arg) |
| `RUN_REVISION_STALE` | 否 |  |  | packages/platform-control/src/pg/store/run-artifacts.ts:376 (error-arg)<br>packages/platform-control/src/pg/store/run-artifacts.ts:382 (error-arg)<br>packages/platform-control/src/service.ts:8699 (error-arg)<br>packages/platform-control/src/store.ts:1746 (error-arg)<br>packages/platform-control/src/store.ts:1752 (error-arg)<br>packages/platform-runtime/src/run.ts:174 (error-arg) |
| `RUN_SCENARIO_ADMISSION_DENIED` | 否 |  |  | packages/platform-control/src/service.ts:6208 (error-arg)<br>packages/platform-control/src/service.ts:7530 (error-arg)<br>packages/platform-control/src/service.ts:7684 (error-arg) |
| `RUN_SCENARIO_ADMISSION_INVALID` | 否 |  |  | packages/platform-control/src/service.ts:5852 (error-arg) |
| `RUN_SESSION_MISSING` | 否 |  |  | packages/platform-workbench/src/client/session-run-association.ts:63 (code-property) |
| `RUN_SESSION_RELEASED` | 否 |  |  | packages/platform-workbench/src/client/session-run-association.ts:88 (code-property) |
| `RUN_SESSION_UNAVAILABLE` | 否 |  |  | packages/platform-workbench/src/client/session-run-association.ts:95 (code-property) |
| `RUN_SESSION_UNKNOWN` | 否 |  |  | packages/platform-workbench/src/client/session-run-association.ts:80 (code-property) |
| `RUN_SNAPSHOT_INVALID` | 否 |  |  | packages/platform-runtime/src/run.ts:48 (error-arg) |
| `RUN_SNAPSHOT_RUN_ID_MISMATCH` | 否 |  |  | packages/platform-runtime/src/run.ts:151 (error-arg) |
| `RUN_SPAWN_NEVER_CONSUMED` | 否 |  |  | packages/platform-control/src/service.ts:9046 (code-property) |
| `RUN_SPAWN_PERMIT_REVOKED` | 否 |  |  | packages/platform-control/src/service.ts:8884 (run-failure-reason)<br>packages/platform-control/src/service.ts:8890 (error-arg) |
| `RUN_START_STATE_INVALID` | 否 |  |  | packages/platform-runtime/src/run.ts:89 (error-arg) |
| `RUN_STATE_INVALID` | 否 |  |  | packages/platform-runtime/src/run.ts:50 (error-arg) |
| `RUN_TERMINAL` | 否 |  |  | packages/platform-control/src/runs.ts:271 (error-arg)<br>packages/platform-control/src/service.ts:8270 (error-arg)<br>packages/platform-control/src/service.ts:8479 (error-arg)<br>packages/platform-runtime/src/run.ts:69 (error-arg) |
| `RUN_UNKNOWN_REASON_REQUIRED` | 否 |  |  | packages/platform-runtime/src/run.ts:115 (error-arg) |
| `RUNTIME_INVALID` | 否 |  |  | plugins/dm-listing/src/runner.ts:81 (error-arg)<br>plugins/dm-listing/src/runner.ts:83 (error-arg) |
| `RUNTIME_PROBE_TIMEOUT` | 否 |  |  | plugins/dm-listing/src/runner.ts:90 (error-arg) |
| `RUNTIME_SPAWN_FAILED` | 否 |  |  | plugins/dm-listing/src/datasets.ts:36 (error-arg)<br>plugins/dm-listing/src/runner.ts:144 (error-arg) |
| `RUNTIME_UNAVAILABLE` | 否 |  |  | plugins/dm-listing/src/runner.ts:93 (error-arg)<br>plugins/dm-listing/src/runner.ts:96 (error-arg) |
| `SCAN_DEPTH_INVALID` | 否 |  |  | plugins/dm-dvp/src/inputs.ts:133 (error-arg) |
| `SCENARIO_BUDGET_INVALID` | 否 |  |  | packages/platform-runtime/src/execution-limits/scenario-budget.ts:42 (error-arg)<br>packages/platform-runtime/src/execution-limits/scenario-budget.ts:48 (error-arg) |
| `SCENARIO_DUPLICATE` | 否 |  |  | packages/platform-control/src/scenarios/scenario-registry.ts:48 (error-arg) |
| `SCENARIO_INVALID` | 否 |  |  | packages/platform-control/src/scenarios/scenario-schema.ts:126 (error-arg) |
| `SCENARIO_NOT_FOUND` | 否 |  |  | packages/platform-control/src/scenarios/scenario-registry.ts:57 (error-arg) |
| `SCENARIO_ROLE_UNKNOWN` | 否 |  |  | packages/platform-control/src/scenarios/scenario-registry.ts:46 (error-arg) |
| `SCENARIO_UNVERIFIED` | 否 |  |  | packages/platform-control/src/scenarios/scenario-registry.ts:50 (error-arg) |
| `SCHEDULER_BATCH_INVALID` | 否 |  |  | packages/platform-control/src/scheduler.ts:43 (error-arg) |
| `SCHEDULER_INTERVAL_INVALID` | 否 |  |  | packages/platform-control/src/scheduler.ts:37 (error-arg) |
| `SCHEDULER_LEASE_INVALID` | 否 |  |  | packages/platform-control/src/scheduler.ts:40 (error-arg) |
| `SCHEDULER_SPOT_CHECK_BATCH_INVALID` | 否 |  |  | packages/platform-control/src/scheduler.ts:49 (error-arg) |
| `SCHEMA_TARGET_UNKNOWN` | 否 |  |  | packages/platform-control/src/schema-ladder.ts:144 (error-arg) |
| `SEARCH_QUERY_INVALID` | 否 |  |  | packages/platform-control/src/service.ts:5516 (error-arg)<br>packages/platform-control/src/service.ts:5518 (error-arg) |
| `SERVICE_AUDIENCE_MISMATCH` | 否 |  |  | packages/platform-identity/src/enterprise/service-identity.ts:96 (code-property)<br>packages/platform-knowledge/src/http.ts:861 (code-property) |
| `SERVICE_DELEGATION_REVOKED` | 否 |  |  | packages/platform-control/src/identity/service-presentation.ts:97 (code-property) |
| `SERVICE_DELEGATION_SUBJECT_MISSING` | 否 |  |  | packages/platform-control/src/identity/service-presentation.ts:76 (code-property)<br>packages/platform-identity/src/enterprise/service-identity.ts:111 (code-property)<br>packages/platform-knowledge/src/http.ts:871 (code-property) |
| `SERVICE_PRESENTATION_ACCESS_DENIED` | 否 |  |  | packages/platform-control/src/identity/service-presentation.ts:106 (error-arg) |
| `SERVICE_PROJECT_NOT_VISIBLE` | 否 |  |  | packages/platform-control/src/identity/service-presentation.ts:90 (code-property) |
| `SERVICE_PURPOSE_NOT_ACCEPTED` | 否 |  |  | packages/platform-identity/src/enterprise/service-identity.ts:102 (code-property)<br>packages/platform-knowledge/src/http.ts:863 (code-property) |
| `SERVICE_PURPOSE_NOT_GRANTED` | 否 |  |  | packages/platform-identity/src/enterprise/service-identity.ts:99 (code-property)<br>packages/platform-knowledge/src/http.ts:862 (code-property) |
| `SERVICE_REGION_MISMATCH` | 否 |  |  | packages/platform-control/src/identity/service-presentation.ts:82 (code-property) |
| `SERVICE_SUBJECT_UNTRUSTED` | 否 |  |  | packages/platform-identity/src/enterprise/service-identity.ts:93 (code-property)<br>packages/platform-knowledge/src/http.ts:860 (code-property) |
| `SERVICE_TIME_INVALID` | 否 |  |  | packages/platform-identity/src/enterprise/service-identity.ts:108 (code-property)<br>packages/platform-knowledge/src/http.ts:868 (code-property) |
| `SESSION_OBSERVATION_UNAVAILABLE` | 否 |  |  | packages/platform-workbench/src/client/submission-observer.ts:154 (error-arg) |
| `SESSION_SUBJECT_REVOKED` | 是 | 治理主体已撤权：创建、派发、提交一律拒绝（ADR-0014 §5） | 403 | packages/platform-control/src/session-governance.ts:129 (error-arg) |
| `SHEET_NOT_FOUND` | 否 |  |  | plugins/dm-participants/src/index.ts:430 (error-arg) |
| `SHEET_READ_DENIED` | 否 |  |  | plugins/dm-listing/src/service.ts:114 (error-arg) |
| `SHEET_SELECTION_REQUIRED` | 否 |  |  | plugins/dm-listing/src/index.ts:622 (error-arg)<br>plugins/dm-listing/src/service.ts:108 (error-arg) |
| `SHEET_TOO_LARGE_USE_WINDOW` | 否 |  |  | plugins/dm-dvp/src/inputs.ts:316 (error-arg) |
| `SIGNING_ROLE_ABSENT` | 否 |  |  | packages/platform-control/src/fault/fault-catalog.ts:115 (code-property) |
| `SIGNOFF_CLASS_MISSING` | 否 |  |  | packages/platform-control/src/release/signoff-classification.ts:89 (code-property)<br>packages/platform-control/src/release/signoff-classification.ts:116 (error-arg) |
| `SIGNOFF_MACHINE_TICKET_MANUAL_SIGN` | 否 |  |  | packages/platform-control/src/release/signoff-classification.ts:113 (error-arg) |
| `SIGNOFF_MACHINE_TICKET_NAMED_SIGNER` | 否 |  |  | packages/platform-control/src/release/signoff-classification.ts:73 (code-property) |
| `SIGNOFF_PROXY_SUBJECT_REJECTED` | 否 |  |  | packages/platform-control/src/release/signoff-classification.ts:119 (error-arg) |
| `SIGNOFF_SIGNER_TICKET_NAMED_SIGNER_MISSING` | 否 |  |  | packages/platform-control/src/release/signoff-classification.ts:82 (code-property) |
| `SLO_DRILL_INVALID` | 否 |  |  | packages/platform-control/src/enterprise/slo-drills.ts:57 (error-arg)<br>packages/platform-control/src/enterprise/slo-drills.ts:60 (error-arg)<br>packages/platform-control/src/enterprise/slo-drills.ts:63 (error-arg)<br>packages/platform-control/src/enterprise/slo-drills.ts:66 (error-arg)<br>packages/platform-control/src/enterprise/slo-drills.ts:75 (error-arg)<br>packages/platform-control/src/enterprise/slo-drills.ts:77 (error-arg)<br>packages/platform-control/src/enterprise/slo-drills.ts:79 (error-arg)<br>packages/platform-control/src/enterprise/slo-drills.ts:82 (error-arg) |
| `SLO_DRILL_SERVICE_UNAVAILABLE` | 否 |  |  | packages/platform-control/src/http.ts:825 (error-arg) |
| `SLO_TARGETS_INVALID` | 否 |  |  | packages/platform-control/src/enterprise/slo-targets.ts:68 (error-arg)<br>packages/platform-control/src/enterprise/slo-targets.ts:70 (error-arg)<br>packages/platform-control/src/enterprise/slo-targets.ts:76 (error-arg)<br>packages/platform-control/src/enterprise/slo-targets.ts:78 (error-arg)<br>packages/platform-control/src/enterprise/slo-targets.ts:80 (error-arg)<br>packages/platform-control/src/enterprise/slo-targets.ts:84 (error-arg) |
| `SOURCE_LIST_INCOMPLETE` | 否 |  |  | packages/platform-runtime/src/formation/finalize.ts:35 (code-property) |
| `SPEC_NOT_FOUND` | 否 |  |  | packages/platform-viz/src/render.ts:47 (error-arg)<br>plugins/dm-viz/src/index.ts:730 (code-property) |
| `SPOT_CHECK_ALREADY_VERDICTED` | 否 |  |  | packages/platform-control/src/autonomy/spot-check-store.ts:270 (error-arg) |
| `SPOT_CHECK_INPUT_INVALID` | 否 |  |  | packages/platform-control/src/autonomy/spot-check-routes.ts:105 (error-arg) |
| `SPOT_CHECK_MISJUDGMENT_INPUT_INVALID` | 否 |  |  | packages/platform-control/src/autonomy/spot-check-misjudgment.ts:131 (error-arg)<br>packages/platform-control/src/autonomy/spot-check-misjudgment.ts:311 (error-arg) |
| `SPOT_CHECK_NOT_FOUND` | 否 |  |  | packages/platform-control/src/autonomy/spot-check-misjudgment.ts:296 (error-arg)<br>packages/platform-control/src/autonomy/spot-check-store.ts:269 (error-arg)<br>packages/platform-control/src/autonomy/spot-check-store.ts:292 (error-arg) |
| `SPOT_CHECK_NOT_MISJUDGED` | 否 |  |  | packages/platform-control/src/autonomy/spot-check-misjudgment.ts:302 (error-arg)<br>packages/platform-control/src/autonomy/spot-check-misjudgment.ts:337 (error-arg)<br>packages/platform-control/src/autonomy/spot-check-store.ts:293 (error-arg) |
| `SPOT_CHECK_PLAN_MISSING` | 否 |  |  | packages/platform-control/src/autonomy/spot-check-misjudgment.ts:304 (error-arg) |
| `SPOT_CHECK_POLICY_UNAVAILABLE` | 否 |  |  | packages/platform-control/src/http.ts:530 (error-arg) |
| `SPOT_CHECK_RATE_INVALID` | 否 |  |  | packages/platform-runtime/src/decision/spot-check.ts:51 (error-arg)<br>packages/platform-runtime/src/decision/spot-check.ts:59 (error-arg) |
| `SPOT_CHECK_ROW_INVALID` | 否 |  |  | packages/platform-control/src/autonomy/spot-check-store.ts:93 (error-arg) |
| `SPOT_CHECK_SEED_MISSING` | 否 |  |  | packages/platform-runtime/src/decision/spot-check.ts:47 (error-arg) |
| `STALE_ATTEMPT_SUBMISSION` | 否 |  |  | packages/platform-runtime/src/formation/step-claim.ts:67 (code-property)<br>packages/platform-runtime/src/formation/step-claim.ts:89 (code-property) |
| `STALE_LEASE` | 是 | 租约/epoch 过期写入 | 409 | packages/platform-control/src/service.ts:11009 (error-arg)<br>packages/platform-control/src/service.ts:11018 (error-arg)<br>packages/platform-control/src/service.ts:11033 (error-arg)<br>packages/platform-control/src/service.ts:11040 (error-arg) |
| `STEP_NOT_DEGRADABLE` | 否 |  |  | packages/platform-runtime/src/formation/degradation.ts:14 (code-property) |
| `STEP_NOT_FOUND` | 否 |  |  | packages/platform-runtime/src/formation/degradation.ts:11 (code-property)<br>packages/platform-runtime/src/formation/scheduling.ts:56 (code-property)<br>packages/platform-runtime/src/formation/step-claim.ts:46 (code-property)<br>packages/platform-runtime/src/formation/step-claim.ts:65 (code-property)<br>packages/platform-runtime/src/formation/step-claim.ts:87 (code-property) |
| `STEP_NOT_UNKNOWN` | 否 |  |  | packages/platform-runtime/src/formation/step-claim.ts:92 (code-property) |
| `STEPS_NOT_TERMINAL` | 否 |  |  | packages/platform-runtime/src/formation/finalize.ts:29 (code-property) |
| `STOP_PROPAGATION_ACTIVE` | 否 |  |  | packages/platform-control/src/autonomy/decision-policy.ts:237 (code-property) |
| `STORE_CLOSING` | 否 |  |  | plugins/dm-listing/src/storage.ts:18 (error-arg) |
| `STORE_PATH_CHANGED` | 否 |  |  | plugins/dm-listing/src/storage.ts:26 (error-arg)<br>plugins/dm-listing/src/storage.ts:31 (error-arg)<br>plugins/dm-listing/src/task-outbox.ts:20 (error-arg)<br>plugins/dm-listing/src/task-outbox.ts:23 (error-arg) |
| `STORE_VERSION_UNSUPPORTED` | 否 |  |  | plugins/dm-listing/src/storage.ts:36 (error-arg) |
| `SUBJECT_DATA_BLOCKED` | 否 |  |  | packages/platform-control/src/fault/fault-catalog.ts:65 (code-property)<br>packages/platform-control/src/service.ts:10231 (error-arg) |
| `SUBMISSION_INVALID` | 否 |  |  | packages/platform-control/src/submissions.ts:26 (error-arg)<br>packages/platform-control/src/submissions.ts:51 (error-arg)<br>packages/platform-control/src/submissions.ts:56 (error-arg)<br>packages/platform-control/src/submissions.ts:94 (error-arg)<br>packages/platform-control/src/submissions.ts:138 (error-arg) |
| `SUBMISSION_NOT_FOUND` | 否 |  |  | packages/platform-control/src/service.ts:5696 (error-arg)<br>packages/platform-control/src/service.ts:5707 (error-arg)<br>packages/platform-control/src/service.ts:5718 (error-arg)<br>packages/platform-control/src/submissions.ts:124 (error-arg) |
| `SUBMISSION_REQUEST_REUSED` | 否 |  |  | packages/platform-control/src/submissions.ts:66 (error-arg) |
| `SUBMISSION_SESSION_NOT_BOUND` | 否 |  |  | packages/platform-control/src/service.ts:5688 (error-arg) |
| `SUBMISSION_STATE_STALE` | 否 |  |  | packages/platform-control/src/session-governance.ts:82 (error-arg)<br>packages/platform-control/src/submissions.ts:146 (error-arg) |
| `SUBMISSION_SUBMITTER_MISMATCH` | 否 |  |  | packages/platform-control/src/service.ts:5677 (error-arg) |
| `SUITE_ADMISSION_INVALID` | 否 |  |  | packages/platform-knowledge/src/validation/suite-drafting.ts:143 (error-arg) |
| `SUITE_APPROVAL_INVALID` | 否 |  |  | packages/platform-knowledge/src/validation/suite-drafting.ts:114 (error-arg)<br>packages/platform-knowledge/src/validation/suite-drafting.ts:116 (error-arg) |
| `SUITE_APPROVAL_NOT_INDEPENDENT` | 否 |  |  | packages/platform-knowledge/src/validation/suite-drafting.ts:117 (error-arg)<br>packages/platform-knowledge/src/validation/suite-drafting.ts:146 (error-arg) |
| `SUITE_CLAIM_COVERAGE_MISSING` | 否 |  |  | packages/platform-knowledge/src/validation/suite-drafting.ts:75 (error-arg)<br>packages/platform-knowledge/src/validation/suite-drafting.ts:120 (error-arg)<br>packages/platform-knowledge/src/validation/suite-drafting.ts:175 (error-arg) |
| `SUITE_CLAIM_SET_MISMATCH` | 否 |  |  | packages/platform-knowledge/src/validation/suite-drafting.ts:176 (error-arg) |
| `SUITE_CONTENT_DIGEST_MISMATCH` | 否 |  |  | packages/platform-knowledge/src/validation/suite-drafting.ts:177 (error-arg) |
| `SUITE_DIGEST_MISMATCH` | 否 |  |  | packages/platform-knowledge/src/validation/suite-drafting.ts:121 (error-arg)<br>packages/platform-knowledge/src/validation/suite-drafting.ts:156 (error-arg) |
| `SUITE_DRAFT_INVALID` | 否 |  |  | packages/platform-knowledge/src/validation/suite-drafting.ts:58 (error-arg)<br>packages/platform-knowledge/src/validation/suite-drafting.ts:70 (error-arg)<br>packages/platform-knowledge/src/validation/suite-drafting.ts:71 (error-arg)<br>packages/platform-knowledge/src/validation/suite-drafting.ts:72 (error-arg)<br>packages/platform-knowledge/src/validation/suite-drafting.ts:73 (error-arg)<br>packages/platform-knowledge/src/validation/suite-drafting.ts:74 (error-arg)<br>packages/platform-knowledge/src/validation/suite-drafting.ts:83 (error-arg) |
| `SUITE_NOT_APPROVED` | 否 |  |  | packages/platform-knowledge/src/validation/suite-drafting.ts:145 (error-arg) |
| `SUITE_PERTURBATION_CASE_MISSING` | 否 |  |  | packages/platform-knowledge/src/validation/suite-drafting.ts:119 (error-arg)<br>packages/platform-knowledge/src/validation/suite-drafting.ts:157 (error-arg) |
| `SUITE_VERSION_SIGNATURE_MISMATCH` | 否 |  |  | packages/platform-knowledge/src/validation/suite-drafting.ts:147 (error-arg)<br>packages/platform-knowledge/src/validation/suite-drafting.ts:148 (error-arg)<br>packages/platform-knowledge/src/validation/suite-drafting.ts:155 (error-arg) |
| `SYNTHETIC_CONTRACT_PASSED` | 否 |  |  | plugins/dm-listing/src/checker.ts:65 (code-property) |
| `TASK_OUTBOX_CORRUPT` | 否 |  |  | plugins/dm-listing/src/task-outbox.ts:27 (error-arg) |
| `TASK_STATE_INVALID` | 否 |  |  | plugins/dm-listing/src/service.ts:32 (error-arg)<br>plugins/dm-listing/src/service.ts:35 (error-arg)<br>plugins/dm-listing/src/service.ts:36 (error-arg) |
| `TASK_STATE_TOO_LARGE` | 否 |  |  | plugins/dm-listing/src/storage.ts:58 (error-arg) |
| `TASK_VERSION_STALE` | 否 |  |  | plugins/dm-listing/src/service.ts:111 (error-arg)<br>plugins/dm-listing/src/service.ts:178 (error-arg)<br>plugins/dm-listing/src/service.ts:228 (error-arg)<br>plugins/dm-listing/src/storage.ts:66 (error-arg) |
| `TEMPLATE_ASSET_EMPTY` | 否 |  |  | plugins/dm-dvp/src/write.ts:584 (error-arg)<br>plugins/dm-dvp/src/write.ts:592 (error-arg) |
| `TEMPLATE_ASSET_INVALID_BASE64` | 否 |  |  | packages/platform-knowledge/src/service.ts:2188 (error-arg)<br>packages/platform-knowledge/src/service.ts:2193 (error-arg)<br>plugins/dm-dvp/src/write.ts:587 (error-arg) |
| `TEMPLATE_ASSET_REQUIRED` | 否 |  |  | packages/platform-knowledge/src/service.ts:2184 (error-arg)<br>packages/platform-knowledge/src/service.ts:2195 (error-arg) |
| `TEMPLATE_ASSET_TOO_LARGE` | 是 | 模板资产超冻结上限（新增统一，H01-02） | 413 | packages/platform-knowledge/src/service.ts:2186 (error-arg)<br>packages/platform-knowledge/src/service.ts:2196 (error-arg)<br>plugins/dm-dvp/src/write.ts:589 (error-arg)<br>plugins/dm-dvp/src/write.ts:594 (error-arg) |
| `TEMPLATE_BAD_CHANGE_MARK_STYLE` | 否 |  |  | plugins/dm-dvp/src/input.ts:494 (error-arg) |
| `TEMPLATE_BAD_DISCREPANCY_TAIL` | 否 |  |  | plugins/dm-dvp/src/input.ts:481 (error-arg) |
| `TEMPLATE_BAD_FIELD_LEVEL_LAYOUT` | 否 |  |  | plugins/dm-dvp/src/input.ts:479 (error-arg) |
| `TEMPLATE_BAD_GOVERNANCE_ORDER` | 否 |  |  | plugins/dm-dvp/src/input.ts:467 (error-arg) |
| `TEMPLATE_BAD_MANUAL_REVIEW_NOTE` | 否 |  |  | plugins/dm-dvp/src/input.ts:475 (error-arg) |
| `TEMPLATE_BAD_PATH` | 否 |  |  | plugins/dm-dvp/src/input.ts:502 (error-arg) |
| `TEMPLATE_BAD_SHEET_HEADERS` | 否 |  |  | plugins/dm-dvp/src/input.ts:484 (error-arg)<br>plugins/dm-dvp/src/input.ts:486 (error-arg)<br>plugins/dm-dvp/src/input.ts:489 (error-arg) |
| `TEMPLATE_BAD_SHEET_ORDER` | 否 |  |  | plugins/dm-dvp/src/input.ts:498 (error-arg) |
| `TEMPLATE_BAD_TEMPLATE_MAPPING` | 否 |  |  | plugins/dm-dvp/src/input.ts:506 (error-arg)<br>plugins/dm-dvp/src/input.ts:510 (error-arg)<br>plugins/dm-dvp/src/input.ts:511 (error-arg)<br>plugins/dm-dvp/src/input.ts:514 (error-arg)<br>plugins/dm-dvp/src/input.ts:517 (error-arg)<br>plugins/dm-dvp/src/input.ts:522 (error-arg)<br>plugins/dm-dvp/src/input.ts:525 (error-arg) |
| `TEMPLATE_DIGEST_INVALID` | 否 |  |  | plugins/dm-dvp/src/write.ts:582 (error-arg) |
| `TEMPLATE_DIGEST_MISMATCH` | 否 |  |  | packages/platform-knowledge/src/service.ts:2198 (error-arg)<br>plugins/dm-dvp/src/write.ts:598 (error-arg) |
| `TEMPLATE_FILE_NOT_FOUND` | 否 |  |  | plugins/dm-dvp/src/write.ts:646 (error-arg) |
| `TEMPLATE_META_INVALID` | 否 |  |  | packages/platform-knowledge/src/service.ts:2201 (error-arg) |
| `TEMPLATE_NOT_XLSX` | 否 |  |  | plugins/dm-dvp/src/template-xlsx.ts:300 (error-arg)<br>plugins/dm-dvp/src/template-xlsx.ts:302 (error-arg)<br>plugins/dm-dvp/src/write.ts:645 (error-arg) |
| `TEMPLATE_PIN_MISMATCH` | 否 |  |  | plugins/dm-dvp/src/write.ts:580 (error-arg) |
| `TEMPLATE_PLUGIN_ID_REQUIRED` | 否 |  |  | packages/platform-knowledge/src/service.ts:2183 (error-arg)<br>packages/platform-knowledge/src/service.ts:2256 (error-arg) |
| `TEMPLATE_REGISTRY_EMPTY` | 否 |  |  | plugins/dm-dvp/src/write.ts:572 (error-arg) |
| `TEMPLATE_UNRESOLVED` | 否 |  |  | plugins/dm-dvp/src/index.ts:1363 (error-arg)<br>plugins/dm-dvp/src/write.ts:578 (error-arg) |
| `TEMPLATE_VERSION_INVALID` | 否 |  |  | packages/platform-knowledge/src/service.ts:2257 (error-arg)<br>plugins/dm-dvp/src/write.ts:576 (error-arg) |
| `TEMPLATE_VERSION_NOT_FOUND` | 否 |  |  | packages/platform-knowledge/src/pg/store/templates.ts:155 (error-arg)<br>packages/platform-knowledge/src/store.ts:3534 (error-arg) |
| `TENANT_ALREADY_REGISTERED` | 否 |  |  | packages/platform-identity/src/enterprise/tenant-directory.ts:132 (error-arg) |
| `TENANT_CHANGE_INVALID` | 否 |  |  | packages/platform-identity/src/enterprise/tenant-directory.ts:145 (error-arg)<br>packages/platform-identity/src/enterprise/tenant-directory.ts:147 (error-arg) |
| `TENANT_DIRECTORY_EXISTS` | 否 |  |  | packages/platform-control/src/enterprise/tenant-directory.ts:108 (error-arg) |
| `TENANT_DIRECTORY_NOT_FOUND` | 否 |  |  | packages/platform-control/src/enterprise/tenant-directory.ts:95 (error-arg) |
| `TENANT_DIRECTORY_VERSION_CONFLICT` | 否 |  |  | packages/platform-control/src/enterprise/tenant-directory.ts:123 (error-arg)<br>packages/platform-control/src/enterprise/tenant-directory.ts:133 (error-arg) |
| `TENANT_NOT_REGISTERED` | 否 |  |  | packages/platform-identity/src/enterprise/tenant-directory.ts:150 (error-arg)<br>packages/platform-identity/src/enterprise/tenant-directory.ts:191 (error-arg)<br>packages/platform-identity/src/enterprise/tenant-directory.ts:223 (error-arg) |
| `TENANT_REGION_REQUIRED` | 否 |  |  | packages/platform-control/src/autonomy/decision-policy.ts:229 (code-property) |
| `TENANT_REGISTRATION_INCOMPLETE` | 否 |  |  | packages/platform-identity/src/enterprise/tenant-directory.ts:129 (error-arg) |
| `TENANT_SCOPE_KEY_INVALID` | 否 |  |  | packages/platform-identity/src/enterprise/tenant-directory.ts:172 (error-arg) |
| `TOO_MANY_CELLS` | 否 |  |  | packages/platform-workbook/src/index.js:188 (error-arg)<br>packages/platform-workbook/src/index.js:294 (error-arg)<br>packages/platform-workbook/src/index.js:344 (error-arg)<br>packages/platform-workbook/src/index.js:385 (error-arg)<br>packages/platform-workbook/src/index.ts:146 (error-arg)<br>packages/platform-workbook/src/index.ts:216 (error-arg)<br>packages/platform-workbook/src/index.ts:252 (error-arg)<br>packages/platform-workbook/src/index.ts:283 (error-arg) |
| `TOO_MANY_RULES` | 否 |  |  | plugins/dm-dvp/src/rules.ts:251 (error-arg) |
| `TOOL_NOT_GRANTED` | 否 |  |  | packages/platform-runtime/src/credential/verify.ts:64 (error-arg) |
| `TRACK_RECORD_QUERY_INVALID` | 否 |  |  | packages/platform-control/src/http.ts:1467 (error-arg)<br>packages/platform-control/src/service.ts:9709 (error-arg) |
| `TRAILING_TOKENS` | 否 |  |  | plugins/dm-dvp/src/firewhen.ts:89 (code-property) |
| `TRAINING_ARM_AUTH_REQUIRED` | 是 | 无受权实验策略+已批准 arm 却请求 OFF 臂 | 403 | packages/platform-control/src/service.ts:6016 (error-arg)<br>packages/platform-control/src/service.ts:6020 (error-arg) |
| `TRAINING_ARM_DUPLICATE` | 否 |  |  | packages/platform-control/src/training.ts:772 (error-arg) |
| `TRAINING_ARM_LIMIT` | 否 |  |  | packages/platform-control/src/training.ts:773 (error-arg) |
| `TRAINING_ARM_NOT_FOUND` | 否 |  |  | packages/platform-control/src/training.ts:738 (error-arg)<br>packages/platform-control/src/training.ts:806 (error-arg)<br>packages/platform-control/src/training.ts:850 (error-arg)<br>packages/platform-control/src/training.ts:858 (error-arg) |
| `TRAINING_ARM_OFF_SNAPSHOT_FORBIDDEN` | 否 |  |  | packages/platform-control/src/training.ts:819 (error-arg) |
| `TRAINING_ARM_ON_SNAPSHOT_REQUIRED` | 否 |  |  | packages/platform-control/src/training.ts:822 (error-arg) |
| `TRAINING_ARM_SCORE_NOT_ALLOWED` | 否 |  |  | packages/platform-control/src/training.ts:859 (error-arg) |
| `TRAINING_ARM_STATE_INVALID` | 否 |  |  | packages/platform-control/src/service.ts:6025 (error-arg)<br>packages/platform-control/src/service.ts:6028 (error-arg)<br>packages/platform-control/src/service.ts:6029 (error-arg)<br>packages/platform-control/src/service.ts:6030 (error-arg) |
| `TRAINING_BASELINE_FREEZE_NOT_ALLOWED` | 否 |  |  | packages/platform-control/src/training.ts:522 (error-arg) |
| `TRAINING_BASELINE_RECOMPUTE_NOT_ALLOWED` | 否 |  |  | packages/platform-control/src/training.ts:538 (error-arg) |
| `TRAINING_COVERAGE_INVALID` | 否 |  |  | packages/platform-control/src/training.ts:650 (error-arg) |
| `TRAINING_FORMATION_INVALID` | 否 |  |  | packages/platform-control/src/training.ts:570 (error-arg) |
| `TRAINING_HELDOUT_LEAKED` | 是 | 训练/开发引用样本与留出集有交集：泛化验收被污染，拒绝立项（TRN-01） | 409 | packages/platform-control/src/training/experiment-attribution.ts:132 (code-property) |
| `TRAINING_INPUT_INVALID` | 否 |  |  | packages/platform-control/src/training/training-http-service.ts:142 (error-arg)<br>packages/platform-control/src/training/training-routes.ts:163 (error-arg) |
| `TRAINING_NOT_FOUND` | 否 |  |  | packages/platform-control/src/training/training-http-service.ts:211 (error-arg)<br>packages/platform-control/src/training/training-http-service.ts:338 (error-arg) |
| `TRAINING_PROJECT_INPUT_INVALID` | 否 |  |  | packages/platform-control/src/training.ts:479 (error-arg)<br>packages/platform-control/src/training.ts:482 (error-arg) |
| `TRAINING_PROJECT_NOT_FOUND` | 否 |  |  | packages/platform-control/src/training.ts:461 (error-arg) |
| `TRAINING_PROJECT_SUSPENDED` | 否 |  |  | packages/platform-control/src/fault/fault-catalog.ts:79 (code-property)<br>packages/platform-control/src/training.ts:629 (error-arg) |
| `TRAINING_REVISION_STALE` | 否 |  |  | packages/platform-control/src/training/training-http-service.ts:345 (error-arg) |
| `TRAINING_ROUND_EXISTS` | 否 |  |  | packages/platform-control/src/training.ts:567 (error-arg) |
| `TRAINING_ROUND_NOT_ALLOWED` | 否 |  |  | packages/platform-control/src/training.ts:565 (error-arg) |
| `TRAINING_ROUND_NOT_FOUND` | 否 |  |  | packages/platform-control/src/training.ts:466 (error-arg) |
| `TRAINING_SCORE_COLUMN_INVALID` | 否 |  |  | packages/platform-control/src/training.ts:841 (error-arg)<br>packages/platform-control/src/training.ts:861 (error-arg) |
| `TRAINING_SERVICE_UNAVAILABLE` | 否 |  |  | packages/platform-control/src/http.ts:2663 (error-arg) |
| `UNCLOSED_STRING` | 否 |  |  | plugins/dm-dvp/src/firewhen.ts:50 (code-property) |
| `UNEXPECTED_CHARACTER` | 否 |  |  | plugins/dm-dvp/src/firewhen.ts:64 (code-property) |
| `UNKNOWN_SHEET` | 否 |  |  | packages/platform-workbook/src/index.js:233 (error-arg)<br>packages/platform-workbook/src/index.js:285 (error-arg)<br>packages/platform-workbook/src/index.js:380 (error-arg)<br>packages/platform-workbook/src/index.ts:173 (error-arg)<br>packages/platform-workbook/src/index.ts:209 (error-arg)<br>packages/platform-workbook/src/index.ts:279 (error-arg)<br>plugins/dm-dvp/src/inputs.ts:309 (error-arg) |
| `UNKNOWN_WORKSPACE` | 否 |  |  | plugins/dm-listing/src/service.ts:30 (error-arg) |
| `UNSAFE_ARCHIVE` | 否 |  |  | packages/platform-workbook/src/index.js:80 (error-arg)<br>packages/platform-workbook/src/index.ts:66 (error-arg) |
| `UNSUPPORTED_VALIDATION_OP` | 否 |  |  | plugins/dm-dvp/src/knowledge-validators.ts:187 (error-arg)<br>plugins/dm-listing/src/knowledge-validators.ts:92 (error-arg)<br>plugins/dm-listing/src/knowledge-validators.ts:126 (error-arg)<br>plugins/dm-listing/src/knowledge-validators.ts:181 (error-arg) |
| `UNSUPPORTED_XML` | 否 |  |  | packages/platform-workbook/src/index.js:36 (error-arg)<br>packages/platform-workbook/src/index.ts:38 (error-arg) |
| `UPGRADE_GATE_LEDGER_UNAVAILABLE` | 否 |  |  | packages/platform-control/src/http.ts:1355 (error-arg) |
| `UPGRADE_GATE_RECORD_INVALID` | 否 |  |  | packages/platform-control/src/release/upgrade-gate.ts:88 (error-arg)<br>packages/platform-control/src/release/upgrade-gate.ts:91 (error-arg)<br>packages/platform-control/src/release/upgrade-gate.ts:152 (error-arg)<br>packages/platform-control/src/release/upgrade-gate.ts:154 (error-arg)<br>packages/platform-control/src/release/upgrade-gate.ts:155 (error-arg)<br>packages/platform-control/src/release/upgrade-gate.ts:170 (error-arg)<br>packages/platform-control/src/release/upgrade-gate.ts:172 (error-arg)<br>packages/platform-control/src/release/upgrade-gate.ts:173 (error-arg) |
| `USAGE_FACT_INVALID` | 否 |  |  | packages/platform-knowledge/src/pg/store/usage-facts.ts:49 (error-arg)<br>packages/platform-knowledge/src/pg/store/usage-facts.ts:50 (error-arg)<br>packages/platform-knowledge/src/pg/store/usage-facts.ts:80 (error-arg)<br>packages/platform-knowledge/src/service.ts:2703 (error-arg)<br>packages/platform-knowledge/src/usage/usage-fact-ledger.ts:66 (error-arg)<br>packages/platform-knowledge/src/usage/usage-fact-ledger.ts:67 (error-arg)<br>packages/platform-knowledge/src/usage/usage-fact-ledger.ts:98 (error-arg) |
| `USAGE_REPORT_IDEMPOTENCY_CONFLICT` | 否 |  |  | packages/platform-control/src/integration/usage-report-service.ts:288 (error-arg) |
| `USAGE_REPORT_INVALID` | 否 |  |  | packages/platform-control/src/integration/usage-report-service.ts:120 (error-arg)<br>packages/platform-control/src/integration/usage-report-service.ts:123 (error-arg)<br>packages/platform-control/src/integration/usage-report-service.ts:126 (error-arg)<br>packages/platform-control/src/integration/usage-report-service.ts:128 (error-arg)<br>packages/platform-control/src/integration/usage-report-service.ts:130 (error-arg)<br>packages/platform-control/src/integration/usage-report-service.ts:133 (error-arg)<br>packages/platform-control/src/integration/usage-report-service.ts:138 (error-arg)<br>packages/platform-control/src/integration/usage-report-service.ts:141 (error-arg)<br>packages/platform-control/src/integration/usage-report-service.ts:145 (error-arg)<br>packages/platform-control/src/integration/usage-report-service.ts:149 (error-arg) |
| `VALIDITY_INVALID` | 否 |  |  | packages/platform-runtime/src/decision/decision-package.ts:139 (error-arg) |
| `VIZ_IO_ERROR` | 否 |  |  | plugins/dm-viz/src/index.ts:222 (error-arg) |
| `VIZ_OPERATION_CANCELLED` | 否 |  |  | plugins/dm-viz/src/index.ts:213 (error-arg) |
| `VIZ_OPERATION_FAILED` | 否 |  |  | plugins/dm-viz/src/index.ts:223 (error-arg) |
| `VIZ_PATH_NOT_FOUND` | 否 |  |  | plugins/dm-viz/src/index.ts:221 (error-arg) |
| `VIZ_PERMISSION_DENIED` | 否 |  |  | plugins/dm-viz/src/index.ts:220 (error-arg) |
| `WAIT_POLICY_TIME_INVALID` | 否 |  |  | packages/platform-control/src/autonomy/wait-policy.ts:50 (error-arg) |
| `WAIT_POLICY_UNKNOWN` | 否 |  |  | packages/platform-control/src/autonomy/wait-policy.ts:60 (error-arg) |
| `WINDOW_INCOMPLETE` | 否 |  |  | plugins/dm-dvp/src/index.ts:1293 (error-arg) |
| `WINDOW_INVALID` | 否 |  |  | plugins/dm-dvp/src/inputs.ts:286 (error-arg) |
| `WORK_ACTIVE_RUN_EXISTS` | 否 |  |  | packages/platform-control/src/formation-executor/formation-service.ts:251 (error-arg)<br>packages/platform-control/src/runs.ts:167 (error-arg)<br>packages/platform-control/src/works.ts:141 (error-arg) |
| `WORK_ARCHIVED` | 否 |  |  | packages/platform-control/src/service.ts:3826 (error-arg)<br>packages/platform-control/src/service.ts:5566 (error-arg)<br>packages/platform-control/src/service.ts:5782 (error-arg)<br>packages/platform-control/src/service.ts:6191 (error-arg)<br>packages/platform-control/src/service.ts:7643 (error-arg) |
| `WORK_BASELINE_INVALID` | 否 |  |  | packages/platform-knowledge/src/baseline/work-baseline.ts:155 (error-arg)<br>packages/platform-knowledge/src/baseline/work-baseline.ts:158 (error-arg)<br>packages/platform-knowledge/src/baseline/work-baseline.ts:166 (error-arg)<br>packages/platform-knowledge/src/baseline/work-baseline.ts:172 (error-arg)<br>packages/platform-knowledge/src/baseline/work-baseline.ts:179 (error-arg)<br>packages/platform-knowledge/src/baseline/work-baseline.ts:185 (error-arg)<br>packages/platform-knowledge/src/baseline/work-baseline.ts:191 (error-arg)<br>packages/platform-knowledge/src/baseline/work-baseline.ts:220 (error-arg)<br>packages/platform-knowledge/src/baseline/work-baseline.ts:253 (error-arg) |
| `WORK_BASELINE_NOT_FOUND` | 否 |  |  | packages/platform-knowledge/src/baseline/work-baseline.ts:405 (error-arg) |
| `WORK_BATCH_INVALID` | 否 |  |  | packages/platform-control/src/service.ts:5346 (error-arg)<br>packages/platform-control/src/service.ts:5350 (error-arg) |
| `WORK_CANCEL_INVALID` | 是 | 取消登记字段不合法（ORC-02） | 400 | packages/platform-control/src/autonomy/work-cancel.ts:32 (error-arg)<br>packages/platform-control/src/autonomy/work-cancel.ts:34 (error-arg)<br>packages/platform-control/src/autonomy/work-cancel.ts:40 (error-arg) |
| `WORK_CANCELLED` | 是 | Work 级持久取消后仍派发新活（ORC-02） | 409 | packages/platform-control/src/service.ts:6128 (error-arg) |
| `WORK_COMMENT_ALREADY_EXISTS` | 否 |  |  | packages/platform-control/src/collaboration/work-comment-store.ts:105 (error-arg)<br>packages/platform-control/src/pg/store/work-crud.ts:234 (error-arg) |
| `WORK_COMMENT_INVALID` | 否 |  |  | packages/platform-control/src/collaboration/work-collab-service.ts:276 (error-arg)<br>packages/platform-control/src/collaboration/work-comment-store.ts:77 (error-arg)<br>packages/platform-control/src/collaboration/work-comment-store.ts:79 (error-arg)<br>packages/platform-control/src/collaboration/work-comment-store.ts:86 (error-arg)<br>packages/platform-control/src/collaboration/work-comment-store.ts:177 (error-arg)<br>packages/platform-control/src/collaboration/work-comment-store.ts:180 (error-arg)<br>packages/platform-control/src/pg/store/work-crud.ts:52 (error-arg)<br>packages/platform-control/src/pg/store/work-crud.ts:54 (error-arg)<br>packages/platform-control/src/pg/store/work-crud.ts:61 (error-arg)<br>packages/platform-control/src/pg/store/work-crud.ts:256 (error-arg)<br>packages/platform-control/src/pg/store/work-crud.ts:259 (error-arg) |
| `WORK_COMMENT_NOT_FOUND` | 否 |  |  | packages/platform-control/src/collaboration/work-comment-store.ts:139 (error-arg)<br>packages/platform-control/src/collaboration/work-comment-store.ts:161 (error-arg) |
| `WORK_COMMENT_WITHDRAWN` | 否 |  |  | packages/platform-control/src/collaboration/work-comment-store.ts:140 (error-arg) |
| `WORK_CONTEXT_INVALID` | 否 |  |  | packages/platform-workbench/src/work-context.ts:62 (error-arg) |
| `WORK_CONTEXT_NOT_BOUND` | 否 |  |  | packages/platform-control/src/service.ts:5818 (error-arg) |
| `WORK_DRAFT_INVALID` | 否 |  |  | packages/platform-control/src/service.ts:5332 (error-arg) |
| `WORK_DRAFT_REVISION_STALE` | 否 |  |  | packages/platform-control/src/service.ts:5335 (error-arg) |
| `WORK_INVALID` | 否 |  |  | packages/platform-control/src/collaboration/work-collab-routes.ts:73 (error-arg)<br>packages/platform-control/src/collaboration/work-collab-service.ts:96 (error-arg)<br>packages/platform-control/src/collaboration/work-sharing.ts:32 (error-arg)<br>packages/platform-control/src/collaboration/work-sharing.ts:61 (error-arg)<br>packages/platform-control/src/collaboration/work-sharing.ts:70 (error-arg)<br>packages/platform-control/src/collaboration/work-sharing.ts:73 (error-arg)<br>packages/platform-control/src/works.ts:24 (error-arg)<br>packages/platform-control/src/works.ts:33 (error-arg)<br>packages/platform-control/src/works.ts:35 (error-arg)<br>packages/platform-control/src/works.ts:38 (error-arg)<br>packages/platform-control/src/works.ts:41 (error-arg) |
| `WORK_NOT_FOUND` | 否 |  |  | packages/platform-control/src/pg/store/work-crud.ts:164 (error-arg)<br>packages/platform-control/src/pg/store/work-crud.ts:176 (error-arg)<br>packages/platform-control/src/store.ts:2361 (error-arg)<br>packages/platform-control/src/store.ts:2373 (error-arg)<br>packages/platform-control/src/works.ts:106 (error-arg) |
| `WORK_PAGE_INVALID` | 否 |  |  | packages/platform-control/src/pg/store/work-crud.ts:142 (error-arg)<br>packages/platform-control/src/service.ts:5466 (error-arg)<br>packages/platform-control/src/service.ts:5471 (error-arg)<br>packages/platform-control/src/store.ts:1639 (error-arg)<br>packages/platform-control/src/works.ts:119 (error-arg) |
| `WORK_REVIEWER_NOT_INDEPENDENT` | 否 |  |  | packages/platform-control/src/collaboration/work-sharing.ts:76 (error-arg) |
| `WORK_STATE_INVALID` | 否 |  |  | packages/platform-control/src/service.ts:5468 (error-arg)<br>packages/platform-control/src/works.ts:122 (error-arg) |
| `WORK_TITLE_INVALID` | 否 |  |  | packages/platform-control/src/collaboration/work-collab-service.ts:136 (error-arg) |
| `WORK_TRANSFER_INVALID` | 否 |  |  | packages/platform-control/src/collaboration/work-sharing.ts:62 (error-arg) |
| `WORKBENCH_UNAVAILABLE` | 否 |  |  | packages/platform-workbench/src/client/host-hardening.ts:63 (code-property)<br>packages/platform-workbench/src/client/host-hardening.ts:164 (code-property) |
| `WORKBOOK_NOT_FILE` | 否 |  |  | plugins/dm-dvp/src/parse.ts:75 (error-arg) |
| `WORKBOOK_NOT_FOUND` | 否 |  |  | plugins/dm-dvp/src/parse.ts:64 (error-arg) |
| `WORKBOOK_NOT_XLSX` | 否 |  |  | plugins/dm-dvp/src/parse.ts:77 (error-arg) |
| `WORKBOOK_OUTSIDE_DIRECTORY` | 否 |  |  | plugins/dm-dvp/src/parse.ts:66 (error-arg) |
| `WORKBOOK_VERSION_STALE` | 否 |  |  | plugins/dm-listing/src/service.ts:39 (error-arg) |
| `WORKER_ARTIFACT_INVALID` | 否 |  |  | packages/platform-control/src/worker.ts:347 (error-arg)<br>packages/platform-control/src/worker.ts:387 (error-arg) |
| `WORKER_ARTIFACT_MISSING` | 否 |  |  | packages/platform-control/src/artifact-verify.ts:55 (error-arg) |
| `WORKER_ARTIFACT_OUTSIDE_WORKSPACE` | 否 |  |  | packages/platform-control/src/worker.ts:341 (error-arg) |
| `WORKER_ARTIFACT_PATH_UNDECLARED` | 否 |  |  | packages/platform-control/src/artifact-verify.ts:51 (error-arg) |
| `WORKER_ARTIFACT_PATHS_MISSING` | 否 |  |  | packages/platform-control/src/artifact-verify.ts:44 (error-arg) |
| `WORKER_ARTIFACT_TOTAL_TOO_LARGE` | 否 |  |  | packages/platform-control/src/worker.ts:396 (error-arg) |
| `WORKER_CANCELLED` | 否 |  |  | packages/platform-control/src/worker.ts:826 (error-arg)<br>packages/platform-control/src/worker.ts:915 (error-arg) |
| `WORKER_CANCELLED_BEFORE_START` | 否 |  |  | packages/platform-control/src/worker.ts:762 (error-arg) |
| `WORKER_CANCELLED_WITHOUT_REQUEST` | 否 |  |  | packages/platform-control/src/service.ts:10103 (run-failure-reason) |
| `WORKER_CLEANUP_UNPROVEN` | 否 |  |  | packages/platform-control/src/service.ts:10053 (run-failure-reason) |
| `WORKER_CONFIG_INVALID` | 否 |  |  | packages/platform-control/src/child-worker.ts:242 (error-arg)<br>packages/platform-control/src/service.ts:1758 (error-arg)<br>packages/platform-control/src/worker.ts:633 (error-arg) |
| `WORKER_CONTRIBUTIONS_CONFLICT` | 否 |  |  | packages/platform-control/src/fault/fault-catalog.ts:93 (code-property) |
| `WORKER_CREDENTIAL_EXPIRED` | 否 |  |  | packages/platform-control/src/child-worker.ts:569 (error-arg)<br>packages/platform-control/src/fault/fault-catalog.ts:76 (code-property) |
| `WORKER_CREDENTIAL_INVALID` | 否 |  |  | packages/platform-control/src/child-worker.ts:197 (error-arg)<br>packages/platform-control/src/child-worker.ts:572 (error-arg)<br>packages/platform-control/src/child-worker.ts:579 (error-arg) |
| `WORKER_CREDENTIAL_NOT_ALLOWLISTED` | 否 |  |  | packages/platform-control/src/child-worker.ts:576 (error-arg) |
| `WORKER_DOMAIN_START_REFUSED` | 否 |  |  | packages/platform-control/src/execution-domain.ts:193 (error-arg) |
| `WORKER_DOMAIN_START_UNCONFIRMED` | 否 |  |  | packages/platform-control/src/execution-domain.ts:198 (error-arg) |
| `WORKER_DOMAIN_SUPERVISOR_INVALID` | 否 |  |  | packages/platform-control/src/execution-domain.ts:110 (error-arg) |
| `WORKER_DOMAIN_SUPERVISOR_MISSING` | 否 |  |  | packages/platform-control/src/execution-domain.ts:134 (error-arg) |
| `WORKER_DOMAIN_SUPERVISOR_SPAWN_FAILED` | 否 |  |  | packages/platform-control/src/execution-domain.ts:464 (error-arg)<br>packages/platform-control/src/fault/fault-catalog.ts:54 (code-property) |
| `WORKER_DOMAIN_SUPERVISOR_UNSUPPORTED` | 否 |  |  | packages/platform-control/src/child-worker.ts:600 (error-arg)<br>packages/platform-control/src/execution-domain.ts:454 (error-arg) |
| `WORKER_EGRESS_NOT_ALLOWLISTED` | 否 |  |  | packages/platform-control/src/child-worker.ts:172 (error-arg)<br>packages/platform-control/src/child-worker.ts:178 (error-arg) |
| `WORKER_ENVELOPE_CREDENTIAL_FIELD` | 否 |  |  | packages/platform-control/src/release-manifest.ts:315 (error-arg)<br>packages/platform-control/src/release-manifest.ts:367 (error-arg)<br>packages/platform-control/src/release-manifest.ts:390 (error-arg) |
| `WORKER_ENVELOPE_DEVELOPMENT_DOUBLE` | 否 |  |  | packages/platform-control/src/artifact-verify.ts:130 (error-arg) |
| `WORKER_ENVELOPE_EFFECTIVE_DIGEST_MISMATCH` | 否 |  |  | packages/platform-control/src/release-manifest.ts:498 (error-arg) |
| `WORKER_ENVELOPE_INVALID` | 否 |  |  | packages/platform-control/src/release-manifest.ts:303 (error-arg) |
| `WORKER_ENVELOPE_LOCK_MISSING` | 否 |  |  | packages/platform-control/src/artifact-verify.ts:161 (error-arg)<br>packages/platform-control/src/artifact-verify.ts:164 (error-arg) |
| `WORKER_ENVELOPE_LOCK_UNDECLARED` | 否 |  |  | packages/platform-control/src/artifact-verify.ts:174 (error-arg) |
| `WORKER_ENVELOPE_MISMATCH` | 否 |  |  | packages/platform-control/src/worker.ts:173 (error-arg) |
| `WORKER_ENVELOPE_SOURCE_DIGEST_MISMATCH` | 否 |  |  | packages/platform-control/src/release-manifest.ts:447 (error-arg) |
| `WORKER_ENVELOPE_UNKNOWN_FIELD` | 否 |  |  | packages/platform-control/src/release-manifest.ts:317 (error-arg) |
| `WORKER_EXIT_UNPROVEN` | 否 |  |  | packages/platform-control/src/service.ts:10053 (run-failure-reason) |
| `WORKER_FAILED` | 否 |  |  | packages/platform-control/src/service.ts:10152 (run-failure-reason) |
| `WORKER_LAUNCH_DUPLICATE` | 否 |  |  | packages/platform-control/src/worker.ts:527 (error-arg) |
| `WORKER_LAUNCH_NOT_STARTED` | 否 |  |  | packages/platform-control/src/service.ts:9031 (run-failure-reason)<br>packages/platform-control/src/service.ts:9169 (run-failure-reason) |
| `WORKER_LAUNCH_REFUSED` | 否 |  |  | packages/platform-control/src/service.ts:8913 (code-property) |
| `WORKER_LOOP_DEVIATION` | 否 |  |  | packages/platform-control/src/fault/fault-catalog.ts:83 (code-property) |
| `WORKER_MANIFEST_INVALID` | 否 |  |  | packages/platform-control/src/worker.ts:367 (error-arg)<br>packages/platform-control/src/worker.ts:373 (error-arg)<br>packages/platform-control/src/worker.ts:380 (error-arg)<br>packages/platform-control/src/worker.ts:391 (error-arg) |
| `WORKER_MODEL_ROUTE_MISMATCH` | 否 |  |  | packages/platform-control/src/child-worker.ts:412 (error-arg)<br>packages/platform-control/src/child-worker.ts:415 (error-arg) |
| `WORKER_MODEL_SELECTION_MISMATCH` | 否 |  |  | packages/platform-control/src/service.ts:10090 (run-failure-reason) |
| `WORKER_MODEL_SELECTION_UNOBSERVED` | 否 |  |  | packages/platform-control/src/service.ts:10067 (run-failure-reason) |
| `WORKER_PROCESS_TREE_RESIDUAL` | 否 |  |  | packages/platform-control/src/worker.ts:529 (error-arg) |
| `WORKER_PROFILE_LINK_FAILED` | 否 |  |  | packages/platform-control/src/child-worker.ts:292 (error-arg)<br>packages/platform-control/src/fault/fault-catalog.ts:55 (code-property) |
| `WORKER_PROFILE_MISSING` | 否 |  |  | packages/platform-control/src/child-worker.ts:285 (error-arg) |
| `WORKER_PROMPT_INJECTION_DETECTED` | 否 |  |  | packages/platform-control/src/fault/fault-catalog.ts:87 (code-property) |
| `WORKER_RESULT_LOST_BY_RESTART` | 否 |  |  | packages/platform-control/src/service.ts:8506 (run-failure-reason)<br>packages/platform-control/src/service.ts:9072 (run-failure-reason)<br>packages/platform-control/src/service.ts:9204 (run-failure-reason) |
| `WORKER_RUNNER_MISSING` | 否 |  |  | packages/platform-control/src/child-worker.ts:533 (error-arg) |
| `WORKER_RUNTIME_MISMATCH` | 否 |  |  | packages/platform-control/src/child-worker.ts:408 (error-arg) |
| `WORKER_SDK_UNAVAILABLE` | 否 |  |  | packages/platform-control/src/worker.ts:469 (error-arg)<br>packages/platform-control/src/worker.ts:639 (error-arg) |
| `WORKER_SPAWN_FAILED` | 否 |  |  | packages/platform-control/src/child-worker.ts:626 (error-arg)<br>packages/platform-control/src/child-worker.ts:754 (error-arg)<br>packages/platform-control/src/fault/fault-catalog.ts:56 (code-property) |
| `WORKER_STEP_FAILED` | 否 |  |  | packages/platform-control/src/fault/fault-catalog.ts:91 (code-property) |
| `WORKER_TIMEOUT` | 否 |  |  | packages/platform-control/src/worker.ts:429 (error-arg) |
| `WORKER_WORKSPACE_ACL_UNSAFE` | 否 |  |  | packages/platform-control/src/child-worker.ts:495 (error-arg) |
| `WORKER_WORKSPACE_INVALID` | 否 |  |  | packages/platform-control/src/child-worker.ts:473 (error-arg)<br>packages/platform-control/src/worker.ts:738 (error-arg) |
| `WORKLOAD_QUEUE_INPUT_INVALID` | 是 | 工作量队列输入非法：类别容量/饿死阈值/窗口或条目字段不合法（ENT-03） | 400 | packages/platform-runtime/src/delivery/workload-queues.ts:93 (error-arg) |
| `WORKSPACE_ACTIVE_RUN_EXISTS` | 否 |  |  | packages/platform-control/src/runs.ts:169 (error-arg) |
| `WORKSPACE_DIRECTORY_CHANGED` | 否 |  |  | packages/platform-control/src/child-worker.ts:478 (error-arg)<br>packages/platform-control/src/worker.ts:744 (error-arg) |
| `WORKSPACE_DIRECTORY_INVALID` | 否 |  |  | packages/platform-control/src/projects.ts:138 (error-arg) |
| `WORKSPACE_DIRECTORY_UNAVAILABLE` | 否 |  |  | packages/platform-control/src/child-worker.ts:476 (error-arg)<br>packages/platform-control/src/projects.ts:145 (error-arg)<br>packages/platform-control/src/worker.ts:741 (error-arg) |
| `WORKSPACE_EXECUTION_PATH_INVALID` | 否 |  |  | packages/platform-control/src/projects.ts:151 (error-arg) |
| `WORKSPACE_EXISTS` | 否 |  |  | packages/platform-control/src/projects.ts:164 (error-arg) |
| `WORKSPACE_NOT_FOUND` | 否 |  |  | packages/platform-control/src/projects.ts:100 (error-arg) |
| `WORKSPACE_NOT_WRITABLE` | 否 |  |  | packages/platform-control/src/child-worker.ts:486 (error-arg)<br>packages/platform-control/src/worker.ts:760 (error-arg) |
| `WORKSPACE_OUTPUT_INVALID` | 否 |  |  | packages/platform-control/src/projects.ts:49 (error-arg)<br>packages/platform-control/src/projects.ts:107 (error-arg)<br>packages/platform-control/src/projects.ts:111 (error-arg) |
| `WORKSPACE_OUTPUT_NOT_WRITABLE` | 否 |  |  | packages/platform-control/src/projects.ts:119 (error-arg)<br>packages/platform-control/src/projects.ts:128 (error-arg) |
| `WORKSPACE_OUTPUT_OUTSIDE` | 否 |  |  | packages/platform-control/src/child-worker.ts:483 (error-arg)<br>packages/platform-control/src/projects.ts:114 (error-arg)<br>packages/platform-control/src/projects.ts:123 (error-arg)<br>packages/platform-control/src/worker.ts:755 (error-arg) |
| `WORKSPACE_PATH_CHANGED` | 否 |  |  | plugins/dm-listing/src/service.ts:130 (error-arg) |
| `WORKSPACE_PROJECT_MISMATCH` | 否 |  |  | packages/platform-control/src/service.ts:5565 (error-arg)<br>packages/platform-control/src/works.ts:48 (error-arg) |
| `WORKSPACE_REGISTRATION_INVALID` | 否 |  |  | packages/platform-identity/src/enterprise/tenant-directory.ts:220 (error-arg)<br>packages/platform-identity/src/enterprise/tenant-directory.ts:227 (error-arg) |
| `WORKSPACE_REQUIRED` | 否 |  |  | packages/platform-control/src/http.ts:1807 (error-arg) |
| `WRITE_RECEIPT_MISMATCH` | 否 |  |  | plugins/dm-dvp/src/write.ts:737 (error-arg)<br>plugins/dm-dvp/src/write.ts:754 (error-arg) |
| `WRITER_LEASE_HELD` | 否 |  |  | packages/platform-control/src/pg/pg-platform-store.ts:228 (error-arg)<br>packages/platform-control/src/writer-lease.ts:130 (error-arg) |
| `WRITER_LEASE_LOST` | 否 |  |  | packages/platform-control/src/pg/pg-platform-store.ts:285 (error-arg)<br>packages/platform-control/src/store.ts:1278 (error-arg) |
| `XLSX_COLUMN_LIMIT` | 否 |  |  | packages/platform-viz/src/xlsx.ts:63 (error-arg) |
| `XLSX_EMPTY_SHEET` | 否 |  |  | packages/platform-viz/src/xlsx.ts:62 (error-arg)<br>packages/platform-viz/src/xlsx.ts:145 (error-arg) |
| `XLSX_ENTRY_MISSING` | 否 |  |  | packages/platform-workbook/src/index.js:102 (error-arg)<br>packages/platform-workbook/src/index.ts:84 (error-arg) |
| `XLSX_HEADER_ROW_MISSING` | 否 |  |  | packages/platform-viz/src/xlsx.ts:60 (error-arg) |
| `XLSX_READ_FAILED` | 否 |  |  | packages/platform-workbook/src/index.js:107 (error-arg)<br>packages/platform-workbook/src/index.js:118 (error-arg)<br>packages/platform-workbook/src/index.ts:88 (error-arg)<br>packages/platform-workbook/src/index.ts:91 (error-arg) |
| `XLSX_ROW_LIMIT` | 否 |  |  | packages/platform-viz/src/xlsx.ts:68 (error-arg) |
| `XLSX_SHEET_HIDDEN` | 否 |  |  | packages/platform-viz/src/xlsx.ts:142 (error-arg) |
| `XLSX_SHEET_NOT_FOUND` | 否 |  |  | packages/platform-viz/src/xlsx.ts:141 (error-arg) |

## G0 §3 中代码未出现的失败码（仅提示）

- `ALREADY_TERMINAL`
- `ANSWER_SUBMISSION_UNKNOWN`
- `ARM_COMPARISON_LOCK_MISSING`
- `CANDIDATE_REVISION_CONFLICT`
- `COMPLETION_FACTS_INCOMPLETE`
- `COMPLETION_PROOF_MISSING`
- `CUTOVER_RESTORE_DRILL_REQUIRED`
- `DEFECT_PATTERN_NOT_RECURRING`
- `EDC_ADAPTER_FAMILY_MISMATCH`
- `EDC_ADAPTER_FAMILY_VALUE_UNKNOWN`
- `EDC_ADAPTER_FIELD_INVALID`
- `EDC_ADAPTER_NOT_IMPLEMENTED`
- `FINALIZATION_CONFLICT`
- `KNOWLEDGE_REGION_WATERMARK_UNTRUSTED`
- `KNOWLEDGE_RELEASE_UNAVAILABLE`
- `LEDGER_SCOPE_DENIED`
- `ORCHESTRATION_PLAN_DEPTH_EXCEEDED`
- `POINTER_CONFLICT`
- `RECEIPT_CONFLICT`
- `RECOVERY_NOT_PROVEN`
- `RELEASE_SHRINK_BLOCKED`
- `RETRIEVAL_CALL_INVALID`
- `ROUND_ATTESTATION_INCOMPLETE`
- `STALE_INTERACTION`
- `STALE_RECEIPT`
- `TEMPLATE_FORBIDDEN`
- `TRAINING_ROUND_ATTESTATION_INCOMPLETE`
- `VALIDATION_SCOPE_INSUFFICIENT`
- `VALIDATOR_UNAVAILABLE`
