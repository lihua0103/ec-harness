export interface RbqmConfig {
    apiBase: string;
    uploadBase: string;
    userName: string;
    password: string;
}
type Json = Record<string, unknown>;
export interface RbqmDataset {
    tableId: string;
    tableName: string;
    columns: Record<string, {
        id: string;
        name: string;
        type: string;
    }>;
}
export interface RbqmType {
    rowId: number;
    typeCode: number;
}
/** 配置落位范围：scopeType 1=CSM（默认，向后兼容）2=参与者档案；patientColumn/columnColumn 指定数据集列名。
 *  numberColumns/dimensionColumn：动态图（typeCode≥100000）的后端 builder 只按 Number 列拆系列、
 *  按 Dimension[0] 取类目，不消费 column 槽位——多系列必须来自宽表的多个数值列。 */
export interface ConfigScope {
    scopeType?: 1 | 2;
    patientColumn?: string;
    columnColumn?: string;
    numberColumns?: string[];
    dimensionColumn?: string;
}
/** CryptoJS 的 AES-CFB（Utf8 密钥）等价实现：密钥长度决定 AES-128/192/256。 */
export declare function encryptPassword(password: string, key: string, iv: string): string;
export declare class RbqmClient {
    private readonly config;
    private readonly call_;
    private token;
    /** 已进入的研究环境。RBQM 的「当前研究」是服务端按账号保存的状态（CurrentUser.CurrStudyId），
     *  同账号的其他登录/切环境会改写它——上传因此可能落到别的研究。重登与上传前都必须重新申明。 */
    private envId;
    constructor(config: RbqmConfig, call_?: typeof fetch);
    private headers;
    private json;
    login(): Promise<void>;
    enterEnvironment(envId: string): Promise<void>;
    /** 直接申明环境（不走 json()，避免重登→申明→重登的递归）。 */
    private assertEnvironment;
    /** 会话被挤占后重登：登录会把服务端「当前研究」重置，必须立刻重进目标环境，
     *  否则后续上传/保存会静默落到别的研究。 */
    private relogin;
    /** 导入队列最新一行的 id（列表按时间倒序）；上传前的基线，用于认出本次上传产生的行。 */
    private newestFileId;
    /** 上传后核验导入队列：必须出现「本研究、本次上传」的新行，并等到处理终态。
     *  队列里没有新行 = 上传落到了别的研究（账号当前研究被他人改写）——显性报错，不静默。
     *  状态：1 待处理 / 2 上传失败 / 3 处理中 / 4 处理成功 / 5 处理失败。 */
    private waitImport;
    /** 上传建表；同账号会话可能被其它登录挤占（10001），重登一次重试。
     *  每次上传前重新申明环境：服务端「当前研究」是账号级共享状态。 */
    private uploadXlsx;
    /** 列出动态数据树中的全部表名（探测/验收用，findTable 复用）。 */
    listDatasetNames(): Promise<string[]>;
    private findTable;
    /** 建表（同名已存在则复用），返回列 id 映射。 */
    ensureDataset(name: string, xlsx: Buffer, header: string[]): Promise<RbqmDataset>;
    /** 注册或更新自定义类型；返回行 id 与对外 typeCode（≥100000 才走动态渲染）。
     *  槽位/面板是类型自己的声明（不是系统硬限制）：PP 类型必须声明 participant 槽位，
     *  配置端才把「参与者字段关联」当成必填项呈现，与后端 PatientMustConfigured 对齐。 */
    saveType(name: string, baseType: string, option: Json, scope?: ConfigScope): Promise<RbqmType>;
    /** 槽位字段：dataset 列 → RBQM fieldList 项；列缺失显式报错（调用方保证列存在）。 */
    private slotOf;
    /** 保存响应判据：后端三条静默失败通道都带 code=200——
     * ① SysCode=10014 校验失败/SQL异常（SaveChartConfigAsync 不落库即返回）；
     * ② message=NoDataTheChart（SysCode 仍 0，不落库）；
     * ③ 存储过程未返回 ok（message=OperationFailed）。
     * 只有「code=200 + syscode=0 + OperationSuccessful」才证明落库。 */
    private assertConfigSaved;
    /** 按 scope 过滤查同名配置（列表端点 type 缺省=1：CSM；PP 配置必须带 type=2 才查得到）。 */
    private findConfig;
    /** 槽位覆盖集：按当前数据集与 scope 重算 number/dimension/column/patient，其余桶保留原值。 */
    private slotOverrides;
    /**
     * 幂等保存图表配置：同名配置已存在（按 scope 过滤）则取详情按 id 覆盖
     * （重复建档会被后端 10010 拒绝），否则新建；保存响应按 assertConfigSaved 验证，
     * 不落库的静默通道显性报错；新建后回查兜底。
     * 参与者字段关联：PP（type=2）保存硬性要求 patient 槽位非空（PatientMustConfigured）。
     */
    saveConfig(name: string, typeCode: number, dataset: RbqmDataset, description?: string, scope?: ConfigScope): Promise<number>;
    /** 保存布局：scopeType 1=CSM、2=参与者档案（pageType 固定 2）。 */
    saveLayout(pageId: string, items: Array<Record<string, unknown>>, scopeType?: 1 | 2): Promise<void>;
    /** 读取布局（验收读回用）：PP 页面读取路径即 type=2&pageType=1。 */
    getLayout(type: 1 | 2, pageType: 1 | 2): Promise<unknown>;
    /** 患者登记（PP 页参与者下拉的唯一数据源，读 PATIENT_PROFILE）。
     *  登记为空 ⇒ PP 页 chartIds=[] 零预览请求 ⇒「参与者图表加载失败」的根因；
     *  行形状 {value, label, site, country, age, sex}，label 必须与上传数据表的患者列值一致。 */
    getPatientRegistry(): Promise<Json[]>;
    /** 执行目标数据 SQL 并**落库**（患者登记的唯一写入通道）。
     *
     *  两个端点必须分清（后端 SqlScriptService）：
     *  - `executeDiagramsSql` 只做**预览**：物化临时表、执行 SQL、把结果集返回给前端，**不写任何真实表**；
     *  - `saveDiagramsData` 才落库：执行后取回临时表、按目标列序映射、数值列校验，
     *    再 BulkCopy 进 PATIENT_PROFILE 并删除该研究旧行（替换语义）。
     *  早前只用前者，SQL 返回 Operation Successful 与真实行，但表里一行都没多——这正是登记"写不进去"的根因。
     *
     *  源表契约：临时表名 = `#<SYSTEM_TABLE_NAME>`，而 SYSTEM_TABLE_NAME 由 GetValidString 生成，
     *  **会删掉下划线**（PT_PATIENTS → `#PTPATIENTS`）；临时表列名是 `DATA_1..DATA_n`（不是 xlsx 表头）。
     *  空串进 numeric 列会报 `Error converting nvarchar to numeric`，用 NULLIF 转 NULL。
     *  响应判据：仅 OperationSuccessful 算落库；后端失败时 syscode=10014 + message=ExecuteError+异常文本。 */
    saveDiagramsData(diagramsKey: string, sql: string): Promise<Json>;
    /** 执行目标数据 SQL 的**预览**（不落库）：物化临时表后执行并返回结果集。
     *  用途是核对 SQL 与源表契约是否正确；写登记请用 saveDiagramsData。 */
    executeDiagramsSql(diagramsKey: string, sql: string): Promise<Json>;
}
export {};
