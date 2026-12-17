# -*- coding: utf-8 -*-
"""生成《DSH 临床智能体平台 系统架构设计文档（定稿）V1.0》docx。

版式依据 docx 技能：R1 封面配方（python-docx 等价实现，MC-1 医疗蓝）、
正文 1.3 倍行距、中文首行缩进 2 字符、Heading 样式、表格边距、
三节页码（封面无页码 / 目录罗马 / 正文阿拉伯）、TOC 域 + 刷新提示。
"""
from docx import Document
from docx.shared import Pt, RGBColor, Emu
from docx.enum.text import WD_ALIGN_PARAGRAPH, WD_LINE_SPACING, WD_BREAK
from docx.enum.table import WD_TABLE_ALIGNMENT, WD_ROW_HEIGHT_RULE, WD_CELL_VERTICAL_ALIGNMENT
from docx.enum.section import WD_SECTION
from docx.oxml.ns import qn
from docx.oxml import OxmlElement

OUT = r"D:\project\company\ec-clinical-dsh\docs\DSH临床智能体平台-系统架构设计文档-定稿-V1.0-20261216.docx"

# MC-1 Medical Blue
BG = "F5F8FC"; PRIMARY = "1A5276"; ACCENT = "2E86C1"
HEADER_BG = "2E86C1"; INNER = "D0DDE8"; SURFACE = "EDF3F8"
SUB = "606060"; META = "707070"; FOOT = "A0A0A0"; BLACK = "000000"

def tw(n):  # twips -> EMU
    return Emu(int(n) * 635)

def set_font(run, size=12, bold=False, color=BLACK, east="SimSun", asc="Times New Roman", italic=False):
    run.font.size = Pt(size)
    run.font.bold = bold
    run.font.italic = italic
    run.font.color.rgb = RGBColor.from_string(color)
    run.font.name = asc
    rPr = run._element.get_or_add_rPr()
    rFonts = rPr.find(qn("w:rFonts"))
    if rFonts is None:
        rFonts = OxmlElement("w:rFonts"); rPr.append(rFonts)
    rFonts.set(qn("w:ascii"), asc); rFonts.set(qn("w:hAnsi"), asc); rFonts.set(qn("w:eastAsia"), east)

def spacing_at_least(p, pt):
    pf = p.paragraph_format
    pf.line_spacing_rule = WD_LINE_SPACING.AT_LEAST
    pf.line_spacing = Pt(pt)

def para_border(p, sides):
    pPr = p._p.get_or_add_pPr()
    pBdr = OxmlElement("w:pBdr")
    for side, (sz, color, space) in sides.items():
        el = OxmlElement("w:" + side)
        el.set(qn("w:val"), "single"); el.set(qn("w:sz"), str(sz))
        el.set(qn("w:color"), color); el.set(qn("w:space"), str(space))
        pBdr.append(el)
    pPr.append(pBdr)

def shade_cell(cell, fill):
    tcPr = cell._tc.get_or_add_tcPr()
    shd = OxmlElement("w:shd")
    shd.set(qn("w:val"), "clear"); shd.set(qn("w:color"), "auto"); shd.set(qn("w:fill"), fill)
    tcPr.append(shd)

def cell_borders_none(cell):
    tcPr = cell._tc.get_or_add_tcPr()
    borders = OxmlElement("w:tcBorders")
    for side in ("top", "left", "bottom", "right"):
        el = OxmlElement("w:" + side); el.set(qn("w:val"), "nil")
        borders.append(el)
    tcPr.append(borders)

def table_borders(table):
    tblPr = table._tbl.tblPr
    borders = OxmlElement("w:tblBorders")
    spec = (("top", "8", PRIMARY), ("left", "nil", "auto"), ("bottom", "8", PRIMARY),
            ("right", "nil", "auto"), ("insideH", "4", INNER), ("insideV", "nil", "auto"))
    for side, sz, color in spec:
        el = OxmlElement("w:" + side)
        if sz == "nil":
            el.set(qn("w:val"), "nil")
        else:
            el.set(qn("w:val"), "single"); el.set(qn("w:sz"), sz); el.set(qn("w:color"), color)
        borders.append(el)
    tblPr.append(borders)
    mar = OxmlElement("w:tblCellMar")
    for tag, val in (("top", 60), ("left", 120), ("bottom", 60), ("right", 120)):
        el = OxmlElement("w:" + tag)
        el.set(qn("w:w"), str(val)); el.set(qn("w:type"), "dxa")
        mar.append(el)
    tblPr.append(mar)
    tw_el = tblPr.find(qn("w:tblW"))
    if tw_el is None:
        tw_el = OxmlElement("w:tblW"); tblPr.append(tw_el)
    tw_el.set(qn("w:w"), "5000"); tw_el.set(qn("w:type"), "pct")

def cell_width_pct(cell, pct):
    tcPr = cell._tc.get_or_add_tcPr()
    tcW = tcPr.find(qn("w:tcW"))
    if tcW is None:
        tcW = OxmlElement("w:tcW"); tcPr.append(tcW)
    tcW.set(qn("w:w"), str(pct * 50)); tcW.set(qn("w:type"), "pct")

def row_no_split(row, header=False):
    trPr = row._tr.get_or_add_trPr()
    cs = OxmlElement("w:cantSplit"); trPr.append(cs)
    if header:
        th = OxmlElement("w:tblHeader"); trPr.append(th)

def mini_para(p):
    pPr = p._p.get_or_add_pPr()
    pf = p.paragraph_format
    pf.space_before = Pt(0); pf.space_after = Pt(0)
    pf.line_spacing_rule = WD_LINE_SPACING.EXACTLY
    pf.line_spacing = Pt(2)
    rPr = OxmlElement("w:rPr")
    sz = OxmlElement("w:sz"); sz.set(qn("w:val"), "2"); rPr.append(sz)
    pPr.append(rPr)

def page_field(paragraph, fmt):
    run = paragraph.add_run()
    b = OxmlElement("w:fldChar"); b.set(qn("w:fldCharType"), "begin")
    run._r.append(b)
    set_font(run, size=9, color=SUB)
    run2 = paragraph.add_run()
    instr = OxmlElement("w:instrText"); instr.set(qn("xml:space"), "preserve")
    instr.text = " PAGE \\* " + fmt + " \\* MERGEFORMAT "
    run2._r.append(instr)
    set_font(run2, size=9, color=SUB)
    run3 = paragraph.add_run()
    e = OxmlElement("w:fldChar"); e.set(qn("w:fldCharType"), "end")
    run3._r.append(e)
    set_font(run3, size=9, color=SUB)

def set_pg_num(section, fmt, start):
    sectPr = section._sectPr
    pg = sectPr.find(qn("w:pgNumType"))
    if pg is None:
        pg = OxmlElement("w:pgNumType")
        cols = sectPr.find(qn("w:cols"))
        if cols is not None:
            cols.addprevious(pg)
        else:
            sectPr.append(pg)
    pg.set(qn("w:fmt"), fmt); pg.set(qn("w:start"), str(start))

def add_header(section, text):
    section.header.is_linked_to_previous = False
    p = section.header.paragraphs[0]
    p.alignment = WD_ALIGN_PARAGRAPH.CENTER
    pf = p.paragraph_format
    pf.space_before = Pt(0); pf.space_after = Pt(0)
    run = p.add_run(text)
    set_font(run, size=9, color=SUB)

def add_footer_pagenum(section, fmt):
    section.footer.is_linked_to_previous = False
    p = section.footer.paragraphs[0]
    p.alignment = WD_ALIGN_PARAGRAPH.CENTER
    page_field(p, fmt)

# ---------- 样式 ----------
def setup_styles(doc):
    normal = doc.styles["Normal"]
    normal.font.name = "Times New Roman"
    normal.font.size = Pt(12)
    normal.font.color.rgb = RGBColor.from_string(BLACK)
    rPr = normal.element.get_or_add_rPr()
    rFonts = rPr.find(qn("w:rFonts"))
    if rFonts is None:
        rFonts = OxmlElement("w:rFonts"); rPr.append(rFonts)
    rFonts.set(qn("w:ascii"), "Times New Roman"); rFonts.set(qn("w:hAnsi"), "Times New Roman")
    rFonts.set(qn("w:eastAsia"), "SimSun")
    pf = normal.paragraph_format
    pf.line_spacing = 1.3
    pf.space_after = Pt(0)
    specs = {"Heading 1": (16, 360, 200), "Heading 2": (15, 300, 140), "Heading 3": (14, 240, 100)}
    for name, (size, before, after) in specs.items():
        st = doc.styles[name]
        st.font.name = "Arial"
        st.font.size = Pt(size)
        st.font.bold = True
        st.font.color.rgb = RGBColor.from_string(PRIMARY)
        rPr = st.element.get_or_add_rPr()
        rF = rPr.find(qn("w:rFonts"))
        if rF is None:
            rF = OxmlElement("w:rFonts"); rPr.append(rF)
        rF.set(qn("w:ascii"), "Arial"); rF.set(qn("w:hAnsi"), "Arial"); rF.set(qn("w:eastAsia"), "SimHei")
        spf = st.paragraph_format
        spf.space_before = Pt(before); spf.space_after = Pt(after)
        spf.line_spacing = 1.3

# ---------- 正文构件 ----------
def h1(doc, text):
    p = doc.add_heading(text, level=1)
    p.paragraph_format.page_break_before = True
    p.paragraph_format.keep_with_next = True
    return p

def h2(doc, text):
    p = doc.add_heading(text, level=2)
    p.paragraph_format.keep_with_next = True
    return p

def body(doc, text):
    p = doc.add_paragraph()
    p.alignment = WD_ALIGN_PARAGRAPH.JUSTIFY
    pf = p.paragraph_format
    pf.first_line_indent = Pt(24)
    pf.line_spacing = 1.3
    run = p.add_run(text)
    set_font(run, size=12, color=BLACK)
    return p

def add_table(doc, headers, rows, widths):
    t = doc.add_table(rows=1 + len(rows), cols=len(headers))
    t.alignment = WD_TABLE_ALIGNMENT.CENTER
    t.autofit = False
    table_borders(t)
    for j, txt in enumerate(headers):
        c = t.rows[0].cells[j]
        cell_width_pct(c, widths[j])
        shade_cell(c, HEADER_BG)
        p = c.paragraphs[0]
        p.paragraph_format.line_spacing = 1.3
        run = p.add_run(txt)
        set_font(run, size=10.5, bold=True, color="FFFFFF", east="SimHei", asc="Arial")
    row_no_split(t.rows[0], header=True)
    for i, r in enumerate(rows):
        row = t.rows[i + 1]
        row_no_split(row)
        for j, txt in enumerate(r):
            c = row.cells[j]
            cell_width_pct(c, widths[j])
            if i % 2 == 1:
                shade_cell(c, SURFACE)
            p = c.paragraphs[0]
            p.paragraph_format.line_spacing = 1.3
            run = p.add_run(txt)
            set_font(run, size=10.5, color=BLACK)
    return t

def plain_title(doc, text, size=16):
    p = doc.add_paragraph()
    p.alignment = WD_ALIGN_PARAGRAPH.CENTER
    pf = p.paragraph_format
    pf.space_before = Pt(240 / 20); pf.space_after = Pt(12)
    spacing_at_least(p, size * 23 / 10 * 10 / 10)  # placeholder, fixed below
    pf.line_spacing_rule = WD_LINE_SPACING.AT_LEAST
    pf.line_spacing = Pt(size * 1.2)
    run = p.add_run(text)
    set_font(run, size=size, bold=True, color=PRIMARY, east="SimHei", asc="Arial")
    return p

# ---------- 封面（R1 配方，MC-1） ----------
def build_cover(doc):
    sec = doc.sections[0]
    sec.page_width = tw(11906); sec.page_height = tw(16838)
    sec.top_margin = Emu(0); sec.bottom_margin = Emu(0)
    sec.left_margin = Emu(0); sec.right_margin = Emu(0)
    sec.header_distance = Emu(0); sec.footer_distance = Emu(0)
    sec.header.is_linked_to_previous = False
    sec.footer.is_linked_to_previous = False

    t = doc.add_table(rows=1, cols=1)
    t.autofit = False
    tblPr = t._tbl.tblPr
    tw_el = tblPr.find(qn("w:tblW"))
    if tw_el is None:
        tw_el = OxmlElement("w:tblW"); tblPr.append(tw_el)
    tw_el.set(qn("w:w"), "5000"); tw_el.set(qn("w:type"), "pct")
    borders = OxmlElement("w:tblBorders")
    for side in ("top", "left", "bottom", "right", "insideH", "insideV"):
        el = OxmlElement("w:" + side); el.set(qn("w:val"), "nil"); borders.append(el)
    tblPr.append(borders)
    row = t.rows[0]
    row.height_rule = WD_ROW_HEIGHT_RULE.EXACTLY
    row.height = tw(16760)
    cell = row.cells[0]
    cell_width_pct(cell, 100)
    shade_cell(cell, BG)
    cell_borders_none(cell)
    cell.vertical_alignment = WD_CELL_VERTICAL_ALIGNMENT.TOP

    padL = tw(1200); padR = tw(800)
    title_lines = ["DSH 临床智能体平台", "系统架构设计文档"]
    title_pt = 36
    top_spacing = 4324; bottom_spacing = 4000

    p0 = cell.paragraphs[0]
    p0.paragraph_format.space_before = tw(top_spacing); p0.paragraph_format.space_after = Pt(0)

    p = cell.add_paragraph()
    p.paragraph_format.left_indent = padL; p.paragraph_format.right_indent = padR
    p.paragraph_format.space_after = Pt(25)
    para_border(p, {"bottom": (6, ACCENT, 8)})
    run = p.add_run("  ".join("SYSTEM ARCHITECTURE DESIGN"))
    set_font(run, size=9, color=ACCENT, east="SimHei", asc="Arial")

    for i, line in enumerate(title_lines):
        p = cell.add_paragraph()
        p.paragraph_format.left_indent = padL
        p.paragraph_format.space_after = Pt(5 if i < len(title_lines) - 1 else 15)
        spacing_at_least(p, title_pt * 23 / 2 / 10)
        run = p.add_run(line)
        set_font(run, size=title_pt, bold=True, color=PRIMARY, east="SimHei", asc="Arial")

    p = cell.add_paragraph()
    p.paragraph_format.left_indent = padL
    p.paragraph_format.space_after = Pt(40)
    run = p.add_run("定稿 V1.0")
    set_font(run, size=12, color=SUB, east="Microsoft YaHei", asc="Arial")

    for line in ("版本：V1.0（定稿）", "日期：2026-12-16", "编制：平台架构组"):
        p = cell.add_paragraph()
        p.paragraph_format.left_indent = tw(1400)
        p.paragraph_format.space_after = Pt(4)
        para_border(p, {"left": (8, ACCENT, 12)})
        run = p.add_run(line)
        set_font(run, size=12, color=META, east="Microsoft YaHei", asc="Arial")

    p = cell.add_paragraph()
    p.paragraph_format.space_before = tw(bottom_spacing)
    p = cell.add_paragraph()
    p.paragraph_format.left_indent = padL; p.paragraph_format.right_indent = padR
    p.paragraph_format.space_before = Pt(10)
    para_border(p, {"top": (2, ACCENT, 8)})
    run = p.add_run("DSH Clinical Agent Platform")
    set_font(run, size=8, color=FOOT, asc="Arial")
    run2 = p.add_run("                                        ")
    set_font(run2, size=8, color=FOOT)
    run3 = p.add_run("2026-12-16")
    set_font(run3, size=8, color=FOOT, asc="Arial")

# ---------- 前置部分：文档控制 + 目录 ----------
def build_front_matter(doc):
    plain_title(doc, "文 档 控 制")
    add_table(doc, ["项目", "内容"], [
        ["文档名称", "DSH 临床智能体平台 系统架构设计文档"],
        ["版本", "V1.0（定稿）"],
        ["发布日期", "2026-12-16"],
        ["编制", "平台架构组"],
        ["文档性质", "系统架构设计文档（设计口径，不含实施进度与验证结论）"],
        ["适用范围", "平台评审、研发、测试、运维、IT 与质量团队"],
        ["语言", "中文"],
    ], [25, 75])
    p = doc.add_paragraph(); mini_para(p)
    plain_title(doc, "修 订 记 录")
    add_table(doc, ["版本", "日期", "修订说明", "编制方"], [
        ["V1.0", "2026-12-16", "正式定稿发布：整合平台总体目标架构与 2026 年 12 月架构重构设计成果，形成单一架构口径", "平台架构组"],
    ], [12, 18, 50, 20])
    pb = doc.add_paragraph()
    pb.add_run().add_break(WD_BREAK.PAGE)

    p = doc.add_paragraph()
    p.alignment = WD_ALIGN_PARAGRAPH.CENTER
    pf = p.paragraph_format
    pf.space_before = Pt(24); pf.space_after = Pt(18)
    pf.line_spacing_rule = WD_LINE_SPACING.AT_LEAST
    pf.line_spacing = Pt(24)
    run = p.add_run("目  录")
    set_font(run, size=16, bold=True, color=PRIMARY, east="SimHei", asc="Arial")

    p = doc.add_paragraph()
    r1 = p.add_run()
    b = OxmlElement("w:fldChar"); b.set(qn("w:fldCharType"), "begin"); b.set(qn("w:dirty"), "true")
    r1._r.append(b)
    r2 = p.add_run()
    instr = OxmlElement("w:instrText"); instr.set(qn("xml:space"), "preserve")
    instr.text = ' TOC \\o "1-3" \\h \\z \\u '
    r2._r.append(instr)
    r3 = p.add_run()
    s = OxmlElement("w:fldChar"); s.set(qn("w:fldCharType"), "separate")
    r3._r.append(s)
    r4 = p.add_run()
    e = OxmlElement("w:fldChar"); e.set(qn("w:fldCharType"), "end")
    r4._r.append(e)

    p = doc.add_paragraph()
    p.paragraph_format.space_before = Pt(10)
    run = p.add_run("注：本目录由域代码生成。编辑文档后如需刷新页码，请在目录上右键选择“更新域”。")
    set_font(run, size=9, color="888888", italic=True)

# ---------- 正文内容 ----------
def build_body(doc):
    P = []
    def h1_(t): P.append(("h1", t))
    def h2_(t): P.append(("h2", t))
    def p_(t): P.append(("p", t))
    def t_(hd, rows, w): P.append(("t", (hd, rows, w)))

    h1_("1 引言")
    h2_("1.1 编制目的")
    p_("本文档给出 DSH 临床智能体平台的系统架构设计定稿，作为平台研发、评审、实施与演进的统一架构依据。文档整合平台总体目标架构与 2026 年 12 月系统级架构重构（W0–W6）的设计成果，覆盖总体逻辑架构、核心机制、数据架构、接口与集成、部署运行、安全与合规、非功能设计及架构决策记录，形成单一架构口径。")
    p_("本文档的性质是设计文档：陈述系统采用什么、由什么组成、职责是什么、如何协同，不包含实施进度、验证结论或运行记录。对本文档架构决策的变更按决策变更流程处理并留痕。")
    h2_("1.2 平台定位")
    p_("DSH 临床智能体平台是面向临床研究领域的企业级 AI 智能体平台，定位为知识驱动的临床数据智能体。平台面向临床数据管理与统计交付业务，首个业务域覆盖数据验证计划（DVP）、临床数据列表（Listing）、受试者分布与临床可视化，后续扩展至统计编程、EDC 构建与医学撰写。业务域由插件承载，平台核心不绑定任何具体业务域。")
    p_("平台的工作方式是：用户给出业务目标，平台自动组建一支由临床行业岗位角色构成的数字团队；每个角色带着本岗位的行业经验上岗，按既定队形自主完成生产、独立复核、分歧裁决、交付候选的完整链路；运行经验自动沉淀为知识并回流到对应角色，使平台随使用持续改进。人只做只有人能做的决定。")
    p_("平台面向国际化运营：多语言是一等公民，地区（region）是物理分区单位；EDC 以多族并存的适配维度接入，研究涉及的 EDC 族包括 Rave、太美、Zelta、TrialMaster、OpenClinica、Clinflash 等；方法知识与具体 EDC 的实现写法分离。")
    h2_("1.3 设计边界与集成原则")
    p_("上游 DeepSeek Harness 作为唯一的智能体运行底座只读复用：平台仅经上游公开扩展点集成，不修改上游源码，不重造智能体循环、模型客户端与会话存储。平台自研部分为控制面、知识服务、角色与编排、企业工作台以及插件与工具链。")
    p_("模型经企业模型网关接入并可替换，平台不绑定单一模型供应商；外部数据系统（EDC 等）只是可替换的适配器维度，核心方法不随具体系统变化。")
    p_("平台不替代 EDC、CTMS、eTMF 或统计正式生产系统，不对受试者做医疗决定，不按项目或插件拆分知识库，不把未验证内容开放给生产检索；平台提供可追溯的批准记录与证据，GxP、电子记录与电子签名的适用性由公司质量与法规职能按用途判定。")
    h2_("1.4 读者与术语")
    p_("本文读者为平台评审方、研发、测试、运维、IT 与质量团队。阅读本文需要具备软件架构基础；临床与平台专用术语见第 11 章术语表与缩略语。")
    h2_("1.5 参考文档")
    p_("本文档内容整合自下列平台内部设计文档：")
    t_(["文档", "主题"], [
        ["DSH 知识 AI 智能体平台 架构核心设计（定稿）", "平台总体目标架构：五支柱、角色与编排、知识体系、存储迁移、异常处置"],
        ["DSH 临床智能体平台 系统新架构文档", "2026-12 架构重构（W0–W6）设计：运行所有权、测试准入、租户与持久任务协议、三域撤销与召回、ADR-R01 至 R27"],
        ["企业临床 DSH 智能体平台架构设计", "发布单元、运行合同、训练与治理、实施顺序"],
        ["安全、数据与临床治理", "责任与信任边界、最小权限、数据隔离、风险分级、事件处置"],
        ["DSH 企业级知识库体系设计", "统一知识治理与逐插件知识智能体"],
        ["国际化企业级 AI 智能体知识库架构", "知识分层、对象模型、检索管线、租户与多语言"],
        ["EMERALD 企业 DSH AI 平台：多插件架构设计", "多插件概念模型、应用接入合同、平台与引擎合同"],
        ["企业 DSH 多插件工作台：架构设计方案", "工作台选型、发布视图贡献、主链路与状态"],
        ["企业业务工作台：社区调研与架构建议", "员工体验、任务路径、分层方案"],
        ["DM Listing 业务插件架构", "Listing 业务域设计"],
    ], [42, 58])

    h1_("2 架构概览")
    h2_("2.1 设计目标")
    p_("平台建设的不是第二套聊天引擎，而是一个可验证、可授权、可回退的临床能力发布平台。员工看到的是项目、场景和成果，而不是待安装的工具包；插件训练成熟落实为一个具体可复验的组合：某版本能力、某适用场景、某项目与人员范围、某风险等级、某模型路线与某组知识及验证证据。安装了插件并不意味着该组合获准使用。")
    p_("平台的长期目标是让组织在受控边界内持续积累能力：每完成一次运行，平台都比上一次多懂一点，并且新学到的经验回到对应岗位，形成越用越准的正向循环。")
    h2_("2.2 设计原则")
    t_(["编号", "原则", "含义"], [
        ["P1", "自主有界", "智能体能自主决定的不设人工确认；每一分自主都有边界、有证据、可撤回、可审计"],
        ["P2", "角色即编排单元", "“谁来做”是平台的一等对象，不是提示词里的一段人设"],
        ["P3", "知识单一写者、诚实", "只有一个知识服务；未命中如实为零；激活层级说真话"],
        ["P4", "引用确定性", "每个 Run 钉住应用发布、运行包、知识发布、模型路由与输入清单，历史来源不暗换"],
        ["P5", "候选不等于交付", "工件在放行前都是候选；批准只覆盖它所绑定的那一版工件"],
        ["P6", "EDC 无关核心、渲染适配", "方法知识不绑 EDC；落到某个 EDC 的写法由适配层负责"],
        ["P7", "上游只读", "缺口如实记为限制，不靠修改上游解决"],
        ["P8", "不伪造", "未知就记 UNKNOWN 或 NOT_RUN，不补零、不凑数"],
        ["P9", "最小自治、最小权限", "模型的自主范围由人定的上限约束；数字角色只拿到该岗位必要的工具与数据；模型自述不作证据"],
        ["P10", "异常可处置", "每种突发情况都有确定的处置、升级与恢复路径，不把“停下来报错”当作处置"],
    ], [8, 22, 70])
    h2_("2.3 系统上下文与边界")
    p_("平台的用户入口是原生智能体 WebUI 与企业工作台插件：中心永远是原生会话，企业左栏负责导航与应用发现，右栏负责运行、来源、成果、QC 与下载。运维经独立管理入口操作，管理权限与员工权限隔离。系统上下文关系如下：")
    t_(["参与者 / 组件", "入口与形态", "职责"], [
        ["员工", "企业身份入口，原生 WebUI 与企业工作台插件", "项目、场景与成果；中心为原生会话"],
        ["运维", "独立管理入口", "隔离管理权限，不共享员工可写配置"],
        ["区域控制面", "模块化单体服务", "目录发布、Work 与 Run、调度、工件、审计、持久任务"],
        ["受管执行域", "每 Run 一个受管执行环境", "锁定装配执行、产物写入与进程退出证据"],
        ["区域知识服务", "知识唯一写者服务", "发布、绑定、检索、验证与撤回"],
        ["受控成果存储", "工件库", "不可变工件修订与摘要，独立业务复核"],
        ["企业模型网关", "企业模型目录", "模型接入、路由与限额，可替换"],
        ["外部系统", "EDC 适配器维度", "Rave 等 EDC 经适配接入，平台不替代其职责"],
    ], [20, 34, 46])
    p_("信任边界：控制面是策略与授权的唯一判定点；执行域按 Run 隔离作业目录与会话；知识服务独立进程且是知识数据唯一写者。输入文档、工具结果、模型输出与插件贡献均不能成为授权来源；浏览器隐藏与前端拦截不能作为授权依据。")
    h2_("2.4 总体分层架构")
    p_("平台由五个支柱构成：上游底座只读复用，其余为平台自有能力。")
    t_(["支柱", "职责", "主要载体"], [
        ["运行底座", "智能体循环、会话、工具、子代理、Skill 与插件装配", "上游 DeepSeek Harness（只读复用）与 platform-runtime 装配层"],
        ["控制面", "身份与授权、应用目录与发布、Work 与 Run 生命周期、调度、工件封存、审计、策略", "platform-control"],
        ["知识面", "知识修订、验证激活、发布与指针、绑定、检索、反馈", "platform-knowledge"],
        ["角色与编排", "角色注册表、角色卡、场景队形、编排者、决策权策略", "platform-control 与 platform-knowledge 协同"],
        ["经验闭环", "运行事实、学习个案、候选、验证、激活、消费、反馈全链路", "控制面与知识服务协同"],
    ], [14, 48, 38])
    h2_("2.5 架构不变量")
    t_(["编号", "不变量", "守护机制"], [
        ["I1", "引用确定性", "Run 冻结发布、运行包、知识绑定、模型路由与输入清单；历史来源不暗换"],
        ["I2", "单一写者", "一个可写存储单元只被一个进程持有写权"],
        ["I3", "权限来自目录", "授权只来自身份与项目目录；工具参数中的主体与资源标识只是资源引用"],
        ["I4", "知识诚实", "未命中如实为零；候选不进生产检索"],
        ["I5", "候选不等于交付", "批准绑定具体工件修订，换批或重跑生成新修订"],
        ["I6", "自主有界", "自主决定有边界、有证据、可撤回、可审计"],
        ["I7", "上游只读", "上游基线锁定，不改动上游源码"],
        ["I8", "不伪造", "未知与未执行如实标注，不补零"],
        ["I9", "最小权限", "数字角色权限上限为发起人授权与角色工具面的交集，由控制面签发角色级凭据并强制执行"],
        ["I10", "自主可撤回", "自动放行、自动激活、自动升档都能撤回，并能追到受影响的 Run 与交付物"],
    ], [8, 22, 70])
    h2_("2.6 关键质量属性")
    p_("平台的关键质量属性包括：引用确定性，每个 Run 以固定快照与两级摘要保证来源可复算；租户隔离，以组织与地区为分区键并以行级安全强制；审计可追溯，哈希链审计加库外锚点保证操作可回查；自主有界，四档决策权配合抽检、全局停止开关与撤回机制；故障可处置，异常目录覆盖模型、编排、知识、输入、平台与业务六类突发情况，任何等待有超时出口。详见第 4、8、9 章。")

    h1_("3 总体逻辑架构")
    h2_("3.1 运行框架与上游集成边界")
    p_("上游 DeepSeek Harness 以插件框架实现“一切皆插件”，提供可替换服务、类型化事件与随上下文撤销的注册机制；启动装配由 profile 有序叠加 bundle、profile 补丁与命令行覆盖层构成。平台保留原生 Web 作为交互宿主，使用公开 SDK 承接受管执行。")
    p_("集成边界遵循三条规则：其一，领域能力以宿主（Host）插件形式提供工具、Skill 与配置，界面经客户端（Client）公共插槽注入，不复制智能体循环、不侵入页面结构、不引用上游私有组件；其二，自有连接与资源随上下文清理，不改变宿主生命周期；其三，上游升级须逐版验证工具、配置、会话、Client 与安装五类契约，运行装配锁定版本并记录摘要。")
    h2_("3.2 控制面")
    p_("控制面采用模块化单体形态，是平台的业务中枢：负责身份与授权判定、应用目录与发布、Work 与 Run 生命周期、调度与派发、工件封存、审计与策略执行。控制面不执行应用业务代码，领域语义由插件承载。")
    t_(["状态", "含义", "状态", "含义"], [
        ["QUEUED", "已创建待调度", "FINALIZING", "收尾中"],
        ["STARTING", "启动中", "CANCELLING", "取消中"],
        ["RUNNING", "执行中", "SUCCEEDED", "成功"],
        ["WAITING_FOR_USER", "等待用户决定", "FAILED", "失败"],
        ["终态前守护", "收尾屏障核验", "CANCELLED", "已取消"],
        ["派发认领", "持久认领与纪元", "UNKNOWN", "结局不明待对账"],
    ], [18, 32, 18, 32])
    p_("运行合同要点：同一 Work 首期最多一个非终态 Run；重试即新 Run、新目录、新根会话；UNKNOWN 不自动重试，先对账；取消不是回滚，外部写入与进程结局不足记 UNKNOWN。")
    p_("调度器随控制面进程运行，默认 5 秒一轮取出排队 Run；执行器支持进程内与独立子进程两种形态，子进程形态以 NDJSON 与父进程双向通信，并由操作系统级监督记录进程树退出证据。")
    h2_("3.3 知识服务")
    p_("知识服务按部署数据单元部署，是知识数据的唯一写者，负责修订、事件链、验证回执、发布与指针、绑定、检索与反馈账本。知识分为六层：")
    t_(["层", "内容"], [
        ["L0 语料", "文档分片（附行号与摘要）、插件种子、运行引用、多语言术语表"],
        ["L1 知识对象", "修订不可变，含标签、claims 与来源"],
        ["L2 索引与检索", "作用域预过滤、全文召回、别名与标签扩展、混合重排、证据装配"],
        ["L3 验证与激活", "验证请求、独立执行、回执核验、状态提交"],
        ["L4 租户与授权", "主体派生作用域、分区预过滤，工具参数不构成授权"],
        ["L5 消费面", "智能体检索工具、工作台证据面板、Run 内固定快照检索"],
    ], [20, 80])
    p_("四类对象必须分开且不互相替代：会话记录、运行事实、文档语料、方法知识。知识库只保存方法知识（什么现象、为什么、怎么改、何时适用、如何证明），运行事实与会话以引用加摘要方式关联，不镜像正文。")
    t_(["维度", "取值"], [
        ["范围 Scope", "shared / plugin / project，归属与可见性"],
        ["种类 Kind", "technical_method / edc_method / scenario_method / project_decision"],
        ["状态 State", "CANDIDATE / ACTIVE / CONFLICT / SUPERSEDED / REVOKED"],
        ["上下文 Context", "插件、项目、场景、EDC 族、组织、地区、语言，缺一拒写"],
        ["场景族", "visit-applicability、date-window、visit-design、form-design、field-design、rule-design"],
        ["页集合", "EC、FEC、MR、Dynamic、FORMAT"],
    ], [22, 78])
    p_("检索链依次为：Run 固定快照，只取 ACTIVE，槽位可满足性，场景族，主题标签，版本新旧，最后标出缺失槽位与冲突，不跨范围兜底。零命中必须如实为零并返回结构化原因（快照为空、全部被排除、过滤后为空），不回落全库最新若干条。EDC 适用性按声明收窄：声明含项目族才命中，声明为 any 或空则通配命中且排序靠后，排除后为零就如实为零。")
    p_("知识激活设两道门：其一为已安装验证套件的 claims 与覆盖回执，要求验证域身份、真实进程退出证据、前置条件与正反例边界用例齐全、claims 全覆盖；其二为操作者证据验收入口。会话内模型工具面恒不允许激活知识。激活层级四档如实标注：TOOL_REGRESSION_ONLY（工具回归通过）、CONTENT_CLAIMS（全部 claim 被用例覆盖并通过）、PROJECT_DECISION（项目裁定）、BUSINESS_REVIEW（业务复核，不由知识状态推导）。")
    p_("跨项目晋升不是修改范围，而是“新标识＋去项目化＋重新验证”。知识有三种形态：卡片（给人读、给模型检索的方法知识）、判定卡与检查清单（可确定性执行的结构化判据）、技能（带工具的程序性知识）；从卡片升级到判定卡或技能走软件变更与发布流程。出厂种子知识 46 条（dm-dvp 23、dm-listing 6、dm-participants 10、dm-viz 7），其余由学习闭环沉淀。")
    h2_("3.4 企业工作台")
    p_("工作台以 platform-workbench 为唯一员工工作台插件：宿主侧作为插件装配进上游 Web 宿主，以固定前缀代理企业操作到控制面并写入模型路由；浏览器侧经公共插槽注入企业左栏与工作页。工作台不复制事件日志、不实现第二个对话内核，中心永远是原生会话。")
    p_("工作页布局：左侧是工作导航；中心是该 Work 绑定的原生会话；运行记录只在右栏，显示输入、执行、结果与复核。点选历史 Run 只切换右栏上下文，不替换会话、不向模型发送消息。应用目录按授权列出应用并支持搜索，应用入口由发布登记投影，不为每个应用增加侧栏按钮。")
    p_("视图贡献采用声明式合同：创建表单由发布参数 schema 驱动并由服务端重验；右栏展示块只引用平台已授权返回的运行事实、检查回执与工件摘要；动作只引用平台已有动作类别，是否显示以服务端授予的能力为准。业务插件不新增前端路由或注册组件，新增业务入口是发布数据而不是代码。")
    h2_("3.5 插件体系")
    p_("平台以六个概念承接插件与应用，彼此不能混用：")
    t_(["概念", "定义"], [
        ["PluginPackage", "可发布的 DSH 技术插件包，提供工具、技能、知识、连接或运行能力"],
        ["Capability", "有版本、输入输出与依赖的能力，例如规则诊断或工作簿读取"],
        ["Application", "员工可发现和使用的业务应用，拥有工作方式与成果定义"],
        ["ApplicationRelease", "某应用可部署、可审计的不可变发布版本"],
        ["RuntimeBundle", "一组明确版本的 DSH、插件、依赖与 profile 装配产物"],
        ["Scenario", "任务场景：输入角色、默认队形、风险等级、自治档位与知识策略"],
    ], [26, 74])
    p_("三份清单分开管理：企业可发现的应用目录、服务器批准安装的插件清单、单次任务实际启用的能力集合，各有不同作用与授权。目录可以容纳上百插件，但单次 Run 只采用发布时已解析并批准的依赖闭包，启动时只核对而不重新选择提供者；不按插件数量建服务或数据库。")
    t_(["插件", "业务域"], [
        ["dm-dvp", "临床数据验证计划（DVP）：模板工作簿解析、fire-when 逻辑校验、正反例与边界用例候选、规则渲染为 EDC 配置参考"],
        ["dm-listing", "临床数据列表（Listing）：Manual、Medical、Report、PK 四类"],
        ["dm-participants", "RBQM 参与者档案图表设计与交付"],
        ["dm-viz", "临床图表设计与交付"],
        ["edc-build", "EDC 构建：面向具体 EDC 系统的构建与配置适配"],
    ], [22, 78])
    h2_("3.6 应用注册与场景装配")
    p_("应用发布解析为不可变执行计划：登记源码与构建身份，解析唯一提供者与传递依赖，生成可重算的 RuntimeBundle 清单与 ExecutionPlan，形成 ApplicationRelease；计划摘要（planDigest）与发布摘要（releaseDigest）两级固定，批准绑定发布摘要。冲突、缺依赖与不兼容在发布期拒绝；启动不允许最新版本、未声明回退或临时安装。")
    p_("员工准入组合为插件版本、场景、项目、人员权限与风险等级五元组，再核对不可变发布、区域、模型出口、数据授权与封禁状态；服务端对目录、深链接、会话、输入与答复、派发与工件下载分别判定。场景注册表声明场景标识、适用应用、输入工件类型、交付物类型、合著结构、默认队形、必备角色（下限）与允许角色（上限）、独立性约束、风险等级、默认自治档位、预算与知识策略；首批场景包括 dvp.produce、dvp.revise、listing.produce、listing.rerun-batch、participants.produce。")

    h1_("4 核心机制设计")
    h2_("4.1 Run 生命周期与持久任务")
    p_("Run 是平台受控执行的基本单元。Work 保存业务目标与原始发布绑定；每次创建 Run 冻结应用发布、输入批次、模型路线与选项、知识引用、工作区与授权证据引用。运行事实与状态归控制面，上游原生会话只提供执行观察，不作为业务真源。")
    p_("对具有外部副作用的持久任务，平台采用持久意图协议：业务数据与命令 outbox 在同一事务写入；以组织、地区、实体、动作、业务版本与意图键防重，辅以规范摘要判定冲突。判定语义如下：")
    t_(["情形", "判定语义"], [
        ["同意图键同摘要", "DUPLICATE：重复提交，不入队"],
        ["同意图键异摘要", "RUN_COMMAND_INTENT_CONFLICT：意图冲突，零写入，不以冲突状态对象名义吞掉"],
        ["原行效果 UNKNOWN 且同摘要重发", "返回 UNKNOWN（EFFECT_UNKNOWN）：不入队、不覆盖原行，进入对账"],
    ], [40, 60])
    p_("命令处理流程为：业务事务（写业务行与 outbox，同事务提交）→ 逐租户调度（按组织、实体类型、实体标识串行，同实体有更早未完成行则不出队、不可认领；单租户失败记审计后继续）→ 围栏执行（每事务注入租户上下文；认领纪元与认领者复核，不符即 FENCED、零写入）→ 处理成功落 DONE → 确认（ACK，前置条件为 DONE 且认领纪元与租户范围匹配）。已成功未确认的任务不能盲重放；不能确认进入 UNKNOWN 对账，不折叠为重复。")
    p_("围栏延伸到副作用目标：知识绑定等本地写回与台账同事务完成；续租与纪元复核必须落到实际副作用目标，而不是停留在消息层。")
    h2_("4.2 请求准入与围栏")
    p_("所有业务请求经服务端鉴权后进入控制面：控制面是策略与授权的唯一判定点，对目录、深链接、会话、输入与答复、派发与工件下载逐入口判定；工具参数中的主体、项目、路径、Run 与会话标识只是资源引用，不构成授权。创建请求携带幂等键防止重复提交；调度与派发使用持久认领与 fencing 纪元，重复投递与并发派发不产生第二个执行者。")
    p_("副作用无法靠消息去重获得普遍的恰好一次保证：数据库命令以唯一约束与意图键实现幂等；外部执行、发送与覆盖必须有明确的副作用键、结果回执与未知结局处置。不以收到输入回执推导业务成功，不以停止请求已发出填写已停止。")
    h2_("4.3 身份认证与租户上下文")
    p_("身份必须由可信传输上下文验证后派生（基于签名断言校验），拒绝缺失、过期、不可信、跨组织与非成员请求；企业统一身份认证与项目目录是授权源，客户端传来的标识只是资源引用。主体种类（操作者、服务、智能体、验证域、员工）回答这次调用被谁授权，临床岗位回答这件事是谁的专业，二者不互相推导。")
    p_("租户上下文逐事务注入：租户事务包装统一收口，每个事务设置应用级租户变量（app.org_id），事务体内先核租户非空，缺失即拒绝。租户表统一登记行级安全（RLS）策略，策略带 with check（org_id 等于当前租户）；持久命令表与召回表均已迁入租户行级安全。在更高权限连接导致行级安全过滤失效的场景下，消费侧按行归属做第二道防线，逐行核对本租户归属，越界行零写入跳过。")
    p_("每 Run 使用短期服务身份与凭据引用（secretRef），限制获准项目、数据位置、模型与接口；凭据正文不进入计划、提示词、工件或摘要日志。")
    h2_("4.4 知识绑定与固定快照")
    p_("Run 创建时按部署策略完成知识绑定，绑定模式三态：")
    t_(["模式", "行为"], [
        ["service", "进程内同步绑定器向知识权威登记，产生带绑定标识、纪元与时效的绑定，派发前复核"],
        ["development-double", "开发替身模式：绑定文件写入作业目录，控制面只读打开知识库；装配点以环境变量显式标记"],
        ["unconfigured", "不绑定；声明知识策略的应用在未配置时拒绝创建"],
    ], [24, 76])
    p_("绑定统一到服务模式是目标形态：先向知识服务取得有版本、有时效的绑定，Run 提交时保留确定引用；失败走幂等补偿或待处理，不在本地写事务内做网络调用。")
    p_("每个 Run 固定知识快照摘要：Run 内检索只返回快照内修订，新修订标记为快照外；知识更新不静默改变在途运行的方法结论；成果证据记录快照摘要；快照内含已撤回记录时，Run 详情显示“引用已撤回”横幅并给出重新评估入口。")
    h2_("4.5 学习闭环、发布撤回与召回")
    p_("学习闭环链路为：运行事实 → 学习个案 → 安全捕获 → 候选 → 验证回执 → 激活 → 发布与指针 → Run 绑定 → 检索 → 采用 → 反馈。失败与纠正自动开立学习个案，成功轮也开个案但不自动激活（占学习预算上限 20%）；卫生检查器对候选做受限形状与敏感内容负例检查，不合格即拒。反馈账本记录检索、采用、验证与纠正事件，使用账补齐项目、场景、角色与 EDC 族维度，支撑战绩与覆盖统计。")
    p_("撤销与召回分三个独立域，全部落在持久存储并带租户边界（组织与地区）：")
    t_(["域", "机制"], [
        ["知识反馈阈值撤销", "纠正达阈值自动撤销（REVOKED）：被撤销记录立即退出默认检索，仍可追查；受影响 Run 的快照不静默修改"],
        ["发布撤回", "撤回水位表以（org_id、region、release_id）复合主键持久化；权威撤回调用幂等，已撤回按已撤回继续补本地水位；交付最终事务内先对水位行加锁（FOR UPDATE）再更新交付包，撤回阻断后续交付且不回滚历史交付事实；水位落库退避（50/200/800 毫秒）全败后记持久审计事件；对账拍从持久审计取候选补记，只 upsert 不删除，不使用内存队列"],
        ["用户交付召回", "召回请求表以（org_id、region、缺陷摘要）为主键：同键同影响 DUPLICATE，同键异影响整体回滚并抛冲突；影响结论冻结后与审计同事务落表；越权包按主体可见性过滤、跳过并计入排除数，不暴露包标识；调度器召回拍仅从 PENDING 认领（尝试数与纪元递增、置 CLAIMED），发布影响（受影响 Run 补业务复核发现）后写审计并置 DONE，失败回 PENDING 或超限置 DEAD；消费拍不修改历史 Run 与既有交付事实，未知临床动作停在可审计待办，不代用户撤包或外发"],
    ], [18, 82])
    h2_("4.6 审计与可观测")
    p_("平台审计采用哈希链与库外锚点：审计事件顺序追加，链头锚点落在库外受控位置并纳入备份清单；参与哈希的列保持原字节口径，并发追加显式串行化；序号只增，支持回放检测。")
    p_("审计记录关联主体与组织、可信断言或授权摘要、项目、Work 与 Run、发布与执行计划、执行域与纪元、根与子会话引用、输入幂等键、事件位置、工件与知识修订；记录请求、授权结局、投递与消费、取消、进程退出、封存、复核、发布与回滚撤回等事件，不复制整份会话正文作为第二权威库。自动放行、激活、升档各有专门审计事件，可按决定类型检索并进入抽检。")
    p_("可观测口径：运行失败与不明原因在汇聚点落发现（finding）与日志；运行尝试提供只读查询端点；没有数据的指标如实标注 UNKNOWN 或 NOT_RUN，不把缺失填零。")
    h2_("4.7 恢复与异常处置")
    p_("异常处置遵循七条总则：异常先落到状态；智能体能处置的默认处置（重试、降级、绕行不问人，但不越过权限与不可逆边界）；任何等待都有超时出口；任何死局都有打破机制；预算是硬边界；撤回可级联；自主处置全部留审计并进入抽检。异常处置目录分六类：")
    t_(["类别", "覆盖的突发情况（示例）"], [
        ["模型行为", "空回复与畸形回复、跑偏与循环调用、超大文件与上下文超限、编造引用、输入夹带指令、模型网关故障与限流、模型升级后质量回退"],
        ["多角色编排", "角色步骤失败或超时、交接件缺失不合约或过期、供稿岗位意见对立、生产者与复核者僵局、决定包无人应答、用户中途取消、队形预算耗尽、计划成环、编排者自身失败"],
        ["知识", "检索零命中（如实为零）、两条知识互相矛盾、运行中知识被撤回、知识服务不可用（创建期失败关闭）、知识投毒（撤回并级联影响面）"],
        ["输入与数据", "输入缺失与版本不一致、文件不可读或加密、意外出现受试者级数据（立即停止并隔离）、项目档案抽取低置信（只进草稿）、输入中途更新"],
        ["平台与基础设施", "控制面崩溃与宿主重启（租约过期自动对账）、重复派发（持久认领唯一）、进程树残留（树杀并记 UNKNOWN）、库损坏与磁盘满（按备份恢复手册）、网络分区、凭据泄露与权限撤销、上游升级破坏性变更、全局停止开关"],
        ["业务与组织", "已放行交付物发现缺陷（召回链反查同源交付物）、签署岗位缺位（能力保持关闭）、租户策略配错（越界拒绝保存）、自主决定出错（回滚并降档）、自主决定事后可查"],
    ], [18, 82])
    p_("重启恢复：控制面重启后等待旧实例写者租约过期（租约 TTL 30 秒）再接管；控制面崩溃后按租约与收尾屏障自动对账，有证据的落 FAILED 或 CANCELLED，证据不足记 UNKNOWN 等待操作者确认，不静默重试。生产者与复核者僵局由换模型族的仲裁 Run 只裁单条发现；仍不能定的生成 A1 决定包交人，带双方证据。")
    h2_("4.8 资源预算与隔离运行")
    p_("平台对隔离资源实行机器级运行所有权管理，生命周期为：取全机互斥锁（锁文件以独占方式原子创建，覆盖实例创建前至退出回收）→ 启动隔离 PostgreSQL 实例并做实例身份核验（解析 postmaster.pid 前四行并核对进程全路径与启动时间，不能凭 PID 消失或端口无监听判定实例消亡）→ 执行受管子命令（超时可配）→ 确认本轮停止才回收（目录清除且锁释放都成功才记已回收；身份不确定则隔离保留并失败）→ 释放锁。启动路径不扫描、不清理任何历史目录。")
    p_("陈旧锁按五条件回收：属主匹配、运行标识形态合法、运行目录已消失、落锁超过 24 小时、令牌非空；回收认领以原子改名执行，误挪合法锁以硬链接原样放回；锁文件建硬链接锚并在释放前复核身份，仅卷不支持硬链接时降级为文件号比对并告警。")
    t_(["盘预算项（整卷口径每轮重置，超限中止）", "数值"], [
        ["预留可用空间下限", "8 GiB"],
        ["本轮增长上限", "4 GiB"],
        ["非系统库数量峰值上限", "64"],
        ["建库前可用空间要求", "12 GiB"],
    ], [64, 36])
    p_("子命令超时默认 30 分钟、上限 4 小时，可经环境变量覆盖，非法值回落默认并告警；无进展熔断参数如下，超过即熔断并给出原因码：")
    t_(["熔断参数", "默认值"], [
        ["无进展步数上限", "40 步（可配置）"],
        ["派发累计时长上限", "900 秒"],
        ["产物停滞判定窗", "300 秒"],
        ["连续相同工具与参数调用上限", "3 次"],
    ], [55, 45])
    p_("模型网关重派：重派原因携带错误类别与底层错误脱敏摘要（截 160 字符），最多重试 2 次，退避有界；不静默更换模型，备选模型由计划或用户显式指定并走新 Run。")
    t_(["级别", "名称", "隔离", "承载"], [
        ["D0", "控制进程内", "无隔离，仅限低风险", "进程内执行路径"],
        ["D1", "受管 worker", "低权账户、访问控制与作业对象", "生产者角色"],
        ["D2", "队形内独立 Run", "独立会话、独立知识绑定、独立可见面、角色级凭据", "供稿与独立复核角色"],
        ["D3", "独立验证域", "平台签发的验证域身份", "激活回执执行"],
    ], [8, 20, 46, 26])
    p_("执行隔离基线为低权账户、文件系统访问控制与作业对象三件套，目标形态为容器或虚拟机；独立进程与目录链接不算沙箱，正式环境必须在目标操作系统下验证目录、网络、资源与进程树隔离。测试准入统一到连接边界：连接构造时强制围栏判定（目标须为本轮隔离实例且库名属本轮族），普通测试采用固定槽位、预建 schema 与事务回滚，库与持久 schema 上限不随用例增长。")

    h1_("5 数据架构")
    h2_("5.1 存储总览")
    p_("平台采用 PostgreSQL 作为唯一现役存储后端（早期文件库方案已退役）。部署形态为每区域一个 PostgreSQL 集群；控制面与知识服务各用独立数据库，并保留拿错库防护（库级标识与应用标识精确比对）。")
    t_(["库", "归属", "权威数据"], [
        ["控制库", "控制面", "项目与应用目录、Work 与 Run、发布与指针、工件摘要、审计、持久任务队列、撤回水位与召回请求"],
        ["知识库", "知识服务", "知识修订与事件链、验证回执、发布与绑定、检索索引、反馈账本"],
        ["身份与目录数据", "企业身份源", "人员、组织、项目成员关系与授权（由企业 SSO 与项目目录提供）"],
    ], [16, 16, 68])
    p_("大对象不进库：工件、模板资产与会话保持文件或对象存储语义，库里只放元数据与摘要。")
    h2_("5.2 单一写者与跨库一致性")
    p_("“一个可写存储单元一个写者”的不变量在 PostgreSQL 下由数据库角色与授权强制：控制面的连接对知识库没有写权限，知识库写权限只授予知识服务的连接角色；会话内工具面的进程内直连模式一并收口。")
    p_("控制库与知识库是独立数据库，跨库事务不存在：Run 与绑定、发布之间的引用一致性靠事务 outbox 与幂等补偿保证，不以分布式事务或双写假设替代。")
    h2_("5.3 租户与行级安全")
    p_("org_id 是分区与行级安全键：所有租户表带 org_id 并登记行级安全策略（含 with check），共享记录归属平台组织并需平台写角色。作用域从已验证主体与项目成员关系派生，SQL 预过滤先行；跨租户访问返回不存在，不泄露对象存在性。region 是物理分区标识，跨区不共享可写库，跨区复制生成新记录并以来源引用关联。")
    h2_("5.4 Schema 与迁移")
    p_("schema 变更走版本化迁移阶梯：全量 schema 与阶梯迁移并存，阶梯采用幂等守卫（条件重建约束、只补列不改行）；存量变更（如复合主键重建、补列默认值）以条件判断避免重复执行。隔离环境的派生库以固定前缀加绝对路径摘要命名，同一路径跨进程、跨重启命中同名库；模板库以 schema 摘要命名，schema 变更即换模板；历史库可经显式映射环境变量绑定，绝不猜测迁移或静默新建。")
    h2_("5.5 快照与事务")
    p_("只读消费采用同一快照契约：只读连接以可重复读事务取得一致快照，承载发布指针与偏好的读取。事务与连接绑定：连接池下一个事务必须钉在同一连接上（独占连接或上下文传递）。审计链等读改写路径在并发下显式串行化（链头行锁或咨询锁），并以唯一索引处理冲突重试。")
    h2_("5.6 备份与恢复")
    p_("备份采用时间点恢复加定期逻辑导出；备份清单记录字节数与摘要，校验时复算摘要并做快速一致性检查与关键表存在性检查；恢复按先校验、清理侧车文件、暂存改名、失败回滚的流程执行，恢复演练是存储切换与运维的前置条件。审计锚点文件纳入备份；时间点恢复之后按经批准的重设基线流程对齐，否则后续落锚会因回放检测失败关闭。")
    h2_("5.7 检索与索引")
    p_("中文全文检索选型不预设：候选方案包括 pg_trgm、pg_bigm、PGroonga 与分词加 tsvector，由选型测试按召回、排序一致性与编码排序规则固定三项结论决定；查询侧的规范化折叠口径与数据库编码、locale 一并冻结。向量索引首轮不引入，将来只作为可丢弃、可重建的召回投影。检索延迟预算为 p50 不超过 30 毫秒、p95 不超过 120 毫秒，超过预算报预算超限，不以减少候选掩盖。")

    h1_("6 接口与集成")
    h2_("6.1 HTTP API")
    p_("控制面对外提供 HTTP API（统一前缀先鉴权），覆盖约 31 个一级资源、约 120 处方法分发；资源域与代表能力如下：")
    t_(["资源域", "代表能力"], [
        ["目录与发布", "应用检索、应用详情、项目应用清单、发布登记与回滚"],
        ["工作与运行", "创建 Work、追加输入、发起 Run、查询运行、请求取消、重试、运行尝试只读查询（GET /api/runs/:runId/attempts）"],
        ["交互", "业务澄清、工具授权、计划审阅与业务复核请求及应答"],
        ["成果", "工件清单、授权预览、下载、复核登记"],
        ["工作台", "员工目录、项目过滤、默认发布查询"],
    ], [20, 80])
    p_("知识服务提供 45 条业务路由，其中 22 条只收服务身份；操作者证据验收提供独立 HTTP 入口（/acceptance/operator），令牌只从环境变量读取、操作者主体经转发头上行。所有接口请求携带协议版本与幂等键，身份由服务端会话获得，不信任客户端自报主体。")
    h2_("6.2 内部事件与 outbox")
    p_("平台内部以事务 outbox 承载跨组件事件：业务状态变更与事件在同一事务提交，避免状态已变更而事件未发出；消费幂等，重复投递不产生重复状态变化。事件信封字段如下：")
    t_(["字段", "含义"], [
        ["contractVersion", "合同版本"],
        ["eventId", "平台事件标识"],
        ["workId / runId", "归属工作与运行"],
        ["sequence", "工作内稳定序号"],
        ["type", "事件类型"],
        ["source", "来源与引擎会话引用"],
        ["payload", "事件负载"],
    ], [28, 72])
    p_("事件按工作与运行维护稳定游标：断线后按游标补读；事件保留不足时返回快照加新游标，不把丢失伪装成连续。跨引擎不要求全局单序号，引擎日志序号与平台业务序号不混用。")
    h2_("6.3 插件扩展点")
    p_("业务插件以宿主插件形式向运行装配贡献：领域工具与 Skill、知识清单（工具到主题的映射，或显式声明无方法知识及理由）、验证器与验证套件、应用描述与视图贡献；客户端侧经公共插槽注入界面。插件工具不做授权判定（零判定原则）；插件之间不相互引用源码，跨插件消费走声明依赖或平台代理。")
    p_("每插件必须提交知识清单并通过规范检查：业务工具必须映射到知识主题，或显式声明无方法知识并给出具体理由；主题必须能在种子集合或已激活记录中解析。清单缺失或映射缺失在发布检查失败。")
    h2_("6.4 上游模型网关与知识接口")
    p_("企业模型目录保存提供方、适配器与接口类型、模型、限额、版本可见性、可用地区与项目、数据留存政策；员工在获准且通过场景评测的集合中选择，Run 锁定其选择；故障不静默切换到外区或未获准模型。网关重派携带错误类别与脱敏摘要，重试有界。")
    p_("知识接口覆盖快照、绑定、检索、验证请求与回执、发布与撤回：控制面创建 Run 时取得有版本、有时效的绑定；检索接口按作用域预过滤并返回结构化零命中原因；验证回执绑定候选摘要、套件版本、用例集摘要与执行计划摘要，中心核验后以条件更新激活。")

    h1_("7 部署与运行架构")
    h2_("7.1 部署拓扑")
    p_("平台以模块化单体控制面为核心、受管执行域承载运行、区域知识服务为唯一写者；不做每插件微服务，不以插件数量建数据库。进程与组件如下：")
    t_(["组件", "职责", "启动与接入", "监听或连接"], [
        ["控制面", "Run 生命周期、应用与模型目录、审计、调度入口、工作台接口", "api-cli 指定入口与端口，存储经参数指定", "监听指定端口，接口先鉴权"],
        ["调度器", "取出排队 Run 交给执行器", "随控制面启动，默认 5 秒一轮", "进程内调用"],
        ["执行器", "以锁定的上游宿主执行 Run", "进程内，或独立子进程（NDJSON 通信、进程树监督）", "运行目录产物与结果清单"],
        ["知识服务", "知识唯一写者：发布、绑定、回执、审计、学习个案", "authority-cli 加载服务配置", "默认只听本机，部署默认端口 4310"],
        ["工作台宿主插件", "把企业请求代理给控制面、写入模型路由", "作为插件装配进上游 Web 宿主", "固定前缀代理"],
        ["工作台客户端插件", "企业导航、应用目录、工作页与右栏", "浏览器侧插件", "浏览器本地偏好"],
        ["隔离实例包装器", "隔离实例生命周期与资源预算", "由平台工具链按轮拉起", "本机隔离实例"],
    ], [16, 32, 30, 22])
    h2_("7.2 端口与进程")
    p_("端口与进程为部署可配项；开发环境默认端口如下：")
    t_(["服务", "默认端口", "说明"], [
        ["原生 WebUI", "3095", "原生智能体交互宿主"],
        ["控制 API", "3096", "控制面接口"],
        ["本机模型桥", "8788", "本机模型接入桥（开发用）"],
        ["知识服务", "4310", "知识权威服务部署默认端口"],
    ], [30, 18, 52])
    p_("以上为开发配置，不是部署证明；部署端口以目标环境配置为准。")
    h2_("7.3 隔离实例与资源治理")
    p_("平台工具链的隔离 PostgreSQL 实例实行每轮一个实例、全机互斥：基目录固定于盘根专属目录（ec-isolated-pg），互斥锁覆盖实例创建前至退出回收；实例身份核验、确认停止才回收与盘预算（见 4.8 节）构成资源治理基线。验证类目标以固定并发调度（默认并发 6），互斥类目标只派一个工人，整轮只包一次、每轮独立实例。")
    h2_("7.4 启动与健康检查")
    p_("控制面启动强制校验：必须配置控制存储 PostgreSQL 连接（配置项或环境变量 EC_CLINICAL_PG_URL），缺失拒绝启动；启动过程打印实际连接目标与关键表行数，注册应用时对插件清单做真实校验，校验不过即启动失败。工作台就绪以就绪日志与监听端口为信号，健康检查等待控制面端口可连；重启流程先等待旧实例写者租约过期（TTL 30 秒）再拉起，避免双写者。启动前校验模型凭据与 worker profile 就绪。")
    h2_("7.5 运维与监控")
    p_("监控覆盖队列年龄、启动与执行时延、UNKNOWN 数量、结算失败、封存率、实际模型用量、候选积压、QC 缺陷与撤权时效；缺失数据标注 UNKNOWN 或 NOT_RUN，不填零。运维变更、发布批准、知识共享写入与死信重放按角色分权；平台负责人或运维可一键将全部自动档位降为人工档位（全局停止开关），在途 Run 收口、不派新活，解除须再次确认。")
    t_(["主要配置项", "作用", "默认值"], [
        ["EC_CLINICAL_PG_URL", "控制存储连接基址（亦作知识库回落）", "无（缺配置拒绝启动）"],
        ["EC_CLINICAL_PG_DB_MAP", "绝对路径到历史控制库的显式绑定", "未设，按派生命名"],
        ["EC_ISOLATED_PG_COMMAND_TIMEOUT_MS", "隔离实例子命令超时", "30 分钟（上限 4 小时）"],
        ["DSH_DEVELOPMENT_DOUBLE", "显式标记开发替身（装配点注入）", "未设，不豁免"],
        ["DSH_NO_PROGRESS_MAX_STEPS", "无进展熔断步数", "40"],
        ["DSH_NO_PROGRESS_MAX_DURATION_MS", "派发累计时长上限", "900000 毫秒"],
        ["DSH_NO_PROGRESS_ARTIFACT_STALL_MS", "产物停滞判定窗", "300000 毫秒"],
        ["DSH_NO_PROGRESS_MAX_IDENTICAL_CALLS", "连续相同调用上限", "3"],
        ["EC_TEST_PG_RUN", "本轮隔离实例运行标志", "未设"],
    ], [34, 40, 26])

    h1_("8 安全与合规设计")
    h2_("8.1 身份与授权")
    p_("身份由可信传输上下文派生并校验签名断言；企业统一身份认证、项目目录与数据接口是授权源，IT 负责数据源安全，平台独立完成自己的身份与项目归属检查。一个主体的有效权限是用户权限、项目授权、应用批准能力与执行域限制的交集；模型或插件提出请求不能扩大权限。数字角色权限上限为发起人授权与角色工具面的交集，控制面为每个角色步骤签发角色级凭据，工具面与数据可见面都写在凭据里并在执行前校验；角色自称不改变凭据。")
    p_("授权有实效：目录查询或启动时的一次授权不等于持续许可；撤权后停止新输入、问答与下载，持久化取消意图并通知监督器停止进程树；不能证明已停止时保留 UNKNOWN。")
    h2_("8.2 租户隔离与数据保护")
    t_(["数据面", "目标措施"], [
        ["项目资料", "授权决定位置；执行域只可访问获准资源；防路径遍历与符号链接逃逸"],
        ["安装与配置", "部署身份只写、执行身份只读；批准字节与有效装配核验"],
        ["会话与临时文件", "每 Run 专属目录与运行根；后代谱系与受管工作目录"],
        ["模型与接口出口", "获准端点、驻留政策、受限网络与短期凭据"],
        ["知识", "组织、地区、项目由身份派生并查询前过滤；唯一写者"],
        ["成果与下载", "平台核对后封存不可变修订；当前授权控制下载"],
        ["日志与备份", "最小化、受控访问、加密与保留策略、受管恢复"],
    ], [22, 78])
    p_("凭据与密钥不进入计划、提示词、工件、清单或事件负载；诊断日志保留实际错误用于修错但受企业权限控制，必要截断必须标明；意外出现受试者级数据时立即停止相关步骤、隔离片段、不写入产物与知识并告警。遥测不上传资料正文与密钥。")
    h2_("8.3 风险分级与人工复核")
    t_(["级别", "示例用途", "开放与复核要求"], [
        ["R0 参考/合成", "非敏感参考检索、合成演示", "保留来源与限制；禁止借此接入真实项目数据"],
        ["R1 可逆内部草稿", "获准项目解析、程序草稿、探索性图表", "专属工作区、可复跑、标明草稿"],
        ["R2 项目交付候选", "用于项目交付的程序或报告候选", "固定输入与版本、独立 QC、适用性检查与负责人批准"],
        ["R3 高影响/不可逆", "外发、正式临床决策支持、受监管或不可逆动作", "单独政策与明确人工放行、职责分离；未批准即阻断"],
    ], [18, 34, 48])
    p_("人工复核记录绑定输入、Run、应用、知识与模型基线及不可变工件修订；后续工件变更使原批准不能覆盖新修订。知识技术激活、受众发布、工件 QC 与临床批准是四种不同状态，分开存储和展示，没有泛化的已验证标签。")
    h2_("8.4 治理签核与审计")
    p_("治理签核按机器可判定与须人签署二分：机器可判定项（测试通过、门禁通过、schema 合法、摘要一致、计数一致、零残留）由平台凭确定性回执自决；须人判断或担责的项（业务 QC、真实环境验收、安全复核、许可、试点批准）保留具名签署，代理主体不能签。审计链与库外锚点保证操作可回查（见 4.6 节）；审计存储的访问、保留与防篡改措施按部署证据落实。")
    h2_("8.5 智能体威胁模型")
    p_("对照智能体应用风险模型，平台逐类建立控制：")
    t_(["风险", "控制"], [
        ["目标劫持（输入夹带指令）", "输入内容一律作数据不作指令；工具调用超出角色工具面即拒绝；偏离计划检测"],
        ["工具滥用", "角色级凭据；工具面按角色最小化；越权调用留审计"],
        ["身份与权限滥用", "权限上限为发起人授权与角色工具面的交集，并强制执行"],
        ["供应链投毒", "锁定装配与摘要；用例草案须具名批准并签版本；软件物料清单"],
        ["意外代码执行", "执行域分级；低权账户与访问控制；验证只在独立验证域执行"],
        ["记忆与上下文投毒", "候选不进生产检索；激活只凭确定性验证；撤回可级联"],
        ["智能体间通信不安全", "交接件封存，带来源修订号与摘要，接收方校验"],
        ["级联失败", "降级表、收尾屏障、影响面查询"],
        ["利用人的信任", "决定包必须带反方证据；同意率与审阅时长进入抽检"],
        ["失控智能体", "编排计划过控制面合约校验；档位只有人能改；全局停止开关"],
    ], [30, 70])
    h2_("8.6 临床与知识治理")
    p_("平台按用途与风险、可追溯需求、风险对应的验证、批准发布、在用复核与变更控制的次序建立控制；首期业务插件只产出候选，不自动修改 EDC、不自动发质疑、不锁库、不提交监管材料、不替代最终判断。知识激活的诚实层级（见 3.3 节）保证不把技术验证表述为业务验收。GxP、电子记录与电子签名是否适用由公司质量与法规职能按用途与目标地区判定；平台提供可追溯的批准记录与证据链，不自行声明合规。")

    h1_("9 非功能设计")
    h2_("9.1 性能")
    p_("检索延迟预算为 p50 不超过 30 毫秒、p95 不超过 120 毫秒（启用向量召回后总预算不超过 250 毫秒）；目录与索引检索先用关系数据库索引与全文检索，没有实际需求不先上向量库、独立搜索集群或消息中间件。合著队形的成本有上限：token 不超过主路径 5 倍、耗时不超过 3 倍，超限停止派发新步骤，并以下调岗位、并行供稿、不适用岗位不进场与更经济的模型控制成本。")
    h2_("9.2 可靠性")
    p_("幂等与对账构成可靠性基线：创建与命令携带幂等键；副作用以意图键与围栏保护；结局不明记 UNKNOWN 并对账，不盲重放。预算是硬边界，耗尽按预定降级顺序收口：先停会诊角色，再停第二轮自修，再停可降级的供稿岗位并由主笔补位标注；确定性校验、来源清单与独立复核不在降级之列，复核未执行不放行。任何等待有超时出口、任何死局有打破机制（见 4.7 节）。备份与恢复（见 5.6 节）支撑故障恢复；重启后凭租约与对账恢复一致状态。")
    h2_("9.3 可扩展性")
    p_("模块化单体优先：应用目录、项目、调度可同服务部署，执行代码的 worker 单独管理；规模化后只按观测拆分，共享持久化与队列取决于并发与故障恢复，第二区域取决于驻留与业务需求，向量检索取决于黄金集与负载证据。目录可容纳上百插件；不把全部插件装进每次运行；首期不建通用工作流引擎、插件市场、向量集群或每插件微服务。")
    h2_("9.4 可维护性")
    p_("仓库采用逐包构建与显式依赖声明，平台包不引用业务插件源码、插件之间不相互引用内部实现；新增存储访问限定在存储接口内，只用目标引擎共有的语法子集；存储行为以引擎无关的合同测试冻结（约束、幂等、事务回滚、快照一致性）；文档收口为单一架构入口，历史文档标注代际与被取代关系。")
    h2_("9.5 可移植性与多 EDC")
    p_("方法知识不绑定具体 EDC：知识声明适用的 EDC 族（具体族列表或 any 通配），命中规则为声明优先、族内优先、通配靠后、不跨范围兜底；落到某个 EDC 的写法由渲染适配层负责。项目档案（EDC 族与版本、研究类型、分期、设计、访视结构摘要、治疗领域、交付语言、方案与 ALS 版本）由插件工具从方案与 ALS 自动抽取、带证据写入控制面项目域；低置信值只进草稿，不用于知识收窄或路由。更换 EDC 族的项目无需修改平台核心。")
    h2_("9.6 国际化")
    p_("多语言是一等公民：语言是记录的一个面（主语言、已撰写语言、别名与译文状态），不为每种语言建一套记录；术语表维护同一概念的多语言映射；译文记录来源修订，主语言变更即令译文过期并降权标注。日期、数字与时区以规范值（ISO 8601 UTC）存储、按区域显示；错误码稳定、可见文案按区域语言。region 是物理分区与数据驻留边界：区域内放置执行、模型出口、知识、工件、日志与备份，跨区只迁移获准制品与去项目化方法。")

    h1_("10 架构演进与决策记录")
    h2_("10.1 演进路线")
    t_(["阶段", "目标", "出口"], [
        ["0 定基线", "冻结基线、文档收口、控制面补迁移阶梯、存储行为合同测试", "基线提交且全仓门禁通过"],
        ["1a 编排骨架", "场景注册表与合著结构、角色卡、队形执行器、角色级凭据、交接件合同、预算最小集", "一个场景以合著队形跑通，对照评测有改善或收回的结论"],
        ["1b 知识闭环", "项目档案与 EDC 收窄、角色维度进使用账、自动验证触发、绑定统一服务模式", "一条经验走完运行事实、个案、候选、确定性验证、激活、新 Run 采用的闭环"],
        ["1c 自主与界面", "决策权策略与护栏、决定包待办、全局停止开关、抽检、数字团队视图", "A1 决定包全程可追溯；抽检与停止开关有演练"],
        ["2 存储迁移", "PostgreSQL 成唯一写者", "对账零差异；恢复演练通过；检索基线复测"],
        ["3 闭环规模化", "其余队形逐个开放、战绩驱动自治、覆盖矩阵驱动补知识", "至少两个真实项目的缺陷率与人工介入率有前后对比"],
        ["4 多 EDC 与国际化", "EDC 适配器、区域单元、扩展角色", "换一个 EDC 族的项目无需改核心"],
    ], [16, 46, 38])
    h2_("10.2 平台级架构决策（ADR 摘要）")
    t_(["编号", "决策", "要点"], [
        ["ADR-0006", "成功轮开学习个案", "修订 ADR-0005：成功轮自动开个案、不自动激活，占学习预算上限 20%"],
        ["ADR-0007", "存储底座迁移 PostgreSQL", "中心库迁 PostgreSQL；不做长期双实现；全文检索选型不预设"],
        ["ADR-0008", "知识绑定统一服务模式", "文件绑定通道退役，绑定经知识服务登记"],
        ["ADR-0009", "治理签核二分", "机器可判定项凭确定性回执自决；须人担责项保留具名签署"],
        ["ADR-0010", "开发阶段范围批准", "对编排自动恢复、用例草案、自动激活与默认指针四项按范围批准"],
        ["ADR-0011", "首期范围", "同场景内多角色编排先行，跨应用接力按场景注册逐个开放"],
        ["ADR-0012", "交付放行分三层", "开发环境知会后放行；真实项目默认人工批准、战绩达标降档；受监管交付恒人工"],
    ], [14, 28, 58])
    h2_("10.3 架构重构决策（ADR-R01 至 R27 摘要）")
    p_("2026 年 12 月系统级架构重构（W0–W6）形成 27 项架构决策，摘要如下：")
    t_(["编号", "决策", "理由"], [
        ["R01", "同意图键异摘要抛意图冲突并零写入", "调用方不得把冲突当成功"],
        ["R02", "效果 UNKNOWN 时同摘要重发返回 UNKNOWN，不折叠为重复", "副作用不明时重放可能双写"],
        ["R03", "认领谓词排除同实体更早未完成行", "被阻塞行不得进入旧口径更新"],
        ["R04", "调度按授权来源逐租户处理，单租户失败不阻断", "租户上下文须逐事务注入"],
        ["R05", "隔离围栏放宽为同本轮实例且库名属本轮族", "派生库名为固定前缀，逐字比对会误拒"],
        ["R06", "隔离运行内基址取本轮规范、缺库从本轮模板克隆", "围栏与本轮资源绑定"],
        ["R07", "派生库名哈希前对 win32 路径小写归一", "路径大小写不同会连到另一个空库"],
        ["R08", "隔离运行内显式绑定缺库走模板克隆", "保持存储语义单一"],
        ["R09", "撤回水位表改复合租户主键", "撤回权威须带租户边界"],
        ["R10", "队列补记改为持久审计事件，删除内存队列", "内存结构重启丢失"],
        ["R11", "撤回检查移入交付最终事务并对水位行加锁", "消除处理与交付的竞态"],
        ["R12", "对账只 upsert 不删除", "权威未撤的本地行保留"],
        ["R13", "召回遇越权包跳过并计入排除数", "不拒绝整次召回、不暴露包标识"],
        ["R14", "召回请求表以租户加缺陷摘要为主键", "召回请求自身幂等"],
        ["R15", "召回消费拍不做用户授权复核", "入队时已授权；同错误码限频记录"],
        ["R16", "召回消费只产出审计、影响清单与业务复核待办", "不改历史运行与交付、不做临床处置"],
        ["R17", "新增运行尝试只读端点", "观测面补齐"],
        ["R18", "开发替身标记经环境变量在装配点注入", "装配点单点注入"],
        ["R19", "替身部署跳过退出域判定并记警告留痕", "替身架构只能报告运行时进程"],
        ["R20", "无进展上限可经环境变量覆盖", "真实项目默认步数不够"],
        ["R21", "运行失败与不明原因在汇聚点落发现与日志", "失败可观测"],
        ["R22", "网关重派原因携带类别与底层错误摘要", "重派原因可追因"],
        ["R23", "包装器子命令超时可配（默认 30 分钟、上限 4 小时）", "固定硬墙不可配"],
        ["R24", "陈旧锁五条件回收，认领原子改名、锚硬链接复核", "凭 PID 判死亡不可靠"],
        ["R25", "真实场景验收脚手架：真实终态判定、重启等租约、发布指针幂等", "真实场景验收可复跑"],
        ["R26", "知识闭环编排脚本：预算与单步超时可配、失败留证、检索账只读", "闭环证据链可复跑"],
        ["R27", "撤回错修以持久成员目录定因并撤回", "以错误定因为准修正影响面"],
    ], [10, 55, 35])

    h1_("11 附录")
    h2_("11.1 术语表")
    t_(["术语", "含义"], [
        ["上游 DeepSeek Harness（harness）", "智能体运行底座，平台只读复用"],
        ["控制面", "平台业务中枢：身份、目录发布、Work 与 Run、调度、工件、审计"],
        ["知识服务", "区域唯一知识写者：修订、验证、发布、绑定、检索"],
        ["执行域", "一个 Run 的受管执行环境"],
        ["数字角色", "智能体扮演的临床岗位"],
        ["角色卡", "数字角色的静态定义：使命、职责、完成判据、检查清单、决策权"],
        ["知识镜头", "某岗位看得到的知识子集，是既有检索维度的一组取值"],
        ["队形", "一个场景里角色的组成、顺序与交接方式"],
        ["合著结构", "交付物类型的主笔、供稿、交叉审阅、独立复核与裁决岗位声明"],
        ["交接件", "角色步骤之间传递的封存工件，带 schema、来源修订号与摘要"],
        ["队形实例", "一个 Work 内的队形执行账本"],
        ["场景注册表", "场景标识、队形、角色、风险、档位、预算与知识策略的声明"],
        ["候选", "未放行的知识或工件"],
        ["激活层级", "TOOL_REGRESSION_ONLY、CONTENT_CLAIMS、PROJECT_DECISION、BUSINESS_REVIEW"],
        ["知识快照", "Run 固定绑定的知识修订集合与摘要"],
        ["意图键", "持久任务防重的业务键，配合规范摘要判定重复与冲突"],
        ["围栏（fencing）", "以认领纪元核对执行权，不符即拒绝写入"],
        ["outbox", "与业务同事务提交的待发事件表，靠幂等消费保证一致"],
        ["行级安全（RLS）", "数据库按租户变量过滤行的策略"],
        ["决策权档位 A0 至 A3", "不开放、备妥待批、自主知会、全自主"],
        ["执行域分级 D0 至 D3", "控制进程内、受管 worker、独立 Run、独立验证域"],
        ["独立性三类", "确定性验证、独立人工复核、模型审阅"],
        ["决定包", "需人裁决的事项包：证据、选项、推荐与反方证据"],
        ["Work 与 Run", "Work 是员工的业务工作单元，Run 是其中一次受控执行"],
    ], [30, 70])
    h2_("11.2 平台组件清单")
    t_(["组件", "类别", "职责"], [
        ["platform-control", "平台包", "控制面：应用发布注册、执行计划绑定、Run 生命周期与审计"],
        ["platform-knowledge", "平台包", "知识服务：共享持久经验服务及其会话工具面"],
        ["platform-identity", "平台包", "身份断言校验与项目数据访问解析"],
        ["platform-runtime", "平台包", "执行计划解析与运行生命周期内核"],
        ["platform-workbench", "平台包", "原生 WebUI 企业工作台（宿主侧与浏览器侧）"],
        ["platform-workbook", "平台包", "共享 OOXML 工作簿读取"],
        ["platform-viz", "平台包", "共享图表管线核心"],
        ["plugin-client-common", "平台包", "插件客户端公共能力"],
        ["enterprise-workbench", "应用", "早期静态前端（已退役，仅历史只读兼容）"],
        ["dm-dvp", "业务插件", "临床数据验证计划（DVP）"],
        ["dm-listing", "业务插件", "临床数据列表（Listing，Manual、Medical、Report、PK 四类）"],
        ["dm-participants", "业务插件", "RBQM 参与者档案图表"],
        ["dm-viz", "业务插件", "临床图表设计与交付"],
        ["edc-build", "业务插件", "EDC 构建适配"],
    ], [24, 14, 62])
    h2_("11.3 缩略语")
    t_(["缩略语", "全称与含义"], [
        ["ADR", "架构决策记录（Architecture Decision Record）"],
        ["ALS", "注释说明表（Annotated Listing Specification），eCRF 元数据说明"],
        ["CAS", "条件更新（Compare-And-Set）"],
        ["CTMS", "临床试验管理系统（Clinical Trial Management System）"],
        ["DVP", "数据验证计划（Data Validation Plan）"],
        ["EDC", "电子数据采集系统（Electronic Data Capture）"],
        ["eCRF", "电子病例报告表（electronic Case Report Form）"],
        ["FTS", "全文检索（Full-Text Search）"],
        ["GCP", "药物临床试验质量管理规范"],
        ["GxP", "药物研发相关法规族（Good Practice 族）"],
        ["IdP", "身份提供方（Identity Provider）"],
        ["NDJSON", "换行分隔 JSON（Newline-Delimited JSON）"],
        ["QC", "质量控制（Quality Control）"],
        ["RBQM", "基于风险的质量管理（Risk-Based Quality Management）"],
        ["RLS", "行级安全（Row-Level Security）"],
        ["SAP", "统计分析计划（Statistical Analysis Plan）"],
        ["SBOM", "软件物料清单（Software Bill of Materials）"],
        ["Skill", "面向智能体的技能指令包"],
        ["SOP", "标准操作规程（Standard Operating Procedure）"],
        ["TLF", "表格、列表与图形（Tables, Listings, Figures）"],
        ["TTL", "存活时间（Time To Live）"],
    ], [16, 84])

    for kind, val in P:
        if kind == "h1":
            h1(doc, val)
        elif kind == "h2":
            h2(doc, val)
        elif kind == "p":
            body(doc, val)
        elif kind == "t":
            hd, rows, w = val
            add_table(doc, hd, rows, w)

# ---------- 装配 ----------
def main():
    doc = Document()
    setup_styles(doc)
    build_cover(doc)
    doc.add_section(WD_SECTION.NEW_PAGE)
    build_front_matter(doc)
    doc.add_section(WD_SECTION.NEW_PAGE)
    build_body(doc)

    # 缩小两个分节空段落，避免封面溢出
    paras = doc.paragraphs
    mini_para(paras[0])  # 封面表格后的分节段落
    secs = doc.sections
    # 首节（封面）：页码与页眉页脚为空
    set_pg_num(secs[1], "upperRoman", 1)
    add_header(secs[1], "DSH 临床智能体平台 系统架构设计文档（定稿）V1.0")
    add_footer_pagenum(secs[1], "ROMAN")
    set_pg_num(secs[2], "decimal", 1)
    add_header(secs[2], "DSH 临床智能体平台 系统架构设计文档（定稿）V1.0")
    add_footer_pagenum(secs[2], "arabic")
    for s in secs[1:]:
        s.top_margin = tw(1440); s.bottom_margin = tw(1440)
        s.left_margin = tw(1701); s.right_margin = tw(1417)
        s.page_width = tw(11906); s.page_height = tw(16838)

    cp = doc.core_properties
    cp.title = "DSH 临床智能体平台 系统架构设计文档（定稿）V1.0"
    cp.author = "平台架构组"
    cp.subject = "系统架构设计"
    doc.save(OUT)

    # 读回统计
    d2 = Document(OUT)
    heads = [p for p in d2.paragraphs if p.style.name.startswith("Heading")]
    chars = sum(len(p.text) for p in d2.paragraphs)
    tchars = sum(len(c.text) for t in d2.tables for r in t.rows for c in r.cells)
    print("paragraphs:", len(d2.paragraphs))
    print("headings:", len(heads))
    print("tables:", len(d2.tables))
    print("body_chars:", chars, "table_chars:", tchars, "total_chars:", chars + tchars)
    print("sections:", len(d2.sections))
    print("saved:", OUT)

if __name__ == "__main__":
    main()
