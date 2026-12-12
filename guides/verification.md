# Verification · 验证记录

**v0.9.0, Windows x64.** Results below use fictional data. They describe tested paths, not a security audit, certification, or an opinion on a real ledger.

| Check | Result and scope |
| --- | --- |
| First installation | Restored a new source directory from official pinned archives. Checked sample and blank launchers. Two independent offline restores matched across 661 runtime files. |
| Public Python suite | 836 tests passed on the public application source, including group close, approval, reversal, history comparisons, template and mock Office controls. |
| Accounting and role challenges | Independent case review on the implementation included 115 finance checks and 70 role or state transitions. The two sets have different scopes and are not additive to the Python test count. |
| Keel | 14 actual in-memory sale scenarios. 98 monetary checkpoints agree with the formula workbook. Browser arithmetic checked separately at every whole-yuan input from 1 through 3,000,000. |
| Quay | Three entities consolidated and one retained at fair value. 13 elimination groups in the baseline. Five external resale assumptions reproduced against the Python model. A one-yuan intercompany mismatch in a balanced trial was rejected. |
| Site | English and Chinese. Eight viewport widths from 320 to 1440 pixels in Chrome. Checked language state, chapter seeking, captions, screenshots, thresholds and invalid inputs. |
| Film | 8,045 frames at 30 fps. Mandarin synthetic narration. Two caption tracks and a separate burned-in Chinese edition. |

**可复现范围**　使用 [build.md](build.md) 的命令核验。下列测试可定位具体行为。独立专项记录与主套件可能重叠，不能加总作为覆盖率。

| 案例 | 操作与预期 | 测试入口 |
| --- | --- | --- |
| 凭证 | 核对原币、本位币、凭证来源及后续控制 | [JE 数值](../tests/je_engine_numbers07.cjs) · [多币种](../tests/event_fx08.cjs) |
| 历史 | 传入独立的合成历史副本，比较而不写回 | [历史对照](../tests/test_history08.py) · [旧版工作簿](../tests/shadow_native08.cjs) |
| 逐项目 | 先计提，再转为三户应付。合计等于分配额 | [多情景](../tests/keel_scenarios08.py) · [浏览器](../tests/deal_ui08.cjs) |
| 合并 | 核对跨期余额、分录、双人控制、退回、导出与只读边界 | [合并模型](../tests/test_group09.py) · [多角色](../tests/group_ui09.cjs) |
| 报告与分发 | 已核准版本、逐户文件和批次清单 | [报告](../tests/statements_ui07.cjs) · [批量](../tests/batch_ui07.cjs) |
| 静态网站 | 输入边界、计算结果、窄屏、字幕和章节选择 | [金额测试](../tests/site_examples.cjs) · [交互测试](../tests/site_ui.cjs) |

实际账套的完整性、具体合同适用、历史余额、真实 Word 原版分页、真实 Outlook 账号和目标 Windows 用户的密钥迁移未在此公开版本中验收。没有使用真实投资人数据执行这些测试，没有发信或付款。

The published tests do not establish correctness for every broker layout, production agreement, accounting jurisdiction, Word installation, Outlook account or Windows identity. They do not contact a real investor, send mail or move cash.
