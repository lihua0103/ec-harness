/** 结构化角色判断解析：复用通用的 clinical-role-judgment/1 解析器（只认 verdict=endorse 的 [ENDORSE]）。 */
export { CLAIM_MARKERS, classifyJudgments, judgmentFailureDetail, parseClaimMarker } from '../dvp-learning-round/judgments.mjs';
