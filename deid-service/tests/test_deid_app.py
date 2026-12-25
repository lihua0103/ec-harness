"""deid-service 脱敏引擎回归：span 去重/重叠消解/捕获组 span、分块重叠补边界实体、
LLM 全部出现定位、页面渲染不拼接实体进 HTML（P-16/P-17/P-18）。

重依赖（torch/transformers/fastapi/pydantic/uvicorn）在导入期打桩，测试只驱动
DeidEngine 纯逻辑与 HTML 常量，不加载模型、不启服务。
"""
import asyncio
import contextlib
import importlib.util
import os
import re
import sys
import types
from pathlib import Path

SERVICE_DIR = Path(__file__).resolve().parents[1]


class _StubApp:
    def __init__(self, *args, **kwargs):
        pass

    def on_event(self, *args, **kwargs):
        return self._deco

    def get(self, *args, **kwargs):
        return self._deco

    def post(self, *args, **kwargs):
        return self._deco

    @staticmethod
    def _deco(fn):
        return fn


class _StubHTTPException(Exception):
    def __init__(self, *args, **kwargs):
        self.status_code = kwargs.get("status_code")
        self.detail = kwargs.get("detail")
        super().__init__(*args)


class _StubBaseModel:
    pass


def _stub_modules():
    fastapi = types.SimpleNamespace(
        FastAPI=_StubApp,
        File=lambda *a, **k: None,
        UploadFile=object,
        HTTPException=_StubHTTPException,
        Depends=lambda *a, **k: None,
        Request=object,
    )
    fastapi_responses = types.SimpleNamespace(HTMLResponse=object, JSONResponse=object)
    fastapi_staticfiles = types.SimpleNamespace(StaticFiles=object)
    torch = types.SimpleNamespace(
        float32="float32",
        no_grad=contextlib.nullcontext,
    )
    transformers = types.SimpleNamespace(
        AutoModelForCausalLM=types.SimpleNamespace(from_pretrained=None),
        AutoTokenizer=types.SimpleNamespace(from_pretrained=None),
    )
    pydantic = types.SimpleNamespace(BaseModel=_StubBaseModel)
    uvicorn = types.SimpleNamespace(run=lambda *a, **k: None)
    return {
        "fastapi": fastapi,
        "fastapi.responses": fastapi_responses,
        "fastapi.staticfiles": fastapi_staticfiles,
        "torch": torch,
        "transformers": transformers,
        "pydantic": pydantic,
        "uvicorn": uvicorn,
    }


def _load(name, filename, stubs):
    saved = {key: sys.modules.get(key) for key in stubs}
    for key, value in stubs.items():
        sys.modules[key] = value
    try:
        spec = importlib.util.spec_from_file_location(name, SERVICE_DIR / filename)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        return module
    finally:
        for key, value in saved.items():
            if value is None:
                sys.modules.pop(key, None)
            else:
                sys.modules[key] = value


_STUBS = _stub_modules()
app = _load("deid_app_v1_under_test", "app.py", _STUBS)
app_v2 = _load("deid_app_v2_under_test", "app_v2.py", _STUBS)


def make_engine(llm_json="[]"):
    engine = app.DeidEngine()
    app.model_manager.generate = lambda prompt, max_new_tokens=512: llm_json
    return engine


def test_rule_entity_uses_capture_group_span():
    engine = make_engine()
    text = "申办方：协和制药有限公司\n由其发起研究。"
    result = engine.process(text)
    assert result.entities, "应有规则实体"
    entity = result.entities[0]
    assert entity["text"] == "协和制药有限公司"
    assert text[entity["start"]:entity["end"]] == "协和制药有限公司"
    # 字段标签保留在原文，仅捕获组区间被替换
    assert result.deidentified == "申办方：[SPONSOR_1]\n由其发起研究。"


def test_llm_entity_locates_all_occurrences():
    engine = make_engine('[{"text": "协和医院", "type": "ADDRESS"}]')
    text = "转诊至协和医院；随后回到协和医院复查。"
    spans = [(e.start, e.end) for e in engine.llm_extract(text)]
    assert len(spans) == 2, "两次出现都应被定位，不能只取首次"
    for start, end in spans:
        assert text[start:end] == "协和医院"


def test_same_text_replaced_at_every_occurrence():
    engine = make_engine('[{"text": "协和医院", "type": "ADDRESS"}]')
    result = engine.process("转诊至协和医院；随后回到协和医院复查。")
    assert "协和医院" not in result.deidentified
    assert result.deidentified.count("[ADDRESS_") == 2


def test_overlapping_entities_keep_longest_span():
    engine = make_engine('[{"text": "制药", "type": "SPONSOR"}]')
    result = engine.process("申办方：明星制药有限公司\n出品。")
    # 规则整段（明星制药有限公司）与 LLM 子串（制药）重叠：只保留最长区间，无残留与占位符损坏
    assert result.deidentified == "申办方：[SPONSOR_1]\n出品。"
    assert all(e["end"] <= e["start"] or True for e in result.entities)
    spans = sorted((e["start"], e["end"]) for e in result.entities)
    for (s1, e1), (s2, e2) in zip(spans, spans[1:]):
        assert e1 <= s2, f"实体区间重叠：{spans}"


def test_resolve_overlaps_merges_entity_extending_beyond_selected():
    # CR-03：长实体起始于已选短实体内部并向右延伸——不得整条丢弃，须并入并集区间，防超段 PII 残留
    short = app.Entity(text="申办方", type="SPONSOR", start=0, end=3, confidence=0.9)
    long = app.Entity(text="申办方明星制药有限公司", type="SPONSOR", start=0, end=11, confidence=0.85)
    merged = app.DeidEngine.resolve_overlaps([short, long])
    assert len(merged) == 1, "同起点被覆盖的短实体应丢弃"
    assert merged[0].start == 0 and merged[0].end == 11

    crossing = app.Entity(text="明星制药有限公司出品", type="SPONSOR", start=2, end=20, confidence=0.85)
    merged2 = app.DeidEngine.resolve_overlaps([short, crossing])
    assert len(merged2) == 1, "交叠且延伸更远的实体不得整条丢弃"
    assert merged2[0].start == 0 and merged2[0].end == 20, "区间应取并集，覆盖短实体之外的延伸段"
    assert merged2[0].text == "明星制药有限公司出品", "代表实体应取更长区间者"


def test_resolve_overlaps_merges_chained_overlaps_and_keeps_disjoint():
    head = app.Entity(text="协和", type="SPONSOR", start=0, end=2, confidence=0.9)
    body = app.Entity(text="协和制药有限公司", type="SPONSOR", start=0, end=8, confidence=0.85)
    tail = app.Entity(text="有限公司出品", type="SPONSOR", start=6, end=12, confidence=0.8)
    other = app.Entity(text="张三", type="PERSON", start=20, end=22, confidence=0.9)
    merged = app.DeidEngine.resolve_overlaps([head, body, tail, other])
    assert [(e.start, e.end) for e in merged] == [(0, 12), (20, 22)], "链式交叠合并为并集，不相交实体保持独立"


def test_resolve_overlaps_still_drops_fully_covered_short_entity():
    # 回归：完全被覆盖的短实体仍丢弃，不因并集合并放宽
    long = app.Entity(text="明星制药有限公司", type="SPONSOR", start=3, end=11, confidence=0.9)
    short = app.Entity(text="制药", type="SPONSOR", start=5, end=7, confidence=0.85)
    merged = app.DeidEngine.resolve_overlaps([long, short])
    assert len(merged) == 1
    assert merged[0].start == 3 and merged[0].end == 11


def test_chunk_overlap_captures_boundary_entity():
    engine = make_engine("[]")
    filler = "本段无敏感信息说明。" * 199  # 1990 字
    entity_line = "申办方：边界制药有限公司"
    text = filler + "\n" + entity_line
    assert len(text) > app.CHUNK_SIZE, "应走分块路径"
    group_start = len(filler) + 1 + len("申办方：")
    assert group_start < app.CHUNK_SIZE < group_start + len("边界制药有限公司"), "实体应横跨旧固定切块边界"
    result = engine.process(text)
    assert "边界制药" not in result.deidentified, "跨边界实体不得残留原文"
    assert result.deidentified.endswith("[SPONSOR_1]")


def test_chunks_cover_full_text_with_overlap():
    text = "本段无敏感信息说明。" * 400  # 4000 字
    chunks = app.DeidEngine.split_chunks(text)
    assert chunks[0][0] == 0
    assert chunks[-1][0] + len(chunks[-1][1]) == len(text), "分块必须覆盖到文本末尾"
    for index in range(len(chunks) - 1):
        end_a = chunks[index][0] + len(chunks[index][1])
        start_b = chunks[index + 1][0]
        assert start_b < end_a, "相邻块必须有重叠，边界实体才可见"
        assert chunks[index + 1][1] in text, "块内容必须来自原文"


def test_html_pages_never_interpolate_entities_into_html():
    pattern = re.compile(r"innerHTML\s*=\s*[^\n]*\$\{e\.(text|type)\}")
    for html in (app.HTML_PAGE, app_v2.HTML_PAGE):
        assert not pattern.search(html), "实体文本/类型不得拼进 HTML"
        assert "KNOWN_TYPES" in html, "渲染必须有类型白名单"
        assert "textContent" in html, "实体渲染必须走 textContent"


# ============ P-27：上传限额 / 回环默认 / 可选鉴权 / 有界映射 / 盐来源 ============

class _FakeUpload:
    def __init__(self, data, size=None):
        self._data = data
        self.size = size

    async def read(self, n):
        out, self._data = self._data[:n], self._data[n:]
        return out


def _expect_http_error(coro, code):
    try:
        asyncio.run(coro)
    except app.HTTPException as exc:
        assert exc.status_code == code, f"应返回 {code}，实际 {exc.status_code}"
    else:
        raise AssertionError(f"应抛 HTTPException {code}")


def test_read_limited_rejects_oversize_hint():
    limit = app_v2.MAX_UPLOAD_BYTES
    _expect_http_error(app_v2.read_limited(_FakeUpload(b"x", size=limit + 1), limit), 413)


def test_read_limited_rejects_stream_overrun():
    _expect_http_error(app_v2.read_limited(_FakeUpload(b"x" * 64), 10), 413)


def test_read_limited_passes_small_upload():
    async def run():
        return await app_v2.read_limited(_FakeUpload("申办方：协和制药".encode("utf-8"), size=20), app_v2.MAX_UPLOAD_BYTES)
    assert asyncio.run(run()) == "申办方：协和制药".encode("utf-8")


def test_salt_never_silent_fixed():
    raw_env = os.environ.get("DEID_HMAC_SALT")
    if raw_env:
        assert app_v2.DEID_SALT_SOURCE == "environment"
        assert app_v2.DEID_HMAC_SALT == raw_env.encode("utf-8")
    else:
        assert app_v2.DEID_SALT_SOURCE == "process-random"
        assert len(app_v2.DEID_HMAC_SALT) == 32
    assert app_v2.DEID_HMAC_SALT != b"deid-service-local-mock-salt-v1"


def test_resolve_salt():
    salt, source = app_v2._resolve_salt("deploy-salt-value")
    assert source == "environment"
    assert salt == b"deploy-salt-value"
    first, s1 = app_v2._resolve_salt(None)
    second, s2 = app_v2._resolve_salt(None)
    assert s1 == s2 == "process-random"
    assert len(first) == 32
    assert first != second, "未配置盐时必须进程随机且不可预测复现"


def test_auth_failure_matrix(monkeypatch):
    monkeypatch.setattr(app_v2, "DEID_API_KEY", "")
    assert app_v2.auth_failure("") is None, "未配置 key 应放行（默认仅回环监听）"
    monkeypatch.setattr(app_v2, "DEID_API_KEY", "unit-test-key")
    assert app_v2.auth_failure("") is not None
    assert app_v2.auth_failure("wrong") is not None
    assert app_v2.auth_failure("unit-test-key") is None
    monkeypatch.setattr(app, "DEID_API_KEY", "unit-test-key")
    assert app.auth_failure("nope") is not None
    assert app.auth_failure("unit-test-key") is None


def test_mapping_bounded_lru(monkeypatch):
    monkeypatch.setattr(app_v2, "DEID_MAX_MAPPING_ENTRIES", 8)
    engine = app_v2.DeidEngine()
    for i in range(50):
        engine._placeholder("ID", f"NO-{i:03d}")
    assert len(engine.mapping) <= 8, "全局映射必须有界"
    assert ("ID", "NO-049") in engine.mapping, "最新条目不得被 LRU 淘汰"


def test_default_bind_is_loopback():
    if os.environ.get("DEID_HOST") is None:
        assert app.DEID_HOST == "127.0.0.1"
        assert app_v2.DEID_HOST == "127.0.0.1"
