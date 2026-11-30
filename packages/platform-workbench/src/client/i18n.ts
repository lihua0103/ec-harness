/** Workbench locale and time-zone preferences.
 *
 *  The shell copy is still authored in Chinese, but chrome labels now go through a small
 *  dictionary with an English fallback, and every recorded timestamp is rendered through one
 *  formatter with an explicit time zone. Business dates (date-only values) are never shifted by
 *  this formatter: it is used for stored instant strings only.
 *
 *  A missing translation returns the zh-CN text, never a key or an empty string, so a partially
 *  translated shell stays usable.
 */
import { useSyncExternalStore } from 'react';

export type Locale = 'zh-CN' | 'en-US';

export interface Preferences {
  locale: Locale;
  /** IANA zone used to render recorded instants; '' means the browser's own zone. */
  timeZone: string;
}

const STORAGE_KEY = 'ec-wb-preferences';
const DEFAULT_PREFERENCES: Preferences = { locale: 'zh-CN', timeZone: '' };

export const LOCALES: ReadonlyArray<{ id: Locale; label: string }> = [
  { id: 'zh-CN', label: '简体中文' },
  { id: 'en-US', label: 'English' },
];

/** The zones offered in settings: UTC plus the browser's zone (deduplicated). */
export function availableTimeZones(): string[] {
  const local = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return [...new Set(['', 'UTC', local].filter((zone) => zone !== undefined))];
}

const read = (): Preferences => {
  try {
    const raw = globalThis.localStorage?.getItem(STORAGE_KEY);
    if (!raw) return { ...DEFAULT_PREFERENCES };
    const parsed = JSON.parse(raw) as Partial<Preferences>;
    return {
      locale: parsed.locale === 'en-US' ? 'en-US' : 'zh-CN',
      timeZone: typeof parsed.timeZone === 'string' ? parsed.timeZone : '',
    };
  } catch {
    return { ...DEFAULT_PREFERENCES };
  }
};

let current: Preferences = read();
const listeners = new Set<() => void>();

export function getPreferences(): Preferences {
  return current;
}

export function subscribePreferences(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function setPreferences(patch: Partial<Preferences>): Preferences {
  current = {
    locale: patch.locale === 'en-US' ? 'en-US' : patch.locale === 'zh-CN' ? 'zh-CN' : current.locale,
    timeZone: patch.timeZone !== undefined ? patch.timeZone : current.timeZone,
  };
  try {
    globalThis.localStorage?.setItem(STORAGE_KEY, JSON.stringify(current));
  } catch {
    // A storage-restricted shell keeps the in-memory choice; no business data is stored here.
  }
  for (const listener of listeners) listener();
  return current;
}

/** Every chrome label the shell may render. Exported so a component can hold a copy KEY and
 *  translate it at render time (a language switch then re-renders the same notice). */
export type CopyKey =
  | 'events.title' | 'events.description' | 'events.incomplete' | 'events.partial' | 'events.complete'
  | 'restore.unavailable' | 'restore.transient' | 'restore.domain' | 'restore.archived' | 'restore.unbound'
  | 'nav.works' | 'nav.sessions' | 'nav.projects' | 'nav.apps' | 'nav.pending' | 'nav.settings'
  | 'side.expand' | 'side.collapse' | 'side.drawerLabel' | 'side.pendingBadge' | 'home.connDown'
  | 'action.refresh' | 'action.back' | 'action.open' | 'action.create' | 'action.next' | 'action.previous' | 'action.cancel'
  | 'action.openSession' | 'action.viewDetail' | 'action.stop' | 'action.enterChat' | 'action.archive'
  | 'review.title' | 'review.request' | 'review.approve' | 'review.reject'
  | 'label.lastUpdated' | 'label.language' | 'label.timeZone'
  | 'home.recent'
  | 'home.search'
  | 'home.clearSearch'
  | 'home.filter'
  | 'home.active'
  | 'home.archived'
  | 'home.allStates'
  | 'home.sort'
  | 'home.activity'
  | 'home.name'
  | 'home.byProject'
  | 'home.reset'
  | 'home.work'
  | 'home.app'
  | 'home.run'
  | 'home.actions'
  | 'home.more'
  | 'home.loading'
  | 'home.serverSort'
  | 'home.noMatches'
  | 'home.querying'
  | 'home.empty'
  | 'home.noActive'
  | 'home.end'
  | 'home.new'
  | 'home.newLabel'
  | 'home.recentOpened'
  | 'home.noRecent'
  | 'home.navLandmark'
  | 'home.projectFilter'
  | 'home.allProjects'
  | 'home.failure'
  | 'home.details'
  | 'home.noRun'
  | 'home.opening'
  | 'home.priority'
  | 'home.failedHint'
  | 'home.todoHint'
  | 'home.openTodo'
  | 'home.context'
  | 'home.noProjects'
  | 'home.todosUnavailable'
  | 'home.noTodos'
  | 'home.allTodos'
  | 'home.loadError'
  | 'home.limit'
  | 'home.partial'
  | 'home.shown'
  | 'home.loaded'
  | 'hint.creatingConversation'
  | 'session.viewTabs'
  | 'desk.index'
  | 'desk.filters'
  | 'desk.rowLabel'
  | 'desk.current'
  | 'desk.backToIndex'
  | 'desk.emptyTitle'
  | 'brief.project'
  | 'brief.application'
  | 'brief.enter'
  | 'brief.viewRuns'
  | 'brief.needsReview'
  | 'brief.recentRun'
  | 'brief.noRuns'
  | 'brief.noRunsHint'
  | 'brief.runsError'
  | 'brief.artifacts'
  | 'brief.artifactCount'
  | 'brief.noArtifacts'
  | 'brief.noRunArtifacts'
  | 'brief.artifactsError'
  | 'brief.download'
  | 'brief.downloadFailed'
  | 'brief.sealed'
  | 'brief.unsealed'
  | 'brief.genericFile'
  | 'brief.latestActivity'
  | 'brief.noEvents'
  | 'brief.noActivity'
  | 'brief.eventsError'
  | 'brief.pending'
  | 'brief.archived'
  | 'brief.showAll'
  | 'brief.collapse'
  | 'brief.generated'
  | 'brief.format.workbook'
  | 'brief.format.table'
  | 'brief.format.document'
  | 'brief.format.script'
  | 'brief.format.file'
  | 'action.retry'
  | 'desk.crumbDetail'
  | 'desk.crumbSession'
  | 'desk.searchGlobal'
  | 'desk.tools'
  | 'desk.menuRefresh'
  | 'desk.menuCompact'
  | 'desk.menuExpert'
  | 'desk.connected'
  | 'desk.brandSuffix'
  | 'rail.currentRun'
  | 'rail.pending'
  | 'rail.files'
  | 'rail.runs'
  | 'rail.launch'
  | 'rail.materials'
  | 'status.QUEUED' | 'status.STARTING' | 'status.RUNNING' | 'status.WAITING_FOR_USER'
  | 'status.FINALIZING' | 'status.CANCELLING' | 'status.SUCCEEDED' | 'status.FAILED'
  | 'status.CANCELLED' | 'status.UNKNOWN'
  | 'runSession.unavailableTitle' | 'runSession.missing' | 'runSession.unknown' | 'runSession.released' | 'runSession.unavailable'
  | 'runHistory.title' | 'runHistory.open' | 'runHistory.opening' | 'runHistory.unavailableHint' | 'runHistory.empty'
  | 'runHistory.sessionChat' | 'runHistory.sessionChatHint' | 'runHistory.runPrefix'
  | 'action.submitting' | 'action.requesting' | 'action.confirming' | 'action.archiving' | 'action.creatingConversation'
  | 'detail.collapse' | 'detail.expand' | 'pager.previous' | 'pager.next' | 'time.unknown'
  | 'collab.title' | 'collab.body'
  | 'settings.title' | 'settings.subtitle' | 'settings.identity' | 'settings.identityBadge'
  | 'settings.form' | 'settings.operator' | 'settings.isolation' | 'settings.dataAuth' | 'settings.audit' | 'settings.auditHint'
  | 'settings.modelCatalog' | 'settings.modelCatalogHint' | 'audit.title' | 'audit.unavailable';

const STATUS_KEYS: Record<string, CopyKey> = {
  QUEUED: 'status.QUEUED',
  STARTING: 'status.STARTING',
  RUNNING: 'status.RUNNING',
  WAITING_FOR_USER: 'status.WAITING_FOR_USER',
  FINALIZING: 'status.FINALIZING',
  CANCELLING: 'status.CANCELLING',
  SUCCEEDED: 'status.SUCCEEDED',
  FAILED: 'status.FAILED',
  CANCELLED: 'status.CANCELLED',
  UNKNOWN: 'status.UNKNOWN',
};

const COPY: Record<Locale, Partial<Record<CopyKey, string>>> = {
  'zh-CN': {
    "events.title": "运行事件历史",
    "events.description": "控制面持久化的状态转移；数量为已加载 / 总数，? 表示总数未知。",
    "events.incomplete": "读取失败；已显示记录可能不完整。",
    "events.partial": "仅显示部分历史，请加载更多。",
    "events.complete": "已加载核对时的全部历史。",
    "restore.unavailable": "上次打开的视图不可用；未重建内容，已清除失效坐标。",
    "restore.transient": "暂时无法恢复视图；已保留坐标，请刷新重试。",
    "restore.domain": "此工作缺少执行环境绑定，暂无法关联对话提交记录。",
    "restore.archived": "这项工作已归档；已打开只读详情，不会重建对话。",
    "restore.unbound": "这项工作尚未绑定专属对话；已打开详情页，可在此创建或绑定。",
    "runSession.unavailableTitle": "运行会话不可载入",
    "runSession.missing": "这次运行没有记录原生会话（可能不是原生运行，或结果未携带会话 id）。",
    "runSession.unknown": "当前宿主不识别该运行会话（它可能属于另一个 home，或已被删除）。",
    "runSession.released": "该运行会话的引用已释放，无法在当前视图挂载。",
    "runSession.unavailable": "运行会话暂时不可载入。",
    "runHistory.title": "运行历史",
    "runHistory.open": "打开运行",
    "runHistory.opening": "正在打开该运行的原生会话…",
    "runHistory.unavailableHint": "该运行的记录仍在右侧卡片中。",
    "runHistory.empty": "此工作还没有执行记录。",
    "runHistory.sessionChat": "会话对话",
    "runHistory.sessionChatHint": "绑定会话的实时问答",
    "runHistory.runPrefix": "运行",
    "action.submitting": "提交中…",
    "action.requesting": "请求中…",
    "action.confirming": "确认中…",
    "action.archiving": "归档中…",
    "action.creatingConversation": "正在创建对话…",
    "detail.collapse": "收起详情",
    "detail.expand": "详情",
    "pager.previous": "上一页",
    "pager.next": "下一页",
    "time.unknown": "时间未记录",
    "collab.title": "协作",
    "collab.body": "单操作者部署；协作能力尚未启用。",
    "settings.title": "平台设置",
    "settings.subtitle": "执行模型、平台连接与运行状态。业务平台独立维护，执行引擎通过版本化适配层接入。",
    "settings.identity": "身份与部署",
    "settings.identityBadge": "单操作者部署",
    "settings.form": "部署形态",
    "settings.operator": "操作者",
    "settings.isolation": "隔离",
    "settings.dataAuth": "数据授权",
    "settings.audit": "审计",
    "settings.auditHint": "所有操作记入审计链，可导出核对；审计辅助追溯，不是电子签名。",
    "settings.modelCatalog": "模型目录",
    "settings.modelCatalogHint": "目录只列出经部署登记并接入的模型；选择随运行冻结，切换不会改写已有记录。",
    "audit.title": "查看审计",
    "audit.unavailable": "审计未接入",
    'home.recent': "最近工作",
    'home.search': "按标题搜索工作",
    'home.clearSearch': "清除搜索",
    'home.filter': "按状态筛选",
    'home.active': "进行中",
    'home.archived': "已归档",
    'home.allStates': "全部状态",
    'home.sort': "排序方式",
    'home.activity': "最近活动",
    'home.name': "工作名称",
    'home.byProject': "按项目",
    'home.reset': "重置工作筛选",
    'home.work': "工作",
    'home.app': "专业应用",
    'home.run': "最近已知运行",
    'home.actions': "操作",
    'home.more': "加载更多",
    'home.loading': "正在加载…",
    'home.serverSort': "结果按最近活动排序",
    'home.noMatches': "没有匹配的工作。换个关键词，或放宽筛选。",
    'home.querying': "正在读取工作…",
    'home.empty': "还没有工作。新建一项即可开始。",
    'home.noActive': "没有进行中的工作。",
    'home.end': "没有更多结果",
    'home.new': "＋ 新建工作",
    'home.newLabel': "新建工作",
    'home.recentOpened': "最近打开",
    'home.noRecent': "还没有工作记录。新建工作后，最近打开会出现在这里。",
    'home.navLandmark': "企业导航",
    'home.projectFilter': "按项目筛选",
    'home.allProjects': "所有项目",
    'home.failure': "查看失败",
    'home.details': "详情",
    'home.noRun': "暂无运行状态",
    'home.opening': "正在打开工作…",
    'home.priority': "优先处理",
    'home.failedHint': "打开工作，查看最近已知运行的失败详情。",
    'home.todoHint': "这项工作有一条待你处理的事项。",
    'home.openTodo': "查看待办",
    'home.context': "项目与待办",
    'home.noProjects': "尚未创建项目。",
    'home.todosUnavailable': "暂未获取待办。",
    'home.noTodos': "没有待你处理的事项。",
    'home.allTodos': "查看全部待办",
    'home.loadError': "无法读取工作列表",
    'home.limit': "已达到加载上限，请缩小搜索范围",
    'home.partial': "已加载的工作中没有匹配项",
    'home.shown': "显示",
    'home.loaded': "已加载",
    'nav.works': '我的工作',
    'nav.sessions': '历史会话',
    'nav.projects': '项目空间',
    'nav.apps': '应用中心',
    'nav.pending': '待我处理',
    'nav.settings': '平台设置',
    'side.expand': '展开导航',
    'side.collapse': '收起导航',
    'side.drawerLabel': '企业导航',
    'side.pendingBadge': '待我处理 {count} 项',
    'home.connDown': '平台未连接',
    'action.refresh': '刷新',
    'action.back': '返回',
    'action.open': '打开',
    'action.create': '创建工作',
    'action.next': '下一步',
    'action.previous': '上一步',
    'action.cancel': '取消',
    'action.openSession': '打开会话',
    'session.viewTabs': '会话视图',
    'action.viewDetail': '查看工作详情',
    'action.stop': '请求停止',
    'action.enterChat': '进入对话',
    'action.archive': '归档工作',
    'action.retry': '重试',
    'brief.generated': '{time} 生成',
    'brief.format.workbook': '工作簿',
    'brief.format.table': '表格',
    'brief.format.document': '文档',
    'brief.format.script': '脚本',
    'brief.format.file': '文件',
    'desk.crumbDetail': '工作详情',
    'desk.crumbSession': '工作会话',
    'desk.searchGlobal': '全局搜索',
    'desk.tools': '工具菜单',
    'desk.menuRefresh': '刷新平台数据',
    'desk.menuCompact': '紧凑布局',
    'desk.menuExpert': '专家诊断',
    'desk.connected': '平台已连接',
    'desk.brandSuffix': '工作台',
    'review.title': '业务复核',
    'review.request': '发起复核',
    'review.approve': '复核通过',
    'review.reject': '驳回',
    'status.QUEUED': '已排队',
    'status.STARTING': '正在启动',
    'status.RUNNING': '运行中',
    'status.WAITING_FOR_USER': '等待答复',
    'status.FINALIZING': '正在结算',
    'status.CANCELLING': '正在停止',
    'status.SUCCEEDED': '已完成',
    'status.FAILED': '失败',
    'status.CANCELLED': '已取消',
    'status.UNKNOWN': '结果未知',
    'label.lastUpdated': '最后更新',
    'label.language': '界面语言',
    'label.timeZone': '时区',
    'hint.creatingConversation': '正在为本工作创建专属对话…',
    'desk.index': '工作索引',
    'desk.filters': '筛选',
    'desk.rowLabel': '查看「{title}」的工作摘要',
    'desk.current': '当前对话',
    'desk.backToIndex': '返回工作索引',
    'desk.emptyTitle': '还没有选择工作',
    'brief.project': '项目',
    'brief.application': '专业应用',
    'brief.enter': '进入工作会话',
    'brief.viewRuns': '查看运行记录',
    'brief.needsReview': '待复核',
    'brief.recentRun': '最近一次运行',
    'brief.noRuns': '这项工作还没有运行记录。',
    'brief.noRunsHint': '普通对话没有登记文件是正常情况。',
    'brief.runsError': '无法定位运行记录',
    'brief.artifacts': '工作底稿',
    'brief.artifactCount': '{count} 个文件',
    'brief.noArtifacts': '本次运行未登记文件。',
    'brief.noRunArtifacts': '还没有可定位的运行；普通对话没有登记文件是正常情况。',
    'brief.artifactsError': '无法读取成果',
    'brief.download': '下载文件',
    'brief.downloadFailed': '下载失败',
    'brief.sealed': '已封存',
    'brief.unsealed': '待封存',
    'brief.genericFile': '文件',
    'brief.latestActivity': '最新活动',
    'brief.noEvents': '该运行还没有记录事件。',
    'brief.noActivity': '有运行记录后，这里会显示最新活动。',
    'brief.eventsError': '无法读取活动',
    'brief.pending': '待你处理',
    'brief.archived': '这项工作已归档；记录与成果仍可查看。',
    'brief.showAll': '查看全部 {count} 项',
    'brief.collapse': '收起',
    'rail.currentRun': '当前运行',
    'rail.pending': '待处理',
    'rail.files': '文件成果',
    'rail.runs': '运行记录',
    'rail.launch': '发起执行',
    'rail.materials': '工作资料',
  },
  'en-US': {
    "events.title": "Run event history",
    "events.description": "Durable control-plane transitions. Loaded / total; ? means the total is unknown.",
    "events.incomplete": "Read failed; displayed records may be incomplete.",
    "events.partial": "Partial history. Load more to continue.",
    "events.complete": "All history at the verification point is loaded.",
    "restore.unavailable": "The saved view is unavailable. Nothing was recreated; the invalid coordinate was cleared.",
    "restore.transient": "The view could not be restored temporarily. Its coordinate is retained; refresh to retry.",
    "restore.domain": "This work has no execution-domain binding; conversation submissions cannot be associated.",
    "restore.archived": "This work is archived; its read-only details were opened and no conversation was rebuilt.",
    "restore.unbound": "This work has no dedicated conversation yet; its details were opened so you can create or bind one.",
    "runSession.unavailableTitle": "Run session unavailable",
    "runSession.missing": "This run recorded no native session (it may not be a native run, or the result carried no session id).",
    "runSession.unknown": "The host does not recognize this run session (it may belong to another home, or was deleted).",
    "runSession.released": "The run session reference was already released and cannot be mounted in the current view.",
    "runSession.unavailable": "The run session is temporarily unavailable.",
    "runHistory.title": "Run history",
    "runHistory.open": "Open run",
    "runHistory.opening": "Opening the run's native session…",
    "runHistory.unavailableHint": "The run's records remain in the card on the right.",
    "runHistory.empty": "This work has no runs yet.",
    "runHistory.sessionChat": "Session chat",
    "runHistory.sessionChatHint": "Live Q&A bound to the session",
    "runHistory.runPrefix": "Run",
    "action.submitting": "Submitting…",
    "action.requesting": "Requesting…",
    "action.confirming": "Confirming…",
    "action.archiving": "Archiving…",
    "action.creatingConversation": "Creating conversation…",
    "detail.collapse": "Collapse details",
    "detail.expand": "Details",
    "pager.previous": "Previous",
    "pager.next": "Next",
    "time.unknown": "Time not recorded",
    "collab.title": "Collaboration",
    "collab.body": "Single-operator deployment; collaboration is not enabled.",
    "settings.title": "Platform settings",
    "settings.subtitle": "Execution model, platform connection and runtime status. Business platforms are maintained independently; the engine connects through a versioned adapter.",
    "settings.identity": "Identity & deployment",
    "settings.identityBadge": "Single-operator deployment",
    "settings.form": "Deployment form",
    "settings.operator": "Operator",
    "settings.isolation": "Isolation",
    "settings.dataAuth": "Data authorization",
    "settings.audit": "Audit",
    "settings.auditHint": "All operations are recorded in the audit chain and can be exported; audit aids traceability and is not an electronic signature.",
    "settings.modelCatalog": "Model catalog",
    "settings.modelCatalogHint": "The catalog lists only models registered and connected by the deployment; the selection is frozen per run and switching does not rewrite existing records.",
    "audit.title": "View audit",
    "audit.unavailable": "Audit not connected",
    'home.recent': "Recent work",
    'home.search': "Search work titles",
    'home.clearSearch': "Clear search",
    'home.filter': "Filter by status",
    'home.active': "Active",
    'home.archived': "Archived",
    'home.allStates': "All statuses",
    'home.sort': "Sort work",
    'home.activity': "Last activity",
    'home.name': "Work name",
    'home.byProject': "By project",
    'home.reset': "Reset work filters",
    'home.work': "Work",
    'home.app': "Application",
    'home.run': "Latest known run",
    'home.actions': "Actions",
    'home.more': "Load more",
    'home.loading': "Loading…",
    'home.serverSort': "Results are sorted by recent activity",
    'home.noMatches': "No matching work. Change your search or filters.",
    'home.querying': "Loading work…",
    'home.empty': "No work yet. Create work to get started.",
    'home.noActive': "No active work.",
    'home.end': "No more results",
    'home.new': "+ New work",
    'home.newLabel': "New work",
    'home.recentOpened': "Recently opened",
    'home.noRecent': "No work yet. Create work and it will show up here.",
    'home.navLandmark': "Enterprise navigation",
    'home.projectFilter': "Filter by project",
    'home.allProjects': "All projects",
    'home.failure': "View failure",
    'home.details': "Details",
    'home.noRun': "No run status available",
    'home.opening': "Opening work…",
    'home.priority': "Priority work",
    'home.failedHint': "Open this work to see details of its latest known failed run.",
    'home.todoHint': "This work has an item that needs your attention.",
    'home.openTodo': "View to-do",
    'home.context': "Projects and to-dos",
    'home.noProjects': "No projects yet.",
    'home.todosUnavailable': "To-dos are unavailable.",
    'home.noTodos': "Nothing needs your attention.",
    'home.allTodos': "View all to-dos",
    'home.loadError': "Could not load work",
    'home.limit': "Load limit reached. Narrow your search.",
    'home.partial': "No match in loaded work",
    'home.shown': "Shown",
    'home.loaded': "Loaded",
    'nav.works': 'My work',
    'nav.sessions': 'Conversations',
    'nav.projects': 'Projects',
    'nav.apps': 'Applications',
    'nav.pending': 'Needs me',
    'nav.settings': 'Settings',
    'side.expand': 'Expand navigation',
    'side.collapse': 'Collapse navigation',
    'side.drawerLabel': 'Enterprise navigation',
    'side.pendingBadge': 'Needs you: {count}',
    'home.connDown': 'Platform offline',
    'action.refresh': 'Refresh',
    'action.back': 'Back',
    'action.open': 'Open',
    'action.create': 'Create work',
    'action.next': 'Next',
    'action.previous': 'Previous',
    'action.cancel': 'Cancel',
    'action.openSession': 'Open conversation',
    'session.viewTabs': 'Conversation views',
    'action.viewDetail': 'Work details',
    'action.stop': 'Request stop',
    'action.enterChat': 'Open conversation',
    'action.archive': 'Archive work',
    'action.retry': 'Retry',
    'brief.generated': 'Generated {time}',
    'brief.format.workbook': 'Workbook',
    'brief.format.table': 'Table',
    'brief.format.document': 'Document',
    'brief.format.script': 'Script',
    'brief.format.file': 'File',
    'desk.crumbDetail': 'Work details',
    'desk.crumbSession': 'Work conversation',
    'desk.searchGlobal': 'Global search',
    'desk.tools': 'Tools menu',
    'desk.menuRefresh': 'Refresh platform data',
    'desk.menuCompact': 'Compact layout',
    'desk.menuExpert': 'Expert diagnostics',
    'desk.connected': 'Platform connected',
    'desk.brandSuffix': 'Workspace',
    'review.title': 'Business review',
    'review.request': 'Request review',
    'review.approve': 'Approve',
    'review.reject': 'Reject',
    'status.QUEUED': 'Queued',
    'status.STARTING': 'Starting',
    'status.RUNNING': 'Running',
    'status.WAITING_FOR_USER': 'Waiting for answer',
    'status.FINALIZING': 'Finalizing',
    'status.CANCELLING': 'Stopping',
    'status.SUCCEEDED': 'Succeeded',
    'status.FAILED': 'Failed',
    'status.CANCELLED': 'Cancelled',
    'status.UNKNOWN': 'Unknown',
    'label.lastUpdated': 'Last updated',
    'label.language': 'Language',
    'label.timeZone': 'Time zone',
    'hint.creatingConversation': 'Creating a dedicated conversation for this work…',
    'desk.index': 'Work index',
    'desk.filters': 'Filters',
    'desk.rowLabel': 'View the summary of "{title}"',
    'desk.current': 'Current conversation',
    'desk.backToIndex': 'Back to the work index',
    'desk.emptyTitle': 'No work selected',
    'brief.project': 'Project',
    'brief.application': 'Application',
    'brief.enter': 'Enter the work conversation',
    'brief.viewRuns': 'View run records',
    'brief.needsReview': 'Review pending',
    'brief.recentRun': 'Most recent run',
    'brief.noRuns': 'This work has no run record yet.',
    'brief.noRunsHint': 'A plain conversation registers no files.',
    'brief.runsError': 'Could not locate a run record',
    'brief.artifacts': 'Work files',
    'brief.artifactCount': '{count} files',
    'brief.noArtifacts': 'This run registered no files.',
    'brief.noRunArtifacts': 'No run to locate yet; a plain conversation registers no files.',
    'brief.artifactsError': 'Could not read the files',
    'brief.download': 'Download file',
    'brief.downloadFailed': 'Download failed',
    'brief.sealed': 'Sealed',
    'brief.unsealed': 'Not sealed',
    'brief.genericFile': 'File',
    'brief.latestActivity': 'Latest activity',
    'brief.noEvents': 'This run has no recorded events.',
    'brief.noActivity': 'Activity will appear here once this work has a run.',
    'brief.eventsError': 'Could not read the activity',
    'brief.pending': 'Needs your attention',
    'brief.archived': 'This work is archived; its records and files stay viewable.',
    'brief.showAll': 'Show all {count}',
    'brief.collapse': 'Collapse',
    'rail.currentRun': 'Current run',
    'rail.pending': 'Needs attention',
    'rail.files': 'Files',
    'rail.runs': 'Run records',
    'rail.launch': 'Start a run',
    'rail.materials': 'Work materials',
  },
};

/** Keys authored in the zh-CN copy; the English table must cover every one of them. */
export function translationKeys(): string[] {
  return Object.keys(COPY['zh-CN']);
}

/** Translate one chrome label; an untranslated key falls back to the zh-CN copy, then the key. */
export function t(key: CopyKey, locale: Locale = current.locale): string {
  return COPY[locale][key] ?? COPY['zh-CN'][key] ?? key;
}

export function navLabel(view: string, locale: Locale = current.locale): string {
  const key = `nav.${view}` as CopyKey;
  return t(key, locale);
}

/** Localized run state; an unknown enum value renders as itself, never as a fake success. */
export function runStateText(state: unknown, locale: Locale = current.locale): string {
  const key = typeof state === 'string' ? STATUS_KEYS[state] : undefined;
  return key ? t(key, locale) : typeof state === 'string' && state ? state : '—';
}

/** Render a recorded instant with the chosen zone; date-only business values never pass here. */
export function formatDateTime(value: unknown, preferences: Preferences = current, fallback = '时间未记录'): string {
  if (typeof value !== 'string' || !value) return fallback;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return fallback;
  try {
    return new Intl.DateTimeFormat(preferences.locale, {
      dateStyle: 'medium',
      timeStyle: 'medium',
      ...(preferences.timeZone ? { timeZone: preferences.timeZone } : {}),
    }).format(date);
  } catch {
    return date.toISOString();
  }
}

export function formatDate(value: number, preferences: Preferences = current): string {
  try {
    return new Intl.DateTimeFormat(preferences.locale, {
      weekday: 'long',
      month: 'long',
      day: 'numeric',
      ...(preferences.timeZone ? { timeZone: preferences.timeZone } : {}),
    }).format(new Date(value));
  } catch {
    return new Date(value).toDateString();
  }
}

/** React binding for the preference store: every `sidebar`/`main` slot occupant renders the
 *  same locale source, so a language switch re-renders both slots together. */
export function usePreferences(): Preferences {
  return useSyncExternalStore(subscribePreferences, getPreferences);
}