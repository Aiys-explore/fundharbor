// SPDX-License-Identifier: AGPL-3.0-only
(() => {
"use strict";
const root = "https://github.com/Aiys-explore/fundharbor";
const release = root + "/releases/download/v0.9.0/";
const assets = root + "/blob/main/examples/";
const q = s => document.querySelector(s);
const all = s => [...document.querySelectorAll(s)];
const watch = document.body.dataset.page === "watch";
const url = new URL(location.href);
const legacy = watch && url.searchParams.get("v")==="film2";
const media = legacy ? "media/" : "media/film3/";
const suffix = legacy ? "?v=film2" : "";
const runtime = legacy ? 6704/30 : 114;
let en = url.searchParams.get('lang') === 'en';
if (!url.searchParams.has('lang')) try { en = localStorage.getItem("fh-guide-lang")==="en" } catch {}
const t = (cn,eng) => en ? eng : cn;
const internal = (file,hash="") => file+"?lang="+t("zh","en")+(file==="watch.html"?"&v=film3":"")+hash;
const cash = cents => (cents/100).toLocaleString("en-US",{minimumFractionDigits:cents%100?2:0,maximumFractionDigits:2});
const yuan = num => num.toLocaleString("en-US");
const sources = {"IFRS":"https://www.ifrs.org/issued-standards/list-of-standards/ifrs-10-consolidated-financial-statements/","AASB":"https://standards.aasb.gov.au/aasb-10-nov-2024-0","ILPA":"https://ilpa.org/resources-tools/resource-library/ilpa-reporting-template-v-2-0/","CALL":"https://ilpa.org/resources-tools/resource-library/ilpa-capital-call-distribution-template-v-2-0/","CSC":"https://www.cscglobal.com/service/press/nearly-nine-in-ten-private-capital-data-validation/","SEC":"https://www.sec.gov/files/Private%20Fund%20Risk%20Alert.pdf","AGPL":"https://opensource.org/license/agpl-3-0","ILPA2":"https://ilpa.org/industry-guidance/templates-standards-model-documents/model-lpa/","WATER":"https://ilpa.org/wp-content/uploads/2020/07/ILPA-Model-Limited-Parnership-Agreement-Deal-By-Deal.pdf","WEBSITE":"https://docs.github.com/en/pages/getting-started-with-github-pages/what-is-github-pages","FR":"https://artifex.com/licensing/"};
const guide = () => root+"/blob/main/"+t("README.zh-CN.md","README.md");
let amount=2500000, sold=0, panel=0;
const id = s => document.getElementById(s);
const Git = () => `<a class="button primary" href="${release}FundHarbor-v0.9.0-source.zip">${t("下载源码包","Download source ZIP")} <span>↓</span></a>`;
function header() {
 document.documentElement.lang=en?"en":"zh-CN";
 document.title="FundHarbor · "+(watch?t("产品演示","Walkthrough"):t("私募基金运营工作台","Private capital operations"));
 id("language").textContent=t("EN","中文");
 id("language").setAttribute("aria-label",t("Switch to English","切换到中文"));
 q(".brand").href=internal("./");
 id("nav").innerHTML=`<a href="${internal("./","#examples")}">${t("交互算例","Try the examples")}</a><a href="${internal("./","#product")}">${t("功能","Features")}</a><a href="${internal("watch.html")}">${t("演示","Film")}</a><a href="${internal("./","#run")}">${t("运行","Setup")}</a>`;
 id("footer").innerHTML=`<span>FundHarbor　/　v0.9.0</span><a href="${root}/blob/main/LICENSE">AGPL-3.0-only</a><a href="${root}/blob/main/THIRD_PARTY_NOTICES.md">${t("第三方声明","Third-party notices")}</a><a href="${root}/blob/main/SECURITY.md">${t("安全说明","Security")}</a><a href="${root}">GitHub ↗</a>`;
}
function intro(){
return `<section class="wrap lead">
<div class="intro"><span class="eyebrow"><i></i> FUNDHARBOR　 /　 0.9.0</span>
<h1>${t("一笔退出，<br>两种 <em>Carry</em>。","One exit.<br>Two <em>carry</em><br>figures.")}</h1>
<p>${t("FundHarbor 是一套本地运行的私募基金运营工作台。从一笔 250 万元的退出款出发，查合同、看凭证、核对每位投资人的分配。","FundHarbor is a local workbench for private capital operations. Follow a CNY 2.5 million exit from fund terms and journal entries to each investor’s distribution.")}</p>
<div class="actions"><a class="button primary" href="#examples">${t("动手算一笔","Try a calculation")} <span>↓</span></a><a class="textlink" href="#run">${t("在 Windows 运行","Run on Windows")} ↗</a></div></div>
<a class="feature reel" href="${internal('watch.html')}" aria-label="${t('播放 1 分 54 秒操作演示','Play the 1 minute 54 second walkthrough')}">
<div class="topline"><span>FUNDHARBOR　 /　 V3</span><span>01:54</span></div>
<img class="poster" src="media/film3/poster.jpg" width="1920" height="1080" alt="">
<div class="play"><span aria-hidden="true">▶</span>${t("观看募投管退实操","Watch the fund workflow")}</div></a></section>
<section class="wrap strip"><span>Windows x64</span><span>${t("本机数据","Local storage")}</span><span>${t("中文与英文","English + 中文")}</span><span>${t("虚构基金样例","Fictional funds")}</span><span>AGPL-3.0-only</span></section>
<section class="wrap research"><div><span class="eyebrow">01　 /　 ${t("调研","FIELD NOTES")}</span><h2>${t("两张表都平，<br>还要核对什么？","Both sheets balance.<br>What still needs checking?")}</h2></div>
<div class="why"><p>${t("CSC 对 300 多名私募资本 GP 的调研中，88% 的受访 GP 表示，财务与运营团队将 11% 至 50% 的时间用来核验、对账、重算或重做行政管理人的交付结果。","In a CSC survey of more than 300 private capital GPs, 88% said finance and operations staff spent 11–50% of their time checking, reconciling, recalculating or recreating administrator outputs.")}</p>
<p>${t("如果一张表按单个项目算，另一张按整基金条款算，两张表的加总都可能正确。先查合同、分档和已付款，再判断是否需要调整。","A deal schedule and a whole-fund calculation can both add up. Review the contract, marginal tiers and cash already paid before deciding whether an adjustment is needed.")}</p>
<div class="links"><a href="${sources.CSC}">${t("调研原文","CSC survey")} ↗</a><a href="${root}/blob/main/guides/research.md">${t("调研与设计依据","Design notes and sources")} ↗</a></div></div>
</section>`
}
function exercises(){
return `<div id="examples" class="zone"><section class="wrap">
<span class="eyebrow">02　 /　 ${t("交互算例","WORKED EXAMPLES")}</span>
<h2>${t("改一个数，看钱分给谁。","Change the proceeds. Follow the payout.")}</h2>
<p class="hint">${t("使用虚构数字，全部在浏览器内计算。这里只演示两条规则，完整工作台在本机运行。","These fictional cases run entirely in your browser. Download the Windows workbench for full workflows.")}</p>
<div class="example" id="keel"><div class="inputs">
<p class="caseid">A　 /　 KEEL OPPORTUNITIES</p>
<h3>${t("逐项目 Carry","Deal-by-deal carry")}</h3>
<p>${t("Cobalt 成本 100 万元，Juniper 成本也是 100 万元，期末估值 40 万元。本例把 Cobalt 的退出款全部宣告分配。","Cobalt and Juniper cost CNY 1m each. Juniper is still held at CNY 400k. All Cobalt proceeds are declared for distribution.")}</p>
<label for="amount">${t("Cobalt 退出额（元）","Cobalt sale proceeds (CNY)")}</label>
<div class="number"><input id="amount" type="number" inputmode="numeric" min="1" max="3000000" step="1" value="${amount}" aria-describedby="amount-note"><button class="small" id="reset">${t("还原","Reset")}</button></div>
<input type="range" id="slide" min="1" max="3000000" step="1" value="${amount}" aria-label="${t("调整退出金额","Adjust sale proceeds")}">
<div class="ticks"><span>1</span><span>1,500,000</span><span>3,000,000</span></div>
<div class="presets">${[1499999,1500000,1500001].map(n=>`<button class="small" data-money="${n}">${yuan(n)}</button>`).join('')}</div>
<small id="amount-note">${t("试试 Drift 第一档上限上下 1 元。100 万元为返本界线，输入须为整数元。","Try one yuan either side of Drift’s first tier cap. Principal is recovered at 1m. Whole yuan only.")}</small>
</div><div class="result" id="keel-output" role="status" aria-live="polite"></div></div>
<details class="method"><summary>${t("16.65 万元差额怎么算？","Where does the CNY 166,500 gap come from?")}</summary><p>${t("只看 250 万元基准。Drift 的 90 万元收益分成三段，分别提取 3 万、6 万、9 万。Pine 适用项目专属 15%，提取 67,500 元。GP 自投部分免提，逐项目合计 247,500 元。","At the 2.5m baseline, Drift’s 900,000 gain generates 30,000, 60,000 and 90,000 in three tiers. Pine’s deal-specific 15% adds 67,500. The GP’s own stake bears no carry. Total deal carry is 247,500.")}</p><p>${t("整基金比较同时换了收益范围和条款。两个项目合计增值 90 万元，LP 份额 90%，整基金毛值为本金的 1.45 倍，含 Juniper 的 40 万元估值，落在通用首档 10%。由此得到 81,000 元。两者相差 166,500 元，基准情形尚未付款，已付超额为零。","The comparator changes both the profit pool and the terms. Across both projects the gain is 900,000. LPs hold 90%, and the 1.45× gross value multiple, including Juniper’s 400,000 mark, falls in the general 10% tier. This gives 81,000, a gap of 166,500. There has been no payment, so the paid excess is zero.")}</p>
<p>${t("工作簿保留 0.8 样例原貌，14 个退出情景均已按 0.9.0 复算。","The workbook preserves its 0.8 example. All 14 exits were rechecked in 0.9.0.")}</p><a href="${assets}Keel-Carry.xlsx">${t("打开独立验算表","Open the check workbook")} ↗</a></details>
<div class="example" id="quay"><div class="inputs">
<p class="caseid">B　 /　 QUAY GROUP</p><h3>${t("内部利润何时实现？","When is internal profit realized?")}</h3>
<p>${t("Sail 将成本 20 万元的存货以 30 万元卖给 Beacon。假定 Beacon 按内部买价对外出售。改变批次 G-2 期末已售比例，其他交易维持不变。","Sail transferred inventory costing 200,000 to Beacon for 300,000. Beacon resells at the transfer price. Vary the share of lot G-2 sold externally and hold other lots constant.")}</p>
<label for="external">${t("已对外售出","Sold externally")}　<output id="percent">${sold}%</output></label>
<input type="range" id="external" min="0" max="100" step="25" value="${sold}">
<div class="ticks">${[0,25,50,75,100].map(n=>`<button class="small" data-pct="${n}">${n}%</button>`).join('')}</div>
<small>${t("网页滑块只改变试算。下载的模板和核准稿固定为 0% 外售。Quay 持有 Beacon 80%，Beacon 持有 Sail 75%。","The downloads stay at 0% external sales. The slider only changes the example. Quay owns 80% of Beacon, which owns 75% of Sail.")}</small>
</div><div class="result" id="quay-output" role="status" aria-live="polite"></div></div>
<details class="method"><summary>${t("为什么归母和少数股东都变了？","Why do both profit shares move?")}</summary>
<p>${t("本例期初已取得控制，内部卖方是 Sail。Quay 对 Sail 的有效权益为 80% × 75% = 60%。每多对外售出四分之一，集团确认 25,000 元，其中归母 15,000 元、少数股东 10,000 元。其他批次仍有 23 万元未实现利润。Tide 按公允价值保留，不并入其明细。","This fixed-perimeter example has Sail as the seller. Quay’s effective interest is 80% × 75% = 60%. Each additional quarter of the lot sold outside the group releases 25,000 of profit, split 15,000 to owners and 10,000 to non-controlling interests. Other lots retain 230,000 of unrealized profit. Tide remains at fair value.")}</p>
<div class="links"><a href="${assets}Quay-Input.xlsx">${t("模板","Input workbook")} ↗</a><a href="${assets}Quay-Reviewed.xlsx">${t("基准核准稿","Reviewed baseline")} ↗</a></div></details>
</section></div>`;
}
const entries=(lines)=>lines.map(([label,value])=>`<div class="entry"><span>${label}</span><b>${value}</b></div>`).join("");
function drawKeel(){
 const output=id("keel-output"), c=id("amount"), sale=c.valueAsNumber;
 if (!c.validity.valid || !Number.isSafeInteger(sale) || sale<1 || sale>3000000) {
   c.setAttribute('aria-invalid','true');
   output.innerHTML='<p class="bad">'+t("请输入 1 至 3,000,000 之间的整数元。","Enter a whole number from 1 to 3,000,000.")+'</p>';
   return;
 }
 c.removeAttribute('aria-invalid'); amount=sale;id("slide").value=String(amount);
 const z=workedExamples.keel(amount),[drift,pine,gp]=z.dueCents;
 output.innerHTML=`<span>${t("应计 Carry","Carry accrual")}　 /　 CNY</span><strong>${cash(z.carryCents)}</strong>
 <div class="tiers">${z.driftBandCents.map((v,i)=>`<div><span>Drift　${(i+1)*10}%</span><b>${cash(v)}</b></div>`).join('')}<div><span>Pine　15%</span><b>${cash(z.pineCents)}</b></div></div>
 ${entries([[t("分配前净值（已扣 Carry）","Pre-distribution NAV, net of carry"),cash(z.netCents)],["Drift LP  ·  60%",cash(drift)],["Pine LP  ·  30%",cash(pine)],[t("Keel GP  ·  自投与 Carry","Keel GP  ·  stake + carry"),cash(gp)]])}
 <small>${t("三户合计","Total allocated")}　${cash(drift+pine+gp)}　=　${t("退出额","sale proceeds")}<br>${t("分配后剩余资产","Assets after distribution")}　${cash(z.remainingCents)}　·　Juniper</small>`;
}
function drawQuay(){
 sold=Number(id("external").value);id("percent").textContent=sold+'%';
 all("[data-pct]").forEach(b=>b.setAttribute("aria-pressed",Number(b.dataset.pct)===sold));
 const z=workedExamples.quay(sold);
 id("quay-output").innerHTML=`<span>${t("合并利润","Group profit")}　 /　 CNY</span><strong>${yuan(z.profit)}</strong>
 <div class="bar" aria-hidden="true"><span style="width:${z.ownerProfit/z.profit*100}%"></span></div>
 ${entries([[t("归母利润","Owners of parent"),yuan(z.ownerProfit)],[t("少数股东损益","Non-controlling interests"),yuan(z.nciProfit)],[t("G-2 未实现利润","G-2 unrealized profit"),yuan((100-sold)*1000)],[t("全部批次未实现利润","All unrealized margins"),yuan(z.unrealized)]])}
 <small>${t("基准利润","Base profit")} 2,920,000　+　${yuan(sold*1000)}　=　${yuan(z.profit)}</small>`;
}
function panels(){
 return [
  [t("工作台","Overview"),t("从今天要复核的事情开始","Start with pending reviews"),t("经办、复核、分发、只读和管理五种样例身份。用基金和职责限定可见范围，回看审批和变更记录。","Five demo profiles cover preparation, review, delivery, read-only access and administration. Inspect activity by fund and assigned responsibility."),t("start","board")],
  [t("投资人","Investors"),t("把每户条款留在通知之前","Review terms before issuing a call"),t("核对 KYC 和合同资料，区分投资款与管理费，再用银行流水匹配实际收款。","Check KYC and contract records, split the investment and fee components of a call, then reconcile cash receipts to bank lines."),t("call","call-en")],
  [t("核算","Accounting"),t("从业务追到凭证","Trace a transaction into the ledger"),t("查看原币、本位币、汇率和借贷方向。复核与过账分开，支持期间控制、冲回和历史数据平行核对。","Inspect transaction currencies, functional currency, FX rates and entries. Review, post, lock periods, reverse and compare imported history separately."),t("fx","fx-en")],
  [t("分配","Carry"),t("哪一档适用哪笔收益？","Which gains fall into each tier?"),t("核对逐项目条款、LP 专属费率、先前计提和已付金额。逐户回拨复核与实际收付款分开。","Examine deal terms, investor overrides, prior accruals and amounts paid. Compare clawback exposure separately from cash payments."),t("allocation","accrual")],
  [t("合并","Group"),t("把内部交易从集团结果里扣掉","Eliminate intra-group activity"),t("在已确定的固定控制范围内，核对相互往来、投资与权益、内部交易及少数股东损益。导出单独的合并工作簿。","For a documented fixed perimeter, reconcile intercompany balances, investments, equity, margins and non-controlling interests. Export a separate workbook."),t("scope","engroup")],
  [t("报告与分发","Delivery"),t("每户一份，每份可复核","Review each recipient’s packet"),t("投资清单、XIRR、财务报表、Excel 到 Word 套版、PDF 和 EML。安装并配置相应桌面应用后，可用 Word 原版转档及经典 Outlook 草稿。","Investment schedules, XIRR, financial statements, Excel-to-Word merges, PDF and EML. With the desktop apps configured, export through Word or create a classic Outlook draft."),t("print","delivery")]
 ]
}
function showPanel(){
 const [,name,text,png]=panels()[panel];
 all('.ptab').forEach((b,i)=>b.setAttribute("aria-pressed",i===panel));
 id("focus").innerHTML=`<div><p class="caseid">0${panel+1}　 /　 06</p><h3>${name}</h3><p>${text}</p><a href="media/${png}.png" target="_blank" rel="noopener">${t("查看原图","View full size")} ↗</a></div><a class="screen" href="media/${png}.png" target="_blank" rel="noopener"><img src="media/${png}.png" width="1366" height="840" alt="${name}"></a>`;
}
function last(){
 return `<section id="product" class="wrap product"><span class="eyebrow">03　 /　 ${t("实机界面","SCREEN TOUR")}</span>
 <h2>${t("沿着一笔业务，查到最后一封通知。","From the first transaction to the last notice.")}</h2>
 <div class="panels">${panels().map(([name],i)=>`<button class="ptab" type="button" data-panel="${i}">${name}</button>`).join('')}</div>
 <div id="focus"></div><div class="links"><a href="${internal('watch.html')}">${t("观看完整演示","Watch the film")}　01:54 ↗</a>
 <a href="${root}/blob/main/guides/walkthrough.md">${t("跟做教程","Walkthrough")} ↗</a></div>
 </section>
 <div id="run" class="setup"><section class="wrap"><div>
 <span class="eyebrow">04　 /　 WINDOWS X64</span><h2>${t("把完整工作台跑起来","Run the full workbench")}</h2>
 <div class="actions">${Git()}<a class="textlink" href="${guide()}">${t("查看文档","Read the guide")} ↗</a></div>
 <p>${t("首次准备需联网下载固定版本依赖。后续使用本机浏览器，数据保存在本机。请从虚构样例开始。","First launch downloads pinned dependencies. Then use your local browser and local storage. Start with fictional data.")}</p>
 </div><ol class="runsteps">
 <li>${t("下载源码并完整解压到可写的本机文件夹。","Download and fully extract the project into a writable local folder.")}</li>
 <li>${t("先运行","Run")} <code>Prepare Windows.cmd</code>${t("，等待校验完成。"," and wait for verification.")}</li>
 <li>${t("打开","Open")} <code>FundHarbor Demo.cmd</code>${t("，选经办 01 和 Keel Opportunities。"," and choose Maker 01 and Keel Opportunities.")}</li>
 </ol></section></div>
 <section class="wrap limits"><h3>${t("使用前须知","Scope and limits")}</h3><p>${t("这是可复现的开发候选版。支持同一电脑分角色操作，暂不支持跨机协作或银行直联。系统不会自动发信或付款。普通数据库和导出文件未整库加密。实际合同、控制范围、会计及税务处理应独立复核。","This is a development release with reproducible examples. Roles operate on one machine. Cross-device collaboration and bank connectivity are out of scope. There are no automatic emails or payments. Database files and ordinary exports are not encrypted at rest by the application. Review real agreements, control judgements, accounting and tax treatment independently.")}</p></section>`;
}
function bind(){
 const set=n=>{id("amount").value=String(n);drawKeel()};
 id('amount').oninput=drawKeel;id('reset').onclick=()=>set(2500000);
 id('slide').oninput=e=>set(e.target.value);id('external').oninput=drawQuay;
 all('[data-money]').forEach(b=>b.onclick=()=>set(Number(b.dataset.money)));
 all('[data-pct]').forEach(b=>b.onclick=()=>{id('external').value=b.dataset.pct;drawQuay()});
 all('.ptab').forEach(b=>b.onclick=()=>{panel=Number(b.dataset.panel);showPanel()});
 drawKeel();drawQuay();showPanel();
}
const chapters=legacy?[
 [0,"一笔退出与调研","An exit and a survey"],
 [39.1,"本机启动与角色","Local setup and roles"],
 [57.8,"KYC、缴款与收款","KYC, calls and receipts"],
 [76.43,"会计、投资与费用","Journals and investments"],
 [94,"逐项目与多档 Carry","Marginal carry tiers"],
 [128.83,"分配与回拨复核","Distribution review"],
 [153.9,"三层合并与抵销","Group eliminations"],
 [184.77,"报告与文件分发","Reports and delivery"],
 [202.8,"边界与运行入口","Limits and setup"]]:[
 [0,"基金概览","Overview"],
 [5,"募 · KYC 与缴款","Raise · KYC and calls"],
 [20,"通知与邮件草稿","Notices and drafts"],
 [32,"投 · 交割与复核","Invest · Closing and review"],
 [48,"管 · 估值与费用","Manage · Valuation and fees"],
 [60.5,"总账与凭证","Ledger and journals"],
 [66,"退 · 处置与回报","Exit · Proceeds and returns"],
 [82,"逐项目 Carry","Deal-by-deal carry"],
 [100,"收益分配","Distributions"],
 [109.5,"开源项目","Source and examples"]];
function player(pos,play,chosen){
 const template=document.createElement('template');
 template.innerHTML=`<section class="wrap film"><span class="eyebrow">FUNDHARBOR　 /　 ${legacy?"V2　 /　 03:43":"V3　 /　 01:54"}　 /　 1080P</span><h1>${legacy?t("从退出款到投资人通知","From exit proceeds to investor notices"):t("从首次缴款到退出分配","From capital call to distribution")}</h1>
 <div class="theater"><div>
 <video preload="metadata" playsinline controls poster="${legacy?'media/cover.jpg':'media/film3/poster.jpg'}" aria-label="${t("FundHarbor 实机演示","FundHarbor walkthrough")}">
 <source src="${media}FundHarbor.mp4${suffix}" type="video/mp4">
 <track kind="subtitles" label="中文" srclang="zh" src="${media}${legacy?"FundHarbor.":""}zh.vtt${suffix}">
 <track kind="subtitles" label="English" srclang="en" src="${media}${legacy?"FundHarbor.":""}en.vtt${suffix}">
 </video>
 <div class="track"><span>${t("字幕","Subtitles")}</span><button data-lang="zh">中文</button><button data-lang="en">English</button><button data-lang="off">${t("关","Off")}</button>
 <a href="${legacy?release+"FundHarbor-v0.9.0-film2.mp4":media+"FundHarbor.mp4"}" download>${t("下载双语字幕版","Save captioned MP4")} ↓</a></div></div>
 <div class="chapter-list">${chapters.map(([sec,c,e])=>`<button type="button" data-time="${sec}"><span>${String(Math.floor(sec/60)).padStart(2,'0')}:${String(Math.floor(sec%60)).padStart(2,'0')}</span> ${t(c,e)}</button>`).join('')}</div></div>
 <p>${t("中文合成旁白，真实软件界面，虚构演示数据。选择章节可跳转。","Mandarin synthetic narration, actual application screens and fictional data. Select a chapter to jump.")}</p>
 <div class="links"><a href="${internal('./','#examples')}">${t("动手验算","Try the cases")} ↗</a><a href="${root}/blob/main/guides/${legacy?"film":"film3"}.md">${t("双语文字稿与来源","Bilingual transcript and sources")} ↗</a><a href="${legacy?release+"FundHarbor-v0.9.0-film2-zh.mp4":media+"FundHarbor-zh.mp4"}" download>${t("内嵌中文字幕版","Chinese hard-subbed MP4")} ↓</a>
 <a class="edition" href="${legacy?internal("watch.html"):"watch.html?lang="+t("zh","en")+"&v=film2"}">${legacy?t("第三版 · 操作演示","V3 · Workflow tour"):t("第二版 · 算例与合并抵销","V2 · Examples and eliminations")}　${legacy?"01:54":"03:43"} ↗</a></div>
 </section>`;
 const prior=q("video");
 if(prior){
  // Preserve the original HTMLMediaElement, including its buffer and playback state.
  const subTitle=prior.textTracks && Array.from(prior.textTracks).some(tr=>tr.mode==="showing");
  const from=selector=>template.content.querySelector(selector);
  for(const part of ['.film h1','.film>p','.film .links','.track span','.track [data-lang="off"]','.track a']){
   q(part).replaceChildren(...from(part).childNodes);
  }
  prior.setAttribute('aria-label',from('video').getAttribute('aria-label'));
  for(const button of all('[data-time]')){
   const replacement=template.content.querySelector('[data-time="'+button.dataset.time+'"]');
   button.replaceChildren(...replacement.childNodes);
  }
  if(subTitle) q('[data-lang="'+t("zh","en")+'"]').click();
  return;
 }
 id('main').replaceChildren(template.content);
 const v=q("video");
 const sync=()=>{const active=Array.from(v.textTracks).find(x=>x.mode==="showing")?.language;const mode=({zho:"zh",eng:"en"})[active]||active||"off";all('[data-lang]').forEach(b=>b.setAttribute("aria-pressed",b.dataset.lang===mode))};
 // Prefer the two WebVTT tracks even when the browser exposes MP4 text tracks.
 const captions=new Set([...v.querySelectorAll('track')].map(el=>el.track));
 const track=lang=>{
  // Load both small VTT files up front so a language switch need not wait for a request.
  for(const tr of v.textTracks){
   tr.mode=!captions.has(tr)?'disabled':tr.language===lang?'showing':'hidden';
  }
  sync();
 };
 const current=()=>{const i=Math.max(0,chapters.filter(c=>v.currentTime>=c[0]-.025).length-1);all('[data-time]').forEach((b,j)=>b.setAttribute('aria-current',j===i?'true':'false'))};
 const jump=(p,go)=>{if(p>=0&&p<runtime)v.currentTime=p;if(go)v.play().catch(()=>{});current()};
 all('[data-lang]').forEach(b=>b.onclick=()=>track(b.dataset.lang));
 all('[data-time]').forEach(b=>b.onclick=()=>{
  jump(Number(b.dataset.time),true);
  const rect=v.getBoundingClientRect();
  if(rect.top<0||rect.bottom>innerHeight)v.scrollIntoView({block:'center',behavior:'instant'});
 });
 v.textTracks.addEventListener('change',sync);v.ontimeupdate=current;current();
 track(chosen||t('zh','en'));
 if(pos>0||play)jump(pos,play);
}
function render(initial=false) {
 const video=q('video'),pos=video?.currentTime??Number(url.searchParams.get('t')||0),play=video&&!video.paused;
 const raw=id("amount")?.value;
 const opened=all("details[open]").map(n=>n.previousElementSibling.id);

 header();
 if(watch)player(pos,play);
 else{
  id("main").innerHTML=intro()+exercises()+last();bind();
  if(raw!==undefined){id("amount").value=raw;drawKeel()}
  for(const name of opened){const target=id(name);if(target&&target.nextElementSibling)target.nextElementSibling.open=true}
  if(initial&&location.hash)requestAnimationFrame(()=>id(location.hash.slice(1))?.scrollIntoView({behavior:'instant'}))
 }
}
id("language").onclick=()=>{
 en=!en;
 try{localStorage.setItem("fh-guide-lang",en?"en":"zh")}catch{}
 const dest=new URL(location.href);dest.searchParams.set("lang",en?"en":"zh");history.replaceState({}, "", dest);
 render();
};
render(true);
})();
