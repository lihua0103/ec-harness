#!/usr/bin/env bash
set -u -o pipefail
ROOT="D:/project/company/ec-clinical-dsh"
LOGDIR="$ROOT/evidence/arch-refactor-20261216/test-runs"
FINAL="$ROOT/evidence/arch-refactor-20261216/reports/final"
SUMMARY="$LOGDIR/SUMMARY.txt"
mkdir -p "$LOGDIR" "$FINAL"
: > "$SUMMARY"
cd "$ROOT" || { echo "CD_FAIL" >> "$SUMMARY"; exit 9; }

pg_env() {
  export TMP=D:/tmp
  export TEMP=D:/tmp
  export TMPDIR=D:/tmp
  export EC_ISOLATED_PG_COMMAND_TIMEOUT_MS=1800000
}

step() {
  local name="$1" lf="$2"; shift 2
  local t0 t1 rc
  t0=$(date +%s)
  echo "=== $name START $(date '+%F %T')"
  "$@" 2>&1 | tee "$LOGDIR/$lf"
  rc=${PIPESTATUS[0]}
  echo "EXIT=$rc" | tee -a "$LOGDIR/$lf"
  t1=$(date +%s)
  echo "$name | EXIT=$rc | $((t1-t0))s" >> "$SUMMARY"
  echo "=== $name DONE rc=$rc elapsed=$((t1-t0))s"
}

step build build-platform-control.log bash -c 'cd packages/platform-control && node build.mjs'
step tsc-platform-control tsc-platform-control.log bash -c 'cd packages/platform-control && node node_modules/typescript/bin/tsc --noEmit'
step tsc-platform-knowledge tsc-platform-knowledge.log bash -c 'cd packages/platform-knowledge && node node_modules/typescript/bin/tsc --noEmit'
step dev-standard dev-standard.log node scripts/check-development-standard.mjs
step scripts-unit scripts-unit.log node --test scripts/pg-host-lease.test.cjs scripts/pg-owned-command.test.cjs scripts/isolated-pg.test.cjs scripts/run-live-env.test.mjs scripts/run-live-scenarios.test.mjs

pg_env
step scripts-verify-all-unit scripts-verify-all-unit.log node --test scripts/verify-all.test.cjs

pg_env
step control-admission control-admission.log node scripts/lib/isolated-pg.cjs node packages/platform-control/node_modules/tsx/dist/cli.mjs --test --test-timeout=90000 packages/platform-control/tests/isolated-test-target.test.ts packages/platform-control/tests/control-store-target.test.ts packages/platform-control/tests/run-command-ports.test.ts packages/platform-control/tests/run-command-tenant-ports.test.ts packages/platform-control/tests/audit-wiring.test.ts

pg_env
step control-command-protocol control-command-protocol.log node scripts/lib/isolated-pg.cjs node packages/platform-control/node_modules/tsx/dist/cli.mjs --test --test-timeout=90000 packages/platform-control/tests/command-intent-persistence.test.ts packages/platform-control/tests/run-command-stale-epoch.test.ts packages/platform-control/tests/no-progress-limits.test.ts

pg_env
step control-withdrawal-recall control-withdrawal-recall.log node scripts/lib/isolated-pg.cjs node packages/platform-control/node_modules/tsx/dist/cli.mjs --test --test-timeout=90000 packages/platform-control/tests/release-withdrawal-consistency.test.ts packages/platform-control/tests/fal-10-withdrawal-impact.test.ts packages/platform-control/tests/recall-persistence.test.ts packages/platform-control/tests/recall-service.test.ts packages/platform-control/tests/recall-wiring.test.ts packages/platform-control/tests/recall-service-pure.test.ts

pg_env
step control-observability control-observability.log node scripts/lib/isolated-pg.cjs node packages/platform-control/node_modules/tsx/dist/cli.mjs --test --test-timeout=90000 packages/platform-control/tests/run-failure-observability.test.ts packages/platform-control/tests/exit-scope-development-double.test.ts packages/platform-control/tests/child-worker-development-double.test.ts packages/platform-control/tests/child-worker.test.ts packages/platform-control/tests/b3-fal12-gateway-retry.test.ts

pg_env
step control-recovery-budget control-recovery-budget.log node scripts/lib/isolated-pg.cjs node packages/platform-control/node_modules/tsx/dist/cli.mjs --test --test-timeout=90000 packages/platform-control/tests/rollback-platform-store.test.ts packages/platform-control/tests/bootstrap-knowledge-review.test.ts packages/platform-control/tests/learning-outbox.test.ts

step control-rls-coverage control-rls-coverage.log node packages/platform-control/node_modules/tsx/dist/cli.mjs --test --test-timeout=90000 packages/platform-control/tests/rls-tenant-coverage.test.ts

pg_env
step control-recall-rls control-recall-rls.log node scripts/lib/isolated-pg.cjs node packages/platform-control/node_modules/tsx/dist/cli.mjs --test --test-timeout=90000 packages/platform-control/tests/recall-requests-rls.test.ts

pg_env
step knowledge-operator-acceptance knowledge-operator-acceptance.log bash -c 'cd packages/platform-knowledge && node ../../scripts/lib/isolated-pg.cjs node node_modules/tsx/dist/cli.mjs --test --test-timeout=90000 tests/operator-acceptance.test.mjs'

pg_env
step knowledge-pg knowledge-pg.log bash -c 'cd packages/platform-knowledge && node ../../scripts/lib/isolated-pg.cjs node node_modules/tsx/dist/cli.mjs --test --test-timeout=90000 tests/writer-lease.test.ts tests/stg-12-rls-negative.test.ts tests/pg-knowledge-backup.test.ts tests/pg-retrieval-applicability.test.ts tests/pg-snapshot-readonly.test.ts tests/release-lookup-pure.test.ts'

export TMP=D:/tmp TEMP=D:/tmp TMPDIR=D:/tmp
export EC_ISOLATED_PG_COMMAND_TIMEOUT_MS=3600000
step real-run-live real-run-live.log node scripts/lib/isolated-pg.cjs node scripts/run-live-scenarios.mjs --out "$FINAL/run-live-final.json"
netstat -ano | grep -E ':(3197|4310)[[:space:]]' | grep -i LISTENING >> "$LOGDIR/real-run-live.log" 2>&1
echo "NETSTAT_LISTEN_GREP_EXIT=$? (1=no listener on 3197/4310)" | tee -a "$LOGDIR/real-run-live.log"

echo "ALL_DONE" >> "$SUMMARY"
echo "=== ALL_DONE $(date '+%F %T')"
