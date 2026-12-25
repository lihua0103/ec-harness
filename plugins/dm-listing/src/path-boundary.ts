import {realpath} from 'node:fs/promises';
import {realpathSync} from 'node:fs';
import {homedir} from 'node:os';
import {delimiter,isAbsolute,relative,resolve,sep} from 'node:path';
import {ListingError} from './workbook.js';

/** Segment-aware containment, using the host filesystem's path semantics. */
export function isWithin(root:string,candidate:string):boolean {
  const rel=relative(root,candidate);
  return !isAbsolute(rel)&&rel!=='..'&&!rel.startsWith(`..${sep}`);
}

/** 部署层注入的允许工作区根白名单（DM_WORKSPACE_ROOTS，path.delimiter 分隔）。
 *  目录读取工具的 directory 由模型给出；为防把任意本地目录当项目读取，工具入口逐次校验
 *  directory 的真实路径落在白名单内。未配置时安全默认只放行当前工作区根（process.cwd()，
 *  CR-02：避免未注入该 env 的既有部署所有读工具开箱即拒）；条目不可用或条目命中
 *  系统目录/用户主目录时该条目不参与放行；没有任何可用条目 → 一律拒绝（fail-closed）。 */
const WORKSPACE_ROOTS_ENV='DM_WORKSPACE_ROOTS';
let rootsCache:{raw:string;roots:string[]}|null=null;
function workspaceRoots():string[] {
  const raw=process.env[WORKSPACE_ROOTS_ENV]??'';
  if(rootsCache?.raw===raw)return rootsCache.roots;
  const roots:string[]=[];
  // CR-02：未注入白名单时安全默认放行当前工作区根；默认条目同样过系统目录/主目录过滤，
  // cwd 本身命中保护目录或不可解析时无可放行条目 → 全拒（fail-closed 不变）。
  const entries=raw.trim()?raw.split(delimiter):[process.cwd()];
  for(const entry of entries){
    const trimmed=entry.trim();
    if(!trimmed)continue;
    try{
      const real=realpathSync(trimmed);
      // 白名单条目不得是用户主目录/系统目录，也不得包含它们（防部署误配成全盘放行）。
      const candidates=[homedir(),process.env.SystemRoot,process.env.ProgramFiles,process.env['ProgramFiles(x86)'],
        '/etc','/usr','/var','/boot','/bin','/sbin','/dev','/proc','/sys','/lib','/lib64','/run',
      ].filter((v):v is string=>typeof v==='string'&&v.length>0).map((v)=>resolve(v));
      if(!candidates.some((candidate)=>isWithin(real,candidate)))roots.push(real);
    }catch{/* 条目不存在/不可用：该条目不参与放行；全部不可用即全拒，不静默放宽 */}
  }
  rootsCache={raw,roots};
  return roots;
}

/** 工具入口逐次校验：directory 的真实路径必须落在白名单根内，否则 PROJECT_DIRECTORY_NOT_ALLOWED。 */
export function assertAllowedWorkspaceRoot(realRoot:string):void {
  if(!workspaceRoots().some((root)=>isWithin(root,realRoot))) {
    throw new ListingError(`PROJECT_DIRECTORY_NOT_ALLOWED: directory 不在 ${WORKSPACE_ROOTS_ENV} 白名单内（未配置时默认只放行当前工作区根，其余拒绝，防任意目录读取）`);
  }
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
