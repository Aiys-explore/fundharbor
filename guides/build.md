# 安装、构建与恢复 · Setup and builds

## Windows x64

- 下载版本页面的源码 ZIP，解压到可写、非共享、非同步的新目录。保留全部层级。不要覆盖旧工作区。普通使用无需 npm 或预装 Python。
- Double-click **Prepare Windows.cmd** once in the extracted directory. Internet access is required to fetch pinned Python and Node archives plus the runtime wheels. Preparation builds a private `runtime` folder and keeps downloads in `.downloads`. You can read [the pinned input list](../dependencies.json) and [restoration code](../tools/restore.py) first.
- 等待出现 Ready 后，打开 **FundHarbor Demo.cmd** 或 **体验样例.cmd**。登录页选择 EN 或中文。**Start FundHarbor.cmd** 是空白入口。不要把样例库当作正式账套。保留启动窗口，退出时登出再按 Ctrl+C。
- The main app opens a browser on a random loopback port. Old bookmarks can point at a dead port. Use the launcher on each run. The two workspaces persist separately. Restarting reuses the data in the chosen directory.
- 初次启动时未检测到运行层，请先看准备程序的报错。下载被拦截、归档损坏或摘要不符时，保留原目录，另开新目录，从发布页重新核对输入。不要关闭证书或摘要验证。

### 检查与离线准备 · Verification and offline preparation

Run from a PowerShell terminal at the project root. The first command also prepares a fresh directory if necessary. The next three run local checks without opening the app.

```powershell
& ".\Prepare Windows.cmd" --check
& ".\FundHarbor Demo.cmd" --check
& ".\Start FundHarbor.cmd" --check
.\runtime\python.exe -I -S -B tools\restore.py --verify
```

For a separate offline installation, retain the 11 verified archives from a successful preparation. Use a clean local copy of the cache on the target Windows x64 machine. Run the following from a **new source directory** using a working 64-bit CPython 3.13+ host. The example cache location is a placeholder. This command creates the local runtime, not a workspace migration.

```powershell
python -I -B tools\restore.py --cache "D:\FundHarborCache" --offline
```

离线准备需要完整的官方依赖归档和可用的 64 位 CPython 3.13 或更新版本。不要复制业务数据库进缓存。运营工作区另走备份恢复。锁定的程序运行层使用 CPython 3.14.6 与 Node.js 24.18.0。

### 可选的桌面能力 · Optional desktop features

Core workflows, workbooks, local PDF layout and EML export do not need Microsoft Office. Desktop Word export requires the registered Word application, writable temporary storage and an interactive Windows session. The launcher checks local Office storage with the bundled host first. It can use a compatible installed 64-bit CPython 3.14 in standard locations if the probe fails. The app still uses the restored libraries. A temporary storage failure can leave simple local PDF layout available.

Word 原版转档失败会保留 DOCX。请检查本机 Word 能否单独打开和导出虚构文档，以及临时目录是否可用。复杂图形、分页和字段需要逐页复核。本地排版只处理支持的内容。经典 Outlook 草稿需要已配置的桌面账号。演示库禁用真实草稿。不得把模拟测试视为真实邮箱联通证据。

## 开发者 · Development

The UI in `app/static` is prebuilt. Rebuild from the tracked JSX and CSS using Node.js 24.18.0, npm 11.16.0 and the checked-in lock. This step downloads build tools and is independent of the runtime Node executable.

```powershell
$env:NODE_PATH = ""
Set-Location ui
npm.cmd ci --ignore-scripts
npm.cmd run build
Set-Location ..
git diff -- app/static licenses/ui-packages.json
```

`ui/build.cjs` checks the package notices it locates in actual build inputs. The locked UI produces 33 package records and 11 distinct notice texts. Keep the inventory, the text bundle and the prebuilt files with source changes. The project preserves checked-in bytes on Windows via `.gitattributes`.

### JE replay · JE 回放

```powershell
.\runtime\python.exe -B tools\sync_je.py
.\runtime\python.exe -B tools\verify_examples.py
.\runtime\je-node.exe tests\site_examples.cjs
```

The old generator name at the top of `app/engines/je_guard.py` records historical provenance. No external project or private generator is required. Edit [replay.js](../source/je/replay.js) or [policies.json](../source/je/policies.json). Run `tools/sync_je.py --pack` to encode the two literals in the guard. The replay uses UTF-8, zlib level 9 and Base64. The policy data uses UTF-8 JSON and Base64. Repacking intentionally reports a changed module hash until the change is reviewed. Never auto-accept a different accounting fixture.

历史对照脚本 [history_replay.cjs](../app/history_replay.cjs) 使用当前 engine.js 的 1–5420、6925–9510、11688–11765 行及 desk.js 中指定的函数。行号从 1 开始且包含端点。更改代码结构后先核对范围，再逐项审阅迁移文件、内嵌逻辑、`je-lock.json` 和相关测试中的摘要。重新跑 JE 数值、历史回放和全套回归。测试结果不能用程序当前输出直接替代独立期望值。

### 模板和测试 · Templates and tests

The four DOCX templates are already provided. Their optional Python generators in `tools` use python-docx 1.2.0, listed separately in the dependency inventory. Use an isolated development environment and a fresh copy before regenerating templates. Ordinary preparation does not install this authoring tool.

```powershell
.\runtime\python.exe -B -m unittest discover -s tests -v
.\runtime\python.exe -B tests\keel_scenarios08.py
```

For browser acceptance use Node.js, Playwright 1.62.1 and a compatible Chrome installation. The standalone site test serves `docs` on loopback. It neither signs in nor calls a live fund service. Use a dedicated development folder with no live data.

```powershell
npm.cmd install --prefix .qa\browser --no-save --ignore-scripts playwright@1.62.1
$env:NODE_PATH = (Resolve-Path .qa\browser\node_modules).Path
node tests\site_ui.cjs
node tests\browser.cjs
node tests\bilingual.cjs
node tests\group_ui09.cjs
```

See [verification](verification.md), [the synthetic fixtures](../examples/README.md), [security notes](../SECURITY.md) and [the full Chinese user guide](operations.zh-CN.md).
