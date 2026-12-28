import {
  parseCoverageManifest,
  materializeUniversalRules,
  type CoverageAnchor,
  type CoverageManifest,
  type CoveragePage,
  type UniversalPattern,
} from './coverage.js';
import { DvpError } from './parse.js';
import { isCardScenarioFamily, type CardScenarioFamily } from '@ec-clinical/platform-knowledge/safety';

export const MATERIALIZER_INPUT_INVALID = 'MATERIALIZER_INPUT_INVALID';

type KnowledgeRef = { knowledgeId: string; revision: number; contentDigest: string };
type EvidenceRef = { slot: string; sourceType: string; ref: string };

type FieldEvidence = {
  fieldId: string;
  fieldName: string;
  required: boolean;
  displayVisits?: string[];
};

type FormEvidence = {
  formId: string;
  formName: string;
  visits: string[];
  fields?: FieldEvidence[];
};

type DateWindowEvidence = {
  windowId: string;
  anchorVisit: string;
  from: number;
  to: number;
  unit: 'day' | 'hour';
  includeEndpoints: boolean;
};

type UniversalRuleEvidence = {
  anchorId: string;
  title: string;
  page: CoveragePage;
  source: 'ALS' | 'PROTOCOL' | 'FORM_VISIT' | 'UNIVERSAL';
  ref: string;
  pattern?: UniversalPattern;
};

export interface MaterializerEvidence {
  artifacts: string[];
  forms: FormEvidence[];
  dateWindows?: DateWindowEvidence[];
  universalRules?: UniversalRuleEvidence[];
}

export interface MaterializedRule {
  page: CoveragePage;
  ruleId: string;
  anchorRef: string;
  formName: string;
  targetField: string;
  visits: string;
  logic: string;
  discrepancyText: string;
  knowledgeRef?: KnowledgeRef;
  evidenceRefs: EvidenceRef[];
}

export interface MaterializationResult {
  scenarioFamily: CardScenarioFamily;
  rules: MaterializedRule[];
  coverage: CoverageManifest;
  pending: Array<{ kind: string; ref: string; reason: string }>;
  excluded: Array<{ kind: string; ref: string; reason: string }>;
  conflicts: string[];
  notices: string[];
}

export interface MaterializeScenarioCardInput {
  scenarioFamily: CardScenarioFamily;
  evidence: unknown;
  knowledgeRef?: KnowledgeRef;
  availableArtifacts?: string[];
  conflicts?: string[];
}

// 场景族是开放词表（2026-12-27）：族名只做形状校验（isCardScenarioFamily）；内置族的专用物化口径
// （sourceRequirement 的来源门禁）按名匹配，内置族之外的场景族走通用口径（不额外设来源门禁，
// 由卡自己的证据槽位声明来源优先级）。
const PAGES = new Set<CoveragePage>(['EditChecks', 'FieldEditChecks', 'ManualReview', 'Dynamic']);
const SOURCES = new Set(['ALS', 'PROTOCOL', 'FORM_VISIT', 'UNIVERSAL']);
const PATTERNS = new Set(['MISSING_REQUIRED', 'DATE_ORDER', 'FUTURE_DATE', 'RANGE_NUMERIC']);
const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/;
const TOKEN = /^[a-z][a-z0-9._:-]{0,63}$/;
const DIGEST = /^[a-f0-9]{64}$/;

function fail(message: string): never {
  throw new DvpError(MATERIALIZER_INPUT_INVALID, `${MATERIALIZER_INPUT_INVALID}:${message}`);
}

function record(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.getPrototypeOf(value) !== Object.prototype) fail(`${label}_OBJECT`);
  return value as Record<string, unknown>;
}

function exact(value: unknown, keys: readonly string[], label: string): Record<string, unknown> {
  const out = record(value, label);
  const actual = Object.keys(out).sort();
  const expected = [...keys].sort();
  if (actual.length !== expected.length || actual.some((key, index) => key !== expected[index])) fail(`${label}_KEYS`);
  return out;
}

function text(value: unknown, label: string, token = false): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 4096 || (token && !TOKEN.test(value))) fail(`${label}_TEXT`);
  return value.trim();
}

function id(value: unknown, label: string): string {
  if (typeof value !== 'string' || !IDENTIFIER.test(value)) fail(`${label}_ID`);
  return value;
}

function stringList(value: unknown, label: string, allowEmpty = false): string[] {
  if (!Array.isArray(value) || value.length > 512 || (!allowEmpty && value.length === 0)) fail(`${label}_LIST`);
  const result = value.map((item, index) => text(item, `${label}_${index}`));
  if (new Set(result).size !== result.length) fail(`${label}_DUPLICATE`);
  return result;
}

function bool(value: unknown, label: string): boolean {
  if (typeof value !== 'boolean') fail(`${label}_BOOL`);
  return value;
}

function finiteNumber(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) fail(`${label}_NUMBER`);
  return value;
}

function parsePattern(value: unknown, label: string): UniversalPattern {
  const raw = record(value, label);
  const allowed = ['kind', 'field', 'secondField', 'operator', 'min', 'max'];
  if (Object.keys(raw).some((key) => !allowed.includes(key))) fail(`${label}_KEYS`);
  const kind = text(raw.kind, `${label}_KIND`);
  if (!PATTERNS.has(kind)) fail(`${label}_KIND`);
  const pattern: UniversalPattern = { kind: kind as UniversalPattern['kind'], field: text(raw.field, `${label}_FIELD`) };
  if (raw.secondField !== undefined) pattern.secondField = text(raw.secondField, `${label}_SECOND_FIELD`);
  if (raw.operator !== undefined) pattern.operator = text(raw.operator, `${label}_OPERATOR`, true);
  if (raw.min !== undefined) pattern.min = finiteNumber(raw.min, `${label}_MIN`);
  if (raw.max !== undefined) pattern.max = finiteNumber(raw.max, `${label}_MAX`);
  if (kind === 'DATE_ORDER' && !pattern.secondField) fail(`${label}_SECOND_FIELD_REQUIRED`);
  if (kind === 'RANGE_NUMERIC' && pattern.min === undefined && pattern.max === undefined) fail(`${label}_BOUND_REQUIRED`);
  if (pattern.min !== undefined && pattern.max !== undefined && pattern.min > pattern.max) fail(`${label}_RANGE`);
  return pattern;
}

function parseEvidence(value: unknown): MaterializerEvidence {
  const raw = record(value, 'EVIDENCE');
  const allowed = ['artifacts', 'forms', 'dateWindows', 'universalRules'];
  if (Object.keys(raw).some((key) => !allowed.includes(key))) fail('EVIDENCE_KEYS');
  const artifacts = stringList(raw.artifacts, 'ARTIFACTS', true);
  if (!Array.isArray(raw.forms)) fail('FORMS_LIST');
  const forms = raw.forms.map((item, index) => {
    const form = record(item, `FORM_${index}`);
    const formKeys = Object.keys(form).sort();
    const requiredFormKeys = ['formId', 'formName', 'visits'].sort();
    const optionalFormKeys = ['fields'];
    if (formKeys.some((key) => ![...requiredFormKeys, ...optionalFormKeys].includes(key))) fail(`FORM_${index}_KEYS`);
    if (requiredFormKeys.some((key) => !formKeys.includes(key))) fail(`FORM_${index}_KEYS`);
    const fields = form.fields === undefined ? undefined : (() => {
      if (!Array.isArray(form.fields)) fail(`FORM_${index}_FIELDS_LIST`);
      return form.fields.map((fieldValue, fieldIndex) => {
        const field = record(fieldValue, `FIELD_${index}_${fieldIndex}`);
        const fieldKeys = Object.keys(field).sort();
        const requiredFieldKeys = ['fieldId', 'fieldName', 'required'].sort();
        const optionalFieldKeys = ['displayVisits'];
        if (fieldKeys.some((key) => ![...requiredFieldKeys, ...optionalFieldKeys].includes(key))) fail(`FIELD_${index}_${fieldIndex}_KEYS`);
        if (requiredFieldKeys.some((key) => !fieldKeys.includes(key))) fail(`FIELD_${index}_${fieldIndex}_KEYS`);
        return {
          fieldId: id(field.fieldId, `FIELD_${index}_${fieldIndex}`),
          fieldName: text(field.fieldName, `FIELD_${index}_${fieldIndex}_NAME`),
          required: bool(field.required, `FIELD_${index}_${fieldIndex}_REQUIRED`),
          ...(field.displayVisits === undefined ? {} : { displayVisits: stringList(field.displayVisits, `FIELD_${index}_${fieldIndex}_DISPLAY`, true) }),
        };
      });
    })();
    return {
      formId: id(form.formId, `FORM_${index}`),
      formName: text(form.formName, `FORM_${index}_NAME`),
      visits: stringList(form.visits, `FORM_${index}_VISITS`, true),
      ...(fields === undefined ? {} : { fields }),
    };
  });
  if (new Set(forms.map((form) => form.formId)).size !== forms.length) fail('FORM_DUPLICATE');
  const dateWindows = raw.dateWindows === undefined ? undefined : (() => {
    if (!Array.isArray(raw.dateWindows)) fail('DATE_WINDOWS_LIST');
    return raw.dateWindows.map((item, index) => {
      const window = exact(item, ['windowId', 'anchorVisit', 'from', 'to', 'unit', 'includeEndpoints'], `WINDOW_${index}`);
      const unit = text(window.unit, `WINDOW_${index}_UNIT`, true);
      if (unit !== 'day' && unit !== 'hour') fail(`WINDOW_${index}_UNIT`);
      const from = finiteNumber(window.from, `WINDOW_${index}_FROM`);
      const to = finiteNumber(window.to, `WINDOW_${index}_TO`);
      if (from > to) fail(`WINDOW_${index}_RANGE`);
      return {
        windowId: id(window.windowId, `WINDOW_${index}`),
        anchorVisit: text(window.anchorVisit, `WINDOW_${index}_ANCHOR`),
        from, to, unit, includeEndpoints: bool(window.includeEndpoints, `WINDOW_${index}_ENDPOINTS`),
      } as DateWindowEvidence;
    });
  })();
  const universalRules = raw.universalRules === undefined ? undefined : (() => {
    if (!Array.isArray(raw.universalRules)) fail('UNIVERSAL_RULES_LIST');
    return raw.universalRules.map((item, index) => {
      const rule = exact(item, ['anchorId', 'title', 'page', 'source', 'ref', 'pattern'], `UNIVERSAL_${index}`);
      const page = text(rule.page, `UNIVERSAL_${index}_PAGE`);
      if (!PAGES.has(page as CoveragePage)) fail(`UNIVERSAL_${index}_PAGE`);
      const source = text(rule.source, `UNIVERSAL_${index}_SOURCE`);
      if (!SOURCES.has(source)) fail(`UNIVERSAL_${index}_SOURCE`);
      return {
        anchorId: id(rule.anchorId, `UNIVERSAL_${index}`),
        title: text(rule.title, `UNIVERSAL_${index}_TITLE`),
        page: page as CoveragePage,
        source: source as UniversalRuleEvidence['source'],
        ref: text(rule.ref, `UNIVERSAL_${index}_REF`),
        ...(rule.pattern === undefined ? {} : { pattern: parsePattern(rule.pattern, `UNIVERSAL_${index}_PATTERN`) }),
      };
    });
  })();
  return { artifacts, forms, ...(dateWindows === undefined ? {} : { dateWindows }), ...(universalRules === undefined ? {} : { universalRules }) };
}

function validateKnowledgeRef(value: unknown): KnowledgeRef {
  const raw = exact(value, ['knowledgeId', 'revision', 'contentDigest'], 'KNOWLEDGE_REF');
  const knowledgeId = id(raw.knowledgeId, 'KNOWLEDGE_REF');
  if (!Number.isSafeInteger(raw.revision) || (raw.revision as number) < 1) fail('KNOWLEDGE_REF_REVISION');
  if (typeof raw.contentDigest !== 'string' || !DIGEST.test(raw.contentDigest)) fail('KNOWLEDGE_REF_DIGEST');
  return { knowledgeId, revision: raw.revision as number, contentDigest: raw.contentDigest };
}

function sourceRequirement(family: CardScenarioFamily): string {
  if (family === 'date-window') return 'PROTOCOL';
  if (family === 'visit-applicability' || family === 'visit-design') return 'FORM_VISIT';
  if (family === 'form-design' || family === 'field-design') return 'ALS';
  return 'UNIVERSAL';
}

function emptyResult(family: CardScenarioFamily, evidence: MaterializerEvidence, conflicts: string[]): MaterializationResult {
  return {
    scenarioFamily: family,
    rules: [],
    coverage: { schemaVersion: 1, kind: 'dvp-coverage-manifest', anchors: [] } as CoverageManifest,
    pending: [],
    excluded: [],
    conflicts: [...conflicts],
    notices: conflicts.length ? conflicts.map((conflict) => `CONFLICT_DISCLOSED:${conflict}`) : [],
  };
}

function artifactGate(available: string[] | undefined, required: string): boolean {
  return available === undefined || available.includes(required);
}

export function materializeScenarioCard(input: MaterializeScenarioCardInput): MaterializationResult {
  if (!input || typeof input !== 'object') fail('INPUT_OBJECT');
  if (!isCardScenarioFamily(input.scenarioFamily)) fail('SCENARIO_FAMILY');
  const evidence = parseEvidence(input.evidence);
  const available = input.availableArtifacts === undefined ? undefined : stringList(input.availableArtifacts, 'AVAILABLE_ARTIFACTS', true);
  const ref = input.knowledgeRef === undefined ? undefined : validateKnowledgeRef(input.knowledgeRef);
  const conflicts = input.conflicts === undefined ? [] : stringList(input.conflicts, 'CONFLICTS', true);
  const result = emptyResult(input.scenarioFamily, evidence, conflicts);
  const anchors: CoverageAnchor[] = [];
  const rules: MaterializedRule[] = [];
  const addPending = (kind: string, pendingRef: string, reason: string) => result.pending.push({ kind, ref: pendingRef, reason });
  const addAnchor = (anchorId: string, page: CoveragePage, source: UniversalRuleEvidence['source'], anchorRef: string, title: string, pattern?: UniversalPattern) => {
    anchors.push({ anchorId, page, source, ref: anchorRef, title, ...(pattern ? { pattern } : {}) });
  };
  const addRule = (rule: MaterializedRule, source: UniversalRuleEvidence['source'], title: string) => {
    rules.push(rule);
    addAnchor(rule.anchorRef, rule.page, source, rule.anchorRef, title);
  };
  const requirement = sourceRequirement(input.scenarioFamily);
  if (!artifactGate(available, requirement)) {
    addPending('artifact', requirement, 'required_artifact_unavailable');
  } else if (conflicts.length) {
    for (const conflict of conflicts) addPending('knowledge', conflict, 'knowledge_conflict_unresolved');
  } else if (input.scenarioFamily === 'visit-applicability') {
    for (const form of evidence.forms) {
      for (const field of form.fields ?? []) {
        const fieldRef = `${form.formId}:${field.fieldId}`;
        if (!field.required) {
          result.excluded.push({ kind: 'field', ref: fieldRef, reason: 'field_not_required' });
          continue;
        }
        if (!form.visits.length) {
          addPending('field', fieldRef, 'matrix_missing');
          continue;
        }
        const visits = field.displayVisits === undefined ? form.visits : form.visits.filter((visit) => field.displayVisits!.includes(visit));
        const anchorRef = `card:${form.formId}:${field.fieldId}`;
        addRule({ page: 'EditChecks', ruleId: `CARD-VISIT-${form.formId}-${field.fieldId}`, anchorRef, formName: form.formName, targetField: field.fieldName, visits: visits.join(', '), logic: `field ${field.fieldName} is applicable when required and collected at the listed visits`, discrepancyText: 'Visit applicability requires review', ...(ref ? { knowledgeRef: ref } : {}), evidenceRefs: [{ slot: 'visit_list_per_form', sourceType: 'FORM_VISIT', ref: form.formId }, { slot: 'conditional_required_definition', sourceType: 'ALS', ref: fieldRef }] }, 'FORM_VISIT', `Visit applicability ${field.fieldName}`);
      }
    }
  } else if (input.scenarioFamily === 'date-window') {
    if (!evidence.dateWindows?.length) addPending('dateWindows', 'dateWindows', 'evidence_missing');
    for (const window of evidence.dateWindows ?? []) {
      const windowRef = `card:window:${window.windowId}`;
      if (!window.anchorVisit) {
        addPending('date-window', window.windowId, 'anchor_visit_missing');
        continue;
      }
      addRule({ page: 'EditChecks', ruleId: `CARD-WINDOW-${window.windowId}`, anchorRef: windowRef, formName: '__PROTOCOL__', targetField: window.anchorVisit, visits: window.anchorVisit, logic: `collected date is outside anchor ${window.anchorVisit} by ${window.from}..${window.to} ${window.unit}${window.includeEndpoints ? ' inclusive' : ' exclusive'}`, discrepancyText: 'Date window requires review', ...(ref ? { knowledgeRef: ref } : {}), evidenceRefs: [{ slot: 'window_definition', sourceType: 'PROTOCOL', ref: window.windowId }, { slot: 'anchor_visit', sourceType: 'PROTOCOL', ref: window.anchorVisit }] }, 'PROTOCOL', `Date window ${window.windowId}`);
    }
  } else if (input.scenarioFamily === 'visit-design') {
    for (const form of evidence.forms) {
      if (!form.visits.length) {
        addPending('form', form.formId, 'visits_missing');
        continue;
      }
      const anchorRef = `card:form:${form.formId}`;
      addRule({ page: 'FieldEditChecks', ruleId: `CARD-FORM-${form.formId}`, anchorRef, formName: form.formName, targetField: form.formName, visits: form.visits.join(', '), logic: `form ${form.formName} is collected at the listed visits`, discrepancyText: 'Form visit applicability requires review', ...(ref ? { knowledgeRef: ref } : {}), evidenceRefs: [{ slot: 'visit_list_per_form', sourceType: 'FORM_VISIT', ref: form.formId }] }, 'FORM_VISIT', `Form design ${form.formName}`);
    }
  } else if (input.scenarioFamily === 'form-design' || input.scenarioFamily === 'field-design') {
    for (const form of evidence.forms) {
      for (const field of form.fields ?? []) {
        if (!field.fieldName) {
          addPending('field', `${form.formId}:${field.fieldId}`, 'field_name_missing');
          continue;
        }
        const anchorRef = `card:field:${form.formId}:${field.fieldId}`;
        const display = field.displayVisits?.length ? ` display visits=${field.displayVisits.join('|')}` : '';
        addRule({ page: 'FieldEditChecks', ruleId: `CARD-FIELD-${form.formId}-${field.fieldId}`, anchorRef, formName: form.formName, targetField: field.fieldName, visits: form.visits.join(', '), logic: `${input.scenarioFamily} evidence present; required=${field.required}${display}`, discrepancyText: 'Field design requires review', ...(ref ? { knowledgeRef: ref } : {}), evidenceRefs: [{ slot: 'field_design', sourceType: 'ALS', ref: `${form.formId}:${field.fieldId}` }] }, 'ALS', `Field design ${field.fieldName}`);
      }
    }
  } else {
    if (!evidence.universalRules?.length) {
      addPending('universalRules', 'universalRules', 'evidence_missing');
    } else {
      const rawManifest = { schemaVersion: 1, kind: 'dvp-coverage-manifest', anchors: evidence.universalRules.map((item) => ({ anchorId: item.anchorId, page: item.page, source: item.source, ref: item.ref, title: item.title, ...(item.pattern ? { pattern: item.pattern } : {}) })) };
      const manifest = parseCoverageManifest(rawManifest);
      const materialized = materializeUniversalRules(manifest);
      for (const rule of materialized.rules) {
        const anchor = manifest.anchors.find((item) => item.anchorId === rule.anchorRef);
        if (!anchor) continue;
        rules.push({ page: anchor.page, ruleId: rule.id, anchorRef: rule.anchorRef!, formName: '__UNIVERSAL__', targetField: rule.targetField, visits: '', logic: rule.logic, discrepancyText: rule.discrepancyText, ...(ref ? { knowledgeRef: ref } : {}), evidenceRefs: [{ slot: 'universal_rule', sourceType: anchor.source, ref: anchor.ref }] });
      }
      result.pending.push(...materialized.unmaterialized.map((anchorId) => ({ kind: 'universalRule', ref: anchorId, reason: 'model_rule_required' })));
      result.coverage = manifest;
    }
  }
  // 非 rule-design 族：仅当存在有效锚点时写入 coverage；无有效锚点保持空 coverage，
  // 不向非空 CoverageManifest 塞 pending 占位（parseCoverageManifest 拒绝空 anchors）。
  if (input.scenarioFamily !== 'rule-design' && anchors.length > 0) {
    result.coverage = parseCoverageManifest({ schemaVersion: 1, kind: 'dvp-coverage-manifest', anchors });
  }
  result.rules = rules;
  result.notices.push(`MATERIALIZED:${rules.length}`);
  if (result.pending.length) result.notices.push(`PENDING:${result.pending.length}`);
  if (result.excluded.length) result.notices.push(`EXCLUDED:${result.excluded.length}`);
  return result;
}
