# 为什么从复核做起 · Why start with review

这里把公开调查、机构发布的模板和会计框架分别列出。产品举例均为合成情景，未开展独立行业访谈，不能用调研数字推算采用软件后的节省时间。本文记录设计取舍，实际会计与法律结论需要适用准则、协议和证据。

This is a desk review of public material. The examples are fictional. No original interviews or product productivity studies were conducted. The sources inform design choices. They do not validate a particular fund’s accounting, investor rights or regulatory compliance.

## 01　复核耗在哪里 · Time spent on reconciliation

[CSC · Future Private Capital CFO 2026](https://www.cscglobal.com/service/press/nearly-nine-in-ten-private-capital-data-validation/) 覆盖北美、欧洲、英国和亚太的 300 多名 GP 与 200 名 LP。88% 的受访 GP 报告，财务运营团队有 11% 至 50% 的时间用于核验、对账、重算或重做行政管理人的交付物。88% 描述回答该问题的 GP 占比。问卷不提供某一家机构节省工时的依据。

In CSC’s survey, 88% of participating GPs placed the time their finance and operations teams spent reviewing or rebuilding administrator deliverables in the 11–50% range. It is a self-reported interval from the surveyed population. We used it to frame a practical question. Can a reviewer trace an amount from a draft notice to the approved data behind it?

**设计 / Design**　保留来源、月度核对、版本、复核人和金额差异。Store source references, period checks, versioned decisions and breaks. [Try the notice review](walkthrough.md).

## 02　通知与对账 · Calls, fees and reporting

[ILPA Reporting Template v2.0](https://ilpa.org/resources-tools/resource-library/ilpa-reporting-template-v-2-0/) 与 [Capital Call & Distribution Template v2.0](https://ilpa.org/resources-tools/resource-library/ilpa-capital-call-distribution-template-v-2-0/) 提供可比较的报告、缴款和分配字段。项目按费用和投资目的分列金额，保留申报、收付、核准及逐户文档。使用自定义模板时仍需逐项建立字段映射，并检查成品。

The ILPA materials informed the decision to keep fee components, investment capital and investor-specific amounts visible separately. The supplied templates are local examples. This release makes no claim of template conformance or endorsement.

## 03　同一笔退出，两个口径 · Carry depends on the agreement

[ILPA Model LPAs](https://ilpa.org/industry-guidance/templates-standards-model-documents/model-lpa/) 同时提供整基金和逐项目示范协议。另见 [Whole of Fund](https://ilpa.org/wp-content/uploads/2020/07/ILPA-Model-Limited-Partnership-Agreement-Whole-of-Fund-Waterfall-July-2020.pdf#page=26) 和 [Deal by Deal](https://ilpa.org/wp-content/uploads/2020/07/ILPA-Model-Limited-Parnership-Agreement-Deal-By-Deal.pdf)。美国 SEC 检查部门的 [2020 私募基金顾问风险提示](https://www.sec.gov/files/Private%20Fund%20Risk%20Alert.pdf) 也讨论了费用分摊和披露方面的检查发现。该文件反映特定司法辖区的检查观察，不能据此替其他地区设定强制费率。

The ILPA models show why a calculation needs an explicit waterfall perimeter. The SEC staff observations informed a separate control question. Which agreement, fee basis and effective date support the charge? FundHarbor records these inputs. The specific rates and allocations in [Keel](../examples/README.md) were invented for the example.

**设计 / Design**　分开记录计提、应付、实际支付和回拨情景。Keep accrual, declared liability, payment and potential recovery separate. The 166,500 comparison includes the unexited asset and a change of contractual terms. The example supplies no automatic recovery instruction.

## 04　为什么穿透不能直接生成合并报表 · Scope before eliminations

[IFRS 10](https://www.ifrs.org/issued-standards/list-of-standards/ifrs-10-consolidated-financial-statements/) 将控制与合并范围联系起来，也规定投资实体相关例外。可对照 [AASB 10](https://standards.aasb.gov.au/aasb-10-nov-2024-0) 的 B86 和 B94 阅读集团内部交易抵销和损益归属。项目不会仅凭持股比例自动判断应否合并。

An ownership map can describe exposure. It cannot supply a control judgement, an investment entity assessment, acquisition-date measurements, counterparties or an inventory roll-forward. A consolidated worksheet needs those inputs before it can eliminate reciprocal balances and unrealized profits or attribute results.

**设计 / Design**　使用者显式标记 ROOT、FULL 和 FV。期初前已控制、期间边界和政策一致，才在独立工作底稿中抵销。Quay 的 G-2 批次若当期仍未售给外部客户，内部毛利 100,000 元全部递延。在[网页算例](https://aiys-explore.github.io/fundharbor/?lang=zh#quay)中调整对外销售比例，不会改变下载模板或原账。

The exercise assumes fixed ownership, cost-accounted investments for the controlled entities, aligned CNY balances and externally assessed tax and purchase allocation effects. Signed-off results remain separate from source books. These constraints leave variable control, cross-holdings, automatic tax adjustments and the consolidated cash-flow statement outside this release.
