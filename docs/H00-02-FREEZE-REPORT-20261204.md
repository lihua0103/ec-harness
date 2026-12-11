# 候选输入冻结报告（H00-02）

日期：2026-12-04 · 执行：发布维护者
生成方式：`node scripts/freeze-input-report.mjs`（由 git 状态派生，不手写）；复核：`node scripts/freeze-input-report.mjs --verify`。
依据：[全量开发计划](ENTERPRISE-HARNESS-FULL-DEV-PLAN-2026-12-04.md) Phase 0 H00-02 / 出口 §0
阶段：**R0 候选输入冻结（工作树快照，随开发推进重新生成）；不动现用工作树；不删除用户改动；不新增未归属接口进入整合。**

## 1. 基线快照（命令式证据）

命令与输出（直接记录，不二次加工）：

- `git rev-parse HEAD` → `51e71702f18b43bd42ab3ad354ab8efe3fd67c59`
- `git status --porcelain=v1`（共 543 条：已跟踪变更 144，未跟踪 399；全部逐条归属）：

```
M .claude/skills/dvp-training-loop/SKILL.md
M .gitignore
M apps/enterprise-workbench/package.json
M docs/DSH-PLUGIN-DEVELOPMENT-STANDARD.md
M docs/DVP-TRAINING-LOOP-STANDARD.md
M docs/H00-02-FREEZE-REPORT-20261204.md
M docs/UPSTREAM-BASELINE.md
M docs/clinical-doc/02-详细需求说明书.md
M evidence/h04-03/rc-reverify.json
M evidence/h04/atomic-commit-groups.json
M evidence/h04/atomic-commit-groups.range.json
M evidence/h05-01/rollout-drill.json
M evidence/h05-02/staging-drill.json
M evidence/h07-01/qc-matrix.md
M evidence/h07-01/qc-readiness.json
M evidence/h07-01/tool-runs.json
M evidence/h07-02/drill-summary.json
M evidence/h07-02/drill-timeline.ndjson
M evidence/h07-02/revoke-drill.json
M fixtures/s1-pilot/MANIFEST.json
M packages/platform-control/package.json
M packages/platform-control/src/api-cli.ts
M packages/platform-control/src/backup-cli.ts
M packages/platform-control/src/backup.ts
M packages/platform-control/src/bootstrap.ts
M packages/platform-control/src/config.ts
M packages/platform-control/src/cordis.ts
M packages/platform-control/src/doctor.ts
M packages/platform-control/src/http.ts
M packages/platform-control/src/policy.ts
M packages/platform-control/src/registry.ts
M packages/platform-control/src/release-manifest.ts
M packages/platform-control/src/runs.ts
M packages/platform-control/src/scheduler.ts
M packages/platform-control/src/service.ts
M packages/platform-control/src/store.ts
M packages/platform-control/src/works.ts
M packages/platform-control/tests/backup-knowledge.test.ts
M packages/platform-control/tests/bootstrap.test.ts
M packages/platform-control/tests/clinical-role-output.test.ts
M packages/platform-control/tests/cordis.test.ts
M packages/platform-control/tests/d26-entry-wiring.test.ts
M packages/platform-control/tests/helpers.ts
M packages/platform-control/tests/platform-config.test.ts
M packages/platform-control/tests/run-binding-acceptance.test.ts
M packages/platform-control/tests/run-knowledge-binding.test.ts
M packages/platform-control/tests/w6-extension-drill.test.ts
M packages/platform-identity/build.mjs
M packages/platform-identity/package.json
M packages/platform-knowledge/build.mjs
M packages/platform-knowledge/lib/access.d.ts
M packages/platform-knowledge/lib/access.js
M packages/platform-knowledge/lib/access.js.map
M packages/platform-knowledge/lib/binding.d.ts
M packages/platform-knowledge/lib/cordis.d.ts
M packages/platform-knowledge/lib/cordis.js
M packages/platform-knowledge/lib/cordis.js.map
M packages/platform-knowledge/lib/identity-scope.js.map
M packages/platform-knowledge/lib/index.d.ts
M packages/platform-knowledge/lib/index.js
M packages/platform-knowledge/lib/index.js.map
M packages/platform-knowledge/lib/learning.js.map
M packages/platform-knowledge/lib/preferences.js.map
M packages/platform-knowledge/lib/schema.d.ts
M packages/platform-knowledge/lib/schema.js
M packages/platform-knowledge/lib/schema.js.map
M packages/platform-knowledge/lib/scope.d.ts
M packages/platform-knowledge/lib/service.d.ts
M packages/platform-knowledge/lib/service.js
M packages/platform-knowledge/lib/service.js.map
M packages/platform-knowledge/lib/snapshot-readonly.js.map
M packages/platform-knowledge/lib/store.d.ts
M packages/platform-knowledge/lib/store.js
M packages/platform-knowledge/lib/store.js.map
M packages/platform-knowledge/package.json
M packages/platform-knowledge/src/access.ts
M packages/platform-knowledge/src/authority-cli.ts
M packages/platform-knowledge/src/binding.ts
M packages/platform-knowledge/src/clinicalRoles.ts
M packages/platform-knowledge/src/cordis.ts
M packages/platform-knowledge/src/http.ts
M packages/platform-knowledge/src/index.ts
M packages/platform-knowledge/src/review.ts
M packages/platform-knowledge/src/schema.ts
M packages/platform-knowledge/src/service.ts
M packages/platform-knowledge/src/store.ts
M packages/platform-knowledge/src/validation.ts
M packages/platform-knowledge/tests/backup.test.mjs
M packages/platform-knowledge/tests/evidence.test.mjs
M packages/platform-knowledge/tests/manifest.test.mjs
M packages/platform-knowledge/tests/retrieval-contract.test.mjs
M packages/platform-knowledge/tests/store.test.mjs
M packages/platform-runtime/lib/index.d.ts
M packages/platform-runtime/lib/index.js
M packages/platform-runtime/lib/index.js.map
M packages/platform-runtime/package.json
M packages/platform-runtime/src/index.ts
M packages/platform-viz/package.json
M packages/platform-workbench/package.json
M packages/platform-workbench/pnpm-lock.yaml
M packages/platform-workbench/src/api.ts
M packages/platform-workbench/src/client/WorkbenchPage.tsx
M packages/platform-workbench/src/client/i18n.ts
M packages/platform-workbench/src/client/index.ts
M packages/platform-workbench/src/client/knowledge-review.tsx
M packages/platform-workbench/src/client/sidebar-nav.tsx
M packages/platform-workbench/src/client/use-work-index.ts
M packages/platform-workbench/src/client/view-state.ts
M packages/platform-workbench/src/client/work-index.tsx
M packages/platform-workbench/src/index.ts
M packages/platform-workbench/tests/client-bundle.test.ts
M packages/platform-workbench/tests/host-proxy.test.ts
M packages/platform-workbook/package.json
M plugins/dm-dvp/application.json
M plugins/dm-dvp/package.json
M plugins/dm-dvp/pnpm-lock.yaml
M plugins/dm-dvp/tests/independence.test.ts
M plugins/dm-listing/application.json
M plugins/dm-listing/package.json
M plugins/dm-listing/pnpm-lock.yaml
M plugins/dm-listing/tests/integration.test.ts
M plugins/dm-participants/application.json
M plugins/dm-participants/package.json
M plugins/dm-participants/tests/artifact-isolation.test.ts
M plugins/dm-participants/tests/host-errors.test.ts
M plugins/dm-participants/tests/pipeline-errors.test.ts
M plugins/dm-viz/application.json
M plugins/dm-viz/package.json
M plugins/dm-viz/src/index.ts
M plugins/dm-viz/tests/artifact-isolation.test.ts
M plugins/dm-viz/tests/host-errors.test.ts
M plugins/dm-viz/tests/pipeline-errors.test.ts
M scripts/accept-enterprise-harness.mjs
M scripts/atomic-commit-groups.cjs
M scripts/drill-backup-restore.cjs
M scripts/sdk-acceptance/overlays/overlay-ask.yml
M scripts/sdk-acceptance/overlays/overlay-basic.yml
M scripts/sdk-acceptance/overlays/overlay-tools.yml
M scripts/sdk-acceptance/run-all.mjs
M scripts/sdk-minimal-e2e.mjs
M scripts/sdk-minimal-e2e.overlay.yml
M scripts/verify-all.cjs
M scripts/verify-all.test.cjs
M scripts/workbench-deployment.cjs
?? AGENTS.md
?? docs/ACCEPTANCE-TEST-PLAN-20261210/
?? docs/DSH-Platform-Final-2.1.zip
?? docs/REVIEW-PACKAGE-20261208.zip
?? docs/clinical-doc/DSH-2.2-FULL-89-files.zip
?? evidence/wp-01/direct-scripts-controlled-list.json
?? evidence/wp-01/logs/eng-01.log
?? evidence/wp-01/logs/eng-08-upgrade-alpha4.log
?? evidence/wp-01/logs/verify-all-alpha4-eng08-20261209.log
?? evidence/wp-01/logs/verify-all-rc5-eng01-20261209.log
?? evidence/wp-01/open-security-items.json
?? evidence/wp-01/open-security-items.md
?? evidence/wp-01/receipts/
?? evidence/wp-01/run-live-alpha4-r5.json
?? evidence/wp-01/upstream-pin.json
?? evidence/wp-02/
?? evidence/wp-03/decision-switches.json
?? evidence/wp-03/invariant-sample-results.json
?? evidence/wp-03/invariant-samples.json
?? evidence/wp-03/reason-codes.json
?? evidence/wp-03/reason-codes.md
?? evidence/wp-17/
?? evidence/wp-21/
?? packages/platform-control/NUL
?? packages/platform-control/src/api-data/
?? packages/platform-control/src/autonomy-audit-store.ts
?? packages/platform-control/src/autonomy-schema.ts
?? packages/platform-control/src/autonomy/
?? packages/platform-control/src/collaboration/
?? packages/platform-control/src/command-outbox-store.ts
?? packages/platform-control/src/config-autonomy.ts
?? packages/platform-control/src/decision-gate.ts
?? packages/platform-control/src/decision-package-store.ts
?? packages/platform-control/src/decision-schema.ts
?? packages/platform-control/src/decision-store.ts
?? packages/platform-control/src/delivery/
?? packages/platform-control/src/exit-evidence-store.ts
?? packages/platform-control/src/formation-attempt-store.ts
?? packages/platform-control/src/formation-executor/
?? packages/platform-control/src/formation-initiator-schema.ts
?? packages/platform-control/src/formation-schema.ts
?? packages/platform-control/src/formation-store.ts
?? packages/platform-control/src/global-stop-store.ts
?? packages/platform-control/src/http-error-status.ts
?? packages/platform-control/src/integration/
?? packages/platform-control/src/migrate-cli.ts
?? packages/platform-control/src/orchestration-plan-digest.ts
?? packages/platform-control/src/orchestration-plan-store.ts
?? packages/platform-control/src/orchestration-schema.ts
?? packages/platform-control/src/recovery/
?? packages/platform-control/src/release-receipt-store.ts
?? packages/platform-control/src/review/
?? packages/platform-control/src/run-admission-schema.ts
?? packages/platform-control/src/run-command/
?? packages/platform-control/src/run-knowledge-apply-store.ts
?? packages/platform-control/src/scenarios/
?? packages/platform-control/src/schema-ladder.ts
?? packages/platform-control/src/schema-legacy-columns.ts
?? packages/platform-control/src/schema-snapshot.ts
?? packages/platform-control/src/schema-tables.ts
?? packages/platform-control/src/training/
?? packages/platform-control/src/wiring/
?? packages/platform-control/src/writer-lease-schema.ts
?? packages/platform-control/src/writer-lease.ts
?? packages/platform-control/tests/app-accountability.test.ts
?? packages/platform-control/tests/attempts-persistence.test.ts
?? packages/platform-control/tests/audit-integrity.test.ts
?? packages/platform-control/tests/audit-recorder.test.ts
?? packages/platform-control/tests/audit-routes.test.ts
?? packages/platform-control/tests/audit-wiring.test.ts
?? packages/platform-control/tests/auto-disposition-recorder.test.ts
?? packages/platform-control/tests/auto-disposition-wiring.test.ts
?? packages/platform-control/tests/autonomy-audit-count.test.ts
?? packages/platform-control/tests/autonomy-audit-qa.test.ts
?? packages/platform-control/tests/autonomy-audit-store.test.ts
?? packages/platform-control/tests/autonomy-control-ports.test.ts
?? packages/platform-control/tests/autonomy-evidence-ports.test.ts
?? packages/platform-control/tests/autonomy-override-gate.test.ts
?? packages/platform-control/tests/autonomy-port-fixes.test.ts
?? packages/platform-control/tests/bind-intent.test.ts
?? packages/platform-control/tests/bind-knowledge-handler.test.ts
?? packages/platform-control/tests/bind-knowledge-wiring.test.ts
?? packages/platform-control/tests/budget-degrade-pump.test.ts
?? packages/platform-control/tests/budget-degrade-wiring.test.ts
?? packages/platform-control/tests/candidate-provenance-wiring.test.ts
?? packages/platform-control/tests/candidate-provenance.test.ts
?? packages/platform-control/tests/candidate-revision-check.test.ts
?? packages/platform-control/tests/candidate-revisions-injection.test.ts
?? packages/platform-control/tests/change-report-wiring.test.ts
?? packages/platform-control/tests/change-report.test.ts
?? packages/platform-control/tests/command-outbox-store.test.ts
?? packages/platform-control/tests/completeness-denominator.test.ts
?? packages/platform-control/tests/config-autonomy-keys.test.ts
?? packages/platform-control/tests/connector-contract.test.ts
?? packages/platform-control/tests/coverage-matrix-input.test.ts
?? packages/platform-control/tests/decision-gate-autonomy-override.test.ts
?? packages/platform-control/tests/decision-gate.test.ts
?? packages/platform-control/tests/decision-outcome.test.ts
?? packages/platform-control/tests/decision-package-fixes.test.ts
?? packages/platform-control/tests/decision-package-flow.test.ts
?? packages/platform-control/tests/decision-package-service.test.ts
?? packages/platform-control/tests/decision-package-store.test.ts
?? packages/platform-control/tests/decision-routing-sources.test.ts
?? packages/platform-control/tests/decision-store.test.ts
?? packages/platform-control/tests/decision-wait-wiring.test.ts
?? packages/platform-control/tests/defect-pattern.test.ts
?? packages/platform-control/tests/delivery-facts-wiring.test.ts
?? packages/platform-control/tests/delivery-facts.test.ts
?? packages/platform-control/tests/escalation-degrade.test.ts
?? packages/platform-control/tests/escalation-injection.test.ts
?? packages/platform-control/tests/escalation-ladder.test.ts
?? packages/platform-control/tests/escalation-wiring.test.ts
?? packages/platform-control/tests/evaluation-set.test.ts
?? packages/platform-control/tests/exit-evidence-store.test.ts
?? packages/platform-control/tests/formation-attempt-store.test.ts
?? packages/platform-control/tests/formation-executor.test.ts
?? packages/platform-control/tests/formation-mapping.test.ts
?? packages/platform-control/tests/formation-step-column-upgrade.test.ts
?? packages/platform-control/tests/formation-step-run.test.ts
?? packages/platform-control/tests/formation-store.test.ts
?? packages/platform-control/tests/formation-view-escalation.test.ts
?? packages/platform-control/tests/formation-view.test.ts
?? packages/platform-control/tests/formation-wiring.test.ts
?? packages/platform-control/tests/global-stop-guard.test.ts
?? packages/platform-control/tests/global-stop-service.test.ts
?? packages/platform-control/tests/global-stop-store.test.ts
?? packages/platform-control/tests/guarded-restore.test.ts
?? packages/platform-control/tests/handoff-injection-guard.test.ts
?? packages/platform-control/tests/handoff-routes.test.ts
?? packages/platform-control/tests/handoff-service.test.ts
?? packages/platform-control/tests/handoff-wiring.test.ts
?? packages/platform-control/tests/http-decision-endpoints.test.ts
?? packages/platform-control/tests/http-error-status.test.ts
?? packages/platform-control/tests/http-issue-answer-endpoints.test.ts
?? packages/platform-control/tests/http-plan-endpoints.test.ts
?? packages/platform-control/tests/http-route-mount-coverage.test.ts
?? packages/platform-control/tests/http-run-data-wiring.test.ts
?? packages/platform-control/tests/http-training-endpoints.test.ts
?? packages/platform-control/tests/http-typed-errors-and-lens.test.ts
?? packages/platform-control/tests/http-usage-endpoints.test.ts
?? packages/platform-control/tests/http-wiring-mount.test.ts
?? packages/platform-control/tests/http-work-collab-endpoints.test.ts
?? packages/platform-control/tests/http-work-facets.test.ts
?? packages/platform-control/tests/injection-scan-wiring.test.ts
?? packages/platform-control/tests/issue-answer-concurrency.test.ts
?? packages/platform-control/tests/issue-answer.test.ts
?? packages/platform-control/tests/issue-classification.test.ts
?? packages/platform-control/tests/issue-ledger-service.test.ts
?? packages/platform-control/tests/issues.test.ts
?? packages/platform-control/tests/knowledge-citation-input.test.ts
?? packages/platform-control/tests/ledger-wiring.test.ts
?? packages/platform-control/tests/migrate-cli.test.ts
?? packages/platform-control/tests/model-route-facts.test.ts
?? packages/platform-control/tests/no-progress-run-wiring.test.ts
?? packages/platform-control/tests/no-progress-wiring.test.ts
?? packages/platform-control/tests/operation-audit-query.test.ts
?? packages/platform-control/tests/orchestration-plan-store.test.ts
?? packages/platform-control/tests/pages-live-integration.test.ts
?? packages/platform-control/tests/pending-todos-issues.test.ts
?? packages/platform-control/tests/plan-activity-input.test.ts
?? packages/platform-control/tests/plan-data-service.test.ts
?? packages/platform-control/tests/plan-from-scenario.test.ts
?? packages/platform-control/tests/plan-reassign.test.ts
?? packages/platform-control/tests/plan-snapshot.test.ts
?? packages/platform-control/tests/policy-route-actions.test.ts
?? packages/platform-control/tests/policy.test.ts
?? packages/platform-control/tests/project-profile-input.test.ts
?? packages/platform-control/tests/promotion-wiring.test.ts
?? packages/platform-control/tests/readiness-completeness.test.ts
?? packages/platform-control/tests/readiness-wiring.test.ts
?? packages/platform-control/tests/readiness.test.ts
?? packages/platform-control/tests/recall-service.test.ts
?? packages/platform-control/tests/recall-wiring.test.ts
?? packages/platform-control/tests/recovery-epoch-authority.test.ts
?? packages/platform-control/tests/recovery-fence-repair.test.ts
?? packages/platform-control/tests/recovery-fence.test.ts
?? packages/platform-control/tests/reference-existence-check.test.ts
?? packages/platform-control/tests/reference-existence-wiring.test.ts
?? packages/platform-control/tests/relay-directory.test.ts
?? packages/platform-control/tests/relay-open.test.ts
?? packages/platform-control/tests/release-admission.test.ts
?? packages/platform-control/tests/release-receipt-store.test.ts
?? packages/platform-control/tests/release-wiring.test.ts
?? packages/platform-control/tests/restore-guard.test.ts
?? packages/platform-control/tests/role-evaluation-routes.test.ts
?? packages/platform-control/tests/role-evaluation-service.test.ts
?? packages/platform-control/tests/role-evaluation-store.test.ts
?? packages/platform-control/tests/role-evaluation-wiring.test.ts
?? packages/platform-control/tests/routing-source.test.ts
?? packages/platform-control/tests/run-05-persistence-resume-retry.test.ts
?? packages/platform-control/tests/run-command-ports.test.ts
?? packages/platform-control/tests/run-command-processor.test.ts
?? packages/platform-control/tests/run-command-wiring.test.ts
?? packages/platform-control/tests/run-data-service.test.ts
?? packages/platform-control/tests/run-findings-escalation-level.test.ts
?? packages/platform-control/tests/run-findings-structured.test.ts
?? packages/platform-control/tests/run-knowledge-apply-store.test.ts
?? packages/platform-control/tests/scenarios.test.ts
?? packages/platform-control/tests/scheduler-spot-check-tick.test.ts
?? packages/platform-control/tests/schema-ladder.test.ts
?? packages/platform-control/tests/schema-level5.test.ts
?? packages/platform-control/tests/schema-level6.test.ts
?? packages/platform-control/tests/seventh-batch-adapters.test.ts
?? packages/platform-control/tests/shared-knowledge-scope.test.ts
?? packages/platform-control/tests/signature-invalidation.test.ts
?? packages/platform-control/tests/spot-check-misjudgment.test.ts
?? packages/platform-control/tests/spot-check-release-holds.test.ts
?? packages/platform-control/tests/spot-check-routes.test.ts
?? packages/platform-control/tests/spot-check-sampling.test.ts
?? packages/platform-control/tests/spot-check-wiring.test.ts
?? packages/platform-control/tests/startup-fence-wiring.test.ts
?? packages/platform-control/tests/startup-fence.test.ts
?? packages/platform-control/tests/storage-expansion.test.ts
?? packages/platform-control/tests/store-exposure-approval-cas.test.ts
?? packages/platform-control/tests/store-handoff-revision.test.ts
?? packages/platform-control/tests/store-package-version-findings-prune.test.ts
?? packages/platform-control/tests/store-v5-delegates.test.ts
?? packages/platform-control/tests/subject-data-guard-wiring.test.ts
?? packages/platform-control/tests/training-http-service.test.ts
?? packages/platform-control/tests/training-routes.test.ts
?? packages/platform-control/tests/training-wiring.test.ts
?? packages/platform-control/tests/unknown-reconcile.test.ts
?? packages/platform-control/tests/usage-diagnosis.test.ts
?? packages/platform-control/tests/usage-reconciliation.test.ts
?? packages/platform-control/tests/usage-report-schema.test.ts
?? packages/platform-control/tests/usage-report-service.test.ts
?? packages/platform-control/tests/versioned-delivery-adapter.test.ts
?? packages/platform-control/tests/work-collab-routes.test.ts
?? packages/platform-control/tests/work-comment-store.test.ts
?? packages/platform-control/tests/write-ledger.test.ts
?? packages/platform-control/tests/writer-lease-worker.ts
?? packages/platform-control/tests/writer-lease.test.ts
?? packages/platform-identity/src/enterprise/
?? packages/platform-identity/tests/admission.test.ts
?? packages/platform-identity/tests/enterprise-identity.test.ts
?? packages/platform-identity/tests/post-mapping.test.ts
?? packages/platform-identity/tests/service-identity.test.ts
?? packages/platform-knowledge/scripts/cross-region-barrier-drill.mjs
?? packages/platform-knowledge/src/applicability/
?? packages/platform-knowledge/src/authority/
?? packages/platform-knowledge/src/claims/
?? packages/platform-knowledge/src/consumption/
?? packages/platform-knowledge/src/lens/
?? packages/platform-knowledge/src/profile/
?? packages/platform-knowledge/src/read-facts/
?? packages/platform-knowledge/src/residency/
?? packages/platform-knowledge/src/role-cards/
?? packages/platform-knowledge/src/schema-consumption.ts
?? packages/platform-knowledge/src/schema-governance.ts
?? packages/platform-knowledge/src/schema-profile.ts
?? packages/platform-knowledge/src/scope-promotion/
?? packages/platform-knowledge/src/sources/
?? packages/platform-knowledge/src/taxonomy/
?? packages/platform-knowledge/src/triage/
?? packages/platform-knowledge/src/usage/
?? packages/platform-knowledge/tests/access-read-members.test.mjs
?? packages/platform-knowledge/tests/activation-evidence.test.mjs
?? packages/platform-knowledge/tests/activation.test.mjs
?? packages/platform-knowledge/tests/authority-disclosure.test.mjs
?? packages/platform-knowledge/tests/authority-meta.test.mjs
?? packages/platform-knowledge/tests/business-decision-http.test.mjs
?? packages/platform-knowledge/tests/business-decision.test.mjs
?? packages/platform-knowledge/tests/claim-digest.test.mjs
?? packages/platform-knowledge/tests/consumption-license.test.mjs
?? packages/platform-knowledge/tests/consumption-read-guard.test.mjs
?? packages/platform-knowledge/tests/consumption-store.test.mjs
?? packages/platform-knowledge/tests/cross-region-barrier.test.mjs
?? packages/platform-knowledge/tests/edc-applicability.test.mjs
?? packages/platform-knowledge/tests/form-promotion.test.mjs
?? packages/platform-knowledge/tests/governance-schema.test.mjs
?? packages/platform-knowledge/tests/learning-triage.test.mjs
?? packages/platform-knowledge/tests/lens-read-http.test.mjs
?? packages/platform-knowledge/tests/lens-read-service.test.mjs
?? packages/platform-knowledge/tests/lens-read.test.mjs
?? packages/platform-knowledge/tests/lens-viewer-directory.test.mjs
?? packages/platform-knowledge/tests/pinned-candidate-exclusion.test.mjs
?? packages/platform-knowledge/tests/profile-confirm.test.mjs
?? packages/platform-knowledge/tests/profile-retrieval.test.mjs
?? packages/platform-knowledge/tests/project-profile.test.mjs
?? packages/platform-knowledge/tests/read-facts-http.test.mjs
?? packages/platform-knowledge/tests/read-facts.test.mjs
?? packages/platform-knowledge/tests/read-pinned-consumption.test.mjs
?? packages/platform-knowledge/tests/role-cards-phase2.test.mjs
?? packages/platform-knowledge/tests/role-cards-v2.test.mjs
?? packages/platform-knowledge/tests/scope-promotion-http.test.mjs
?? packages/platform-knowledge/tests/scope-promotion.test.mjs
?? packages/platform-knowledge/tests/usage-facts.test.mjs
?? packages/platform-knowledge/tests/validation-lens.test.mjs
?? packages/platform-runtime/src/credential/
?? packages/platform-runtime/src/decision/
?? packages/platform-runtime/src/delivery/
?? packages/platform-runtime/src/execution-limits/
?? packages/platform-runtime/src/failure/
?? packages/platform-runtime/src/formation/
?? packages/platform-runtime/src/handoff/
?? packages/platform-runtime/src/input-change/
?? packages/platform-runtime/src/operations/
?? packages/platform-runtime/src/orchestration/
?? packages/platform-runtime/src/repair/
?? packages/platform-runtime/src/review/
?? packages/platform-runtime/tests/autonomy-audit.test.ts
?? packages/platform-runtime/tests/change-classification.test.ts
?? packages/platform-runtime/tests/decision-kernel-fixes.test.ts
?? packages/platform-runtime/tests/decision-package.test.ts
?? packages/platform-runtime/tests/decision-policy.test.ts
?? packages/platform-runtime/tests/delivery.test.ts
?? packages/platform-runtime/tests/execution-limits.test.ts
?? packages/platform-runtime/tests/external-handoff.test.ts
?? packages/platform-runtime/tests/fair-queue.test.ts
?? packages/platform-runtime/tests/formation.test.ts
?? packages/platform-runtime/tests/handoff.test.ts
?? packages/platform-runtime/tests/input-change.test.ts
?? packages/platform-runtime/tests/intervention-quality.test.ts
?? packages/platform-runtime/tests/issue-ledger.test.ts
?? packages/platform-runtime/tests/model-failure.test.ts
?? packages/platform-runtime/tests/orchestration-plan.test.ts
?? packages/platform-runtime/tests/orchestration-proposal.test.ts
?? packages/platform-runtime/tests/post-tier.test.ts
?? packages/platform-runtime/tests/ready-condition.test.ts
?? packages/platform-runtime/tests/recall-impact.test.ts
?? packages/platform-runtime/tests/reconcile.test.ts
?? packages/platform-runtime/tests/recovery-fence.test.ts
?? packages/platform-runtime/tests/release-ban.test.ts
?? packages/platform-runtime/tests/repair.test.ts
?? packages/platform-runtime/tests/review.test.ts
?? packages/platform-runtime/tests/role-credential.test.ts
?? packages/platform-runtime/tests/spot-check.test.ts
?? packages/platform-runtime/tests/subject-data-guard.test.ts
?? packages/platform-runtime/tests/track-record.test.ts
?? packages/platform-workbench/src/client/audit-page.tsx
?? packages/platform-workbench/src/client/coverage-matrix-page.tsx
?? packages/platform-workbench/src/client/decision-inbox-panel.tsx
?? packages/platform-workbench/src/client/deliverable-axis-page.tsx
?? packages/platform-workbench/src/client/execution-environment-panel.tsx
?? packages/platform-workbench/src/client/formation-panel.tsx
?? packages/platform-workbench/src/client/global-stop-panel.tsx
?? packages/platform-workbench/src/client/issues-panel.tsx
?? packages/platform-workbench/src/client/knowledge-citations-card.tsx
?? packages/platform-workbench/src/client/knowledge-lens-result.tsx
?? packages/platform-workbench/src/client/model-route-card.tsx
?? packages/platform-workbench/src/client/plan-activity-panel.tsx
?? packages/platform-workbench/src/client/plan-reassign-panel.tsx
?? packages/platform-workbench/src/client/project-profile-panel.tsx
?? packages/platform-workbench/src/client/spot-check-page.tsx
?? packages/platform-workbench/src/client/training-panel.tsx
?? packages/platform-workbench/src/client/training-rounds-panel.tsx
?? packages/platform-workbench/src/client/training-write.tsx
?? packages/platform-workbench/src/client/usage-panel.tsx
?? packages/platform-workbench/src/client/work-collab-panel.tsx
?? packages/platform-workbench/src/view-models/
?? packages/platform-workbench/tests/audit-page.test.ts
?? packages/platform-workbench/tests/decision-inbox.test.ts
?? packages/platform-workbench/tests/deliverable-axis-page.test.ts
?? packages/platform-workbench/tests/issues-panel.test.ts
?? packages/platform-workbench/tests/knowledge-citation-list.test.ts
?? packages/platform-workbench/tests/knowledge-lens-read.test.ts
?? packages/platform-workbench/tests/spot-check-page.test.ts
?? packages/platform-workbench/tests/training-panel.test.ts
?? packages/platform-workbench/tests/usage-view.test.ts
?? packages/platform-workbench/tests/view-models-plan.test.ts
?? packages/platform-workbench/tests/view-models.test.ts
?? packages/platform-workbench/tests/work-collab.test.ts
?? packages/platform-workbench/tests/work-facets.test.ts
?? packages/platform-workbench/tests/work-query-batch.test.ts
?? scripts/check-upstream-readonly.mjs
?? scripts/check-upstream-readonly.test.mjs
?? scripts/direct-scripts-registry.mjs
?? scripts/direct-scripts-registry.test.mjs
?? scripts/drill-backup-restore.test.cjs
?? scripts/fixture-isolation-check.mjs
?? scripts/fixture-isolation-check.test.mjs
?? scripts/knowledge-retrieval-benchmark.mjs
?? scripts/lib/direct-scripts/
?? scripts/lib/fixture-isolation/
?? scripts/lib/reason-codes/
?? scripts/lib/rebuild/
?? scripts/lib/retrieval-benchmark-core.mjs
?? scripts/lib/role-card-registration.mjs
?? scripts/lib/run-live/
?? scripts/lib/signoff-rules.mjs
?? scripts/lib/signoff-rules.test.mjs
?? scripts/lib/store-authority-rules.mjs
?? scripts/lib/upstream-readonly.mjs
?? scripts/lib/wp03-registries.mjs
?? scripts/reason-code-register.mjs
?? scripts/reason-code-register.test.mjs
?? scripts/rebuild-all.mjs
?? scripts/rebuild-all.test.mjs
?? scripts/retrieval-benchmark-core.test.mjs
?? scripts/role-card-registration-check.mjs
?? scripts/role-card-registration.test.mjs
?? scripts/run-live-scenarios.mjs
?? scripts/run-live-scenarios.test.mjs
?? scripts/sdk-acceptance/overlays/overlay-crash.yml
?? scripts/storage-contract/
?? scripts/store-authority-check.mjs
?? scripts/store-authority-check.test.mjs
?? scripts/wp03-registries-check.mjs
?? scripts/wp03-registries-check.test.mjs
```

上游锁定：`git -C upstream/deepseek-harness-git rev-parse HEAD` → `da0d9842537f4ce472691d53ad9467eaa5a0b0a8`（@deepseek-ai/dsh-root 0.2.3-alpha.4）；`git -C upstream/deepseek-harness-git status --short` → 0 条。 同级 `upstream/deepseek-harness` 为损坏检出（无 HEAD），不参与构建，待处置。

## 2. 逐变更归属

| 区段 | 文件数 | 归属维护者 | 来源/说明 |
|---|---:|---|---|
| G1-identity-runtime 身份/运行合同：绑定、退出屏障、Worker 隔离 | 8 | 控制面维护者 | 原子提交组 G1-identity-runtime（scripts/atomic-commit-groups.cjs） |
| G2-knowledge-migration 知识迁移：schema、审计链与库外锚点、模板资产 | 1 | 知识维护者 | 原子提交组 G2-knowledge-migration（scripts/atomic-commit-groups.cjs） |
| G3-validation 验证：可执行断言、独立 Validator、回执 CAS | 4 | 知识维护者 | 原子提交组 G3-validation（scripts/atomic-commit-groups.cjs） |
| G4-release 发布：策略、阶段推进、缩减与撤回 | 16 | 控制面 + 知识维护者 | 原子提交组 G4-release（scripts/atomic-commit-groups.cjs） |
| G5-plugins-workbench 受管消费、审核面、员工入口、可视化 | 34 | 插件/工作台维护者 | 原子提交组 G5-plugins-workbench（scripts/atomic-commit-groups.cjs） |
| G6-tests-config 测试、夹具、门禁脚本与配置 | 305 | 平台维护者 | 原子提交组 G6-tests-config（scripts/atomic-commit-groups.cjs） |
| G7-build-outputs lib 构建产物，由 build 重新生成 | 24 | 各包构建（不手工编辑） | 原子提交组 G7-build-outputs（scripts/atomic-commit-groups.cjs） |
| G8-docs-evidence 文档与证据（无代码语义） | 38 | 架构文档维护者 | 原子提交组 G8-docs-evidence（scripts/atomic-commit-groups.cjs） |
| `.claude/` 规则/技能（1） | 1 | 用户规则 | 不纳入 RC 候选，不动 |
| 未归属（落不进任何原子组） | 112 | 待发布维护者裁定 | 见 §3 |

合计 543（原子组 430 + 用户规则/技能 1 + 未归属 112）。与 `git status --porcelain=v1` 逐条一致。

## 3. 未归属排除清单

**非空（112 条）**——H04-02 原子分组门禁将因 unassigned>0 失败，发布维护者须先裁定归属：

```
packages/platform-control/src/bootstrap.ts
packages/platform-control/src/registry.ts
packages/platform-control/src/release-manifest.ts
packages/platform-control/src/runs.ts
packages/platform-control/src/scheduler.ts
packages/platform-identity/build.mjs
packages/platform-knowledge/src/authority-cli.ts
packages/platform-knowledge/src/binding.ts
packages/platform-knowledge/src/clinicalRoles.ts
packages/platform-runtime/lib/index.d.ts
packages/platform-runtime/lib/index.js
packages/platform-runtime/lib/index.js.map
packages/platform-runtime/src/index.ts
AGENTS.md
packages/platform-control/NUL
packages/platform-control/src/api-data/
packages/platform-control/src/autonomy-audit-store.ts
packages/platform-control/src/autonomy-schema.ts
packages/platform-control/src/autonomy/
packages/platform-control/src/collaboration/
packages/platform-control/src/command-outbox-store.ts
packages/platform-control/src/config-autonomy.ts
packages/platform-control/src/decision-gate.ts
packages/platform-control/src/decision-package-store.ts
packages/platform-control/src/decision-schema.ts
packages/platform-control/src/decision-store.ts
packages/platform-control/src/delivery/
packages/platform-control/src/exit-evidence-store.ts
packages/platform-control/src/formation-attempt-store.ts
packages/platform-control/src/formation-executor/
packages/platform-control/src/formation-initiator-schema.ts
packages/platform-control/src/formation-schema.ts
packages/platform-control/src/formation-store.ts
packages/platform-control/src/global-stop-store.ts
packages/platform-control/src/http-error-status.ts
packages/platform-control/src/integration/
packages/platform-control/src/orchestration-plan-digest.ts
packages/platform-control/src/orchestration-plan-store.ts
packages/platform-control/src/orchestration-schema.ts
packages/platform-control/src/recovery/
packages/platform-control/src/release-receipt-store.ts
packages/platform-control/src/review/
packages/platform-control/src/run-admission-schema.ts
packages/platform-control/src/run-command/
packages/platform-control/src/run-knowledge-apply-store.ts
packages/platform-control/src/scenarios/
packages/platform-control/src/training/
packages/platform-control/src/wiring/
packages/platform-identity/src/enterprise/
packages/platform-identity/tests/admission.test.ts
packages/platform-identity/tests/enterprise-identity.test.ts
packages/platform-identity/tests/post-mapping.test.ts
packages/platform-identity/tests/service-identity.test.ts
packages/platform-knowledge/scripts/cross-region-barrier-drill.mjs
packages/platform-knowledge/src/applicability/
packages/platform-knowledge/src/authority/
packages/platform-knowledge/src/claims/
packages/platform-knowledge/src/consumption/
packages/platform-knowledge/src/lens/
packages/platform-knowledge/src/profile/
packages/platform-knowledge/src/read-facts/
packages/platform-knowledge/src/residency/
packages/platform-knowledge/src/role-cards/
packages/platform-knowledge/src/schema-consumption.ts
packages/platform-knowledge/src/schema-governance.ts
packages/platform-knowledge/src/schema-profile.ts
packages/platform-knowledge/src/scope-promotion/
packages/platform-knowledge/src/sources/
packages/platform-knowledge/src/taxonomy/
packages/platform-knowledge/src/triage/
packages/platform-knowledge/src/usage/
packages/platform-runtime/src/credential/
packages/platform-runtime/src/decision/
packages/platform-runtime/src/delivery/
packages/platform-runtime/src/execution-limits/
packages/platform-runtime/src/failure/
packages/platform-runtime/src/formation/
packages/platform-runtime/src/handoff/
packages/platform-runtime/src/input-change/
packages/platform-runtime/src/operations/
packages/platform-runtime/src/orchestration/
packages/platform-runtime/src/repair/
packages/platform-runtime/src/review/
packages/platform-runtime/tests/autonomy-audit.test.ts
packages/platform-runtime/tests/change-classification.test.ts
packages/platform-runtime/tests/decision-kernel-fixes.test.ts
packages/platform-runtime/tests/decision-package.test.ts
packages/platform-runtime/tests/decision-policy.test.ts
packages/platform-runtime/tests/delivery.test.ts
packages/platform-runtime/tests/execution-limits.test.ts
packages/platform-runtime/tests/external-handoff.test.ts
packages/platform-runtime/tests/fair-queue.test.ts
packages/platform-runtime/tests/formation.test.ts
packages/platform-runtime/tests/handoff.test.ts
packages/platform-runtime/tests/input-change.test.ts
packages/platform-runtime/tests/intervention-quality.test.ts
packages/platform-runtime/tests/issue-ledger.test.ts
packages/platform-runtime/tests/model-failure.test.ts
packages/platform-runtime/tests/orchestration-plan.test.ts
packages/platform-runtime/tests/orchestration-proposal.test.ts
packages/platform-runtime/tests/post-tier.test.ts
packages/platform-runtime/tests/ready-condition.test.ts
packages/platform-runtime/tests/recall-impact.test.ts
packages/platform-runtime/tests/reconcile.test.ts
packages/platform-runtime/tests/recovery-fence.test.ts
packages/platform-runtime/tests/release-ban.test.ts
packages/platform-runtime/tests/repair.test.ts
packages/platform-runtime/tests/review.test.ts
packages/platform-runtime/tests/role-credential.test.ts
packages/platform-runtime/tests/spot-check.test.ts
packages/platform-runtime/tests/subject-data-guard.test.ts
packages/platform-runtime/tests/track-record.test.ts
```

## 4. 基线摘要

| 字段 | 值 |
|---|---|
| 基线 commit | 51e71702f18b43bd42ab3ad354ab8efe3fd67c59 |
| 工作树条目 | 543（清单摘要 sha256 `d8c4536abe29119f…`，完整值见 §5） |
| Node 运行时 | v24.23.0（`process.version`） |
| 上游检出 | da0d9842537f4ce472691d53ad9467eaa5a0b0a8 · 0.2.3-alpha.4 · 脏条目 0 · 另有损坏检出 upstream/deepseek-harness |
| 各包版本 | platform-control 0.1.0 · platform-knowledge 0.1.0 · platform-workbench 0.1.0 · platform-identity 0.1.0 · platform-runtime 0.1.0 · platform-viz 0.1.0 · platform-workbook 0.1.0 · dm-dvp 0.3.31 · dm-listing 0.2.12 · dm-participants 0.1.9 · dm-viz 0.1.9 |
| 锁文件 | 变更集中的锁文件：packages/platform-workbench/pnpm-lock.yaml、plugins/dm-dvp/pnpm-lock.yaml、plugins/dm-listing/pnpm-lock.yaml |
| 环境与 profile | 不动：不改生产 profile、不改 deployment.json、不改 `.runtime` 活库 |
| `.runtime` profile | 不进入冻结制品：`upstream/…/profiles/*` 与 Worker profile 由 `scripts/setup-worker-profile.cjs` 在目标机重建；本报告不读取其内容 |
| 冻结结果 | 候选输入编号 H00-02；H04-02 原子整合基于此编号；首次 RC 以此为基线差异集 |

**不动现用工作树声明**：本票只记录、不清理、不回滚现有改动；各包维护者按 H04-02 将归属后的差异按原子提交组迁入候选分支。

## 5. 机器可复核块

<!-- freeze-input:begin -->
```json
{
  "schema": "dsh.h00-02.freeze-input/1",
  "head": "51e71702f18b43bd42ab3ad354ab8efe3fd67c59",
  "count": 543,
  "modified": 144,
  "untracked": 399,
  "statusDigest": "d8c4536abe29119ffa3d38ef44751df940f58e332bd57d9821e3c38ebb13e744",
  "groups": [
    {
      "id": "G1-identity-runtime",
      "fileCount": 8,
      "maintainer": "控制面维护者",
      "note": "身份/运行合同：绑定、退出屏障、Worker 隔离"
    },
    {
      "id": "G2-knowledge-migration",
      "fileCount": 1,
      "maintainer": "知识维护者",
      "note": "知识迁移：schema、审计链与库外锚点、模板资产"
    },
    {
      "id": "G3-validation",
      "fileCount": 4,
      "maintainer": "知识维护者",
      "note": "验证：可执行断言、独立 Validator、回执 CAS"
    },
    {
      "id": "G4-release",
      "fileCount": 16,
      "maintainer": "控制面 + 知识维护者",
      "note": "发布：策略、阶段推进、缩减与撤回"
    },
    {
      "id": "G5-plugins-workbench",
      "fileCount": 34,
      "maintainer": "插件/工作台维护者",
      "note": "受管消费、审核面、员工入口、可视化"
    },
    {
      "id": "G6-tests-config",
      "fileCount": 305,
      "maintainer": "平台维护者",
      "note": "测试、夹具、门禁脚本与配置"
    },
    {
      "id": "G7-build-outputs",
      "fileCount": 24,
      "maintainer": "各包构建（不手工编辑）",
      "note": "lib 构建产物，由 build 重新生成"
    },
    {
      "id": "G8-docs-evidence",
      "fileCount": 38,
      "maintainer": "架构文档维护者",
      "note": "文档与证据（无代码语义）"
    }
  ],
  "userOwned": [
    ".claude/skills/dvp-training-loop/SKILL.md"
  ],
  "unassigned": [
    "packages/platform-control/src/bootstrap.ts",
    "packages/platform-control/src/registry.ts",
    "packages/platform-control/src/release-manifest.ts",
    "packages/platform-control/src/runs.ts",
    "packages/platform-control/src/scheduler.ts",
    "packages/platform-identity/build.mjs",
    "packages/platform-knowledge/src/authority-cli.ts",
    "packages/platform-knowledge/src/binding.ts",
    "packages/platform-knowledge/src/clinicalRoles.ts",
    "packages/platform-runtime/lib/index.d.ts",
    "packages/platform-runtime/lib/index.js",
    "packages/platform-runtime/lib/index.js.map",
    "packages/platform-runtime/src/index.ts",
    "AGENTS.md",
    "packages/platform-control/NUL",
    "packages/platform-control/src/api-data/",
    "packages/platform-control/src/autonomy-audit-store.ts",
    "packages/platform-control/src/autonomy-schema.ts",
    "packages/platform-control/src/autonomy/",
    "packages/platform-control/src/collaboration/",
    "packages/platform-control/src/command-outbox-store.ts",
    "packages/platform-control/src/config-autonomy.ts",
    "packages/platform-control/src/decision-gate.ts",
    "packages/platform-control/src/decision-package-store.ts",
    "packages/platform-control/src/decision-schema.ts",
    "packages/platform-control/src/decision-store.ts",
    "packages/platform-control/src/delivery/",
    "packages/platform-control/src/exit-evidence-store.ts",
    "packages/platform-control/src/formation-attempt-store.ts",
    "packages/platform-control/src/formation-executor/",
    "packages/platform-control/src/formation-initiator-schema.ts",
    "packages/platform-control/src/formation-schema.ts",
    "packages/platform-control/src/formation-store.ts",
    "packages/platform-control/src/global-stop-store.ts",
    "packages/platform-control/src/http-error-status.ts",
    "packages/platform-control/src/integration/",
    "packages/platform-control/src/orchestration-plan-digest.ts",
    "packages/platform-control/src/orchestration-plan-store.ts",
    "packages/platform-control/src/orchestration-schema.ts",
    "packages/platform-control/src/recovery/",
    "packages/platform-control/src/release-receipt-store.ts",
    "packages/platform-control/src/review/",
    "packages/platform-control/src/run-admission-schema.ts",
    "packages/platform-control/src/run-command/",
    "packages/platform-control/src/run-knowledge-apply-store.ts",
    "packages/platform-control/src/scenarios/",
    "packages/platform-control/src/training/",
    "packages/platform-control/src/wiring/",
    "packages/platform-identity/src/enterprise/",
    "packages/platform-identity/tests/admission.test.ts",
    "packages/platform-identity/tests/enterprise-identity.test.ts",
    "packages/platform-identity/tests/post-mapping.test.ts",
    "packages/platform-identity/tests/service-identity.test.ts",
    "packages/platform-knowledge/scripts/cross-region-barrier-drill.mjs",
    "packages/platform-knowledge/src/applicability/",
    "packages/platform-knowledge/src/authority/",
    "packages/platform-knowledge/src/claims/",
    "packages/platform-knowledge/src/consumption/",
    "packages/platform-knowledge/src/lens/",
    "packages/platform-knowledge/src/profile/",
    "packages/platform-knowledge/src/read-facts/",
    "packages/platform-knowledge/src/residency/",
    "packages/platform-knowledge/src/role-cards/",
    "packages/platform-knowledge/src/schema-consumption.ts",
    "packages/platform-knowledge/src/schema-governance.ts",
    "packages/platform-knowledge/src/schema-profile.ts",
    "packages/platform-knowledge/src/scope-promotion/",
    "packages/platform-knowledge/src/sources/",
    "packages/platform-knowledge/src/taxonomy/",
    "packages/platform-knowledge/src/triage/",
    "packages/platform-knowledge/src/usage/",
    "packages/platform-runtime/src/credential/",
    "packages/platform-runtime/src/decision/",
    "packages/platform-runtime/src/delivery/",
    "packages/platform-runtime/src/execution-limits/",
    "packages/platform-runtime/src/failure/",
    "packages/platform-runtime/src/formation/",
    "packages/platform-runtime/src/handoff/",
    "packages/platform-runtime/src/input-change/",
    "packages/platform-runtime/src/operations/",
    "packages/platform-runtime/src/orchestration/",
    "packages/platform-runtime/src/repair/",
    "packages/platform-runtime/src/review/",
    "packages/platform-runtime/tests/autonomy-audit.test.ts",
    "packages/platform-runtime/tests/change-classification.test.ts",
    "packages/platform-runtime/tests/decision-kernel-fixes.test.ts",
    "packages/platform-runtime/tests/decision-package.test.ts",
    "packages/platform-runtime/tests/decision-policy.test.ts",
    "packages/platform-runtime/tests/delivery.test.ts",
    "packages/platform-runtime/tests/execution-limits.test.ts",
    "packages/platform-runtime/tests/external-handoff.test.ts",
    "packages/platform-runtime/tests/fair-queue.test.ts",
    "packages/platform-runtime/tests/formation.test.ts",
    "packages/platform-runtime/tests/handoff.test.ts",
    "packages/platform-runtime/tests/input-change.test.ts",
    "packages/platform-runtime/tests/intervention-quality.test.ts",
    "packages/platform-runtime/tests/issue-ledger.test.ts",
    "packages/platform-runtime/tests/model-failure.test.ts",
    "packages/platform-runtime/tests/orchestration-plan.test.ts",
    "packages/platform-runtime/tests/orchestration-proposal.test.ts",
    "packages/platform-runtime/tests/post-tier.test.ts",
    "packages/platform-runtime/tests/ready-condition.test.ts",
    "packages/platform-runtime/tests/recall-impact.test.ts",
    "packages/platform-runtime/tests/reconcile.test.ts",
    "packages/platform-runtime/tests/recovery-fence.test.ts",
    "packages/platform-runtime/tests/release-ban.test.ts",
    "packages/platform-runtime/tests/repair.test.ts",
    "packages/platform-runtime/tests/review.test.ts",
    "packages/platform-runtime/tests/role-credential.test.ts",
    "packages/platform-runtime/tests/spot-check.test.ts",
    "packages/platform-runtime/tests/subject-data-guard.test.ts",
    "packages/platform-runtime/tests/track-record.test.ts"
  ],
  "lockfilesChanged": [
    "packages/platform-workbench/pnpm-lock.yaml",
    "plugins/dm-dvp/pnpm-lock.yaml",
    "plugins/dm-listing/pnpm-lock.yaml"
  ],
  "node": "v24.23.0",
  "versions": "platform-control 0.1.0 · platform-knowledge 0.1.0 · platform-workbench 0.1.0 · platform-identity 0.1.0 · platform-runtime 0.1.0 · platform-viz 0.1.0 · platform-workbook 0.1.0 · dm-dvp 0.3.31 · dm-listing 0.2.12 · dm-participants 0.1.9 · dm-viz 0.1.9",
  "upstream": {
    "checkout": "upstream/deepseek-harness-git",
    "head": "da0d9842537f4ce472691d53ad9467eaa5a0b0a8",
    "version": "0.2.3-alpha.4",
    "packageName": "@deepseek-ai/dsh-root",
    "dirtyEntries": 0,
    "siblingBrokenCheckout": "upstream/deepseek-harness"
  }
}
```
<!-- freeze-input:end -->

