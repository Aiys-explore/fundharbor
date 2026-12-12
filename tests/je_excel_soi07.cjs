'use strict';
// 在独立仓库执行 runtime\je-node.exe tests\je_excel_soi07.cjs [解压根目录]
// 只用合成 XLSX。目标目录只读，所有证据均写到测试所属仓库 .qa/je-excel-soi7/。
// 报表金额为元，回放与凭证金额为分。Excel 公式核对表达式、引用和缓存，未启动 Office。
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const {createHash, webcrypto} = require('node:crypto');
const {spawnSync} = require('node:child_process');
const {isDeepStrictEqual} = require('node:util');

const repo = path.resolve(__dirname, '..');
const root = path.resolve(process.argv[2] || repo);
const node = path.join(root, 'runtime', 'je-node.exe');
const digest = value => createHash('sha256').update(value).digest('hex');
const copy = value => JSON.parse(JSON.stringify(value));
function fileDigest(file) {
  const fd = fs.openSync(file, 'r'), h = createHash('sha256'), buf = Buffer.alloc(1024 * 1024);
  try {
    for (let n; (n = fs.readSync(fd, buf, 0, buf.length, null));) h.update(buf.subarray(0, n));
    return h.digest('hex');
  } finally { fs.closeSync(fd); }
}
const nodeHash = fileDigest(node);
if (nodeHash !== '9a4eb5f1c29c6a2e93852ead46b999e284a6a5ca8bab4d4e241d587d025a52de')
  throw Error('随包 Node 指纹不符，未运行');
if (fs.realpathSync(node) !== fs.realpathSync(process.execPath)) {
  const result = spawnSync(node, [__filename, root], {cwd:repo, stdio:'inherit', windowsHide:true});
  if (result.error) throw result.error;
  process.exit(result.status ?? 1);
}

const qa = path.join(repo, '.qa', 'je-excel-soi7');
fs.mkdirSync(qa, {recursive:true});
const target = root === repo ? 'repo' : 'extracted';
const out = fs.mkdtempSync(path.join(qa, target + '-'));
const report = {testSha256:fileDigest(__filename), version:'0.1.0092', target, node:process.version, started:new Date().toISOString(),
  hashes:{'je-node.exe':nodeHash}, modules:{}, artifacts:[], steps:[]};
let current;
function check(name, expected, actual) {
  expected = copy(expected);
  actual = actual === undefined ? '[undefined]' : copy(actual);
  const pass = isDeepStrictEqual(expected, actual);
  current.checks.push({name, pass, expected, actual});
  if (!pass) console.error('FAIL', name, JSON.stringify({expected,actual}));
}
async function step(name, fn) {
  current = {name, checks:[]};
  report.steps.push(current);
  try { await fn(); }
  catch (e) { check('运行异常', '正常执行', String(e.stack || e).split('\n').slice(0, 5)); }
  if (!current.checks.length) check('执行断言', true, false);
  current.passed = current.checks.filter(x => x.pass).length;
  console.log(name, current.passed + '/' + current.checks.length);
}
function evidence(name, bytes) {
  const file = path.join(out, name);
  fs.writeFileSync(file, bytes, {flag:'wx'});
  const data = fs.readFileSync(file);
  if (!data.equals(bytes) || data.readUInt32LE(0) !== 0x04034b50) throw Error(name + ' XLSX 字节校验失败');
  report.artifacts.push({name, bytes:data.length, sha256:digest(data)});
  return data;
}

// 只按原文加载完整模块。desk 登录和界面可独立调整，算法模块必须逐一匹配。
const deskHashes = {
  JEInvestmentEngine:'7f9383adf7dbb5d9420c862355ef2e6e38a7ef8324efc28b65443d972ac4fd39',
  JEInvestmentData:'85f46c671a3075411ef9b24f7c5c0c1e93e27e63f73714e6e33ff78ebd60affc',
  JEImportRows:'07ded7c8e514da35145e201a69c0953b44d9b79424317ba3c200fc01a8a03730',
  // FH-SOI-01. The original 5b7b897bb6c7c41fe66c2662dfb08eb11d3f62798252a6b9db895e16931aaff4
  // overstated the four valuation cells by USD 1,080. Freeze the corrected renderer separately.
  JEInvestmentExports:'52cb7cbcbca312123f09189d295f9dcb781c8b3cf2048332480be95fe1f1a2a1',
  JEPeriodImport:'d14365dbb30582346c4a473b6c007b7f8e67706d6e9efc107e9995f4e1cb63c2'
};
function loadModules() {
  const ctx = vm.createContext({TextEncoder, TextDecoder, crypto:webcrypto, atob, btoa, Blob},
    {codeGeneration:{strings:false, wasm:false}});
  function read(name, expected) {
    const bytes = fs.readFileSync(path.join(root, 'app', 'engines', 'je92', name));
    const sha = report.hashes[name] = digest(bytes);
    if (expected && sha !== expected) throw Error(name + ' 指纹不符');
    return bytes.toString('utf8');
  }
  function run(code, filename, lineOffset=0) {
    new vm.Script(code, {filename,lineOffset}).runInContext(ctx, {timeout:8000});
  }
  run(read('xlsx.js','cc015130aa8521e7f088f88898eba949ccdcbfb38df0bd129b44b7273c3a6f41'), 'xlsx.js');
  const engine = read('engine.js','cb4d7a40aa66000310409674d9c345221181903da8e9a2592e8907cdb29e5cfb').split('\n');
  for (const [start,end] of [[1,5420],[6925,8539],[11688,11765]])
    run(engine.slice(start-1,end).join('\n'), 'engine.js', start-1);
  const desk = read('desk.js').replace(/\r\n/g, '\n');
  const blocks = desk.matchAll(/^\(function\s*\((?:g|global)\)\s*\{[^]*?^\}\)\(typeof window[^\n]+/gm);
  for (const m of blocks) {
    const key = m[0].match(/^  (?:g|global)\.(JE\w+)\s*=/m)?.[1];
    if (!Object.hasOwn(deskHashes, key)) continue;
    const sha = digest(m[0]), line = desk.slice(0,m.index).split('\n').length;
    if (sha !== deskHashes[key] || report.modules[key]) throw Error(key + ' 模块指纹不符或重复');
    report.modules[key] = {line, sha256:sha};
    run(m[0], 'desk.js', line-1);
  }
  for (const key of Object.keys(deskHashes)) if (!ctx[key]) throw Error('缺少模块 ' + key);
  report.sheetJS = ctx.XLSX.version;
  return ctx;
}

const entity = 'QA Atlas', bid = 'qa-atlas', bank = 'QA Broker';
const day = n => '2026-09-' + String(n).padStart(2,'0');
const period = {kind:'month',start:day(1),end:day(30)};
const serial = n => (Date.UTC(2026,8,n) - Date.UTC(1899,11,30)) / 86400000;
const number = (v,z) => ({t:'n',v,z});
const date = n => number(serial(n), 'yyyy-mm-dd');
const formula = (f,v) => ({t:'n',f,v});
const policy = {fvAsset:'1299001',fvPnl:'6199001',receivable:'1199001',dividend:'4100006',tax:'5100053'};
const tradeSheet = 'Unified Trades', markSheet = '投资估值', summary = 'Summary of Investments';
let ctx, X, I, D, P, E, J;
function blankBook() {
  const stores = Object.fromEntries(ctx.JEBooks.stores.map(k => [k,[]]));
  const data = {_ver:4,_rev:1,stores};
  stores.books = [{id:bid,name:entity,created_at:'2026-07-01T00:00:00Z',period_kind:'month',
    operating_start:'2026-07-01',review_through:'2026-07-31',history_reference:{start:'2026-01-01',end:'2026-06-30'}}];
  const codes = ['1100004','1100005','1211000','5100055','6100001','6100003','6100004','4100002','5100026',...Object.values(policy)];
  stores.coa = codes.map((code,i) => ({id:i+1,book_id:bid,entity,code,name:'QA '+code}));
  stores.bank_accounts = ['USD','HKD'].map((currency,i) => ({id:100+i,book_id:bid,entity,bank,currency,
    cash_code:codes[i],account_name:stores.coa[i].name}));
  stores.rules = ctx.JEDefaultRules.DEFAULT_RULES.map((r,i) => ({...r,id:201+i,book_id:bid}));
  ctx.JEQuality.ensure(data,bid);
  D.savePolicy(data,bid,{...I.DEFAULT,...policy});
  return copy(data);
}
function workbook(name, sheets) {
  const wb = X.utils.book_new();
  for (const [sheet,rows] of Object.entries(sheets))
    X.utils.book_append_sheet(wb,X.utils.aoa_to_sheet(rows),sheet);
  const bytes = Buffer.from(X.write(wb,{bookType:'xlsx',type:'array',compression:true,bookSST:true}));
  const data = evidence(name,bytes);
  return {file:new File([data],name), data, sha:digest(data)};
}
function open(bytes) {
  return X.read(bytes,{type:'array',cellFormula:true,cellNF:true,cellDates:false});
}
function plan(book, source, categories=['investment'], opts={}) {
  return P.plan(book, {bookId:bid,period,mode:'append',broker_trade_policy:'complete',trackLines:true,
    sources:categories.map(category => ({category,file:source.file}))}, opts);
}
const header = ['Sub_Account','Movement_Date','Settlement_Date','Movement_Type','CCY','Ticker','Market','Security_Name',
  'Investment_Type','Bank','Broker_Account','Exec_ID','Quantity','Traded_Price','Gross_CCY','Fee_CCY',
  'Total_Consideration_CCY','Proceeds_CCY','Source_ID'];
function investment(ccy='USD', change=()=>{}) {
  const foreign = ccy === 'HKD', ticker = foreign ? 'QHK' : 'QAX', market = foreign ? 'HK' : 'US';
  const asset = [ticker,market,'QA Equity ' + ticker];
  // 首两行标题和中间空行刻意保留。账号、第一笔编号用数字格式补零，第二笔用文本。
  const rows = [['QA ' + ccy],[],header.slice()];
  for (const [id,t,s,kind,qty,price,fee] of [[1,1,2,'BUY',100,10,3],[2,3,4,'BUY',50,16,2],[3,10,11,'SELL',60,15,4]]) {
    if (id === 2) rows.push([]);
    const row = rows.length+1, px = price * (foreign ? 8 : 1), charge = foreign ? [0,24,16,30][id] : fee;
    const gross = qty*px, buy = kind === 'BUY';
    rows.push([entity,date(t),date(s),kind,ccy,...asset,'Listed',bank,number(7,'0000'),id===2?'0002':number(id,'0000'),
      qty,px,formula('M'+row+'*N'+row,gross),charge,buy?formula('O'+row+'+P'+row,gross+charge):null,
      buy?null:formula('O'+row+'-P'+row,gross-charge),'QA-'+ccy+'-'+id]);
  }
  const sheets = {'说明':[['QA']], [tradeSheet]:rows,
    [markSheet]:[['QA'],['Entity','Valuation_Date','CCY','Ticker','Market','Security_Name','Market_Price_per_Share'],
      ...[29,30].map(n=>[entity,date(n),ccy,...asset,foreign?112:14])]};
  if (foreign) sheets.FX = [['Entity','Date','CCY','FX_CCY_per_USD'],
    ...[1,3,10,29,30].map(n=>[entity,date(n),ccy,n<10?8:7.5])];
  change(rows,sheets);
  return sheets;
}
const totals = x => [x.qty,x.costC,x.costU,x.fvC,x.fvU,x.uraU,x.realizedU];
const soi = (input,cut=30,start=1,options={}) => E.computeUnifiedSOI([input],day(cut),day(start),options);
const runs = {};
async function importInvestment(ccy) {
  const foreign = ccy === 'HKD';
  const source = workbook('QA-'+ccy+'.xlsx',investment(ccy));
  const parsed = D.parse(source.data,'trades');
  const ws = open(source.data).Sheets[tradeSheet];
  check('XLSX 数字格式与公式原文', [7,'0007',1,'0001',serial(1),'M4*N4','O7-P7'],
    [ws.K4.v,ws.K4.w,ws.L4.v,ws.L4.w,ws.B4.v,ws.O4.f,ws.R7.f]);
  check('按表头和用途定位', ['broker_trade',tradeSheet,markSheet],
    [(await P.inspectFile(source.file)).role,parsed.sheetName,D.parse(source.data,'marks').sheetName]);
  check('逐行编号、日期、原币、数量、本金、佣金和净收付',
    [[4,'0007','0001',day(1),day(2),ccy,'BUY',100,...(foreign?[8000,24,8024]:[1000,3,1003])],
     [6,'0007','0002',day(3),day(4),ccy,'BUY',50,...(foreign?[6400,16,6416]:[800,2,802])],
     [7,'0007','0003',day(10),day(11),ccy,'SELL',60,...(foreign?[7200,30,7170]:[900,4,896])]],
    parsed.records.map(r=>[r.source_row,r.brokerAccount,r.tradeId,r.date,r.settleDate,r.ccy,r.kind,r.qty,r.gross,r.fee,r.sourceLocal]));
  const base = blankBook(), before = digest(JSON.stringify(base));
  const categories = foreign ? ['fx','investment','investment_marks'] : ['investment','investment_marks'];
  const {candidate,result} = await plan(base,source,categories);
  check('整月新增、错误及隔离', [true,foreign?10:5,[],0],
    [result.ok,result.summary.added,result.issues,result.summary.quarantined]);
  check('预览未更改原始账套',before,digest(JSON.stringify(base)));
  if (!candidate) throw Error('未产生候选账套');
  const [record] = candidate.stores.sources;
  check('同一原件跨工作表留存一份，校验 SHA 和字节',
    [1,true,source.sha,source.sha],[candidate.stores.sources.length,await ctx.JESources.verifyRecord(record),
      record.id,digest(Buffer.from(record.content_b64,'base64'))]);
  const input = D.input(copy(candidate),bid);
  check('候选事件逐行回读',[[tradeSheet,4,true],[tradeSheet,6,true],[tradeSheet,7,true],[markSheet,3,true],[markSheet,4,true]],
    input.events.map(e=>[e.sheet_name,e.source_row,e.source_id===source.sha]));
  if (foreign) check('日汇率来源',[[2,day(1),8],[3,day(3),8],[4,day(10),7.5],[5,day(29),7.5],[6,day(30),7.5]],
    input.fx.map(x=>[x.source_row,x.date,x.rate]));
  runs[ccy] = {source,candidate,input,categories};
}

// 独立口径。两次买入 150 股，出售 60 股，对应历史成本的 40%。
// HKD 本金按 8 买入，按 7.5 售出。价差 1440/7.5=192，汇差 960-720-192=48。
// SOI 已实现损益借正贷负，佣金和汇差单独入账。
const expected = {
  USD:{ticker:'QAX',basis:1800,sold:720,local:1080,price:14,value:1260,usd:1260,ura:180,
    gain:180,fx:0,proceeds:896,net:896,fee:4,cash:'1100004'},
  HKD:{ticker:'QHK',basis:14400,sold:5760,local:8640,price:112,value:10080,usd:1344,ura:264,
    gain:192,fx:48,proceeds:7170,net:956,fee:30,cash:'1100005'}
};
function replay(ccy) {
  const {candidate,input,source} = runs[ccy], x = expected[ccy];
  const {rows,positions,blocked} = I.replay(input,period.end);
  const [pos] = positions, sale = rows[2].effect;
  check('逐笔状态及季末估值', [[],['ready','ready','ready','no_je','ready'],true,null],
    [blocked,rows.map(r=>r.status),rows[3].valuationReference,rows[3].draft]);
  check('逐笔数量及原币成本变动', [[100,1000],[150,800],[90,-720],[90,0],[90,0]].map(([q,c])=>[q,c*(ccy==='USD'?100:800)]),
    rows.map(r=>[r.effect.qtyEnd,r.effect.costC]));
  check('卖出净收付、成本、价差及汇差（分）',[x.proceeds*100,x.net*100,x.sold*100,72000,x.gain*100,x.fx*100],
    [sale.cashC,sale.cashU,sale.costOutC,sale.costOutU,sale.realizedU,sale.fxU]);
  check('余仓、期末市值、估值调整、费用及累计净现金（分）',
    [90,x.local*100,108000,x.value*100,x.usd*100,x.ura*100,900,(x.net-1805)*100],
    [pos.qty,pos.costC,pos.costU,pos.mark.valueC,pos.mark.valueU,pos.fvU,pos.feeU,rows.reduce((a,r)=>a+r.effect.cashU,0)]);
  const d = copy(candidate);
  const generate = () => D.generation(d,bid,period.end,true,false,{fromDate:period.start});
  const first = generate(), savedInput = D.input(copy(d),bid), saved = savedInput.saved;
  runs[ccy].saved = savedInput;
  check('候选凭证张数、行数及问题', [4,ccy==='USD'?13:14,[]],
    [first.ready.length,saved.reduce((a,v)=>a+v.lines.length,0),first.issues]);
  check('凭证日期与原件定位',[[1,tradeSheet,4],[3,tradeSheet,6],[10,tradeSheet,7],[30,markSheet,4]].map(([n,t,r])=>[day(n),t,r,true]),
    saved.map(j=>[j.date,j.sheet_name,j.source_row,j.source_id===source.sha]));
  check('出售成本依据回读', {before_qty:150,before_cost_cents:x.basis*100,before_usd_cents:180000,
    sold_qty:60,cost_cents:x.sold*100,usd_cents:72000},saved[2].wac);
  const legs = j => j.lines.map(l=>[l.code,l.currency,l.dr_cr,l.amount_cents,l.usd_cents]);
  const hkd = ccy === 'HKD';
  check('出售凭证逐行借贷、原币及美元分',[
    [x.cash,ccy,'D',hkd?720000:90000,hkd?96000:90000],
    ['1211000',ccy,'C',x.sold*100,72000],['6100001',ccy,'C',hkd?144000:18000,x.gain*100],
    ...(hkd?[['6100003',ccy,'C',0,4800]]:[]),['5100055',ccy,'D',x.fee*100,400],[x.cash,ccy,'C',x.fee*100,400]
  ],legs(saved[2]));
  check('季末公允价值调整分录',[[policy.fvAsset,ccy,'D'],[policy.fvPnl,ccy,'C']].map(a=>[...a,hkd?144000:18000,x.ura*100]),legs(saved[3]));
  const again = generate();
  check('再生成沿用原有四张', [4,0,4,[]],[again.matched,again.ready.length,D.input(d,bid).saved.length,again.issues]);
}
function compareSOI(ccy) {
  const {input,saved} = runs[ccy], x = expected[ccy];
  const closing = [90,x.local,1080,x.value,x.usd,x.ura,-x.gain];
  for (const [cut,values] of [[4,[150,x.basis,1800,null,null,null,0]],[10,[90,x.local,1080,null,null,null,-x.gain]],
    [29,closing],[30,closing]]) {
    const snap = soi(input,cut);
    check(day(cut)+' 截止持仓、双币成本、市值、未实现及累计已实现', [values],snap.items.map(totals));
  }
  const late = soi(saved,30,11);
  check('区间从出售次日开始，未平仓仍取累计数', [closing],late.items.map(totals));
  check('区间汇总取数和历史交易日期', [day(11),day(30),day(1),'',ccy,false,1080,x.ura,x.usd,-x.gain],
    [late.start,late.cut,late.items[0].dateInv,late.items[0].dateExit,late.items[0].ccy,late.items[0].useHistoryOnly,
      late.totals.costU,late.totals.uraU,late.totals.fvU,late.totals.realizedU]);
  check('SOI 与凭证核对，收益贷方为负，扣佣金后加汇差及未实现',ccy==='USD'?351:495,
    -late.totals.realizedU-9+x.fx+late.totals.uraU);
}
async function exitWindow() {
  const sheets = investment('USD', rows=>{
    const sell = rows[6].slice();
    Object.assign(sell,{1:date(20),2:date(21),11:'0004',12:90,14:1350,15:0,17:1350,18:'QA-USD-4'});
    rows.push(sell);
  });
  delete sheets[markSheet];
  const source = workbook('QA-exit.xlsx',sheets);
  const {candidate,result} = await plan(blankBook(),source);
  check('清仓原件四笔增量', [true,4,[]],[result.ok,result.summary.added,result.issues]);
  const input = D.input(candidate,bid);
  check('清仓前一日保持余仓',[[90,1080,1080,null,null,null,-180]],soi(input,19).items.map(totals));
  check('退出日计入区间，累计价差 180 + 270', [[0,0,0,0,0,0,-450,day(20)]],
    soi(input,30,20).items.map(t=>[...totals(t),t.dateExit]));
  check('仅交收日落入区间，已退出持仓不再列示', [0,0],
    [soi(input,30,21).items.length,soi(input,30,21).totals.realizedU]);
}

const values = (sheet, addresses) => addresses.split(' ').map(key=>sheet[key]?.v);
function cell(sheet,addr,f,v) {
  check(addr+' 公式与金额',[f,v],[sheet[addr]?.f,sheet[addr]?.v]);
}
async function exportFile(name,kind,input,cut,start,options={}) {
  const result = E.build(kind,[input],day(cut),X,{start:day(start),...options});
  const bytes = evidence(name,Buffer.from(await result.blob.arrayBuffer()));
  const wb = open(bytes);
  const errors = [];
  for (const tab of wb.SheetNames) {
    for (const [addr,c] of Object.entries(wb.Sheets[tab]))
      if (c.t==='e' || c.f?.includes('#REF!')) errors.push(tab+'!'+addr);
  }
  check(name+' 无错误单元格和失效引用',[],errors);
  return wb;
}
const fxFormula = (ref,n) => 'ROUND('+ref+'/INDEX(\'FX\'!$D$2:$D$6,MATCH("HKD|'+day(n)+'",\'FX\'!$K$2:$K$6,0)),2)';
async function exportSOI(ccy) {
  const x = expected[ccy], hkd = ccy==='HKD';
  const wb = await exportFile('SOI-'+ccy+'.xlsx','soi',runs[ccy].saved,30,11);
  const s = wb.Sheets[summary], t = wb.Sheets[x.ticker], fx = wb.Sheets.FX;
  check('报表工作表及隐藏汇率表',[[summary,x.ticker,'FX'],1],[wb.SheetNames,wb.Workbook.Sheets[2].Hidden]);
  check('持仓日期、币种和期间', [serial(1),ccy,true],[s.F5.v,s.H5.v,s.A3.v.includes(day(11)+' to '+day(30))]);
  check('明细日期及累计股数', [serial(1),serial(3),serial(10),serial(29),serial(30),100,150,90,90,90],
    values(t,'B4 B5 B6 B7 B8 D4 D5 D6 D7 D8'));
  check('交易金额、出售成本、佣金、净收付与收益',
    [hkd?8000:1000,hkd?6400:800,-x.sold,-720,x.fee,x.proceeds,x.net,hkd?-1440:-180,-x.gain],
    values(t,'I4 I5 I6 J6 H6 P6 Q6 R6 S6'));
  cell(t,'D6','D5+C6',90);
  cell(t,'F6','IF(D6=0,0,ROUND(SUM($I$4:I6)/D6,6))',hkd?96:12);
  cell(t,'G6','IF(D6=0,0,ROUND(SUM($J$4:J6)/D6,6))',12);
  cell(t,'R6','ROUND(-(P6+H6+I6),2)',hkd?-1440:-180);
  cell(t,'J4',hkd?fxFormula('I4',1):'I4',1000);
  cell(t,'J5',hkd?fxFormula('I5',3):'I5',800);
  cell(t,'Q6',hkd?fxFormula('P6',10):'P6',x.net);
  check('汇率查找表日期与唯一键', [1,3,10,29,30].map(n=>[serial(n),ccy,hkd?(n<10?8:7.5):1,ccy+'|'+day(n)]),
    [2,3,4,5,6].map(r=>['B','C','D','K'].map(col=>fx[col+r].v)));
  check('期末市价及双币市值',[x.price,90*x.price,x.usd,x.value,x.usd],values(t,'K8 L8 M8 L9 M9'));
  cell(t,'D9','D8',90);
  for (const [col,amount] of [['I',x.local],['J',1080],['P',x.proceeds],['Q',x.net],['S',-x.gain]])
    cell(t,col+'9','ROUND(SUM('+col+'4:'+col+'8),2)',amount);
  cell(t,'N9','ROUND(M9-J9,2)',x.ura);
  for (const [col,detail,amount] of [['I','I',x.local],['J','J',1080],['L','L',x.value],['M','M',x.usd],['N','S',-x.gain]])
    cell(s,col+'5',"ROUND('"+x.ticker+"'!"+detail+'9,2)',amount);
  cell(s,'K5','ROUND(M5-J5,2)',x.ura);
  for (const [col,amount] of [['J',1080],['K',x.ura],['M',x.usd],['N',-x.gain]])
    cell(s,col+'6','ROUND(SUM('+col+'5),2)',amount);
  // MARK 的当笔成本变动为零。估值行 URA 必须扣除此前所有交易的剩余成本。
  check(x.ticker+'!N3 列名','URA USD',t.N3?.v);
  for (const r of [7,8]) {
    const basis = Array.from({length:r-3},(_,i)=>t['J'+(4+i)]?.v??0).reduce((a,b)=>a+b,0);
    cell(t,'N'+r,'ROUND(M'+r+'-SUM($J$4:J'+r+'),2)',x.ura);
    check(x.ticker+'!N'+r+' 估值行未实现 = 市值减累计成本',
      {calculated:x.ura,printed:x.ura},{calculated:t['M'+r].v-basis,printed:t['N'+r]?.v});
  }
}
async function priceReference() {
  // 单独走按截止日匹配报价的分支，账套仅导入交易和汇率。使用额外的合成报价。
  const {candidate} = await plan(blankBook(),runs.HKD.source,['fx','investment']);
  const input = D.input(candidate,bid);
  const quote = (n,ticker,price) => ({key:'market.valuation_price',value:{date:day(n),
    identity:JSON.stringify(['listed-market','HKD','HK',ticker]),price,source:'QA price'}});
  const options = {soiReference:{valuationPrices:[quote(30,'QHK',115),quote(29,'QHK',99),quote(30,'OTHER',101)]}};
  check('未导入估值，缺报价保持空值',[[90,8640,1080,null,null,null,-192]],soi(input).items.map(totals));
  check('报价按证券和截止日取数',[[90,8640,1080,10350,1380,300,-192]],soi(input,30,1,options).items.map(totals));
  const wb = await exportFile('SOI-HKD-price.xlsx','soi',input,30,1,options);
  const t = wb.Sheets.QHK;
  check('收盘价表取价与期末股数',[serial(30),90,115],values(t,'B7 D7 K7'));
  cell(t,'L7','ROUND(D7*K7,2)',90*115);
  cell(t,'M7',fxFormula('L7',30),90*115/7.5);
  cell(t,'N7','ROUND(M7-SUM($J$4:J7),2)',90*115/7.5-1080);
  cell(t,'M8','ROUND(M7,2)',1380);
  check('收盘价明细、合计和汇总未实现相等',[300,300,300],[t.N7.v,t.N8.v,wb.Sheets[summary].K5.v]);
}
async function settlement() {
  const wb = await exportFile('Daily-HKD.xlsx','daily',runs.HKD.saved,11,11);
  const ws = wb.Sheets['Daily Trades and Settlements'], trades = wb.Sheets['Trade Data'];
  check('交收日单日表仅一笔，保留成交及交收日期',
    ['A1:Q5','HKD',serial(10),serial(11),'Settlement',60,7200,960,30,4,7170,956,4],
    [ws['!ref'],...values(ws,'D5 F5 G5 H5 I5 J5 K5 L5 M5 N5 O5 Q5')]);
  const cols = ['C','D','P','Z','AA','AB','AC','AD','AE'];
  check('逐列 INDEX 取数指向出售行和对应金额',
    cols.map(k=>[true,trades[k+'4'].v]),['F','G','I','J','K','L','M','N','O'].map((k,i)=>{
      const c = ws[k+'5'];
      return [c.f?.includes("INDEX('Trade Data'!$"+cols[i]+':$'+cols[i]+',$Q5)'),c.v];
    }));
  check('底稿数量、汇率、本金、佣金、净额',
    [60,-60,90,7.5,7200,960,30,4,7170,956],values(trades,'P4 R4 S4 Y4 Z4 AA4 AB4 AC4 AD4 AE4'));
  cell(trades,'AE4','IF(AND($AS4,OR(E4="BUY",E4="SELL")),ROUND(IF(E4="BUY",-1,1)*AA4-AC4,2),"")',7200/7.5-30/7.5);
}

async function duplicates() {
  const {candidate,source,categories} = runs.USD;
  const prior = digest(JSON.stringify(candidate));
  const repeat = await plan(candidate,source,categories);
  check('同一原件重复追加无候选',[true,true,5,0,null],
    [repeat.result.ok,repeat.result.noChange,repeat.result.duplicates,repeat.result.summary.added,repeat.candidate]);
  const other = workbook('QA-retitled.xlsx',investment('USD',r=>{r[0][0]='QA retitled';}));
  const second = await plan(candidate,other,categories);
  check('仅改标题，SHA 改变但三笔成交不重复登记',[true,3,0],
    [source.sha!==other.sha,second.result.items[0].duplicates,second.result.items[0].added]);
  // 不带 Source_ID 的估值可能先登记、再由回放提示复核，检查最终没有第二张估值凭证。
  const d = copy(second.candidate||candidate);
  const generated = D.generation(d,bid,period.end,true,false,{fromDate:period.start});
  const input = D.input(d,bid);
  report.retitled = {imported:second.result.summary.added,ignored:second.result.duplicates,
    markEvents:input.events.filter(e=>e.kind==='MARK').length,issues:generated.issues.map(i=>i.reason)};
  check('跨原件重传后估值待核或跳过，凭证无重复',
    [true,4,1,18000],[!second.candidate||generated.issues.some(i=>/重复/.test(i.reason)),input.saved.length,
      input.saved.filter(j=>j.kind==='MARK').length,input.saved.find(j=>j.kind==='MARK')?.lines[0].usd_cents]);
  const conflict = workbook('QA-conflict.xlsx',investment('USD',r=>{
    r[3][15]=4; r[3][16]=formula('O4+P4',1004);
  }));
  const bad = await plan(candidate,conflict);
  check('同一成交编号改佣金与净额，拒绝覆盖', [false,false,[[tradeSheet,4,'error',true]]],
    [bad.result.ok,!!bad.candidate,bad.result.issues.map(i=>[i.sheet,i.row,i.severity,/不同内容/.test(i.message)])]);
  const locked = await plan(candidate,source,categories,{cutoffFor:()=>day(2)});
  check('与锁期重叠不生成候选',[false,false,true],[locked.result.ok,!!locked.candidate,/已锁/.test(locked.result.issues[0]?.message)]);
  check('原候选在重传、冲突和锁期后不变',prior,digest(JSON.stringify(candidate)));
}
async function invalidRows() {
  const variant = (id,change) => plan(blankBook(),workbook('QA-'+id+'.xlsx',investment('USD',change)));
  const fallback = await variant('fallback',r=>{r[3][1]=null;});
  const e = D.input(fallback.candidate,bid).events[0];
  check('Unified Trades 空成交日使用明确交收日',[day(2),day(2),4],[e.date,e.settleDate,e.source_row]);
  for (const [id,change,sheet,row,reason] of [
    ['blank',(r,s)=>{r[3][1]=null;s['投资流水']=r;delete s[tradeSheet];},'投资流水',4,/日期/],
    ['invalid-date',r=>{r[3][1]='2026-02-29';},tradeSheet,4,/日期/],
    ['early',r=>{r[3][2]='2026-08-31';},tradeSheet,4,/交收日早于成交日/],
    ['header',r=>{r[2].push('Exec_ID');},'',null,/表头重复/]
  ]) {
    const {candidate,result} = await variant(id,change);
    check(id+' 拒绝导入及问题定位',[false,false,[[sheet,row,'error',true]]],
      [result.ok,!!candidate,result.issues.map(i=>[i.sheet,i.row,i.severity,reason.test(i.message)])]);
  }
  for (const [id,change,gap] of [
    ['fee',r=>{r[3][15]=null;},'costs'],
    ['stale-net',r=>{r[3][16]=formula('O4+P4',1002.99);},'execution'],
    ['stale-gross',r=>{r[3][14]=formula('M4*N4',1000.02);r[3][16]=formula('O4+P4',1003.02);},'execution']
  ]) {
    const {candidate,result} = await variant(id,change);
    check(id+' 单行隔离，其余行保留',[true,1,[[tradeSheet,4,[gap]]],[6,7]],
      [result.ok,result.summary.quarantined,result.quarantine.map(q=>[q.sheet,q.row,q.gaps]),
        D.input(candidate,bid).events.map(e=>e.source_row)]);
  }
}
async function cashAudit() {
  const sheet = 'Cash report';
  const rows = [['QA cash'],[],['Entity','Bank','Account','Date','Currency','Amount','Transaction Type',
    'Description','Balance','FX','Amount USD','Amount Rounded'],
    [entity,bank,'0007',date(1),'HKD',null,'','Opening',1000],
    [entity,bank,'0007',date(8),'HKD',780,'Bank Interest Income','QA Interest',null,
      formula('FX!C2',8),formula('ROUND(F5/J5,2)',97.5),formula('ROUND(F5,2)',780)],
    [entity,bank,'0007',date(30),'HKD',null,'','Ending',1780]];
  const rates = [['Date','Currency','Rate'],[date(8),'HKD',7.8]];
  function parse(name, cash=rows, fx=rates) {
    const src = workbook(name,{[sheet]:cash,FX:fx});
    const detail = J.readWorkbookDetailed(src.data)[sheet];
    const data = J.parseRows(detail,J.detectMapping(detail.rows[0]),{},
      {sheet_name:sheet,source_id:src.sha,file_name:src.file.name});
    return {...data,detail,src};
  }
  const p = parse('fx.xlsx'), [f] = p.flows, a = f.cash_audit;
  check('按内容识别和保留表头偏移',['cash_flow',3,1,0,[[4,1000],[6,1780]]],
    [(await P.inspectFile(p.src.file)).role,p.detail.cash_audit.header_row,p.flows.length,p.rejected_rows,
      p.checkpoints.map(c=>[c.source_row,c.balance])]);
  check('原件定位与原币',[p.src.sha,sheet,5,'F5','0007',day(8),'HKD',780],
    [f.origin_evidence.sha256,f.sheet_name,f.source_row,f.source_cells.amount,f.acct,f.date,f.currency,f.amount]);
  check('逐日汇率来源及旧公式缓存',['J5','FX!C2',8,'external_daily',true,'FX','C2',7.8,p.src.sha],
    [a.fx.cell,a.fx.formula,a.fx.cached,a.fx.source,a.fx.verified,a.fx.evidence.sheet,a.fx.evidence.cell,f.fx,a.fx.evidence.source_sha256]);
  check('金额按 780 ÷ 7.8 重算并保留两项差异',['ROUND(F5/J5,2)',97.5,100,true,100,[['J5','warn'],['K5','warn']]],
    [p.detail.cash_audit.formula_cells.K5.formula,a.amount_usd.cached,a.amount_usd.recalculated,a.amount_usd.mismatch,
      f.amount_usd,p.issues.map(i=>[i.cell,i.severity])]);
  const conflict = parse('cash-conflict.xlsx',rows,[...rates,[date(8),'HKD',8]]);
  const c = conflict.flows[0];
  check('同日双汇率冲突只保留原币',[780,null,null,'external_conflict',false],
    [c.amount,c.fx,c.amount_usd,c.cash_audit.fx.source,c.cash_audit.fx.verified]);
  for (const [col,bad,field,addr] of [[5,'abc','amount','F5'],[3,60,'date','D5'],[2,1e15,'acct','C5']]) {
    const changed = copy(rows); changed[4][col]=bad;
    const q = parse('cash-'+field+'.xlsx',changed);
    check('现金异常 '+field,[1,0,[[field,addr]]],
      [q.rejected_rows,q.flows.length,q.issues.filter(i=>i.severity==='error').map(i=>[i.field,i.cell])]);
  }
}

async function journalFiles() {
  const {saved,source} = runs.HKD;
  for (const [n,sheet,row,lines] of [
    [10,tradeSheet,7,[['1100005',7200,0,960,0],['1211000',0,5760,0,720],['6100001',0,1440,0,192],
      ['6100003',0,0,0,48],['5100055',30,0,4,0],['1100005',0,30,0,4]]],
    [30,markSheet,4,[[policy.fvAsset,1440,0,264,0],[policy.fvPnl,0,1440,0,264]]]
  ]) {
    const j = E.journalBook([saved],day(n),X);
    const wb = open(evidence('JE-HKD-'+day(n)+'.xlsx',Buffer.from(await j.blob.arrayBuffer())));
    const ws = wb.Sheets['投资凭证'];
    check(day(n)+' 凭证表和行数',[['投资凭证'],'A1:R'+(lines.length+1)],[wb.SheetNames,ws['!ref']]);
    check(day(n)+' 原件定位、日期、币种及汇率',lines.map(()=>[serial(n),'HKD',7.5,source.sha,sheet,row]),
      lines.map((_,i)=>['B','I','J','O','P','Q'].map(col=>ws[col+(i+2)].v)));
    check(day(n)+' 各科目原币和美元借贷',lines,lines.map((_,i)=>['G','K','L','M','N'].map(col=>ws[col+(i+2)].v)));
  }
}

async function main() {
  await step('01 随包模块', () => {
    ctx = loadModules();
    ({XLSX:X,JEInvestmentEngine:I,JEInvestmentData:D,JEPeriodImport:P,JEInvestmentExports:E,JEImport:J}=ctx);
    check('0092 模块及 FH-SOI-01',Object.keys(deskHashes),Object.keys(report.modules));
  });
  if (!ctx) return;
  await step('02 USD 原件导入',()=>importInvestment('USD'));
  await step('03 HKD 原件导入',()=>importInvestment('HKD'));
  await step('04 USD 回放与制证',()=>replay('USD'));
  await step('05 HKD 回放与制证',()=>replay('HKD'));
  await step('06 USD SOI 截止与累计',()=>compareSOI('USD'));
  await step('07 HKD SOI 截止与累计',()=>compareSOI('HKD'));
  await step('08 SOI 退出区间',exitWindow);
  await step('09 USD SOI 导出回读',()=>exportSOI('USD'));
  await step('10 HKD SOI 导出回读',()=>exportSOI('HKD'));
  await step('11 截止日报价及公式',priceReference);
  await step('12 交收日导出回读',settlement);
  await step('13 原件重复、冲突与锁期',duplicates);
  await step('14 成交日期及异常隔离',invalidRows);
  await step('15 银行原件与汇率缓存',cashAudit);
  await step('16 出售与估值凭证导出',journalFiles);
}
main().finally(() => {
  const checks = report.steps.flatMap(s=>s.checks);
  report.finished = new Date().toISOString();
  report.count = checks.length;
  report.failed = checks.filter(c=>!c.pass).length;
  fs.writeFileSync(path.join(out,'report.json'),JSON.stringify(report,null,2)+'\n');
  console.log('合计',report.count,'失败',report.failed,'证据',path.relative(repo,out));
  if (report.failed) process.exitCode = 1;
});
