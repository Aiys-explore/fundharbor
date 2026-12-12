# Security and data boundaries · 安全与数据边界

## Before trying the app

- Start with the fictional demo. This development release has not received an independent security certification or an audit opinion.
- Run on a controlled Windows x64 machine. Use a writable folder protected by local access controls. Do not share an active database through a network drive, cloud sync, port forwarding or an exposed reverse proxy. The app listens on loopback. Access to the host filesystem is more powerful than any in-app role.
- Keep the sample workspace separate from operational data. Sample roles are selectable for demonstration. In the blank workspace create individual accounts, use unique passwords and test scope, delegation, removal and review limits with synthetic events.
- Do not paste sensitive information into the public examples. They run locally in the visitor’s browser and accept synthetic amounts. No fund backend is exposed on GitHub Pages. The hosting provider still serves the web requests.

## Files, evidence and backups

The ordinary database, exports, compatibility backups and downloaded emails are not protected by full application-level encryption. Use a protected device and restrict folder access. Do not commit workspaces, credentials, Office profiles, documents, logs or evidence to Git.

For an encrypted backup, stop the app and open **FundHarbor Encrypted Backup.cmd**. Use the backup option, retain the passphrase separately and test the restore into a new directory. The encrypted format uses scrypt and AES-256-GCM for supported databases up to 256 MiB. Exported documents, browser settings and the demo workspace are separate. KYC and agreement originals rely on the original Windows identity through DPAPI. A backup password alone does not move those originals to a different Windows user. Keep independently controlled originals and verify recovery under the intended identity. See [backup instructions](guides/operations.zh-CN.md).

## Office and message handling

Review every recipient, attachment and generated page. Mailbox writes are disabled in the demo. A configured classic Outlook profile can save drafts from an authorized blank workspace. The application does not send messages or initiate payments. If the status of a draft is uncertain, reconcile the draft folder before attempting another save. Only open trusted files with desktop applications.

## Reporting an issue

Use a private vulnerability report on GitHub when the repository offers it. Otherwise, ask the maintainer for a private reporting channel without disclosing technical details. For other bugs, provide a small fictional reproducer, the release identifier, expected and observed results and the roles involved. Never attach real workbooks, database extracts, addresses, account numbers, private URLs or credentials to a public issue.

## 中文

首次使用只选虚构样例。请在受控 Windows 电脑上运行，保持本机监听，禁止把运行中的数据库放在同步盘或共享盘，不要对公网暴露端口。本机文件访问权可以绕过应用角色边界。样例允许直接切换身份，正式工作区每人应使用独立账号。

普通数据库、导出文档和兼容备份没有整体加密。关闭程序后，可用 **FundHarbor Encrypted Backup.cmd** 创建加密备份，支持最大 256 MiB 的工作区数据库。口令单独保管。恢复先在新目录、原 Windows 身份下演练。KYC 与签约原件还依赖原 Windows 用户的 DPAPI 密钥。请另行保留受控原件。下载文件、样例库及浏览器设置不在备份内。

样例不能写邮箱。核对每户收件人、正文和附件，草稿保存状态不明时先核对邮箱。发现安全问题时请优先使用 GitHub 私下报告功能。若仓库没有相应入口，仅请求私下联系渠道，不要把细节或业务数据写入公开问题。
