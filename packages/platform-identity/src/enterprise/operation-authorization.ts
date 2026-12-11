/** Separation of duties by post (IDN-05): operations change, release approval, knowledge
 *  shared writes and dead-letter replay each carry their own authorized-post list. A post
 *  outside the list is refused — holding one post never implies a neighbouring power. */
import { IdentityError } from '../errors.ts';

export type OperationClass =
  | 'ops-change'
  | 'release-approval'
  | 'knowledge-shared-write'
  | 'dead-letter-replay';

export const OPERATION_CLASSES: readonly OperationClass[] = [
  'ops-change',
  'release-approval',
  'knowledge-shared-write',
  'dead-letter-replay',
];

/** Authorized operation classes per post id; a post absent from the map holds no powers. */
export type GrantsByPost = Readonly<Record<string, readonly OperationClass[]>>;

/** Throw `OPERATION_NOT_AUTHORIZED` unless the post's grants explicitly include the class;
 *  an unknown class or an unlisted post is refused (fail closed). */
export function assertOperationAllowed(
  operationClass: OperationClass,
  grant: { postId: string; grantsByPost: GrantsByPost },
): void {
  if (!OPERATION_CLASSES.includes(operationClass)) {
    throw new IdentityError('OPERATION_NOT_AUTHORIZED', operationClass);
  }
  const granted = grant.grantsByPost[grant.postId];
  if (granted === undefined || !granted.includes(operationClass)) {
    throw new IdentityError('OPERATION_NOT_AUTHORIZED', `${grant.postId} lacks ${operationClass}`);
  }
}
