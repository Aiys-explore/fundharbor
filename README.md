# FundHarbor

**A local workbench for private capital operations, from investor onboarding to the last distribution notice.**

[简体中文](README.zh-CN.md) · [Interactive examples](https://aiys-explore.github.io/fundharbor/?lang=en#examples) · [Watch the film · 01:54](https://aiys-explore.github.io/fundharbor/watch.html?lang=en&v=film3) · [Download v0.9.0](https://github.com/Aiys-explore/fundharbor/releases/tag/v0.9.0)

A fund sells an investment for CNY 2.5 million. One schedule says **247,500** of carry. Another says **81,000**. Both add up. What would you check before signing?

Open the [Keel example](https://aiys-explore.github.io/fundharbor/?lang=en#keel). Change the proceeds by one yuan at the first marginal tier cap. Then follow the accrual, the three allocations and the cash actually paid. The CNY 166,500 difference is a review item. In this fictional case no carry has yet been paid.

[![English workspace for Example Growth II with outstanding calls, review tasks and fund operations](docs/media/board.png)](https://aiys-explore.github.io/fundharbor/watch.html?lang=en&v=film3)

## First run on Windows x64

1. Download the [source ZIP](https://github.com/Aiys-explore/fundharbor/releases/download/v0.9.0/FundHarbor-v0.9.0-source.zip) or clone this repository. Extract the entire folder into a new **writable local directory**.
2. Double-click **Prepare Windows.cmd**. The first run needs internet access to download the official, pinned inputs in [dependencies.json](dependencies.json). Preparation verifies the archives and builds a local runtime. No npm install, external database or account registration is needed.
3. Open **FundHarbor Demo.cmd**. Keep the console open. Click **EN**, select **Maker 01**, choose **Keel Opportunities** and set the operations date to **2026-01-01**. A second user, **Reviewer 02**, can review the proposed entry.
4. To exit, sign out and press Ctrl+C in the console. To repeat from a clean state, extract into another folder and run preparation there. **Start FundHarbor.cmd** creates a separate empty workspace for a new organization.

The app binds to loopback on a fresh port. Use the launcher each time. The sample and the blank workspace persist separately. Once prepared, core workflows run offline. [Setup, recovery and development](guides/build.md) cover verified caches, rebuilds, tests and troubleshooting.

## Try two traceable examples

| Question | Start here | Check |
| --- | --- | --- |
| Which rate applies to the next yuan? | [Keel workbook](examples/Keel-Carry.xlsx) · Change C5 in the first sheet | At 2.5m, Drift accrues 180,000 and Pine 67,500. NAV after accrual is 2,652,500. |
| Has a group made a profit by moving inventory between subsidiaries? | [Quay input](examples/Quay-Input.xlsx) · [Reviewed result](examples/Quay-Reviewed.xlsx) | Lot G-2 remains unsold externally. Eliminate 100,000 of margin. Group profit is 2,920,000, including 980,000 attributable to non-controlling interests. |

[Step through both cases](guides/walkthrough.md) · [How the examples are checked](examples/README.md) · [Research and design rationale](guides/research.md)

## What is connected

| Work | Available in the local app |
| --- | --- |
| Set up a fund | Investor and GP records, KYC evidence, expiry review, signing records, effective-dated terms, management fee bases and exceptions |
| Call and reconcile capital | Separate investment and fee components, editable notice templates, receipts, reversals, imported bank lines and reconciliation |
| Invest and monitor | Deal lots, settlement, valuations, disposals, collections, expenses and accrual schedules, investment schedules and dated cash flows for XIRR |
| Allocate returns | Whole-fund or deal-by-deal carry, tiered marginal rates, LP overrides, preferred return, catch-up, accrual releases, allocations, retention and clawback comparisons |
| Prepare and close | JE 0.1.0092-derived working papers, FX and translated entries, approval, posting, reversals, close checks, trial balances and read-only comparison of supported history copies |
| Consolidate | Separate CNY worksheet for fixed control trees, investment/equity and intercompany eliminations, inventory margins across periods and attribution by ownership layer |
| Report and deliver | Financial statements, Excel-to-Word mapping and validation, DOCX, simple local PDF, optional desktop Word export, recipient checks, EML packets and optional classic Outlook drafts |

The main interface supports Chinese and English. The embedded legacy JE desk remains in Chinese. User records, contract wording, review comments and approved documents retain their original language.

<details>
<summary>See the consolidation and delivery screens</summary>

![Consolidation scope, profit attribution and equity bridge](docs/media/engroup.png)

![Review a single recipient, amount and attachment before downloading an EML draft](docs/media/delivery.png)
</details>

## Scope and safety

This is a **development release** with fictional data. Use it for evaluation and controlled testing. Validate contracts, valuations, opening balances, controls and reporting requirements before relying on any output.

- Roles share one local installation. No cross-computer collaboration, bank connection, automatic transfer, automatic sending, external identity screening or regulatory filing is provided.
- A control decision and acquisition basis must be supplied. Consolidation assumes fixed ownership from before the opening date, aligned CNY trials and externally reviewed purchase allocation and taxes. It does not handle mid-period acquisitions or disposals, cross-holdings, bargain purchases, OCI, automatic deferred tax or consolidated cash-flow preparation. It never posts back to entity ledgers.
- Local PDF rendering covers simple text and tables. Exact Word pagination needs an installed, working desktop Word. Creating an Outlook draft requires a configured classic Outlook profile. The demo blocks mailbox writes.
- Ordinary database files, downloads and compatibility backups are not fully encrypted. Use controlled directories. Encrypted backup is available. Some evidence remains bound to the original Windows user. Read [security and restore limits](SECURITY.md) first.

## Build, verify and contribute

The repository includes editable Python, JSX, CSS, JE replay sources, document templates, prebuilt browser assets and synthetic tests. See [architecture](guides/architecture.md), [build instructions](guides/build.md), [test scope](guides/verification.md), [film transcript](guides/film3.md) and [contributing](CONTRIBUTING.md). Please use fictional reproductions in issues.

FundHarbor original code is licensed under **AGPL-3.0-only**. See the [license](LICENSE) and [third-party notices](THIRD_PARTY_NOTICES.md) for included components and separately installed dependencies.
