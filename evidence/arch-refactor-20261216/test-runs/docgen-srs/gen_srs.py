# -*- coding: utf-8 -*-
"""生成《DSH 临床智能体平台 软件需求规格说明书（SRS，定稿）V1.0》。

数据来源（只读）：
  docs/DSH-AGENT-PLATFORM-REQUIREMENTS-20261208.md   既有 185 条需求（22 个前缀）
  docs/DSH-PLATFORM-COMPLETE-REQUIREMENTS-20261216.md 本轮架构重构新增 9 域 57 条
只取需求内容；状态列、审计标签、实现锚点、证据路径、会话 ID 一律不写入。
"""
import os
import re
import sys

from docx import Document
from docx.shared import Pt, RGBColor, Emu
from docx.enum.text import WD_ALIGN_PARAGRAPH
from docx.enum.table import (WD_ROW_HEIGHT_RULE, WD_ALIGN_VERTICAL,
                             WD_TABLE_ALIGNMENT)
from docx.enum.section import WD_SECTION_START
from docx.oxml.ns import qn
from docx.oxml import OxmlElement

ROOT = r"D:\project\company\ec-clinical-dsh"
SRC_LEGACY = os.path.join(ROOT, "docs", "DSH-AGENT-PLATFORM-REQUIREMENTS-20261208.md")
SRC_NEW = os.path.join(ROOT, "docs", "DSH-PLATFORM-COMPLETE-REQUIREMENTS-20261216.md")
OUT = os.path.join(ROOT, "docs", "DSH临床智能体平台-软件需求规格说明书-定稿-V1.0-20261216.docx")

TW = 635  # 1 twip = 635 EMU
PRIMARY = "1A5276"
ACCENT = "2E86C1"
HEADER_BG = "2E86C1"
SURFACE = "EDF3F8"
COVER_BG = "F5F8FC"
INNER_LINE = "D0DDE8"
BODY_W = 8788  # 正文可用宽度（twips）

LEGACY_PREFIXES = ["PLT", "AUT", "ROL", "SCN", "ORC", "QCP", "IDN", "PRJ", "REL",
                   "RUN", "ISO", "DLV", "KNW", "TRN", "WB", "MDL", "OPS", "I18",
                   "STG", "ENG", "FAL", "NFR"]
NEW_PREFIXES = ["OWN", "TAD", "CMD", "WDR", "RCL", "FBR", "LOP", "ACC", "OBS"]
ID_RE = re.compile(r"^[A-Z][A-Z0-9]{1,2}-\d{2}$")

# 括号内出现这些关键词即视为审计/状态性注记，整段括号删除
STATUS_KW = ["未实现", "已实现", "待核实", "未核实", "未做", "已定", "已决定",
             "现为", "已有", "现有", "现行", "现只", "未成文", "未关闭", "原待评审",
             "未立项", "本书", "现状", "架构 §", "架构文档", "ADR-", "DEV-D",
             "REG-", "DVP-", "KT-", "K-0", "K-1", "G0", "BLOCKED", "承接",
             "差距", "未复核", "沿用", "另立验收", "实测后", "经真实运行",
             "须平台负责人授权", "随存储迁移"]

NEW_DOMAINS = [
    ("OWN", "运行所有权",
     "本域确立隔离 PostgreSQL 实例运行所有权的保险丝式治理：锁被占即拒绝、身份不明即保留现场、"
     "停止确认后才回收、预算超限即中止、异常由独立监督接管。"),
    ("TAD", "测试准入",
     "所有 PostgreSQL 连接须经连接层围栏进入本轮隔离目标；派生库从统一模板克隆且命名稳定；"
     "普通测试零逐例建库；知识包测试统一准入；生产代码不反向依赖测试目录。"),
    ("CMD", "持久任务协议",
     "持久任务协议作用于控制面命令队列：意图防重、异摘要冲突拒绝、效果不明回 UNKNOWN、按实体串行、"
     "业务写入与 outbox 同事务、围栏确认到达副作用目标、租户事务注入、重启不重放。"),
    ("WDR", "发布撤回",
     "撤回水位按租户三元组精确持久存储，对账候选持久化、只补记不删除，撤回与交付互锁，跨租户不串。"),
    ("RCL", "用户召回",
     "召回请求持久化且幂等，影响面按授权范围过滤，队列可靠消费；消费只产出审计、影响清单发现与待办，"
     "不改历史 Run 与既有交付事实。"),
    ("FBR", "知识反馈撤销",
     "知识反馈账本达到阈值自动撤销是一条独立通道，与发布撤回、用户召回相互独立、不混用。"),
    ("LOP", "四插件闭环",
     "以真实脱敏项目执行端到端九步编排（环境、选应用、暂存、R1、差异、沉淀、激活、R2、检索引用），"
     "覆盖 dm-dvp、dm-listing、dm-participants、dm-viz 四个业务插件。"),
    ("ACC", "真实验收",
     "控制面真实运行场景（重启恢复、中途取消、终态再发起、并发约束、产物/发现/事件接口）逐条留证；"
     "规模与容量、真实 UI 与全量门禁作为单列验收事项。"),
    ("OBS", "可观测与运行配置",
     "运行失败与状态不明的原因可查，无进展上限可配置，模型网关重派原因可追溯，"
     "开发替身的隔离豁免显式标记并留痕。"),
]

NFR_CATS = [
    ("性能与响应时效", ["NFR-01", "NFR-02"]),
    ("可靠性与数据一致性", ["NFR-03", "NFR-04"]),
    ("安全性与权限控制", ["NFR-05", "NFR-12"]),
    ("成本与资源效率", ["NFR-08", "NFR-13"]),
    ("可观测性与可维护性", ["NFR-06", "NFR-07", "NFR-09", "NFR-11"]),
    ("国际化与易用性", ["NFR-10"]),
]


# ---------------------------------------------------------------- 清洗
def clean(s):
    if not s:
        return ""
    s = s.strip()
    repl_count = {"n": 0}

    def repl(m):
        inner = m.group(1)
        if any(k in inner for k in STATUS_KW) or re.search(r"第\s*\d+\s*章", inner):
            repl_count["n"] += 1
            return ""
        return m.group(0)

    prev = None
    while prev != s:
        prev = s
        s = re.sub(r"（([^（）]*)）", repl, s)
        s = re.sub(r"\(([^()]*)\)", repl, s)
    s = re.sub(r"\s{2,}", " ", s)
    s = re.sub(r"\s+([；;，、。：])", r"\1", s)
    s = s.strip().strip("；;，、").strip()
    s = s.replace("未做的部分", "尚未执行的部分")
    s = s.replace("绑定不阻塞", "绑定不阻断").replace("同步阻塞", "同步等待")
    return s


def split_name_desc(text):
    m = re.match(r"^(.{2,24}?)[：:](.+)$", text)
    if m:
        return m.group(1).strip(), m.group(2).strip()
    m = re.match(r"^(.{4,24}?)[，,；;](.+)$", text)
    if m:
        return m.group(1).strip(), text
    if len(text) > 20:
        return text[:20], text
    return text, text


# ---------------------------------------------------------------- 解析
def parse_legacy(path):
    reqs = {}
    ch3_order = []
    domain_titles = {}
    cur = None
    with open(path, encoding="utf-8") as f:
        for line in f:
            line = line.rstrip("\n")
            m = re.match(r"^###\s+3\.(\d+)\s+(.+?)（([A-Z0-9]+)）", line)
            if m:
                pre = m.group(3)
                ch3_order.append(pre)
                domain_titles[pre] = m.group(2).strip()
                cur = pre
                continue
            if line.startswith("## 2."):
                cur = "PLT"
                continue
            if line.startswith("## 4."):
                cur = "NFR"
                continue
            if line.startswith("## ") and cur in ("PLT", "NFR"):
                cur = None
            if not line.startswith("|"):
                continue
            cells = [c.strip() for c in line.strip().strip("|").split("|")]
            if len(cells) < 4 or not ID_RE.match(cells[0]):
                continue
            pre = cells[0].split("-")[0]
            if pre not in LEGACY_PREFIXES or cells[0] in reqs:
                continue
            rid = cells[0]
            if pre == "NFR" and len(cells) >= 6:
                reqs[rid] = dict(id=rid, text=clean(cells[1]), metric=clean(cells[2]),
                                 prio=clean(cells[3]), accept="", prefix="NFR")
            elif len(cells) >= 6:
                reqs[rid] = dict(id=rid, text=clean(cells[1]), metric="",
                                 prio=clean(cells[2]), accept=clean(cells[5]), prefix=pre)
            elif len(cells) == 5:
                reqs[rid] = dict(id=rid, text=clean(cells[1]), metric="",
                                 prio=clean(cells[2]), accept=clean(cells[4]), prefix=pre)
            else:
                reqs[rid] = dict(id=rid, text=clean(cells[1]), metric="",
                                 prio=clean(cells[2]), accept="", prefix=pre)
    return reqs, ch3_order, domain_titles


def parse_new(path):
    reqs = {}
    with open(path, encoding="utf-8") as f:
        for line in f:
            line = line.rstrip("\n")
            if not line.startswith("|"):
                continue
            cells = [c.strip() for c in line.strip().strip("|").split("|")]
            if len(cells) < 4 or not ID_RE.match(cells[0]):
                continue
            pre = cells[0].split("-")[0]
            if pre not in NEW_PREFIXES or cells[0] in reqs:
                continue
            reqs[cells[0]] = dict(id=cells[0], text=clean(cells[1]), metric="",
                                  prio="", accept=clean(cells[2]), prefix=pre)
    return reqs


legacy, ch3_order, domain_titles = parse_legacy(SRC_LEGACY)
newreqs = parse_new(SRC_NEW)

allreqs = dict(legacy)
allreqs.update(newreqs)

exp_legacy = {"PLT": 10, "AUT": 10, "ROL": 9, "SCN": 9, "ORC": 12, "QCP": 7,
              "IDN": 6, "PRJ": 10, "REL": 5, "RUN": 7, "ISO": 3, "DLV": 8,
              "KNW": 18, "TRN": 5, "WB": 10, "MDL": 2, "OPS": 5, "I18": 2,
              "STG": 12, "ENG": 8, "FAL": 14, "NFR": 13}
exp_new = {"OWN": 8, "TAD": 6, "CMD": 11, "WDR": 5, "RCL": 6, "FBR": 1,
           "LOP": 6, "ACC": 10, "OBS": 4}
for pre, n in exp_legacy.items():
    got = sum(1 for r in legacy.values() if r["prefix"] == pre)
    if got != n:
        print("LEGACY COUNT MISMATCH %s: got %d expect %d" % (pre, got, n))
        sys.exit(1)
for pre, n in exp_new.items():
    got = sum(1 for r in newreqs.values() if r["prefix"] == pre)
    if got != n:
        print("NEW COUNT MISMATCH %s: got %d expect %d" % (pre, got, n))
        sys.exit(1)
assert len(legacy) == 185 and len(newreqs) == 57, (len(legacy), len(newreqs))
prefix_order = ["PLT"] + ch3_order + ["NFR"] + NEW_PREFIXES
domain_name = dict(domain_titles)
domain_name["PLT"] = "平台级需求"
domain_name["NFR"] = "非功能需求"
for pre, name, _intro in NEW_DOMAINS:
    domain_name[pre] = name


# ---------------------------------------------------------------- 样式与底层助手
def fmt_run(run, size=12, bold=False, color=None, italic=False,
            ea="SimSun", ascii_f="Times New Roman"):
    run.font.size = Pt(size)
    run.font.bold = bold
    run.font.italic = italic
    run.font.name = ascii_f
    rpr = run._element.get_or_add_rPr()
    rf = rpr.get_or_add_rFonts()
    rf.set(qn("w:eastAsia"), ea)
    if color:
        run.font.color.rgb = RGBColor.from_string(color)
    return run


def set_first_line_chars(p, chars=200):
    ppr = p._p.get_or_add_pPr()
    ind = ppr.find(qn("w:ind"))
    if ind is None:
        ind = OxmlElement("w:ind")
        ppr.append(ind)
    ind.set(qn("w:firstLineChars"), str(chars))


def add_para(container, text, size=12, bold=False, color=None, italic=False,
             align=WD_ALIGN_PARAGRAPH.JUSTIFY, indent=True, ea="SimSun",
             space_before=None, space_after=None, page_break=False, style=None):
    p = container.add_paragraph()
    if style:
        p.style = container.part.document.styles[style] if False else style
    if page_break:
        p.paragraph_format.page_break_before = True
    if align is not None:
        p.alignment = align
    pf = p.paragraph_format
    if space_before is not None:
        pf.space_before = Pt(space_before)
    if space_after is not None:
        pf.space_after = Pt(space_after)
    if indent and text:
        pf.first_line_indent = Pt(size * 2)
        set_first_line_chars(p, 200)
    if text:
        fmt_run(p.add_run(text), size=size, bold=bold, color=color, italic=italic, ea=ea)
    return p


def heading(doc, text, level=1, page_break=False):
    p = doc.add_paragraph(style="Heading %d" % level)
    if page_break:
        p.paragraph_format.page_break_before = True
    p.alignment = WD_ALIGN_PARAGRAPH.CENTER if level == 1 else WD_ALIGN_PARAGRAPH.LEFT
    fmt_run(p.add_run(text), size={1: 16, 2: 14, 3: 12}[level], bold=True,
            color=PRIMARY, ea="SimHei")
    return p


def shade_cell(cell, fill):
    tcpr = cell._tc.get_or_add_tcPr()
    shd = OxmlElement("w:shd")
    shd.set(qn("w:val"), "clear")
    shd.set(qn("w:color"), "auto")
    shd.set(qn("w:fill"), fill)
    tcpr.append(shd)


def set_table_frame(table, widths):
    tbl = table._tbl
    tblpr = tbl.tblPr
    w = tblpr.find(qn("w:tblW"))
    if w is None:
        w = OxmlElement("w:tblW")
        tblpr.append(w)
    w.set(qn("w:w"), "5000")
    w.set(qn("w:type"), "pct")
    lay = OxmlElement("w:tblLayout")
    lay.set(qn("w:type"), "fixed")
    tblpr.append(lay)
    borders = OxmlElement("w:tblBorders")
    for tag in ("top", "left", "bottom", "right", "insideH", "insideV"):
        e = OxmlElement("w:" + tag)
        e.set(qn("w:val"), "single")
        e.set(qn("w:sz"), "4")
        e.set(qn("w:space"), "0")
        e.set(qn("w:color"), INNER_LINE)
        borders.append(e)
    tblpr.append(borders)
    mar = OxmlElement("w:tblCellMar")
    for tag, val in (("top", 40), ("left", 100), ("bottom", 40), ("right", 100)):
        e = OxmlElement("w:" + tag)
        e.set(qn("w:w"), str(val))
        e.set(qn("w:type"), "dxa")
        mar.append(e)
    tblpr.append(mar)
    grid = tbl.find(qn("w:tblGrid"))
    for gc, wd in zip(grid.findall(qn("w:gridCol")), widths):
        gc.set(qn("w:w"), str(wd))


def set_row_flags(row, header=False):
    trpr = row._tr.get_or_add_trPr()
    cs = OxmlElement("w:cantSplit")
    trpr.append(cs)
    if header:
        th = OxmlElement("w:tblHeader")
        trpr.append(th)


def cell_text(cell, text, size=9, bold=False, color=None, align=WD_ALIGN_PARAGRAPH.LEFT,
              ea="SimSun"):
    p = cell.paragraphs[0]
    p.alignment = align
    p.paragraph_format.space_after = Pt(0)
    if text:
        fmt_run(p.add_run(text), size=size, bold=bold, color=color, ea=ea)
    return p


CENTER = WD_ALIGN_PARAGRAPH.CENTER
LEFT = WD_ALIGN_PARAGRAPH.LEFT


def make_table(doc, headers, widths, rows, center_cols=(), font_size=9):
    t = doc.add_table(rows=len(rows) + 1, cols=len(headers))
    t.alignment = WD_TABLE_ALIGNMENT.CENTER
    t.autofit = False
    set_table_frame(t, widths)
    for j, h in enumerate(headers):
        c = t.cell(0, j)
        c.width = Emu(widths[j] * TW)
        shade_cell(c, HEADER_BG)
        c.vertical_alignment = WD_ALIGN_VERTICAL.CENTER
        cell_text(c, h, size=font_size, bold=True, color="FFFFFF",
                  align=CENTER, ea="SimHei")
    set_row_flags(t.rows[0], header=True)
    for i, row in enumerate(rows, start=1):
        set_row_flags(t.rows[i])
        for j, val in enumerate(row):
            c = t.cell(i, j)
            c.width = Emu(widths[j] * TW)
            c.vertical_alignment = WD_ALIGN_VERTICAL.TOP
            al = CENTER if j in center_cols else LEFT
            cell_text(c, str(val), size=font_size, align=al)
    return t


def add_page_field(p, fmt):
    fld = OxmlElement("w:fldSimple")
    fld.set(qn("w:instr"), " PAGE \\* %s \\* MERGEFORMAT " % fmt)
    r = OxmlElement("w:r")
    rpr = OxmlElement("w:rPr")
    sz = OxmlElement("w:sz")
    sz.set(qn("w:val"), "18")
    rpr.append(sz)
    rf = OxmlElement("w:rFonts")
    rf.set(qn("w:ascii"), "Times New Roman")
    rf.set(qn("w:hAnsi"), "Times New Roman")
    rpr.append(rf)
    r.append(rpr)
    t = OxmlElement("w:t")
    t.text = "1"
    r.append(t)
    fld.append(r)
    p._p.append(fld)


def set_pgnum(section, fmt, start):
    sectpr = section._sectPr
    pg = sectpr.find(qn("w:pgNumType"))
    if pg is None:
        pg = OxmlElement("w:pgNumType")
        sectpr.append(pg)
    pg.set(qn("w:fmt"), fmt)
    pg.set(qn("w:start"), str(start))


def set_page_size(section, w=11906, h=16838):
    section.page_width = Emu(w * TW)
    section.page_height = Emu(h * TW)


def set_margins(section, top=1440, bottom=1440, left=1701, right=1417):
    section.top_margin = Emu(top * TW)
    section.bottom_margin = Emu(bottom * TW)
    section.left_margin = Emu(left * TW)
    section.right_margin = Emu(right * TW)


def para_border(p, side, sz, color, space=8):
    ppr = p._p.get_or_add_pPr()
    pbdr = ppr.find(qn("w:pBdr"))
    if pbdr is None:
        pbdr = OxmlElement("w:pBdr")
        ppr.append(pbdr)
    e = OxmlElement("w:" + side)
    e.set(qn("w:val"), "single")
    e.set(qn("w:sz"), str(sz))
    e.set(qn("w:space"), str(space))
    e.set(qn("w:color"), color)
    pbdr.append(e)


# ---------------------------------------------------------------- 封面（R2 双线框架，MC-1 配色的 python-docx 等价实现）
BREAK_AFTER = set("，。、；：！？的与和及之在于为-_—–·/ \t")


def split_title_lines(title, chars_per_line):
    if len(title) <= chars_per_line:
        return [title]
    lines = []
    remaining = title
    while len(remaining) > chars_per_line:
        break_at = -1
        for i in range(chars_per_line, int(chars_per_line * 0.6) - 1, -1):
            if i < len(remaining) and remaining[i - 1] in BREAK_AFTER:
                break_at = i
                break
        if break_at == -1:
            limit = min(len(remaining), int(chars_per_line * 1.3) + 1)
            for i in range(chars_per_line + 1, limit):
                if remaining[i - 1] in BREAK_AFTER:
                    break_at = i
                    break
        if break_at == -1:
            break_at = chars_per_line
            prev_c = remaining[break_at - 1]
            next_c = remaining[break_at]
            if (prev_c and next_c and prev_c not in BREAK_AFTER
                    and next_c not in BREAK_AFTER
                    and re.match(r"[\u4e00-\u9fff]", prev_c)
                    and re.match(r"[\u4e00-\u9fff]", next_c)):
                break_at -= 1
        lines.append(remaining[:break_at].strip())
        remaining = remaining[break_at:].strip()
    if remaining:
        lines.append(remaining)
    if len(lines) > 1 and len(lines[-1]) <= 2:
        last = lines.pop()
        lines[-1] += last
    return lines


def calc_title_layout(title, max_w, pref=40, minp=24):
    def cpl(pt):
        return max(int(max_w // (pt * 20)), 0)
    pt = pref
    lines = None
    while pt >= minp:
        c = cpl(pt)
        if c < 2:
            pt -= 2
            continue
        lines = split_title_lines(title, c)
        if len(lines) <= 3:
            break
        pt -= 2
    if not lines or len(lines) > 3:
        lines = split_title_lines(title, cpl(minp))
        pt = minp
    return pt, lines


def build_cover(doc):
    table = doc.add_table(rows=1, cols=1)
    table.alignment = WD_TABLE_ALIGNMENT.CENTER
    table.autofit = False
    tbl = table._tbl
    tblpr = tbl.tblPr
    w = OxmlElement("w:tblW")
    w.set(qn("w:w"), "5000")
    w.set(qn("w:type"), "pct")
    tblpr.append(w)
    lay = OxmlElement("w:tblLayout")
    lay.set(qn("w:type"), "fixed")
    tblpr.append(lay)
    borders = OxmlElement("w:tblBorders")
    for tag in ("top", "left", "bottom", "right", "insideH", "insideV"):
        e = OxmlElement("w:" + tag)
        e.set(qn("w:val"), "none")
        e.set(qn("w:sz"), "0")
        e.set(qn("w:space"), "0")
        e.set(qn("w:color"), "auto")
        borders.append(e)
    tblpr.append(borders)
    grid = tbl.find(qn("w:tblGrid"))
    grid.findall(qn("w:gridCol"))[0].set(qn("w:w"), "11906")
    row = table.rows[0]
    row.height = Emu(16838 * TW)
    row.height_rule = WD_ROW_HEIGHT_RULE.EXACTLY
    cell = table.cell(0, 0)
    cell.width = Emu(11906 * TW)
    shade_cell(cell, COVER_BG)

    def cp(align=CENTER, before=None, after=None, line=None, line_rule=None):
        p = cell.add_paragraph()
        p.alignment = align
        pf = p.paragraph_format
        pf.space_before = Pt(before / 20.0) if before is not None else None
        pf.space_after = Pt(after / 20.0) if after is not None else None
        if line is not None:
            ppr = p._p.get_or_add_pPr()
            sp = ppr.find(qn("w:spacing"))
            if sp is None:
                sp = OxmlElement("w:spacing")
                ppr.append(sp)
            sp.set(qn("w:line"), str(line))
            sp.set(qn("w:lineRule"), line_rule or "atLeast")
        return p

    pad_l, pad_r = 1400, 1400
    title = "DSH 临床智能体平台 软件需求规格说明书"
    title_pt, title_lines = calc_title_layout(title, 11906 - pad_l - pad_r)

    p = cp(before=1200, after=200)
    p.paragraph_format.first_line_indent = Pt(0)
    p._p.get_or_add_pPr()
    ind = OxmlElement("w:ind")
    ind.set(qn("w:left"), str(pad_l - 400))
    ind.set(qn("w:right"), str(pad_r - 400))
    p._p.get_or_add_pPr().append(ind)
    para_border(p, "top", 18, ACCENT, space=20)

    cp(before=1800)

    p = cp(after=500)
    fmt_run(p.add_run(" ".join("SOFTWARE REQUIREMENTS SPECIFICATION")),
            size=9, color=ACCENT, ea="SimHei", ascii_f="Arial")

    for i, ln in enumerate(title_lines):
        p = cp(after=80 if i < len(title_lines) - 1 else 300,
               line=int(title_pt * 23))
        fmt_run(p.add_run(ln), size=title_pt, bold=True, color=PRIMARY,
                ea="SimHei", ascii_f="Arial")

    p = cp(after=400)
    fmt_run(p.add_run("（SRS · 定稿 V1.0）"), size=12, color="606060",
            ea="Microsoft YaHei", ascii_f="Arial")

    cp(before=1200)

    for meta in ("文档版本：V1.0（定稿）", "发布日期：2026-12-16"):
        p = cp(after=100, line=int(18 * 23))
        fmt_run(p.add_run(meta), size=18, color="707070",
                ea="Microsoft YaHei", ascii_f="Arial")

    cp(before=2000)

    p = cp(before=200)
    ind = OxmlElement("w:ind")
    ind.set(qn("w:left"), str(pad_l - 400))
    ind.set(qn("w:right"), str(pad_r - 400))
    p._p.get_or_add_pPr().append(ind)
    para_border(p, "bottom", 18, ACCENT, space=20)
    fmt_run(p.add_run("DSH 临床智能体平台项目组 · 2026"), size=9,
            color="A0A0A0", ea="Microsoft YaHei", ascii_f="Arial")

    first = cell.paragraphs[0]
    first._p.getparent().remove(first._p)
    return table


# ---------------------------------------------------------------- 组装
doc = Document()
core = doc.core_properties
core.title = "DSH 临床智能体平台 软件需求规格说明书（SRS，定稿）V1.0"
core.author = "DSH 临床智能体平台项目组"
core.subject = "软件需求规格说明书"

normal = doc.styles["Normal"]
normal.font.name = "Times New Roman"
normal.font.size = Pt(12)
normal.font.color.rgb = RGBColor.from_string("000000")
nrf = normal.element.get_or_add_rPr().get_or_add_rFonts()
nrf.set(qn("w:eastAsia"), "SimSun")
npf = normal.paragraph_format
npf.line_spacing = 1.3
npf.space_after = Pt(3)

for lvl, sz, before, after in ((1, 16, 16, 10), (2, 14, 12, 6), (3, 12, 9, 6)):
    st = doc.styles["Heading %d" % lvl]
    st.font.name = "Times New Roman"
    st.font.size = Pt(sz)
    st.font.bold = True
    st.font.color.rgb = RGBColor.from_string(PRIMARY)
    srf = st.element.get_or_add_rPr().get_or_add_rFonts()
    srf.set(qn("w:eastAsia"), "SimHei")
    st.paragraph_format.space_before = Pt(before)
    st.paragraph_format.space_after = Pt(after)

sec0 = doc.sections[0]
set_page_size(sec0)
set_margins(sec0, 0, 0, 0, 0)
build_cover(doc)

# ---- 前置部分（文档控制 + 目录，罗马页码）
sec1 = doc.add_section(WD_SECTION_START.NEW_PAGE)
set_page_size(sec1)
set_margins(sec1)
set_pgnum(sec1, "upperRoman", 1)
sec1.header.is_linked_to_previous = True
sec1.header.is_linked_to_previous = False
hp = sec1.header.paragraphs[0]
hp.alignment = CENTER
fmt_run(hp.add_run("DSH 临床智能体平台 软件需求规格说明书（SRS，定稿）　V1.0"),
        size=9, color="595959")
sec1.footer.is_linked_to_previous = True
sec1.footer.is_linked_to_previous = False
fp = sec1.footer.paragraphs[0]
fp.alignment = CENTER
add_page_field(fp, "ROMAN")

add_para(doc, "文 档 控 制", size=16, bold=True, color=PRIMARY, ea="SimHei",
         align=CENTER, indent=False, space_after=12)
info_rows = [
    ("文档名称", "DSH 临床智能体平台 软件需求规格说明书（SRS，定稿）"),
    ("文档版本", "V1.0（定稿）"),
    ("文档状态", "定稿"),
    ("发布日期", "2026-12-16"),
    ("编制方", "DSH 临床智能体平台项目组"),
    ("适用对象", "平台研发、测试、实施与质量管理相关角色"),
    ("上位文档", "平台架构核心设计（2.1 开发定稿）与系统新架构文档（2026-12-16）"),
    ("内容口径", "整合 2026-12-08 定稿需求 185 条（编号沿用不重编）与 2026-12-15 架构重构新增 9 域 57 条需求"),
]
t = doc.add_table(rows=len(info_rows), cols=2)
t.alignment = WD_TABLE_ALIGNMENT.CENTER
t.autofit = False
set_table_frame(t, [2200, 6588])
for i, (k, v) in enumerate(info_rows):
    set_row_flags(t.rows[i])
    c0, c1 = t.cell(i, 0), t.cell(i, 1)
    c0.width = Emu(2200 * TW)
    c1.width = Emu(6588 * TW)
    shade_cell(c0, SURFACE)
    c0.vertical_alignment = WD_ALIGN_VERTICAL.CENTER
    cell_text(c0, k, size=10.5, bold=True, align=CENTER, ea="SimHei")
    c1.vertical_alignment = WD_ALIGN_VERTICAL.CENTER
    cell_text(c1, v, size=10.5)

add_para(doc, "修 订 记 录", size=14, bold=True, color=PRIMARY, ea="SimHei",
         align=LEFT, indent=False, space_before=16, space_after=8)
make_table(doc, ["版本", "日期", "修订说明", "编制方"], [1000, 1500, 4788, 1500],
           [["V1.0", "2026-12-16", "初版定稿发布：整合既有 185 条需求与架构重构新增 9 域 57 条需求，共 242 条", "DSH 临床智能体平台项目组"]],
           center_cols=(0, 1, 3))

add_para(doc, "目  录", size=16, bold=True, color=PRIMARY, ea="SimHei",
         align=CENTER, indent=False, space_before=6, space_after=12,
         page_break=True)

toc_p = doc.add_paragraph()
r1 = OxmlElement("w:r")
f1 = OxmlElement("w:fldChar")
f1.set(qn("w:fldCharType"), "begin")
f1.set(qn("w:dirty"), "true")
r1.append(f1)
r2 = OxmlElement("w:r")
it = OxmlElement("w:instrText")
it.set(qn("xml:space"), "preserve")
it.text = ' TOC \\o "1-3" \\h \\z \\u '
r2.append(it)
r3 = OxmlElement("w:r")
f3 = OxmlElement("w:fldChar")
f3.set(qn("w:fldCharType"), "separate")
r3.append(f3)
r4 = OxmlElement("w:r")
t4 = OxmlElement("w:t")
t4.text = "目录条目将在打开文档时自动生成。"
r4.append(t4)
r5 = OxmlElement("w:r")
f5 = OxmlElement("w:fldChar")
f5.set(qn("w:fldCharType"), "end")
r5.append(f5)
for el in (r1, r2, r3, r4, r5):
    toc_p._p.append(el)

add_para(doc, "注：本目录由域代码生成。打开文档后如条目或页码未更新，"
              "请在目录上单击右键并选择“更新域”。",
         size=9, color="888888", italic=True, align=LEFT, indent=False,
         space_before=8)

# ---- 正文（阿拉伯页码，从 1 起）
sec2 = doc.add_section(WD_SECTION_START.NEW_PAGE)
set_page_size(sec2)
set_margins(sec2)
set_pgnum(sec2, "decimal", 1)
sec2.header.is_linked_to_previous = True
sec2.header.is_linked_to_previous = False
hp = sec2.header.paragraphs[0]
hp.alignment = CENTER
fmt_run(hp.add_run("DSH 临床智能体平台 软件需求规格说明书（SRS，定稿）　V1.0"),
        size=9, color="595959")
sec2.footer.is_linked_to_previous = True
sec2.footer.is_linked_to_previous = False
fp = sec2.footer.paragraphs[0]
fp.alignment = CENTER
add_page_field(fp, "arabic")

REQ_ROWS = 0


def req_table(doc_, items, with_prio, section_no, title, prefix, intro=None):
    global REQ_ROWS
    heading(doc_, "%d.%d %s（%s）" % (section_no[0], section_no[1], title, prefix), 2)
    section_no[1] += 1
    if intro:
        add_para(doc_, intro)
    if with_prio:
        headers = ["需求编号", "需求名称", "需求说明", "验收要点", "优先级"]
        widths = [1150, 1450, 3450, 2200, 538]
    else:
        headers = ["需求编号", "需求名称", "需求说明", "验收标准"]
        widths = [1150, 1650, 3588, 2400]
    rows = []
    for rid in sorted(items):
        it = items[rid]
        name, desc = split_name_desc(it["text"])
        acc = it["accept"] if it["accept"] else "—"
        if with_prio:
            rows.append([rid, name, desc, acc, it["prio"] or "—"])
        else:
            rows.append([rid, name, desc, acc])
        REQ_ROWS += 1
    make_table(doc_, headers, widths, rows, center_cols=(0, 4) if with_prio else (0,))


sec_no = [1]

# ================= 1 引言 =================
heading(doc, "1 引言", 1)
heading(doc, "1.1 编制目的", 2)
add_para(doc, "本说明书给出 DSH 临床智能体平台（以下简称“平台”）的软件需求规格，"
              "作为平台研发、测试、验收与后续演进的依据。本说明书以规范性条目描述平台应"
              "实现的能力与约束：平台级需求确立引用确定性、单一写者、权限来自目录、知识诚实、"
              "候选不等于交付、自主有界、上游只读、不伪造、最小权限与自主可撤回十条不变量；"
              "功能需求按需求域组织；非功能需求给出可度量的质量口径。")
add_para(doc, "本说明书为定稿版本（V1.0），整合既有定稿需求 185 条（编号沿用、不重编）与"
              "2026-12-15 架构重构新增的 9 个需求域共 57 条需求，合计 242 条。除既有编号族外，"
              "新增需求按源文档同一编号族收录，编号含义见 1.5 节。")

heading(doc, "1.2 适用范围", 2)
add_para(doc, "本说明书覆盖平台级需求、21 个既有功能与支撑域（含非功能需求域）以及本轮架构重构"
              "新增的 9 个需求域，共 31 个前缀、242 条需求。平台面向临床研究数据领域，"
              "业务能力以插件交付，包括 dm-dvp、dm-listing、dm-participants、dm-viz 四个业务插件"
              "与 edc-build 插件。")
add_para(doc, "以下事项不属于平台范围：平台不替代 EDC、CTMS、eTMF、统计正式生产系统或公司 SOP；"
              "不对受试者做医疗决定；不重造 Agent loop、provider 与会话存储，不修改上游源码，"
              "只使用公开扩展点；不按项目或插件划分知识库，不做项目相似度检索，"
              "不把未验证内容放给生产检索；不把候选表述为已交付，技术完成不等于交付。")

heading(doc, "1.3 定义与缩略语", 2)
add_para(doc, "本说明书使用的主要缩略语如下表所示；平台概念术语见 8.1 节术语表。")
abbr_rows = [
    ("SRS", "软件需求规格说明书（Software Requirements Specification）"),
    ("EDC", "电子数据捕获系统（Electronic Data Capture），如 Rave，经可替换适配器接入平台"),
    ("DVP", "数据验证计划（Data Validation Plan），dm-dvp 插件对应的交付物类型"),
    ("Listing", "临床数据清单输出，dm-listing 插件对应的交付物类型"),
    ("ALS", "注释清单（Annotated Listings），与方案配套的标注清单文件"),
    ("PM", "项目负责人（项目经理）"),
    ("DM", "数据管理员（Data Manager）"),
    ("DBD", "数据库设计师（Database Designer）"),
    ("QC", "质量控制（Quality Control）"),
    ("QA", "质量保证（Quality Assurance）"),
    ("PV", "药物警戒（Pharmacovigilance）"),
    ("UAT", "用户验收测试（User Acceptance Testing）"),
    ("CTMS", "临床试验管理系统（Clinical Trial Management System）"),
    ("eTMF", "电子试验主文档（electronic Trial Master File）"),
    ("SOP / WI", "标准操作规程 / 作业指导书（Standard Operating Procedure / Work Instruction）"),
    ("ADR", "架构决策记录（Architecture Decision Record）"),
    ("IdP", "身份提供者（Identity Provider）"),
    ("RLS", "行级安全（Row-Level Security）"),
    ("PG", "PostgreSQL 数据库"),
    ("API", "应用程序编程接口（Application Programming Interface）"),
    ("NFR", "非功能需求（Non-Functional Requirement）"),
]
make_table(doc, ["缩略语", "说明"], [1800, 6988], abbr_rows, center_cols=(0,))

heading(doc, "1.4 参考文档", 2)
ref_rows = [
    ("1", "DSH-AGENT-PLATFORM-CORE-ARCHITECTURE-20261208.md（DSH 知识 AI 智能体平台架构核心设计，定稿 1.0）"),
    ("2", "DSH-AGENT-PLATFORM-REQUIREMENTS-20261208.md（DSH Agent 平台详细需求说明书，1.0 定稿）"),
    ("3", "clinical-doc/01-系统架构设计.md（现行架构单一入口）"),
    ("4", "DSH-PLATFORM-NEW-ARCHITECTURE-20261216.md（系统新架构文档）"),
    ("5", "DSH-PLATFORM-COMPLETE-REQUIREMENTS-20261216.md（系统完整需求文档，含 2026-12-15 架构重构需求）"),
]
make_table(doc, ["序号", "文档"], [800, 7988], ref_rows, center_cols=(0,))

heading(doc, "1.5 需求编号与表述规则", 2)
add_para(doc, "需求编号由域前缀与两位序号构成（如 PLT-01、OWN-03）。既有 22 个前缀沿用"
              "2026-12-08 定稿需求编号，全部条目编号不重编、语义不变；本轮架构重构新增需求"
              "使用新前缀，域内从 01 递增。一条既有需求被本轮落实或细化时，不改其原编号语义，"
              "由对应新增条目指向。各前缀与需求域的对应关系及条数如下表。")
pre_rows = []
for pre in prefix_order:
    n = sum(1 for r in allreqs.values() if r["prefix"] == pre)
    src = "既有（2026-12-08 定稿，编号沿用）" if pre in LEGACY_PREFIXES else "本轮架构重构新增（2026-12-15）"
    pre_rows.append([pre, domain_name.get(pre, pre), str(n), src])
pre_rows.append(["合计", "—", str(len(allreqs)), "—"])
make_table(doc, ["前缀", "需求域", "条数", "来源"], [1300, 3200, 900, 3388],
           pre_rows, center_cols=(0, 2))
add_para(doc, "表述约定：本说明书全部条目均为规范性需求条目，“系统应”为默认助动词，"
              "条目说明中的直陈式描述均按“系统应＋该描述”理解；验收要点（或验收标准）"
              "给出条目的可核对判定口径。条目文本中的优先级 P0、P1、P2 表示需求的相对"
              "重要性，P0 最高。")

# ================= 2 总体描述 =================
heading(doc, "2 总体描述", 1, page_break=True)
heading(doc, "2.1 产品定位与愿景", 2)
add_para(doc, "平台是面向临床研究数据领域的企业级 AI 智能体平台。平台以知识驱动：能力来自"
              "持续沉淀、经验证并受治理约束的临床业务知识，而非绑定单一模型；运行框架由平台"
              "自研为主体，模型经统一模型网关接入并可替换；Rave/EDC 等外部数据源以可替换适配器"
              "接入；存储以 PostgreSQL 为唯一现役存储；用户以工作台企业应用为入口。")
add_para(doc, "平台的业务能力以插件交付：dm-dvp（数据验证计划）、dm-listing（数据清单）、"
              "dm-participants（受试者名单）与 dm-viz（可视化）四个业务插件，以及 edc-build 插件。"
              "每个插件定义适用场景、输入工件类型与交付物类型，并登记于应用目录后发布使用。")
add_para(doc, "平台的愿景是让临床数据管理岗位的重复性工作在受控的自治档位下自动化："
              "多角色按场景队形协作，独立复核与确定性验证保障质量，经验经治理验证后回流到"
              "后续运行，使交付效率与质量随使用持续提升，并保持每一个决定可追溯、可撤回。")

heading(doc, "2.2 用户与角色", 2)
add_para(doc, "平台区分三类干系人：岗位角色、平台权限主体与数字角色。岗位角色是临床行业的"
              "职业分工，字典覆盖 14 个临床岗位条目（其中首期数字化 8 个：PM、DM 负责人、DM、"
              "DM 编程员、DBD、独立 QC、生物统计师、医学审核员；二期 2 个、三期 2 个），"
              "用于定义数字团队构成、把人的决定路由给现任岗位并组织工作台视图；岗位职责不互相"
              "推导授权。平台权限主体为 operator、service、agent、validator、employee 五类，"
              "用于判定一次调用被谁授权。数字角色是运行框架扮演的岗位，平台侧四个："
              "platform.orchestrator、platform.knowledge-curator、platform.validator、"
              "platform.release-manager；数字角色在文本中的自称不构成身份，其权限上限为"
              "发起人授权与角色工具面的交集。")
stake_rows = [
    ("岗位角色", "临床行业职业分工，字典含 14 个临床岗位条目，首期数字化 8 个，QA 数字侧只做可追溯性预检，PV 不纳入",
     "定义数字团队构成；把人的决定路由给现任岗位；组织工作台视图", "不作全局授权模板；岗位职责不互相推导授权"),
    ("平台权限主体", "operator、service、agent、validator、employee",
     "判定一次调用被谁授权", "不表达业务分工"),
    ("数字角色", "运行框架扮演的岗位；平台侧四个（platform.orchestrator、platform.knowledge-curator、platform.validator、platform.release-manager），临床侧见岗位字典",
     "编排单元；带本岗经验上岗", "文本自称不算数；权限上限为发起人授权与角色工具面的交集"),
]
make_table(doc, ["类别", "内容", "用途", "限制"], [1200, 3400, 2100, 2088],
           stake_rows, center_cols=(0,))

heading(doc, "2.3 运行环境与平台边界", 2)
add_para(doc, "运行环境：平台运行于企业内部环境，执行域部署在 Windows 执行节点上，"
              "隔离基线为低权账户、NTFS ACL 与 Job Object；存储引擎为 PostgreSQL，"
              "隔离 PostgreSQL 实例由运行所有者进程统一管理；模型访问经统一模型网关，"
              "模型目录与路由支持按场景与角色配置；控制面与知识服务之间使用服务间认证。"
              "区域（region）作为物理分区单位，配合组织（租户）构成数据隔离维度。")
add_para(doc, "平台边界：底座为上游运行框架的只读复用，平台不修改上游源码，只使用公开扩展点；"
              "平台自研归属为控制面、插件与工具链、知识管线与工作台。平台与外部系统的关系："
              "EDC 以可替换适配器接入，知识收窄按 EDC 族声明执行；外部系统交接首期采用受控的"
              "手工导入导出。平台不做项目相似度检索，不按项目分类存储知识。")

heading(doc, "2.4 设计约束与假设", 2)
add_para(doc, "设计约束：其一，上游只读，任何改动只发生在平台自有组件；其二，每条需求应可验收，"
              "至少有一个自动化验收口径或明确标注须真实环境；其三，不伪造，未知如实标注 UNKNOWN、"
              "未执行如实标注 NOT_RUN，不补零、不凑数；其四，需求编号与批次沿用既有口径，"
              "保证追溯连续。")
add_para(doc, "外部前置条件：下列输入到位之前，关联需求仅承诺人工通道可用；到位后按对应条目"
              "完成验收。")
ext_rows = [
    ("开源依赖许可证审查（随 PostgreSQL 迁移变化）", "法务", "STG-03"),
    ("预算上限的数值", "成本", "ORC-06、SCN-08"),
    ("真实项目正文使用边界；受监管交付是否要求人工签署", "数据所有者与 QA", "DLV-02"),
    ("真实 IdP 与项目成员接口；PostgreSQL 运维环境", "IT", "IDN-02、IDN-03、STG-03"),
    ("岗位字典、合著结构与职责核验", "业务与 QA", "ROL-01、ROL-04、ROL-08、SCN-02"),
    ("公司 SOP/WI 的受控版本", "QA 文件控制", "ROL-01"),
    ("具名业务负责人（业务裁定通道）", "业务", "KNW-11"),
    ("试点与生产的发布受众批准范围", "组织发布方与 QA", "REL-02"),
]
make_table(doc, ["事项", "提供方", "关联需求"], [4288, 1600, 2900], ext_rows,
           center_cols=(1,))

# ================= 3 功能需求 =================
heading(doc, "3 功能需求", 1, page_break=True)
add_para(doc, "本章按需求域给出平台功能需求，每节一张需求表。表列含义：需求编号（域前缀-两位"
              "序号）、需求名称、需求说明与验收要点（或验收标准）；优先级列仅既有需求域提供。"
              "3.1 节至 3.21 节为既有需求域（编号沿用 2026-12-08 定稿，不重编），"
              "3.22 节至 3.30 节为 2026-12-15 架构重构新增需求域。")

sec_no = [3, 1]
# 3.1 平台级需求（PLT）
plt_items = {k: v for k, v in legacy.items() if v["prefix"] == "PLT"}
req_table(doc, plt_items, True, sec_no, domain_name["PLT"], "PLT",
          intro="平台级需求源自平台架构设计确定的十条平台不变量，逐条转写为可验收需求。")
# 3.2–3.21 既有分域
for pre in ch3_order:
    items = {k: v for k, v in legacy.items() if v["prefix"] == pre}
    intro = None
    if pre == "FAL":
        intro = ("本域需求对应架构设计的异常处置目录：每一条异常在实现中都有对应的探测、处置、"
                 "升级与结果状态；任何等待有超时出口，任何死局有打破机制。")
    req_table(doc, items, True, sec_no, domain_namesafe if False else domain_name.get(pre, pre), pre, intro=intro)
# 3.22–3.30 新增域
for pre, title, intro in NEW_DOMAINS:
    items = {k: v for k, v in newreqs.items() if v["prefix"] == pre}
    req_table(doc, items, False, sec_no, title, pre, intro=intro)

# ================= 4 外部接口需求 =================
heading(doc, "4 外部接口需求", 1, page_break=True)
heading(doc, "4.1 用户界面", 2)
add_para(doc, "平台用户界面为工作台企业应用。工作台保持单一中心对话，提供数字团队视图，"
              "团队成员可见并可回到任一角色的轨迹（WB-01）；问题与待办按澄清、原生授权、"
              "环境故障、业务复核四类呈现并绑定对象与负责人，其中仅业务复核类以 A1 决定包"
              "进入人的待办（WB-02）；提供项目档案面板与覆盖矩阵面板（WB-03）；编排计划可"
              "改派（WB-04）；提供训练控制器界面（WB-05）；新增界面文案全部走多语言"
              "（WB-06、NFR-10）；成本与运行诊断按角色显示用量，无用量时如实显示未知"
              "（WB-07）；展示执行节点、位置、工作目录、资料引用与输出路径，且不接受客户端"
              "路径作为授权（WB-08）；支持工作共享范围、分派与转交、评论、复核与并发更新，"
              "并发更新有版本冲突保护（WB-09）；工作索引支持按项目、空间、应用、批次查看"
              "多项工作及其运行、来源、成果、检查和交付（WB-10）。")
heading(doc, "4.2 软件接口", 2)
add_para(doc, "控制面对外提供工作与运行管理的 HTTP 接口：控制面重启后工作与运行状态及产物"
              "持久且可查询（ACC-01）；运行可中途取消并到达 CANCELLED 终态（ACC-02）；"
              "终态后再次发起返回 HTTP 201（ACC-03）；同一工作的并发第二个运行被拒并返回"
              "HTTP 409（ACC-04、ACC-10）；产物、发现与事件查询接口可用（ACC-05）。"
              "操作者验收入口包括权威侧 /acceptance/operator 路由与直连模式，编排接线仅在"
              "提供验收规格时调用激活，未提供时如实保持候选状态（ACC-09）。")
add_para(doc, "模型接口经统一模型网关：模型目录与使用配置分离，已声明、已配置、已探测、"
              "本次成功四态可区分（MDL-01）；场景可为复核角色指定与生产者不同的模型族，"
              "复核角色默认异族（MDL-02）。知识服务对控制面提供检索与绑定接口，调用使用"
              "服务间认证，不依赖本机或部署级共享凭据（IDN-06）。EDC 以可替换适配器接入，"
              "知识收窄按 EDC 族注册表与别名归一执行（KNW-01、KNW-02）。")
heading(doc, "4.3 硬件接口", 2)
add_para(doc, "平台对执行环境的要求包括：工作空间绑定真实目录与执行节点，执行节点、位置、"
              "工作目录与输出路径在工作台可见（PRJ-10、WB-08）；执行隔离基线为低权账户、"
              "NTFS ACL 与 Job Object 三项组合（ISO-01）；隔离 PostgreSQL 实例由运行所有者"
              "全机唯一持有，回收前核验运行标识、规范路径与创建身份，资源预算保险丝超限即"
              "中止整树（OWN-01、OWN-02、OWN-06）。")
heading(doc, "4.4 通信接口", 2)
add_para(doc, "控制面到知识服务的调用使用服务间认证（IDN-06）；租户上下文随事务注入，"
              "调度按授权来源逐租户处理，单租户失败不阻断（CMD-07、CMD-08）；模型网关故障时"
              "退避重试，重派原因可追溯底层错误，不静默更换模型（FAL-12、OBS-03）；"
              "跨租户数据访问受行级安全约束并有越权负测（STG-12、CMD-09、RCL-06）。")

# ================= 5 非功能需求 =================
heading(doc, "5 非功能需求", 1, page_break=True)
add_para(doc, "非功能需求以 NFR 编号族收录，与第 3 章编号规则一致。其中 NFR-03、NFR-05、"
              "NFR-06、NFR-07、NFR-08、NFR-12 为平台级需求的度量口径，与对应条目连读。")
nfr_sec = [5, 1]
for cat, ids in NFR_CATS:
    heading(doc, "5.%d %s" % (nfr_sec[0], cat), 2)
    nfr_sec[1] += 1
    rows = []
    for rid in ids:
        it = legacy[rid]
        rows.append([rid, it["text"], it["metric"] or "—", it["prio"] or "—"])
    make_table(doc, ["需求编号", "需求说明", "度量口径", "优先级"],
               [1100, 4000, 3038, 650], rows, center_cols=(0, 3))

# ================= 6 数据需求 =================
heading(doc, "6 数据需求", 1, page_break=True)
heading(doc, "6.1 主要数据实体", 2)
add_para(doc, "平台的主要数据实体及其口径如下表；各实体的字段与行为约束以第 3 章对应需求条目"
              "为准。")
ent_rows = [
    ("Work / Run", "工作与运行：同一 Work 下的角色 Run 由控制面创建、彼此平级，生命周期、来源冻结与收尾屏障见 RUN-01、PLT-01"),
    ("队形实例", "队形执行的步骤依赖、交接件、预算与状态账本（SCN-07）"),
    ("场景（Scenario）", "场景注册表条目：适用应用、输入与交付物类型、合著结构、队形、角色约束、风险等级、自治档位、预算与知识策略（SCN-01）"),
    ("角色卡", "数字角色合同与快照，含知识镜头绑定（ROL-02、ROL-05）"),
    ("决策策略（DecisionPolicy）", "场景 × 角色 × 动作到自治档位 A0–A3 的映射，存控制面并版本化（AUT-01）"),
    ("A1 决定包", "须人裁决的事项包：事项、证据引用、可选方案、推荐、反方证据、有效期（AUT-04）"),
    ("项目档案（ProjectProfile）", "从方案与 ALS 抽取的项目属性，每项带证据位置与置信度（PRJ-01）"),
    ("知识对象", "卡片、判定卡与检查清单、技能三种形态，含验证套件与用例草案（KNW-08、KNW-18）"),
    ("学习个案", "失败、未知、QC 完成与人的纠正等信号触发开立的知识改进个案（KNW-05、KNW-06）"),
    ("使用账与反馈账", "知识采用与反馈记录，带角色、场景、EDC 族维度（KNW-13）"),
    ("交付工件与来源清单", "版本化交付物及其输入修订、发布、模型路由、知识绑定与复核记录来源清单（DLV-01、DLV-04）"),
    ("发布与撤回水位", "发布指针与按 (orgId, region, releaseId) 精确存储的撤回水位（REL-02、WDR-01）"),
    ("召回请求", "持久化且幂等的召回请求与影响清单（RCL-01）"),
    ("命令队列（outbox）", "持久任务协议的命令入队、串行与围栏确认记录（CMD-01 至 CMD-11）"),
    ("审计事件", "追加式审计链，覆盖自主决定、越权拒绝与异常处置等事件（PLT-06、AUT-10、OPS-02）"),
]
make_table(doc, ["实体", "说明"], [2200, 6588], ent_rows, center_cols=(0,))
heading(doc, "6.2 数据保留与备份恢复", 2)
add_para(doc, "各类对象分别有成文的保留与恢复策略，覆盖控制记录、会话、输入、代码与成果五类，"
              "按类抽样恢复可成功（OPS-05）；备份恢复策略随存储迁移重订并演练，演练含从时间点"
              "恢复后审计锚点重设基线（OPS-03）；PostgreSQL 备份恢复方案将库外审计锚点文件纳入"
              "备份清单（STG-07）；交付采用版本化管理，文件封存、防覆盖、完整清单、按版本撤回"
              "与替代（DLV-01）。")
heading(doc, "6.3 租户与区域隔离", 2)
add_para(doc, "数据按租户与区域隔离：知识修订主键包含租户（STG-08）；启用行级安全的表有跨租户"
              "读写被拒的自动化负测，绕过路径有用例（STG-12）；命令表与召回请求表纳入租户行级"
              "安全并具备受限角色跨租户负测（CMD-09、RCL-06）；撤回水位按租户三元组精确持久"
              "存储、跨租户不串（WDR-01、WDR-03）；区域（region）作为物理分区单位，"
              "多区域部署互不串数据（I18-02）。")
heading(doc, "6.4 数据一致性口径", 2)
add_para(doc, "每个 Run 冻结其应用发布、运行包、知识绑定、模型路由与输入清单，历史来源不暗换"
              "（PLT-01）；未知写 UNKNOWN、未执行写 NOT_RUN，不补零、不凑数（PLT-08）；"
              "存储迁移采用影子写与对账，审计链事件不乱序（STG-04）；写切换后不丢新事实"
              "（NFR-04）；发布撤回对账只补记不删除（WDR-05）。")

# ================= 7 验收准则与需求追踪 =================
heading(doc, "7 验收准则与需求追踪说明", 1, page_break=True)
heading(doc, "7.1 验收准则", 2)
add_para(doc, "每条需求至少有一个自动化验收口径，或明确标注须真实环境验收（NFR-11）。"
              "自动化验收优先使用合成夹具；涉及临床数据的验收只用合成数据。验收用例按统一"
              "模板描述：编号、前置条件、合成夹具、操作、期望与证据位置。")
add_para(doc, "真实环境验收覆盖五类事项：身份、隔离、备份恢复、性能基线与真实项目试点，"
              "必须在目标环境取证。交付门禁按批次出口验收；存储迁移的写切换以对账零差异和"
              "恢复演练通过为前置。签核执行二分：机器可判定的项凭确定性回执自决，须人判断或"
              "担责的项保留具名签署（ENG-07）。")
add_para(doc, "本轮架构重构新增域（3.22 节至 3.30 节）的各条目按其“验收标准”列执行；"
              "规模与容量、真实 UI 与全量门禁作为单列验收事项管理（ACC-06 至 ACC-08）。")
heading(doc, "7.2 需求追踪说明", 2)
add_para(doc, "需求追踪遵循以下口径：其一，既有 185 条需求沿用 2026-12-08 定稿编号，"
              "不重编、语义不变；本轮架构重构新增 9 域 57 条（3.22 节至 3.30 节），编号按新前缀"
              "从 01 递增。其二，部分新增条目落实或细化既有条目：发布撤回（WDR 域）对应 REL-05、"
              "FAL-10 的撤回口径；用户召回（RCL 域）对应 DLV-05 的召回口径；CMD-10 对应 RUN-05"
              "的重启不重复执行；OBS-02 对应 FAL-03 的无进展上限；OBS-03 对应 FAL-12 的重派"
              "追溯；ACC-01 对应 PLT-02、NFR-03 的单一写者接管。其三，工作台需求 FR-01 至"
              " FR-29、SC-01 至 SC-08 与训练系统工单（含界面项 U-01 至 U-06）由对应域条目承接，"
              "承接关系以对应条目为准。其四，需求统计见 8.2 节。")

# ================= 8 附录 =================
heading(doc, "8 附录", 1, page_break=True)
heading(doc, "8.1 术语表", 2)
term_rows = [
    ("控制面", "平台自研的服务端组件，负责策略校验、授权判定、Run 创建、预算控制与收尾判定"),
    ("数字角色", "运行框架扮演的岗位，如 platform.orchestrator、platform.knowledge-curator、platform.validator、platform.release-manager"),
    ("岗位角色", "临床行业职业分工条目，定义数字团队构成并路由人的决定"),
    ("权限主体", "operator、service、agent、validator、employee 五类调用主体"),
    ("Work / Run", "Work 为一次工作单元；Run 为其下一次角色执行"),
    ("队形", "多角色协作的编排形态，包括合著、单人直达、生产—QC、评审会、接力、会诊、对练七种"),
    ("场景", "与适用应用、输入工件类型、交付物类型绑定的任务模板，登记于场景注册表"),
    ("合著结构", "场景中主笔、供稿、独立复核与裁决岗位的组合声明"),
    ("交接件", "角色间封存的结构化工件，带 schema、来源修订号与摘要，接收方校验后才使用"),
    ("自治档位（A0–A3）", "决策权档位分级：A1 须人批准，A2 知会后执行，A3 自动执行"),
    ("A1 决定包", "须人裁决的事项包，含事项、证据引用、可选方案、推荐、反方证据与有效期"),
    ("知识包", "经注册、验证与激活治理的临床经验集合，形态包括卡片、判定卡与检查清单、技能"),
    ("知识镜头", "主题 × 场景族 × 页集合 × EDC 族的固定绑定，每个 Run 固定绑定、不新增检索维度"),
    ("项目档案", "从方案与 ALS 抽取的项目属性集合，每项带证据位置与置信度"),
    ("覆盖矩阵", "插件 × 场景族 × 页集合 × EDC 族的知识覆盖视图"),
    ("学习个案", "由失败、未知、QC 完成与人的纠正等信号触发开立的知识改进个案"),
    ("放行档位", "交付放行的层级：开发环境知会后放行，真实项目默认须人批准，受监管交付恒须人批准（DLV-02）"),
    ("交付物", "经放行流程交付给用户的工件，带版本与来源清单"),
    ("撤回水位", "发布撤回按 (orgId, region, releaseId) 精确持久记录的水位"),
    ("召回", "按持久化请求执行、按授权过滤影响面的交付物召回流程"),
    ("命令队列（outbox）", "控制面持久任务队列，支持意图防重、按实体串行与围栏确认"),
    ("租户", "组织级隔离单元（orgId），与区域（region）共同构成存储与权限隔离维度"),
    ("行级安全", "PostgreSQL 按租户约束行级读写的安全机制"),
    ("连接层围栏", "所有 PostgreSQL 连接须经的准入校验，确保连接指向本轮隔离目标"),
    ("运行所有者", "隔离 PostgreSQL 实例从创建前到回收后的全机唯一持有进程"),
    ("隔离 PG 实例", "为本轮运行独立启动并受运行所有者管理的 PostgreSQL 实例"),
]
make_table(doc, ["术语", "说明"], [2200, 6588], term_rows, center_cols=(0,))
heading(doc, "8.2 需求统计", 2)
add_para(doc, "本说明书共收录需求 242 条，按需求域统计如下。")
stat_rows = []
for pre in prefix_order:
    n = sum(1 for r in allreqs.values() if r["prefix"] == pre)
    stat_rows.append([pre, domain_name.get(pre, pre), str(n)])
stat_rows.append(["合计", "—", str(len(allreqs))])
make_table(doc, ["前缀", "需求域", "条数"], [1500, 4788, 2500], stat_rows,
           center_cols=(0, 2))
add_para(doc, "本文档为定稿版本；后续修订将更新版本号并在修订记录中登记。",
         space_before=8)

doc.save(OUT)

# ---------------------------------------------------------------- 读回校验
from docx import Document as _D  # noqa: E402

size_kb = os.path.getsize(OUT) / 1024.0
chk = _D(OUT)
n_tables = len(chk.tables)
n_paras = sum(1 for p in chk.paragraphs if p.text.strip())
headings = {}
for p in chk.paragraphs:
    sname = p.style.name if p.style else ""
    if sname.startswith("Heading"):
        headings[sname] = headings.get(sname, 0) + 1

all_text = []
for p in chk.paragraphs:
    all_text.append(p.text)
for tb in chk.tables:
    for row in tb.rows:
        for c in row.cells:
            all_text.append(c.text)
big = "\n".join(all_text)
banned = ["审计稿", "已验收", "未做", "阻塞", "evidence", "sess_", "未核实",
          "待核实", "沿用未复核", "待补充", "TODO", "XXX", "【"]
scan = {w: big.count(w) for w in banned}
print("PARAGRAPHS(text)=%d TABLES=%d HEADINGS=%s" % (n_paras, n_tables, headings))
print("REQ_ROWS=%d LEGACY=%d NEW=%d TOTAL=%d" % (REQ_ROWS, len(legacy), len(newreqs), len(allreqs)))
print("PER-PREFIX=" + ",".join("%s:%d" % (p, sum(1 for r in allreqs.values() if r["prefix"] == p)) for p in prefix_order))
print("BANNED-SCAN=" + " ".join("%s=%d" % (k, v) for k, v in scan.items()))
print("SIZE=%.1fKB OUT=%s" % (size_kb, OUT))
