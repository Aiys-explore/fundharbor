# System boundaries · 系统边界

```text
Windows launchers
  └── Python HTTP service on 127.0.0.1
       ├── Bundled React UI and isolated JE 0.1.0092 workbench
       ├── Accounts, per-fund permissions, thresholds, review and activity
       ├── SQLite workspace / separate persistent demo
       ├── Operations → journals → period reporting → recipient packets
       ├── Separate consolidation snapshots and history comparisons
       └── Optional desktop workers for Word export and Outlook drafts

GitHub Pages → fictional, browser-only calculations and a film
```

The static project site contains no connection to the local service. The demo and the blank workspace are distinct local stores. The service is designed for roles on one computer. Installing it on two computers does not synchronize their state.

公开页面只做虚构算例，不连接使用者的工作台。样例库和空白库相互独立。应用授权以账号、基金、职责、金额和审批阶段为基础，不能替代 Windows 的文件权限。

## Follow one amount · 追踪一笔金额

| Layer | Sources | Responsibility |
| --- | --- | --- |
| HTTP and storage | [server](../app/server.py), [core](../app/core.py), [business dispatch](../app/business.py) | Local start, storage initialization, authentication and dispatch |
| Duties and workflow | [team](../app/team.py), [approval flow](../app/flow.py), [signing](../app/signing.py) | Fund assignments, thresholds, prepare/review separation and evidence |
| Operations | [operations](../app/operations.py), [deals](../app/deals.py), [carry](../app/carry.py), [tiers](../app/tiers.py), [retention](../app/retention.py) | Contract scope, cost pools, accruals, allocations and retained amounts |
| Journals and review | [ledger](../app/ledger.py), [JE bridge](../app/je_link.py), [FX controls](../app/fx_control.py), [history copies](../app/history_copy.py) | Source trace, translated posting and a separate read-only comparison |
| Reporting | [performance](../app/performance.py), [financials](../app/financials.py), [reporting](../app/reporting.py) | Cash-flow metrics, statements and approved results |
| Consolidation | [model](../app/group_model.py), [Excel adapter](../app/group_excel.py), [workflow](../app/consolidation.py) | Independent scoped inputs, balanced eliminations, period handoff and workbook snapshots |
| Documents | [packets](../app/packets.py), [local PDF](../app/print_local.py), [Office worker](../app/office_worker.py) | Recipient-specific documents, revision checks, optional desktop conversion and drafts |

## Why the consolidation worksheet is separate

A holdings graph can look through vehicles without double-counting NAV. It cannot identify which investments to consolidate, distinguish internal margins from external profits or reconstruct an acquisition basis. The worksheet therefore requires a separately supported control perimeter and adjusted CNY inputs. `ROOT` is the parent, `FULL` is included line by line, and `FV` keeps the investment at fair value. The supplied policy is an input to review.

Mutual positions and activity are matched by entity, counterparty and reference. Internal inventory is followed by lot. The seller’s ownership chain determines how the elimination affects the allocation of profit. When an approved prior period is available, carry forward the approved balances, rounding and lots rather than reconstructing them from current percentages. Gaps and incompatible opening balances stop continuity. See [the specification](../tests/GROUP09.md).

穿透敞口不能直接给出控制结论。经办提供范围、依据、取得日基础和统一后的人民币试算表。双边项目按主体、对手方和业务编号核对。未实现存货利润按批次跟踪，沿卖方持股链分摊。后续期间承接已核准期末的批次与取整余额。首期只能使用提供的期初输入，不能恢复未提供的历年尾差。合并结果单独审批、留版和导出。

## Public adaptations

- The JE base uses fictional profiles and identifiers. Source replay and browser workpapers are available without another repository. [Rebuild and integrity checks](build.md) cover the embedded source and pinned modules.
- The Excel-to-Word and Doc Mailer integrations use local templates, input validation and versioned review gates. The desktop connectors are optional.
- Off-platform bank access, account screening, payment execution, automatic mail delivery and cross-device synchronization are outside this architecture.
