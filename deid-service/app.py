"""
DeID Service - 本地文档脱敏服务
基于 Qwen2.5-3B-Instruct (CPU) + 规则引擎
"""
import json
import re
import time
import os
import hmac
import tempfile
from pathlib import Path
from typing import List, Dict, Optional
from dataclasses import dataclass, asdict

import torch
from transformers import AutoModelForCausalLM, AutoTokenizer
from fastapi import FastAPI, Depends, File, UploadFile, HTTPException, Request
from fastapi.responses import HTMLResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel
import uvicorn

# ============ 配置 ============
MODEL_NAME = "Qwen/Qwen2.5-3B-Instruct"
MAX_TEXT_LENGTH = 4000  # 单次处理最大文本长度
CHUNK_SIZE = 2000  # 分块处理避免超长
CHUNK_OVERLAP = 200  # 分块重叠：跨边界实体由相邻块的重叠区完整覆盖
SENTENCE_SEPARATORS = ("。", "！", "？", "；", ";", "!", "?", "\n")  # 分块优先落在句/段边界


# ============ 服务安全配置（P-27） ============
def _env_int(name, default):
    """读取整数环境变量；配置非法时显式失败，不静默回退默认。"""
    raw = os.environ.get(name, "").strip()
    if not raw:
        return default
    try:
        return int(raw)
    except ValueError:
        raise SystemExit(f"环境变量 {name}={raw!r} 必须为整数")


MAX_UPLOAD_BYTES = _env_int("DEID_MAX_UPLOAD_BYTES", 10 * 1024 * 1024)
DEID_HOST = os.environ.get("DEID_HOST", "127.0.0.1")
DEID_PORT = _env_int("DEID_PORT", 8088)
DEID_API_KEY = os.environ.get("DEID_API_KEY", "").strip()


def auth_failure(provided):
    """鉴权判定：未配置 DEID_API_KEY 时放行（默认仅回环监听）；配置后要求 X-API-Key 匹配。"""
    if not DEID_API_KEY:
        return None
    if not provided or not hmac.compare_digest(provided, DEID_API_KEY):
        return "缺少或错误的 API Key"
    return None


async def require_api_key(request: Request) -> None:
    reason = auth_failure(request.headers.get("x-api-key", ""))
    if reason:
        raise HTTPException(status_code=401, detail=reason)


async def read_limited(upload, max_bytes):
    """限量读取上传内容：超过 max_bytes 抛 413，不静默截断。"""
    size_hint = getattr(upload, "size", None)
    if size_hint is not None and size_hint > max_bytes:
        raise HTTPException(status_code=413, detail=f"上传超过大小上限 {max_bytes} 字节")
    chunks = []
    total = 0
    while True:
        chunk = await upload.read(65536)
        if not chunk:
            break
        total += len(chunk)
        if total > max_bytes:
            raise HTTPException(status_code=413, detail=f"上传超过大小上限 {max_bytes} 字节")
        chunks.append(chunk)
    return b"".join(chunks)

# ============ 脱敏实体类型 ============
ENTITY_TYPES = {
    "SPONSOR": "申办方/公司名称",
    "PROJECT": "项目名称",
    "PERSON": "人名",
    "ADDRESS": "地址/机构",
    "DATE": "日期",
    "ID": "编号/版本号",
    "OTHER": "其他敏感信息",
}

# ============ 规则引擎 ============
RULE_PATTERNS = {
    "SPONSOR": [
        r"(?:申办方|赞助方|sponsor)[:：]\s*([^\n]{2,30})",
        r"([A-Za-z一-龥]{2,20}(?:制药|生物|医药|科技|有限|集团|股份))",
    ],
    "PROJECT": [
        r"(?:项目名称|项目名|project)[:：]\s*([^\n]{2,40})",
        r"(?:Study|Trial|Protocol)\s+([A-Z][A-Za-z0-9\-]+)",
    ],
    "PERSON": [
        r"([A-Za-z一-龥]{2,4})\s*(?:博士|教授|医生|研究员|PI|负责人)",
    ],
    "DATE": [
        r"\d{4}[-/年]\d{1,2}[-/月]\d{1,2}日?",
    ],
    "ID": [
        r"(?:编号|编号|协议号|版本)[:：]\s*([A-Za-z0-9\-]+)",
    ],
}

# ============ 数据结构 ============
@dataclass
class Entity:
    text: str
    type: str
    start: int
    end: int
    confidence: float
    replaced: str = ""

@dataclass
class DeidResult:
    original: str
    deidentified: str
    entities: List[Dict]
    processing_time: float
    model_used: str

# ============ 模型管理 ============
class ModelManager:
    def __init__(self):
        self.model = None
        self.tokenizer = None
        self.loaded = False

    def load(self):
        if self.loaded:
            return
        print(f"Loading {MODEL_NAME}...")
        self.tokenizer = AutoTokenizer.from_pretrained(MODEL_NAME, trust_remote_code=True)
        self.model = AutoModelForCausalLM.from_pretrained(
            MODEL_NAME,
            torch_dtype=torch.float32,
            device_map="cpu",
            trust_remote_code=True,
        )
        self.loaded = True
        print("Model loaded successfully!")

    def generate(self, prompt: str, max_new_tokens: int = 512) -> str:
        if not self.loaded:
            self.load()
        messages = [
            {"role": "system", "content": "你是一个专业的文档脱敏助手。识别并提取需要脱敏的敏感信息。"},
            {"role": "user", "content": prompt}
        ]
        text = self.tokenizer.apply_chat_template(messages, tokenize=False, add_generation_prompt=True)
        inputs = self.tokenizer(text, return_tensors="pt").to("cpu")
        with torch.no_grad():
            outputs = self.model.generate(
                **inputs,
                max_new_tokens=max_new_tokens,
                temperature=0.1,
                do_sample=False,
            )
        response = self.tokenizer.decode(outputs[0][inputs["input_ids"].shape[1]:], skip_special_tokens=True)
        return response

model_manager = ModelManager()

# ============ 脱敏引擎 ============
class DeidEngine:
    def __init__(self):
        self.entity_counter = {}

    def rule_based_extract(self, text: str) -> List[Entity]:
        """基于规则的实体提取（有捕获组时按捕获组的真实 span 记录，标签保留在原文）"""
        entities = []
        for etype, patterns in RULE_PATTERNS.items():
            for pattern in patterns:
                for match in re.finditer(pattern, text):
                    if match.groups():
                        entity_text = match.group(1)
                        if entity_text is None:
                            continue
                        start, end = match.start(1), match.end(1)
                    else:
                        entity_text = match.group(0)
                        start, end = match.start(), match.end()
                    if not entity_text.strip():
                        continue
                    entities.append(Entity(
                        text=entity_text,
                        type=etype,
                        start=start,
                        end=end,
                        confidence=0.95,
                    ))
        return entities

    def llm_extract(self, text: str) -> List[Entity]:
        """基于 LLM 的语义实体提取"""
        prompt = f"""请从以下临床文档中识别并提取需要脱敏的敏感信息。

需要脱敏的类型：
- SPONSOR: 申办方/公司名称（如 pharmaceutical companies, biotech firms）
- PROJECT: 项目/研究名称（如 clinical trial names）
- PERSON: 人名（研究人员、医生等）
- ADDRESS: 地址、机构名称
- OTHER: 其他敏感信息

文档内容：
{text}

请以 JSON 数组格式输出，每个元素包含 text 和 type 字段。只输出 JSON，不要其他内容。
示例：[{{"text": "XX制药", "type": "SPONSOR"}}, {{"text": "EMPA-KIDNEY", "type": "PROJECT"}}]
"""
        try:
            response = model_manager.generate(prompt, max_new_tokens=1024)
            # 提取 JSON
            json_match = re.search(r'\[.*\]', response, re.DOTALL)
            if json_match:
                items = json.loads(json_match.group())
                entities = []
                for item in items:
                    if isinstance(item, dict) and "text" in item and "type" in item:
                        item_text = str(item["text"])
                        if not item_text:
                            continue
                        # 定位原文中的全部出现，避免只替换首次出现
                        for m in re.finditer(re.escape(item_text), text):
                            entities.append(Entity(
                                text=item_text,
                                type=str(item["type"]),
                                start=m.start(),
                                end=m.end(),
                                confidence=0.85,
                            ))
                return entities
        except Exception as e:
            print(f"LLM extraction error: {e}")
        return []

    def deduplicate(self, entities: List[Entity]) -> List[Entity]:
        """去重：同一 span 只保留置信度最高的一条，保留不同位置的同名实体"""
        seen = set()
        result = []
        for e in sorted(entities, key=lambda x: (x.start, -(x.end - x.start), -x.confidence)):
            key = (e.start, e.end)
            if key not in seen:
                seen.add(key)
                result.append(e)
        return result

    @staticmethod
    def resolve_overlaps(entities: List[Entity]) -> List[Entity]:
        """重叠消解：同一位置优先保留更长区间，被完全覆盖的短实体（如规则整段与 LLM 子串）丢弃。
        交叠但延伸更远的实体不得整条丢弃——把已选区间扩展为并集、由更长者作代表，
        否则长实体在已选短实体之外的部分会在原文残留（CR-03）。"""
        selected: List[Entity] = []
        for e in sorted(entities, key=lambda x: (x.start, -(x.end - x.start), -x.confidence)):
            if selected and e.start < selected[-1].end:
                if e.end > selected[-1].end:
                    anchor = max((selected[-1], e), key=lambda x: x.end - x.start)
                    selected[-1] = Entity(
                        text=anchor.text,
                        type=anchor.type,
                        start=selected[-1].start,
                        end=e.end,
                        confidence=max(selected[-1].confidence, e.confidence),
                    )
                continue
            selected.append(e)
        return selected

    def replace_entities(self, text: str, entities: List[Entity]) -> str:
        """替换实体为占位符"""
        # 按位置倒序替换，避免偏移
        sorted_entities = sorted(entities, key=lambda x: -x.start)
        result = text
        self.entity_counter = {}
        for e in sorted_entities:
            if e.type not in self.entity_counter:
                self.entity_counter[e.type] = 0
            self.entity_counter[e.type] += 1
            placeholder = f"[{e.type}_{self.entity_counter[e.type]}]"
            e.replaced = placeholder
            result = result[:e.start] + placeholder + result[e.end:]
        return result

    @staticmethod
    def split_chunks(text: str) -> List[tuple]:
        """分块：带 CHUNK_OVERLAP 重叠并尽量落在句/段边界，返回 (起点, 块文本) 列表，避免切断实体"""
        n = len(text)
        if n <= CHUNK_SIZE:
            return [(0, text)]
        step = CHUNK_SIZE - CHUNK_OVERLAP
        chunks: List[tuple] = []
        start = 0
        while start < n:
            end = min(start + CHUNK_SIZE, n)
            if end < n:
                # 回退到最近句/段边界；块长不得小于 step，保证推进
                cut = max(text.rfind(sep, start, end) for sep in SENTENCE_SEPARATORS)
                if cut + 1 - start > step:
                    end = cut + 1
            chunks.append((start, text[start:end]))
            if end >= n:
                break
            start = end - CHUNK_OVERLAP
        return chunks

    def process(self, text: str) -> DeidResult:
        start_time = time.time()

        # 分块处理长文本
        if len(text) > CHUNK_SIZE:
            all_entities = []
            for offset, chunk in self.split_chunks(text):
                rule_entities = self.rule_based_extract(chunk)
                llm_entities = self.llm_extract(chunk)
                for e in rule_entities + llm_entities:
                    e.start += offset
                    e.end += offset
                    all_entities.append(e)
            entities = self.resolve_overlaps(self.deduplicate(all_entities))
        else:
            rule_entities = self.rule_based_extract(text)
            llm_entities = self.llm_extract(text)
            entities = self.resolve_overlaps(self.deduplicate(rule_entities + llm_entities))

        # 替换
        deidentified = self.replace_entities(text, entities)

        elapsed = time.time() - start_time

        return DeidResult(
            original=text,
            deidentified=deidentified,
            entities=[asdict(e) for e in entities],
            processing_time=round(elapsed, 2),
            model_used=MODEL_NAME,
        )

# ============ FastAPI 应用 ============
app = FastAPI(title="DeID Service", description="本地文档脱敏服务")

engine = DeidEngine()

class TextRequest(BaseModel):
    text: str

class DeidResponse(BaseModel):
    deidentified: str
    entities: List[Dict]
    processing_time: float
    model_used: str

@app.on_event("startup")
async def startup():
    # 预加载模型
    print("Pre-loading model...")
    model_manager.load()

@app.get("/", response_class=HTMLResponse)
async def index():
    return HTMLResponse(content=HTML_PAGE)

@app.post("/api/deid", response_model=DeidResponse, dependencies=[Depends(require_api_key)])
async def deid_text(request: TextRequest):
    if not request.text.strip():
        raise HTTPException(status_code=400, detail="Text cannot be empty")
    if len(request.text) > MAX_TEXT_LENGTH:
        raise HTTPException(status_code=400, detail=f"Text too long (max {MAX_TEXT_LENGTH} chars)")
    result = engine.process(request.text)
    return DeidResponse(
        deidentified=result.deidentified,
        entities=result.entities,
        processing_time=result.processing_time,
        model_used=result.model_used,
    )

@app.post("/api/deid-file", dependencies=[Depends(require_api_key)])
async def deid_file(file: UploadFile = File(...)):
    content = await read_limited(file, MAX_UPLOAD_BYTES)
    text = content.decode("utf-8", errors="replace")
    if len(text) > MAX_TEXT_LENGTH:
        text = text[:MAX_TEXT_LENGTH]
    result = engine.process(text)
    return JSONResponse(content={
        "filename": file.filename,
        "deidentified": result.deidentified,
        "entities": result.entities,
        "processing_time": result.processing_time,
    })

@app.get("/api/health")
async def health():
    return {"status": "ok", "model_loaded": model_manager.loaded}

# ============ HTML 页面 ============
HTML_PAGE = """<!DOCTYPE html>
<html lang="zh-CN">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>本地文档脱敏服务</title>
    <style>
        * { box-sizing: border-box; margin: 0; padding: 0; }
        body {
            font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
            background: #f5f5f5;
            padding: 20px;
        }
        .container {
            max-width: 1200px;
            margin: 0 auto;
        }
        h1 {
            text-align: center;
            color: #333;
            margin-bottom: 20px;
        }
        .card {
            background: white;
            border-radius: 8px;
            padding: 20px;
            margin-bottom: 20px;
            box-shadow: 0 2px 4px rgba(0,0,0,0.1);
        }
        .input-area {
            width: 100%;
            min-height: 200px;
            padding: 12px;
            border: 1px solid #ddd;
            border-radius: 4px;
            font-size: 14px;
            resize: vertical;
        }
        .btn {
            background: #007bff;
            color: white;
            border: none;
            padding: 10px 20px;
            border-radius: 4px;
            cursor: pointer;
            font-size: 14px;
            margin-right: 10px;
        }
        .btn:hover { background: #0056b3; }
        .btn:disabled { background: #ccc; cursor: not-allowed; }
        .btn-secondary { background: #6c757d; }
        .btn-secondary:hover { background: #545b62; }
        .result-area {
            width: 100%;
            min-height: 200px;
            padding: 12px;
            border: 1px solid #ddd;
            border-radius: 4px;
            font-size: 14px;
            background: #f8f9fa;
            white-space: pre-wrap;
        }
        .entities {
            display: flex;
            flex-wrap: wrap;
            gap: 8px;
            margin-top: 10px;
        }
        .entity-tag {
            background: #e7f3ff;
            border: 1px solid #b3d7ff;
            border-radius: 4px;
            padding: 4px 8px;
            font-size: 12px;
        }
        .entity-tag .type {
            color: #0056b3;
            font-weight: bold;
        }
        .stats {
            color: #666;
            font-size: 13px;
            margin-top: 10px;
        }
        .loading {
            display: none;
            text-align: center;
            padding: 20px;
        }
        .spinner {
            border: 3px solid #f3f3f3;
            border-top: 3px solid #007bff;
            border-radius: 50%;
            width: 30px;
            height: 30px;
            animation: spin 1s linear infinite;
            margin: 0 auto 10px;
        }
        @keyframes spin {
            0% { transform: rotate(0deg); }
            100% { transform: rotate(360deg); }
        }
        .two-col {
            display: grid;
            grid-template-columns: 1fr 1fr;
            gap: 20px;
        }
        @media (max-width: 768px) {
            .two-col { grid-template-columns: 1fr; }
        }
        .file-upload {
            border: 2px dashed #ddd;
            border-radius: 8px;
            padding: 30px;
            text-align: center;
            margin-bottom: 20px;
            cursor: pointer;
        }
        .file-upload:hover { border-color: #007bff; }
        .file-upload input { display: none; }
        .highlight { background: #fff3cd; }
    </style>
</head>
<body>
    <div class="container">
        <h1>🔒 本地文档脱敏服务</h1>

        <div class="card">
            <h3>上传文件</h3>
            <div class="file-upload" onclick="document.getElementById('fileInput').click()">
                <p>点击或拖拽文件到此处上传</p>
                <input type="file" id="fileInput" accept=".txt,.md,.csv,.json" onchange="handleFileUpload(this)">
            </div>
        </div>

        <div class="two-col">
            <div class="card">
                <h3>原文输入</h3>
                <textarea id="inputText" class="input-area" placeholder="在此粘贴需要脱敏的文档内容..."></textarea>
                <div style="margin-top: 10px;">
                    <button class="btn" onclick="processText()" id="processBtn">开始脱敏</button>
                    <button class="btn btn-secondary" onclick="clearAll()">清空</button>
                </div>
            </div>

            <div class="card">
                <h3>脱敏结果</h3>
                <div id="resultText" class="result-area">等待处理...</div>
                <div id="entities" class="entities"></div>
                <div id="stats" class="stats"></div>
            </div>
        </div>

        <div id="loading" class="loading">
            <div class="spinner"></div>
            <p>正在处理中，请稍候...</p>
        </div>
    </div>

    <script>
        // 实体类型白名单：LLM 输出的未受控类型一律降级为 OTHER，渲染只走 textContent
        const KNOWN_TYPES = new Set(['SPONSOR', 'PROJECT', 'PERSON', 'ADDRESS', 'DATE', 'ID', 'OTHER']);

        function renderEntityTag(e) {
            const tag = document.createElement('div');
            tag.className = 'entity-tag';
            const typeSpan = document.createElement('span');
            typeSpan.className = 'type';
            typeSpan.textContent = KNOWN_TYPES.has(e.type) ? e.type : 'OTHER';
            tag.appendChild(typeSpan);
            tag.appendChild(document.createTextNode(': '));
            tag.appendChild(document.createTextNode(String(e.text)));
            return tag;
        }

        async function processText() {
            const text = document.getElementById('inputText').value;
            if (!text.trim()) {
                alert('请输入需要脱敏的文本');
                return;
            }

            document.getElementById('loading').style.display = 'block';
            document.getElementById('processBtn').disabled = true;

            try {
                const response = await fetch('/api/deid', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ text: text })
                });

                if (!response.ok) {
                    throw new Error(await response.text());
                }

                const result = await response.json();
                document.getElementById('resultText').textContent = result.deidentified;

                // 显示识别的实体
                const entitiesDiv = document.getElementById('entities');
                entitiesDiv.innerHTML = '';
                result.entities.forEach(e => {
                    entitiesDiv.appendChild(renderEntityTag(e));
                });

                document.getElementById('stats').textContent =
                    `识别 ${result.entities.length} 个敏感实体 | 处理时间 ${result.processing_time}s | 模型: ${result.model_used}`;

            } catch (error) {
                alert('处理失败: ' + error.message);
            } finally {
                document.getElementById('loading').style.display = 'none';
                document.getElementById('processBtn').disabled = false;
            }
        }

        async function handleFileUpload(input) {
            const file = input.files[0];
            if (!file) return;

            const formData = new FormData();
            formData.append('file', file);

            document.getElementById('loading').style.display = 'block';

            try {
                const response = await fetch('/api/deid-file', {
                    method: 'POST',
                    body: formData
                });

                if (!response.ok) {
                    throw new Error(await response.text());
                }

                const result = await response.json();
                document.getElementById('inputText').value = await file.text();
                document.getElementById('resultText').textContent = result.deidentified;

                const entitiesDiv = document.getElementById('entities');
                entitiesDiv.innerHTML = '';
                result.entities.forEach(e => {
                    entitiesDiv.appendChild(renderEntityTag(e));
                });

                document.getElementById('stats').textContent =
                    `文件: ${result.filename} | 识别 ${result.entities.length} 个敏感实体 | 处理时间 ${result.processing_time}s`;

            } catch (error) {
                alert('处理失败: ' + error.message);
            } finally {
                document.getElementById('loading').style.display = 'none';
            }
        }

        function clearAll() {
            document.getElementById('inputText').value = '';
            document.getElementById('resultText').textContent = '等待处理...';
            document.getElementById('entities').innerHTML = '';
            document.getElementById('stats').textContent = '';
        }
    </script>
</body>
</html>
"""

if __name__ == "__main__":
    print("Starting DeID Service...")
    print(f"Access at http://{DEID_HOST}:{DEID_PORT}")
    uvicorn.run(app, host=DEID_HOST, port=DEID_PORT)
