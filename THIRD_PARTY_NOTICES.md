# Third-party notices · 第三方声明

FundHarbor v0.9.0 is released under **GNU Affero General Public License version 3 only (SPDX: AGPL-3.0-only)** for the original program. See [LICENSE](LICENSE). This notice records where other code, fonts and tools came from. Each upstream component retains its own terms and copyright notices.

FundHarbor 自研程序采用 AGPL-3.0-only。第三方组件继续适用各自的许可。公开仓仅包含项目源码、测试、演示资料和预构建前端。Windows 运行依赖由使用者从锁定来源在本机还原，未将 Office 或开发机器上的运行时打入源码归档。

## Delivered here · 随仓内容

| Component | Origin, material and terms |
| --- | --- |
| JE working papers | Adapted from JE Engine 0.1.0092. [Original MIT notice](app/engines/JE-LICENSE). The integration, profiles, example references and local persistence are adapted for this project. See [editable replay](source/je/replay.js), [policy data](source/je/policies.json), [guard](app/engines/je_guard.py) and [browser sources](app/engines/je92). |
| Doc Mailer | The adapted [merge module](app/engines/docmailer.py) derives from Doc Mailer v3.9.18. [Upstream AGPL version 3 text](app/engines/DOC-MAILER-LICENSE). |
| Excel and Word assembly | Author-provided XB Workbench v1.5 derivatives in [afs_engine.py](app/engines/afs_engine.py) and [template_word.py](app/engines/template_word.py), included under the project license. |
| SheetJS CE 0.20.3 | [Official archive](https://cdn.sheetjs.com/xlsx-0.20.3/xlsx-0.20.3.tgz), [project and source](https://git.sheetjs.com/sheetjs/sheetjs). The distributed [xlsx.js](app/engines/je92/xlsx.js) is the unmodified dist/xlsx.full.min.js. [Apache 2.0 license](licenses/SheetJS.txt). |
| Kevin Sans Hand | Regular and bold WOFF2 are embedded in [the JE page](app/engines/je92/index.html). [Looseleaf snapshot](https://github.com/kevintngo/looseleaf/tree/4bdb647940e2fefb3cebb394f3bad25c766a27d2/public/fonts), [MIT notice](licenses/Looseleaf.txt). Upstream Git blobs for Regular and Bold are `f535917844babbcee7dc9ac6c339b5e14a4356e2` and `5f37595c90a3ac2f5b0b7940c5583018d4c695f1`. |
| Browser UI | React, React DOM, Scheduler, Radix primitives, Lucide including applicable Feather notices, Tailwind resources, tslib and supporting packages. [Inventory of build inputs](licenses/ui-packages.json) lists versions, declared licenses and notice hashes. [Notice texts](app/static/licenses.txt) are deduplicated by content. The [npm lock](ui/package-lock.json) includes build-only and platform-specific dependencies as well. |

The source for the application UI is in [ui](ui). [Build instructions](guides/build.md) describe how to reproduce the bundled files and the two embedded JE source literals. See [architecture notes](guides/architecture.md) for the scope of changes. The main app uses system fonts in addition to the embedded legacy font. No operating system font files are provided.

## Downloaded during setup · 本机还原依赖

[dependencies.json](dependencies.json) lists pinned archives, SHA-256 hashes and upstream source packages where available. The restoration process preserves the relevant packaged notices. If you make a separate binary distribution, independently check every bundled component, its corresponding source and redistribution requirements.

| Package | Upstream and license information |
| --- | --- |
| CPython 3.14.6 | [Python source and license](https://github.com/python/cpython/tree/v3.14.6), PSF and included notices |
| Node.js 24.18.0 | [Source and licenses](https://github.com/nodejs/node/tree/v24.18.0), MIT and included notices |
| openpyxl 3.1.5, et_xmlfile 2.0.0 | [openpyxl](https://pypi.org/project/openpyxl/3.1.5/), [et_xmlfile](https://pypi.org/project/et-xmlfile/2.0.0/), MIT |
| lxml 6.1.1 | [lxml project](https://pypi.org/project/lxml/6.1.1/), BSD-3-Clause with separate bundled terms. See the package LICENSE.txt and LICENSES.txt. |
| typing_extensions 4.16.0 | [Project](https://pypi.org/project/typing-extensions/4.16.0/), PSF-2.0 |
| PyMuPDF 1.28.0 and MuPDF | Used for local PDF layout. [PyMuPDF source](https://github.com/pymupdf/PyMuPDF/tree/1.28.0), [MuPDF source](https://github.com/ArtifexSoftware/mupdf), [Artifex licensing](https://artifex.com/licensing/). This project uses the AGPL option. No commercial licence is supplied. |
| pywin32 312 | [Upstream source](https://github.com/mhammond/pywin32/tree/b312). See the license in the upstream distribution, including win32com/License.txt. |
| cryptography 49.0.0 | [Source](https://github.com/pyca/cryptography/tree/49.0.0), Apache-2.0 or BSD-3-Clause and included components |
| cffi 2.1.0, pycparser 3.0 | [cffi](https://pypi.org/project/cffi/2.1.0/), MIT-0. [pycparser](https://pypi.org/project/pycparser/3.0/), BSD-3-Clause |
| python-docx 1.2.0 | Optional [template development tool](https://pypi.org/project/python-docx/1.2.0/), MIT. Outside the normal runtime. |

## Film and development tools · 演示与开发

The second and third editions of the video use Microsoft’s zh-CN-YunyangNeural Mandarin voice for the public demonstration script, original procedural music and fictional app data. No speech engine or voice model is bundled. The earlier v0.9.0 recording used [Kokoro 82M v1.1 zh](https://huggingface.co/hexgrad/Kokoro-82M-v1.1-zh) via [sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx). The film was composed using [Remotion](https://www.remotion.dev/) and encoded with [FFmpeg](https://ffmpeg.org/). The project does not distribute these tools. See [the workflow tour](guides/film3.md) and [the earlier walkthrough](guides/film.md). Microsoft Word, Outlook, Windows and other product names describe compatibility. Their software and associated licenses are not supplied.

演示使用虚构数据和实际软件画面，第二版中文旁白使用微软云扬音色合成。第三方研究仅作事实来源，详见[来源与口径](guides/research.md)。外部机构未对产品作出背书。
