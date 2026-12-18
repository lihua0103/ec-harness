# 五插件临床学习改造的独立验证与复跑

2026-12-17 · 本轮仅用合成项目。测试结果限定于本次源码、选定用例和所列依赖。不得用这些结果替代客户环境验证、临床业务签批或上线审批。

## 本轮结果

干净镜像内 8 个平台/共用包、5 个业务插件分别执行构建及各包类型检查，26 次均退出 0。源码根与镜像中的开发规范检查均退出 0，输出 DEVELOPMENT STANDARD CHECK PASSED。知识清单检查退出 0，输出 coverage 8/8 managed plugins。

源文件与镜像逐文件比对一致。范围为 packages 和 plugins 下各包的 src、tests 全部文件，以及各包根目录的 .mjs、.js、.ts、.tsx、.cjs、.json 文件，共 1,689 项。按相对路径排序，每行依次为文件 SHA-256 小写十六进制值、两个空格、用斜杠分隔的相对路径、LF，清单整体 SHA-256 为 07632ae4831ab1f8fd86eca7b2bfcbac5e53c3355a8c88da7530d4754aaf49b6。

本次独立定点回归共 114 个测试文件，覆盖全部 23 个新增或修改的测试文件。按最后一轮互不重复的运行组统计，**684 项通过，0 失败、0 跳过、0 取消、0 待办**。其中 355 项无需 PG，329 项在临时 PG 环境中运行。以下每组命令均退出 0。先前调试、重复验证、SQL 断言和门禁不计入通过项。

| 环境 | 范围 | 通过数 |
|---|---|---:|
| 无 PG | 控制面、纠正与训练 | 100 |
| 无 PG | 知识合约、访问策略与通知 | 148 |
| 无 PG | 五插件业务与工具 | 107 |
| 临时 PG | 临床闭环与原有个案 | 38 |
| 临时 PG | 学习协议、激活与发布 | 69 |
| 临时 PG | 投影、隔离、消费与撤回 | 81 |
| 临时 PG | 知识服务 HTTP 与访问权限 | 28 |
| 临时 PG | 固定快照、候选排除与授权 | 44 |
| 临时 PG | 插件知识、验证与比较 | 69 |

各临时实例的控制面结构两次均为版本 11、123 张表，知识库结构两次均为版本 21、57 张表。合成 SQL 隔离与事件唯一性检查通过。每次测试结束均已停机、清理临时实例。

clinical-roundtrip.test.mjs 以五个插件标识和合成证据走知识服务。候选不进入旧任务，已激活且发布的方法可在新任务按适用主题命中并记录引用，撤回后方法及聚合结果消失，历史引用保留。Build 另验家族与所需证据槽位。测试中的审核、签批与项目授权均为合成条件，不能作为实际人员的批准或模型效果提升证据。

## 复建环境

使用 Debian 13 x86-64、Bash、Node.js 24.24.0、npm 11.21.3、PostgreSQL 17.12、Python 3、OpenSSL、GNU tar。原包缺少上游工作区，验证时在项目外安装公开发行包和构造本地软链接。公开版依赖与正式锁定上游的兼容性仍须在目标机验证。下列版本固定到本次直接依赖，间接依赖可能随仓库变化。正式环境按项目锁文件及组织批准的来源装配。

以下代码块在**同一个无生产配置的普通用户 Bash 会话**中依次执行，从已解压仓库根开始。不要在含真实人员、患者、凭证、业务数据库配置或生产连接的目录执行。依赖安装在空白临时目录运行，仅向包管理器提供公开包名。

```bash
set -euo pipefail
umask 077
base="$(mktemp -d)"
deps="$base/deps"
mirror="$base/source"
mkdir -p "$deps" "$mirror"
node scripts/check-development-standard.mjs
tar --exclude='./packages/*/lib' --exclude='./plugins/*/lib' \
    --exclude=node_modules --exclude=.git -cf - . | tar -C "$mirror" -xf -
(
  cd "$deps"
  npm init -y >/dev/null
  npm install --ignore-scripts --no-audit --no-fund --legacy-peer-deps --save-exact \
    typescript@6.0.3 esbuild@0.28.2 tsx@4.23.13 @types/node@22.20.1 pg@8.23.1 \
    fast-xml-parser@5.11.1 yauzl@3.4.0 @types/yauzl@2.10.3 fflate@0.8.2 \
    react@19.3.1 @types/react@19.3.2 @deepseek-ai/cordis@4.1.0 \
    @deepseek-ai/dsh-{host-webserver,sdk-client,skill,tools,user-questions}@0.2.3-alpha.4
  for name in client-store scope attachment session-persistence fs session-data \
      ptc-runtime compaction jobs util-workspace-path error shell client-config \
      util-file-drag spill workflow anonymous-user-id environment-local client-web \
      session-snapshot sdk-protocol session-telemetry session-query
  do
    dest="node_modules/@deepseek-ai/dsh-$name"
    if [[ ! -d "$dest" ]]; then
      archive=$(npm pack --ignore-scripts --silent "@deepseek-ai/dsh-$name@0.2.3-alpha.4")
      mkdir -p "$dest"
      tar -xf "$archive" --strip-components=1 -C "$dest"
    fi
  done
)
cd "$mirror"
mkdir -p node_modules/@ec-clinical
for f in "$deps"/node_modules/* "$deps"/node_modules/.bin; do ln -s "$f" node_modules/; done
for pkg in packages/* plugins/*; do
  name="$(node -p "require('./$pkg/package.json').name")"
  ln -s "$mirror/$pkg" "node_modules/$name"
  ln -s "$mirror/node_modules" "$pkg/node_modules"
done
packages=(packages/platform-{runtime,identity,workbook,viz} packages/plugin-client-common
          packages/platform-{knowledge,control,workbench} plugins/*)
for pkg in "${packages[@]}"; do (cd "$pkg" && npm run build); done
for pkg in "${packages[@]}"; do (cd "$pkg" && node node_modules/typescript/bin/tsc --noEmit); done
node scripts/check-development-standard.mjs
node scripts/verify-knowledge-coverage.mjs --release
```

知识清单检查只验证受管注册、覆盖和发布配置。各包的类型检查以各自 tsconfig 为准。单独使用合成 PG 驱动的 worker 通知测试覆盖成功、失败、进程退出和超时路径，后续服务测试另连真实本机 PG。

## 不依赖 PG 的定点测试

```bash
echo "control..."
(cd packages/platform-control && node --import tsx --test --test-concurrency=2 tests/{learning-sink-semantics,orc-08-case-kinds,training,training-wiring,training-http-service,nfr08-usage-by-role,evaluation-set,experiment-attribution,arm-comparison-protocol,clinical-correction,role-evaluation-seen-cases,run-binding-cross-run,scenario-binding-roundtrip,training-routes}.test.ts)
echo "knowledge..."
(cd packages/platform-knowledge && node --import tsx --loader ./tests/src-loader.mjs --test --test-concurrency=2 tests/{clinical-correction,clinical-idempotency,clinical-delivery,clinical-projection,clinical-pattern-http,clinical-pattern-service,clinical-patterns,learning-case-source-kinds,prj-08-center-applicability}.test.ts tests/{pg-bridge-notification,validation-lens,role-cards-v2,lens-viewer-directory,lens-read,learning-triage,edc-role-lens,edc-applicability,claim-digest,b3-prj08-center-applicability}.test.mjs)
echo "plugins..."
node --import tsx --test --test-concurrency=2 plugins/dm-dvp/tests/{knowledge-capture-shape,knowledge-validators-pure,knowledge-hygiene,method-topic,tool-contract,role-by-header}.test.ts plugins/dm-listing/tests/{manual-methods,tool-contract}.test.ts plugins/dm-participants/tests/{core,data}.test.ts plugins/dm-viz/tests/{knowledge-validators,pipeline-errors,host-errors}.test.ts plugins/dm-participants/tests/{pipeline-errors,host-errors}.test.ts plugins/edc-build/tests/{worker-review,tools,knowledge}.test.ts
```

## 本机一次性 PostgreSQL 冒烟

仅在专用 Linux 测试机执行。通过系统工具链或已核验的 Debian 17.12 服务端与客户端软件包提供 PG 二进制。本次用 dpkg-deb 解压到临时目录、无需注册系统服务。将 PG_BIN 指向含 initdb、postgres、pg_ctl、psql、createdb 的同一目录。每组测试独立初始化集群，关闭 Unix 套接字，只监听 IPv4 回环并使用随机密码。不要开启 shell 跟踪。脚本只处理本次 mktemp 创建并核对过的实例。清理时身份不符会保留目录并报错，需查明原因后再处理。

每组先在两个空库依次安装控制面与知识库结构并重复执行一次，再以合成租户测试行级访问隔离、越权更新与事件唯一性。在这个实例上，服务测试从本次新建的默认库取得连接。单测组包含纯逻辑和真实数据库使用场景，不能把每条断言都计作一次数据库集成测试。

```bash
cat >"$base/local-pg.sh" <<'PG_SCRIPT'
#!/bin/bash
set -euo pipefail
umask 077
NODE_BIN="$(dirname "$(command -v node)")"
PG_BIN="$(realpath "${PG_BIN:?请先设置并导出 PG_BIN}")"
export PATH="$PG_BIN:/usr/bin:/bin"
test "$(command -v postgres)" = "$PG_BIN/postgres"
test ! -v EC_TEST_PG_RUN
cd "$1"
work="$(mktemp -d /tmp/dsh-newdb.XXXXXX)"
test -d "$work" && test -O "$work"
export PGHOST=127.0.0.1 PGUSER=k_smoke PGPORT="$(python3 -c 'import socket;s=socket.socket();s.bind(("127.0.0.1",0));print(s.getsockname()[1]);s.close()')"  PGDATABASE=postgres PGCONNECT_TIMEOUT=5
export PGPASSWORD="$(openssl rand -hex 26)"
unset PGSERVICE PGHOSTADDR PGSERVICEFILE PGOPTIONS PGPASSFILE || true
cleanup() {
  if [[ -f "$work/data/postmaster.pid" ]]; then
    read -r daemon < "$work/data/postmaster.pid"
    [[ "$daemon" =~ ^[0-9]+$ ]] && [[ "$(readlink -f /proc/"$daemon"/exe)" == "$PG_BIN/postgres" ]] || { echo "Process identity mismatch. Retained $work"; return 1; }
    test "$(sed -n '2p' "$work/data/postmaster.pid")" = "$work/data" || { echo "Unexpected datadir. Retained $work"; return 1; }
    pg_ctl -s -D "$work/data" -m fast -w stop || return 1
  fi
  [[ "$work" == /tmp/dsh-newdb.?????? && ! -e "$work/data/postmaster.pid" ]] && rm -r -- "$work"
  echo 'Temporary loopback only instance stopped and removed.'
}
trap cleanup EXIT
echo "$PGPASSWORD" > "$work/pass"
initdb --pgdata="$work/data" --username="$PGUSER" --no-locale --encoding=UTF8 --auth=scram-sha-256 --pwfile="$work/pass" > "$work/init"
rm "$work/pass"
pg_ctl -s -w -D "$work/data" -l "$work/pg.log" -o "-p $PGPORT -c unix_socket_directories='' -h 127.0.0.1 -c jit=off" start || { cat "$work/pg.log"; exit 1; }
psql -X -v ON_ERROR_STOP=1 -Atc "select version(),current_setting('listen_addresses')='127.0.0.1'"
for pkg in control knowledge; do
 echo "SCHEMA $pkg"
 db="smoke_$pkg"
 createdb "$db"
 args=()
 for f in identity schema-ladder search-indexes asset-bytes rls-policies; do [[ -f "packages/platform-$pkg/pg/$f.sql" ]] && args+=(-f "packages/platform-$pkg/pg/$f.sql"); done
 for n in 1 2; do
   psql -X -q -v ON_ERROR_STOP=1 -d "$db" "${args[@]}" > "$work/schema.out" 2>&1 || { tail -14 "$work/schema.out"; exit 1; }
   psql -X -At -v ON_ERROR_STOP=1 -d "$db" -c "select 'applied #$n | schema='||schema_version||' | tables='||(select count(*) from pg_tables where schemaname='public') from store_identity"
 done
done
psql -X -q -v ON_ERROR_STOP=1 -At -d smoke_knowledge <<'SQL'
begin;
insert into learning_cases(case_id,org_id,region,plugin_id,project_id,event_id,source_event,hypothesis_key,status,created_at,updated_at)
select 'case'||i,'SYN'||i,'SYN','dm-dvp','STUDY1','event1','{}','learning','PENDING','S','S'
from generate_series(1,2) i;
set local role ec_knowledge_writer;
set local app.org_id='SYN1';
do $code$
begin
  if (select count(*) from learning_cases where event_id='event1')<>1 or exists(select 1 from learning_cases where org_id<>'SYN1') then raise exception 'learning_cases tenant select'; end if;
  begin
    update learning_cases set org_id='SYN2' where case_id='case1';
    raise exception 'expected denied write';
  exception when insufficient_privilege then null;
  end;
  begin
    insert into learning_cases select 'case3',org_id,region,plugin_id,project_id,event_id,source_event,hypothesis_key,category,status,proposal,created_at,updated_at from learning_cases where case_id='case1';
    raise exception 'expected duplicate event denial';
  exception when unique_violation then null;
  end;
end $code$;
select 'learning_cases RLS + duplicate event passed';
rollback;
SQL
if [[ "$#" -gt 1 ]];then
 shift
 unset EC_CLINICAL_PG_URL DATABASE_URL KNOWLEDGE_PG_DB_MAP
 export KNOWLEDGE_PG_URL="postgresql://$PGUSER:$PGPASSWORD@$PGHOST:$PGPORT/postgres"
 export PATH="$NODE_BIN:$PATH"
 test ! -v EC_TEST_PG_RUN
 echo 'Independent loopback smoke test, no Windows runner flags'
 "$@" 2>&1 | sed -u -E 's/postgres(ql)?:\/\/[^[:space:]]+/[connection-redacted]/g;s/[a-f0-9]{52}/[long-id]/g'
fi
PG_SCRIPT
```

本节命令不设置官方运行标记，不为任何需要 Windows 身份校验或统一 PG 夹具的测试代签。遇到失败应检查单项输出和测试涉及的业务边界。不要把本机地址替换成共享实例。

```bash
bash "$base/local-pg.sh" "$mirror" bash -c '
set -eu
cd packages/platform-knowledge
node --import tsx --test --test-concurrency=4 tests/{clinical-roundtrip,golden,learning-cases,learning-case-payload,hygiene,safe-seed-topics,knowledge-review-tools,operator-acceptance,read-pinned-consumption}.test.mjs
'

bash "$base/local-pg.sh" "$mirror" bash -c '
set -eu
cd packages/platform-knowledge
node --import tsx --loader ./tests/src-loader.mjs --test --test-concurrency=3 tests/{knw-05-06-learning-signals,learning-protocol,learning-case-lookup,scope-escalation,activation,activation-bypass,authority-meta,release-policy,run-binding-file,remediation-safety}.test.mjs
'

bash "$base/local-pg.sh" "$mirror" bash -c '
set -eu
cd packages/platform-knowledge
node --import tsx --loader ./tests/src-loader.mjs --test --test-concurrency=3 tests/{knw-05-06-learning-signals-wiring,capture-disable-switch,capture-topics-cardmeta,identity-scope,scope,scope-and-pointer,scope-promotion,consumption-license,consumption-store,consumption-read-guard,publish-consume-activation,publish-consume-release,project-profile,isolation,projection,projection-query,projection-scope}.test.mjs
'

bash "$base/local-pg.sh" "$mirror" bash -c '
set -eu
cd packages/platform-knowledge
node --import tsx --loader ./tests/src-loader.mjs --test --test-concurrency=3 tests/{access-read-members,b3-knw13-usage-scope,binding-http,business-decision-http,http,lens-read-http,read-facts-http,scope-promotion-http}.test.mjs
'

bash "$base/local-pg.sh" "$mirror" bash -c '
set -eu
cd packages/platform-knowledge
node --import tsx --loader ./tests/src-loader.mjs --test --test-concurrency=3 tests/{authoritative-binding,binding-consume-pinned,cordis-release-policy-wiring,lens-read-service,pinned-candidate-exclusion,pinned-snapshot,read-facts,review-candidates}.test.mjs tests/knw-05-review-candidates.test.ts
'

bash "$base/local-pg.sh" "$mirror" bash -c '
set -eu
node --import tsx --test --test-concurrency=3 plugins/dm-dvp/tests/{knowledge-tools,knowledge}.test.ts plugins/dm-listing/tests/{knowledge-loop,platform-knowledge,comparison}.test.ts plugins/dm-participants/tests/{knowledge,knowledge-validate,knowledge-validators}.test.ts plugins/dm-viz/tests/{knowledge,knowledge-validate}.test.ts
'
```

结束时确认各次出现实例已停机和清理提示，检查本机没有遗留测试实例，再清理本次创建的临时镜像和依赖。不要归档 node_modules、运行日志、数据目录、凭证、绝对路径、.git 或源映射。

## 上线前的缺口

- 在项目正式指定的 Windows、PowerShell、上游和 PostgreSQL 配置中复跑官方门禁。隔离器会校验 CIM 进程身份。默认空间预算为预留 8 GiB、允许增长 10 GiB。scripts/verify-all.cjs 第 606 行将整轮增长上限设为 24 GiB，连同预留空间合计 32 GiB。本机 Linux 临时文件系统总容量不足 5 GiB。这里没有执行官方 PG 全套夹具或 scripts/verify-all.cjs。工作台只验证了构建和类型。正式全量门禁与浏览器真测应串行。
- 在授权的真实模型、独立测试租户及业务 QA 环境验证新任务选取、引用、撤回、无权访问、误用与漏用。固定的合成样本仅证明对应服务路径。未进行线上迁移、压测、正式签批、发布或生产回滚演练。

## 交付流程的累计回放

七个影响域的依赖图已在仓库根重建，初始仅 inspect 就绪。交付前把下表按顺序传入调度脚本。脚本只计算依赖关系，不执行测试，也不审核证据内容。以下 PASS 均受各自证据范围限制。

| 证据 | 节点 | 状态 | 核验依据 |
|---|---|---|---|
| E01 | inspect | PASS | 输入清单见 evidence/clinical-learning-20261217/summary.json 与 input-inventory.csv，原包 3,257 个文件。 |
| E02 | scope | PASS | CLINICAL-LEARNING-IMPLEMENTATION-20261217.md 第 1、2 节界定五插件、人工纠正及权限边界。 |
| E03 | design | PASS | 同文第 3 至 5 节描述规则预览、受控投递、隔离、复盘、发布和撤回。 |
| E04 | cases | PASS | 同文第 7 节及 evidence/clinical-learning-20261217/preview 的五插件和待人工澄清样例。 |
| E05 | build:agent | PASS | 知识接线 searchPluginPinned 与 EDC 复核读取接口，见 run-binding-file 和 worker-review 测试。 |
| E06 | build:knowledge | PASS | 临床纠正规则、幂等与授权归纳，见 clinical-projection、clinical-idempotency、clinical-patterns 和 clinical-pattern-service 测试。 |
| E07 | build:plugin | PASS | 五插件方法检索及工具注册，见插件知识、工具与错误路径测试。 |
| E08 | build:training | PASS | 评测集、归因与已暴露用例检测，见 evaluation-set、experiment-attribution 和 role-evaluation-seen-cases 测试。 |
| E09 | build:security | PASS | 受信通道、旧备注权限、跨组织与项目隔离，见 clinical-pattern-http、clinical-correction、isolation 和 projection-scope 测试。 |
| E10 | build:api | PASS | 控制面纠正预览、提交及知识接口，见两个平台包的 clinical-correction 以及 clinical-pattern-http 测试。 |
| E11 | build:data | PASS | 投影隔离、开案冲突处理与 PG 通知，见 projection、projection-query、pg-bridge-notification 及临时 PG 验证。 |
| E12 | review | PASS | 独立复核已检查变更及显式场景冻结与快照摘要一致性。保留正式环境和真实模型的验收阻断。 |
| E13 | standard | PASS | 在源码仓库根和干净镜像执行开发规范检查，退出 0。 |
| E14 | test | PASS | 本页独立定点回归与清单检查。此结论仅针对列出的命令。 |
| E15 | ai-eval | BLOCKED | 已验证合成后续 Run 的方法命中、引用和撤回。真实模型与目标机器不可用，未完成临床业务 QA。 |

回放退出 0，状态 BLOCKED，受阻节点 ai-eval。accept 依赖该节点通过，尚未就绪，无验收事件。复算命令如下。

```bash
node .agents/skills/dsh-delivery/scripts/dispatch.mjs <<'EVENTS'
{"mode":"feature","areas":["agent","knowledge","plugin","training","security","api","data"],"events":[
  {"id":"inspect","status":"PASS","evidence":"E01"},
  {"id":"scope","status":"PASS","evidence":"E02"},
  {"id":"design","status":"PASS","evidence":"E03"},
  {"id":"cases","status":"PASS","evidence":"E04"},
  {"id":"build:agent","status":"PASS","evidence":"E05"},
  {"id":"build:knowledge","status":"PASS","evidence":"E06"},
  {"id":"build:plugin","status":"PASS","evidence":"E07"},
  {"id":"build:training","status":"PASS","evidence":"E08"},
  {"id":"build:security","status":"PASS","evidence":"E09"},
  {"id":"build:api","status":"PASS","evidence":"E10"},
  {"id":"build:data","status":"PASS","evidence":"E11"},
  {"id":"review","status":"PASS","evidence":"E12"},
  {"id":"standard","status":"PASS","evidence":"E13"},
  {"id":"test","status":"PASS","evidence":"E14"},
  {"id":"ai-eval","status":"BLOCKED","evidence":"E15"}
]}
EVENTS
```
