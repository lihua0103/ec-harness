/** KNW-19 出口：通用 taxonomy 的登记、解析、绑定与废弃面。 */
export {
  registerTaxonomyTerm,
  resolveTerm,
  recordTaxonomyBinding,
  deprecateTerm,
  deleteTaxonomyTerm,
  type TaxonomyTermInput,
  type TaxonomyBinding,
  type ResolveTermQuery,
  type TermResolution,
  type DeprecateTermInput,
  type DeleteTermInput,
  type TaxonomyError,
} from './terms.js';
