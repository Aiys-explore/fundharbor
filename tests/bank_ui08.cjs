// B08-01..11. Run from chengxu: node tests/bank_ui08.cjs [unpacked FundHarbor root]
'use strict'
const fs = require('node:fs')
const path = require('node:path')
const {spawn, execFileSync} = require('node:child_process')
const {createInterface} = require('node:readline')
const {once} = require('node:events')
const {createHash} = require('node:crypto')
const {isDeepStrictEqual} = require('node:util')
const repo = path.resolve(__dirname, '..')
const root = path.resolve(process.argv[2] || repo)
const qa = path.join(repo, '.qa', 'bank-ui08')
fs.mkdirSync(qa, {recursive:true})
const work = fs.mkdtempSync(path.join(qa, 'run-'))
const out = name => path.join(work,name)
for (const dir of ['screens','downloads','temp']) fs.mkdirSync(out(dir))
Object.assign(process.env,{TEMP:out('temp'),TMP:out('temp'),TMPDIR:out('temp'),PYTHONDONTWRITEBYTECODE:'1'})
const {chromium} = require(require.resolve('playwright',{paths:[__dirname,
  path.join(process.env.USERPROFILE,'.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules')]}))
const py = path.join(root,'runtime','python.exe')
const childOptions = {cwd:repo,windowsHide:true,env:process.env}
const month = '2026-08', fundName = 'Harbor I', desktop = {width:1480,height:1020}
const names = {prepare:'Maker 01',review:'Reviewer 02',read:'Reader 04',ir:'Delivery 03',admin:'Admin 05'}
const report = {root,started:new Date().toISOString(),month,fundName,checks:[],failures:[],denials:[],http:[],layout:[],screens:[]}
const save = () => fs.writeFileSync(out('results.json'),JSON.stringify(report,null,2)+'\n')
const sha = data => createHash('sha256').update(data).digest('hex')
const hashes = () => Object.fromEntries(['static/ui.js','static/ui.css','server.py','core.py','demo.py',
  'business.py','team.py','flow.py','ledger.py','bank_match.py','accounts.py','basis.py','je_link.py','je_workspace.py','native_books.py'].map(f=>[f,sha(fs.readFileSync(path.join(root,'app',f)))]))
const safe = s => String(s).replace(/https?:\/\/\S+|#[\w-]{18,}/g,'[local]').slice(0,550)
let phase = '启动', server, browser, baseURL, origin, fund, other
function step(s) { phase=s; console.log(s); save() }
function check(name,actual,expected=true,required=false) {
  const ok=isDeepStrictEqual(actual,expected)
  report[ok?'checks':'failures'].push({phase,name,actual,...ok?{}:{expected}})
  if(!ok) {
    console.error('FAIL',name,safe(JSON.stringify({actual,expected})))
    if(required) throw Error(name)
  }
}
const endpoint = req => new URL(req.url()).pathname.slice(5)
const allowed = new Set(['status','training','state','session','manual','decision','post','ledger','close',
  'duty_grant','switch_duty','duty_revoke','je_overview','bank_overview','bank_template','bank_columns',
  'bank_preview','bank_submit','bank_detail','bank_review','bank_excel',
  'basis_state','basis_preview','basis_submit','je_preview','je_submit','je_review','je_post'])
const b = (c,k) => c.p.locator('[data-bank="'+k+'"]')
const button = (el,name) => el.getByRole('button',{name,exact:true})
const idle = c => c.bank.locator('fieldset:enabled').first().waitFor()
async function start() {
  report.files=hashes()
  execFileSync(py,['-B',path.join(__dirname,'test_bank_roles08.py'),'--fresh-demo',out('demo')],childOptions)
  server=spawn(py,['-B',path.join(root,'app/server.py'),'--demo','--headless','--data',out('demo')],childOptions)
  server.stderr.on('data',()=>check('样例服务错误输出',true,false))
  baseURL=await new Promise((resolve,reject)=>{
    const t=setTimeout(()=>reject(Error('样例服务启动超时')),30000)
    createInterface({input:server.stdout}).once('line',line=>{clearTimeout(t); resolve(line.trim())})
    server.once('error',()=>{clearTimeout(t); reject(Error('随包 Python 无法启动'))})
    server.once('exit',()=>{clearTimeout(t); reject(Error('服务提前退出'))})
  })
  if(!/^http:\/\/127\.0\.0\.1:\d+\/#[\w-]+$/.test(baseURL)) throw Error('样例服务地址异常')
  origin=new URL(baseURL).origin
  browser=await chromium.launch({channel:'chrome',headless:true,downloadsPath:out('temp'),env:process.env,
    args:['--disable-background-networking','--no-proxy-server','--log-file='+out('temp/chrome.log')]})
  report.chrome=browser.version()
}
async function stop() {
  try { if(browser) await browser.close() }
  finally {
    if(server?.pid && server.exitCode===null && server.signalCode===null) {
      const exit=once(server,'exit')
      server.kill()
      await exit
    }
    report.stopped={chrome:!browser?.isConnected(),server:!!server?.pid && (server.exitCode!==null || server.signalCode!==null)}
  }
}
async function language(c,lang) {
  if(await c.p.locator('html').getAttribute('lang')!==lang) {
    await c.p.locator('.locale:visible').first().click()
    await c.p.locator('html[lang="'+lang+'"]').waitFor()
  }
}
async function call(c,ep,action,status=200,reason) {
  c.negative=status===200?null:ep
  try {
    const [r]=await Promise.all([c.p.waitForResponse(r=>endpoint(r)===ep),action()])
    const body=r.headers()['content-type']?.includes('json')?await r.json():null
    check(c.who+' '+ep+' HTTP',r.status(),status,true)
    if(status!==200) {
      report.denials.push({phase,role:c.who,ep,status,error:safe(body?.error)})
      check(ep+' 拒绝原因',reason.test(body?.error||''),true,true)
    }
    return body
  } finally { c.negative=null }
}
// Only the app's constant request marker is reused. Cookies stay inside each browser context.
function api(c,ep,params={},status=200,reason) {
  const data={fund,asUser:c.id,asDuty:c.duty,...params}
  return call(c,ep,()=>c.p.evaluate(async ({ep,data,marker})=>{
    const r=await fetch('/api/'+ep,{method:'POST',headers:{'Content-Type':'application/json',[marker]:'1'},body:JSON.stringify(data)})
    await r.arrayBuffer()
  },{ep,data,marker:c.marker}),status,reason)
}
async function login(who) {
  const p=await browser.newPage({viewport:desktop,timezoneId:'Asia/Shanghai',locale:'en-US',
    serviceWorkers:'block',reducedMotion:'reduce',acceptDownloads:true})
  const c={p,bank:p.locator('.bank-match'),who,duty:'',fundSelect:p.locator('.fundline select').first()}
  p.setDefaultTimeout(8500)
  p.on('pageerror',e=>check(who+' 页面异常',safe(e.message),''))
  p.on('console',m=>{if(/same key|unique .key.|duplicate key/i.test(m.text()))check(who+' 重复键',true,false)})
  p.on('response',r=>{
    if(!new URL(r.url()).pathname.startsWith('/api/'))return
    const ep=endpoint(r), status=r.status()
    report.http.push([phase,who,ep,status])
    if(status>=400 && !(ep==='state' && !c.id && status===401) && c.negative!==ep)
      check(who+' 意外错误 '+ep,status,200)
  })
  await p.context().route('**/*',route=>{
    const req=route.request(),u=new URL(req.url()),ep=endpoint(req)
    const permitted=u.pathname.startsWith('/api/')
      ? allowed.has(ep) || (ep==='native_trial' && (req.postDataJSON().catalog===true || req.postDataJSON().book_id===nativeBook))
      : ['/','/ui.js','/ui.css','/favicon.ico'].includes(u.pathname)
    if(u.origin!==origin || !permitted) {
      check('拒绝无关请求',u.origin===origin?u.pathname:'非回环地址','仅验收请求')
      return route.abort()
    }
    if(ep==='training') c.marker=Object.keys(req.headers()).find(h=>h.startsWith('x-') && req.headers()[h]==='1')
    if(ep==='bank_submit' || ep==='bank_review') {
      const data=req.postDataJSON()
      check(who+' '+ep+' 基金、用户与工作角色',[data.fund===fund,data.asUser===c.id,data.asDuty===c.duty],[true,true,true])
    }
    return route.continue()
  })
  await p.goto(baseURL)
  await p.locator('.ids button').first().waitFor()
  await language(c,'en')
  let state=await call(c,'state',()=>p.locator('.ids button').filter({hasText:names[who]}).click())
  check(who+' 样例身份',!!state.id && !!c.marker,true,true)
  c.id=state.id
  await p.locator('[aria-busy=false] .fundline .kicker').filter({hasText:names[who]}).waitFor()
  if(who==='admin')check('管理岗',!!state.admin,true,true)
  else {
    fund??=state.funds.find(x=>x.name===fundName)?.id
    other??=state.funds.find(x=>x.name==='Keel Opportunities')?.id
    if(!fund || !other) throw Error('缺少指定合成基金')
    if(state.fund!==fund)state=await switchFund(c,fund)
    check(who+' 基础角色、基金和范围',[state.role,state.fund===fund,state.scope],[who,true,'all'],true)
  }
  return c
}
async function switchFund(c,id) {
  const result=await call(c,'state',()=>c.fundSelect.selectOption(id))
  await c.p.locator('[aria-busy=false] .fundline select option:checked').first().waitFor({state:'attached'})
  check('切换基金',result.fund===id,true,true)
  return result
}
async function setMonth(c,m) {
  const field=c.p.locator('.linehead input[type=month]')
  await field.waitFor()
  if(await field.inputValue()!==m) {
    const gl=await call(c,'ledger',()=>field.fill(m))
    check('账期切换',gl.month,m,true)
    await field.waitFor()
  }
}
async function ledger(c) {
  await language(c,'en')
  await call(c,'ledger',()=>button(c.p.locator('nav'),'Ledger').click())
  await setMonth(c,month)
}
async function expand(c) {
  const accounting=c.p.locator('.je-title').filter({hasText:'JE 0092'})
  if(await accounting.getAttribute('aria-expanded')==='false') await call(c,'je_overview',()=>accounting.click())
  await b(c,'toggle').waitFor()
  check('对账默认折叠',await b(c,'toggle').getAttribute('aria-expanded'),'false')
  const catalog=await call(c,'bank_overview',()=>b(c,'toggle').click())
  await idle(c)
  return catalog
}
const manual=(n,amount,day='03',expense=false)=>({number:'B08-'+n,day:month+'-'+day,memo:'Synthetic '+n,
  lines:[{side:'D',account:expense?'银行手续费':'银行存款',amount},{side:'C',account:expense?'银行存款':'利息收入',amount}]})
async function post(r,item) {
  await api(r,'decision',{id:item.id,version:1,accept:true})
  const result=await api(r,'post',{id:item.id,version:2})
  return {id:item.id,seq:result.seq}
}
async function seed(m,r) {
  const first=await post(r,await api(m,'manual',manual('A','10.00')))
  const second=await post(r,await api(m,'manual',manual('B','10.00')))
  const fee=await post(r,await api(m,'manual',manual('FEE','1.25','04',true)))
  const late=await api(m,'manual',manual('LATE','3.50','05'))
  const gl=await api(r,'ledger',{month,precheck:true})
  check('未过账不计入当月试算',[gl.blocked,gl.debit,gl.credit,gl.entries.length],[['B08-LATE'],2125,2125,3])
  await ledger(m)
  const catalog=await expand(m)
  const a=catalog.accounts.find(a=>a.account==='银行存款' && !a.book && a.currency==='CNY')
  check('初始银行存款（分）',[a?.opening,a?.closing,a?.count,catalog.batches.length],[1500000000,1500001875,3,0],true)
  return {first,second,fee,late,account:a.id}
}
async function run() {
  console.log('QA',path.relative(repo,work))
  try {
    await start()
    step('B08-01 · 合成分录、会话与总账')
    const m=await login('prepare'),r=await login('review')
    const fixture=await seed(m,r)
    const reader=await login('read'),ir=await login('ir'),admin=await login('admin')
    check('五名独立用户',new Set([m,r,reader,ir,admin].map(c=>c.id)).size,5,true)
    await scenario(m,r,reader,ir,admin,fixture)
    check('验收过程使用同一构建',isDeepStrictEqual(hashes(),report.files))
  } catch(e) {
    check('执行中断',safe(e.stack),null)
  } finally {
    await stop()
    report.finished=new Date().toISOString()
    report.summary={passed:report.checks.length,failed:report.failures.length,denied:report.denials.length,
      screens:report.screens.length,layouts:report.layout.length,stopped:report.stopped}
    save()
    console.log(JSON.stringify(report.summary))
    if(report.failures.length)process.exitCode=1
  }
}


async function download(c,kind,file) {
  const [d]=await Promise.all([c.p.waitForEvent('download'),b(c,kind).click()])
  const target=out('downloads/'+file)
  await d.saveAs(target)
  await idle(c)
  const result=JSON.parse(execFileSync(py,['-B','-c',[
    'import json,sys,openpyxl',
    'wb=openpyxl.load_workbook(sys.argv[1],data_only=False)',
    'sheets={s.title:list(s.values) for s in wb}',
    'formulas=sum(c.data_type in ("f","e") for s in wb for row in s for c in row)',
    'print(json.dumps(dict(sheets=sheets,formulas=formulas),ensure_ascii=True))',
    'wb.close()'
  ].join('\n'),target],{...childOptions,encoding:'utf8'}))
  check(file+' 工作簿公式和错误数',result.formulas,0)
  return {sheets:result.sheets,path:target,name:d.suggestedFilename()}
}
async function layout(c,label,width,area=c.bank,saveImage=false) {
  const p=c.p
  await p.setViewportSize(width===desktop.width?desktop:{width,height:844})
  await p.locator('.toast').waitFor({state:'hidden'})
  await area.waitFor()
  await p.mouse.move(1,1)
  const info=await area.evaluate(async el=>{
    await document.fonts.ready
    await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))
    const root=document.documentElement, overflow=[], tables=[]
    for(const n of [el,...el.querySelectorAll('fieldset,.bm-scroll,.table,.flex,.bm-columns,.bm-file,.bm-record,.note,.opt,.tick,button,summary')]) {
      if(!n.clientWidth || n.scrollWidth<=n.clientWidth+1)continue
      const desc=[n.className||n.tagName,n.clientWidth,n.scrollWidth]
      if(n.matches('.table') && ['auto','scroll'].includes(getComputedStyle(n).overflowX)) {
        const x=n.scrollLeft
        n.scrollLeft=n.scrollWidth
        tables.push([n.clientWidth,n.scrollWidth,n.scrollLeft>0])
        n.scrollLeft=x
      } else overflow.push(desc)
    }
    const wrapped=[],clipped=[]
    let amounts=0
    for(const node of el.querySelectorAll('tbody td,tbody td small')) {
      if(!node.getClientRects().length || !/^(?:CNY\s+)?[−-]?[\d,]+\.\d\d$/.test(node.textContent.trim()))continue
      const td=node.closest('td'),range=document.createRange()
      range.selectNodeContents(node)
      const rects=[...range.getClientRects()].filter(x=>x.width>0)
      const lines=new Set(rects.map(x=>Math.round(x.top)))
      const label=td.closest('table').rows[0].cells[td.cellIndex].textContent
      const bounds=td.getBoundingClientRect()
      amounts++
      if(lines.size>1)wrapped.push([label,node.textContent,lines.size])
      if(!rects.length || rects.some(x=>x.left<bounds.left-1 || x.right>bounds.right+1))clipped.push([label,node.textContent])
    }
    const rect=el.getBoundingClientRect()
    return {viewport:root.clientWidth,page:root.scrollWidth,left:Math.floor(rect.left),right:Math.ceil(rect.right),
      overflow,tables,amounts,wrapped,clipped,lang:root.lang}
  })
  report.layout.push({label,width,...info})
  check(label+' '+width+' 金额不跨行',info.wrapped,[])
  if(area===c.bank)check(label+' '+width+' 金额完整显示',[info.amounts>0,info.clipped],[true,[]])
  check(label+' '+width+' 页面与控件边界',[info.page<=info.viewport+1,info.left>=-1,info.right<=info.viewport+1,info.overflow],[true,true,true,[]])
  check(label+' '+width+' 表格内部滚动',info.tables.every(t=>t[2]))
  if(saveImage) {
    const name=label+'-'+width+'.png'
    await area.screenshot({path:out('screens/'+name),animations:'disabled',caret:'hide'})
    report.screens.push(name)
    if(width===320 && info.tables.length) {
      const tables=area.locator('.bm-scroll .table')
      await tables.evaluateAll(list=>list.forEach(t=>{t.scrollLeft=t.scrollWidth}))
      const right=label+'-'+width+'-right.png'
      await area.screenshot({path:out('screens/'+right),animations:'disabled',caret:'hide'})
      report.screens.push(right)
      await tables.evaluateAll(list=>list.forEach(t=>{t.scrollLeft=0}))
    }
  }
}
async function sizes(c,name,shots=[],area=c.bank) {
  for(const w of [desktop.width,390,320])await layout(c,name,w,area,shots.includes(w))
  await c.p.setViewportSize(desktop)
}
const filePayload=(name,text)=>({name,mimeType:'text/csv',buffer:Buffer.from('\uFEFF'+text,'utf8')})
const rows=['A,2026-08-03,CNY,10.00,00081,','A,2026-08-03,CNY,10.00,00082,',
  'A,2026-08-04,CNY,-1.25,=1+2,','A,2026-08-03,CNY,10.01,00084,15000028.76']
const headers=['Acct08','ValueDay','ISO','Movement','BankID','EndAmount']
const csv=filePayload('Bank-August.csv',[headers,...rows].join('\r\n'))
const customColumns=Object.fromEntries(['account','day','currency','amount','reference','balance'].map((k,i)=>[k,headers[i]]))
const explanation='Open 3.50 and 10.01 / B08'
const reviewNote='Checked B08'
async function upload(c,file,status=200,reason) {
  const result=await call(c,'bank_columns',()=>b(c,'file').setInputFiles(file),status,reason)
  await idle(c)
  if(status===200)await b(c,'preview').waitFor()
  return result
}
async function account(c) {
  await b(c,'account').first().check()
  await b(c,'alias').fill('A')
}
async function preview(c,status=200,reason) {
  const v=await call(c,'bank_preview',()=>b(c,'preview').click(),status,reason)
  await idle(c)
  if(status===200) await c.bank.locator('.bm-source').waitFor()
  else await c.bank.getByRole('alert').waitFor()
  return v
}
async function changeInputs(c) {
  await button(c.bank,'Change inputs').click()
  await b(c,'file').waitFor()
}
async function imports(c) {
  step('B08-02 · 中英文样表、导入、拒绝歧义、上下文切换')
  for(const lang of ['zh-CN','en']) {
    await language(c,lang)
    const en=lang==='en', title=en?'Statement':'银行流水'
    check('面板标题 '+lang,(await b(c,'toggle').innerText()).includes(en?'Bank reconciliation':'银行对账'))
    const d=await download(c,'template','template-'+lang+'.xlsx')
    check('样表 '+lang,[d.name,Object.keys(d.sheets),d.sheets[title]],['Bank-template-2026-08.xlsx',[title],[
      en?['Account','Date','Currency','Amount','Reference','Closing balance']:['账户','日期','币种','金额','引用','期末余额'],
      ['A','2026-08-03','CNY',10,'DEMO-001',null],['A','2026-08-04','CNY',-1.25,'DEMO-002',8.75]]])
    await upload(c,d.path)
    if(!en) {
      check('未选账户不可试算',await b(c,'preview').isDisabled())
      await account(c)
    }
    const trial=await preview(c)
    check('样表回读及候选 '+lang,[trial.rows.map(r=>r.amount),trial.rows.map(r=>r.candidates.length),trial.accounts[0].bank],[[1000,-125],[2,1],875])
    await language(c,'en')
    await changeInputs(c)
  }
  // Derive invalid test inputs from the downloaded synthetic template, without Office.
  execFileSync(py,['-B','-c',[
    'import sys,openpyxl',
    'wb=openpyxl.load_workbook(sys.argv[1])',
    'wb.active["D2"]="=5+5"',
    'wb.save(sys.argv[2])',
    'wb.active["D2"]=10',
    'wb.create_sheet("Other")',
    'wb.save(sys.argv[3])',
    'wb.close()'
  ].join('\n'),out('downloads/template-en.xlsx'),out('temp/formula.xlsx'),out('temp/multiple.xlsx')],childOptions)
  await upload(c,out('temp/formula.xlsx'),422,/Formula or error at row 2/)
  await upload(c,out('temp/multiple.xlsx'),422,/one visible worksheet/)
  await upload(c,filePayload('duplicate.csv','Date,DATE\nx,y'),422,/Duplicate or empty header/)
  check('重复列名不保留试算入口',await b(c,'preview').count(),0)
  check('英文错误',(await c.bank.getByRole('alert').innerText()).includes('Duplicate or empty header'))
  await language(c,'zh-CN')
  check('中文错误',(await c.bank.getByRole('alert').innerText()).includes('列名重复'))
  await language(c,'en')
  for(const [name,body,status,why] of [
    ['month','A,2026-07-03,CNY,10,REF,',422,/Date outside period/],
    ['repeated',rows.slice(0,2).map(()=>rows[0]).join('\n'),409,/Duplicate source/],
    ['ambiguous','A,2026-08-03,CNY,10,1,REF,',422,/debit and credit/]
  ]) {
    const title='Account,Date,Currency,'+(name==='ambiguous'?'Inflow,Outflow':'Amount')+',Reference,Closing balance'
    await upload(c,filePayload(name+'.csv',title+'\n'+body))
    await preview(c,status,why)
    check(name+' 未产生送审入口',await b(c,'submit').count(),0)
  }
  await upload(c,filePayload('split.csv','Account,Date,Currency,Inflow,Outflow,Reference,Closing balance\nA,2026-08-04,CNY,,1.25,FEES,'))
  const trial=await preview(c)
  check('收支分列还原负号和缺失余额',[trial.rows[0].amount,trial.rows[0].candidates.length,trial.accounts[0].difference],[-125,1,null])
  await setMonth(c,'2026-07')
  const july=await expand(c)
  const sample=await download(c,'template','template-july.xlsx')
  check('月份切换后样表日期',[sample.name,sample.sheets.Statement[1][1]],['Bank-template-2026-07.xlsx','2026-07-03'])
  check('月份隔离',[july.accounts[0].closing,july.batches.length,await b(c,'alias').count(),await c.bank.locator('.bm-source').count()],[1500000000,0,0,0])
  await account(c)
  await upload(c,csv)
  await switchFund(c,other)
  await ledger(c)
  const another=await expand(c)
  check('基金隔离',[another.batches.length,await b(c,'alias').count(),await b(c,'preview').count(),await c.bank.locator('.bm-source').count()],[0,0,0,0])
  await switchFund(c,fund)
  await ledger(c)
  check('试算未保存',(await expand(c)).batches.length,0)
}

function voucher(item,line=1) {return 'JE-'+String(item.seq).padStart(6,'0')+' / '+line}
function review(batch) {return {id:batch.id,signature:batch.signature,accept:true,ack:true,note:reviewNote}}
function packet(f) {
  return {month,filename:csv.name,file:csv.buffer.toString('base64'),columns:customColumns,accounts:[{id:f.account,alias:'A'}]}
}
async function choose(c,f,second) {
  const note=second?explanation:'Open 10.01 / B08'
  await account(c)
  await upload(c,csv)
  const fields=c.bank.locator('.bm-columns select')
  check('自定义列未映射禁止试算',await b(c,'preview').isDisabled())
  for(const [i,h] of headers.entries())await fields.nth(i).selectOption(h)
  await fields.nth(4).selectOption(headers[3])
  check('重复映射禁止试算',await b(c,'preview').isDisabled())
  await fields.nth(4).selectOption(headers[4])
  if(!second)await sizes(c,'mapping-en',[desktop.width,390])
  const trial=await preview(c)
  check('原件摘要及映射',[trial.sha256,trial.columns],[sha(csv.buffer),customColumns])
  check('文件行、金额和候选',trial.rows.map(x=>[x.row,x.amount,x.candidates.length]),
    [[2,1000,2],[3,1000,2],[4,-125,1],[5,1001,0]],true)
  const a=trial.accounts[0]
  check('期初、账面、银行、差额（分）',[a.opening,a.closing,a.bank,a.difference],
    [1500000000,second?1500002225:1500001875,1500002876,second?651:1001])
  const [a1,a2,fee]=[f.first.id+':1',f.second.id+':1',f.fee.id+':2']
  check('关联过账行',trial.rows.map(r=>r.candidates),[[a1,a2],[a1,a2],[fee],[]],true)
  const row=n=>b(c,'row-'+n)
  const values=()=>Promise.all([2,3,4].map(n=>row(n).inputValue()))
  check('多候选和唯一候选均未默认选定',await values(),['?','?','?'])
  check('只允许选凭证，不可改原币金额',await c.bank.locator('table input:visible').count(),0)
  const disallowed=()=>b(c,'submit').isDisabled()
  await b(c,'note').fill(note)
  check('未选择不能提交',await disallowed())
  await row(2).selectOption(a2)
  check('已选候选禁止复用',await row(3).locator('option[value="'+a2+'"]').isDisabled())
  await row(3).selectOption(a1)
  check('唯一候选仍须选择',await disallowed())
  await row(4).selectOption(fee)
  await b(c,'note').fill(' ')
  check('空白说明不能送审',await disallowed())
  await b(c,'note').fill(note)
  await language(c,'zh-CN')
  check('中文保留反序选择和差异说明',[await values(),await b(c,'note').inputValue(),await disallowed()],[[a2,a1,fee],note,false])
  const cn=await c.bank.innerText()
  check('中文候选和金额',['多笔','21.25','未匹配 1','待选 0',csv.name].every(s=>cn.includes(s)))
  if(second)await sizes(c,'selection-zh',[desktop.width,390])
  await language(c,'en')
  const en=await c.bank.innerText()
  check('英文切换保留凭证和选择',['Multiple','Gross value selected','21.25','Unmatched 1',voucher(f.second),voucher(f.fee,2)].every(s=>en.includes(s)))
  check('英文控件无未翻译提示',!/[\u4e00-\u9fff]/.test(en))
  const choices=Object.fromEntries(trial.rows.map((r,i)=>[r.key,[a2,a1,fee,''][i]]))
  const data={...packet(f),signature:trial.signature,choices,note}
  if(!second) {
    const ambiguous=Buffer.from([headers.concat('In','Out'),rows[0]+',10,0'].join('\n')).toString('base64')
    await api(c,'bank_preview',{...packet(f),file:ambiguous,columns:{...customColumns,inflow:'In',outflow:'Out'}},422,/Check column mapping/)
    const [one,two,three]=trial.rows.map(r=>r.key)
    const incomplete={...choices}
    delete incomplete[three]
    await api(c,'bank_submit',{...data,choices:incomplete},422,/Decide each/)
    await api(c,'bank_submit',{...data,choices:{...choices,[one]:choices[two]}},422,/duplicate selection/)
    await api(c,'bank_submit',{...data,choices:{...choices,[one]:fee}},422,/Invalid or duplicate/)
    await api(c,'bank_submit',{...data,note:''},422,/Explain differences/)
    await api(c,'bank_submit',{...data,file:Buffer.from(csv.buffer.toString().replace('10.01','10.02')).toString('base64')},409,/Trial changed/)
    check('拒绝后无新增批次',(await api(c,'bank_overview',{month})).batches.length,0)
  }
  const result=await call(c,'bank_submit',()=>b(c,'submit').click())
  await c.bank.locator('.bm-record').waitFor()
  check('经办送审状态及各项差异',[result.status,result.exposure,result.choices,result.unmatched,result.outstanding,result.gaps],
    ['pending',2125,choices,[trial.rows[3].key],second?[f.extra.id+':1']:[],true])
  check('经办无复核按钮',await b(c,'return').count(),0)
  await api(c,'bank_submit',data,409,/Pending review/)
  await api(c,'bank_review',review(result),403,/Reviewer only/)
  return result
}
async function detail(c,batch) {
  const btn=b(c,'detail').filter({hasText:batch.id.slice(0,8)})
  const data=await call(c,'bank_detail',()=>btn.click())
  await c.bank.locator('.bm-record').waitFor()
  await idle(c)
  check('打开指定批次',data.id,batch.id,true)
  return data
}
const sign=c=>button(c.bank,'Sign off')
async function stale(m,r,f,first) {
  step('B08-04 · 新过账、过期拦截与退回')
  f.extra=await post(r,f.late)
  await ledger(r)
  await expand(r)
  const old=await detail(r,first)
  check('过期批次可见，禁止核签',[old.stale,await b(r,'return').isDisabled(),await sign(r).isDisabled(),
    (await r.bank.innerText()).includes('Ledger changed')],[true,true,true,true])
  await b(r,'ack').check()
  check('确认差异后仍拦截过期核签',await sign(r).isDisabled())
  await api(r,'bank_review',review(first),409,/Ledger changed/)
  await api(r,'bank_review',{...review(first),accept:false,note:''},422,/Return reason/)
  const reason='New posting B08-LATE'
  await b(r,'note').fill(reason)
  const back=await call(r,'bank_review',()=>b(r,'return').click())
  check('保存退回说明',[back.status,back.reviewNote,back.reviewer===r.id],['returned',reason,true])
  await button(m.bank,'Back to batches').click()
  await call(m,'bank_overview',()=>button(m.bank,'Refresh').click())
  const returned=await detail(m,first)
  check('经办看到退回原因',[returned.status,returned.reviewNote],['returned',reason])
  await button(m.bank,'Import statement').click()
  const next=await choose(m,f,true)
  check('重新送审分配新批次',next.id!==first.id && next.signature!==first.signature)
  return next
}

async function duties(m,r,reader,ir,admin,batch) {
  step('B08-07 · 角色、基金、代理范围和限额')
  const params=review(batch)
  for(const c of [ir,admin]) {
    check(c.who+' 无总账和对账入口',[await button(c.p.locator('nav'),'Ledger').count(),await b(c,'toggle').count()],[0,0])
    for(const ep of ['bank_overview','bank_detail','bank_excel','bank_review'])
      await api(c,ep,{...params,month},403,/No bank access|管理账号/)
  }
  await api(m,'bank_detail',{fund:other,id:batch.id},404,/Unknown batch/)
  await api(m,'bank_overview',{month,asUser:r.id},409,/身份已切换/)
  for(const ep of ['bank_columns','bank_preview','bank_submit'])await api(r,ep,{},403,/Preparer only/)
  for(const ep of ['bank_template','bank_excel','bank_columns','bank_preview','bank_submit','bank_review'])
    await api(reader,ep,params,403,/No export|Preparer only|Reviewer only/)
  const day=offset=>new Date(Date.now()+28800000+offset*86400000).toISOString().slice(0,10)
  const grant=async(c,scope,limit='')=>(await api(admin,'duty_grant',{uid:c.id,scope,limit,role:'review',
    start:day(-1),end:day(1),reason:'Synthetic bank B08'})).id
  async function act(c,id) {
    const s=await api(c,'switch_duty',{id})
    c.duty=id
    check('代岗角色和会话绑定',[s.role,s.duty===id],[id?'review':c.who,true],true)
  }
  const self=await grant(m,'ledger')
  await act(m,self)
  await api(m,'bank_review',params,403,/Independent review required/)
  await api(m,'bank_overview',{month,asDuty:''},409,/Role changed/)
  await act(m,'')
  const restricted=await grant(reader,'operations')
  await act(reader,restricted)
  await api(reader,'bank_overview',{month},403,/Outside delegated scope/)
  await api(reader,'bank_detail',{id:batch.id},403,/Outside delegated scope/)
  const low=await grant(reader,'ledger','21.24')
  await act(reader,low)
  await switchFund(reader,other)
  await switchFund(reader,fund)
  await ledger(reader)
  await expand(reader)
  await detail(reader,batch)
  await b(reader,'ack').check()
  await b(reader,'note').fill('Limit')
  check('21.24 限额下核签与退回均禁用',[await sign(reader).isDisabled(),await b(reader,'return').isDisabled(),
    (await reader.bank.innerText()).includes('exceeds your current review limit')],[true,true,true])
  for(const accept of [true,false])await api(reader,'bank_review',{...params,accept},403,/Approval limit exceeded/)
  await api(admin,'duty_revoke',{id:low,reason:'B08 end'})
  await api(reader,'bank_review',params,403,/Role expired/)
  const state=await api(reader,'state')
  reader.duty=''
  check('撤权后恢复只读',[state.role,state.duty],['read',''])
  await api(reader,'bank_detail',{id:batch.id,asDuty:low},409,/Role changed/)
  await switchFund(reader,other)
  await switchFund(reader,fund)
  for(const id of [self,restricted])await api(admin,'duty_revoke',{id,reason:'B08 end'})
}
async function lock(m,r) {
  step('B08-08 · 真实关账检查与锁账')
  const gl=await api(r,'ledger',{month,precheck:true})
  check('关账前过账与借贷',[gl.blocked,gl.hardStops,gl.entries.length,gl.credit,gl.debit,!!gl.precheck],[[],[],4,2475,2475,true],true)
  report.lock={warnings:gl.warnings,precheck:gl.precheck,signature:gl.signature}
  if(gl.warnings.length)await api(r,'close',{month,signature:gl.signature,precheck:gl.precheck},409,/Confirm reporting gaps/)
  // The reviewer's ledger was opened after B08-LATE. No bank action may invalidate the GL signature.
  await button(r.p,'Close period').click()
  const dialog=r.p.getByRole('dialog')
  await dialog.getByRole('checkbox').check()
  const [closed,after]=await Promise.all([call(r,'close',()=>button(dialog,'Confirm close').click()),
    r.p.waitForResponse(res=>endpoint(res)==='ledger').then(res=>res.json())])
  await dialog.waitFor({state:'detached'})
  check('锁账截止日及签名',[closed.signature,after.signature,after.cutoff],[gl.signature,gl.signature,'2026-08-31'],true)
  check('页面锁账状态',[await button(r.p,'Close period').isDisabled(),(await r.p.locator('.stats').first().innerText()).includes('2026-08-31')],[true,true])
  await api(m,'manual',manual('LOCK','0.01'),409,/已锁期间/)
  return after
}

async function signoff(m,r,batch,locked,f) {
  step('B08-05 · 锁期内独立核签、取消、键盘与重复拦截')
  if(await b(r,'toggle').getAttribute('aria-expanded')==='false')await expand(r)
  else await call(r,'bank_overview',()=>button(r.bank,'Refresh').click())
  const pending=await detail(r,batch)
  check('锁账未改变待审快照',[pending.status,pending.stale,pending.signature,pending.exposure],['pending',false,batch.signature,2125])
  check('复核岗无导入和提交入口',[await b(r,'file').count(),await b(r,'submit').count()],[0,0])
  const params=review(batch)
  check('差异未确认时禁止核签',await sign(r).isDisabled())
  for(const ack of [false,'true'])await api(r,'bank_review',{...params,ack},422,/Acknowledge open items/)
  await api(r,'bank_review',{...params,signature:'outdated'},409,/Batch changed/)
  await b(r,'note').fill(reviewNote)
  await b(r,'ack').check()
  await sizes(r,'pending-en',[desktop.width,320])
  const dialog=r.p.getByRole('alertdialog')
  const cancel=button(dialog,'Cancel')
  const focused=loc=>loc.evaluate(el=>document.activeElement===el)
  await sign(r).click()
  await dialog.waitFor()
  check('确认框期间、笔数和人民币金额',(await dialog.innerText()).includes(month+' · 3 matches · CNY 21.25'))
  check('默认焦点在取消',await focused(cancel))
  await sizes(r,'confirm-en',[390],dialog)
  await cancel.click()
  await dialog.waitFor({state:'detached'})
  check('取消后回到核签按钮',await focused(sign(r)))
  check('关闭确认框不留决定',(await api(r,'bank_detail',{id:batch.id})).status,'pending')
  await sign(r).press('Enter')
  await dialog.waitFor()
  await r.p.keyboard.press('Tab')
  check('Tab 到确认核签',await focused(b(r,'approve')))
  const decisions=()=>report.http.filter(x=>x[2]==='bank_review' && x[3]===200).length
  const before=decisions()
  const signed=await call(r,'bank_review',async()=>{
    await b(r,'approve').press('Enter')
    await r.p.keyboard.press('Enter')
  })
  await dialog.waitFor({state:'detached'})
  await idle(r)
  check('重复回车仅有一次决定',decisions()-before,1)
  check('独立核签状态和说明',[signed.status,signed.maker===m.id,signed.reviewer===r.id,signed.reviewNote,signed.exposure],
    ['approved',true,true,reviewNote,2125])
  check('核签后按钮移除',[await sign(r).count(),await b(r,'return').count()],[0,0])
  await api(r,'bank_review',params,409,/Batch changed/)
  await api(m,'bank_preview',{...packet(f),filename:'renamed.csv'},409,/Already cleared/)
  const cleared=await api(m,'bank_preview',{...packet(f),file:Buffer.from(csv.buffer.toString().replace('00081','freshA')
    .replace('00082','freshB').replace('=1+2','freshC')).toString('base64')})
  check('新引用不可复用已核销分录',[cleared.rows.map(x=>x.candidates.length),cleared.entries.map(x=>x.state)],
    [[0,0,0,0],['cleared','cleared','cleared','open']])
  check('锁账后核签不改变总账任何字段',isDeepStrictEqual(await api(r,'ledger',{month}),locked))
  await language(r,'zh-CN')
  check('中文核签状态',(await r.bank.locator('.bm-record').innerText()).includes('已核签'))
  await layout(r,'approved-zh',desktop.width,r.bank,true)
  return signed
}
async function workpaper(r,f,batch) {
  step('B08-06 · 下载并逐行回读核签底稿')
  await api(r,'bank_excel',{id:batch.id,signature:'old'},409,/Refresh this batch/)
  const d=await download(r,'excel','signed.xlsx')
  check('下载文件名',d.name,'Bank-2026-08-'+batch.id.slice(0,8)+'.xlsx')
  check('对账表清单',Object.keys(d.sheets),['对账信息','余额差异','银行流水','总账分录'],true)
  const meta=Object.fromEntries(d.sheets['对账信息'])
  for(const [k,v] of Object.entries({'基金':fundName,'期间':month,'批次':batch.id,'状态':'已核签','经办':'经办01','复核':'复核02',
    '经办说明':explanation,'复核说明':reviewNote,'选定笔数':3,'选定分录人民币绝对额合计':21.25,
    '文件':csv.name,'文件 SHA-256':sha(csv.buffer),'批次 SHA-256':batch.signature}))check('工作簿 '+k,meta[k],v)
  for(const [key,value] of Object.entries(customColumns))check('来源列 '+key,meta['来源列 · '+key],value)
  check('工作簿余额和未达未匹配',d.sheets['余额差异'].slice(1),
    [['A','FH 运营账',null,'银行存款',null,'CNY',15000000,15000022.25,15000028.76,6.51,1,1]])
  const bank=d.sheets['银行流水'].slice(1),lines=d.sheets['总账分录'].slice(1)
  const va=voucher(f.first), vb=voucher(f.second), fee=voucher(f.fee,2), extra=voucher(f.extra)
  check('工作簿逐笔候选、原始文本与反序选择',bank.map(x=>x.slice(6,14)),[
    [2,month+'-03','00081',10,'已选',va+', '+vb,vb,10],
    [3,month+'-03','00082',10,'已选',va+', '+vb,va,10],
    [4,month+'-04','=1+2',-1.25,'已选',fee,fee,-1.25],
    [5,month+'-03','00084',10.01,'未匹配',null,null,null]])
  check('来源指纹',bank.map(x=>x[14]),batch.rows.map(x=>x.key))
  check('总账逐笔原币、人民币与流水行号',lines.map(x=>[x[6],x[8],...x.slice(10,14)]),[
    [va,'B08-A',10,10,'已选',3],[vb,'B08-B',10,10,'已选',2],[fee,'B08-FEE',-1.25,-1.25,'已选',4],
    [extra,'B08-LATE',3.50,3.50,'未达',null]])
  check('核销行反向追踪到凭证',bank.filter(x=>x[12]).every(x=>lines.some(y=>y[6]===x[12] && y[13]===x[6] && y[10]===x[9])))
}

async function readonly(c,first,batch) {
  step('B08-07 · 查询岗页面及接口脱敏')
  await ledger(c)
  const catalog=await expand(c)
  check('历史仅含重提核签与原退回记录',catalog.batches.map(x=>[x.id,x.status]),[[batch.id,'approved'],[first.id,'returned']])
  const data=await detail(c,batch)
  check('只读剔除文件、摘要、引用与说明',
    ['filename','columns','sha256','note','reviewNote','signature','choices'].every(k=>!(k in data)) &&
    data.rows.every(r=>!('reference' in r)) && data.accounts.every(a=>!('alias' in a)))
  check('只读无经办、复核及导出控件',await c.bank.locator('[data-bank]:not([data-bank=toggle])').count(),0)
  const text=await c.bank.innerText()
  check('只读页面保留核签结果且无敏感字段',text.includes('Signed') &&
    ![csv.name,explanation,reviewNote,'00081','=1+2',batch.signature,'undefined'].some(s=>text.includes(s)))
  await layout(c,'readonly-en',desktop.width,c.bank,true)
}
async function differences(m,r,f,locked) {
  step('B08-10 · 锁期内翻页、只签差异与双击')
  await language(r,'en')
  await button(m.bank,'Import statement').click()
  await account(m)
  const content=['Account,Date,Currency,Amount,Reference,Closing balance',rows[3].replace('15000028.76',''),
    ...Array.from({length:39},(_,i)=>'A,2026-08-21,CNY,0.01,SMALL-'+i+','),'A,2026-08-05,CNY,3.50,LATE,'].join('\n')
  const file=filePayload('open-items.csv',content)
  await upload(m,file)
  const trial=await preview(m)
  check('未核销的来源、已核销的分录与可选未达',[trial.rows.length,trial.rows[0].reference,
    trial.rows[40].candidates,trial.accounts[0].bank],[41,'00084',[f.extra.id+':1'],null])
  await b(m,'note').fill('Keep all open')
  check('下一页未决不能送审',await b(m,'submit').isDisabled())
  await button(m.bank,'Next').click()
  await b(m,'row-42').selectOption('')
  await button(m.bank,'Previous').click()
  await button(m.bank,'Next').click()
  check('跨页保留主动未匹配选择',[await b(m,'row-42').inputValue(),await b(m,'submit').innerText()],['','Submit differences only'])
  const pending=await call(m,'bank_submit',()=>b(m,'submit').click())
  check('仅差异批次不占已选金额',[pending.exposure,pending.unmatched.length,pending.outstanding.length],[0,41,1])
  await call(r,'bank_overview',()=>button(r.bank,'Refresh').click())
  await detail(r,pending)
  await b(r,'ack').check()
  await sign(r).click()
  const dialog=r.p.getByRole('alertdialog')
  check('差异核签须明确零笔和零金额',(await dialog.innerText()).includes('0 matches · CNY 0.00'))
  const requests=()=>report.http.filter(x=>x[2]==='bank_review').length
  const before=requests()
  const signed=await call(r,'bank_review',()=>b(r,'approve').dblclick())
  await dialog.waitFor({state:'detached'})
  await idle(r)
  check('双击确认仅一次核签',[requests()-before,signed.status,signed.exposure],[1,'approved',0])
  const again=await api(m,'bank_preview',{...packet(f),filename:file.name,file:file.buffer.toString('base64'),columns:trial.columns})
  check('仅签差异后原件仍可试算，未达可选',again.rows[40].candidates,[f.extra.id+':1'])
  check('差异批次未改变锁账快照',isDeepStrictEqual(await api(r,'ledger',{month}),locked))
  return signed
}
const nativeBook='FX08'
function currencies(accounts) {
  return accounts.map(x=>[x.book,x.code,x.currency,x.opening,x.closing,x.count]).sort((a,b)=>a[2].localeCompare(b[2]))
}
async function basisSubmission(m,state,number,rows) {
  const args={book:nativeBook,day:state.day,kind:state.kind,signature:state.signature,number,
    rows,holdings:[],source:'Synthetic B08 TB and rates'}
  const trial=await api(m,'basis_preview',args)
  return api(m,'basis_submit',{...args,previewSignature:trial.signature})
}
async function openingBalances(m,r,reader) {
  step('B08-11 · 期初承接、原币分户与月内交易')
  const july={month:'2026-07'}
  const state=await api(m,'basis_state',{book:nativeBook,day:'2026-07-31',kind:'opening'})
  check('期初全科目试算表（美元分）',[state.issues,state.rows.map(x=>[x.code,x.usd])],[[],[['100',1000],['300',-1000]]],true)
  const opening=await basisSubmission(m,state,'B08-OPEN',[
    {code:'100',account:'银行存款',currency:'USD',native:'5',usd:'5',cny:'35'},
    {code:'100',account:'银行存款',currency:'HKD',native:'39',usd:'5',cny:'35'},
    {code:'300',account:'期初权益',currency:'USD',native:'-10',usd:'-10',cny:'-70'}])
  check('期初送审未过账不进银行清单',(await api(reader,'bank_overview',july)).accounts,[])
  await api(r,'decision',{id:opening.id,version:1,accept:true})
  check('期初已批未过账仍无余额',(await api(m,'bank_overview',july)).accounts,[])
  await api(r,'post',{id:opening.id,version:2})
  const catalog=await api(m,'bank_overview',july)
  const expected=[[nativeBook,'100','HKD',3900,3900,0],[nativeBook,'100','USD',500,500,0]]
  check('承接月按原币拆分，期初不计流水',currencies(catalog.accounts),expected,true)
  check('后续月份仅承接已过账部分',currencies((await api(reader,'bank_overview',{month})).accounts),expected)
  const columns={account:'Account',day:'Date',currency:'Currency',amount:'Amount',reference:'Reference',balance:'Closing balance'}
  const openingText=[Object.values(columns),'FX,2026-07-31,USD,5,OPEN-U,5','FX,2026-07-31,HKD,39,OPEN-H,39'].join('\n')
  const probe=await api(m,'bank_preview',{...july,columns,filename:'opening.csv',file:Buffer.from(openingText).toString('base64'),
    accounts:catalog.accounts.map(a=>({id:a.id,alias:'FX'}))})
  check('同日期同金额流水不得核销期初',[probe.entries,probe.rows.map(x=>x.candidates),probe.accounts.map(a=>a.difference)],[[],[[],[]],[0,0]])
  const overview=await api(m,'je_overview')
  const q={keys:overview.vouchers.map(v=>v.key),revision:overview.revision,
    rates:[{day:'2026-08-03',rate:'7.10',source:'Synthetic daily FX'}],mapping:{100:'银行存款',601:'利息收入'}}
  const je=await api(m,'je_preview',q)
  check('两张 JE 折人民币借贷（分）',[je.rows.length,je.debit,je.credit],[2,8023,8023])
  const batch=await api(m,'je_submit',{...q,signature:je.signature})
  const records=batch.items.map(x=>({id:x.id,version:x.version}))
  const approved=await api(r,'je_review',{records,accept:true})
  check('未过账 JE 不产生候选',currencies((await api(reader,'bank_overview',{month})).accounts),expected)
  await api(r,'je_post',{records:approved.items.map(x=>({id:x.id,version:x.version}))})
  const gl=await api(r,'ledger',{month})
  const cash=gl.accounts.find(x=>x.name==='银行存款')
  check('重估前总账现金期初和期末（人民币分）',[cash.opening,cash.closing],[7000,15023])
  return [[nativeBook,'100','HKD',3900,4900,1],[nativeBook,'100','USD',500,1500,1]]
}
async function remeasure(m,r,expected) {
  const state=await api(m,'basis_state',{book:nativeBook,day:'2026-08-31',kind:'fx'})
  check('重估前各账户原币及人民币余额（分）',state.rows.map(x=>[x.currency,x.native,x.cny]).sort(),
    [['HKD',4900,4423],['USD',1500,10600]],true)
  const fx=await basisSubmission(m,state,'B08-REVAL',state.rows.map(x=>({key:x.key,monetary:true,
    rate:x.currency==='USD'?'7.20':'0.90',reasons:''})))
  await post(r,fx)
  const gl=await api(r,'ledger',{month})
  const cash=gl.accounts.find(x=>x.name==='银行存款')
  check('重估后银行存款（人民币分）',[cash.opening,cash.debit,cash.credit,cash.closing],[7000,8223,13,15210])
  check('重估后原币余额及发生笔数不变',currencies((await api(m,'bank_overview',{month})).accounts),expected)
  return gl
}

async function nativeFlow(m,r,reader,ir,admin) {
  const harbor=fund
  const state=await api(m,'state')
  fund=state.funds.find(x=>x.name==='B08 Native')?.id
  check('独立原币基金',!!fund && fund!==harbor,true,true)
  for(const c of [m,r,reader])await switchFund(c,fund)
  const expected=await openingBalances(m,r,reader)
  await ledger(m)
  const cat=await expand(m)
  check('页面按原科目和币种分户',currencies(cat.accounts),expected,true)
  for(const code of ['HKD','USD']) {
    const tr=m.bank.locator('tbody tr').filter({hasText:code})
    await tr.locator('[data-bank=account]').check()
    await tr.locator('[data-bank=alias]').fill('FX')
  }
  const input=filePayload('B08-FX.csv',['Account,Date,Currency,Amount,Reference,Closing balance',
    'FX,2026-08-03,HKD,10.00,FX-SAME,49.00','FX,2026-08-03,USD,10.00,FX-SAME,15.00'].join('\n'))
  await upload(m,input)
  const trial=await preview(m)
  const matches=trial.rows.map(x=>trial.entries.find(e=>e.id===x.candidates[0]))
  check('同名、同日、同额、同引用只匹配对应原币行',
    trial.rows.map((x,i)=>[x.candidates.length,matches[i]?.number,matches[i]?.amount,matches[i]?.cny]),
    [[1,'B08-HKD',1000,923],[1,'B08-USD',1000,7100]],true)
  check('不同币种来源键独立',new Set(trial.rows.map(x=>x.key)).size,2)
  for(const [i,x] of trial.rows.entries()) {
    const select=b(m,'row-'+x.row)
    check('原币候选仍须明确选择',await select.inputValue(),'?')
    await select.selectOption(matches[i].id)
  }
  await language(m,'zh-CN')
  const table=m.bank.locator('.bm-scroll:visible').first()
  const balances=await table.locator('tbody tr').evaluateAll(trs=>trs.map(t=>[...t.cells].slice(2).map(x=>x.innerText.trim())).sort())
  check('页面原币期初、账面、银行及差额',balances,[['HKD','39.00','49.00','49.00','0.00'],['USD','5.00','15.00','15.00','0.00']])
  check('无差异可空说明提交',[await b(m,'note').inputValue(),await b(m,'submit').isEnabled()],['',true])
  await sizes(m,'native-zh',[desktop.width,320])
  const pending=await call(m,'bank_submit',()=>b(m,'submit').click())
  check('双币种无差异送审',[pending.exposure,pending.gaps,pending.outstanding,pending.unmatched],[8023,false,[],[]])
  const gl=await remeasure(m,r,expected)
  await ledger(r)
  await expand(r)
  const current=await detail(r,pending)
  check('重估未添加流水，待签批次保持有效',[current.stale,current.entries.length,current.signature===pending.signature,
    await b(r,'ack').count(),await sign(r).isEnabled()],[false,2,true,0,true])
  await sign(r).click()
  const dialog=r.p.getByRole('alertdialog')
  check('双币种按人民币绝对额核签',(await dialog.innerText()).includes('2 matches · CNY 80.23'))
  const signed=await call(r,'bank_review',()=>b(r,'approve').click())
  await idle(r)
  check('原币独立核签',[signed.status,signed.exposure,signed.maker===m.id,signed.reviewer===r.id],['approved',8023,true,true])
  await layout(r,'native-signed-en',desktop.width,r.bank,true)
  const d=await download(r,'excel','native-signed.xlsx')
  const meta=Object.fromEntries(d.sheets['对账信息'])
  check('原币底稿批次信息',[meta['基金'],meta['状态'],meta['选定笔数'],meta['选定分录人民币绝对额合计'],meta['文件 SHA-256']],
    ['B08 Native','已核签',2,80.23,sha(input.buffer)])
  check('原币底稿余额双向勾稽',d.sheets['余额差异'].slice(1).sort(),
    [['FX','B08 Treasury',nativeBook,'银行存款','100','HKD',39,49,49,0,0,0],
     ['FX','B08 Treasury',nativeBook,'银行存款','100','USD',5,15,15,0,0,0]])
  check('原币底稿仅两条当月 JE 分录',d.sheets['总账分录'].slice(1).map(x=>[x[5],x[9],...x.slice(10,14)]).sort(),
    [['HKD','B08-HKD',10,9.23,'已选',2],['USD','B08-USD',10,71,'已选',3]])
  check('原币核签不改变总账',isDeepStrictEqual(await api(r,'ledger',{month}),gl))
  await ledger(reader)
  await expand(reader)
  const read=await detail(reader,signed)
  check('双币种只读页面隐藏来源与导出',[await b(reader,'excel').count(),(await reader.bank.innerText()).includes('FX-SAME')],[0,false])
  check('原币只读明细脱敏',!read.filename && !read.signature && read.rows.every(x=>!('reference' in x)) &&
    read.accounts.every(a=>!('alias' in a)))
  await api(reader,'bank_excel',{id:signed.id,signature:signed.signature},403,/No export/)
  for(const c of [ir,admin])await api(c,'bank_detail',{id:signed.id},403,/No bank access|管理账号/)
  await api(m,'bank_detail',{id:signed.id,fund:harbor},404,/Unknown batch/)
  check('次月按原币结转，无发生额',currencies((await api(reader,'bank_overview',{month:'2026-09'})).accounts),
    [[nativeBook,'100','HKD',4900,4900,0],[nativeBook,'100','USD',1500,1500,0]])
  return signed
}
function database(first,batch,open,native) {
  // Open only this run's synthetic database in read-only mode. Never read login/session tables.
  const result=JSON.parse(execFileSync(py,['-B','-c',[
    'import json,sqlite3,sys,pathlib',
    'db=sqlite3.connect(pathlib.Path(sys.argv[1]).as_uri()+"?mode=ro",uri=True)',
    'pairs=db.execute("select b.id,d.accepted,count(m.entry) from bank_batches b left join bank_reviews d on d.batch=b.id left join bank_matches m on m.batch=b.id group by b.id order by b.rowid").fetchall()',
    'locks=db.execute("select cutoff,signature from periods").fetchall()',
    'print(json.dumps([pairs,locks,db.execute("pragma integrity_check").fetchone()[0],db.execute("pragma foreign_key_check").fetchall()]))',
    'db.close()'
  ].join('\n'),out('demo/training.sqlite')],{...childOptions,encoding:'utf8'}))
  check('独立回读退回、核签、核销数及锁账摘要',result,[[[first.id,0,0],[batch.id,1,3],[open.id,1,0],[native.id,1,2]],[['2026-08-31',report.lock.signature]],'ok',[]])
}

async function scenario(m,r,reader,ir,admin,f) {
  await imports(m)
  step('B08-03 · 同额候选、反序选择与送审')
  const first=await choose(m,f,false)
  const next=await stale(m,r,f,first)
  await duties(m,r,reader,ir,admin,next)
  const locked=await lock(m,r)
  const signed=await signoff(m,r,next,locked,f)
  await workpaper(r,f,signed)
  await readonly(reader,first,signed)
  const open=await differences(m,r,f,locked)
  const native=await nativeFlow(m,r,reader,ir,admin)
  database(first,signed,open,native)
}

run().catch(e=>{console.error(safe(e.message));process.exitCode=1})
