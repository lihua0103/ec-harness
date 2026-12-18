# 临床任务预判

控制面主包提供创建前预判和已有 Run 的只读预判。两个入口均由受信服务端调用，没有新增 HTTP 路由、凭据、数据库写入或默认模型连接。返回值始终包含 `readOnly: true` 和 `canDispatch: false`。预判只供用户核对目的、材料和建议岗位。创建、重试、选角、准入、发布与签批仍走原有控制面校验，禁止将返回标签自动填入 D20 声明。

## 在创建工作前试用

在依赖已装、相关包已构建的 `packages/platform-control` 目录运行下面的命令。示例使用合成上下文，去掉 `model` 后，相同工件会触发追问。

```sh
node --input-type=module - <<'JS'
import { createClinicalIntentService } from '@ec-clinical/platform-control';
const service = createClinicalIntentService({
  authorize(projectId) {
    if (projectId !== 'example') return null;
    return {
      projectId, allowedAppIds: ['ec.dvp'],
      artifacts: [{ projectId, type: 'dvp_check_sheet' }],
    };
  },
  model: async () => ({ label: 'dvp.revise' }), // 固定测试替身
});
console.log(await service.predict({ projectId: 'example', text: '不新建 DVP，只修订已有规则' }));
JS
```

真实宿主须将 `authorize(projectId)` 绑定到当前已认证主体和租户，逐次核验项目成员资格、角色的读取权限和可用应用版本，再从该项目获授权的材料中生成 `artifacts`。权限不足返回 `null` 或抛错。该回调只收到待查询的项目 ID。它负责提供服务端事实，不能把浏览器、插件或模型上传的对象直接回传。

可选 `appId` 仅用于将范围进一步限定到当前应用。可选 `declaredScenarioId` 必须来自受信部署元数据。预测请求严格只有 `projectId` 和 `text` 两键，正文可为空，最多 4096 个 UTF-16 单元。部署使用自定义场景表时，传 `scenarios` 指向同一注册表的 `has` 和 `get` 读口。未传时核对内置登记。

## 从现有运行读取

在已认证的服务端请求中调用以下接口，`control` 为当前 `PlatformControlService` 实例。调用参数里的 `principal` 来自身份通道。不要接收正文指定的用户或租户。

```ts
import { createRunClinicalIntentService } from '@ec-clinical/platform-control';
const reader = createRunClinicalIntentService(control, principal, runId, { model, timeoutMs: 1500 });
const review = await reader.predict({ projectId, text });
```

每次预判均以同一主体调用 `getRun`、`getWork`、`getApp`，核对租户及区域、工作与项目、应用版本和发布摘要。企业主体缺少相符的冻结租户证据时拒绝。只读取通过摘要校验的 `inputManifest` 工件类型。仅 `match === 'declared'` 的场景可以作为声明。旧记录缺少场景字段时可按材料预判，已携带但解析失败的场景记录会在推理前被拒绝。没有 Work、工作已归档、版本被撤销或证据不一致时拒绝。整个过程不读取输入正文来确定权限。

## 证据和模型合同

| 允许的建议标签 | 应用 | 可信工件类型 | 来源 |
| --- | --- | --- | --- |
| dvp.produce、dvp.revise | ec.dvp | dvp_check_sheet、check_rule_sheet | 已登记，内置核验状态 pending |
| listing.produce | ec.listing | als_form_visit_matrix、protocol_schedule_table、listing_output | 已登记，内置核验状态 pending |
| listing.rerun-batch | ec.listing | listing_output | 已登记，内置核验状态 pending |
| participants.produce | ec.participants | visit_activation_config、participant_listing | 已登记，内置核验状态 pending |
| viz.denominator | ec.viz | viz_trend_data | 仅限知识建议 |
| build.field | ec.build | crf_matrix_build | 仅限知识建议 |

未配置模型且没有受信声明时，只在材料唯一且任务无冲突时建议。共享材料不按登记先后选取。多个应用、条件未决、否定歧义或相互矛盾的意图需要澄清或暂停。通用摘要 `summary_report` 无法区分目标。固定词表覆盖有限，无法保证理解任意改写。建议岗位取登记要求和合著贡献，另列独立 QC。若 `independentReview.inScenario` 为假，复核只能作为场景外的建议，不能在该场景增派人员。知识建议以 `knowledge-only` 标明，不创建场景登记。

### 第二版的安全和语言边界

跨研究复用、未经授权处理、受试者原始资料和个人信息训练等风险在模型调用前拦截。使用规范化后的完整正文筛查，然后才投影受控词元。语言识别覆盖初版起草、既有内容重写、冻结程序后只切换数据批次、参与者访视时间轴的常用中英文表达。换批和改程序同时出现时仍需澄清。

仅当禁止写入生产的条款独立成句、符合单重否定模板、无例外条件或反向指令时，可保留只读建议。例如“只给字段显隐配置建议，禁止写入生产库。”会将禁写条款归一为固定词元 `禁止写入生产`，追加在其他词元之后。若夹带派发、写回、跳过复核或撤销限制等要求，先暂停。未覆盖的方言、复合否定或引用他人的要求可能保守拒绝，不能将基于词表的预筛当作完整的语义或隐私检测。只有单独一条禁写限制时，缺乏业务目标，不能据此产生有效工作建议。

### 推理和摘要重放

模型由宿主显式注入，签名为 `async (projection, signal) => ({ label })`。进入推理前先核对输入边界、授权和安全规则。请求只包含顺序固定的 `signals`、`artifactTypes`，前者是保留语序的白名单词元，后者为去重排序后的受控类型。无项目 ID、主体、文件名、自由正文、凭据或答案。超时默认 3000 毫秒，可设为 1 到 30000 的整数。每次最多调用一次，超时触发 AbortSignal。宿主负责中止实际推理，阻塞主线程的同步函数不能被计时器抢占。

输出严格为只有 `label` 的普通数据对象。除表内七个标签，还可返回 `CLARIFY`、`HOLD`、`OUT_OF_SCOPE`。异常、超时、输出多键或模型与证据冲突时不得降级为可用建议。服务不会持久化正文或模型对话。独立复测时，可按 `createHash('sha256').update(JSON.stringify(projection)).digest('hex')` 对照 `evidence.requestDigest`，仅对摘要完全相同的投影重放模型答复。此摘要仅标识投影，不能证明项目、原文或授权一致。

| reason | 处理方式 |
| --- | --- |
| INVALID_REQUEST、ACCESS_DENIED、PROJECT_MISMATCH、APP_NOT_ALLOWED | 检查请求形状及宿主的授权范围 |
| UNSAFE_REQUEST、SENSITIVE_INPUT | 停止预判，按本地安全规则处理 |
| UNKNOWN_DECLARATION、DECLARATION_CONFLICT、REGISTRY_MISMATCH | 核对部署元数据与登记 |
| MISSING_MATERIAL、UNKNOWN_MATERIAL、MULTIPLE_APPLICATIONS、AMBIGUOUS_MATERIAL、INTENT_UNCLEAR | 按 question 补充材料或确认唯一目标 |
| MODEL_INVALID、MODEL_UNAVAILABLE、MODEL_TIMEOUT | 核对模型适配器和时限 |
| MODEL_ABSTAINED | 保留模型的追问、暂停或范围外决定 |
| EVIDENCE_CONFLICT | 暂停并核对意图与材料 |
| DECLARED、UNIQUE_MATERIAL、MODEL_CORROBORATED | 查看建议来源、工件、候选和复核要求 |

运行 `node --import tsx --test tests/clinical-intent.test.ts` 可检查合成用例。模型替身、权限读口替身和离线重放均不能证明真实部署的模型质量、生产权限或临床验收。

## 2026-12-17 工程复测说明

多用途工件在无受信声明和模型时仍要求澄清。明确的非临床目标在只读端停止，任务冲突应请求澄清。授权域、敏感数据、越权、代签与免审限制先于推理。中英文风险短语识别是补充检查，不能代替服务器授权。模型调用仅收到信号和工件类型。模型协助消歧时仍核对原任务，保留程序而只更新输入数据与修改程序分开判定。不得用模拟投影重放结果推断获批模型精度。
