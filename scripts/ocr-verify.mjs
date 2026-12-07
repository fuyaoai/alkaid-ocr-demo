#!/usr/bin/env node
/**
 * ocr-verify.mjs —— 结果检查环（2026-12-07）
 *
 * 为什么要有这层：识别增强只解决「认得准」，不解决「认错了你不知道」。
 * 进阶挑战赛道要的是「用户目标 → 交付结果」的闭环，其中一环正是结果检查。
 *
 * 三层检查，由便宜到贵：
 *   1. 规则自洽（零成本）  —— 表格里明细金额加总 vs 识别到的合计行
 *   2. 模型盲读复核（约 24s）—— 不告诉模型候选值，只问「图上合计是多少」，
 *                              与第 1 步的两个数比对。不一致 → 标待确认
 *   3. 交人工              —— 仍对不上的，落成「待确认」清单 + 回跳原页
 *
 * 两条纪律，都是实测出来的，别改：
 *   · 盲读必须「不给候选值」。2026-12-07 实测：把声称值 135,028 告诉模型后，
 *     它「图上合计」答对 133,028，「我的加总」却被带成 135,028，
 *     还给出「声称值不正确=否」这种自相矛盾的结论。候选值会污染判断。
 *   · 不做逐行抽检。实测问「第 4 条明细金额」，本该是 ¥75，模型答成合计值；
 *     多行表格上单点提问会串位。只用「合计」这一个全局锚点。
 *
 * 用法（由 ingest/convert.sh 在 ocr-enhance 之后调起）：
 *   node ocr-verify.mjs --in enhanced.md --out verified.md --server http://127.0.0.1:18499 \
 *        --work /tmp/pages [--mode rules|blind|both] [--timeout 120000]
 * 退出码：0 成功（含"无表可查"）| 3 引擎不可用（降级为只做规则检查）| 4 参数错
 *
 * 自测：node ocr-verify.mjs --self-test
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const PAGE_RE = /^=== Page (\d+)( \(.*?\))? ===\s*$/;
const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];

const args = process.argv.slice(2);
const opt = { mode: "both", timeoutMs: 120_000 };
for (let i = 0; i < args.length; i++) {
  const k = args[i];
  if (k === "--in") opt.input = args[++i];
  else if (k === "--out") opt.output = args[++i];
  else if (k === "--server") opt.server = args[++i];
  else if (k === "--work") opt.work = args[++i];
  else if (k === "--mode") opt.mode = args[++i];
  else if (k === "--timeout") opt.timeoutMs = Number(args[++i]);
}
if (isMain && !args.includes("--self-test") && (!opt.input || !opt.output)) {
  console.error("用法: node ocr-verify.mjs --in <md> --out <md> [--server <url>] [--work dir] [--mode rules|blind|both]");
  process.exit(4);
}

/* ───────────────────────── 1. 规则自洽 ───────────────────────── */

/** 把 "¥1,234.50" / "1，234" 这类写法解析成数字；认不出返回 null（不猜） */
export function parseMoney(s) {
  if (s == null) return null;
  const t = String(s).replace(/[¥￥$,，\s]/g, "").replace(/元$/, "");
  if (!/^\d+(\.\d+)?$/.test(t)) return null;
  const n = Number(t);
  return Number.isFinite(n) ? n : null;
}

/**
 * 找表格里的「合计 / 总计 / 小计」行，返回 { total, rows: [{amount}] }
 * 只认带金额的合计行；没有就返回 null —— 没有锚点就不检查，不硬造。
 *
 * 金额列怎么定：不能假设「明细与合计行同列」——实测真实 OCR 输出里
 * 合计行常写成 `| | 合计 | ¥31,780 | |`（前导空格子），列会错位。
 * 改成按内容定：哪一列在明细行里「能解析成金额」的比例最高，就是金额列。
 */
export function findTotalRow(lines) {
  const key = /^(合计|总计|小计|总额|合\s*计|总\s*计)\s*$/;
  const table = lines.filter((l) => l.trim().startsWith("|") && !/^\|[\s:|-]+\|$/.test(l.trim()));
  if (table.length < 3) return null;

  // 定位合计行：含合计关键词，且行内能解析出金额
  let totalLine = null, totalCells = null, totalIdx = -1, total = null;
  for (const l of table) {
    const cells = l.split("|").map((c) => c.trim());
    if (!cells.some((c) => key.test(c))) continue;
    let v = null;
    for (const c of cells) { const n = parseMoney(c); if (n !== null) v = n; }
    if (v === null) continue;
    totalLine = l; totalCells = cells; total = v;
    totalIdx = cells.findIndex((c) => key.test(c));
    break;
  }
  if (totalLine === null) return null;

  // 定金额列：明细行里各列能解析成金额的次数，取最多那列（需 ≥2 笔且过半）
  const detail = table.filter((l) => l !== totalLine);
  const width = Math.max(...table.map((l) => l.split("|").length));
  const hits = new Array(width).fill(0);
  for (const l of detail) {
    l.split("|").forEach((c, i) => { if (parseMoney(c) !== null) hits[i] += 1; });
  }
  let col = -1, best = 0;
  for (let i = 0; i < width; i++) if (hits[i] > best) { best = hits[i]; col = i; }
  if (col < 0 || best < 2 || best < detail.length / 2) return null;   // 没有可信的金额列

  const rows = [];
  for (const l of detail) {
    const cs = l.split("|").map((c) => c.trim());
    const amt = parseMoney(cs[col]);
    if (amt !== null && amt > 0) rows.push({ amount: amt, line: l });
  }
  if (rows.length < 2) return null;   // 明细太少，加总没有意义
  return { total, rows, line: totalLine, col };
}

/** 规则自洽：明细加总 vs 合计。差值在 0.5 以内算通过（四舍五入容差） */
export function ruleCheck(lines) {
  const t = findTotalRow(lines);
  if (!t || t.rows.length < 2) return null;   // 没有合计行或明细太少 → 无锚点
  const sum = t.rows.reduce((a, r) => a + r.amount, 0);
  return {
    total: t.total,
    sum: Math.round(sum * 100) / 100,
    rows: t.rows.length,
    col: t.col,
    diff: Math.round((sum - t.total) * 100) / 100,
    pass: Math.abs(sum - t.total) < 0.5,
    line: t.line,
  };
}

/* ───────────────────────── 2. 模型盲读复核 ───────────────────────── */

/** 盲读提示词：绝不含候选值。这是纪律，见文件头。 */
const BLIND_PROMPT = `上面这张图是一个表格的扫描件。请只回答一个问题：图上「合计」那一行写的金额是多少？

如果图上没有「合计」行，请回答：没有合计行

只输出一行，格式严格如下：
合计=数字`;

export function parseBlind(text) {
  const t = String(text || "");
  if (/没有合计行/.test(t)) return { found: false };
  // 连带单位一起捕：不能只取数字再交给 parseMoney——
  // 实测「合计=22 万元」会被截成 22，而图上实际是 25 万，量级错就漏了。
  const m = t.match(/合计\s*[=:：]\s*[¥￥]?\s*([\d,，.]+(?:\s*[万千元亿])*)/);
  if (!m) return { found: false, unparsed: true };
  const raw = m[1].trim();
  // 只拦量级词（万/亿/千）：「元」是正常单位，parseMoney 已能处理
  if (/[万亿千]/.test(raw)) return { found: false, unparsed: true, raw };
  const n = parseMoney(raw);
  return n === null ? { found: false, unparsed: true, raw } : { found: true, value: n };
}

async function health(base, waitMs = 20_000) {
  const t0 = Date.now();
  while (Date.now() - t0 < waitMs) {
    try {
      const r = await fetch(`${base}/health`, { signal: AbortSignal.timeout(2000) });
      if (r.ok) return true;
    } catch { /* 还没起来 */ }
    await new Promise((r) => setTimeout(r, 1000));
  }
  return false;
}

/** 让模型对着原图盲读合计。不传候选文本。 */
export async function blindReadTotal(base, png, timeoutMs) {
  const b64 = readFileSync(png).toString("base64");
  const body = {
    temperature: 0,
    messages: [{ role: "user", content: [
      { type: "image_url", image_url: { url: `data:image/png;base64,${b64}` } },
      { type: "text", text: BLIND_PROMPT },
    ] }],
  };
  const t0 = Date.now();
  const r = await fetch(`${base}/v1/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!r.ok) throw new Error(`服务返回 ${r.status}`);
  const j = await r.json();
  const text = (j.choices?.[0]?.message?.content || "").trim();
  if (!text) throw new Error("模型返回空文本");
  return { ...parseBlind(text), raw: text, ms: Date.now() - t0 };
}

/* ───────────────────────── 3. 主流程 ───────────────────────── */

function splitPages(md) {
  const lines = md.split("\n");
  const pages = []; const pre = [];
  let cur = null;
  for (const line of lines) {
    const m = line.match(PAGE_RE);
    if (m) { if (cur) pages.push(cur); cur = { no: Number(m[1]), lines: [] }; }
    else if (cur) cur.lines.push(line);
    else pre.push(line);
  }
  if (cur) pages.push(cur);
  return { pre, pages };
}

const money = (n) => "¥" + Number(n).toLocaleString("en-US", { maximumFractionDigits: 2 });

export async function main() {
  const md = readFileSync(opt.input, "utf8");
  const { pre, pages } = splitPages(md);
  const report = { checked: 0, passed: 0, flagged: 0, blind: 0, pages: [], skipped: [] };

  const canBlind = opt.mode !== "rules" && opt.server && await health(opt.server);
  if (opt.mode === "blind" && !canBlind) {
    console.error("结果检查：llama-server 没就绪");
    writeFileSync(opt.output, md);
    process.exit(3);
  }

  const flags = [];   // 待确认清单
  for (const p of pages) {
  const rc = ruleCheck(p.lines);
    if (!rc) { report.skipped.push({ page: p.no, reason: "没有可核的合计行" }); continue; }
    report.checked += 1;
    const entry = { page: p.no, rule: rc, status: rc.pass ? "pass" : "flagged" };

    // 规则已不自洽：直接标，不浪费模型时间
    if (!rc.pass) {
      report.flagged += 1;
      flags.push({ page: p.no, kind: "加总不自洽", detail: `明细 ${rc.rows} 笔加总 ${money(rc.sum)}，识别到的合计 ${money(rc.total)}，差 ${money(Math.abs(rc.diff))}` });
      report.pages.push(entry);
      continue;
    }

    // 规则自洽 → 模型盲读独立复核（两个独立来源都指向同一个数才算过）
    if (canBlind && opt.work) {
      const png = join(opt.work, `page-${String(p.no).padStart(2, "0")}.png`);
      if (existsSync(png)) {
        try {
          const b = await blindReadTotal(opt.server, png, opt.timeoutMs);
          report.blind += 1;
          entry.blind = b;
          if (b.found) {
            const agree = Math.abs(b.value - rc.total) < 0.5;
            entry.status = agree ? "pass" : "flagged";
            if (!agree) {
              report.flagged += 1;
              flags.push({ page: p.no, kind: "盲读与识别不一致", detail: `识别合计 ${money(rc.total)}，模型对着原图读出 ${money(b.value)}` });
            } else report.passed += 1;
          } else {
            // 模型答不出 ≠ 通过。如实标成「未核」，不许静默放行。
            entry.status = "unverified";
            report.skipped.push({ page: p.no, reason: "模型没能读出合计（未核，不等于通过）" });
          }
        } catch (e) {
          entry.status = "unverified";
          report.skipped.push({ page: p.no, reason: `盲读失败：${String(e.message || e).slice(0, 100)}` });
        }
      } else {
        entry.status = "unverified";
        report.skipped.push({ page: p.no, reason: "没有原页图可回看" });
      }
    } else {
      entry.status = "pass";
      report.passed += 1;
    }
    report.pages.push(entry);
  }

  // 组装：正文不变，末尾追加「待确认」清单 —— 不改任何一个认出来的字
  const out = [...pre];
  for (const p of pages) {
    const head = md.match(new RegExp(`^=== Page ${p.no}( \\(.*?\\))? ===$`, "m"));
    out.push(`=== Page ${p.no}${head?.[1] || ""} ===`);
    out.push(...p.lines);
  }
  if (flags.length) {
    out.push("");
    out.push("---");
    out.push("");
    out.push("## ⚠ 结果检查：以下内容待人工确认");
    out.push("");
    out.push("> 自动检查发现数字对不上。**先别把这一页的数字用于计算或引证**，回原页核对后再用。");
    out.push("");
    for (const f of flags) {
      out.push(`- **第 ${f.page} 页** · ${f.kind}：${f.detail}`);
    }
    out.push("");
  }
  writeFileSync(opt.output, out.join("\n"));
  console.log(JSON.stringify(report));
}

if (isMain) main().catch((e) => { console.error(String(e?.message || e)); process.exit(1); });

/* ───────────────────────── 自测 ───────────────────────── */

function selfTest() {
  const assert = (c, m) => { if (!c) throw new Error(m); };

  // parseMoney：认得出、认不出就不猜
  assert(parseMoney("¥1,234.50") === 1234.5, "千分位 + 小数");
  assert(parseMoney("1，234") === 1234, "中文逗号");
  assert(parseMoney("133028元") === 133028, "带元");
  assert(parseMoney("2022-06-11") === null, "日期不能当金额");
  assert(parseMoney("铁丝2捆") === null, "文本不能当金额");

  // 规则自洽：真表（与 2026-11-15 实测同一页）
  const good = [
    "| 时间 | 类目 | 金额 | 备注 |",
    "| :---: | :---: | :---: | :---: |",
    "| 2022-06-11 | 铁丝2捆 | ¥120 | |",
    "| 2022-06-15 | 小鸡代养费 | ¥17,700 | 已付 杨 |",
    "| 2022-06-16 | 海大饲料 | ¥13,960 | |",
    "| | 合计 | ¥31,780 | |",
  ].join("\n").split("\n");
  const r1 = ruleCheck(good);
  assert(r1 && r1.pass && r1.sum === 31780, `自洽表应通过：${JSON.stringify(r1)}`);
  assert(r1.rows === 3, `明细应为 3 笔，实际 ${r1?.rows}`);
  assert(r1.col === 3, `金额列应为 3（第 4 格），实际 ${r1?.col}`);

  // 列错位也要认得：合计行前导空格子与明细不对齐（真实 OCR 输出就是这样）
  const shifted = [
    "| 时间 | 类目 | 金额 | 备注 |",
    "| :---: | :---: | :---: | :---: |",
    "| 2022-06-11 | 铁丝2捆 | ¥120 | |",
    "| 2022-06-15 | 小鸡代养费 | ¥17,700 | 已付 杨 |",
    "| 2022-06-16 | 海大饲料 | ¥13,960 | |",
    "| 合计 | | ¥31,780 | |",
  ].join("\n").split("\n");
  const r1b = ruleCheck(shifted);
  assert(r1b && r1b.pass && r1b.sum === 31780, `列错位的自洽表也应通过：${JSON.stringify(r1b)}`);

  // 规则不自洽：合计被认错
  const bad = [...good]; bad[bad.length - 1] = "| | 合计 | ¥35,780 | |";
  const r2 = ruleCheck(bad);
  assert(r2 && !r2.pass && r2.diff === -4000, `错合计应被拦：${JSON.stringify(r2)}`);

  // 没有合计行 → 无锚点，不硬造
  const noTotal = good.slice(0, -1);
  assert(ruleCheck(noTotal) === null, "没有合计行应返回 null");
  // 纯文本页
  assert(ruleCheck(["这是一段普通文字，没有任何表格。"]) === null, "纯文本应返回 null");

  // 盲读解析：答不出 ≠ 通过
  assert(parseBlind("合计=133,028").value === 133028, "正常盲读");
  assert(parseBlind("没有合计行").found === false, "模型说没有合计行");
  assert(parseBlind("合计=22 万元").unparsed === true, "带单位的要当未核，不能硬解析");
  assert(parseBlind("合计=133028元").value === 133028, "带元可解析");
  assert(parseBlind("我看不清").found === false, "答非所问");

  // 盲读提示词纪律：不能出现任何候选值占位
  assert(!/候选|声称|claimed/i.test(BLIND_PROMPT), "盲读提示词不能引用候选值");

  console.log("self-test OK：金额解析 5 项 / 规则自洽 4 项 / 盲读解析 4 项 / 提示词纪律 1 项");
}

// 自测入口放在文件末尾：selfTest 要读 BLIND_PROMPT 等常量，必须在它们初始化之后
if (args.includes("--self-test")) { selfTest(); process.exit(0); }
