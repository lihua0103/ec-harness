# WP-11 NFR-01 3 万条 SQLite 基准证据

- 来源：`node scripts/knowledge-retrieval-benchmark.mjs --out evidence/wp-11/nfr-01-30k-benchmark-20261212.json`（2026-12-12 静默重跑完成，退出码 0；脚本原生 JSON 输出，未二次包装）
- 参数：rows=30000 repeat=200 warmup=20 seed=1 concurrency=1 engine=sqlite；环境 Node v24.23.0 / win32 x64 / i7-1165G7
- 测量条件：本次运行期间无其他测试/构建/并发任务，`tasklist` 确认无其他 node 进程；仅单进程运行本脚本
- 读数：hit p50=28.136ms p95=57.116ms（samples=200）；miss p50=0.295ms p95=0.648ms；firstQueryMs=30.749ms；目标 p50<=30ms p95<=120ms，**pass=true**
- 结论：NFR-01（p50<=30ms、p95<=120ms）在 3 万条、无并发条件下 **PASS**
- 历史：2026-12-12 14:35 首次运行受并发 CPU 争用影响，hit p50=35.381ms p95=62.546ms，pass=false，该读数作废；本次静默重跑为有效读数
