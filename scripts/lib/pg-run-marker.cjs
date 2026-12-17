'use strict';
// 本轮归属标记常量：isolated-pg.cjs 负责写，pg-run-budget.cjs 负责读。单独成小模块切断
// pg-run-budget → isolated-pg 的反向 require——isolated-pg 的 CLI 块曾在 module.exports 落定前
// require pg-owned-command.cjs（→ pg-run-budget.cjs），反向拿到半初始化 exports，MARKER 常量为
// undefined，assertBudgetScope 读标记必失败且报错被吞，误报「缺少本轮归属标记」。两处使用方都
// 从这里取值、不再互相 require，彻底消除循环。
const MARKER_FILE = '.isolated-pg-owner.json';
const MARKER_OWNER = 'scripts/lib/isolated-pg.cjs';
module.exports = { MARKER_FILE, MARKER_OWNER };
