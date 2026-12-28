/** 角色卡验证回执数据（由 scripts/role-card-validation-suite.mjs 对 ROLE_CARDS_V2 运行确定性检查签发）。
 *  修改角色卡内容后必须重新运行该脚本刷新回执；未刷新时回执摘要不符，授权侧拒绝生产使用。 */
import type { RoleCardValidationReceipt } from './role-card-validation.js';

export const ROLE_CARD_VALIDATION_RECEIPTS: readonly RoleCardValidationReceipt[] = Object.freeze([
  {
    "schema": "dsh.role-card-validation-receipt/1",
    "roleId": "clinical.pm",
    "version": "2.0.0",
    "contentDigest": "2db6b2e3ce1efeb57055da6a99a78d899da74129842e1adc96520772400810e0",
    "checks": [
      "dictionary-member",
      "required-fields-nonempty",
      "standards-known",
      "standards-have-verified-rule",
      "checklists-nonempty",
      "definition-of-done-nonempty",
      "experience-levels-declared"
    ],
    "validatorRole": "platform.validator",
    "validatedAt": "2026-12-26T13:28:46.877Z"
  },
  {
    "schema": "dsh.role-card-validation-receipt/1",
    "roleId": "clinical.dm-lead",
    "version": "2.0.0",
    "contentDigest": "f24fea73efc7d592866938a36240ca0fbd1235eca887af5d45083bf8cff86ed1",
    "checks": [
      "dictionary-member",
      "required-fields-nonempty",
      "standards-known",
      "standards-have-verified-rule",
      "checklists-nonempty",
      "definition-of-done-nonempty",
      "experience-levels-declared"
    ],
    "validatorRole": "platform.validator",
    "validatedAt": "2026-12-26T13:28:46.877Z"
  },
  {
    "schema": "dsh.role-card-validation-receipt/1",
    "roleId": "clinical.dm",
    "version": "2.0.0",
    "contentDigest": "425eb4afe7230c169f0e512184bbffa4c82860f0fa00e8cfc8b07ba6698c82d7",
    "checks": [
      "dictionary-member",
      "required-fields-nonempty",
      "standards-known",
      "standards-have-verified-rule",
      "checklists-nonempty",
      "definition-of-done-nonempty",
      "experience-levels-declared"
    ],
    "validatorRole": "platform.validator",
    "validatedAt": "2026-12-26T13:28:46.877Z"
  },
  {
    "schema": "dsh.role-card-validation-receipt/1",
    "roleId": "clinical.dm-programmer",
    "version": "2.0.0",
    "contentDigest": "dd2bd95b0c5679f307519c6220298e1689b993cb6848054ccafe4cd6c69c5698",
    "checks": [
      "dictionary-member",
      "required-fields-nonempty",
      "standards-known",
      "standards-have-verified-rule",
      "checklists-nonempty",
      "definition-of-done-nonempty",
      "experience-levels-declared"
    ],
    "validatorRole": "platform.validator",
    "validatedAt": "2026-12-26T13:28:46.877Z"
  },
  {
    "schema": "dsh.role-card-validation-receipt/1",
    "roleId": "clinical.dbd",
    "version": "2.0.0",
    "contentDigest": "796fb670ce18c14959fc6c96da43da1cf6d345aec4d59e0f969fca112f7b2ea5",
    "checks": [
      "dictionary-member",
      "required-fields-nonempty",
      "standards-known",
      "standards-have-verified-rule",
      "checklists-nonempty",
      "definition-of-done-nonempty",
      "experience-levels-declared"
    ],
    "validatorRole": "platform.validator",
    "validatedAt": "2026-12-26T13:28:46.877Z"
  },
  {
    "schema": "dsh.role-card-validation-receipt/1",
    "roleId": "clinical.qc",
    "version": "2.0.0",
    "contentDigest": "8f5748aefe43ba7162b8f73a13cb5b264bd652106c390eb62b496a8ee00e0917",
    "checks": [
      "dictionary-member",
      "required-fields-nonempty",
      "standards-known",
      "standards-have-verified-rule",
      "checklists-nonempty",
      "definition-of-done-nonempty",
      "experience-levels-declared"
    ],
    "validatorRole": "platform.validator",
    "validatedAt": "2026-12-26T13:28:46.877Z"
  },
  {
    "schema": "dsh.role-card-validation-receipt/1",
    "roleId": "clinical.stats",
    "version": "2.0.0",
    "contentDigest": "cb101496a35ba65758f066deaa7860ec26bdd396361e0f4015f60ad622103bb4",
    "checks": [
      "dictionary-member",
      "required-fields-nonempty",
      "standards-known",
      "standards-have-verified-rule",
      "checklists-nonempty",
      "definition-of-done-nonempty",
      "experience-levels-declared"
    ],
    "validatorRole": "platform.validator",
    "validatedAt": "2026-12-26T13:28:46.877Z"
  },
  {
    "schema": "dsh.role-card-validation-receipt/1",
    "roleId": "clinical.medical",
    "version": "2.0.0",
    "contentDigest": "0660ae88024a8e75288fc55acafce727029b079ed0cfa61628cc2148d070733c",
    "checks": [
      "dictionary-member",
      "required-fields-nonempty",
      "standards-known",
      "standards-have-verified-rule",
      "checklists-nonempty",
      "definition-of-done-nonempty",
      "experience-levels-declared"
    ],
    "validatorRole": "platform.validator",
    "validatedAt": "2026-12-26T13:28:46.877Z"
  },
  {
    "schema": "dsh.role-card-validation-receipt/1",
    "roleId": "clinical.stat-programmer",
    "version": "2.0.0",
    "contentDigest": "ad5609cd3bddf03e97212c859b1e7513a8cdb451cee4b93c9cc2f38a3488d2e6",
    "checks": [
      "dictionary-member",
      "required-fields-nonempty",
      "standards-known",
      "standards-have-verified-rule",
      "checklists-nonempty",
      "definition-of-done-nonempty",
      "experience-levels-declared"
    ],
    "validatorRole": "platform.validator",
    "validatedAt": "2026-12-26T13:28:46.877Z"
  },
  {
    "schema": "dsh.role-card-validation-receipt/1",
    "roleId": "clinical.edc-builder",
    "version": "2.0.0",
    "contentDigest": "ccd1c453bb24efe8599a6a1503c6c609d19359f397acc4a86a265a2e3b35ec12",
    "checks": [
      "dictionary-member",
      "required-fields-nonempty",
      "standards-known",
      "standards-have-verified-rule",
      "checklists-nonempty",
      "definition-of-done-nonempty",
      "experience-levels-declared"
    ],
    "validatorRole": "platform.validator",
    "validatedAt": "2026-12-26T13:28:46.877Z"
  },
  {
    "schema": "dsh.role-card-validation-receipt/1",
    "roleId": "platform.knowledge-engineer",
    "version": "2.0.0",
    "contentDigest": "f2e33ed61fce60b4ccc94d0f41c0ca13e6683570c989130ceac662131a6cd80f",
    "checks": [
      "dictionary-member",
      "required-fields-nonempty",
      "standards-known",
      "standards-have-verified-rule",
      "checklists-nonempty",
      "definition-of-done-nonempty",
      "experience-levels-declared"
    ],
    "validatorRole": "platform.validator",
    "validatedAt": "2026-12-26T13:28:46.877Z"
  }
] as readonly RoleCardValidationReceipt[]);
