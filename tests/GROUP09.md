# FundHarbor 0.9 合并工作底稿 · 合成验收口径

验收接口为 group_model.calculate(data) 和 business.dispatch 下的 group_*。全部金额以分传递，导入 Excel 用元。按预先统一会计政策、完成折算与并购日分摊的人民币试算表工作。仅覆盖期初前已取得控制、期内股权和控制不变、不涉及 OCI、递延税额影响已经在外部评估或调整的单母公司树。控制、投资实体例外及单独报表计量根据书面依据人工判断。工作底稿不改原账，不代替签发财务报告。

- data 为 number, start, day, policy, entities, lines。全部必填。policy 填合并范围及税务处理批准依据。entities 各行 code, name, mode, parent, percent, acquired, start, day, currency, ref。一个 ROOT，parent/acquired 为空，percent 为字符串 100。其余 FULL 或 FV，parent 是直接上级。FULL 要求 acquired 严格早于 start，正持股至 100%，两层以上递归。FV 不导入子表，保留母公司指定的 FV_ASSET。ref 为控制判断、例外或试算表版本依据。币种 CNY。
- lines 非零行字段 entity, account, kind, amount, peer, ref。account 是唯一底稿行号，单实体内不可重复。正借负贷。普通行 peer 和 ref 为空。CASH、ASSET、INVENTORY、LIABILITY、CAPITAL、PRE_ACQ、RETAINED、REVENUE、EXPENSE、TAX、DRAW。CAPITAL 是实收资本，每主体必有。FULL 的 CAPITAL+PRE_ACQ 为取得日已调整净资产。RETAINED 仅期初取得后未分配额。DRAW 为母公司向外部分派。
- COST 或 FV_ASSET，peer 对应直接下属，ref 必填，一个子主体一个余额。COST 按成本法且不低于比例净资产，差额作为比例法商誉。负商誉、纯权益法、当期收购、交叉持股及未调整的购买价分摊不在范围。
- 同一 ref 在内部交易中唯一标识一组交易。每组双向 peer 严格一致，全部金额相等。DUE_FROM/DUE_TO、LOAN_OUT/LOAN_IN、FEE_EXP/FEE_REV、INT_EXP/INT_REV。DIV_PAID 从 FULL 向上级，填毛额借方，DIV_INCOME 填直接上级享有的份额贷方。少数股东股利保留为对外分派。
- 本期内部存货销售同一 ref，卖方 SALE 贷方及 SALE_COST 借方，买方 BUY_SOLD 与 BUY_HELD 借方之和等于售价。期初存货为买方 PRIOR_SOLD、PRIOR_HELD，卖方在 data.lots 中为每个上期 ref 列 seller,buyer,ref,price,cost（即期初仍持有部分的内部结算价及集团成本）。data.lots 必填，可空列表。本期与期初每组可全部已售或未售。成本大于价款须单独判断减值，拒绝。利润按卖方比例分配。外部出售结转上年递延利润。金额按每一交易、每一直接股权层四舍五入，尾差给持有方。
- calculate 返回 summary（assets,liabilities,equity,profit,ownerProfit,nciProfit,ownerEquity,nciEquity,goodwill,unrealized,released,dividends,ownerOpening,nciOpening,nciDividends），journal（按组抵销），trial（before、adjust、after 按列报类别），interests（逐层归属）。测试应独立用现金、对外余额及分成复算，不从产品读取期望。
- HTTP 路由 group_template 空参数下载合成范例，group_preview 用 file（base64 XLSX）或 data 取得 signature，group_submit 同一输入加 signature 锁定版本。group_overview、group_detail(id)、group_endorse(id,stamp,note)、group_review(id,stamp,accept,note)、group_excel(id,stamp)。经办可预览提交，复核可初终审，经办不得自审。只读仅看核准历史，IR、管理员、非 reporting 委派、跨基金不得读取。金额门槛为各主体借方合计与抵销借方合计取高。相同基金、根主体和截止日串行修订，已核准版保留，退回不改历史。

## 跨期和尾差

同一基金、根主体、连续期间自动承接上期核准版本。按分保留各层已分配的少数股东留存，不用累计净额反算历史分配。下期有核准或在审版本时，不可直接修订前期。第一期按输入合计归属，不复原未知的历史尾差。期初净额、取得基础、控制结构或结转存货不符时停止提交。

每笔先算少数股东份额，按绝对值四舍五入，直接上级取余额。上级分红份额舍入为零时，仅录入下属毛额。先按剩余存货比例求期末递延，再以期初递延减余额得转回。期初结转成本明确为零时可录 0，不允许遗漏。至少包含一家 FULL 子公司。仅有 FV 投资时没有合并范围，继续按单体报表管理。
