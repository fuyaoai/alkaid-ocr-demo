#!/usr/bin/env node
/**
 * ocr-enhance.mjs —— 识别增强（2026-11-16）
 *
 * 干什么：把 alkaid-extract 的识别结果里「存疑的页」挑出来，渲染成图，
 * 交给本地 llama-server（MiniCPM-OCR）重认一遍，再并回 Markdown。
 *
 * 为什么只挑存疑页：M1 上单页 40–70s，13 页账目全量重认要十几分钟。
 * 所以默认档 = 高疑页（触发范围档位以后加），不做全量。
 *
 * 纪律（老大 2026-10-30 定）：存疑内容要如实标注、可回溯——
 * 增强后的 md 里保留「增强前的基线识别」存档段，frontmatter 写明增强页与引擎。
 *
 * 用法（由 ingest/convert.sh 调起）：
 *   node ocr-enhance.mjs --in native.md --out enhanced.md --pdf x.pdf \
 *        --extract /path/to/alkaid-extract --server http://127.0.0.1:18499 \
 *        --work /tmp/ocr-work [--mode high|all] [--max-pages 8] [--min-score 0.15]
 * 退出码：0 成功（含"没有存疑页"）| 3 引擎/服务不可用 | 4 参数错
 *
 * 自测：node ocr-enhance.mjs --self-test
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const PROMPT = "请把这张图片里的全部内容完整转成 Markdown，表格保留表格结构。";
const PAGE_RE = /^=== Page (\d+)( \(OCR\))? ===\s*$/;
const KANA_HANGUL = /[\u3040-\u30ff\uac00-\ud7af]/;
const CJK = /[\u4e00-\u9fff]/;

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
const args = process.argv.slice(2);
if (args.includes("--self-test")) { selfTest(); process.exit(0); }

const opt = { mode: "high", maxPages: 0, minScore: 0.15, timeoutMs: 180_000 };
for (let i = 0; i < args.length; i++) {
  const k = args[i];
  if (k === "--in") opt.input = args[++i];
  else if (k === "--out") opt.output = args[++i];
  else if (k === "--pdf") opt.pdf = args[++i];
  else if (k === "--extract") opt.extract = args[++i];
  else if (k === "--renderer") opt.renderer = args[++i];      // extract（mac，默认）| winps
  else if (k === "--winps") opt.winps = args[++i];            // win-render.ps1 路径
  else if (k === "--server") opt.server = args[++i];
  else if (k === "--work") opt.work = args[++i];
  else if (k === "--mode") opt.mode = args[++i];
  else if (k === "--max-pages") opt.maxPages = Number(args[++i]);
  else if (k === "--min-score") opt.minScore = Number(args[++i]);
}
if (isMain && (!opt.input || !opt.output || !opt.server)) {
  console.error("用法: node ocr-enhance.mjs --in <md> --out <md> --pdf <pdf> --extract <bin> --server <url> [--work dir]");
  process.exit(4);
}

/* ───────────────────────── 1. 切页 + 打分 ───────────────────────── */

export function splitPages(md) {
  const lines = md.split("\n");
  const pages = [];
  let cur = null;
  const pre = [];
  for (const line of lines) {
    const m = line.match(PAGE_RE);
    if (m) {
      if (cur) pages.push(cur);
      cur = { no: Number(m[1]), ocr: Boolean(m[2]), lines: [] };
    } else if (cur) cur.lines.push(line);
    else pre.push(line);
  }
  if (cur) pages.push(cur);
  return { pre, pages };
}

/** 页级怀疑分：0–1。纯规则、近零成本，先用于"要不要花一分钟重认这一页" */
export function scorePage(page) {
  const text = page.lines.join("\n");
  const body = page.lines.filter((l) => l.trim());
  const n = Math.max(body.length, 1);
  const fuzzyLines = body.filter((l) => /⟪\?.*\?⟫/.test(l)).length;
  const fuzzyRatio = fuzzyLines / n;
  const garble = KANA_HANGUL.test(text) ? 1 : 0;
  const nearEmpty = text.replace(/⟪\?.*?\?⟫|\(置信度 [\d.]+\)|其他读法：.*$/gm, "").replace(/[\s\p{P}]/gu, "").length < 10 ? 1 : 0;
  const fragments = body.filter((l) => l.replace(/⟪\?.*?\?⟫.*$/g, "").trim().length <= 2).length / n;
  // 权重：模糊比例最重，乱码/近空次之，碎片行再次
  const score = Math.min(1, fuzzyRatio * 1.2 + garble * 0.5 + nearEmpty * 0.6 + fragments * 0.4);
  return { score, fuzzyRatio, garble, nearEmpty, fragments };
}

export function pickSuspects(pages, { mode = "high", maxPages = 8, minScore = 0.15 } = {}) {
  const scored = pages.map((p) => ({ page: p, ...scorePage(p) }));
  const pool = mode === "all"
    ? scored
    : scored.filter((s) => s.score >= minScore || (s.page.ocr && s.fuzzyRatio > 0));
  pool.sort((a, b) => b.score - a.score);
  return pool.slice(0, Math.max(0, maxPages));
}

/* ───────────────────────── 2. 渲染 + 调用模型 ───────────────────────── */

function run(cmd, argv, { timeout = 600_000 } = {}) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, argv, { stdio: ["ignore", "pipe", "pipe"] });
    let out = "", err = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (err += d));
    const t = setTimeout(() => { p.kill("SIGKILL"); reject(new Error(`超时：${cmd}`)); }, timeout);
    p.on("error", (e) => { clearTimeout(t); reject(e); });
    p.on("close", (code) => { clearTimeout(t); code === 0 ? resolve(out) : reject(new Error(`${cmd} 退出 ${code}：${err.slice(0, 300)}`)); });
  });
}

async function health(base, waitMs = 90_000) {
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

async function ocrPage(base, png, timeoutMs) {
  const b64 = readFileSync(png).toString("base64");
  const body = {
    temperature: 0,
    messages: [{ role: "user", content: [
      { type: "image_url", image_url: { url: `data:image/png;base64,${b64}` } },
      { type: "text", text: PROMPT },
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
  return { text, ms: Date.now() - t0, tokens: j.usage?.completion_tokens ?? null };
}

/* ───────────────────────── 3. 主流程 ───────────────────────── */

export async function main() {

  const md = readFileSync(opt.input, "utf8");
  const { pre, pages } = splitPages(md);

  // 预算：high 档最多 3 页（≈3 分钟）；all 档不设上限
const budget = opt.maxPages > 0 ? opt.maxPages : (opt.mode === "all" ? 100 : 3);

if (!pages.length) {
    writeFileSync(opt.output, md);
    console.log(JSON.stringify({ enhanced: 0, reason: "识别结果里没有页标（不是 alkaid-extract 产出的 PDF），跳过增强" }));
    process.exit(0);
  }

  if (!(await health(opt.server))) {
    console.error(`识别增强失败：llama-server 没有就绪（${opt.server}）`);
    writeFileSync(opt.output, md);
    process.exit(3);
  }

  const suspects = pickSuspects(pages, { mode: opt.mode, maxPages: budget, minScore: opt.minScore });
  if (!suspects.length) {
    writeFileSync(opt.output, md);
    console.log(JSON.stringify({ enhanced: 0, reason: "没有存疑页", pages: pages.length }));
    process.exit(0);
  }

  const work = opt.work || mkdtempSync(join(tmpdir(), "alkaid-ocr-"));
  const pageList = suspects.map((s) => s.page.no).join(",");
  let rendered = 0;
  if (opt.extract && opt.pdf && existsSync(opt.extract)) {
    await run(opt.extract, ["--render", opt.pdf, work, "--pages", pageList]);
    rendered = suspects.length;
  }

  const report = { enhanced: 0, failed: 0, pages: [], skipped: [] };
  for (const s of suspects) {
    const png = join(work, `page-${String(s.page.no).padStart(2, "0")}.png`);
    if (!existsSync(png)) {
      // 只有一页的 PDF / 图片走不到这里；渲染失败就如实记，不假装成功
      report.skipped.push({ page: s.page.no, reason: "渲染失败" });
      continue;
    }
    try {
      const r = await ocrPage(opt.server, png, opt.timeoutMs);
      s.page.enhanced = r.text;
      report.enhanced += 1;
      report.pages.push({ page: s.page.no, score: Number(s.score.toFixed(2)), ms: r.ms, tokens: r.tokens });
    } catch (e) {
      report.failed += 1;
      report.skipped.push({ page: s.page.no, reason: String(e.message || e).slice(0, 120) });
    }
  }

  // 组装：增强页替换正文，原识别结果收进文末存档段（可回溯，不静默改字）
  const out = [];
  out.push(...pre);
  for (const p of pages) {
    if (p.enhanced) {
      out.push(`=== Page ${p.no} (增强 MiniCPM-OCR) ===`);
      out.push(p.enhanced);
      out.push("");
    } else {
      out.push(`=== Page ${p.no}${p.ocr ? " (OCR)" : ""} ===`);
      out.push(...p.lines);
    }
  }
  if (report.enhanced > 0) {
    out.push("");
    out.push("---");
    out.push("");
    out.push(`## 附：识别增强前的基线（系统识别，存档）`);
    out.push("");
    out.push(`> 下列 ${report.enhanced} 页由本地 MiniCPM-OCR 重认，基线原样保留在此，便于逐字复核。`);
  const left = pages.filter((p) => p.ocr && !p.enhanced).map((p) => p.no);
  if (left.length) out.push(`>
> 本次未增强的 OCR 页：${left.join("、")}（预算上限 ${budget} 页 或 增强失败，可改「全部页」重跑）`);
    out.push("");
    for (const p of pages) {
      if (!p.enhanced) continue;
      out.push(`<details><summary>第 ${p.no} 页 · 基线识别（Vision OCR）</summary>`);
      out.push("");
      out.push("```");
      out.push(...p.lines.filter((l) => l.trim()));
      out.push("```");
      out.push("");
      out.push("</details>");
      out.push("");
    }
  }
  writeFileSync(opt.output, out.join("\n"));
  if (!opt.work) rmSync(work, { recursive: true, force: true });
  console.log(JSON.stringify({ ...report, candidatePages: suspects.length, rendered }));


}

if (isMain) main().catch((e) => { console.error(String(e?.message || e)); process.exit(1); });

/* ───────────────────────── 自测 ───────────────────────── */

function selfTest() {
  const sample = [
    "=== Page 1 ===",
    "这是一段正常的文字层内容，长度足够。",
    "=== Page 2 (OCR) ===",
    "⟪?安翟書东が些9?⟫(置信度 0.30) 其他读法：安翟书东",
    "⟪?囗?⟫(置信度 0.41)",
    "=== Page 3 (OCR) ===",
    "(本页无文字)",
    "=== Page 4 ===",
    "第二段正常文字，没有可疑标记，也不含假名。",
  ].join("\n");
  const { pages } = splitPages(sample);
  if (pages.length !== 4) throw new Error(`切页失败：${pages.length}`);
  const s2 = scorePage(pages[1]);
  const s4 = scorePage(pages[3]);
  if (!(s2.score > 0.5)) throw new Error(`第 2 页（乱码+全模糊）应高分，实际 ${s2.score}`);
  if (!(s4.score < 0.1)) throw new Error(`第 4 页（干净）应低分，实际 ${s4.score}`);
  const pick = pickSuspects(pages, { maxPages: 2 });
  if (pick.length !== 2 || pick[0].page.no !== 2) throw new Error(`挑页不对：${pick.map((p) => p.page.no)}`);
  console.log("self-test OK：切页 4、乱码页高分、干净页低分、按分数取前 2");
}
