import {realpath} from 'node:fs/promises';
import {isAbsolute,relative,sep} from 'node:path';
import {ListingError} from './workbook.js';

/** Segment-aware containment, using the host filesystem's path semantics. */
export function isWithin(root:string,candidate:string):boolean {
  const rel=relative(root,candidate);
  return !isAbsolute(rel)&&rel!=='..'&&!rel.startsWith(`..${sep}`);
}

/** root must be the canonical root captured for this operation.
 *
 *  LIMITATION (P01 residual): realpath + segment containment closes the static
 *  intermediate-directory symlink/junction bypass, but does NOT eliminate hostile
 *  same-user ABA/TOCTOU races between the realpath check and the subsequent read.
 *  A same-user attacker who can swap a directory between check and read can still
 *  redirect the read outside root. This is a platform limitation, not a production-grade
 *  adversarial guarantee; deployments requiring that guarantee must run the worker under
 *  a separate account with ACLs that prevent the race. */
export async function resolveWithin(root:string,path:string):Promise<string> {
  if(!isWithin(root,path))throw new ListingError('PROJECT_PATH_OUTSIDE_ROOT');
  const actual=await realpath(path);
  if(!isWithin(root,actual))throw new ListingError('PROJECT_PATH_OUTSIDE_ROOT');
  return actual;
}
