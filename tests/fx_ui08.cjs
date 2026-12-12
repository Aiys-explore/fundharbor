// node tests/fx_ui08.cjs [unpacked program root] from the independent repository.
'use strict'
const fs = require('node:fs')
const path = require('node:path')
const {spawn, execFileSync} = require('node:child_process')
const {once} = require('node:events')
const {createInterface} = require('node:readline')
const {createHash} = require('node:crypto')
const {isDeepStrictEqual} = require('node:util')
const repo = path.resolve(__dirname, '..')
if (process.cwd() !== repo || process.argv.length > 3) throw Error('Run from chengxu with at most one program root')
const root = path.resolve(process.argv[2] || repo)
const app = (...parts) => path.join(root, 'app', ...parts)
const py = path.join(root, 'runtime', 'python.exe')
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const fingerprint = () => Object.fromEntries([
  'static/ui.js','static/ui.css','static/index.html','server.py','core.py','business.py','demo.py','flow.py',
  'basis.py','fx_control.py','financials.py','statement_files.py','close_control.py','schema.sql','je_workspace.py','je_link.py','native_books.py','ledger.py','team.py'
].map(file => [file, sha(fs.readFileSync(app(file)))]))
const report = {root, start:new Date().toISOString(), build:fingerprint(), bytes:fs.statSync(app('static/ui.js')).size,
  checks:[], failures:[], http:[], denials:[], downloads:[], screens:[], ledger:[], stops:[], visibility:[], reports:[], conclusions:[]}
const qa = path.join(repo,'.qa','fx-accept08')
for (const dir of [path.dirname(qa),qa]) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir)
  if (fs.realpathSync.native(dir)!==dir) throw Error('No linked QA paths')
}
const work = fs.mkdtempSync(path.join(qa,'run-'))
const out = (...parts) => path.join(work,...parts)
for (const name of ['temp','screens','downloads']) fs.mkdirSync(out(name))
Object.assign(process.env,{TEMP:out('temp'),TMP:out('temp'),TMPDIR:out('temp'),CHROME_LOG_FILE:out('temp','chrome.log'),
  PYTHONDONTWRITEBYTECODE:'1'})
const {chromium} = require(require.resolve('playwright',{paths:[__dirname,
  path.join(process.env.USERPROFILE,'.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules')]}))
const options = {cwd:repo, env:process.env, windowsHide:true}
const save = () => fs.writeFileSync(out('results.json'),JSON.stringify(report,null,2)+'\n')
const safe = msg => String(msg).replace(/https?:\/\/\S+|#[\w-]{15,}|(?:key|token|password)\s*[:=].*/gi,'[local]').slice(0,520)
let phase='初始化', server, browser, launch, origin, fund, seed, active
const people={prepare:'经办01',review:'复核02',read:'只读04',ir:'分发03'}
const jan='2026-01', feb='2026-02', day='2025-12-31', end='2026-01-31', febEnd='2026-02-28'
const desktop={width:1440,height:980}, phone={width:360,height:800}
const button = (loc,name) => loc.getByRole('button',{name,exact:true})
function step(name) { phase=name; save(); console.log(name) }
function check(name,actual,expected=true,required=false) {
  if (isDeepStrictEqual(actual,expected)) { report.checks.push({phase,name,actual}); return }
  report.failures.push({phase,name,actual,expected})
  save()
  console.error('FAIL',phase,name,safe(JSON.stringify({actual,expected})))
  if (required) throw Error(name)
}
async function start(dir) {
  server=spawn(py,['-B',app('server.py'),'--demo','--headless','--data',out(dir)],options)
  server.stderr.on('data',()=>check('服务异常输出',true,false))
  launch=await new Promise((resolve,reject)=>{
    const deadline=setTimeout(()=>reject(Error('样例服务启动超时')),30000)
    createInterface({input:server.stdout}).once('line',line=>{clearTimeout(deadline);resolve(line.trim())})
    server.once('error',()=>{clearTimeout(deadline); reject(Error('启动失败'))})
    server.once('exit',()=>{clearTimeout(deadline); reject(Error('样例服务提前退出'))})
  })
  if (!/^http:\/\/127\.0\.0\.1:\d+\/#[\w-]+$/.test(launch)) throw Error('服务地址异常')
  origin=new URL(launch).origin
  browser=await chromium.launch({channel:'chrome',headless:true,env:process.env,downloadsPath:out('temp'),
    args:['--disable-background-networking','--disable-sync','--no-proxy-server','--log-file='+out('temp','chrome.log')]})
  report.chrome=browser.version()
}
async function stop() {
  try { if (browser) await browser.close() }
  finally {
    if (server?.pid && server.exitCode===null && server.signalCode===null) {
      const done=once(server,'exit')
      server.kill()
      await done
    }
    report.stops.push({browserClosed:!browser?.isConnected(),serverClosed:!server?.pid||server.exitCode!==null||server.signalCode!==null})
    server=browser=launch=origin=active=null
    save()
  }
}
const allowed = new Set(['status','state','session','training','financials','financial_preview','close',
  'basis_decide','ledger','je_overview','native_trial','basis_state','basis_preview','basis_submit','basis_excel','decision','post'])
const endpoint = r => new URL(r.url()).pathname.slice(5)
async function response(c,ep,act,expected=200) {
  active=c
  if (expected!==200) c.denied=ep
  try {
    const [r]=await Promise.all([c.p.waitForResponse(r=>endpoint(r)===ep),act()])
    const data=r.headers()['content-type']?.includes('json') ? await r.json() : null
    if (r.status()!==expected) throw Error(ep+' HTTP '+r.status()+' expected '+expected+' '+safe(data?.error||''))
    if (expected!==200) {
      check(c.who+' '+ep+' 拒绝且返回原因',!!data?.error)
      report.denials.push({phase,who:c.who,ep,expected,error:safe(data?.error)})
    }
    return {r,data}
  } finally { if (expected!==200) c.denied=null }
}
const call = async (...args) => (await response(...args)).data
function api(c,ep,params={},status=200) {
  return call(c,ep,()=>c.p.evaluate(async ({ep,data,marker})=>{
    const res=await fetch('/api/'+ep,{method:'POST',headers:{'Content-Type':'application/json',[marker]:'1'},
      body:JSON.stringify(data)})
    await res.arrayBuffer()
  },{ep,data:{fund,...params,asUser:c.id,asDuty:''},marker:c.marker}),status)
}
async function language(c,lang) {
  if (await c.p.locator('html').getAttribute('lang')!==lang) {
    await c.p.locator('.locale:visible').last().click()
    await c.p.locator('html[lang="'+lang+'"]').waitFor()
  }
}
async function login(who) {
  const p=await browser.newPage({viewport:desktop,locale:'zh-CN',timezoneId:'Asia/Shanghai',
    reducedMotion:'reduce',serviceWorkers:'block',acceptDownloads:true})
  const c=active={p,who,fin:p.locator('.fin-desk'),je:p.locator('.fh-basis'),nav:p.locator('nav')}
  p.setDefaultTimeout(8500)
  p.on('pageerror',e=>check(who+' 脚本错误',safe(e.message),''))
  p.on('console',m=>{if (/same key|unique .key.|duplicate key/i.test(m.text())) check(who+' 重复组件键',true,false)})
  p.on('response',r=>{
    if (!new URL(r.url()).pathname.startsWith('/api/')) return
    const ep=endpoint(r), status=r.status()
    report.http.push([phase,who,ep,status])
    if (status>=400 && !(status===401 && ep==='state' && !c.id) && c.denied!==ep)
      check(who+' 非预期响应 '+ep,status,200)
  })
  await p.context().route('**/*',route=>{
    const req=route.request(), u=new URL(req.url()), ep=endpoint(req)
    if (u.origin!==origin || !(u.pathname.startsWith('/api/') ? allowed.has(ep)
      : ['/','/ui.js','/ui.css','/favicon.ico'].includes(u.pathname))) {
      check(who+' 拦截非验收请求',u.origin===origin?u.pathname:'非回环地址','仅允许验收请求')
      return route.abort()
    }
    if (ep==='training') c.marker=Object.keys(req.headers()).find(k=>k.startsWith('x-') && req.headers()[k]==='1')
    if (['decision','post','basis_decide','close','financial_preview','basis_preview','basis_submit'].includes(ep)) {
      const d=req.postDataJSON()
      check(who+' '+ep+' 身份基金及岗位',[d.asUser===c.id,d.fund===(c.targetFund||fund),d.asDuty],[true,true,''])
    }
    return route.continue()
  })
  const [bundle]=await Promise.all([p.waitForResponse(r=>new URL(r.url()).pathname==='/ui.js'),p.goto(launch)])
  check(who+' 浏览器脚本匹配构建',sha(await bundle.body()),report.build['static/ui.js'],true)
  await p.locator('.ids button').first().waitFor()
  await language(c,'zh-CN')
  let s=await call(c,'state',()=>p.locator('.ids button').filter({hasText:people[who]}).click())
  c.id=s.id; c.funds=s.funds
  await p.locator('[aria-busy=false] .fundline .kicker').filter({hasText:people[who]}).waitFor()
  fund??=s.funds.find(x=>x.name===seed.fundName)?.id
  check(who+' 样例登录',!!fund && !!c.id && !!c.marker,true,true)
  if (s.fund!==fund) s=await call(c,'state',()=>p.locator('.fundline select').first().selectOption(fund))
  await p.locator('[aria-busy=false] .fundline .kicker').filter({hasText:people[who]}).waitFor()
  check(who+' 基金与基础角色',[s.fund===fund,s.role,s.scope],[true,who,'all'],true)
  return c
}
async function screen(c,name,target) {
  await target.evaluate(el=>el.scrollIntoView({block:'center',inline:'nearest',behavior:'instant'}))
  await c.p.evaluate(()=>new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(()=>done()))))
  const layout=await target.evaluate(el=>{
    const root=document.documentElement,r=el.getBoundingClientRect()
    return {lang:root.lang,width:root.clientWidth,scroll:root.scrollWidth,
      left:Math.round(r.left),right:Math.round(r.right),visible:!!r.width&&!!r.height}
  })
  const file=name+'-'+layout.lang+'-'+layout.width+'.png'
  report.screens.push({file,who:c.who,...layout})
  check(name+' 页面未横溢且控件在屏内',layout.width===layout.scroll && layout.left>=0 &&
    layout.right<=layout.width+1 && layout.visible)
  await c.p.screenshot({path:out('screens',file),animations:'disabled'})
}

// The original seed() only creates synthetic records. The fixture CLI belongs to a different suite.
function python(body,...args) {
  const code=String.raw`
import json,sys,sqlite3
from contextlib import closing
from pathlib import Path
repo=Path.cwd().resolve()
work=Path(sys.argv[1]).resolve(strict=True)
if work.parent!=repo/'.qa'/'fx-accept08' or not work.name.startswith('run-'):
    raise SystemExit('Unexpected FX acceptance folder')
sys.path.insert(0,str(repo/'tests'))
`+body
  try {
    return JSON.parse(execFileSync(py,['-B','-c','import sys;exec(sys.stdin.buffer.read().decode("utf8"))',work,...args],
      {...options,input:code,encoding:'utf8',timeout:60000,stdio:['pipe','pipe','pipe']}))
  } catch(e) {throw Error('Python '+safe(e.stderr?.trim().split(/\r?\n/).at(-1)||e.code))}
}
function seedDemo() {
  return python(String.raw`
from onboarding_fixture08 import seed
print(json.dumps(seed(work)))
`)
}
function auditDb() {
  return python(String.raw`
file=work/'demo'/'training.sqlite'
assert file.is_file() and file.resolve().is_relative_to(work)
with closing(sqlite3.connect(file.as_uri()+'?mode=ro',uri=True)) as db:
    f=db.execute("select id from funds where name=?",('示例成长二期',)).fetchone()[0]
    def query(sql):return db.execute(sql,(f,)).fetchall()
    result=dict(
      checks=db.execute('pragma integrity_check').fetchall(),fk=db.execute('pragma foreign_key_check').fetchall(),
      certificates=query("""select c.number,c.day,d.accepted,c.maker!=d.reviewer,d.note,
          json_extract(c.payload,'$.noEntry'),json_array_length(c.payload,'$.lines'),
          json_extract(c.payload,'$.basis.rows[0].rate')
          from fx_certificates c left join fx_decisions d on d.certificate=c.id
          where c.fund=? order by c.rowid"""),
      manual=query("""select a.number,a.status,p.seq,p.day,json_extract(a.payload,'$.amount'),
          a.creator!=a.reviewer,a.reviewer=p.actor from actions a left join postings p on p.item=a.id
          where a.fund=? and a.kind='manual' order by a.rowid"""),
      other=db.execute('select count(*) from fx_certificates where fund!=?',(f,)).fetchone()[0],
      periods=query('select cutoff from periods where fund=? order by cutoff'),
      log=query("""select a.action,g.role,a.ref from audit a join grants g on a.actor=g.user and a.fund=g.fund
                   where a.fund=? and a.action like '%无汇差%' order by a.seq"""))
    print(json.dumps(result))
`)
}
function readXlsx(name) {
  return python(String.raw`
from openpyxl import load_workbook
p=work/'downloads'/sys.argv[2]
assert p.is_file() and p.resolve().parent==work/'downloads'
with closing(load_workbook(p,read_only=True,data_only=True)) as w:
    summary=dict(list(w['Summary'].values)[:7])
    print(json.dumps(dict(sheets=w.sheetnames,summary=summary,rows=list(w['Cash flows'].values)),default=str))
`,name)
}
const ZERO=['FX08-NO-1','FX08-NO-2']
const src=['QA_FX08_SOURCE_A','QA_FX08_SOURCE_B']
const reason='QA_FX08_RETURN_CHECK_RATE'
const cashDay=mo=>mo===jan?end:febEnd
const fxParams=mo=>({book:seed.book,day:cashDay(mo),kind:'fx'})
const getFx=(c,mo=jan)=>api(c,'basis_state',fxParams(mo))
const gl=(c,month=jan)=>api(c,'ledger',{month,precheck:true})
const closeBody=s=>({month:s.month,signature:s.signature,precheck:s.precheck,acceptWarnings:true})
const decide=(record,accept=true,note='')=>({id:record.id,signature:record.signature,accept,note})
const panel=(c,no)=>c.je.locator('details.basis-import').filter({hasText:no})
const atTable=loc=>loc.locator('tbody tr').evaluateAll(rows=>rows.map(row=>Array.from(row.cells,x=>x.innerText.trim().replace(/\s+/g,' '))))
const idle=c=>c.p.locator('[aria-busy=false] .fundline .kicker').waitFor()
async function cross(c,ep,fields,target,status) {
  c.targetFund=target
  try { return await api(c,ep,{...fields,fund:target},status) }
  finally { c.targetFund=null }
}
async function ledgerPage(c,month) {
  active=c
  await language(c,'zh-CN')
  await idle(c)
  if (await button(c.nav,'总账').getAttribute('aria-current')==='page') await button(c.nav,'工作台').click()
  let data=await call(c,'ledger',()=>button(c.nav,'总账').click())
  const picker=c.p.locator('.linehead input[type=month]')
  if (await picker.inputValue()!==month) data=await call(c,'ledger',()=>picker.fill(month))
  await c.p.getByRole('button',{name:/^多币种核算\s*JE 0092$/}).waitFor()
  check(c.who+' 总账期间与基金',[data.month,data.fund===fund],[month,true],true)
  return data
}
async function openBasis(c,month=jan,isOpening=false) {
  await ledgerPage(c,month)
  const book=await call(c,'je_overview',()=>c.p.getByRole('button',{name:/^多币种核算\s*JE 0092$/}).click())
  check(c.who+' JE 主体',book.books.map(x=>x.id),[seed.book],true)
  const title=c.je.locator('.basis-title').filter({hasText:'Onboard 08'})
  const s=await call(c,'basis_state',()=>title.click())
  await c.je.locator('.basis-overview').waitFor()
  if (isOpening) return s
  const state=await call(c,'basis_state',()=>button(c.je,'期末外币重估').click())
  await c.je.locator('.basis-overview').waitFor()
  check(c.who+' 期末重估日期',[state.day,state.book,state.kind],[cashDay(month),seed.book,'fx'],true)
  return state
}

async function prepare(m,kind,index=0) {
  const opening=kind==='opening', zero=kind==='zero', period=kind==='fx'?feb:jan
  const number=opening?'FX08-OPEN':zero?ZERO[index]:'FX08-FEB'
  const source=opening?'Synthetic TB FX08':zero?src[index]:'QA_FX08_FEB_RATE'
  const s=await openBasis(m,period,opening)
  check(number+' 可取数',s.issues,[],true)
  const editor=m.je.locator('fieldset')
  if (opening) {
    check('已核对合成 TB',[s.day,s.rows.map(x=>[x.code,x.usd])],[day,[['100',1000],['300',-1000]]],true)
    for(const [code,account,usd,cny] of [['100','银行存款','10.00','70.00'],['300','期初权益','-10.00','-70.00']]) {
      const row=editor.locator('tr').filter({has:m.p.locator('select[aria-label$=" '+code+' #1"]')})
      await row.locator('select').selectOption(account)
      await row.locator('.basis-ccy').fill('USD')
      for(const [i,value] of [usd,usd,cny].entries()) await row.locator('.basis-number').nth(i).fill(value)
    }
  } else {
    check(number+' 现金强制重估及历史余额',s.rows.map(x=>[x.account,x.currency,x.native,x.usd,x.cny,x.mandatory]),
      [['银行存款','USD',1000,1000,7000,true]],true)
    if(zero && index) {
      check('经办回读退回原因',s.certificates.map(x=>[x.number,x.status,x.note]),[[ZERO[0],'returned',reason]])
      const previous=panel(m,ZERO[0])
      await previous.locator('summary').click()
      check('重制时原退回记录可见且不能自审',[(await previous.innerText()).includes(reason),await previous.locator('button').count()],[true,0])
    }
    await editor.locator('.basis-rates input').fill(zero?'7.0000':'7.2')
  }
  const fields=editor.locator('.basis-source input')
  await fields.nth(0).fill(number)
  await fields.nth(1).fill(source)
  const {r:trialResponse,data:v}=await response(m,'basis_preview',()=>button(editor,'试算分录').click())
  const draft=trialResponse.request().postDataJSON()
  check(number+' 试算快照与日期',[v.basis.source,v.basis.number,v.day,v.basis.signature===s.signature],
    [source,number,opening?day:cashDay(period),true])
  const preview=editor.locator('.basis-preview')
  await preview.waitFor()
  if(zero) {
    check(number+' 明确无汇差，无凭证',[v.noEntry,v.amount,v.lines,draft.confirmNoChange,draft.rows[0].rate],
      [true,0,[],true,'7.0000'],true)
    check('中文零汇差提示',(await preview.innerText()).includes('无汇差 · 本次不生成凭证'))
    await screen(m,'zero-'+index,preview)
    await m.p.setViewportSize(phone)
    await language(m,'en')
    check('无汇差切换英文保留试算和原值',[await preview.locator('h3').innerText(),
      await fields.nth(1).inputValue(),await editor.locator('.basis-rates input').inputValue()],
      ['No FX difference · No journal',source,'7.0000'])
    await screen(m,'zero-submit-'+index,button(editor,'Submit for review'))
    if (!index) {
      await api(m,'basis_preview',{...draft,confirmNoChange:false},409)
      await api(m,'basis_submit',{...draft,rows:[{...draft.rows[0],rate:'7.01'}],previewSignature:v.signature},409)
    }
  } else {
    const exp=opening?[['银行存款','D',1000,1000,7000],['期初权益','C',1000,1000,7000]]:
      [['银行存款','D',0,0,200],['汇兑损益','C',0,0,200]]
    check(number+' 借贷及三币金额（分）',v.lines.map(l=>[l.account,l.dr_cr,l.native_cents,l.usd_cents,l.amount_cents]),exp,true)
    check(number+' 试算分录单边金额',[!!v.noEntry,v.amount],[false,opening?7000:200])
    if (!opening) {
      const l=v.lines[0]
      check('二月原币、历史、目标与汇率',[l.balance,l.prior,l.target,l.rate],[1000,7000,7200,'7.2'])
    }
    await screen(m,number+'-preview',preview)
  }
  const [{r,data}]=await Promise.all([
    response(m,'basis_submit',()=>button(editor,zero?'Submit for review':'确认送审').click()),
    call(m,'state',()=>{}),call(m,'ledger',()=>{})])
  const params=r.request().postDataJSON()
  check(number+' 送审批次匹配试算',isDeepStrictEqual(params,{...draft,previewSignature:v.signature}))
  check(number+' 待审类型',[data.status,!!data.noEntry],['pending',zero],true)
  if(zero) {
    check('送审后提示仅签核不制证',(await m.je.innerText()).includes('No journal will be created'))
    await api(m,'basis_submit',params,409)
  }
  return {item:data,params,draft}
}
async function postJournal(r,item,month) {
  active=r
  await language(r,'zh-CN')
  await r.p.setViewportSize(desktop)
  await button(r.nav,'复核中心').click()
  const state=await call(r,'state',()=>button(r.p,'刷新数据').click())
  const pending=state.items.find(x=>x.id===item.id)
  check('复核人看到独立待审凭证',[pending?.status,pending?.author],['pending',people.prepare])
  const row=r.p.locator('tr').filter({has:r.p.getByText(item.number,{exact:true})})
  await button(row,'复核').click()
  const dlg=r.p.getByRole('dialog')
  check('复核抽屉依据和签名匹配',(await dlg.innerText()).includes(item.payload.basis.source) && (await dlg.innerText()).includes(item.payload.basis.signature))
  await screen(r,item.number+'-review',dlg)
  await button(dlg,'通过复核').click()
  await dlg.locator('form.action input[type=checkbox]').check()
  const [approved]=await Promise.all([call(r,'decision',()=>dlg.locator('form.action button[type=submit]').click()),
    call(r,'state',()=>{})])
  await dlg.waitFor({state:'detached'})
  check('独立核准后仍未过账',[approved.status,approved.reviewer===r.id,approved.version,(await gl(r,month)).postedCount],
    ['approved',true,2,month===jan?0:1])
  await ledgerPage(r,month)
  await button(row,'核对过账').click()
  if (month===feb) await r.p.setViewportSize(phone)
  await dlg.locator('label.tick input').check()
  await screen(r,item.number+'-post',button(dlg,'确认过账'))
  const [posted]=await Promise.all([call(r,'post',()=>button(dlg,'确认过账').click()),call(r,'state',()=>{})])
  await dlg.waitFor({state:'detached'})
  check('过账序号',posted.seq,month===jan?1:2)
  await api(r,'post',{id:item.id,version:2},409)
}

function logLedger(label,s) {
  const accounts=Object.fromEntries(s.accounts.map(a=>[a.name,[a.opening,a.debit,a.credit,a.closing]]))
  report.ledger.push({label,month:s.month,cutoff:s.cutoff,posted:s.postedCount,entries:s.entries.length,
    debit:s.debit,credit:s.credit,accounts,hardStops:s.hardStops,warnings:s.warnings})
  return accounts
}
async function blocked(r,label,month=jan,ui=false) {
  const pre=ui?await ledgerPage(r,month):await gl(r,month)
  const accounts=logLedger(label,pre)
  check(label+' 已过账仅期初，无本月收支',[pre.postedCount,pre.entries.length,pre.debit,pre.credit,pre.blocked,
    pre.cutoff,accounts['银行存款']],[1,0,0,0,[],month===jan?'':end,[7000,0,0,7000]])
  check(label+' 月末 FX 强阻断',pre.hardStops?.some(x=>x.includes('FX') && x.includes(cashDay(month)))===true)
  if (ui) {
    const dlg=r.p.getByRole('dialog')
    await button(r.p,'锁定账期').click()
    await dlg.waitFor()
    check(label+' 中文有 FX 原因，无确认入口',[(await dlg.innerText()).includes('期末外币重估'),
      await dlg.locator('form input[type=checkbox],form button.ink').count()],[true,0])
    await screen(r,label+'-close',dlg)
    await r.p.setViewportSize(phone)
    await language(r,'en')
    const msg=await dlg.innerText()
    check(label+' 英文阻止锁期且显示 FX 原因',[msg.includes('FX review required'),msg.includes('Closing blocked'),
      await dlg.locator('form input[type=checkbox],form button.ink').count()],[true,true,0])
    if (pre.hardStops?.every(x=>x.includes('FX')) && msg.includes('Reconcile each project, LP and GP')) {
      report.observations??=[]
      report.observations.push({label,issue:'仅 FX 阻断，确认框底部仍指向项目及 LP、GP 核对'})
    }
    await screen(r,label+'-close',dlg)
    await r.p.keyboard.press('Escape')
    await dlg.waitFor({state:'detached'})
    await language(r,'zh-CN')
  }
  const denied=await api(r,'close',closeBody(pre),409)
  check(label+' 接受全部警告仍因 FX 拒绝',/FX review required|外币重估/.test(denied.error))
  const next=await gl(r,month)
  check(label+' 失败不改截止日、账务和预检',[next.cutoff===pre.cutoff,next.signature===pre.signature,next.precheck===pre.precheck],[true,true,true])
  return pre
}
async function lockJanuary(r,initial) {
  await r.p.setViewportSize(phone)
  const s=await ledgerPage(r,jan)
  logLedger('一月无汇差核准',s)
  check('核准后预检更新且无新增凭证',[s.signature===initial.signature,!!s.precheck && s.precheck!==initial.precheck,
    s.hardStops,s.entries.length,s.postedCount],[true,true,[],0,1])
  const expired=await api(r,'close',closeBody(initial),409)
  check('旧预检摘要已失效',/Review changed|关账检查/.test(expired.error))
  const dlg=r.p.getByRole('dialog')
  await button(r.p,'锁定账期').click()
  await dlg.getByRole('checkbox').check()
  await screen(r,'jan-approved-close',button(dlg,'确认锁账'))
  const [closed]=await Promise.all([call(r,'close',()=>button(dlg,'确认锁账').click()),call(r,'state',()=>{})])
  await dlg.waitFor({state:'detached'})
  check('一月锁期成功无新增凭证',[closed.month,closed.postedCount,closed.entries.length,(await gl(r)).cutoff],[jan,1,0,end])
  await api(r,'close',closeBody(s),409)
}
async function wrongRoles(m,r,read,ir,trial) {
  const {item,params}=trial
  for(const actor of [m,read,ir]) await api(actor,'basis_decide',decide(item),403)
  for(const actor of [r,read,ir]) await api(actor,'basis_submit',params,403)
  await api(r,'basis_decide',{...decide(item),signature:'expired'},409)
  await api(r,'basis_decide',decide(item,false,''),422)
  const harbor=r.funds.find(x=>x.name==='Harbor I')
  const deniedFund=r.funds.find(x=>x.name==='示例创投一期')
  check('复核另一基金有岗、查询和 IR 对第三基金无权',
    [harbor?.role,!!deniedFund,read.funds.some(x=>x.id===deniedFund.id),ir.funds.some(x=>x.id===deniedFund.id)],
    ['review',true,false,false],true)
  await cross(r,'basis_decide',decide(item),harbor.id,404)
  await cross(m,'basis_submit',params,harbor.id,404)
  await cross(read,'basis_state',fxParams(jan),deniedFund.id,403)
  await cross(ir,'basis_decide',decide(item),deniedFund.id,403)
  await api(ir,'basis_state',fxParams(jan),403)
  await api(ir,'financials',{month:jan},403)
  await api(ir,'ledger',{month:jan},403)
  await api(read,'basis_excel',{...fxParams(jan),signature:params.signature},403)
  check('跨基金和无效请求未改变待审状态',(await getFx(r)).certificates.map(x=>[x.number,x.status,x.note]),[[ZERO[0],'pending',null]])
}
function noEvidence(stage,view,body,marked) {
  const paths=[]
  function find(v,where) {
    if (v && typeof v==='object') for (const [key,val] of Object.entries(v)) find(val,where+'.'+key)
    else if(typeof v==='string' && marked.some(x=>x && v.includes(x))) paths.push(where)
  }
  find(body,view)
  const fields=(body.fxReviews||[]).map(x=>Object.keys(x).sort())
  const exposed=(body.fxReviews||[]).map(x=>({kind:x.kind,hasSignature:!!x.signature,hasVersion:!!x.version}))
  report.visibility.push({stage,view,paths,fields,exposed})
  check(stage+' 查询岗不返回签核依据、意见和签名 '+view,paths,[])
  if(view==='financials') {
    const restricted=fields.flatMap(keys=>keys.filter(k=>['signature','version','basis','source','note','evidence','payload'].includes(k)))
    check(stage+' 查询岗 fxReviews 不含签核证据字段',restricted,[])
  }
}
async function postedAccess(read,r,item) {
  const params={month:feb,span:'itd',language:'zh'}
  const statement=await api(r,'financials',params)
  const rows=statement.fxReviews||[]
  check('二月复核岗财报和已过账重估凭证签名匹配',[rows.length,rows[0]?.kind,
    !!item.payload.signature && rows[0]?.signature===item.payload.signature],[1,'fx',true])
  const marked=[item.payload.basis.source,item.payload.signature,item.payload.basis.signature]
  const views={basis_state:await getFx(read,feb),state:await api(read,'state'),ledger:await gl(read,feb),
    financials:await api(read,'financials',params)}
  for (const [view,body] of Object.entries(views)) noEvidence('posted',view,body,marked)
  const readItem=views.state.items.find(x=>x.id===item.id)
  report.postedComparison={
    stateMatchesTrial:!!item.payload.signature && readItem?.payload?.signature===item.payload.signature,
    financialsMatchesTrial:!!item.payload.signature && views.financials.fxReviews?.[0]?.signature===item.payload.signature,
    financialsMatchesBalanceVersion:!!rows[0]?.version && views.financials.fxReviews?.[0]?.version===rows[0]?.version,
    stateHasBasis:!!readItem?.payload?.basis
  }
  check('二月查询岗仍可查看承接、实际收支、汇率影响、余额净变化、期末',
    ['openingTransfer','netFlows','fxEffect','change','closing'].map(k=>views.financials.cash[k]),[7000,0,200,7200,7200])
}
async function limited(read,ir,stage,certificates) {
  const fx=await openBasis(read)
  check(stage+' 查询岗仅汇总',[fx.rows,fx.holdings,fx.accounts,!!fx.certificates,!!fx.signature,
    await read.je.locator('table,fieldset,details,.basis-overview button').count()],[[],[],[],false,false,0])
  check('IR 无总账入口',await button(ir.nav,'总账').count(),0)
  await read.p.setViewportSize(phone)
  await screen(read,stage+'-query',read.je.locator('.basis-overview'))
  const views={basis_state:fx,state:await api(read,'state'),ledger:await gl(read),
    financials:await api(read,'financials',{month:jan,span:'itd',language:'en'})}
  const marked=[...src,reason,...certificates.flatMap(x=>[x.signature,x.basis.signature])]
  for (const [view,body] of Object.entries(views)) noEvidence(stage,view,body,marked)
  await api(read,'financial_preview',{month:jan,format:'xlsx',signature:views.financials.signature},403)
}

async function decideUI(r,trial,index) {
  const accept=index===1, number=ZERO[index]
  await r.p.setViewportSize(index?desktop:phone)
  const current=await openBasis(r)
  const cert=current.certificates.find(x=>x.number===number)
  check('复核人收到原试算、签名与四位汇率',
    [cert?.status,cert?.current,cert?.signature===trial.item.signature,cert?.basis.source,cert?.basis.rows[0].rate,
      cert?.author,cert?.maker!==r.id],['pending',true,true,src[index],'7.0000',people.prepare,true],true)
  const box=panel(r,number)
  await box.locator('table').waitFor()
  check('零汇差待审明细',await atTable(box),[['100 · 银行存款','USD 10.00','70.00','7.0000','0.00']])
  check('原件依据和不制证提示',(await box.innerText()).includes(src[index]) && (await box.innerText()).includes('不生成凭证'))
  await screen(r,'review-'+index,box.locator('summary'))
  await r.p.setViewportSize(phone)
  const last=box.locator('tbody tr td').last()
  await screen(r,'review-last-'+index,last)
  check('窄屏可读汇差列',await last.evaluate(el=>{
    const x=el.getBoundingClientRect(),clip=el.closest('.table').getBoundingClientRect()
    return x.left>=clip.left-1 && x.right<=clip.right+1 && el.innerText==='0.00'
  }))
  if (!accept) {
    await button(box,'退回').click()
    check('未填理由前不可退回',await button(box,'确认退回').isDisabled())
    await box.locator('input').fill(reason)
    await language(r,'en')
    check('退回理由切换英文不丢失',await box.locator('input').inputValue(),reason)
  } else {
    await language(r,'en')
    check('英文核准数据和无凭证提示',[(await box.innerText()).includes('without a journal'),
      (await box.innerText()).includes('Bank deposits'),(await box.locator('summary').innerText()).includes('In review')],[true,true,true])
    await button(box,'Approve no adjustment').click()
    check('核准须确认核对项目',(await box.innerText()).includes('I checked currencies, rates, balances and exclusions'))
  }
  const confirm=button(box,accept?'Confirm approval':'Confirm return')
  await screen(r,'decide-'+index,confirm)
  const [{data:decision,r:result},refreshed]=await Promise.all([
    response(r,'basis_decide',()=>confirm.click()),call(r,'basis_state',()=>{}),call(r,'state',()=>{}),call(r,'ledger',()=>{})])
  const status=accept?'approved':'returned', note=accept?'':reason
  const args=decide(trial.item,accept,note)
  check('复核决定绑定原签名、决定和意见',isDeepStrictEqual(result.request().postDataJSON(),
    {...args,asUser:r.id,asDuty:'',fund}))
  const row=refreshed.certificates.find(x=>x.id===trial.item.id)
  check('独立复核结果',[decision.status,decision.noEntry,row.checker,row.status,row.note,row.current],
    [status,true,people.review,status,note,true])
  report.conclusions.push({number,status:row.status,author:row.author,checker:row.checker,
    day:row.day,rate:row.basis.rows[0].rate,note:row.note})
  await api(r,'basis_decide',args,409)
  await api(r,'basis_decide',decide(trial.item,!accept,'late change'),409)
  const final=await getFx(r)
  check('重复决定不改历史',final.certificates.map(x=>[x.number,x.status]),
    accept?[[ZERO[1],'approved'],[ZERO[0],'returned']]:[[ZERO[0],'returned']])
  await screen(r,'result-'+index,panel(r,number).locator('summary'))
  return final.certificates
}
function cashCheck(name,s,itd) {
  const b=s.cash
  const keys=['opening','openingTransfer','netFlows','fxEffect','change','closing','diff']
  const expected=itd?[0,7000,0,200,7200,7200,0]:[7000,0,0,200,200,7200,0]
  const bridge=(b.bridge||[]).map(x=>[x.kind,x.seq,x.day,x.number,x.amount])
  report.reports.push({name,span:s.span,language:s.language,start:s.start,end:s.end,cash:b,blockers:s.blockers})
  check(name+' 现金余额与各调节项（分）',keys.map(k=>b[k]),expected)
  check(name+' 期间、净变动勾稽和无实收付',[s.start,s.end,b.details,b.groups,
    b.change===b.netFlows+b.fxEffect+b.openingTransfer,b.opening+b.change===b.closing],
    [itd?day:'2026-02-01',febEnd,[],{},true,true])
  const rows=[['opening',1,day,'FX08-OPEN',7000],['fx',2,febEnd,'FX08-FEB',200]]
  check(name+' 调节明细与凭证',bridge,itd?rows:rows.slice(1))
  check(name+' 二月已重估无 FX 缺项',s.blockers.filter(x=>/FX review required|期末外币重估/.test(x)),[])
}
async function verifyFeb(m,r) {
  const s=await gl(r,feb)
  const accounts=logLedger('二月过账',s)
  check('二月凭证数与借贷',[s.postedCount,s.entries.map(x=>x.source),s.debit,s.credit,s.hardStops,s.cutoff],
    [2,['FX08-FEB'],200,200,[],end])
  check('二月总账试算（分）',accounts,{'银行存款':[7000,200,0,7200],'期初权益':[-7000,0,0,-7000],'汇兑损益':[0,0,200,-200]})
  const next=await api(m,'basis_state',{book:seed.book,kind:'fx',day:'2026-03-31'})
  check('重估后原币不变',next.rows.map(x=>[x.currency,x.native,x.usd,x.cny]),[['USD',1000,1000,7200]])
  await r.p.setViewportSize(desktop)
  await ledgerPage(r,feb)
  const table=r.p.locator('table').filter({hasText:'期末余额'})
  check('二月总账页面三行', (await atTable(table)).sort(),
    [['银行存款','70.00','2.00','0.00','72.00'],['期初权益','-70.00','0.00','0.00','-70.00'],
      ['汇兑损益','0.00','0.00','2.00','-2.00']].sort())
  await screen(r,'gl-feb',table)
}

async function captureProblem(err) {
  const message=safe(err.message)
  report.failures.push({phase,message})
  console.error('BLOCK',phase,message)
  if (active?.p && !active.p.isClosed()) {
    await active.p.screenshot({path:out('screens','failed-'+report.failures.length+'.png'),timeout:3000}).catch(()=>{})
  }
  save()
}
async function independent(label,fn) {
  step(label)
  try { await fn() } catch(e) { await captureProblem(e) }
}
function databaseAssertions() {
  const db=report.database=auditDb()
  check('SQLite 完整性与外键',[db.checks,db.fk],[[['ok']],[]])
  check('数据库两份独立签核均无分录',db.certificates,[
    [ZERO[0],end,0,1,reason,1,0,'7.0000'],[ZERO[1],end,1,1,'',1,0,'7.0000']])
  check('无跨基金签核记录',db.other,0)
  check('仅一月完成锁期',db.periods,[[end]])
  check('仅期初和二月汇差两笔凭证，复核人独立过账',db.manual,
    [['FX08-OPEN','approved',1,day,7000,1,1],['FX08-FEB','approved',2,febEnd,200,1,1]])
  check('签核审计无重复成功事件',db.log,[
    ['提交无汇差核对','prepare',ZERO[0]],['退回无汇差核对','review',ZERO[0]],
    ['提交无汇差核对','prepare',ZERO[1]],['核准无汇差核对','review',ZERO[1]]])
}
async function main() {
  console.log(work)
  report.buildModified=fs.statSync(app('static/ui.js')).mtime.toISOString()
  report.fixtureSha=sha(fs.readFileSync(path.join(__dirname,'onboarding_fixture08.py')))
  report.testSha=sha(fs.readFileSync(__filename))
  seed=report.seed=seedDemo()
  await start('demo')
  const m=await login('prepare'),r=await login('review'),read=await login('read'),ir=await login('ir')
  check('四个独立样例登录',new Set([m.id,r.id,read.id,ir.id]).size,4,true)
  step('FX01 期初和一月锁期阻断')
  const opening=await prepare(m,'opening')
  await postJournal(r,opening.item,jan)
  const initial=await blocked(r,'jan-missing',jan,true)
  step('FX02 无汇差首次送审')
  const first=await prepare(m,'zero',0)
  await blocked(r,'jan-pending')
  await independent('FX03 自审、跨基金、权限和重放',()=>wrongRoles(m,r,read,ir,first))
  const current=await getFx(r)
  await independent('FX03 查询岗待审隔离',()=>limited(read,ir,'pending',current.certificates))
  step('FX02 退回和换号重制')
  await decideUI(r,first,0)
  await blocked(r,'jan-returned')
  await api(m,'basis_submit',first.params,409)
  const second=await prepare(m,'zero',1)
  await blocked(r,'jan-remade')
  const certs=await decideUI(r,second,1)
  await api(m,'basis_submit',second.params,409)
  await independent('FX03 查询岗核准后隔离',()=>limited(read,ir,'approved',certs))
  step('FX04 一月核准后锁期')
  const janFin=await api(r,'financials',{month:jan,span:'month',language:'en'})
  check('一月核准结论对应签名及零流量',[janFin.fxReviews?.[0]?.kind,janFin.fxReviews?.[0]?.signature===second.item.signature,
    janFin.cash.opening,janFin.cash.change,janFin.cash.closing,janFin.cash.details],['noChange',true,7000,0,7000,[]])
  await lockJanuary(r,initial)
  await api(m,'basis_submit',second.params,409)
  step('FX05 二月新阻断及非零重估')
  await blocked(r,'feb-missing',feb,true)
  const adjustment=await prepare(m,'fx')
  await postJournal(r,adjustment.item,feb)
  await independent('FX05 二月总账和次月原币',()=>verifyFeb(m,r))
  await independent('FX03 二月已过账查询隔离',()=>postedAccess(read,r,adjustment.item))
  for(const lang of ['zh','en']) {
    await independent('FX06 财报页面和底稿 '+lang,()=>statements(m,lang))
  }
  await stop()
  await independent('FX07 只读回查签核、审计和过账',databaseAssertions)
}

const captions={
  zh:['期初','承接期初余额','实际收支净额','汇率变动影响','余额净变动','期末','勾稽差额'],
  en:['Opening cash','Opening balances transferred','Net cash flows','Exchange rate effect','Change in balance','Closing cash','Difference']
}
async function showCash(c,s,lang,itd) {
  const en=lang==='en',name=(itd?'itd':'feb')+'-'+lang
  const view=c.fin.locator('.fin-preview')
  cashCheck(name,s,itd)
  await button(view.locator('.tabs'),en?'Cash flows':'现金收支').click()
  const tables=view.locator('.je-scroll table')
  await tables.nth(2).waitFor()
  const figures=itd?[0,70,0,2,72,72,0]:[70,0,0,2,2,72,0]
  const rows=await atTable(tables.first())
  check(name+' 现金收支七项分列',rows,captions[lang].map((x,i)=>[x,figures[i].toFixed(2)]))
  const bridge=await atTable(tables.nth(1))
  const expected=[[en?'Opening transfer':'承接期初',day,'JE-000001','70.00'],
    [en?'FX effect':'汇率影响',febEnd,'JE-000002','2.00']]
  check(name+' 调节项不列真实收付',[bridge,await atTable(tables.nth(2))],[itd?expected:expected.slice(1),[]])
  report.reports.at(-1).display={rows,bridge}
  await screen(c,name+'-totals',tables.first().locator('tbody tr').nth(3).locator('td').last())
  const last=tables.nth(1).locator('tbody tr').last().locator('td').last()
  await screen(c,name+'-bridge',last)
  check(name+' 调节表读到汇率金额',await last.innerText(),'2.00')
}
function verifyExcel(name,s,lang,itd) {
  const paper=readXlsx(name),en=lang==='en'
  const grid=paper.rows
  const labels=en?['Opening','Opening balances transferred','Net cash flows','Exchange rate effect','Change in balance','Closing','Difference']:
    ['期初','承接期初余额','实际收支净额','汇率变动影响','余额净变动','期末','差额']
  const amounts=itd?[0,70,0,2,72,72,0]:[70,0,0,2,2,72,0]
  const sum=paper.summary
  check(name+' 现金流工作表与快照证据',[paper.sheets.includes('Cash flows'),sum[en?'Period':'期间'],
    sum[en?'Currency':'币种'],sum[en?'Snapshot SHA-256':'取数指纹']===s.signature],[true,(itd?day:'2026-02-01')+' — '+febEnd,'CNY',true])
  check(name+' Excel 七行数值及标题',grid.slice(1,8).map(row=>row.slice(0,2)),labels.map((label,i)=>[label,amounts[i]]))
  const adjustments=[[en?'Brought forward':'承接期初',70,'JE-000001',day],[en?'FX effect':'汇率影响',2,'JE-000002',febEnd]]
  check(name+' Excel 无实际收付明细，逐笔核对调节',[grid.length,grid[8]?.[0],grid.slice(9)],
    [itd?11:10,en?'Reconciliation only':'调节项明细（不计入收支）',itd?adjustments:adjustments.slice(1)])
  check(name+' Excel 与页面金额逐行一致',grid.slice(1,8).map(row=>row[1]),report.reports.at(-1).display.rows.map(row=>Number(row[1])))
  report.downloads.push({name,language:lang,span:s.span,rows:grid,sha256:sha(fs.readFileSync(out('downloads',name)))})
}
async function statements(c,lang) {
  await c.p.setViewportSize(lang==='en'?phone:desktop)
  await ledgerPage(c,feb)
  if(lang==='en')await language(c,'en')
  const initial=await call(c,'financials',()=>c.fin.locator('.je-title').click())
  const selectors=c.fin.locator('.je-filter select')
  const refresh=button(c.fin,lang==='en'?'Refresh figures':'重新取数')
  let monthly=initial
  if (monthly.language!==lang) {
    await selectors.nth(1).selectOption(lang)
    monthly=await call(c,'financials',()=>refresh.click())
  }
  check('二月输出范围和语言',[monthly.span,monthly.language],['month',lang])
  await showCash(c,monthly,lang,false)
  try { await downloadCash(c,monthly,lang,false) } catch(e) { await captureProblem(e) }
  await selectors.first().selectOption('itd')
  const itd=await call(c,'financials',()=>refresh.click())
  check('财报输出范围和语言',[itd.span,itd.language],['itd',lang])
  await showCash(c,itd,lang,true)
  if(lang==='zh') {
    await c.p.setViewportSize(phone)
    await screen(c,'itd-mobile',c.fin.locator('.fin-preview .je-scroll table').first().locator('tbody tr').nth(2).locator('td').last())
  }
  await downloadCash(c,itd,lang,true)
}
async function downloadCash(c,statement,lang,itd) {
  const target=button(c.fin,lang==='en'?'Draft XLSX':'草稿 XLSX')
  const [download,{r}]=await Promise.all([c.p.waitForEvent('download'),response(c,'financial_preview',()=>target.click())])
  check('Excel 下载绑定页面快照',[r.request().postDataJSON().signature===statement.signature,download.suggestedFilename()],
    [true,'FundHarbor-DRAFT-2026-02.xlsx'])
  const name=(itd?'FX08-ITD-':'FX08-FEB-')+lang+'.xlsx'
  await download.saveAs(out('downloads',name))
  verifyExcel(name,statement,lang,itd)
}

main().catch(captureProblem).finally(async()=>{
  if (server || browser) await stop()
  for (const span of ['itd','month']) {
    check(span+' 两种输出语言均已读回',report.downloads.filter(d=>d.span===span).map(d=>d.language),['zh','en'])
  }
  check('实测期间程序文件未变',isDeepStrictEqual(fingerprint(),report.build))
  check('初始化脚本未改动',report.fixtureSha===sha(fs.readFileSync(path.join(__dirname,'onboarding_fixture08.py'))))
  report.end=new Date().toISOString()
  report.passed=report.failures.length===0
  save()
  console.log('checks',report.checks.length,'failures',report.failures.length,'downloads',report.downloads.length)
  if (!report.passed) process.exitCode=1
})
