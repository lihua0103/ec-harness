/** 驻留子域出口：跨区消费屏障（KNW-25）、准入端口与按 region 的处理面驻留约束（I18-02）。 */
export {
  decideCrossRegionConsumption,
  type CrossRegionConsumptionRequest,
} from './cross-region-barrier.js';
export {
  createDefaultAdmissionPort,
  createAllowAllAdmissionPort,
  type CrossRegionAdmissionInput,
  type CrossRegionAdmissionResult,
  type CrossRegionAdmissionPort,
} from './admission-port.js';
export {
  RESIDENCY_SURFACES,
  assertResidencyPlan,
  surfaceResidencyVerdict,
  crossRegionCopyVerdict,
  staleReplicaVerdict,
  decideModelRouteResidency,
  regionResidencyEvidence,
  type ResidencySurface,
  type RegionResidencyPlan,
  type SurfaceResidencyVerdict,
  type RegionResidencyEvidenceItem,
} from './region-residency.js';
