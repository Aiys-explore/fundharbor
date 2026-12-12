# 按角色验算 · A role-based walkthrough

[中文操作手册](operations.zh-CN.md) · [English home](../README.md) · [视频与文字稿](film.md) · [Examples](../examples/README.md)

## 先运行样例 · Open the demo

在新的本机文件夹完成 [Windows 准备](build.md)，双击 `FundHarbor Demo.cmd`。样例和空白工作区相互独立。演示数据会保留。每个练习从全新的样例开始，避免重复送审同一笔交易。

Use [Windows setup](build.md) in a fresh folder. Open `FundHarbor Demo.cmd` and choose **EN** if needed. Demo changes persist separately from the blank workspace. Start each exercise with a clean sample.

| 角色 / Profile | 在示例成长二期的职责 / Duty in Example Growth II |
| --- | --- |
| 经办01 / Maker 01 | 准备、试算与送审 / Prepare, preview and submit |
| 复核02 / Reviewer 02 | 独立核对、退回或通过 / Check, return or approve |
| 分发03 / Delivery 03 | 处理已核准文件 / Access approved packets |
| 只读04 / Reader 04 | 查看授权范围内的结果 / Inspect permitted results |
| 管理05 / Admin 05 | 管理账号和分工 / Administer users and roles |

样例切换身份只用于体验。切换到示例创投一期后，经办与复核职责互换。实际使用时每人独立登录，禁止共享账号。

Profile switching belongs to the demo. In Example Ventures I, maker and reviewer duties switch. In a blank workspace use individual logins.

## A. Keel Opportunities · 从 250 万到三户应付

1. **经办01** 选 Keel Opportunities。打开基金运营，截止日设为 **2026-01-01**。项目 Cobalt 成本 100 万元，退出并收回 250 万元。Juniper 成本 100 万元，仍持有，估值 40 万元。
2. 打开 **Carry 条款**，核对交割归属、毛分配倍数和 Cobalt 专属费率。选择 **计提 Carry**，不限定项目，填写未用过的编号和合成依据，按同日预览。核对 247,500 元后送审。
3. **复核02** 复核并过账。切回经办，选择 **收益分配 → 发起分配**，同日按 Cobalt 2,500,000 元预览。核准过账时，先前为这笔分配计提的 Carry 应转出。
4. 查看 **逐户回拨复核**。比较已宣告、整基金情景与已付超额。宣告不代表付款。

1. Choose **Maker 01 → Keel Opportunities → Operations**, as of **2026-01-01**. Each project cost CNY 1m. Cobalt has returned 2.5m and Juniper is still held at 400k.
2. In **Carry terms** inspect the closing allocations, marginal multiples and the Cobalt override. Preview a carry accrual for the same date with the project filter blank, an unused reference and fictional evidence. Submit once it agrees to 247,500.
3. As **Reviewer 02**, check and post. Return to the maker. Under distributions, preview a Cobalt distribution of 2,500,000 on the same day. Check the prior accrual release before approving and posting.
4. Compare the per-investor clawback review to the amounts declared and actually paid. A declaration creates a payable.

| CNY | 项目毛额 / Gross | 计提或转入 / Carry transfer | 分配额 / Allocation |
| --- | ---: | ---: | ---: |
| Drift LP | 1,500,000 | −180,000 | 1,320,000 |
| Pine LP | 750,000 | −67,500 | 682,500 |
| Keel GP | 250,000 | +247,500 | 497,500 |
| 合计 / Total | 2,500,000 | 0 | 2,500,000 |

Drift 收益 900,000 元，每 300,000 元按 10%、20%、30% 分档。Pine 在 Cobalt 的 450,000 元收益适用 15%。GP 自投免提。计提前毛值 2,900,000 元，分配前净值 2,652,500 元。分配后剩余资产为 Juniper 的 400,000 元。不能在已扣 Carry 的净值上再减含 Carry 的整笔分配。

Drift’s gain spans three 300,000 tiers at 10%, 20% and 30%. Pine’s 450,000 gain attracts a deal-specific 15%. The GP stake is exempt. Before distribution, gross value is 2,900,000 and NAV after accrual is 2,652,500. The 2,500,000 allocation already includes carry. Releasing the prior accrual leaves 400,000 of underlying assets.

**比较口径 / Comparator**　整基金毛值倍数含 40 万元估值，为 290 万 ÷ 200 万 = 1.45 倍。改用通用费率，计入另一项目的损失，900,000 × 90% × 10% = 81,000。两种情形相差 166,500 元。基准情形中已付超额为 0，不能直接据此发出追索指令。

The whole-fund comparator changes the profit pool **and** the applicable terms. Gross value including Juniper is 1.45× contributed capital. The general 10% tier applies to 90% of a 900,000 gain, producing 81,000. The gap is 166,500. Paid excess is zero in this example. A recovery decision needs the actual agreement, payments and any applicable limits.

## B. Quay Group · 看一笔抵销

经办进入 **示例成长二期 → 报告与分发 → 合并与内部抵销**。下载合成模板或选择 [Quay-Input.xlsx](../examples/Quay-Input.xlsx)，点击 **试算抵销**。先查范围，再打开抵销分录和归属明细。送审后由复核岗审批。若本机已有同截止日核准版，改用干净样例重做。

As Maker 01 in Example Growth II, open Reports & delivery and the consolidation section. Load [Quay-Input.xlsx](../examples/Quay-Input.xlsx), preview and check scope, eliminations and ownership. Submit and switch profiles to review. Compare with the [reviewed workbook](../examples/Quay-Reviewed.xlsx).

- Quay → Beacon 80% → Sail 75%。对 Sail 的有效权益为 60%。Tide 15% 在本例选用公允价值，不并入明细。范围依据须另行提供。
- In this example Beacon and Sail are fully consolidated. Effective parent ownership in Sail is 60%. Tide is carried at fair value under the supplied policy. A percentage alone is insufficient to establish scope.
- G-2 为 Sail 卖给 Beacon 的存货。内部结算价 300,000，集团成本 200,000，全部未售，抵销 100,000。全部批次期末未实现利润为 330,000，期初利润转回 20,000。
- In lot G-2 all goods remain inside the group. Eliminate 100,000 of margin. Across all lots the closing deferral is 330,000 and the opening release is 20,000.
- 合并资产 37,420,000，集团利润 2,920,000，归母 1,940,000，少数股东 980,000。单体凭证和基金净值不变。
- Expect assets of 37,420,000 and profit of 2,920,000, split 1,940,000 to owners and 980,000 to non-controlling interests. The worksheet has no posting path into source ledgers.

**反例 / Negative test**　另存输入表副本。把 Beacon 的 DUE_FROM 应收从 500,000 调为 499,999，同时将同一主体 CASH 从 200,000 调为 200,001。单体借贷仍平，但与 Sail 的 DUE_TO 不匹配，试算应停止。不要改动配套原件。

In a disposable input copy, reduce Beacon’s DUE_FROM by one yuan and increase its CASH by one yuan. Its trial still balances, but the reciprocal side is unchanged. Preview must reject the mismatch.

## C. 缴款、报告与通知 · Calls and delivery

在新样例的示例成长二期，由经办发起 CC-08。区分投资款和管理费。先试算，换人复核。选择已核准的数据制作通知，检查对象、金额、附件和邮件正文，再由分发账号下载 EML。若要看投资回报，切换到 Harbor I，检查 XIRR 的现金流日期与剩余估值。

In a clean Example Growth II sample, prepare CC-08 with separate investment and fee lines. Preview and review under different profiles. Use approved data to prepare a notice. Check the recipient, amount, attachment and message before the delivery profile downloads EML. In Harbor I, review the dated cash flows and residual valuation supporting XIRR.

**限制 / Limits**　示例不写入邮箱。简易本地 PDF 仅重排支持的段落与表格。Word 原版转档、经典 Outlook 草稿、Windows 用户凭据和企业策略要在使用环境独立验收。

The demo blocks mailbox writes. Local PDF layout handles supported paragraphs and tables. Validate Word export, classic Outlook drafts, Windows user-bound evidence and organizational policy on the target machine.
