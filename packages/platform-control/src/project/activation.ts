/** PRJ-07：切换当前项目（只写用户偏好，不改任何业务事实）。
 *
 *  偏好表 user_project_preferences 以 actor 为主键，一台设备/一个操作员至多一个当前项目；
 *  项目必须已登记（存在性由调用方校验后传入 ensured=true）。写偏好不是项目状态变更，
 *  也不改 Work/Run 的 projectId，历史事实保持原样。 */
import type { PgConnection } from '../pg/pg-connection.js';
import { USER_PROJECT_PREFERENCES_DDL } from '../schema-tables.js';

export interface ProjectPreference {
  actorId: string;
  projectId: string;
  activatedAt: string;
}

/** 建偏好表；幂等。副作用：可能建表。 */
export function applyProjectActivationSchema(db: PgConnection): void {
  db.exec(USER_PROJECT_PREFERENCES_DDL);
}

/** 写入当前项目偏好（覆盖同 actor 的旧值）；调用方须先确认项目存在。 */
export function activateProject(
  db: PgConnection,
  input: { actorId: string; projectId: string; at: string },
): ProjectPreference {
  if (!input.actorId.trim() || !input.projectId.trim()) throw new Error('PROJECT_ACTIVATION_INPUT_INVALID');
  if (Number.isNaN(Date.parse(input.at))) throw new Error('PROJECT_ACTIVATION_INPUT_INVALID');
  if (!db.migratedControlSchema) applyProjectActivationSchema(db);
  db.prepare(
    `INSERT INTO user_project_preferences(actor_id, project_id, activated_at) VALUES(?,?,?)
     ON CONFLICT(actor_id) DO UPDATE SET project_id=excluded.project_id, activated_at=excluded.activated_at`,
  ).run(input.actorId, input.projectId, input.at);
  return { actorId: input.actorId, projectId: input.projectId, activatedAt: input.at };
}

/** 读当前项目偏好；未设置返回 undefined。只读。 */
export function currentProjectPreference(db: PgConnection, actorId: string): ProjectPreference | undefined {
  if (!db.migratedControlSchema) applyProjectActivationSchema(db);
  const row = db.prepare('SELECT actor_id, project_id, activated_at FROM user_project_preferences WHERE actor_id=?')
    .get(actorId) as { actor_id?: unknown; project_id?: unknown; activated_at?: unknown } | undefined;
  if (row === undefined) return undefined;
  return { actorId: String(row.actor_id), projectId: String(row.project_id), activatedAt: String(row.activated_at) };
}
