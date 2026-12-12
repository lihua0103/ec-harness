/** 签核二分（ENG-07）：每张票必须声明签核类别——机器类由确定性回执自决，签署类保留具名签署并
 *  拒绝代理主体。本模块只做逐票分类、回执复算与签署主体校验，不写库、不读时钟、不读人工输入。 */
import { createHash } from 'node:crypto';
import { PlatformError } from '../registry.js';

/** 签核类别：machine 由确定性回执自决；signer 必须由具名签署人签署。 */
export type SignoffClass = 'machine' | 'signer';

/** 一张待签核的票；signoffClass 缺省表示未声明，分类时记 problem。 */
export interface SignoffTicket {
  readonly ticketId: string;
  readonly gateId: string;
  readonly requiredLevel: string;
  readonly signoffClass?: SignoffClass;
  readonly namedSigner?: string;
}

/** 分类后的机器类票：类别已确定为 machine。 */
export interface MachineTicket extends SignoffTicket {
  readonly signoffClass: 'machine';
}

/** 分类后的签署类票：类别已确定为 signer。 */
export interface SignerTicket extends SignoffTicket {
  readonly signoffClass: 'signer';
}

/** 一条分类问题：票标识与问题码，detail 只作说明，不参与判定。 */
export interface SignoffProblem {
  readonly ticketId: string;
  readonly code: string;
  readonly detail: string;
}

/** 逐票分类表：机器类、签署类分组，以及未声明类别或声明矛盾的 problem 清单。 */
export interface SignoffClassification {
  readonly machine: MachineTicket[];
  readonly signer: SignerTicket[];
  readonly problems: SignoffProblem[];
}

/** 机器类票的确定性回执：证据为确定性键值对，digest 由本模块复算比对，不接受人工签署。 */
export interface MachineReceipt {
  readonly ticketId: string;
  readonly gateId: string;
  readonly evidence: Readonly<Record<string, string>>;
  readonly digest: string;
}

/** 机器回执摘要：按 ticketId/gateId 绑定，证据键排序后逐行拼「key=value」，取 sha256。 */
export function machineReceiptDigest(
  ticketId: string,
  gateId: string,
  evidence: Readonly<Record<string, string>>,
): string {
  const lines = [`ticket:${ticketId}`, `gate:${gateId}`, 'class:machine'];
  for (const key of Object.keys(evidence).sort()) lines.push(`${key}=${evidence[key]}`);
  return createHash('sha256').update(lines.join('\n')).digest('hex');
}

/** 逐票分类：缺 class、机器类却声明 namedSigner、签署类却无 namedSigner 都记 problem；
 *  已声明类别的票仍进入对应分组，由调用方按 problem 决定是否放行。纯函数。 */
export function classifySignoffTickets(tickets: readonly SignoffTicket[]): SignoffClassification {
  const machine: MachineTicket[] = [];
  const signer: SignerTicket[] = [];
  const problems: SignoffProblem[] = [];
  for (const ticket of tickets) {
    if (ticket.signoffClass === 'machine') {
      machine.push(ticket as MachineTicket);
      if (ticket.namedSigner !== undefined) {
        problems.push({
          ticketId: ticket.ticketId,
          code: 'SIGNOFF_MACHINE_TICKET_NAMED_SIGNER',
          detail: '机器类票不接受具名签署',
        });
      }
    } else if (ticket.signoffClass === 'signer') {
      signer.push(ticket as SignerTicket);
      if (ticket.namedSigner === undefined || ticket.namedSigner.trim() === '') {
        problems.push({
          ticketId: ticket.ticketId,
          code: 'SIGNOFF_SIGNER_TICKET_NAMED_SIGNER_MISSING',
          detail: '签署类票必须声明具名签署人',
        });
      }
    } else {
      problems.push({
        ticketId: ticket.ticketId,
        code: 'SIGNOFF_CLASS_MISSING',
        detail: '票未声明签核类别',
      });
    }
  }
  return { machine, signer, problems };
}

/** 机器类自决：用确定性回执复算摘要并比对，同时校验回执与票绑定；不读人工输入。 */
export function decideMachineTicket(
  ticket: SignoffTicket,
  receipt: MachineReceipt,
): { ok: boolean; recomputedDigest: string; matched: boolean } {
  const recomputedDigest = machineReceiptDigest(ticket.ticketId, ticket.gateId, receipt.evidence);
  const matched =
    receipt.ticketId === ticket.ticketId &&
    receipt.gateId === ticket.gateId &&
    receipt.digest === recomputedDigest;
  return { ok: ticket.signoffClass === 'machine' && matched, recomputedDigest, matched };
}

/** 签署主体校验：机器类票不接受人工签署；签署类票的 actor 必须等于 namedSigner，代理主体即拒。 */
export function assertSignerNotProxy(ticket: SignoffTicket, actor: string): void {
  if (ticket.signoffClass === 'machine') {
    throw new PlatformError('SIGNOFF_MACHINE_TICKET_MANUAL_SIGN', `机器类票不接受人工签署：${ticket.ticketId}`);
  }
  if (ticket.signoffClass !== 'signer') {
    throw new PlatformError('SIGNOFF_CLASS_MISSING', `票未声明签核类别：${ticket.ticketId}`);
  }
  if (ticket.namedSigner === undefined || actor !== ticket.namedSigner) {
    throw new PlatformError('SIGNOFF_PROXY_SUBJECT_REJECTED', `签署主体不是具名签署人：${ticket.ticketId}`);
  }
}
