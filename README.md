# 摇光 · 识别增强 + 结果检查

> 用 MiniCPM-OCR 在本地把扫描件认准，再用「规则自洽 + 模型盲读」两层确认它没认错。
> 全部在本机跑，不联网、不上传。作品本体是 [摇光 Alkaid](https://fuyaoai.github.io/alkaid/) 里的「识别增强」。

## 这个作品在解决什么

OCR 的问题从来不是「认不出」，是**认错了你不知道**。

一份 13 页的投入汇总表，系统识别把金额和日期认成一堆乱码——这还好，你看得出来。
真正的风险是：识别结果看起来通顺、表格完整、合计也对得上格式，但其中一行的数字错了。
你拿它去算、去引证，错了没人拦。

所以这条链路做两件事：**认准**（MiniCPM-OCR 重认存疑页）+ **知道有没有认错**（结果检查）。

## 链路

```
系统识别（macOS Vision）
   └─ 页级怀疑分：模糊标记比例 / 乱码 / 近空 / 碎片行
        └─ 高疑页 → 渲染成图 → 本地 MiniCPM-OCR 重认
             └─ 基线原文留底（details 段，可逐字对照）
                  └─ 结果检查
                       ├─ ① 规则自洽：明细金额加总 vs 识别到的合计行（零成本）
                       ├─ ② 模型盲读：只问「图上合计是多少」，不给候选值（约 24s）
                       └─ ③ 仍对不上 → 落成「待确认」清单，交人工
```

关键设计：**第 ② 步是盲读**。模型看不到候选识别结果，只对着原图独立读一遍。
两个来源互不相干，都指向同一个数才算过——这样才叫「检查」，否则叫「复读」。

## 实测（M1 / 8GB）

真实案件材料，13 页投入汇总表：

| 项 | 结果 |
|---|---|
| 存疑页挑出 | 3 页（13 页里） |
| 重认耗时 | 82 秒 / 3 页 |
| 质量 | 31 行日期·类目·金额·备注全对，合计 ¥133,028 正确；基线同页是「金额与日期大量乱码」 |
| 规则自洽 | 31 笔加总 = 133,028，与识别合计差 0 |
| 模型盲读 | 独立读出 133,028，与规则结果一致 → 放行 |
| 反例 | 把合计改成 135,028 → 规则拦下（差 2,000），不再花盲读的钱 |
| 盲读耗时 | 24 秒（比整页重认 39–70s 还快） |

手写件（合伙协议书扫描件）：主体条款、双方姓名、股权比例、期限都对；
但「共计评估为 25 元」应为 25 万，**丢了量级单位**——所以存疑标注纪律不能丢。

## 两条用实验换来的纪律

**① 盲读不能给候选值。** 把「声称合计 135,028」告诉模型后，它「图上合计」答对了 133,028，
「我的加总」却被带成 135,028，还给出「声称值不正确=否」这种自相矛盾的结论。
候选值会污染判断。所以提示词里绝不出现候选文本——自测里有一条断言专门守这个。

**② 不做逐行抽检。** 问「第 4 条明细金额」（应 ¥75），模型答成合计值；
问「第 15 条」（应 ¥15,170），同样答成合计。多行表格上单点提问会串位。
只用「合计」这一个全局锚点。

还有一条来自真实 bug：模型答 `合计=22 万元` 时，早期版本把单位截掉当 22 放行——
而图上实际是 25 万，正是量级错。现在带量级词的答案一律判「未核」，不猜。

## 目录

| 文件 | 是什么 |
|---|---|
| `scripts/ocr-enhance.mjs` | 存疑页打分 → 渲染 → MiniCPM-OCR 重认 → 并回 md + 基线留底 |
| `scripts/ocr-verify.mjs` | 结果检查三层：规则自洽 / 模型盲读 / 待确认清单 |
两个脚本都零第三方依赖（只用 Node 内置 + fetch），自测不需要模型、不需要权重：

```bash
node scripts/ocr-enhance.mjs --self-test   # 切页 / 打分 / 挑页
node scripts/ocr-verify.mjs  --self-test   # 金额解析 / 规则自洽 / 盲读解析 / 提示词纪律
```

## 本地跑一遍

需要 llama.cpp 的 `llama-server` + MiniCPM-OCR 权重（Apache 2.0）：

```bash
llama-server --model MiniCPM-OCR-1_0-Q8_0.gguf --mmproj mmproj-model-f16-4x.gguf \
             --n-gpu-layers 99 --ctx-size 8192 --host 127.0.0.1 --port 18499

node scripts/ocr-enhance.mjs --in native.md --out enhanced.md --pdf scan.pdf \
     --extract ./alkaid-extract --server http://127.0.0.1:18499 --work /tmp/pages

node scripts/ocr-verify.mjs --in enhanced.md --out verified.md \
     --server http://127.0.0.1:18499 --work /tmp/pages
```

权重：`openbmb/MiniCPM-OCR-1.0-gguf`（Q8_0 812MB + mmproj 901MB）。
常驻内存实测 ~1.25GB（M1）；冷启约 21s，热启 2–4s，所以做成按需起停。

## 复现：合成样例

`samples/` 里是结构同构的合成数据（真实案件材料含当事人姓名，不进仓库）：

```bash
# 规则层，不需要模型
node scripts/ocr-verify.mjs --in samples/示例账目-识别结果.md --out /tmp/ok.md  --mode rules
#   → checked 1, passed 1（30 笔加总 = 131,628）
node scripts/ocr-verify.mjs --in samples/示例账目-合计被改错.md --out /tmp/bad.md --mode rules
#   → checked 1, flagged 1（差 2,000，被拦）

# 带盲读，把 samples/示例账目-扫描件.png 放成 page-01.png
node scripts/ocr-verify.mjs --in samples/示例账目-识别结果.md --out /tmp/ok.md \
     --server http://127.0.0.1:18499 --work /tmp/pages
#   → 规则 131,628 ✓ + 盲读 131,628 ✓（19.9s）→ pass
```

## 已知边界

- **结果检查目前只覆盖「有合计行可核的表格」。** 没有合计行的表、纯文本页、手写件，模型答不出锚点，一律判「未核」——**未核不等于通过**，如实标注。
- **逐行抽检不可靠**（见纪律 ②），所以单行金额错误目前查不出来。这是当前最大的缺口。
- **盲读依赖图上真有合计行。** 2026-12-07 实测：一张被裁掉底部（合计行不在图上）的表格，模型答出的是某行明细金额而非合计——它没撒谎，是图不全。这类情况会被判「不一致」拦下，不会误放行。
- 识别增强只有 macOS 版；Windows 走系统 OCR。
- 一次盲读约 20–24s，13 页里只对通过规则检查的页做，不会全量跑。

## 第三方

- [MiniCPM-OCR](https://github.com/OpenBMB/MiniCPM-OCR) · OpenBMB · Apache 2.0 — 认字
- [SenseVoice](https://github.com/QwenAudio/SenseVoice) · FunAudioLLM — 语音转写
- [llama.cpp](https://github.com/ggml-org/llama.cpp) · [sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx) — 推理引擎

## 演示页

`demo.html` —— 单文件、无依赖，双击就能开（或 `python3 -m http.server` 后访问）。

包含：四步链路 → 同一页两种结果对照 → 实测数据表 → 两条纪律 → 四条已知边界。
页面上的数字全部来自上面那些实测，不是摆拍。

```bash
python3 -m http.server 8100   # 然后开 http://127.0.0.1:8100/demo.html
```
