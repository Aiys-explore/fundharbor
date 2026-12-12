// node tests/security_ui08.cjs [解压后的程序根目录]，始终从独立仓库根目录运行。
'use strict'
const fs = require('node:fs')
const path = require('node:path')
const {spawn, execFileSync} = require('node:child_process')
const {createHash} = require('node:crypto')
const {createInterface} = require('node:readline')
const {once} = require('node:events')
const {isDeepStrictEqual:equal} = require('node:util')
const repo = path.resolve(__dirname, '..')
if (process.cwd() !== repo || process.argv.length > 3) throw Error('Run from chengxu: node tests/security_ui08.cjs [program root]')
const root = fs.realpathSync.native(path.resolve(process.argv[2] || repo))
const py = path.join(root,'runtime','python.exe')
const file = name => path.join(root,'app',name)
const sha = buf => createHash('sha256').update(buf).digest('hex')
function fingerprints() {
  const paths = ['static/ui.js','static/ui.css','static/index.html','schema.sql','engines/je_guard.py',
    'engines/je92/engine.js','engines/je92/desk.js',...fs.readdirSync(file('')).filter(f=>f.endsWith('.py'))]
  const entries = paths.map(f=>['app/'+f,file(f)])
  entries.push(['je-lock.json',path.join(root,'je-lock.json')])
  for (const f of ['runtime/je-node.exe','app/engines/je92/engine.js','app/engines/je92/desk.js'])
    entries.push(['fixture/'+f,path.join(repo,f)])
  for (const f of ['test_je_sequences08.py','test_je_workflow07.py','test_http.py','je_audit08.cjs','security_ui08.cjs'])
    entries.push(['tests/'+f,path.join(__dirname,f)])
  return Object.fromEntries(entries.map(([name,p])=>[name,sha(fs.readFileSync(p))]))
}
const report={root,start:new Date().toISOString(),build:fingerprints(),checks:[],failures:[],http:[],denials:[],
  screens:[],downloads:[],balances:[],scenarios:[],statements:[]}
const base=path.join(repo,'.qa','security-browser08')
for (const dir of [path.dirname(base),base]) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir)
  if (fs.realpathSync.native(dir)!==dir) throw Error('验收目录不可重定向')
}
const run=fs.mkdtempSync(path.join(base,'run-'))
const out=(...args)=>path.join(run,...args)
for(const dir of ['temp','screens','downloads','data']) fs.mkdirSync(out(dir))
Object.assign(process.env,{TEMP:out('temp'),TMP:out('temp'),TMPDIR:out('temp'),NO_PROXY:'127.0.0.1',
  CHROME_LOG_FILE:out('temp','chrome.log'),PYTHONDONTWRITEBYTECODE:'1'})
const {chromium}=require(require.resolve('playwright',{paths:[__dirname,
  path.join(process.env.USERPROFILE,'.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules')]}))
const opts={cwd:repo,windowsHide:true,env:process.env}
const month='2026-12', day=month+'-31', book='a'
const users={prepare:'经办01',review:'复核02',read:'只读04',ir:'分发03',admin:'管理05'}
const desk={width:1440,height:980}, narrow={width:360,height:800}
const adjust='证券估值调整', pnl='证券公允价值变动损益'
const labels={ [adjust]:'Securities valuation adjustment',[pnl]:'Fair value gain or loss on securities' }
const button=(ctx,name)=>ctx.getByRole('button',{name,exact:true})
const rows=loc=>loc.locator('tbody tr').evaluateAll(rs=>rs.map(r=>Array.from(r.cells,x=>x.innerText.trim().replace(/\s+/g,' '))))
const money=n=>(n/100).toLocaleString('en-US',{minimumFractionDigits:2,maximumFractionDigits:2})
const save=()=>fs.writeFileSync(out('results.json'),JSON.stringify(report,null,2)+'\n')
const safe=s=>String(s).replace(/https?:\/\/\S+|#[\w-]+|(?:password|token|cookie|authorization)\b.*/gi,'[local]').slice(0,420)
let server,browser,launch,origin,funds,active,phase='初始化'
function step(name) { phase=name; save(); console.log(name) }
function check(name,got,want=true,required=false) {
  if (equal(got,want)) { report.checks.push({phase,name,got}); return }
  report.failures.push({phase,name,got,want})
  save()
  console.error('FAIL',phase,name,safe(JSON.stringify({got,want})))
  if(required) throw Error(name)
}
async function scenario(name,fn) {
  step(name)
  const start=report.failures.length
  try {await fn()} catch(e) {
    const message=safe(e.message)
    report.failures.push({phase,message,line:e.stack?.split('\n').find(x=>x.includes('security_ui08.cjs:'))?.trim()})
    console.error('BLOCK',phase,message)
    if(active?.id) await active.p.screenshot({path:out('screens','failure-'+report.failures.length+'.png'),timeout:2500}).catch(()=>{})
  }
  report.scenarios.push({name,passed:report.failures.length===start})
  save()
}

// Only organization, built-in training identities and empty funds are provisioned directly.
// Trades and opening balances go through the running program's HTTP and JE 0092 checks.
function python(code,data={}) {
  const pre=String.raw`
import sys,json,sqlite3,secrets
from pathlib import Path
from contextlib import closing
repo=Path.cwd().resolve()
work=Path(sys.argv[1]).resolve(strict=True)
root=Path(sys.argv[2]).resolve(strict=True)
assert work.parent==repo/'.qa'/'security-browser08' and work.name.startswith('run-')
sys.path[:0]=[str(root/n) for n in ('app','app/engines','runtime/Lib/site-packages')]+[str(repo/'tests')]
dbfile=work/'data'/'training.sqlite'
`
  try {
    const bytes=execFileSync(py,['-I','-S','-B','-c',
      'import sys,json; code,data=json.load(sys.stdin.buffer);exec(code)',run,root],
      {...opts,input:JSON.stringify([pre+code,data]),timeout:90000,stdio:['pipe','pipe','pipe']})
    return JSON.parse(bytes.toString('utf8'))
  } catch(e) {
    const last=e.stderr?.toString('utf8').trim().split(/\r?\n/).at(-1)
    throw Error('合成验收 Python '+safe(last||e.code))
  }
}
function setup() {
  return python(String.raw`
import core, business
assert not dbfile.exists()
with closing(core.connect(dbfile)) as db:
    core.init(db)
    db.execute("insert into organization values('Synthetic S08')")
    for role,name in data.items():
        core.account(db,name,secrets.token_urlsafe(28),int(role=='admin'))
    admin=core.one(db,'select * from users where admin=1')
    ids={}
    for k in ('main','pair','outside'):
        f=ids[k]=business.admin(db,admin,dict(name='QA Securities 08 '+k),'fund')['id']
        if k=='outside':continue
        for role,name in data.items():
            if role=='admin':continue
            uid=core.one(db,'select id from users where name=?',name)['id']
            business.admin(db,admin,dict(uid=uid,role=role,fund=f),'grant')
    db.commit()
print(json.dumps(ids))
`,users)
}
function seed() {
  return python(String.raw`
from test_http import Client
import test_je_sequences08 as seq
from test_je_sequences08 import Sequences, D1
seq.RUN=work/'temp'
from urllib.parse import urlsplit
url=urlsplit(data['launch'])
assert url.hostname=='127.0.0.1' and url.scheme=='http' and url.fragment
def login(name):
    client=Client('http://'+url.netloc)
    client.post('training',key=url.fragment,user=name,password='')
    return client
prep,rev=login('经办01'),login('复核02')
sources=[]
for index,key in enumerate(('main','pair')):
    # No unittest setup or cleanup from another suite.
    t=Sequences('runTest')
    t.work=work/'temp'
    t.f=data['funds'][key]
    t.prep,t.rev=prep,rev
    t.steps,t.actors,t.rates=[],{prep:'prepare',rev:'review'},{D1:'7'}
    t._testMethodName=key
    # Two actually funded interests. The GP's own capital carries no performance fee.
    start='2026-12-01'
    def approve(path,**args):
        i=t.api(path,**args)
        return t.api('decision',rev,id=i['id'],version=i['version'],accept=True)
    def op(kind,num,**fields):
        d=dict(type=kind,number=num,day=start,ref='QA '+num,**fields)
        trial=t.api('op_preview',data=d)
        i=t.api('op_submit',data=d,signature=trial['signature'])
        done=t.api('op_review',rev,id=i['id'],version=i['version'],accept=True)
        assert done['status']=='approved' and not done['payload']['lines']
    owners={'LP':'1200','GP':'800'}
    ids={}
    for kind,n in owners.items():
        ids[kind]=approve('interest',name='QA '+kind,code='QA-'+kind,kind=kind,commit=n,rate='0',
            clause='Synthetic agreement',effective=start)['id']
        op('kyc','K-'+kind,interest=ids[kind],category='entity',owners='Synthetic owner',
           identity='QA '+kind,signer='QA signer',suitability='QA review',clearance='passed',
           screening='QA cleared',signed=start,expires='2028-12-31')
    op('terms','QA-T',interest=ids['LP'],gp=ids['GP'],hurdle='0',carry='20',catchup='0')
    call=dict(number='QA-CC',investment='2000',fee=False,quarter='2026-Q4',due=start)
    capital=approve('capital',signature=t.api('preview',**call)['signature'],**call)
    for kind,n in owners.items():
        receipt=approve('journal',capital=capital['id'],interest=ids[kind],source='QA-IN-'+kind,amount=n,day=start)
        t.api('post',rev,id=receipt['id'],version=receipt['version'])
    trades=[('BUY-A','BUY',D1,10,100,'A'),('BUY-B','BUY',D1,5,50,'B')][:index+1]
    t.prepare(trades)
    t.book(*(v[0] for v in trades))
    sources.append(dict(fund=key,sha256=t.source,steps=t.steps))
print(json.dumps(sources))
`,{launch,funds})
}
async function start() {
  funds=setup()
  server=spawn(py,['-I','-S','-B',file('launch.py'),'--demo','--headless','--data',out('data')],opts)
  server.stderr.on('data',()=>check('服务端异常输出',true,false))
  launch=await new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>reject(Error('回环服务启动超时')),30000)
    const fail=()=>{clearTimeout(timer);reject(Error('回环服务提前退出'))}
    server.once('exit',fail).once('error',fail)
    createInterface({input:server.stdout}).once('line',line=>{clearTimeout(timer);resolve(line.trim())})
  })
  if(!/^http:\/\/127\.0\.0\.1:\d+\/#[\w-]+$/.test(launch)) throw Error('回环地址异常')
  origin=new URL(launch).origin
  report.sources=seed()
  for(const x of report.sources)
    check(x.fund+' 合成成交原件与导入摘要一致',sha(fs.readFileSync(out('temp',x.fund+'-source.xlsx'))),x.sha256,true)
  browser=await chromium.launch({channel:'chrome',headless:true,env:process.env,downloadsPath:out('temp'),
    args:['--disable-background-networking','--disable-sync','--no-proxy-server','--log-file='+out('temp','chrome.log')]})
  report.chrome=browser.version()
}
async function stop() {
  try { if(browser) await browser.close() }
  finally {
    if(server?.pid && server.exitCode===null && server.signalCode===null) {
      const exited=once(server,'exit')
      server.kill()
      await exited
    }
    check('浏览器及服务已关闭',!browser?.isConnected() && (!server?.pid || server.exitCode!==null || server.signalCode!==null))
  }
}

const permitted=new Set(['status','state','training','session','je_overview','native_trial','ledger','financials','financial_preview','mark_state',
  'mark_preview','mark_submit','mark_excel','mark_decide','decision','post','reverse'])
const endpoint=r=>new URL(r.url()).pathname.slice(5)
async function response(c,ep,act,expected=200) {
  active=c
  if(expected!==200) c.deny=ep
  try {
    const [res]=await Promise.all([c.p.waitForResponse(r=>endpoint(r)===ep),act()])
    const data=res.headers()['content-type']?.includes('json') ? await res.json() : null
    if(res.status()!==expected) throw Error(ep+' HTTP '+res.status()+' 预期 '+expected+' '+safe(data?.error||''))
    if(expected!==200) {
      check(c.role+' '+ep+' 拒绝并返回原因',!!data?.error)
      report.denials.push({phase,role:c.role,ep,status:res.status(),error:safe(data.error)})
    }
    return {res,data}
  } finally {if(expected!==200) c.deny=null}
}
const call=async(...args)=>(await response(...args)).data
async function api(c,ep,params={},status=200) {
  const payload={fund:c.fund,...params,asUser:c.id,asDuty:''}
  return call(c,ep,()=>c.p.evaluate(async({marker,ep,payload})=>{
    const r=await fetch('/api/'+ep,{method:'POST',headers:{'Content-Type':'application/json',[marker]:'1'},
      body:JSON.stringify(payload)})
    await r.arrayBuffer()
  },{marker:c.marker,ep,payload}),status)
}
const idle=c=>c.p.locator('[aria-busy=false] .fundline .kicker').waitFor()
async function language(c,en) {
  const lang=en?'en':'zh-CN'
  if(await c.p.locator('html').getAttribute('lang')!==lang) {
    await c.p.locator('.locale:visible').last().click()
    await c.p.locator('html[lang="'+lang+'"]').waitFor()
  }
}
async function login(role) {
  const p=await browser.newPage({locale:'zh-CN',timezoneId:'Asia/Shanghai',viewport:desk,
    acceptDownloads:true,serviceWorkers:'block',reducedMotion:'reduce'})
  p.setDefaultTimeout(9000)
  const c=active={p,role,fund:funds.main,nav:p.locator('nav'),box:p.locator('.fh-marks'),
    dlg:p.getByRole('dialog'),fin:p.locator('.fin-preview')}
  p.on('pageerror',e=>check(role+' 页面错误',safe(e.message),''))
  p.on('console',m=>{if(/same key|unique .key.|duplicate key/i.test(m.text())) check(role+' 重复组件键',true,false)})
  p.on('response',r=>{
    if(!new URL(r.url()).pathname.startsWith('/api/')) return
    const ep=endpoint(r),status=r.status()
    report.http.push([phase,role,ep,status])
    if(status>=400 && !(status===401 && ep==='state' && !c.id) && c.deny!==ep)
      check(role+' 非预期 HTTP '+ep,status,200)
  })
  await p.context().route('**/*',route=>{
    const req=route.request(),u=new URL(req.url()),ep=endpoint(req)
    if(u.origin!==origin || !(u.pathname.startsWith('/api/')?permitted.has(ep):['/','/ui.js','/ui.css','/favicon.ico'].includes(u.pathname))) {
      check(role+' 非验收请求已拦截',u.origin===origin?u.pathname:'非回环地址','仅限指定路径')
      return route.abort()
    }
    if(ep==='training') c.marker=Object.keys(req.headers()).find(k=>k.startsWith('x-') && req.headers()[k]==='1')
    if(!c.deny && ['mark_preview','mark_submit','mark_decide','mark_excel','financial_preview','decision','post','reverse'].includes(ep)) {
      const d=req.postDataJSON()
      check(role+' '+ep+' 实际角色、基金和基础岗位',[d.asUser===c.id,d.fund===c.fund,d.asDuty],[true,true,''])
    }
    return route.continue()
  })
  const [js,css]=await Promise.all(['ui.js','ui.css'].map(f=>p.waitForResponse(r=>new URL(r.url()).pathname==='/'+f)).concat(p.goto(launch)))
  for(const r of [js,css]) {
    const f='app/static'+new URL(r.url()).pathname
    check(role+' 加载实包 '+f,sha(await r.body()),report.build[f],true)
  }
  await p.locator('.ids button').first().waitFor()
  await language(c,false)
  const s=await call(c,'state',()=>p.locator('.ids button').filter({hasText:users[role]}).click())
  c.id=s.id
  await idle(c)
  check(role+' 独立登录',!!c.id && !!c.marker && s.user===users[role],true,true)
  if(role==='admin') check('管理员无业务岗位',!!s.admin && !s.role,true,true)
  else check(role+' 主基金与权限',[s.fund===c.fund,s.role,s.scope,s.funds.length],[true,role,'all',2],true)
  return c
}
async function home(c,en=false) {
  active=c
  await c.p.setViewportSize(desk)
  await idle(c)
  await language(c,en)
  await button(c.nav,en?'Overview':'工作台').click()
}
async function switchFund(c,key) {
  await home(c)
  const state=await call(c,'state',()=>c.p.locator('.fundline select').first().selectOption(funds[key]))
  c.fund=funds[key]
  await idle(c)
  check(c.role+' 切换至 '+key,[state.role,state.fund===c.fund],[c.role,true],true)
}
async function ledger(c,en=false) {
  await home(c,en)
  const s=await call(c,'state',()=>button(c.p,en?'Refresh':'刷新数据').click())
  await idle(c)
  check(c.role+' 刷新当前角色及基金',s.role===c.role && s.fund===c.fund,true,true)
  let gl=await call(c,'ledger',()=>button(c.nav,en?'Ledger':'总账').click())
  const picker=c.p.locator('.linehead input[type=month]')
  if(await picker.inputValue()!==month) gl=await call(c,'ledger',()=>picker.fill(month))
  await c.p.locator('.je-desk:not(.fin-desk):not(.grp-desk) .je-title').first().waitFor()
  check(c.role+' 月份及总账',[gl.month,gl.fund===c.fund],[month,true],true)
  return gl
}
async function marks(c,en=false) {
  await ledger(c,en)
  const toggle=c.p.getByRole('button',{name:en?/^Multi-currency accounting\s*JE 0092$/:/^多币种核算\s*JE 0092$/})
  const je=await call(c,'je_overview',()=>toggle.click())
  check(c.role+' 主体',je.books.map(x=>x.id),[book],true)
  const title=c.box.locator('.marks-title').filter({hasText:'SEQ08'})
  await title.waitFor()
  check('估值面板标题与折叠状态',[await title.locator('span').innerText(),await title.getAttribute('aria-expanded')],
    [en?'Securities valuation':'证券估值','false'])
  const s=await call(c,'mark_state',()=>title.click())
  await c.box.locator('.marks-history').waitFor()
  check('估值日、主体及日期控件',[s.day,s.book,await c.box.locator('input[type=date]').inputValue()],[day,book,day],true)
  return s
}
async function screen(c,name,target) {
  active=c
  await target.evaluate(el=>el.scrollIntoView({block:'center',inline:'nearest',behavior:'instant'}))
  await c.p.evaluate(()=>new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(()=>done()))))
  const rect=await target.evaluate(el=>{
    const r=el.getBoundingClientRect(),d=document.documentElement
    return {lang:d.lang,width:d.clientWidth,scroll:d.scrollWidth,left:Math.round(r.left),right:Math.round(r.right),
      visible:r.width>0 && r.height>0 && r.top<innerHeight && r.bottom>0}
  })
  const nameOnDisk=name+'-'+rect.lang+'-'+rect.width+'.png'
  check('页面及目标可见无横溢 '+name,rect.visible && rect.scroll===rect.width && rect.left>=-1 && rect.right<=rect.width+1)
  const bytes=await c.p.screenshot({path:out('screens',nameOnDisk),animations:'disabled'})
  report.screens.push({file:nameOnDisk,role:c.role,...rect,sha256:sha(bytes)})
}


// Independent inputs and expected cents. A is 10 shares, B is 5. Values are totals.
const a='USD|A', b='USD|B'
const baseRows={[a]:['10',10000,70000],[b]:['5',5000,35000]}
const quotes={
  up:{number:'MB08-USD',source:'QA USD close 120',input:[{method:'usd',value:'120.00',rate:'7.20000000',reason:'Synthetic closing quote'}],delta:[16400]},
  loss:{number:'MB08-CNY',source:'QA 人民币总市值',input:[{method:'cny',value:'536.00',reason:'QA markdown'}],delta:[-16400]},
  cost:{number:'MB08-COST',source:'QA 原成本',input:[{method:'cost',reason:'QA 暂停交易，按历史成本'}],delta:[0]},
  same:{number:'MB08-SAME',source:'QA 确认收盘价',input:[{method:'cny',value:'700.00',reason:'QA no change'}],delta:[0]},
  pair:{number:'MB08-PAIR',source:'QA paired prices',input:[{method:'cny',value:'720.00',reason:'QA rise'},
    {method:'cny',value:'330.00',reason:'QA fall'}],delta:[2000,-2000]}
}
const sum=xs=>xs.reduce((t,x)=>t+x,0)
const assets=d=>[a,b].slice(0,d.length)
const amount=d=>sum(d.map(Math.abs))
const expectedLines=d=>assets(d).flatMap((asset,i)=>!d[i]?[]:
  [[asset,adjust,d[i]>0?'D':'C',Math.abs(d[i])],[asset,pnl,d[i]>0?'C':'D',Math.abs(d[i])]])
const legs=ls=>ls.map(l=>[l.asset,l.account,l.dr_cr,l.amount_cents])
const position=r=>[r.asset,r.quantity,r.usd,r.cny,r.adjustment,r.carrying]
const expectedPositions=d=>assets(d).map((asset,i)=>[asset,...baseRows[asset],d[i],baseRows[asset][2]+d[i]])
const tableLines=(d,en)=>expectedLines(d).map(([asset,account,side,n])=>[en?labels[account]:account,asset,
  side==='D'?money(n):'—',side==='C'?money(n):'—'])
const rec=x=>({id:x.id,version:x.version})
// LP 60%, GP 40%, zero hurdle, 20% Carry on LP profit only. All three cases divide exactly.
function ownership(nav) {
  const lp=nav*3/5, gp=nav-lp, carry=Math.max(0,lp-120000)/5
  return {carry,net:nav-carry,partners:{LP:[120000,lp,carry,lp-carry,0],GP:[80000,gp,0,gp,carry]}}
}
async function snapshot(c,stage,count,d,approved='') {
  const gl=await api(c,'ledger',{month})
  const fin=await api(c,'financials',{month})
  const state=await api(c,'mark_state',{day,book})
  const bal=Object.fromEntries(gl.accounts.map(x=>[x.name,x.closing]))
  const cost=d.length===1?70000:105000, gain=sum(d), nav=200000+gain
  const f=fin.balance, inc=fin.income, reviews=fin.securityReviews||[]
  const split=ownership(nav)
  const capital=Object.fromEntries(fin.capital.map(x=>[x.kind,[x.paid,x.gross,x.carry,x.net,x.carryIn]]))
  check(stage+' 计提前净值、模拟 Carry、净权益及基金业绩页数据',
    [f.gross,f.estimatedCarry,f.carryBalance,f.net,fin.performance.find(x=>x.scope==='fund')?.nav],
    [nav,split.carry,0,split.net,split.net])
  check(stage+' LP 与 GP 实缴、毛额、Carry、净额及 GP 收取额',capital,split.partners)
  report.balances.push({stage,fund:c.fund===funds.main?'main':'pair',posted:gl.postedCount,accounts:bal,
    debit:gl.debit,credit:gl.credit,book:f.book,bookNet:f.bookNet,unrealized:f.unrealized,
    gross:f.gross,estimatedCarry:f.estimatedCarry,net:f.net,capital,income:inc,blockers:fin.blockers,security:reviews.map(r=>[r.status,r.number]),positions:state.rows.map(position)})
  check(stage+' 总账笔数、借贷、各科目结转',[gl.postedCount,gl.entries.length,gl.debit===gl.credit,
    sum(Object.values(bal)),gl.accounts.every(x=>x.opening+x.debit-x.credit===x.closing)],[count,count,true,0,true])
  check(stage+' 现金、证券成本、估值、损益和权益',[bal['银行存款'],bal['证券投资成本'],bal[adjust]??0,bal[pnl]??0,bal['投资人来款待分配']],
    [200000-cost,cost,gain,gain===0?0:-gain,-200000])
  check(stage+' 逐只持仓',state.rows.map(position),expectedPositions(d))
  check(stage+' 账面净值、账外调整、期末净值及损益勾稽',
    [f.book,f.unrealized,f.bookNet,f.diff,inc.result,inc.valuationChange,inc.net,inc.closing,inc.diff,fin.cash.diff],
    [nav,0,nav,0,gain,0,gain,nav,0,0])
  check(stage+' 财报证券核准状态及持仓',[reviews.map(x=>[x.status,x.number]),reviews[0]?.positions.map(position)],
    [[[approved?'approved':'missing',approved]],expectedPositions(d)])
  check(stage+' 财报证券缺项数',fin.blockers.filter(x=>x.includes('Securities valuation required')).length,approved?0:1)
  return {gl,fin,state}
}
async function statement(c,stage,d,number,en) {
  const gl=await ledger(c,en)
  const gain=sum(d), nav=200000+gain
  const trial=c.p.locator('table').filter({hasText:en?'Closing balance':'期末余额'})
  const nums=await rows(trial)
  for(const [name,value] of [[adjust,gain],[pnl,-gain]]) {
    const label=en?labels[name]:name
    const t=nums.find(r=>r[0]===label)
    if(gl.accounts.some(x=>x.name===name) || gain)
      check(stage+' 页面期末 '+label,t?.at(-1),money(value||0))
  }
  const s=await call(c,'financials',()=>c.p.locator('.fin-desk .je-title').click())
  await c.fin.waitFor()
  check(stage+' 财报期间及语言',[s.start,s.end,s.language,s.balance.bookNet,s.income.net],[month+'-01',day,en?'en':'zh',nav,gain])
  const split=ownership(nav)
  check(stage+' 净值摘要四项',await c.fin.locator('.stats b').allTextContents(),[nav,split.carry,split.net,gain].map(money))
  const table=c.fin.locator('.je-scroll table').first()
  const balances=Object.fromEntries(await rows(table))
  check(stage+' 资产负债及净值页',[balances[en?'Book NAV':'账面净值'],balances[en?'Fair value adjustment':'未入账估值调整'],
    balances[en?'Adjusted book NAV':'估值调整后账面净值'],balances[en?'Difference':'勾稽差额']],[money(nav),'0.00',money(nav),'0.00'])
  await screen(c,stage+'-nav',table)
  await button(c.fin.locator('.tabs'),en?'Income':'损益与净值变动').click()
  const income=Object.fromEntries(await rows(table))
  check(stage+' 损益页',[income[en?'Book result':'账面损益'],income[en?'Change in fair value':'估值变动'],
    income[en?'Period result':'期间净损益'],income[en?'Closing NAV':'期末净值'],income[en?'Difference':'勾稽差额']],
    [money(gain),'0.00',money(gain),money(nav),'0.00'])
  await screen(c,stage+'-income',table)
  await button(c.fin.locator('.tabs'),en?'Portfolio':'投资明细').click()
  const section=c.fin.locator('.je-scroll section')
  await section.waitFor()
  check(stage+' 投资明细编号与逐只核对',[(await section.locator('b').first().innerText()).endsWith(number||(en?'Pending':'待核准')),
    (await rows(section)).map(r=>r.slice(1))],[true,expectedPositions(d).map(([,q,,cost,diff,carrying])=>[q,money(cost),money(diff),money(carrying)])])
  await screen(c,stage+'-portfolio',section)
  if(d.length===2) {
    const positions=s.securityReviews[0].positions
    const tag=stage+(en?' EN':' ZH')
    const names=number?[sharedName,sharedName]:[a,b]
    check(tag+' 取数名称、证券代码与每只持仓',positions.map(p=>[p.name,...position(p)]),
      expectedPositions(d).map((row,i)=>[names[i],...row]))
    const listed=await rows(section)
    check(tag+' 投资明细列',await section.locator('th').allTextContents(),en?
      ['Asset','Units','Cost','Adjustment','Carrying value']:['证券','数量','成本','估值调整','账面价值'])
    // Test the visible first column itself, including the code on the same row as the correct values.
    check(tag+' 每行证券代码只显示一次且对应数量和金额',
      listed.map(([name,...amounts])=>[compact(name),...amounts]),
      expectedPositions(d).map(([id,q,,cost,delta,carrying])=>
        [(number?sharedName:'')+id,q,money(cost),money(delta),money(carrying)]))
    if(number) {
      const codes=section.locator('tbody tr td:first-child small')
      check(tag+' 同名证券代码可见且不截断',await codes.evaluateAll(nodes=>nodes.map(el=>{
        const r=el.getBoundingClientRect(),parent=el.closest('td').getBoundingClientRect()
        return [el.innerText,r.width>0 && r.height>0 && getComputedStyle(el).visibility==='visible' &&
          r.left>=parent.left-1 && r.right<=parent.right+1 && el.scrollWidth<=el.clientWidth+1]
      })),[[a,true],[b,true]])
      if(c.role==='read') {
        check(tag+' 只读财报不展示草稿下载按钮',await c.p.locator('.fin-desk').getByRole('button',{name:/^(草稿|Draft) (XLSX|PDF)$/}).count(),0)
        check(tag+' 证券代码可见且无持仓内部键',positions.every(p=>!('key' in p) && !!p.asset))
        for(const format of ['xlsx','pdf']) await api(c,'financial_preview',
          {month,format,language:s.language,signature:s.signature},403)
      } else {
        for(const format of ['xlsx','pdf']) await exportPair(c,s,en,format)
      }
    }
  }
  await button(c.fin.locator('.tabs'),en?'Capital':'合伙人权益').click()
  const cap=Object.fromEntries((await rows(table)).map(x=>[x[0].includes('QA-LP')?'LP':'GP',[x[1],x[2],x[4],x[5],x[7]]]))
  check(stage+' 页面逐户净值与 Carry',cap,Object.fromEntries(Object.entries(split.partners).map(([k,v])=>[k,v.map(money)])))
  if(stage==='MB08-USD' || stage==='MB08-CNY') await screen(c,stage+'-capital',table)
}

const sharedName='项目-同一组合'
const compact=value=>String(value).replace(/\s+/g,'')
// Read the actual PDF cells, including any wrap of a security code onto a second line.
// Column starts come from the printed headings. Each new entity starts a new holding.
function pdfSecurities(name,en) {
  return python(String.raw`
import pymupdf
p=(work/'downloads'/data['name']).resolve(strict=True)
assert p.parent==work/'downloads'
with pymupdf.open(p) as doc:
    matched=[]
    for page in doc:
        spans=[s for b in page.get_text('dict')['blocks'] for l in b.get('lines',[]) for s in l['spans']]
        title=''.join(s['text'] for s in spans if s['size']>=19).strip()
        if title!=data['title']:continue
        body=sorted((round(y),round(x,2),s['text']) for s in spans for x,y in [s['origin']] if 120<y<545)
        top=body[0][0]
        left=[x for y,x,val in body if y==top]
        heads=[val for y,x,val in body if y==top]
        starts=[y for y,x,val in body if abs(x-left[0])<1 and y>top and val=='SEQ08']
        records=[]
        for j,start in enumerate(starts):
            stop=starts[j+1] if j+1<len(starts) else 545
            cells=['']*len(left)
            for y,x,text in body:
                if start<=y<stop:
                    col=max(i for i,boundary in enumerate(left) if x>=boundary-0.5)
                    cells[col]+=text
            records.append(cells)
        image=p.with_name(p.stem+'-securities.png')
        assert not image.exists()
        page.get_pixmap(matrix=pymupdf.Matrix(1.5,1.5)).save(image)
        matched.append(dict(page=page.number+1,header=heads,rows=records,image=image.name))
    print(json.dumps(dict(sections=matched,signature=doc.metadata['subject'],
        draft=all('DRAFT' in page.get_text() and doc.metadata['subject'] in page.get_text() for page in doc))))
`,{name,title:en?'Securities':'证券估值与账面金额'})
}
async function exportPair(c,s,en,format) {
  const lang=en?'en':'zh',name='MB08-PAIR-'+lang+'.'+format
  const target=button(c.p.locator('.fin-desk'),(en?'Draft ':'草稿 ')+format.toUpperCase())
  const [dl,{res}]=await Promise.all([c.p.waitForEvent('download'),response(c,'financial_preview',()=>target.click())])
  const req=res.request().postDataJSON()
  check(name+' 草稿下载绑定当前语言和财报快照',
    [dl.suggestedFilename(),req.language,req.month,req.format,req.sections.includes('portfolio'),req.signature===s.signature],
    ['FundHarbor-DRAFT-'+month+'.'+format,lang,month,format,true,true])
  await dl.saveAs(out('downloads',name))
  const bytes=fs.readFileSync(out('downloads',name))
  const receipt={name,size:bytes.length,sha256:sha(bytes),language:lang}
  const header=en?['Entity','Security','Units','Approval','Cost USD','Cost CNY','Adjustment','Carrying CNY','Basis']:
    ['主体','证券','数量','核准编号','成本 USD','成本 CNY','估值调整','账面 CNY','口径']
  const expected=expectedPositions(quotes.pair.delta).map(([id,qty,usd,cost,delta,carrying])=>
    ['SEQ08',sharedName+' · '+id,qty,quotes.pair.number,usd/100,cost/100,delta/100,carrying/100,en?'CNY value':'人民币市值'])
  if(format==='xlsx') {
    const data=workbook(name)
    const summary=Object.fromEntries(data.Summary)
    check(name+' 文件签名和草稿状态',[summary[en?'Snapshot SHA-256':'取数指纹']===s.signature,summary[en?'Version':'版本']],
      [true,en?'DRAFT':'草稿 · DRAFT'])
    const [head,...lines]=data.Securities||[]
    check(name+' Securities 表头',head,header)
    check(name+' 同名证券逐行代码、币种、数量、审批及金额',lines,expected)
    Object.assign(receipt,{sheet:'Securities',header:head,rows:lines})
  } else {
    const pdf=pdfSecurities(name,en)
    check(name+' 唯一证券页、签名及草稿状态',[pdf.sections.length,pdf.signature===s.signature,pdf.draft],[1,true,true])
    const page=pdf.sections[0]||{header:[],rows:[]}
    check(name+' 证券页表头',page.header.map(compact),header.map(compact))
    check(name+' 按列和换行还原代码、数量、审批及金额',page.rows.map(row=>row.map(compact)),
      expected.map(row=>row.map(x=>typeof x==='number'?x.toFixed(2):compact(x))))
    Object.assign(receipt,page)
  }
  report.statements.push(receipt)
}

function workbook(name) {
  return python(String.raw`
from openpyxl import load_workbook
p=(work/'downloads'/data).resolve(strict=True)
assert p.parent==work/'downloads'
with closing(load_workbook(p,read_only=True,data_only=False)) as wb:
    assert all(c.data_type!='f' for sh in wb for row in sh for c in row)
    print(json.dumps({s.title:list(s.values) for s in wb}))
`,name)
}
async function download(c,s,q,trial) {
  const full=!!trial
  const name=q.number+(full?'-preview':'-balance')+'.xlsx'
  const target=button(c.box,full?'Download preview':'下载余额底稿')
  const [dl,{res}]=await Promise.all([c.p.waitForEvent('download'),response(c,'mark_excel',()=>target.click())])
  const params=res.request().postDataJSON()
  const expected=full?{...trial.draft,previewSignature:trial.v.signature}:
    {book,day,signature:s.signature,fund:c.fund,asUser:c.id,asDuty:''}
  check(name+' 下载请求绑定快照',equal(params,expected))
  check(name+' 文件名和类型',[dl.suggestedFilename(),res.headers()['content-type']?.split(';')[0]],
    ['FundHarbor-securities-'+day+'.xlsx','application/octet-stream'])
  await dl.saveAs(out('downloads',name))
  const bytes=fs.readFileSync(out('downloads',name)), data=workbook(name)
  const meta=Object.fromEntries(data.Evidence)
  const [cols,...values]=data.Valuation
  const records=full?trial.v.security.rows:s.rows
  report.downloads.push({name,size:bytes.length,sha256:sha(bytes),sheets:Object.keys(data),values,entries:data.Entries||[]})
  check(name+' 工作表',Object.keys(data),full?['Valuation','Evidence','Entries']:['Valuation','Evidence'])
  check(name+' 余额签名、主体与日期',[meta.signature===s.signature,meta.entity,meta.book,meta.revision,meta.day],
    [true,'SEQ08',book,s.revision,day])
  check(name+' 估值列',cols,['key','asset','name','code','account','currency','quantity','usd','cny','adjustment','carrying',
    'method','value','rate','reason','target','delta'])
  check(name+' 核对逐项下载与取数',equal(values,records.map(row=>cols.map(k=>row[k]===''?null:row[k]??null))))
  if(full) {
    check(name+' 试算签名及来源',[meta['Trial SHA-256']===trial.v.signature,meta.source,meta.number],[true,q.source,q.number])
    check(name+' 每只证券分录',data.Entries,[['asset','account','dr_cr','amount_cents'],...expectedLines(q.delta)])
  } else check(name+' 余额不含估值输入',!('Trial SHA-256' in meta || 'source' in meta || 'number' in meta))
}
async function evidence(c,loc,ref,en,reversal=false) {
  const box=loc.locator('.fh-mark-evidence')
  await box.waitFor()
  const text=await box.innerText()
  const title=reversal?(en?'Reversal · Original valuation evidence':'冲销 · 原证券估值依据'):
    (en?'Securities valuation evidence':'证券估值依据')
  check(ref.number+' 证据标题、日期、编号、来源与签名 '+title,
    [title,ref.number,ref.day,ref.source,ref.signature,'R'+ref.revision,ref.entity].every(x=>text.includes(x)))
  check('逐证券数量、持仓键、估值输入及金额',await box.locator('tbody tr').count(),ref.rows.length)
  for(const [i,r] of ref.rows.entries()) {
    const row=box.locator('tbody tr').nth(i), body=await row.innerText()
    check('逐只估值原始输入 '+r.asset,[r.asset,r.key,r.code,r.reason,r.rate,r.value].filter(Boolean).every(x=>body.includes(x)))
    check('成本、调整及目标 '+r.asset,await row.locator('dd').allTextContents(),
      [r.usd,r.cny,r.adjustment,r.carrying,r.target,r.delta].map(money))
  }
  return box
}
async function draft(m,q) {
  const s=await marks(m)
  const editor=m.box.locator('fieldset').filter({has:m.p.locator('.marks-source')})
  const flat=!amount(q.delta), dual=q.delta.length===2
  const base=q.delta.map(()=>0)
  check(q.number+' 取数',[s.issues,s.rows.map(position),!!s.signature],[[],expectedPositions(base),true],true)
  const inputs=editor.locator('.marks-inputs'), fields=editor.locator('.marks-source input')
  const preview=editor.locator('.marks-preview')
  check('初始不选方法且不能试算',[await inputs.locator('select').first().inputValue(),await button(editor,'试算').isDisabled()],['',true])
  if(q===quotes.up) await download(m,s,q)
  await fields.nth(0).fill(q.number)
  await fields.nth(1).fill(q.source)
  if(dual) {
    const paste=editor.locator('.marks-paste')
    await paste.locator('summary').click()
    const tsv=s.rows.map((row,i)=>[row.key,'cny',q.input[i].value,'',q.input[i].reason].join('\t')).reverse()
    await paste.locator('textarea').fill(tsv[0])
    await button(paste,'应用整表').click()
    check('漏一只不可应用及试算',[(await paste.innerText()).includes('缺少持仓'),await button(editor,'试算').isDisabled()],[true,true])
    await paste.locator('textarea').fill(['key\tmethod\tvalue\trate\treason',...tsv].join('\n'))
    await button(paste,'应用整表').click()
    check('反序粘贴按持仓键匹配',await inputs.locator('input[inputmode=decimal]').evaluateAll(ls=>ls.map(x=>x.value)),['720.00','330.00'])
    await paste.locator('summary').click()
  } else {
    const x=q.input[0]
    await inputs.locator('select').selectOption(x.method)
    const nums=inputs.locator('input[inputmode=decimal]')
    if(x.method==='cost') check('成本必须填依据',await button(editor,'试算').isDisabled())
    else {
      await nums.first().fill('0')
      if(x.rate) await nums.nth(1).fill(x.rate)
      check('零市值必须填依据',await button(editor,'试算').isDisabled())
      await nums.first().fill(x.value)
      if(x.rate) {
        await nums.nth(1).fill('7.200000001')
        check('汇率九位小数不可试算',await button(editor,'试算').isDisabled())
        await nums.nth(1).fill(x.rate)
      }
    }
    await inputs.locator('.marks-reason input').fill(x.reason)
    if(q===quotes.up) {
      await call(m,'mark_preview',()=>button(editor,'试算').click())
      await preview.waitFor()
      await fields.nth(1).fill(q.source+' changed')
      check('修改依据后旧预览与送审消失',[await preview.count(),await button(editor,'确认送审').count()],[0,0])
      await fields.nth(1).fill(q.source)
    }
  }
  const {res,data:v}=await response(m,'mark_preview',()=>button(editor,'试算').click())
  const body=res.request().postDataJSON(), ref=v.security
  const exp=s.rows.map((r,i)=>({key:r.key,...q.input[i]}))
  check('试算完整入参',equal(body,{book,day,fund:m.fund,asUser:m.id,asDuty:'',signature:s.signature,
    source:q.source,number:q.number,rows:exp}))
  check('试算金额、方向、逐只调整及快照',[v.noEntry,v.amount,legs(v.lines),ref.signature===s.signature,
    ref.rows.map(r=>[r.asset,r.target,r.delta])],[flat,amount(q.delta),expectedLines(q.delta),true,
    expectedPositions(q.delta).map(([id,,,,delta,carrying])=>[id,carrying,delta])],true)
  check('估值方法、按原精度保存市值和汇率、行依据',ref.rows.map(x=>[x.method,x.value,x.rate,x.reason]),
    q.input.map(x=>[x.method,x.value||'',x.rate||'',x.reason]))
  check('借贷金额不重复计入原币',v.lines.every(l=>l.usd_cents===0 && l.native_cents===0 && l.currency==='CNY'))
  await preview.waitFor()
  for(const en of [false,true]) {
    await language(m,en)
    check('中英文保留编号及输入',[await fields.first().inputValue(),await fields.last().inputValue(),
      await inputs.locator('select').evaluateAll(ls=>ls.map(x=>x.value))],[q.number,q.source,q.input.map(x=>x.method)])
    const text=await preview.innerText()
    check('试算标题及净值提示',text.includes(flat?(en?'No-entry review':'免制证核对'):(en?'Journal preview':'试算分录')) &&
      (await m.box.locator('.marks-notice').innerText()).includes(en?'affect NAV':'影响基金净值'))
    if(!flat) {
      check('页面借贷列及金额 '+(en?'EN':'ZH'),await rows(preview),tableLines(q.delta,en))
      check('页面借贷合计',text.includes('CNY '+money(amount(q.delta))))
      if(dual) check('净额为零仍须制证',text.includes(en?'Individual differences still require a journal':'逐只仍有差额，须制证'))
    }
    if(q===quotes.up && en) await m.p.setViewportSize(narrow)
    await screen(m,q.number+'-preview',preview)
  }
  await preview.locator('summary').click()
  const proof=await evidence(m,preview,ref,true)
  if(q===quotes.up) {
    await screen(m,'mobile-evidence',proof.locator('.je-hash'))
    await m.p.setViewportSize(desk)
  }
  const trial={draft:body,v,s,q,params:{...body,previewSignature:v.signature}}
  if(!flat || q===quotes.cost) await download(m,s,q,trial)
  return trial
}
async function submit(m,t,en) {
  await language(m,en)
  const [{res,data:item}]=await Promise.all([
    response(m,'mark_submit',()=>button(m.box,en?'Submit for review':'确认送审').click()),
    call(m,'state',()=>{}),call(m,'ledger',()=>{})])
  check('提交签名及数据与试算完全匹配',equal(res.request().postDataJSON(),t.params))
  check('待审及类型',[item.status,!!item.noEntry,!!item.id],['pending',t.v.noEntry,true],true)
  if(!item.noEntry) check('送审凭证原样保存估值试算',equal(item.payload,t.v),true,true)
  check('送审结果提示', (await m.box.innerText()).includes(item.noEntry?(en?'Submitted without a journal':'免制证核对已送审'):
    (en?'Valuation submitted':'估值凭证已送审')))
  await api(m,'mark_submit',t.params,409)
  t.item=item
  return item
}


const journalRow=(c,number)=>c.p.locator('tr').filter({has:c.p.getByText(number,{exact:true})})
async function approvePost(m,r,item,ref,before,after,en) {
  const undo=!!item.payload.original
  const {dlg}=r, no=item.number
  const submitter={...rec(item),accept:true}
  await api(m,'decision',submitter,403)
  await api(r,'decision',{...submitter,fund:r.fund===funds.main?funds.pair:funds.main},404)
  await home(r,en)
  await button(r.nav,en?'Reviews':'复核中心').click()
  const state=await call(r,'state',()=>button(r.p,en?'Refresh':'刷新数据').click())
  const pending=state.items.find(x=>x.id===item.id)
  check(no+' 复核人收到独立待审及原依据',[pending?.status,pending?.author,equal(pending?.payload,item.payload)],
    ['pending',users.prepare,true],true)
  const row=journalRow(r,no)
  await button(row,en?'Review':'复核').click()
  const proof=await evidence(r,dlg,ref,en,undo)
  await screen(r,no+'-review',proof)
  await button(dlg,en?'Approve':'通过复核').click()
  const tick=dlg.locator('form.action input[type=checkbox]')
  check('须明确勾选复核确认',await tick.evaluate(x=>x.required && !x.checked))
  await tick.check()
  const [ok]=await Promise.all([call(r,'decision',()=>dlg.locator('form.action button[type=submit]').click()),call(r,'state',()=>{})])
  await dlg.waitFor({state:'detached'})
  check(no+' 二人复核，核准版本',[ok.status,ok.creator===m.id,ok.reviewer===r.id,ok.version],['approved',true,true,2])
  await api(m,'post',rec(ok),403)
  await snapshot(r,no+' 已核准未过账',...before)
  await ledger(r,en)
  await button(row,en?'Review & post':'核对过账').click()
  await evidence(r,dlg,ref,en,undo)
  const expected=tableLines(undo?after[1].map((_,i)=>-before[1][i]):after[1],en).map(([acct,,dr,cr])=>[acct,dr,cr])
  check(no+' 过账抽屉科目及方向',await rows(dlg.locator('table').first()),expected)
  if(no==='MB08-USD') await r.p.setViewportSize(narrow)
  await dlg.locator('label.tick input').check()
  const post=button(dlg,en?'Confirm posting':'确认过账')
  await screen(r,no+'-post',post)
  const [result]=await Promise.all([call(r,'post',()=>post.click()),call(r,'state',()=>{}),call(r,'ledger',()=>{})])
  await dlg.waitFor({state:'detached'})
  check(no+' 已过账序号',result.seq,after[0],true)
  await api(r,'post',rec(ok),409)
  const {gl,fin}=await snapshot(r,no+' 已过账',...after)
  const entry=gl.entries.at(-1)
  check(no+' 过账原始分录及经办复核', [entry.source,entry.maker,entry.reviewer,entry.operator,entry.seq,
    equal(entry.lines,item.payload.lines),entry.security?.source,entry.security?.signature===ref.signature],
    [no,users.prepare,users.review,users.review,after[0],true,ref.source,true])
  if(!undo) check('财报估值与试算签名一致',fin.securityReviews[0].signature===item.payload.signature)
}
async function reverse(m,t,en) {
  const {item,v,q}=t
  const number='R-'+q.number
  await ledger(m,en)
  await m.p.locator('.tabs.balance button').nth(1).click()
  await button(journalRow(m,q.number),en?'View entry':'凭证明细').click()
  const {dlg}=m
  await evidence(m,dlg,v.security,en)
  await button(dlg,en?'Start reversal':'发起冲销').click()
  await dlg.locator('[name=number]').fill(number)
  await dlg.locator('[name=memo]').fill('QA same-day reversal')
  const date=dlg.locator('[name=day]')
  const submitButton=button(dlg,en?'Submit journal for review':'提交凭证复核')
  if(q===quotes.up) {
    await date.fill('2027-01-01')
    const err=await call(m,'reverse',()=>submitButton.click(),409)
    check('跨日冲销拒绝原因',err.error.includes('原估值日'))
    await dlg.getByRole('alert').waitFor()
    check('跨日冲销拒绝后保留申请编号',await dlg.locator('[name=number]').inputValue(),number)
    await screen(m,'wrong-date',dlg.getByRole('alert'))
  }
  await date.fill(day)
  const [undo]=await Promise.all([call(m,'reverse',()=>submitButton.click()),call(m,'state',()=>{})])
  await dlg.waitFor({state:'detached'})
  check('原凭证信息、逐行反向、原估值证据',[undo.number,undo.status,undo.payload.original===item.id,
    undo.payload.sourceNumber,equal(undo.payload.reverse_security,v.security),
    equal(undo.payload.lines,v.lines.map(l=>({...l,dr_cr:l.dr_cr==='D'?'C':'D'})))],
    [number,'pending',true,q.number,true,true],true)
  return undo
}
async function visibility(read,t,status,en) {
  const s=await marks(read,en)
  const {q,v}=t
  check('只读不返回余额、签名及免制证记录',[!!s.rows?.length,!!s.signature,!!s.certificates?.length],[false,false,false])
  check('只读无操作区或证据',await read.box.locator('fieldset,.marks-bar,.marks-position,.marks-certificate,.fh-mark-evidence').count(),0)
  const row=read.box.locator('.marks-history tr').filter({hasText:q.number})
  const reversed=status==='reversed'
  const expected=en?(reversed?'Reversed':'Posted'):(reversed?'已冲销':'已过账')
  await row.waitFor()
  check('只读历史金额及状态',await row.locator('td').allTextContents(),[q.number,day,money(v.amount),expected])
  const hidden=[q.source,v.security.signature,v.signature,...v.security.rows.flatMap(x=>[x.key,x.reason])]
  const views={mark_state:s,state:await api(read,'state'),ledger:await api(read,'ledger',{month}),
    financials:await api(read,'financials',{month})}
  for(const [ep,view] of Object.entries(views)) {
    const body=JSON.stringify(view)
    check('只读 '+ep+' 不含估值依据、持仓键和签名',!hidden.some(x=>x && body.includes(x)))
  }
  check('只读证券核对无内部版本',views.financials.securityReviews.every(x=>!('signature' in x || 'version' in x)))
  await read.p.setViewportSize(narrow)
  await screen(read,q.number+'-read-'+status,row.locator('td').last())
}
async function roleChecks(m,r,read,ir,admin,t) {
  for(const c of [ir,admin]) {
    check(c.role+' 无总账及估值入口',[await button(c.nav,'总账').count(),await c.box.count()],[0,0])
    await api(c,'mark_state',{book,day},403)
    await api(c,'ledger',{month},403)
  }
  for(const c of [r,read,ir,admin]) {
    await api(c,'mark_preview',t.draft,403)
    await api(c,'mark_submit',t.params,403)
    if(c!==r) await api(c,'mark_excel',t.params,403)
  }
  await api(m,'mark_state',{book,day,fund:funds.outside},403)
  await api(m,'mark_submit',{...t.params,fund:funds.pair},409)
  await api(m,'mark_excel',{...t.params,source:'QA altered source'},409)
  await api(m,'mark_submit',{...t.params,previewSignature:'0'.repeat(64)},409)
  check('被拒操作未生成送审记录',(await api(m,'mark_state',{book,day})).history,[])
}
async function cycle(roles,q,count,en) {
  const {m,r,read,ir,admin}=roles
  const zero=q.delta.map(()=>0)
  const before=[count,zero], after=[count+1,q.delta,q.number], restored=[count+2,zero]
  const t=await draft(m,q)
  if(q===quotes.up) await roleChecks(m,r,read,ir,admin,t)
  const item=await submit(m,t,en)
  await snapshot(r,q.number+' 待复核',...before)
  await approvePost(m,r,item,t.v.security,before,after,en)
  await statement(r,q.number,q.delta,q.number,en)
  if(q===quotes.pair) {
    await statement(r,q.number,q.delta,q.number,!en)
    for(const lang of [false,true]) await statement(read,q.number+'-reader',q.delta,q.number,lang)
  }
  await visibility(read,t,'posted',en)
  const again={original:item.id,number:'DUP-'+q.number,day,memo:'QA duplicate'}
  for(const c of [r,read,ir,admin]) await api(c,'reverse',again,403)
  const undo=await reverse(m,t,!en)
  await snapshot(r,q.number+' 冲销申请待复核',...after)
  await approvePost(m,r,undo,t.v.security,after,restored,!en)
  await api(m,'reverse',again,409)
  await api(m,'mark_submit',t.params,409)
  await statement(r,undo.number,zero,'',!en)
  if(q===quotes.pair) await statement(r,undo.number,zero,'',en)
  await visibility(read,t,'reversed',!en)
}


const returnReason='QA 补充估值日的收盘依据'
const certificate=(c,no)=>c.box.locator('details.marks-certificate').filter({hasText:no})
async function noEntry({m,r,read,ir},q,accept) {
  const start=await snapshot(r,q.number+' 核对前',7,[0])
  const t=await draft(m,q)
  if(accept) {
    const old=certificate(m,quotes.cost.number)
    await old.locator('summary').click()
    check('经办重提可回读退回原因',(await old.innerText()).includes(returnReason))
  }
  const item=await submit(m,t,accept)
  const decision={id:item.id,signature:item.signature,accept:true,note:''}
  for(const c of [m,read,ir]) await api(c,'mark_decide',decision,403)
  await api(r,'mark_decide',{...decision,fund:funds.pair},404)
  await api(r,'mark_decide',{...decision,signature:'0'.repeat(64)},409)
  await api(r,'mark_decide',{...decision,accept:false},422)
  const current=await marks(m)
  const own=certificate(m,q.number)
  await own.locator('summary').click()
  check('原经办无自审按钮',[current.certificates[0].status,await own.locator('button').count()],['pending',0])
  const pending=await marks(r,accept)
  const cert=pending.certificates.find(x=>x.id===item.id)
  check('复核人收到核对原件、签名和当前状态',[cert?.maker===m.id,cert?.status,cert?.current,
    cert?.signature===item.signature,equal(cert?.security,t.v.security)], [true,'pending',true,true,true],true)
  const pane=certificate(r,q.number)
  await evidence(r,pane,t.v.security,accept)
  if(accept) {
    await button(pane,'Approve no entry').click()
    check('明确逐只无差额及不生成凭证',(await pane.innerText()).includes('No journal will be created.'))
  } else {
    await button(pane,'退回').click()
    const reason=pane.locator('input')
    await reason.fill('   ')
    check('空白说明禁止确认退回',await button(pane,'确认退回').isDisabled())
    await reason.fill(returnReason)
  }
  await r.p.setViewportSize(narrow)
  const confirm=button(pane,accept?'Confirm approval':'确认退回')
  await screen(r,q.number+'-decide',confirm)
  const [{data:done,res},fresh]=await Promise.all([response(r,'mark_decide',()=>confirm.click()),
    call(r,'mark_state',()=>{}),call(r,'state',()=>{}),call(r,'ledger',()=>{})])
  const selected=fresh.certificates.find(x=>x.id===item.id)
  const status=accept?'approved':'returned', note=accept?'':returnReason
  check('核对结果与复核人',[done.status,done.noEntry,selected?.status,selected?.checker,selected?.note],
    [status,true,status,users.review,note])
  check('确认请求绑定原记录、理由和签名',equal(res.request().postDataJSON(),{...decision,accept,note,fund:r.fund,asUser:r.id,asDuty:''}))
  await pane.locator('summary').filter({hasText:accept?'Approved':'已退回'}).waitFor()
  await screen(r,q.number+'-result',pane.locator('summary'))
  await api(r,'mark_decide',decision,409)
  const end=await snapshot(r,q.number+' '+status,7,[0],accept?q.number:'')
  check('免制证前后总账摘要与历史条数不变',[start.gl.signature===end.gl.signature,end.state.history.length],[true,2])
  if(accept) {
    check('零差额核准与财报签名一致',end.fin.securityReviews[0].signature===item.signature)
    await statement(r,'no-entry',[0],q.number,true)
  }
  const rs=await marks(read,accept)
  check('只读看不到核对证据',[!!rs.certificates?.length,await read.box.locator('.marks-certificate').count()],[false,0])
  for(const body of [rs,await api(read,'state'),await api(read,'financials',{month})]) {
    const raw=JSON.stringify(body)
    check('只读无核对签名、说明及退回意见',![t.v.signature,t.v.security.signature,item.signature,q.source,returnReason].some(x=>raw.includes(x)))
  }
}
function audit() {
  const db=report.database=python(String.raw`
assert dbfile.is_file() and dbfile.resolve().parent==work/'data'
with closing(sqlite3.connect(dbfile.as_uri()+'?mode=ro',uri=True)) as db:
    def allrows(sql):
        return db.execute(sql).fetchall()
    result=dict(checks=allrows('pragma integrity_check'),fk=allrows('pragma foreign_key_check'),
      journals=allrows("""select f.name,a.number,p.seq,p.day,a.creator!=a.reviewer,a.reviewer=p.actor,
        json_extract(a.payload,'$.amount'),json_array_length(a.payload,'$.lines'),
        json_extract(a.payload,'$.security.number'),json_extract(a.payload,'$.reverse_security.number')
        from actions a join postings p on p.item=a.id join funds f on f.id=a.fund
        where json_type(a.payload,'$.security')='object' or json_type(a.payload,'$.reverse_security')='object'
        order by f.name,p.seq"""),
      counts=allrows("select f.name,count(p.seq) from funds f left join postings p on f.id=p.fund group by f.id order by f.name"),
      certs=allrows("""select f.name,c.number,d.accepted,c.maker!=d.reviewer,d.note,
        json_extract(c.payload,'$.noEntry'),json_array_length(c.payload,'$.lines')
        from security_checks c join funds f on f.id=c.fund left join security_decisions d on c.id=d.certificate
        order by c.rowid"""),
      decisions=allrows("""select a.action,g.role,a.ref from audit a join grants g on a.actor=g.user and a.fund=g.fund
        where a.action like '%证券估值核对' order by a.seq"""))
    print(json.dumps(result))
`)
  const main='QA Securities 08 main', pair='QA Securities 08 pair'
  check('SQLite 完整性与外键',[db.checks,db.fk],[[['ok']],[]])
  check('三基金已过账笔数',db.counts,[[main,7],['QA Securities 08 outside',0],[pair,6]])
  check('持久化估值、冲销、过账序号及独立复核',db.journals,
    [[main,4,quotes.up],[main,6,quotes.loss],[pair,5,quotes.pair]].flatMap(([fund,seq,q])=>
      [false,true].map(undo=>[fund,(undo?'R-':'')+q.number,seq+Number(undo),day,1,1,
        amount(q.delta),q.delta.length*2,undo?null:q.number,undo?q.number:null])))
  check('独立核对及免制证零行',db.certs,[[main,quotes.cost.number,0,1,returnReason,1,0],[main,quotes.same.number,1,1,'',1,0]])
  check('签核审计角色和顺序',db.decisions,[['提交证券估值核对','prepare',quotes.cost.number],['退回证券估值核对','review',quotes.cost.number],
    ['提交证券估值核对','prepare',quotes.same.number],['核准证券估值核对','review',quotes.same.number]])
}

async function main() {
  console.log(run)
  let roles
  await scenario('S01 合成组织、成交与五岗登录',async()=>{
    await start()
    const m=await login('prepare'), r=await login('review'), read=await login('read'), ir=await login('ir'), admin=await login('admin')
    check('五个独立浏览器身份',new Set([m.id,r.id,read.id,ir.id,admin.id]).size,5,true)
    const initial=await snapshot(r,'初始',3,[0])
    check('购入原件及行号',[initial.gl.entries[2].je.sourceRows[0].source_id===report.sources[0].sha256,
      initial.gl.entries[2].je.sourceRows[0].source_row],[true,2])
    roles={m,r,read,ir,admin}
  })
  if(!roles) return
  await scenario('S02 美元升值、权限、过账与原日冲销',()=>cycle(roles,quotes.up,3,true))
  await scenario('S03 人民币减值、过账与原日冲销',()=>cycle(roles,quotes.loss,5,false))
  await scenario('S04 按成本免制证及退回',()=>noEntry(roles,quotes.cost,false))
  await scenario('S05 同市值重提及核准',()=>noEntry(roles,quotes.same,true))
  await scenario('S06 双持仓反序 TSV 及零净额制证',async()=>{
    const {m,r,read}=roles
    for(const c of [m,r,read]) await switchFund(c,'pair')
    await snapshot(r,'双证券初始',4,[0,0])
    await cycle(roles,quotes.pair,4,true)
    await switchFund(r,'main')
    const original=await snapshot(r,'返回原基金',7,[0],quotes.same.number)
    check('原基金未混入第二基金凭证',original.state.history.map(x=>x.number).sort(),[quotes.loss.number,quotes.up.number])
  })
}
main().catch(e=>check('运行错误',safe(e.message),'')).finally(async()=>{
  await stop()
  if(report.sources) await scenario('S07 只读回查过账、免制证及审计',audit)
  const end=fingerprints()
  report.changed=[...new Set([...Object.keys(report.build),...Object.keys(end)])].filter(k=>report.build[k]!==end[k])
  check('验收期间程序及测试文件未变',report.changed,[])
  check('全部五个估值接口已成功执行',[...new Set(report.http.filter(x=>x[3]===200 && x[2].startsWith('mark_')).map(x=>x[2]))].sort(),
    ['mark_decide','mark_excel','mark_preview','mark_state','mark_submit'])
  check('五份底稿已下载并回读',report.downloads.length,5)
  check('同名证券的中英文 XLSX 和 PDF 都已回读',report.statements.map(x=>x.name).sort(),
    ['MB08-PAIR-en.pdf','MB08-PAIR-en.xlsx','MB08-PAIR-zh.pdf','MB08-PAIR-zh.xlsx'])
  check('下载文件与读回摘要一致',[...report.statements,...report.downloads].every(x=>
    sha(fs.readFileSync(out('downloads',x.name)))===x.sha256))
  check('所有截图不重名、可回读',new Set(report.screens.map(x=>x.file)).size===report.screens.length &&
    report.screens.every(x=>sha(fs.readFileSync(out('screens',x.file)))===x.sha256))
  report.end=new Date().toISOString()
  report.passed=report.failures.length===0 && report.scenarios.length===7
  save()
  console.log('通过断言',report.checks.length,'失败',report.failures.length,'截图',report.screens.length,'估值底稿',report.downloads.length,'财报草稿',report.statements.length)
  if(!report.passed) process.exitCode=1
})
