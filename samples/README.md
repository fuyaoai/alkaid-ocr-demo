# samples/ · 合成样例（可公开）

真实案件材料含当事人姓名，**不进这个仓库**。这里的两份是结构同构的合成数据：
同样的列（时间 / 类目 / 金额 / 备注）、同样有合计行、金额同样自洽——链路行为与真实材料一致。

| 文件 | 用途 |
|---|---|
| `示例账目-识别结果.md` | 30 笔明细 + 合计 ¥131,628，加总自洽 → 规则检查通过 |
| `示例账目-合计被改错.md` | 合计改成 ¥133,628（+2,000）→ 规则检查拦下 |

不依赖模型就能验规则层：

```bash
node scripts/ocr-verify.mjs --in samples/示例账目-识别结果.md --out /tmp/ok.md --mode rules
node scripts/ocr-verify.mjs --in samples/示例账目-合计被改错.md --out /tmp/bad.md --mode rules
```
