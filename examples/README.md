# 可复算的虚构案例 · Reproducible examples

All amounts are CNY. Inputs, entities, agreements, recipients and cash flows are fictional. The app does not need live data to run either example.

所有金额均以人民币计。工作簿仅含合成数据，不含真实账套。首次打开请保留一份原件，另存副本练习。

## Keel Opportunities

[Keel-Carry.xlsx](Keel-Carry.xlsx) preserves the **0.8** exercise with 144 formulas and cached results. It was rechecked against the public **0.9.0** engine. The first tab takes whole-yuan proceeds in **C5**. The second contains fixed checkpoints. Use a spreadsheet viewer capable of recalculation to change the inputs. A zero row is included for teaching only. The live exercise accepts **1 to 3,000,000** whole yuan.

该表保留 0.8 的原始样例标记，已按公开版 0.9.0 复核。第一张表修改 **C5**，第二张表保存固定核对数。浏览器预览未必支持重算。0 元仅作说明，网页接受 1 至 3,000,000 的整数元。[keel.json](keel.json) 的退出额以元表示，名称以 Cents 结尾的字段以分表示。

| 退出额 / Exit | Drift | Pine | Carry | 分配前净值 / NAV before distribution |
| ---: | ---: | ---: | ---: | ---: |
| 1,499,999 | 29,999.94 | 22,499.96 | 52,499.90 | 1,847,499.10 |
| 1,500,000 | 30,000.00 | 22,500.00 | 52,500.00 | 1,847,500.00 |
| 1,500,001 | 30,000.12 | 22,500.05 | 52,500.17 | 1,847,500.83 |
| 2,500,000 | 180,000.00 | 67,500.00 | 247,500.00 | 2,652,500.00 |

每户每档按分四舍五入。第一档上限前后一元变化不对称，原因是边际费率改变与逐项取整。净值包含未退出项目 Juniper 的 400,000 元估值。宣告后余下的资产仍为 Juniper。

Round each investor and tier to cents, half up. Changing marginal rates and individual rounding explain the asymmetry at the first cap. The 400,000 mark on Juniper stays in NAV. [Walkthrough](../guides/walkthrough.md) explains why pending distributions and payments must remain separate.

## Quay Group

[Quay-Input.xlsx](Quay-Input.xlsx) contains five import sheets including a guide. [Quay-Reviewed.xlsx](Quay-Reviewed.xlsx) shows the eleven-sheet result approved by fictional demo profiles. Import the **input** file only. Its SHA-256 is recorded on the result cover. Local timestamps, IDs and review hashes can vary on a fresh run.

导入五页输入模板。十一页核准稿用于对照，不能作为输入回传。两份文件均以 G-2 未对外出售为基准。[quay.json](quay.json) 为单独试算的五种对外出售情景，金额单位为元。假定 Beacon 按内部买价对外卖出，已售部分转入成本，对应现金和外部销售同步增加。

Run the checks from the project root after setup. With Node.js and the local runtime, or the restored Node executable:

```powershell
.\runtime\python.exe -B tools\verify_examples.py
.\runtime\python.exe -B tests\keel_scenarios08.py
.\runtime\je-node.exe tests\site_examples.cjs
```

The live engine recreates 14 in-memory exits and writes a new results file under `.qa`. Compare it with [keel.json](keel.json). The spreadsheet check independently matches 98 monetary checkpoints, validates the source workbook hash and recalculates the five Quay scenarios. The JavaScript test compares the browser arithmetic to both fixture sets.
