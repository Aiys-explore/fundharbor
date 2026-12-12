'use strict';
// J08 合成专项。只读仓库内 0092 模块，返回实算值，由 Python 以独立期望断言。
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const root = path.resolve(__dirname, '..');
if (path.resolve(process.cwd()) !== root) throw Error('请在 fundharbor 根目录执行');
const dir = path.join(root, 'app/engines/je92');
const X = require(path.join(dir, 'xlsx.js'));
const ctx = vm.createContext({ TextEncoder }, { codeGeneration: { strings: false, wasm: false } });
// 按导出名取整段模块，保留原始行号。底稿前部增删行不影响后续模块定位。
function modules(file, startName, endName = startName) {
  const lines = fs.readFileSync(path.join(dir, file), 'utf8').split('\n');
  const marker = name => lines.findIndex(l => new RegExp('^\\s*(g|global)\\.' + name + '\\s*=').test(l));
  const start = startName ? marker(startName) : 0, end = marker(endName);
  const first = startName ? lines.findLastIndex((l,i) => i<start && /^\(function\s*\(/.test(l)) : 0;
  const last = lines.findIndex((l,i) => i>end && /^}\)\(typeof window/.test(l));
  if (first<0 || end<start || last<end) throw Error('无法定位 0092 模块 ' + endName);
  new vm.Script(lines.slice(first,last+1).join('\n'), {filename:file, lineOffset:first})
    .runInContext(ctx, { timeout: 6000 });
}
modules('engine.js', null, 'JEDividendBridge');
modules('desk.js', 'JEInvestmentEngine', 'JEInvestmentData');
if (process.argv[2] === '--quality') {
  modules('engine.js', 'JEValidate', 'JEQuality');
  const data = JSON.parse(fs.readFileSync(0,'utf8'));
  ctx.JEQuality.ensure(data, 'a');
  process.stdout.write(JSON.stringify(data));
  return;
}
if (process.argv[2] === '--archive') {
  Object.assign(ctx,{XLSX:X,btoa,atob});
  modules('engine.js', 'JEPeriods');
  modules('desk.js', 'JEPeriodImport');
  modules('desk.js', 'JEFinalArchive');
  const data = JSON.parse(fs.readFileSync(0,'utf8')), A=ctx.JEFinalArchive;
  const period = {kind:'month',start:'2026-11-01',end:'2026-11-30'};
  const owner = data.stores.books[0].name;
  const amounts = {'1101':[90,100], '3250':[-90,-90], '6101':[0,-10]};
  const original = (table, rows) => {
    const wb=X.utils.book_new();
    X.utils.book_append_sheet(wb,X.utils.aoa_to_sheet(rows),table);
    return bytes(wb);
  };
  const file = (table, header, values) => {
    const raw=original(table,values), digest=require('node:crypto').createHash('sha256').update(raw).digest('hex');
    const full=values.map((line,i)=>line.map((value,k)=>header[k]==='Original_SHA256'?digest:value));
    return {name:table+'.xlsx',arrayBuffer:async()=>original(table,[header,...full])};
  };
  const openingFile=file('TB',A.OPEN,data.stores.coa.map(({code,name},i)=>{
    const [o,c]=amounts[code]||[0,0];
    return [owner,'2026-10-31',code,name,o,'QA08',period.end,c,'RawTB.xlsx','TB',i+1,''];
  }));
  const jeFile=file('JE',A.JE,['1101','6101'].map((code,i)=>[owner,'HIST-08',period.end,period.end,
    code,data.stores.coa.find(x=>x.code===code).name,i?'C':'D','USD',10,10,'合成定稿利息','',
    'RawJE.xlsx','JE',i+1,'','S08','USD','native']));
  A.plan(data,{bookId:'a',period,openingFile,jeFile}).then(plan=>process.stdout.write(JSON.stringify(plan)));
  return;
}
const { JEInvestmentEngine: I, JEReports: R, JEInvestmentData: D } = ctx;
const book = { id: 'a', name: 'QA-08-A', operating_start: '2026-07-01' };
const asset = { key: 'USD|A08', ccy: 'USD', name: '合成上市持仓', category: 'secondary', ticker: 'A08', market: 'US' };
const bank = 'QA08 Bank';
const coa = ['1101','1211000','5100055','6100001','6100003','1299001','6199001']
  .map((code, i) => ({ book_id: 'a', id: i + 1, code, name: 'QA' + code, entity: book.name }));
const cash = ['USD', 'HKD'].map(currency => ({ book_id: 'a', bank, currency, entity: book.name,
  cash_code: '1101', account_name: 'QA1101' }));
const policy = { fvAsset: '1299001', fvPnl: '6199001' };
const trade = (kind, key, date, qty, gross, fee = 0) =>
  ({ kind, key, date, qty, gross, fee, asset: asset.key, ccy: 'USD', bank, brokerAccount: '008' });
const replay = (events, extra = {}) => I.replay({book, coa, cash, policy, assets:[asset], events, ...extra});
const buy = trade('BUY', 'BUY08', '2026-12-21', 10, 102.45, 0.11);
const sale = trade('SELL', 'SELL08', '2026-12-31', 7, 84, 0.07);
const exit = trade('SELL', 'EXIT08', '2027-01-04', 3, 39, 0.03);
const full = replay([exit, sale, buy]);
const middle = replay([buy, sale]);
const tooMany = replay([buy, {...sale, qty: 11}, exit]);
const badCurrency = replay([buy, {...sale, ccy: 'HKD'}]);
const out = {
  wac: [middle.rows[1].effect.costOutU, middle.positions[0].costU, middle.rows[1].effect.realizedU,
        full.rows[2].effect.costOutU],
  liquidation: [full.positions[0].qty, full.positions[0].costU, full.positions[0].feeU,
    full.positions[0].realizedU, full.rows.reduce((n, r) => n + r.effect.cashU, 0)],
  holds: [tooMany.rows.map(r => r.status), tooMany.positions[0].costU, tooMany.positions[0].qty,
    tooMany.rows[2].issues[0].includes(sale.key), badCurrency.rows[1].status],
};
// 同一港币持仓跨年卖出，卖出日汇率只用于当期损益，历史成本按买入时的美元成本分摊。
const hk = {...asset, key: 'HKD|A08', ccy: 'HKD'};
const f = (t, rate) => ({...t, ccy: hk.ccy, asset: hk.key, rate});
const foreign = replay([f({...buy, gross: 780, fee: 7.8}, 7.8),
  f({...sale, gross: 644, fee: 8}, 8), f({...exit, gross: 240, fee: 2.4}, 8)], {assets:[hk]});
out.fx = foreign.rows.map(r => [r.effect.costOutC, r.effect.costOutU, r.effect.cashU,
  r.effect.realizedU, r.effect.fxU, r.effect.feeU, r.effect.qtyEnd]);
const fv = replay([{...buy, kind:'OPENING', gross:100, fee:0, carryOpeningFV:true,
  markValue:120, markUsd:120}, {...sale, date:'2026-12-29', fee:0},
  {...exit, kind:'MARK', date:'2026-12-31', markValue:42, markUsd:42}]);
out.fv = [fv.rows.map(r => r.effect.fvU), fv.positions[0].costU, fv.positions[0].fvU,
          fv.rows[2].draft.lines.map(l => (l.dr_cr === 'D' ? 1 : -1) * l.usd_cents)];
// 在工作底稿的生成入口验证跨月成本依赖。前一笔买入没有已存凭证。
const meta = (key, value) => ({book_id:'a', key:'inv.'+key, value});
const src = require('node:crypto').createHash('sha256').update(JSON.stringify([buy,sale])).digest('hex');
const trace = (t, i) => ({...t, source_id:src, source_row:i, sheet_name:'Trades',
  tradeId:t.key, raw:{Exec_ID:t.key, Broker_Account:'008'}});
const held = {...trace(buy,2), date:'2026-11-30', settleDate:'2026-12-01', price:10.245, sourceLocal:102.56};
const sold = {...trace(sale,3), settleDate:'2027-01-04', price:12, sourceLocal:83.93};
const state = {stores:{books:[book], coa, bank_accounts:cash, sources:[],
  meta:[meta('asset',asset),meta('event',held),meta('event',sold)]}};
function december(d) {
  const run = D.generation(d, 'a', '2026-12-31', false, false, {fromDate:'2026-12-01'});
  return {ready:run.ready.map(j=>j.key), issues:run.issues.map(i=>i.reason), matched:run.matched};
}
out.noPrior = december(state);
const withPrior = structuredClone(state);
withPrior.stores.meta.push(meta('journal',replay([held]).rows[0].draft));
out.withPrior = december(withPrior);

function bytes(wb) {return Buffer.from(X.write(wb, {type:'array',bookType:'xlsx'}));}
const headers = ['Entity','Opening_Date','Account_Code','Account_Name','Opening_USD','Reference_Date','Reference_USD'];
const start = '2026-12-01', end = '2026-12-31', previous = '2026-11-30';
const inputs = [['QA-08-B',previous,'1101','B现金',808,end,808],
  [book.name,previous,'1101','A现金',125.23,end,134.33],
  [book.name,previous,'3250','资本',-125.23,end,-125.23],
  [book.name,previous,'6101','利息',0,end,-9.10]];
function read(rows) {
  const wb = X.utils.book_new();
  X.utils.book_append_sheet(wb, X.utils.aoa_to_sheet([headers,...rows]), '期初 TB');
  return R.readOpeningTB(bytes(wb), book.name, previous, end, X);
}
const opening = read(inputs);
const v = {entity:book.name, date:end, no:'A-001', lines:[
  {code:'1101',dr_cr:'D',usd_cents:910},{code:'6101',dr_cr:'C',usd_cents:910}]};
const movements = [v,{...v,entity:'QA-08-B'},{...v,date:previous},{...v,date:'2027-01-01'}];
const calc = (o, list=movements) => R.fullTrialBalance(book.name, start, end, o, list);
const tb = calc(opening);
const pairs = t => Object.fromEntries(t.rows.map(r=>[r.code,[r.opening,r.debit,r.credit,r.closing,r.reference]]));
out.december = pairs(tb);
const verified = {status:'verified',archive_mode:'source_final',date:previous,archive_period:{end},
                  reference_date:end,rows:opening};
const janOpen = R.storedTBOpening(verified,end,'2027-01-31');
out.january = pairs(R.fullTrialBalance(book.name, '2027-01-01', '2027-01-31', janOpen, []));
out.skippedPeriod = R.storedTBOpening(verified,'2027-01-31','2027-02-28');
const reject = fn => {try { fn(); return ''; } catch (e) {return e.message;}};
out.reject = [
  reject(()=>calc(opening.slice(1))),
  reject(()=>calc([...opening, opening[2]])),
  reject(()=>calc(opening, [{...v, lines:[v.lines[0],{...v.lines[1],usd_cents:909}]}])),
  reject(()=>read(inputs.map(r=>r[0]===book.name?[r[0],'2026-11-29',...r.slice(2)]:r))),
  reject(()=>read(inputs.map(r=>r[0]===book.name?[...r.slice(0,5),'2027-01-31',r[6]]:r)))
];
const revised=opening.map(r=>({...r,reference:r.reference+(r.code==='1101'?1:r.code==='6101'?-1:0)}));
out.workbook = bytes(R.fullTrialBalanceWorkbook(calc(revised), X)).toString('base64');
process.stdout.write(JSON.stringify(out));
