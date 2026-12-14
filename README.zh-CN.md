# FundHarbor

**一套本地运行的私募基金运营工作台，连接投资人准入、交易、会计、分配与通知。**

[English](README.md) · [在线改金额试算](https://aiys-explore.github.io/fundharbor/?lang=zh#examples) · [看 1 分 54 秒操作演示](https://aiys-explore.github.io/fundharbor/watch.html?lang=zh&v=film3) · [下载 v0.9.0](https://github.com/Aiys-explore/fundharbor/releases/tag/v0.9.0)

一笔 250 万元的退出款，逐项目计算的 Carry 是 **247,500 元**，按整基金通用条款复算是 **81,000 元**。两张表都平，签字前该核对什么？

打开 [Keel 交互算例](https://aiys-explore.github.io/fundharbor/?lang=zh#keel)，把退出额改到Drift 第一档上限上下 1 元。再看各档计提、每户应付和已经付出的钱。基准情形下，16.65 万元是需要解释的口径差异，尚未实际支付，已付超额为零。

[![示例成长二期工作台，展示应收缴款、复核任务与运营入口](docs/media/start.png)](https://aiys-explore.github.io/fundharbor/watch.html?lang=zh&v=film3)

## 在 Windows x64 上运行

1. 下载 [源码包](https://github.com/Aiys-explore/fundharbor/releases/download/v0.9.0/FundHarbor-v0.9.0-source.zip)，完整解压到一个可写的本机新目录。也可以克隆本仓库。
2. 双击 **Prepare Windows.cmd**。首次准备需联网，从官方来源获取[固定依赖](dependencies.json)，程序校验后在当前文件夹建立独立运行环境。无需先装 npm、外部数据库或注册账号。
3. 打开 **体验样例.cmd** 或 **FundHarbor Demo.cmd**。保留命令窗口，选 **经办01** 和 **Keel Opportunities**，在基金运营将日期设为 **2026-01-01**。换 **复核02** 处理送审事项。右上角可切换界面语言。
4. 退出时先登出，再到命令窗口按 Ctrl+C。样例会保存，重做练习可在新目录解压并准备环境。**Start FundHarbor.cmd** 建立独立空白工作区。

准备完成后，核心流程可离线运行。服务只监听本机，每次启动使用新端口。下次仍从启动器进入。[安装与构建](guides/build.md)包含缓存还原、开发环境和故障排查。

## 两个可以动手核对的案例

| 想弄清的问题 | 从哪里开始 | 核对结果 |
| --- | --- | --- |
| 多收一元，哪部分跨档？ | [Keel 公式工作簿](examples/Keel-Carry.xlsx)，首张表 C5 输入退出额 | 基准情形下 Drift 计提 18 万、Pine 计提 6.75 万，计提后净值 2,652,500 元 |
| 集团内转了一次存货，利润实现了吗？ | [Quay 输入表](examples/Quay-Input.xlsx)与[核准底稿](examples/Quay-Reviewed.xlsx) | G-2 期末全未对外售出，抵销内部利润 10 万元。集团利润 292 万元，归母 194 万元，少数股东 98 万元 |

[跟着样例操作](guides/walkthrough.md) · [完整操作手册](guides/operations.zh-CN.md) · [核对方法](examples/README.md) · [痛点调研和设计依据](guides/research.md)

## 从募集到退出

| 环节 | 可以完成的工作 |
| --- | --- |
| 设立与募集 | 基金与 LP、GP 档案，KYC 材料和到期复核，签约记录，分段生效的合同条款，差异化管理费基数和费率 |
| 缴款与资金 | 区分投资款与管理费，套用通知模板，登记收款和更正，导入银行流水并核对未达项 |
| 投资与费用 | 项目建档、交割批次、估值、处置、回款、费用计划和预提，查看投资清单及 XIRR 现金流 |
| 计提与分配 | 整基金或逐项目 Carry，边际分档、专属条款、优先回报、追补、计提转出、留存、分配及回拨复核 |
| 会计与关账 | 基于 JE 0.1.0092 的工作底稿，多币种及折算、制证、复核、过账、冲回、锁期、试算与支持格式的历史副本平行核验 |
| 合并与抵销 | 对固定控制链做独立人民币合并底稿。抵销投资与权益、内部往来及损益，承接存货批次，逐层计算少数股东权益 |
| 报告与分发 | 财务报表、Excel 到 Word 填充及校验、DOCX、简易本地 PDF、可选 Word 原版转档、逐户附件检查、EML 及可选经典 Outlook 草稿 |

主界面支持中英文，内嵌的 JE 旧版工作底稿保留中文。名称、合同原文、审批意见和已核准文件不会随界面语言改变。

<details>
<summary>查看合并和通知核对界面</summary>

![合并范围、损益归属和权益变动](docs/media/scope.png)

![逐户核对收件人、正文与附件](docs/media/print.png)
</details>

## 用于哪些场景

这是带虚构样例的**开发候选版**。正式使用前需独立复核合同、估值、历史余额、内部控制和报告要求。

- 一台电脑可按不同账号分工。暂不支持跨电脑协作、银行直联、自动划款、自动发送、外部身份筛查或监管申报。
- 合并范围和取得日基础须由使用者提供。仅针对期初前已取得控制、期内持股固定、口径与币种已统一的树形结构。购买价分摊和税项在外部处理。暂不支持期中并购处置、交叉持股、负商誉、其他综合收益、自动递延税或合并现金流量表。底稿不回写单体账。
- 本地 PDF 适用简单文字和表格。需要原版分页时须有可用的桌面 Word。本机邮箱草稿依赖经典 Outlook 配置，样例库禁止写入邮箱。
- 普通数据库、下载文件和兼容备份没有整体加密。请使用受控目录并演练加密备份恢复。部分原件依赖原 Windows 用户。详见[安全与恢复](SECURITY.md)。

## 开发与核验

源码包含 Python、JSX、CSS、JE 回放源码、文档模板、可直接运行的前端资源及合成测试。[架构](guides/architecture.md) · [构建](guides/build.md) · [测试范围](guides/verification.md) · [双语视频文字稿](guides/film3.md) · [贡献指南](CONTRIBUTING.md)

FundHarbor 自研代码按 **AGPL-3.0-only** 发布。原有组件保留各自版权及许可。详见 [LICENSE](LICENSE) 和 [第三方声明](THIRD_PARTY_NOTICES.md)。
