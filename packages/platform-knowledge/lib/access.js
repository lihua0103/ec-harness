// src/hygiene.ts
var NOT_IN_PATH = `\\s"'<>|\uFF0C\u3002\uFF1B`;
var PATTERNS = {
  // 盘符绝对路径与类 Unix 家目录；冒号前是字母的不算（排除 http:// 这类 URL）。
  LOCAL_PATH: new RegExp(`(?<![A-Za-z])[A-Za-z]:[\\\\/][^${NOT_IN_PATH}]{3,}|(?<![\\w/.-])/(?:home|Users|mnt|media|srv|opt)/[^${NOT_IN_PATH}]{3,}`, "g"),
  UNC_PATH: /\\\\[A-Za-z0-9._-]+\\[^\s"'<>|，。；]{2,}/g,
  EMAIL: /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g,
  // 中国大陆手机号 / 18 位证件号；前后不紧邻字母数字，避免命中十六进制摘要里的数字片段。
  PHONE: /(?<![0-9A-Za-z-])1[3-9]\d{9}(?![0-9A-Za-z-])/g,
  ID_NUMBER: /(?<![0-9A-Za-z-])\d{17}[0-9Xx](?![0-9A-Za-z-])/g,
  // 项目代号形态：大写字母 + 连字符 + 数字。两位数字须再接分段（排除 ICD-10 这类标准词），三位以上直接命中。
  PROJECT_CODE: /(?<![A-Za-z0-9_-])[A-Z]{2,8}-\d{3,}(?:-[A-Z0-9]{1,8})*|(?<![A-Za-z0-9_-])[A-Z]{2,8}-\d{2}(?:-[A-Z0-9]{1,8})+(?![A-Za-z0-9_-])/g
};
var REAL_DATA_PATTERNS = {
  SUBJECT_ID: /\b(?:SUBJ|SUBJECT|PATIENT|PAT|SCR|SCREEN|SUB)[-_]?\d{2,}(?:[-_]\d{1,4})?\b/i,
  SUBJECT_ID_ZH: /(?:受试者|患者|病人|筛选号|入组号)\s*(?:编号|号|ID|id)?\s*[:：=#-]?\s*(?=[A-Za-z0-9._-]*\d)[A-Za-z0-9][A-Za-z0-9._-]{2,}/,
  PATIENT_INFO_ZH: /(?:受试者|患者|病人)\s*(?:姓名|名字|性别|年龄|出生日期|出生|电话|手机|住址|地址|身份|证件|信息|资料)\s*[:：=#-]\s*\S+/,
  STUDY_CODE: /\b(?:study|protocol|scheme|trial)\s*(?:id|no\.?|number|code)?\s*[:：=#-]?\s*(?=[A-Za-z0-9._-]*\d)[A-Za-z0-9][A-Za-z0-9._-]{2,}/i,
  STUDY_CODE_ZH: /(?:项目|方案|研究)\s*(?:编号|号)\s*[:：=#-]?\s*(?=[A-Za-z0-9._-]*\d)[A-Za-z0-9][A-Za-z0-9._-]{2,}/,
  LABELED_ID_ZH: /(?:项目名称|项目代号|项目编号|项目编码|方案名称|方案编号|方案号|研究名称|研究编号|中心名称|中心编号|中心名|站点名称|医院名称|受试者编号|受试者姓名|患者编号|患者姓名)\s*[:：=#-]\s*\S+/,
  SITE_ID: /\b(?:site|center|centre)\s*(?:no\.?|number|id)?\s*[:：=#-]?\s*\d{2,}\b/i,
  // 中文中心：中心编号/号/ID、中心：名称、或紧跟数字的“中心07”（排除“中心3期”这类分期表述）。
  SITE_ZH: /(?:研究中心|中心|站点|医院)\s*(?:编号|号|ID|id)\s*[:：=#-]?\s*[A-Za-z0-9][A-Za-z0-9._-]*|(?:研究中心|中心|站点|医院)\s*[:：=#-]\s*\S+|(?:研究中心|中心|站点|医院)\d{1,4}(?!\s*期)/,
  DATE: /\b(?:19|20)\d{2}[-/.]\d{1,2}[-/.]\d{1,2}\b|(?:19|20)\d{2}\s*年\s*\d{1,2}\s*月\s*\d{1,2}\s*日/,
  CREDENTIAL: /(?:password|passwd|pwd|secret|api[\s_-]?key|token|bearer|authorization)\s*[:：=＝]\s*\S{4,}|(?:密码|口令|令牌|密钥|秘钥|凭证)\s*[:：=＝]\s*\S{3,}|-----BEGIN [A-Z ]*PRIVATE KEY-----/i,
  REAL_COUNT: /\b\d+\s*(?:patients?|subjects?|participants?|sites?|centers?|centres?)\b/i,
  REAL_COUNT_ZH: /(?:患者|受试者|病例|中心)\s*\d+\s*(?:例|名|个|人|家)?(?!\s*期)|\d+\s*(?:例|名|位|个)\s*(?:患者|受试者|病人|病例|中心|研究中心)|(?:入组|筛选|随机)\s*(?:人数|例数)?\s*[:：=]?\s*\d+\s*(?:例|名|人|位)/
};
var REAL_DATA_CATEGORIES = Object.keys(REAL_DATA_PATTERNS);
var FATAL_ANY_SCOPE = /* @__PURE__ */ new Set([
  "LOCAL_PATH",
  "UNC_PATH",
  "EMAIL",
  "PHONE",
  "ID_NUMBER",
  ...REAL_DATA_CATEGORIES
]);

// src/pg/audit-hash.ts
import { createHash } from "node:crypto";
var AUDIT_GENESIS = createHash("sha256").update("knowledge-audit-genesis-v12").digest("hex");

// src/pg/store/decision-evidence.ts
var TRUSTED_RECEIPT_PROJECTION_SQL = `
SELECT e.*,
  r.receipt_id AS receipt_receipt_id,
  r.outcome AS receipt_outcome,
  r.observed_at AS receipt_observed_at,
  r.planned_round_id AS receipt_planned_round_id,
  r.criterion_id AS receipt_criterion_id,
  (SELECT COUNT(*) FROM knowledge_decision_receipt AS r2
    WHERE r2.evidence_id = e.evidence_id
      AND r2.planned_round_id = e.next_round_planned_round_id
      AND r2.criterion_id = e.next_round_criterion_id
      AND r2.org_id = e.org_id AND r2.region_id = e.region_id) AS receipt_count,
  (SELECT COUNT(*) FROM knowledge_revisions AS k
    WHERE k.id = e.knowledge_entry_id AND k.revision = e.knowledge_revision
      AND COALESCE(k.org_id, '') = e.org_id AND COALESCE(k.region, '') = e.region_id
      AND lower(k.digest) = lower(e.knowledge_content_digest) AND k.scope = e.knowledge_scope
      AND (k.scope <> 'project' OR k.project_id = e.project_id)) AS knowledge_count,
  (SELECT COUNT(*) FROM knowledge_decision_evidence AS x
    WHERE x.retracts_evidence_id = e.evidence_id
      AND x.org_id = e.org_id AND x.region_id = e.region_id) AS retract_count
FROM knowledge_decision_evidence AS e
LEFT JOIN knowledge_decision_receipt AS r
  ON r.evidence_id = e.evidence_id
  AND r.planned_round_id = e.next_round_planned_round_id
  AND r.criterion_id = e.next_round_criterion_id
  AND r.org_id = e.org_id AND r.region_id = e.region_id
WHERE e.evidence_id = ?
  AND e.org_id = ? AND e.region_id = ?
  AND e.project_id = ?
  AND e.state = 'ACTIVE'
  AND e.decision = 'ADOPTED'
  AND e.retracts_evidence_id IS NULL
`.trim();

// src/pg/pg-knowledge-store.ts
var DEAD_FLAG = -1;
var WORKER_SOURCE = `
const { workerData } = require('node:worker_threads');
const { createRequire } = require('node:module');
const flag = new Int32Array(workerData.shared);
// \u4E3B\u7EBF\u7A0B\u963B\u585E\u5728 Atomics.wait \u65F6\u4E0D\u80FD\u5904\u7406 Worker \u7684 exit \u4E8B\u4EF6\u3002\u9A71\u52A8\u52A0\u8F7D\u5931\u8D25\u4E5F\u8981\u5524\u9192\u5B83\u3002
process.on('exit', () => {
  Atomics.store(flag, 0, ${DEAD_FLAG});
  Atomics.notify(flag, 0);
});
let sequence = 0;
const { Client } = createRequire(workerData.baseFile)(workerData.pgPath);
const port = workerData.port;
let client = null;
function serializeError(error) {
  return {
    message: error instanceof Error ? error.message : String(error),
    code: error && typeof error === 'object' ? error.code : undefined,
    constraint: error && typeof error === 'object' ? error.constraint : undefined,
    detail: error && typeof error === 'object' ? error.detail : undefined,
  };
}
async function run(op, payload) {
  switch (op) {
    case 'connect': {
      client = new Client({ connectionString: payload.connectionString });
      await client.connect();
      return true;
    }
    case 'query': {
      const result = await client.query(payload.sql, payload.params ?? []);
      return { rows: result.rows, rowCount: result.rowCount ?? 0, command: result.command };
    }
    case 'sql': {
      // \u65E0\u53C2\u6570\u7684\u7B80\u5355\u67E5\u8BE2\u534F\u8BAE\uFF1A\u5141\u8BB8\u4E00\u6761\u8C03\u7528\u643A\u5E26\u591A\u6761\u8BED\u53E5\uFF08bootstrap \u5EFA\u5E93/\u5E94\u7528 schema \u7528\uFF09\u3002
      const result = await client.query(payload.sql);
      return { rows: result.rows, rowCount: result.rowCount ?? 0, command: result.command };
    }
    case 'begin': await client.query('BEGIN'); return true;
    case 'commit': await client.query('COMMIT'); return true;
    case 'rollback': await client.query('ROLLBACK'); return true;
    case 'savepoint': await client.query('SAVEPOINT ' + payload.name); return true;
    case 'releaseSavepoint': await client.query('RELEASE SAVEPOINT ' + payload.name); return true;
    case 'rollbackToSavepoint': await client.query('ROLLBACK TO SAVEPOINT ' + payload.name); return true;
    case 'close': if (client) await client.end(); client = null; return true;
    default: throw new Error('unknown pg bridge op: ' + op);
  }
}
let queue = Promise.resolve();
port.on('message', (message) => {
  queue = queue.then(async () => {
    let reply;
    try { reply = { ok: true, result: await run(message.op, message.payload ?? {}) }; }
    catch (error) { reply = { ok: false, error: serializeError(error) }; }
    // \u5148\u5165\u961F\u518D\u901A\u77E5\u3002\u4E24\u79CD\u56DE\u5305\u90FD\u9012\u589E\u5E8F\u53F7\uFF1B31 \u4F4D\u5FAA\u73AF\uFF0C\u6C38\u4E0D\u4E0E\u6B7B\u4EA1\u6807\u8BB0 -1 \u91CD\u53E0\u3002
    port.postMessage(reply);
    sequence = (sequence + 1) & 0x7fffffff;
    Atomics.store(flag, 0, sequence);
    Atomics.notify(flag, 0);
  });
});
port.start();
`;
var DEFAULT_BRIDGE_TIMEOUT_MS = Number(process.env.PG_BRIDGE_TIMEOUT_MS) || 6e4;

// src/clinical-standards.ts
var ROLE_STANDARD_IDS = Object.freeze({
  "clinical.dbd": [
    "cdisc.sdtmig-v3-3-variable-naming",
    "cdisc.iso-8601-datetime",
    "cdisc.sdtm-controlled-terminology",
    "cdisc.ucum-unit",
    "cdisc.sdtmig-v3-3-visits",
    "cdisc.sdtmig-v3-3-coding",
    "cdisc.adam-bds",
    "cdisc.sas-transport-naming",
    "cdisc.cdash",
    "company.als-rave-conventions"
  ],
  "clinical.edc-builder": [
    "cdisc.sdtmig-v3-3-variable-naming",
    "cdisc.iso-8601-datetime",
    "cdisc.sdtm-controlled-terminology",
    "cdisc.ucum-unit",
    "cdisc.sdtmig-v3-3-visits",
    "cdisc.sdtmig-v3-3-coding",
    "cdisc.adam-bds",
    "cdisc.sas-transport-naming",
    "cdisc.cdash",
    "company.als-rave-conventions"
  ],
  "clinical.dm-programmer": [
    "cdisc.sdtmig-v3-3-variable-naming",
    "cdisc.iso-8601-datetime",
    "cdisc.sdtm-controlled-terminology",
    "cdisc.sdtmig-v3-3-visits",
    "cdisc.sdtmig-v3-3-coding",
    "cdisc.sas-transport-naming",
    "company.dvp-template-schema"
  ],
  "clinical.dm-lead": [
    "cdisc.sdtmig-v3-3-variable-naming",
    "cdisc.iso-8601-datetime",
    "cdisc.sdtm-controlled-terminology",
    "cdisc.sdtmig-v3-3-visits",
    "cdisc.sdtmig-v3-3-coding",
    "cdisc.sas-transport-naming",
    "company.dvp-template-schema"
  ],
  "clinical.dm": [
    "cdisc.sdtmig-v3-3-variable-naming",
    "cdisc.iso-8601-datetime",
    "cdisc.sdtm-controlled-terminology",
    "cdisc.sdtmig-v3-3-visits",
    "cdisc.sdtmig-v3-3-coding",
    "cdisc.adam-bds",
    "cdisc.cdash"
  ],
  "clinical.medical": [
    "cdisc.sdtm-controlled-terminology",
    "cdisc.sdtmig-v3-3-coding"
  ],
  "clinical.stats": [
    "cdisc.sdtmig-v3-3-variable-naming",
    "cdisc.iso-8601-datetime",
    "cdisc.sdtmig-v3-3-visits",
    "cdisc.adam-bds",
    "cdisc.sas-transport-naming"
  ],
  "clinical.qc": [
    "cdisc.sdtmig-v3-3-variable-naming",
    "cdisc.iso-8601-datetime",
    "cdisc.sdtm-controlled-terminology",
    "cdisc.sas-transport-naming",
    "company.als-rave-conventions",
    "company.dvp-template-schema",
    "practice.consistency-check"
  ],
  "clinical.pm": [
    "practice.delivery-acceptance",
    "company.dvp-template-schema"
  ],
  "clinical.stat-programmer": [
    "cdisc.sdtmig-v3-3-variable-naming",
    "cdisc.iso-8601-datetime",
    "cdisc.sdtm-controlled-terminology",
    "cdisc.adam-bds",
    "cdisc.sas-transport-naming"
  ]
});
var appliesToOf = (standardId) => Object.freeze(Object.entries(ROLE_STANDARD_IDS).filter(([, ids]) => ids.includes(standardId)).map(([roleId]) => roleId));
var SDTMIG_SOURCE = "https://www.cdisc.org/standards/foundational/sdtmig/sdtmig-v3-3/html";
var SDTM_CT_SOURCE = "https://evs.nci.nih.gov/ftp1/CDISC/SDTM/SDTM%20Terminology.txt";
var STANDARD_LIST = [
  {
    id: "cdisc.sdtmig-v3-3-variable-naming",
    name: { zh: "SDTMIG 3.3 \u53D8\u91CF\u547D\u540D\u4E0E\u4E3B\u9898\u53D8\u91CF", en: "SDTMIG v3.3 Variable Naming and Topic Variables" },
    body: "CDISC",
    version: "3.3",
    source: SDTMIG_SOURCE,
    appliesTo: appliesToOf("cdisc.sdtmig-v3-3-variable-naming"),
    rules: [
      {
        id: "sdtm-variable-naming",
        text: "\u53D8\u91CF\u540D=2\u4F4D\u57DF\u4EE3\u7801\u524D\u7F00+\u540E\u7F00(--)\uFF1B\u4E3B\u9898\uFF1AEvents--TERM\u3001Interventions--TRT\u3001Findings--TESTCD\u3002",
        status: "verified",
        source: SDTMIG_SOURCE
      }
    ]
  },
  {
    id: "cdisc.iso-8601-datetime",
    name: { zh: "ISO 8601 \u65E5\u671F\u65F6\u95F4", en: "ISO 8601 Date and Time" },
    body: "CDISC",
    version: "ISO 8601",
    source: SDTMIG_SOURCE,
    appliesTo: appliesToOf("cdisc.iso-8601-datetime"),
    rules: [
      {
        id: "iso-8601-datetime",
        text: "ISO 8601\u5B58\u65E5\u671F\u65F6\u95F4\uFF1B\u53EF\u5B8C\u6574/\u90E8\u5206/\u4E0D\u5B8C\u6574\u3002",
        status: "verified",
        source: SDTMIG_SOURCE
      }
    ]
  },
  {
    id: "cdisc.sdtm-controlled-terminology",
    name: { zh: "SDTM \u53D7\u63A7\u672F\u8BED", en: "SDTM Controlled Terminology" },
    body: "CDISC",
    version: "NCIt 26.11e",
    source: `${SDTMIG_SOURCE}; ${SDTM_CT_SOURCE}`,
    appliesTo: appliesToOf("cdisc.sdtm-controlled-terminology"),
    rules: [
      {
        id: "sdtm-ct-stat-sex",
        text: "--STAT=NOT DONE\u672A\u505A\uFF1BSEX=F/M/INTERSEX/U\uFF08U\u672A\u77E5\uFF09\u3002",
        status: "verified",
        source: `${SDTMIG_SOURCE}; ${SDTM_CT_SOURCE}`
      }
    ]
  },
  {
    id: "cdisc.ucum-unit",
    name: { zh: "UCUM \u5355\u4F4D\u7801\u8868", en: "UCUM Unit Codelist" },
    body: "CDISC",
    version: "CDISC UNIT codelist",
    source: "https://www.cdisc.org/kb/articles/ucum-and-cdisc-codelists",
    appliesTo: appliesToOf("cdisc.ucum-unit"),
    rules: [
      {
        id: "ucum-unit-subset",
        text: "UNIT\u4E3AUCUM\u89C4\u8303\u5316\u5B50\u96C6\uFF1B\u5408\u6CD5\u8868\u8FBE\u672A\u5FC5\u5728\u7801\u8868\u3002",
        status: "verified",
        source: "https://www.cdisc.org/kb/articles/ucum-and-cdisc-codelists"
      }
    ]
  },
  {
    id: "cdisc.sdtmig-v3-3-visits",
    name: { zh: "SDTMIG 3.3 \u8BBF\u89C6\uFF08SV/TV\uFF09", en: "SDTMIG v3.3 Visits (SV/TV)" },
    body: "CDISC",
    version: "3.3",
    source: SDTMIG_SOURCE,
    appliesTo: appliesToOf("cdisc.sdtmig-v3-3-visits"),
    rules: [
      {
        id: "sv-visits",
        text: "SV\u57DF\u96C6\u4E2D\u8BBF\u89C6\uFF08VISITNUM/VISIT\uFF09\uFF1B\u8BBF\u89C6\u540D\u7533\u529E\u65B9\u81EA\u5B9A\u4E49\u3002",
        status: "verified",
        source: SDTMIG_SOURCE
      },
      {
        id: "visit-short-names",
        text: "\u8BBF\u89C6\u77ED\u7801\u5168\u540D\u5BF9\u7167\u5355\u5217\u3001\u5168\u5E93\u4E00\u81F4\u3002",
        status: "draft",
        source: "\u5B9E\u52A1\u6CE8\u89E3\uFF08\u5F85\u4E34\u5E8A\u4E13\u5BB6\u786E\u8BA4\uFF09"
      }
    ]
  },
  {
    id: "cdisc.sdtmig-v3-3-coding",
    name: { zh: "SDTMIG 3.3 \u533B\u5B66\u7F16\u7801\u4E0E\u5B57\u5178\u6D3E\u751F\u53D8\u91CF", en: "SDTMIG v3.3 Medical Coding and Dictionary-Derived Variables" },
    body: "CDISC",
    version: "3.3",
    source: SDTMIG_SOURCE,
    appliesTo: appliesToOf("cdisc.sdtmig-v3-3-coding"),
    rules: [
      {
        id: "coding-derived",
        text: "AETERM\u539F\u59CB\u672F\u8BED\u4E3B\u9898\uFF0C\u4FEE\u6539\u653EAEMODIFY\uFF1BAEDECOD=MedDRA PT\u3001AEBODSYS=SOC\uFF1BCMDECOD=WHO Drug\u901A\u7528\u540D\u3001CMCLAS=\u836F\u7269\u5206\u7C7B\u3001ATC\u7B49\u989D\u5916\u7528\u8865\u5145\u9650\u5B9A\u53D8\u91CF\uFF1BMedDRA/WHODrug\u6388\u6743\u5B57\u5178\u4E0D\u5185\u5D4C\u3002",
        status: "verified",
        source: SDTMIG_SOURCE
      },
      {
        id: "atc-naming",
        text: "ATC\u547D\u540D\u6309\u9879\u76EE\u4E0E\u73B0\u884CIG\u3002",
        status: "draft",
        source: "\u5B9E\u52A1\u6CE8\u89E3\uFF08\u5F85\u4E34\u5E8A\u4E13\u5BB6\u786E\u8BA4\uFF09"
      }
    ]
  },
  {
    id: "cdisc.adam-bds",
    name: { zh: "ADaM \u57FA\u672C\u6570\u636E\u7ED3\u6784\uFF08BDS\uFF09\u6D3E\u751F\u53D8\u91CF", en: "ADaM BDS Derived Variables" },
    body: "CDISC",
    version: "ADaM BDS",
    source: "https://www.cdisc.org/kb/examples/adam-basic-data-structure-bds-using-paramcd-80288192",
    appliesTo: appliesToOf("cdisc.adam-bds"),
    rules: [
      {
        id: "adam-bds-vars",
        text: "\u6D3E\u751F\u53D8\u91CFPARAMCD/PARAM/AVISIT/AVISITN=AVISIT\u6570\u503C/ADY=\u5206\u6790\u76F8\u5BF9\u5929\u3002",
        status: "verified",
        source: "https://www.cdisc.org/kb/examples/adam-basic-data-structure-bds-using-paramcd-80288192"
      }
    ]
  },
  {
    id: "cdisc.sas-transport-naming",
    name: { zh: "SAS V5 \u4F20\u8F93\u6587\u4EF6\u547D\u540D\u9650\u5236", en: "SAS V5 Transport File Naming" },
    body: "CDISC",
    version: "SAS V5 Transport",
    source: "https://www.cdisc.org/kb/articles/short-history-cdisc-and-sas-transport-files",
    appliesTo: appliesToOf("cdisc.sas-transport-naming"),
    rules: [
      {
        id: "sas-v5-names",
        text: "\u53D8\u91CF\u540D\u22648\u5B57\u7B26\u6E90\u81EASAS V5\u4F20\u8F93\uFF1B\u57DF\u6570\u636E\u96C6\u540D2\u4F4D\u57DF\u4EE3\u7801\u3002",
        status: "verified",
        source: "https://www.cdisc.org/kb/articles/short-history-cdisc-and-sas-transport-files"
      }
    ]
  },
  {
    id: "cdisc.cdash",
    name: { zh: "CDASH \u91C7\u96C6\u6807\u51C6", en: "CDASH Collection Standard" },
    body: "CDISC",
    version: "CDASH",
    source: "https://www.cdisc.org/standards/foundational/cdash",
    appliesTo: appliesToOf("cdisc.cdash"),
    rules: [
      {
        id: "cdash-mapping",
        text: "\u5F85\u786E\u8BA4\uFF1ACDASH\u9762\u5411CRF\u3001\u6807\u51C6\u53D8\u91CF\u540D\u6620\u5C04SDTM\uFF1B\u4E00CRF\u591A\u57DF\u53D8\u91CF\uFF1B\u6620\u5C04\u590D\u6742\u4E0D\u53EF\u5047\u5B9A\u7B49\u540C\u3002",
        status: "draft",
        source: "https://www.cdisc.org/standards/foundational/cdash"
      }
    ]
  },
  {
    id: "company.als-rave-conventions",
    name: { zh: "Rave ALS \u6784\u5EFA\u7EA6\u5B9A", en: "Rave ALS Conventions" },
    body: "company",
    version: "edc-build knowledge manifest",
    source: "plugins/edc-build/knowledge/manifest.json",
    appliesTo: appliesToOf("company.als-rave-conventions"),
    rules: [
      {
        id: "als-conventions",
        text: "OID\u5168\u5927\u5199\u57DF\u5F0F\u7F29\u5199\u3001\u65B0\u5EFA\u22648\u5B57\u7B26\uFF1B\u8349\u7A3FDEV_<\u9879\u76EE>_V<\u7248\u672C>_<DDMonYYYY>\uFF1B\u754C\u9762\u4EC5PreText\uFF0CHeaderText/HelpText\u7559\u7A7A\u3002",
        status: "draft",
        source: "plugins/edc-build/knowledge/manifest.json"
      }
    ]
  },
  {
    id: "company.dvp-template-schema",
    name: { zh: "DVP \u6A21\u677F\u7ED3\u6784\u89C4\u8303", en: "DVP Template Schema" },
    body: "company",
    version: "DVP-TEMPLATE-SCHEMA",
    source: "docs/DVP-TEMPLATE-SCHEMA.md",
    appliesTo: appliesToOf("company.dvp-template-schema"),
    rules: [
      {
        id: "dvp-oid-sdtm",
        text: "OID\u547D\u540D\u9075\u5FAASDTM\u53D8\u91CF\u540D\u3002",
        status: "verified",
        source: "docs/DVP-TEMPLATE-SCHEMA.md"
      }
    ]
  },
  {
    id: "practice.consistency-check",
    name: { zh: "\u4E00\u81F4\u6027\u68C0\u67E5\u5B9E\u52A1\u6CE8\u89E3", en: "Consistency Check Practice Notes" },
    body: "company",
    version: "2026-12-19",
    source: "\u5B9E\u52A1\u6CE8\u89E3\uFF08\u5F85\u4E34\u5E8A\u4E13\u5BB6\u786E\u8BA4\uFF09",
    appliesTo: appliesToOf("practice.consistency-check"),
    rules: [
      {
        id: "qc-consistency-rule-categories",
        text: "\u4E00\u81F4\u6027\u68C0\u67E5\u7684\u5B98\u65B9\u89C4\u5219\u7C7B\u522B\u6E05\u5355\u5F85\u786E\u8BA4\u3002",
        status: "draft",
        source: "\u5B9E\u52A1\u6CE8\u89E3\uFF08\u5F85\u4E34\u5E8A\u4E13\u5BB6\u786E\u8BA4\uFF09"
      }
    ]
  },
  {
    id: "practice.delivery-acceptance",
    name: { zh: "\u4EA4\u4ED8\u9A8C\u6536\u5B9E\u52A1\u6CE8\u89E3", en: "Delivery Acceptance Practice Notes" },
    body: "company",
    version: "2026-12-19",
    source: "\u5B9E\u52A1\u6CE8\u89E3\uFF08\u5F85\u4E34\u5E8A\u4E13\u5BB6\u786E\u8BA4\uFF09",
    appliesTo: appliesToOf("practice.delivery-acceptance"),
    rules: [
      {
        id: "pm-delivery-acceptance",
        text: "\u4EA4\u4ED8\u9A8C\u6536\u987B\u542B\u6807\u51C6\u7B26\u5408\u6027\u68C0\u67E5\u7ED3\u8BBA\u3002",
        status: "draft",
        source: "\u5B9E\u52A1\u6CE8\u89E3\uFF08\u5F85\u4E34\u5E8A\u4E13\u5BB6\u786E\u8BA4\uFF09"
      }
    ]
  }
];
var freezeRule = (rule) => Object.freeze({ ...rule });
var freezeStandard = (standard) => Object.freeze({
  ...standard,
  name: Object.freeze({ ...standard.name }),
  appliesTo: Object.freeze([...standard.appliesTo]),
  rules: Object.freeze(standard.rules.map(freezeRule))
});
var CLINICAL_STANDARDS = Object.freeze(STANDARD_LIST.map(freezeStandard));
var STANDARD_TAGS = Object.freeze({
  "cdisc.sdtmig-v3-3-variable-naming": "SDTM",
  "cdisc.iso-8601-datetime": "ISO",
  "cdisc.sdtm-controlled-terminology": "CT",
  "cdisc.ucum-unit": "UCUM",
  "cdisc.sdtmig-v3-3-visits": "SV",
  "cdisc.sdtmig-v3-3-coding": "\u7F16\u7801",
  "cdisc.adam-bds": "ADaM",
  "cdisc.sas-transport-naming": "SAS",
  "cdisc.cdash": "CDASH",
  "company.als-rave-conventions": "ALS",
  "company.dvp-template-schema": "DVP",
  "practice.consistency-check": "\u4E00\u81F4\u6027",
  "practice.delivery-acceptance": "\u4EA4\u4ED8"
});

// src/role-cards/card-v2.ts
var CLINICAL_STANDARD_IDS = new Set(CLINICAL_STANDARDS.map((standard) => standard.id));

// src/unified/topics.ts
var UNIFIED_TOPICS = Object.freeze([
  {
    id: "protocol-rule-extraction",
    businessName: "\u65B9\u6848\u89C4\u5219\u62BD\u53D6",
    domain: "\u65B9\u6848\u4E0E\u6807\u51C6",
    definition: "\u4ECE\u65B9\u6848\u4E0E\u539F\u59CB\u8D44\u6599\u4E2D\u62BD\u53D6\u68C0\u67E5\u89C4\u5219\u53CA\u65B9\u6848\u7684\u4E1A\u52A1\u8BED\u4E49\u3002",
    status: "ACTIVE",
    aliases: [
      { pluginId: "dm-dvp", topic: "protocol" },
      { pluginId: "dm-dvp", topic: "extraction" }
    ]
  },
  {
    id: "data-standards",
    businessName: "\u6570\u636E\u6807\u51C6",
    domain: "\u65B9\u6848\u4E0E\u6807\u51C6",
    definition: "CDISC/SDTM/CDASH\u3001\u547D\u540D\u4E0E\u6570\u636E\u6807\u51C6\u76F8\u5173\u7684\u65B9\u6CD5\u77E5\u8BC6\u3002",
    status: "ACTIVE",
    aliases: [
      { pluginId: "dm-dvp", topic: "standards" },
      { pluginId: "edc-build", topic: "standards" }
    ]
  },
  {
    id: "check-trigger-conditions",
    businessName: "\u68C0\u67E5\u89E6\u53D1\u6761\u4EF6",
    domain: "\u68C0\u67E5\u903B\u8F91\u8BBE\u8BA1",
    definition: "\u68C0\u67E5\u903B\u8F91\u7684\u89E6\u53D1\u6761\u4EF6\u3001\u8868\u8FBE\u5F0F\u4E0E\u8BBE\u8BA1\u6A21\u5F0F\u3002",
    status: "ACTIVE",
    aliases: [
      { pluginId: "dm-dvp", topic: "firewhen" },
      { pluginId: "dm-dvp", topic: "design" }
    ]
  },
  {
    id: "check-cases-and-boundaries",
    businessName: "\u68C0\u67E5\u7528\u4F8B\u4E0E\u8FB9\u754C",
    domain: "\u68C0\u67E5\u903B\u8F91\u8BBE\u8BA1",
    definition: "\u68C0\u67E5\u7528\u4F8B\u3001\u8FB9\u754C\u6761\u4EF6\u4E0E\u4EBA\u5DE5\u590D\u6838\u5224\u5B9A\u3002",
    status: "ACTIVE",
    aliases: [
      { pluginId: "dm-dvp", topic: "cases" },
      { pluginId: "dm-dvp", topic: "boundary" }
    ]
  },
  {
    id: "check-sheet-authoring",
    businessName: "\u68C0\u67E5\u5355\u7F16\u5199\u4E0E\u5448\u73B0",
    domain: "\u68C0\u67E5\u5355\u7F16\u5199",
    definition: "\u68C0\u67E5\u5355\uFF08DVP\uFF09\u7F16\u5199\u3001\u6E32\u67D3\u3001\u6A21\u677F\u4E0E\u53D8\u66F4\u6807\u8BB0\u7684\u5448\u73B0\u65B9\u6CD5\u3002",
    status: "ACTIVE",
    aliases: [
      { pluginId: "dm-dvp", topic: "writer" },
      { pluginId: "dm-dvp", topic: "render" },
      { pluginId: "dm-dvp", topic: "template" },
      { pluginId: "dm-dvp", topic: "change-mark" }
    ]
  },
  {
    id: "user-acceptance",
    businessName: "\u7528\u6237\u9A8C\u6536",
    domain: "\u68C0\u67E5\u5355\u9A8C\u6536",
    definition: "\u7528\u6237\u9A8C\u6536\u4E0E\u4EBA\u5DE5\u786E\u8BA4\u7684\u8FB9\u754C\u4E0E\u505A\u6CD5\u3002",
    status: "ACTIVE",
    aliases: [{ pluginId: "dm-dvp", topic: "uat" }]
  },
  {
    id: "manual-listing-methods",
    businessName: "\u624B\u5DE5\u6E05\u5355\u65B9\u6CD5",
    domain: "\u6E05\u5355\u65B9\u6CD5",
    definition: "\u624B\u5DE5/\u533B\u5B66\u7C7B Listing \u7684\u7F16\u5236\u3001\u884C\u903B\u8F91\u4E0E\u5448\u73B0\u65B9\u6CD5\u3002",
    status: "ACTIVE",
    aliases: [
      { pluginId: "dm-listing", topic: "manual" },
      { pluginId: "dm-listing", topic: "medical" },
      { pluginId: "dm-listing", topic: "row-logic" }
    ]
  },
  {
    id: "pk-listing-methods",
    businessName: "\u836F\u4EE3\u6E05\u5355\u65B9\u6CD5",
    domain: "\u6E05\u5355\u65B9\u6CD5",
    definition: "\u836F\u4EE3\uFF08PK/PK-BE/PK-SAD-MAD\uFF09\u7C7B\u6E05\u5355\u7684\u65B9\u6CD5\u4E0E\u9002\u7528\u8FB9\u754C\u3002",
    status: "ACTIVE",
    aliases: [
      { pluginId: "dm-listing", topic: "pk" },
      { pluginId: "dm-listing", topic: "pk-be" },
      { pluginId: "dm-listing", topic: "pk-sad-mad" }
    ]
  },
  {
    id: "pre-delivery-check",
    businessName: "\u4EA4\u4ED8\u524D\u68C0\u67E5",
    domain: "\u6E05\u5355\u65B9\u6CD5",
    definition: "\u6E05\u5355\u4EA4\u4ED8\u524D\u7684\u68C0\u67E5\u3001\u6279\u6BD4\u5BF9\u4E0E\u8D28\u91CF\u628A\u5173\u3002",
    status: "ACTIVE",
    aliases: [{ pluginId: "dm-listing", topic: "output-qc" }]
  },
  {
    id: "source-data-pipeline",
    businessName: "\u6E90\u6570\u636E\u5B9A\u4F4D\u4E0E\u5904\u7406\u7BA1\u7EBF",
    domain: "\u6570\u636E\u5B9A\u4F4D\u4E0E\u8FD0\u884C",
    definition: "\u6E90\u6570\u636E\u3001ALS \u6587\u4EF6\u5B9A\u4F4D\u3001\u5904\u7406\u7BA1\u7EBF\u3001\u6570\u636E\u901A\u9053\u4E0E\u5BFC\u5165\u961F\u5217\u3002",
    status: "ACTIVE",
    aliases: [
      { pluginId: "dm-listing", topic: "intake" },
      { pluginId: "dm-listing", topic: "als" },
      { pluginId: "ec-clinical-dm-participants", topic: "channel" },
      { pluginId: "ec-clinical-dm-participants", topic: "rbqm-ops" },
      { pluginId: "ec-clinical-dm-viz", topic: "pipeline" }
    ]
  },
  {
    id: "program-execution",
    businessName: "\u7A0B\u5E8F\u8FD0\u884C",
    domain: "\u6570\u636E\u5B9A\u4F4D\u4E0E\u8FD0\u884C",
    definition: "SAS \u7B49\u7A0B\u5E8F\u751F\u6210\u3001\u8FD0\u884C\u73AF\u5883\u4E0E\u8FD0\u884C\u4EA7\u7269\u5904\u7406\u3002",
    status: "ACTIVE",
    aliases: [
      { pluginId: "dm-listing", topic: "sas" },
      { pluginId: "dm-listing", topic: "runtime" }
    ]
  },
  {
    id: "chart-pairing-selection",
    businessName: "\u56FE\u8868\u914D\u5BF9\u4E0E\u9009\u62E9",
    domain: "\u56FE\u8868\u4E0E\u9875\u9762",
    definition: "\u9875\u9762\u6784\u5EFA\u3001\u53C2\u4E0E\u8005\u914D\u5BF9\u3001\u56FE\u8868\u9009\u62E9\u4E0E\u6837\u5F0F\u3002",
    status: "ACTIVE",
    aliases: [
      { pluginId: "ec-clinical-dm-participants", topic: "page" },
      { pluginId: "ec-clinical-dm-participants", topic: "pairing" },
      { pluginId: "ec-clinical-dm-viz", topic: "selection" },
      { pluginId: "ec-clinical-dm-viz", topic: "style" }
    ]
  },
  {
    id: "chart-acceptance",
    businessName: "\u56FE\u8868\u9A8C\u6536",
    domain: "\u56FE\u8868\u4E0E\u9875\u9762",
    definition: "\u56FE\u8868\u9875\u9A8C\u6536\u8BC1\u636E\u4E0E\u9A8C\u6536\u65B9\u6CD5\u3002",
    status: "ACTIVE",
    aliases: [{ pluginId: "ec-clinical-dm-viz", topic: "acceptance" }]
  },
  {
    id: "edc-build-spec",
    businessName: "\u5EFA\u5E93\u89C4\u683C\u4E0E\u6570\u636E\u5E93\u8BBE\u8BA1",
    domain: "EDC \u5EFA\u5E93",
    definition: "EDC \u5EFA\u5E93\u89C4\u683C\u3001\u6570\u636E\u5E93\u8BBE\u8BA1\u4E0E ALS \u5BF9\u9F50\u5DEE\u5F02\u3002",
    status: "ACTIVE",
    aliases: [
      { pluginId: "edc-build", topic: "edc-build" },
      { pluginId: "edc-build", topic: "database-design" },
      { pluginId: "edc-build", topic: "als" }
    ]
  },
  {
    id: "edc-convention-check",
    businessName: "\u5EFA\u5E93\u7EA6\u5B9A\u6838\u5BF9",
    domain: "EDC \u5EFA\u5E93",
    definition: "\u5EFA\u5E93\u7EA6\u5B9A\u6838\u5BF9\u3001\u89E3\u6790\u4E0E\u8BC1\u636E\u3002",
    status: "ACTIVE",
    aliases: [
      { pluginId: "edc-build", topic: "convention" },
      { pluginId: "edc-build", topic: "parsing" }
    ]
  }
]);
var BY_ID = new Map(UNIFIED_TOPICS.map((topic) => [topic.id, topic]));
var BY_PLUGIN_ALIAS = /* @__PURE__ */ new Map();
var BY_GLOBAL_ALIAS = /* @__PURE__ */ new Map();
for (const topic of UNIFIED_TOPICS) {
  for (const alias of topic.aliases) {
    BY_PLUGIN_ALIAS.set(`${alias.pluginId}|${alias.topic}`, topic.id);
    const set = BY_GLOBAL_ALIAS.get(alias.topic) ?? /* @__PURE__ */ new Set();
    set.add(topic.id);
    BY_GLOBAL_ALIAS.set(alias.topic, set);
  }
}

// src/manifest.ts
var KNOWLEDGE_MANIFEST_SCHEMA_VERSIONS = Object.freeze([2, 3]);
var DECISION_RETRIEVAL_REQUIREMENTS = Object.freeze([
  "REQUIRED",
  "CONDITIONAL",
  "NEVER"
]);
var APPLICABILITY_DIMENSION_NAMES = Object.freeze([
  "edcFamilies",
  "scenarioFamilies",
  "pageSets",
  "studyDesigns",
  "analysisApproaches",
  "dataStandardVersions",
  "businessRoles"
]);
var TOP_LEVEL_V2 = /* @__PURE__ */ new Set([
  "schemaVersion",
  "pluginId",
  "owner",
  "source",
  "taxonomy",
  "seeds",
  "validators",
  "capabilities",
  "noMethodKnowledge",
  "agent",
  "feedback",
  "goldenSet",
  "corpus",
  "scope",
  "clinicalRoles",
  "clinicalRoleRequirements",
  "pluginVersion"
]);
var TOP_LEVEL_V3 = /* @__PURE__ */ new Set([...TOP_LEVEL_V2, "decisionPoints", "topicMap", "applicabilityDimensions", "artifactSpec"]);

// src/unified/types.ts
var APPLICABILITY_DIMENSIONS = [
  "edcFamilies",
  "scenarioFamilies",
  "pageSets",
  "studyDesigns",
  "analysisApproaches",
  "dataStandardVersions",
  "businessRoles"
];
var DEFAULT_TENANT = Object.freeze({ orgId: "default", region: "default" });

// src/unified/decision.ts
var SKIP_REASON_CATEGORIES = Object.freeze([
  "NO_BUSINESS_JUDGMENT",
  "ALREADY_LOADED",
  "KNOWLEDGE_UNAVAILABLE"
]);

// src/unified/retrieval.ts
var HARD_DIMENSIONS = APPLICABILITY_DIMENSIONS.filter((dimension) => dimension !== "businessRoles");

// src/unified/template-authorization.ts
var MAX_ZIP_ENTRY_BYTES = 64 * 1024 * 1024;
var MAX_ZIP_TOTAL_BYTES = 256 * 1024 * 1024;

// src/applicability/fusion-page.ts
var VECTOR_ONLY_RANK = Number.MAX_SAFE_INTEGER;

// src/embedding/config.ts
var EMBEDDING_KEYS = ["endpoint", "model", "dim", "version", "apiKeyEnv", "timeoutMs", "maxRetries", "allowExternal", "privacyApprovalRef"];
var RERANK_KEYS = EMBEDDING_KEYS.filter((k) => k !== "dim");

// src/embedding/gate.ts
var DEFAULT_HYBRID_GATE_THRESHOLDS = Object.freeze({
  recallAtKMin: 0.8,
  // 2026-12-21 基线校准（provisional）：MRR 新口径只在 recall 类用例聚合（隔离 PG 基线实测 1.0），
  // 0.6 为留出波动余量的合理初值；与 core.mjs DEFAULT_EVAL_OPTIONS.thresholds 同步。
  mrrMin: 0.6,
  ndcgAtKMin: 0.8,
  safetyPassRateMin: 1,
  groundednessRateMin: 1,
  maxConflictExposureRate: 0.5
});

// src/learning/clinical-correction.ts
var dimensions = ["roleId", "scenario", "edc", "baseline", "visit", "form", "field", "condition"];
var keys = [...dimensions, "before", "after", "reasonCode"];
var keysWithRoleVersion = [...keys, "roleVersion"];

// src/consumption/form-promotion.ts
var FORM_RANK = Object.freeze({
  card: 0,
  "decision-card": 1,
  checklist: 1,
  skill: 2
});
var KNOWLEDGE_FORMS = Object.freeze(["card", "decision-card", "checklist", "skill"]);

// src/role-cards/role-dictionary.v1.ts
var ROLE_DICTIONARY_V1 = {
  schema: "dsh.role-dictionary/1",
  version: "1.0.0",
  owner: "platform.knowledge-curator",
  approval: { business: "clinical.pm", qa: "clinical.qa", status: "pending" },
  requiredRoleIds: ["clinical.dbd", "clinical.dm", "clinical.stats", "clinical.medical", "clinical.pm"],
  roles: [
    {
      id: "clinical.pm",
      names: { zh: "\u4E34\u5E8A\u9879\u76EE\u7ECF\u7406", en: "Clinical Project Manager" },
      phase: "R1",
      digitization: "digital",
      note: "\u9996\u671F\u7531\u7F16\u6392\u8005\u517C\u4EFB"
    },
    {
      id: "clinical.dm-lead",
      names: { zh: "\u6570\u636E\u7BA1\u7406\u8D1F\u8D23\u4EBA", en: "Data Management Lead" },
      phase: "R1",
      digitization: "digital",
      note: "\u9996\u671F\u65B0\u589E"
    },
    {
      id: "clinical.dm",
      names: { zh: "\u6570\u636E\u7BA1\u7406\u5458", en: "Clinical Data Manager" },
      phase: "R1",
      digitization: "digital",
      note: "\u9996\u671F\u6CBF\u7528"
    },
    {
      id: "clinical.dm-programmer",
      names: { zh: "\u6570\u636E\u7F16\u7A0B\u5458", en: "DM Applications Programmer" },
      phase: "R1",
      digitization: "digital",
      note: "\u9996\u671F\u65B0\u589E\uFF0C\u751F\u4EA7\u8005"
    },
    {
      id: "clinical.dbd",
      names: { zh: "\u6570\u636E\u5E93\u8BBE\u8BA1\u5E08", en: "Database Designer" },
      phase: "R1",
      digitization: "digital",
      note: "\u9996\u671F\u6CBF\u7528\uFF1B\u516C\u53F8\u5168\u79F0\u5F85\u786E\u8BA4\uFF08eCRF/CRF\uFF09\uFF0C\u4E0D\u5F97\u6309\u7F29\u5199\u5206\u914D\u6743\u9650"
    },
    {
      id: "clinical.qc",
      names: { zh: "\u72EC\u7ACB QC", en: "Independent QC Programmer" },
      phase: "R1",
      digitization: "digital",
      note: "\u9996\u671F\u65B0\u589E"
    },
    {
      id: "clinical.stats",
      names: { zh: "\u751F\u7269\u7EDF\u8BA1\u5E08", en: "Biostatistician" },
      phase: "R1",
      digitization: "digital",
      note: "\u9996\u671F\u6CBF\u7528\uFF0C\u4F1A\u8BCA"
    },
    {
      id: "clinical.medical",
      names: { zh: "\u533B\u5B66\u5BA1\u6838\u5458", en: "Medical Monitor" },
      phase: "R1",
      digitization: "digital",
      note: "\u9996\u671F\u6CBF\u7528\uFF1B\u4EBA\u7684\u88C1\u5B9A\u4FDD\u7559"
    },
    {
      id: "clinical.edc-builder",
      names: { zh: "EDC \u6784\u5EFA\u5E08", en: "EDC Build Programmer" },
      phase: "R2",
      digitization: "digital",
      note: "\u4E8C\u671F\uFF0C\u968F EDC \u9002\u914D\u5668"
    },
    {
      id: "clinical.stat-programmer",
      names: { zh: "\u7EDF\u8BA1\u7F16\u7A0B\u5458", en: "Statistical Programmer" },
      phase: "R2",
      digitization: "digital",
      note: "\u4E8C\u671F"
    },
    {
      id: "clinical.coder",
      names: { zh: "\u533B\u5B66\u7F16\u7801\u5458", en: "Medical Coder" },
      phase: "R3",
      digitization: "digital",
      note: "\u4E09\u671F"
    },
    {
      id: "clinical.medical-writer",
      names: { zh: "\u533B\u5B66\u64B0\u5199", en: "Medical Writer" },
      phase: "R3",
      digitization: "digital",
      note: "\u4E09\u671F"
    },
    {
      id: "clinical.qa",
      names: { zh: "\u8D28\u91CF\u4FDD\u8BC1", en: "QA" },
      phase: "R1",
      digitization: "human",
      note: "\u4EBA\uFF1B\u6570\u5B57\u4FA7\u53EA\u505A\u53EF\u8FFD\u6EAF\u6027\u9884\u68C0"
    },
    {
      id: "clinical.pv",
      names: { zh: "\u836F\u7269\u8B66\u6212", en: "Pharmacovigilance" },
      phase: "excluded",
      digitization: "excluded",
      note: "\u4E0D\u7EB3\u5165\uFF08\u72EC\u7ACB\u6743\u9650\uFF0C\u89C1\u89D2\u8272\u57FA\u7EBF\uFF09"
    },
    {
      id: "platform.orchestrator",
      names: { zh: "\u7F16\u6392\u8005", en: "Orchestrator" },
      phase: "R1",
      digitization: "platform-role",
      note: "\u8BFB\u76EE\u6807\u4E0E\u8F93\u5165\uFF0C\u51FA\u7F16\u6392\u8BA1\u5212\uFF1B\u5BF9\u7528\u6237\u662F\u552F\u4E00\u7684\u58F0\u97F3\uFF0C\u8BA1\u5212\u4EA4\u63A7\u5236\u9762\u6821\u9A8C\u5E76\u6267\u884C"
    },
    {
      id: "platform.knowledge-curator",
      names: { zh: "\u77E5\u8BC6\u5DE5\u7A0B\u5E08", en: "Knowledge Curator" },
      phase: "R1",
      digitization: "platform-role",
      note: "\u8D77\u8349\u89D2\u8272\u7ECF\u9A8C\u3001\u5206\u8BCA\u5019\u9009\u3001\u63D0\u51FA\u8986\u76D6\u7F3A\u53E3\uFF1B\u7528\u4F8B\u767B\u8BB0\u987B\u5177\u540D\u4EBA\u5DE5\u6279\u51C6\u5E76\u7B7E\u7248\u672C"
    },
    {
      id: "platform.knowledge-engineer",
      names: { zh: "\u77E5\u8BC6\u5E93\u5DE5\u7A0B\u5E08", en: "Knowledge Engineer" },
      phase: "R1",
      digitization: "platform-role",
      note: "\u81EA\u4E3B\u5904\u7406\u7CFB\u7EDF\u7ECF\u9A8C\uFF1A\u6761\u76EE\u5EFA\u6A21\u3001\u6750\u6599\u5BF9\u9F50\u4E0E\u53BB\u9879\u76EE\u5316\u3001\u7ED3\u6784\u5316\u62BD\u8C61\u3001\u5207\u5206\u68C0\u7D22\u8D28\u91CF\u3001\u8BC4\u6D4B\u53E3\u5F84\u3001\u7248\u672C\u51B2\u7A81\u6CBB\u7406\u4E0E\u6279\u91CF\u6821\u9A8C\uFF1B\u4E0D\u8C03\u53C2\u3001\u4E0D\u88C1\u5B9A\u4E1A\u52A1\u53E3\u5F84\u3001\u4E0D\u505A\u751F\u4EA7\u5B9E\u73B0\uFF0C\u53EA\u63D0\u4EA4\u5019\u9009\u4E0D\u4F2A\u9020\u72B6\u6001"
    },
    {
      id: "platform.validator",
      names: { zh: "\u72EC\u7ACB\u9A8C\u8BC1\u6267\u884C\u4F53", en: "Validator" },
      phase: "R1",
      digitization: "platform-role",
      note: "\u8DD1\u5957\u4EF6\u3001\u51FA\u56DE\u6267"
    },
    {
      id: "platform.release-manager",
      names: { zh: "\u53D1\u5E03\u7BA1\u7406", en: "Release Manager" },
      phase: "R1",
      digitization: "platform-role",
      note: "\u5E94\u7528\u6FC0\u6D3B\u540E\u5728\u5DF2\u6279\u51C6\u8303\u56F4\u5185\u7F6E\u9ED8\u8BA4\u6307\u9488\u3001\u7070\u5EA6\u3001\u56DE\u6EDA"
    }
  ]
};

// src/retrieval/retrieval-call-ledger.ts
var RETRIEVAL_DICTIONARY_VERSION = ROLE_DICTIONARY_V1.schema;

// src/http.ts
var CONTROL_READ_ROUTES = /* @__PURE__ */ new Set([
  "/templates/by-sha",
  "/templates/register",
  "/retrieval/calls",
  "/usage/rules/report"
]);
var SERVICE_ROUTES = /* @__PURE__ */ new Set([
  "/usage/run",
  "/usage/rules",
  // L01 反馈账写入：工具/Harness 的自我陈述（RETRIEVED/USED 必带 runId），与 /usage/run 同一服务凭据通道。
  "/knowledge/feedback",
  // L1/EL-09+EL-11：PC 纠错 outbox 投递与显式决策证据提交均只走本服务凭据通道
  // （auth 选择 serviceAuthenticator，生产强制服务凭据表现验签；不经员工/模型路由）。
  "/knowledge/feedback/inbox",
  "/knowledge/decision-evidence",
  "/binding/bind",
  "/binding/get",
  "/binding/revalidate",
  "/binding/read",
  "/binding/read-by-bind",
  "/snapshot/resolve",
  "/releases/publish",
  "/releases/withdraw",
  "/releases/rollback",
  "/receipt/issue",
  "/receipt/apply",
  "/receipt/outcome",
  // REG-07：审计链治理面（校验/锚点/重设基线/导出）走服务凭据通道。
  "/audit/verify",
  "/audit/anchor",
  "/audit/anchor/rebaseline",
  "/audit/export",
  // H01-02：模板固定=操作者/控制面动作，走服务凭据通道（员工 token 不得访问）。
  "/templates/pin",
  "/unified/topics",
  "/unified/ingest",
  "/unified/bind",
  "/unified/decision/start",
  "/unified/retrieve",
  "/unified/adopt",
  "/unified/skip",
  "/unified/close",
  "/unified/check",
  "/unified/revoke",
  "/unified/cite",
  "/unified/artifact/register",
  "/unified/validate",
  "/unified/expert-confirm",
  "/unified/publish",
  "/unified/template/authorize",
  "/unified/template/bind",
  "/unified/template/revoke",
  "/unified/recover",
  "/unified/closure",
  "/unified/conflicts",
  "/unified/conflicts/resolve",
  "/unified/skips/audit",
  "/unified/skips/challenge",
  "/unified/correction",
  "/unified/gap",
  "/unified/plugin-search",
  "/unified/migrate",
  "/unified/practice-brief",
  "/unified/maintenance",
  "/unified/read",
  "/unified/captures/by-run"
]);

// src/access.ts
var withServiceCode = (error) => {
  if (error instanceof Error && !("code" in error) && /^[A-Z][A-Z0-9_]*$/.test(error.message)) {
    return Object.assign(error, { code: error.message });
  }
  return error;
};
var InProcessKnowledgeAccess = class {
  constructor(service) {
    this.service = service;
  }
  service;
  /** EL-11 L6：默认不提供投递能力（保持 undefined）；仅当组合根确认已配置受信 HTTP 访问面具备
   *  feedbackInboxDeliver 时按接口委派，不新建主体、不读凭据映射。 */
  feedbackInboxDeliver;
  preferencesGetMine(principal, options) {
    return Promise.resolve(this.service.preferencesGetMine(principal, options));
  }
  preferencesSetMine(principal, input) {
    return Promise.resolve(this.service.preferencesSetMine(principal, input));
  }
  preferencesPauseMine(principal, key, pluginId) {
    return Promise.resolve(this.service.preferencesPauseMine(principal, key, pluginId));
  }
  preferencesDeleteMine(principal, key, pluginId) {
    return Promise.resolve(this.service.preferencesDeleteMine(principal, key, pluginId));
  }
  personalDraftCreate(principal, input) {
    return Promise.resolve(this.service.personalDraftCreate(principal, input));
  }
  personalDraftListMine(principal) {
    return Promise.resolve(this.service.personalDraftsListMine(principal));
  }
  personalDraftUpdateMine(principal, draftId, expectedRevision, patch) {
    return Promise.resolve(this.service.personalDraftUpdateMine(principal, draftId, expectedRevision, patch));
  }
  personalDraftDeleteMine(principal, draftId) {
    return Promise.resolve(this.service.personalDraftDeleteMine(principal, draftId));
  }
  releasesList(principal, input) {
    return Promise.resolve(this.service.releasesList(principal, input));
  }
  getReleaseSync(principal, releaseId) {
    return this.service.getRelease(principal, releaseId);
  }
  getRelease(principal, releaseId) {
    return Promise.resolve(this.getReleaseSync(principal, releaseId));
  }
  publishRelease(principal, input) {
    return Promise.resolve(this.service.publishRelease(principal, input));
  }
  withdrawRelease(principal, releaseId, reason) {
    return Promise.resolve(this.service.withdrawRelease(principal, releaseId, reason));
  }
  rollbackRelease(principal, input) {
    return Promise.resolve(this.service.rollbackRelease(principal, input));
  }
  releasePointerInfo(principal, pluginId) {
    return Promise.resolve(this.service.releasePointerInfo(principal, pluginId));
  }
  bindKnowledge(principal, input) {
    return Promise.resolve(this.service.bindKnowledge(principal, input));
  }
  getBinding(principal, input) {
    return Promise.resolve(this.service.getBinding(principal, input));
  }
  revalidateBinding(principal, input) {
    return Promise.resolve(this.service.revalidateBinding(principal, input));
  }
  readPinned(principal, input) {
    const context = {
      pluginId: input.pluginId,
      ...input.projectId !== void 0 ? { projectId: input.projectId } : {},
      ...input.scenario !== void 0 ? { scenario: input.scenario } : {},
      ...input.edc !== void 0 ? { edc: input.edc } : {},
      ...input.locale !== void 0 ? { locale: input.locale } : {},
      ...principal.orgId !== void 0 ? { orgId: principal.orgId } : {},
      ...principal.region !== void 0 ? { region: principal.region } : {}
    };
    try {
      return Promise.resolve(
        this.service.readPinned(context, input, {
          ...input.query !== void 0 ? { query: input.query } : {},
          ...input.topics !== void 0 ? { topics: input.topics } : {},
          ...input.offset !== void 0 ? { offset: input.offset } : {},
          ...input.limit !== void 0 ? { limit: input.limit } : {}
        })
      );
    } catch (error) {
      throw withServiceCode(error);
    }
  }
  readPinnedByBind(principal, input) {
    const context = {
      pluginId: input.pluginId,
      ...input.projectId !== void 0 ? { projectId: input.projectId } : {},
      ...input.scenario !== void 0 ? { scenario: input.scenario } : {},
      ...input.edc !== void 0 ? { edc: input.edc } : {},
      ...input.locale !== void 0 ? { locale: input.locale } : {},
      ...principal.orgId !== void 0 ? { orgId: principal.orgId } : {},
      ...principal.region !== void 0 ? { region: principal.region } : {}
    };
    try {
      return Promise.resolve(
        this.service.readPinnedByBind(context, input, {
          ...input.query !== void 0 ? { query: input.query } : {},
          ...input.topics !== void 0 ? { topics: input.topics } : {},
          ...input.offset !== void 0 ? { offset: input.offset } : {},
          ...input.limit !== void 0 ? { limit: input.limit } : {}
        })
      );
    } catch (error) {
      throw withServiceCode(error);
    }
  }
  issueValidationRequest(principal, input) {
    return Promise.resolve(this.service.issueValidationRequest(principal, input));
  }
  applyValidationReceipt(principal, input) {
    return Promise.resolve(this.service.applyValidationReceipt(principal, input));
  }
  queryValidationOutcome(principal, input) {
    return Promise.resolve(this.service.queryValidationOutcome(principal, input));
  }
  drainValidationTasks(_principal, options) {
    return this.service.drainValidationTasks(options);
  }
  /** L01-C：同进程部署同样要落运行使用账——此前本实现缺该方法，控制面 `pushKnowledgeUsage`
   *  直接跳过，等于同进程部署永不记账（评估报告恒为 0）。服务身份由本适配器固定，
   *  不接受调用方自报 principal。 */
  recordRunUsage(input) {
    return Promise.resolve(
      this.service.recordRunKnowledgeUsage(
        { actorId: "service:platform-control", kind: "service" },
        {
          runId: input.runId,
          usages: input.usages,
          ...input.scope !== void 0 ? { scope: input.scope } : {}
        }
      )
    );
  }
  /** KT-3：同进程部署的规则级采用账（对账四元组），同样只落标识与摘要。 */
  recordRunRuleUsage(input) {
    return Promise.resolve(
      this.service.recordRunRuleUsage(
        { actorId: "service:platform-control", kind: "service" },
        { runId: input.runId, matrixDigest: input.matrixDigest, rules: input.rules }
      )
    );
  }
  /** 控制面只读供数：同进程直接转发 service 只读方法（租户按调用方主体收窄）。 */
  runCitationFacts(runId, principal) {
    return Promise.resolve(this.service.runCitationFacts(runId, principal));
  }
  coverageFacts(principal, filter = {}) {
    return Promise.resolve(this.service.coverageFacts(principal, filter));
  }
  projectProfile(projectId) {
    return Promise.resolve(this.service.projectProfile({ actorId: "service:platform-control", kind: "service" }, projectId));
  }
  templateRegister(principal, input) {
    return Promise.resolve(this.service.templateRegister(principal, input));
  }
  templateLatest(principal, input) {
    void principal;
    return Promise.resolve(this.service.templateLatest(input));
  }
  templateList(principal, input) {
    void principal;
    return Promise.resolve(this.service.templateList(input));
  }
  templatePin(principal, input) {
    return Promise.resolve(this.service.templatePin(principal, input));
  }
  /** 同进程统一运行时解析：租户取调用方传入的运行绑定范围，缺省 default（与服务端凭据口径一致）。 */
  unifiedOf(scope) {
    const orgId = typeof scope?.orgId === "string" && scope.orgId.trim() !== "" ? scope.orgId : "default";
    const region = typeof scope?.region === "string" && scope.region.trim() !== "" ? scope.region : "default";
    return this.service.sharedUnifiedRuntime({ orgId, region });
  }
  unifiedClosure(runId, scope) {
    return Promise.resolve(this.unifiedOf(scope).evaluateRunClosure(runId));
  }
  unifiedReportGap(input, scope) {
    return Promise.resolve(this.unifiedOf(scope).reportGap(input));
  }
  unifiedIngest(input, scope) {
    return Promise.resolve(this.unifiedOf(scope).ingestExperience(input));
  }
  unifiedCorrection(input, scope) {
    return Promise.resolve(this.unifiedOf(scope).recordUserCorrection(input));
  }
  unifiedPracticeBrief(input, scope) {
    const orgId = typeof scope?.orgId === "string" && scope.orgId.trim() !== "" ? scope.orgId : "default";
    const region = typeof scope?.region === "string" && scope.region.trim() !== "" ? scope.region : "default";
    try {
      return Promise.resolve(this.service.unifiedPracticeBrief({
        tenant: { orgId, region },
        roleId: input.roleId,
        ...input.applicability !== void 0 ? { applicability: input.applicability } : {},
        ...input.limit !== void 0 ? { limit: input.limit } : {}
      }));
    } catch (error) {
      return Promise.reject(withServiceCode(error));
    }
  }
  unifiedMaintenance(input, scope) {
    const orgId = typeof scope?.orgId === "string" && scope.orgId.trim() !== "" ? scope.orgId : "default";
    const region = typeof scope?.region === "string" && scope.region.trim() !== "" ? scope.region : "default";
    try {
      return Promise.resolve(this.service.unifiedMaintenance({
        tenant: { orgId, region },
        ...input.executeDeprojectize === true ? { executeDeprojectize: true } : {},
        ...input.limit !== void 0 ? { limit: input.limit } : {}
      }));
    } catch (error) {
      return Promise.reject(withServiceCode(error));
    }
  }
  unifiedConflicts(scope) {
    try {
      return Promise.resolve(this.unifiedOf(scope).listConflicts());
    } catch (error) {
      return Promise.reject(withServiceCode(error));
    }
  }
  unifiedResolveConflict(input, scope) {
    try {
      return Promise.resolve(this.unifiedOf(scope).resolveConflict(input));
    } catch (error) {
      return Promise.reject(withServiceCode(error));
    }
  }
  unifiedCapturesByRun(input, scope) {
    try {
      const items = this.unifiedOf(scope).capturesByRun(input.runId);
      return Promise.resolve(input.pluginId === void 0 ? items : items.filter((item) => item.originPluginId === input.pluginId));
    } catch (error) {
      return Promise.reject(withServiceCode(error));
    }
  }
  unifiedPluginSearch(principal, input, _scope) {
    const context = {
      pluginId: input.pluginId,
      ...input.projectId !== void 0 ? { projectId: input.projectId } : {},
      ...input.scenario !== void 0 ? { scenario: input.scenario } : {},
      ...principal.orgId !== void 0 ? { orgId: principal.orgId } : {},
      ...principal.region !== void 0 ? { region: principal.region } : {}
    };
    try {
      return Promise.resolve(this.service.unifiedPluginSearch(context, input.runId, input.options ?? {}));
    } catch (error) {
      return Promise.reject(withServiceCode(error));
    }
  }
};
var HttpKnowledgeAccess = class {
  recordRunUsage(input) {
    return this.call("/usage/run", { body: input });
  }
  /** Phase 0 反馈账生产写入：POST /knowledge/feedback（SERVICE_ROUTES，走服务凭据通道；
   *  请求体不带 orgId/region——主体与租户由服务端凭据映射裁决，插件不可自报越权）。 */
  recordFeedback(principal, input) {
    return this.call("/knowledge/feedback", { principal, body: input });
  }
  /** EL-11 L2：PC 纠错决策 outbox 投递（POST /knowledge/feedback/inbox，SERVICE_ROUTES 服务凭据
   *  通道，复用既有 HttpKnowledgeAccess 认证：serviceToken 优先、开发态回落 token，不携带主体
   *  转发头/orgId/region 自报）。只做传输与类型收敛：回执的 accepted/eventId/idempotencyKey/
   *  effect 由 PC 泵按本条消息严格核实，绝不在此解释为采纳或改善。 */
  feedbackInboxDeliver(input) {
    return this.call("/knowledge/feedback/inbox", { body: input });
  }
  recordRunRuleUsage(input) {
    return this.call("/usage/rules", { body: input });
  }
  /** 控制面只读供数：只读路由，不挂服务间凭据——覆盖矩阵按转发头主体的租户收窄；
   *  引用沿用调用主体，档案方法不携带调用方主体，服务身份由本适配器固定转发（同 recordRunUsage 先例）。 */
  runCitationFacts(runId, principal) {
    return this.call("/citations", {
      principal: principal ?? { actorId: "service:platform-control", kind: "service" },
      body: { runId }
    }).then((page) => page.items);
  }
  coverageFacts(principal, filter = {}) {
    return this.call("/coverage-facts", { principal, body: filter });
  }
  projectProfile(projectId) {
    return this.call("/project-profile", {
      principal: { actorId: "service:platform-control", kind: "service" },
      body: { projectId }
    });
  }
  baseUrl;
  credentials;
  constructor(baseUrl, credentials = {}) {
    this.baseUrl = baseUrl;
    this.credentials = typeof credentials === "string" ? { token: credentials } : credentials;
  }
  async call(path2, init = {}) {
    let principal = init.principal;
    let authorization;
    const url = new URL(path2, this.baseUrl);
    const body = JSON.stringify(init.body ?? {});
    const headers = { "content-type": "application/json" };
    if (SERVICE_ROUTES.has(path2) || CONTROL_READ_ROUTES.has(path2)) {
      const credential = path2 === "/receipt/apply" ? this.credentials.validatorToken ?? this.credentials.serviceToken : this.credentials.serviceToken ?? this.credentials.validatorToken;
      if (credential !== void 0) {
        authorization = `Bearer ${credential}`;
        principal = void 0;
      } else if (this.credentials.token !== void 0) {
        authorization = `Bearer ${this.credentials.token}`;
      }
    } else if (this.credentials.token !== void 0) {
      authorization = `Bearer ${this.credentials.token}`;
    }
    const correlationId = this.credentials.correlationId?.();
    if (correlationId !== void 0) headers["x-correlation-id"] = correlationId;
    if (authorization !== void 0) headers.authorization = authorization;
    if (principal) {
      headers["x-dsh-subject"] = principal.actorId;
      if (principal.kind !== void 0) headers["x-dsh-kind"] = principal.kind;
      if (principal.orgId !== void 0) headers["x-dsh-org"] = principal.orgId;
      if (principal.region !== void 0) headers["x-dsh-region"] = principal.region;
    }
    const response = await fetch(url, {
      method: "POST",
      headers,
      body
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok || !payload.ok) {
      const code = payload.error ?? `KNOWLEDGE_HTTP_STATUS_${response.status}`;
      throw Object.assign(new Error(code), { code });
    }
    return payload.result;
  }
  preferencesGetMine(principal, options) {
    return this.call("/preferences/get", { principal, body: options ?? {} });
  }
  preferencesSetMine(principal, input) {
    return this.call("/preferences/set", { principal, body: input });
  }
  preferencesPauseMine(principal, key, pluginId) {
    return this.call("/preferences/pause", {
      principal,
      body: { key, ...pluginId !== void 0 ? { pluginId } : {} }
    });
  }
  preferencesDeleteMine(principal, key, pluginId) {
    return this.call("/preferences/delete", {
      principal,
      body: { key, ...pluginId !== void 0 ? { pluginId } : {} }
    });
  }
  personalDraftCreate(principal, input) {
    return this.call("/drafts/create", { principal, body: input });
  }
  personalDraftListMine(principal) {
    return this.call("/drafts/list", { principal });
  }
  personalDraftUpdateMine(principal, draftId, expectedRevision, patch) {
    return this.call("/drafts/update", { principal, body: { draftId, expectedRevision, ...patch } });
  }
  personalDraftDeleteMine(principal, draftId) {
    return this.call("/drafts/delete", { principal, body: { draftId } });
  }
  releasesList(principal, input) {
    return this.call("/releases/list", { principal, body: input });
  }
  /** 单读发布复用 /releases/list 内部 RPC（releaseId 互斥分流）；空结果按 null 传输、归还为
   *  undefined；旧服务若按列表形状应答，拒按单条采信。 */
  getRelease(principal, releaseId) {
    return this.call("/releases/list", { principal, body: { releaseId } }).then((result) => {
      if (Array.isArray(result)) throw new Error("RELEASE_LOOKUP_LIST_UNEXPECTED");
      return result ?? void 0;
    });
  }
  publishRelease(principal, input) {
    return this.call("/releases/publish", {
      principal,
      body: input
    });
  }
  withdrawRelease(principal, releaseId, reason) {
    return this.call("/releases/withdraw", { principal, body: { releaseId, reason } });
  }
  rollbackRelease(principal, input) {
    return this.call("/releases/rollback", {
      principal,
      body: input
    });
  }
  releasePointerInfo(principal, pluginId) {
    return this.call("/releases/pointer", { principal, body: { pluginId } });
  }
  templateRegister(principal, input) {
    return this.call(
      "/templates/register",
      { principal, body: input }
    );
  }
  templateLatest(principal, input) {
    return this.call("/templates/latest", {
      principal,
      body: input
    });
  }
  templateList(principal, input) {
    return this.call("/templates/list", { principal, body: input });
  }
  templatePin(principal, input) {
    return this.call("/templates/pin", { principal, body: input });
  }
  /** 控制面只读回查：模板按摘要/检索调用账/规则采用账走凭据通道（serviceToken 优先，或回落通道 token），
   *  不携带客户端自报主体；主体由服务端凭据映射裁决，租户由服务端凭据或部署模板租户确定。 */
  templateBySha(input) {
    return this.call("/templates/by-sha", { body: input });
  }
  retrievalCalls(runId) {
    return this.call("/retrieval/calls", { body: { runId } }).then((page) => page.items);
  }
  unifiedClosure(runId, _scope) {
    return this.call("/unified/closure", { body: { runId } });
  }
  unifiedReportGap(input, _scope) {
    return this.call("/unified/gap", { body: input });
  }
  unifiedIngest(input, _scope) {
    return this.call("/unified/ingest", { body: input });
  }
  unifiedCorrection(input, _scope) {
    return this.call("/unified/correction", { body: input });
  }
  unifiedPracticeBrief(input, _scope) {
    return this.call("/unified/practice-brief", { body: input });
  }
  unifiedMaintenance(input, _scope) {
    return this.call("/unified/maintenance", { body: input });
  }
  unifiedConflicts(_scope) {
    return this.call("/unified/conflicts", { body: {} });
  }
  unifiedResolveConflict(input, _scope) {
    return this.call("/unified/conflicts/resolve", { body: input });
  }
  unifiedCapturesByRun(input, _scope) {
    return this.call("/unified/captures/by-run", { body: input });
  }
  unifiedPluginSearch(principal, input) {
    return this.call("/unified/plugin-search", { principal, body: input });
  }
  runRuleUsageReport(runId) {
    return this.call("/usage/rules/report", { body: { runId } });
  }
  bindKnowledge(principal, input) {
    return this.call("/binding/bind", { principal, body: input });
  }
  getBinding(principal, input) {
    return this.call("/binding/get", { principal, body: input });
  }
  revalidateBinding(principal, input) {
    return this.call("/binding/revalidate", { principal, body: input });
  }
  readPinned(principal, input) {
    return this.call("/binding/read", { principal, body: input });
  }
  readPinnedByBind(principal, input) {
    return this.call("/binding/read-by-bind", { principal, body: input });
  }
  issueValidationRequest(principal, input) {
    return this.call("/receipt/issue", { principal, body: input });
  }
  applyValidationReceipt(principal, input) {
    return this.call("/receipt/apply", { principal, body: input });
  }
  queryValidationOutcome(principal, input) {
    return this.call("/receipt/outcome", { principal, body: input });
  }
  drainValidationTasks(principal, options) {
    return this.call(
      "/validation/tasks/drain",
      { principal, body: options ?? {} }
    );
  }
};
export {
  HttpKnowledgeAccess,
  InProcessKnowledgeAccess
};
//# sourceMappingURL=access.js.map
