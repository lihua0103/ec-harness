/** Compatibility entry for Listing's existing imports. The reader itself lives in the shared
 *  platform-workbook package so business plugins never import each other's source. */
export { Workbook, WorkbookError as ListingError, validateRegion } from '@ec-clinical/platform-workbook';
export type { Sheet, Region, Cell, AlsSheetCell, AlsSheetContent } from '@ec-clinical/platform-workbook';