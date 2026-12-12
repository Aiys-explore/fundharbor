# FundHarbor · 04:28

[中文播放器](https://aiys-explore.github.io/fundharbor/watch.html?lang=zh) · [English player](https://aiys-explore.github.io/fundharbor/watch.html?lang=en) · [中文字幕](../docs/media/FundHarbor.zh.srt) · [English captions](../docs/media/FundHarbor.en.srt)

The walkthrough uses actual screens captured from the public demo. Motion, pointer emphasis and numerical explanations were composed for the film. All funds and transactions are fictional. Mandarin narration was synthesized offline, accompanied by original procedural music.

介绍片使用公开样例的界面截图，配以步骤高亮、计算图解、合成旁白与原创配乐。点击时间可从相应场景观看。[调查原文](https://www.cscglobal.com/service/press/nearly-nine-in-ten-private-capital-data-validation/) · [调研、合同与会计资料](research.md) · [制作说明](../THIRD_PARTY_NOTICES.md)

## [00:00](https://aiys-explore.github.io/fundharbor/watch.html?t=0.00)　一笔退出 / One exit

同一笔退出款，两张表上的业绩报酬，差了十六万六千五百元。如果要你签字，你会先翻哪一页合同？

One exit. Two carry calculations. A gap of CNY 166,500. Which clause would you check before signing off?

## [00:10](https://aiys-explore.github.io/fundharbor/watch.html?t=10.67)　核对花费的时间 / Survey

在一项覆盖三百多位基金管理人的调查里，百分之八十八的受访者说，财务和运营团队要花超过一成、甚至一半的时间，核对、重算或重做基金行政管理人交来的结果。

A survey of more than 300 private capital GPs found that 88% reported that their finance and operations teams spent 11–50% of their time checking, reconciling or rebuilding administrator outputs.

## [00:25](https://aiys-explore.github.io/fundharbor/watch.html?t=25.30)　四次交接 / Handoffs

一笔钱，从银行流水到投资人通知，中间要换好几次手。只要有一处沿用了旧条款，哪怕每张表都加得平，分给每个人的钱也可能不对。

Cash passes through several hands on its way from a bank statement to an investor notice. An old clause can change each payout even when every sheet balances.

## [00:37](https://aiys-explore.github.io/fundharbor/watch.html?t=37.63)　工作台 / Workbench

这就是我做这套本地开源工作台的原因。接下来，用一只虚构基金，沿着这笔钱走一遍。

That is why I built FundHarbor, an open-source local workbench. Let’s follow the money through a fictional fund.

## [00:45](https://aiys-explore.github.io/fundharbor/watch.html?t=45.67)　启动 / Setup

下载源码，完整解压。第一次先双击准备程序，等它校验完依赖。再打开体验样例。浏览器连到这台电脑，右上角可以切换中英文。

Download and extract the source. Run Prepare Windows once to verify the dependencies. Open FundHarbor Demo. The browser connects locally. Switch languages at the top right.

## [00:58](https://aiys-explore.github.io/fundharbor/watch.html?t=58.33)　角色 / Roles

选经办岗，进入样例。要复核，就换另一个账号。同一个人即使兼任两个角色，也不能批准自己送审的业务。

Choose Maker to enter the demo. Switch accounts to review. A maker cannot approve their own submission, even with both roles.

## [01:08](https://aiys-explore.github.io/fundharbor/watch.html?t=68.00)　准入与协议 / Onboarding

先看投资人。身份资料什么时候到期，合同里有没有单独约定？比如，同一只基金里，有人按实缴收管理费，有人另有费率。

Start with the investor. When do records expire? Are there any special terms? Some agreements charge fees on paid-in capital. Others use a negotiated rate.

## [01:20](https://aiys-explore.github.io/fundharbor/watch.html?t=80.03)　缴款与收款 / Receipts

发起缴款时，把投资本金和管理费分开列。钱到账后，再拿银行流水逐笔核对。通知金额和实际收款，各有记录。

Separate investment capital from management fees in the call. Match receipts against the bank statement. Calls and cash received stay separate.

## [01:30](https://aiys-explore.github.io/fundharbor/watch.html?t=90.97)　凭证 / Journals

再到会计凭证。经办人检查科目、币种、汇率和借贷方向。复核通过再过账。发现差异，可以回到原来的业务记录。

For each journal, the maker checks the accounts, currency, exchange rate and debit or credit. Post after review. Trace a discrepancy back to its source.

## [01:42](https://aiys-explore.github.io/fundharbor/watch.html?t=102.03)　交易与费用 / Transactions

投资从建档、交割，一直记到估值和退出。卖出和收到钱是两件事。费用也要分清计提和支付。

Track an investment from setup and closing through valuation and exit. A sale can precede collection. An expense can accrue before payment.

## [01:51](https://aiys-explore.github.io/fundharbor/watch.html?t=111.30)　Keel Opportunities

现在选这只基金，把日期设到二零二六年一月一日。两个项目各投一百万。第一个收回二百五十万，第二个还没卖，估值只剩四十万。

Select Keel Opportunities and set the date to 1 January 2026. Each project cost one million. Cobalt returned 2.5 million. Juniper is still held at 400,000.

## [02:04](https://aiys-explore.github.io/fundharbor/watch.html?t=124.13)　分档 / Marginal tiers

打开业绩报酬条款。第一位投资人分到九十万收益，分三档算。每档三十万，分别提三万、六万、九万。加起来是十八万。只有最后一档用到了百分之三十。

Open Carry terms. Drift’s 900,000 gain runs through three marginal tiers. Each tier covers 300,000. Charges of 30,000, 60,000 and 90,000 total 180,000. Only the last tier attracts 30%.

## [02:19](https://aiys-explore.github.io/fundharbor/watch.html?t=139.43)　专属条款 / Overrides

另一位投资人有项目专属条款，四十五万收益按百分之十五算。再加六万七千五百元，合计二十四万七千五百元。管理人自己投的那一份，在这个例子里不提取报酬。

Pine’s deal-specific clause charges 15% on its 450,000 gain. Add 67,500 for total carry of 247,500. The GP’s own investment carries no fee in this example.

## [02:34](https://aiys-explore.github.io/fundharbor/watch.html?t=154.47)　收益分配 / Distribution

预览计提，复核过账。再选项目，发起二百五十万的分配。核对三户的金额。先前已经计提的部分，这次要转出，避免扣两遍。

Preview, review and post the accrual. Then propose a 2.5 million distribution for Cobalt. Check all three allocations. Release the prior accrual to avoid charging twice.

## [02:46](https://aiys-explore.github.io/fundharbor/watch.html?t=166.57)　口径差异 / Comparison

回到开头。如果按整只基金的通用条款重算，另一个项目的损失也要计入。这时只算出八万一千元。十六万六千五百元的差距，就出在这里。这笔差额用来复核。还没付出去的钱，不能当成已经多付。

Return to the opening question. The whole-fund comparison includes Juniper’s loss and uses the general terms. That yields 81,000. It explains the 166,500 difference. Treat this as a review flag. An unpaid amount is not a cash overpayment.

## [03:05](https://aiys-explore.github.io/fundharbor/watch.html?t=185.70)　合并范围 / Scope

再看另一个例子。三层持股，哪些公司应该并进来？下载合并模板。先按书面判断标明控制范围，有一项投资仍然按公允价值列示。

Now consider a three-level group. Which entities belong in consolidation? Download the template and document the scope. One investment stays at fair value.

## [03:17](https://aiys-explore.github.io/fundharbor/watch.html?t=197.70)　存货 / Inventory

看这笔内部交易。成本二十万的存货，集团内卖了三十万。期末一件都没卖给外部客户。这十万利润，就要在合并底稿里抵销。

Inventory costing 200,000 changed hands inside the group for 300,000. None reached an outside buyer. Eliminate the 100,000 profit in the worksheet.

## [03:30](https://aiys-explore.github.io/fundharbor/watch.html?t=210.37)　利润归属 / Attribution

试算后，集团利润二百九十二万，归母一百九十四万，少数股东九十八万。可以逐笔查看抵销分录，导出工作簿。原来的单体账不动。

Group profit is 2.92 million. Owners receive 1.94 million and non-controlling interests 980,000. Inspect the eliminations and export the workbook. Entity ledgers stay unchanged.

## [03:43](https://aiys-explore.github.io/fundharbor/watch.html?t=223.13)　报告 / Reports

回到报告。先核对项目清单和内部收益率用到的现金流。再看报表勾稽。数字对不上，就在交付前查清楚。

Review the investment schedule and the cash flows behind the internal rate of return. Check the statement reconciliations before releasing the report.

## [03:53](https://aiys-explore.github.io/fundharbor/watch.html?t=233.53)　分发 / Delivery

把核准的数据填进通知模板，逐户检查收件人、金额和附件。可以导出邮件文件，或在本机生成草稿。最后由人确认发送。

Merge approved figures into the notice template. Check each recipient, amount and attachment. Export a message file or create a local draft. A person decides when to send.

## [04:06](https://aiys-explore.github.io/fundharbor/watch.html?t=246.07)　边界 / Limits

这套工作台支持同一台电脑上分角色操作，暂时不做跨电脑协作和银行直联。遇到期中收购、交叉持股，合并范围和调整还要另做分析。

Roles share one computer. Cross-device collaboration and direct bank connections are out of scope. Mid-period acquisitions and cross-holdings need separate analysis.

## [04:17](https://aiys-explore.github.io/fundharbor/watch.html?t=257.97)　开始验算 / Try it

源码、算例和操作说明都在这里。试着改一下退出金额，看看哪一档的报酬先变。

Find the source, examples and instructions here. Change the exit proceeds and see which carry tier moves first.
