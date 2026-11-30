export interface PreferenceKeySchema {
    key: string;
    valueType: 'enum' | 'boolean' | 'locale';
    /** valueType='enum' 时必填：值的封闭集合。 */
    allowed?: readonly string[];
    /** false = 只能存全局键（pluginKey=''），不接受插件级覆盖。 */
    pluginScopeAllowed: boolean;
    description: string;
}
/** 批准的偏好键清单：新增键是软件变更（走代码评审），不是数据热更新。 */
export declare const PREFERENCE_KEYS: readonly PreferenceKeySchema[];
/** 未知键一律拒绝：偏好面不存在“任意键自由写入”。 */
export declare function preferenceSchema(key: unknown): PreferenceKeySchema;
/** 校验并规范化偏好值；返回值始终是受限标量，绝无对象/数组/长文本。 */
export declare function validatePreferenceValue(schema: PreferenceKeySchema, value: unknown): string | boolean;
export type PersonalSettingState = 'ACTIVE' | 'PAUSED' | 'DELETED';
export interface PersonalSettingRecord {
    /** '' = 未声明租户（本地部署）。 */
    orgId: string;
    region: string;
    /** 从可信身份派生的主体；API 不接受 owner 参数。 */
    owner: string;
    /** '' = 全局键；否则为插件级覆盖。 */
    pluginKey: string;
    key: string;
    revision: number;
    /** 墓碑（DELETED）行的值为 null：正文已清理。 */
    value: string | boolean | null;
    state: PersonalSettingState;
    updatedAt: string;
}
/** 私人方法草稿：私有记录，不当作事实、组织标准或默认操作；不入检索面、不进快照。 */
export interface PersonalDraftRecord {
    draftId: string;
    orgId: string;
    region: string;
    owner: string;
    pluginId?: string;
    revision: number;
    title: string;
    body: string;
    digest: string;
    state: 'ACTIVE' | 'DELETED';
    createdAt: string;
    updatedAt: string;
}
/** 注入 Run 的受限引用（LearningBinding）：只有键与修订，永不携带值。 */
export interface PreferenceRef {
    key: string;
    pluginKey: string;
    revision: number;
}
export declare function validPreferenceOwner(owner: unknown): string;
