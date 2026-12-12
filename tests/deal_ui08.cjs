// B01–B08 · node tests/deal_ui08.cjs [unpacked FundHarbor directory]
// Same browser conventions as carry_ui07. All server responses come from the bundled application.
'use strict'
const fs = require('node:fs')
const path = require('node:path')
const {spawn} = require('node:child_process')
const {createInterface} = require('node:readline')
const {createHash} = require('node:crypto')
const {isDeepStrictEqual} = require('node:util')
const {once} = require('node:events')

const root = path.resolve(process.argv[2] || path.join(__dirname, '..'))
const qa = path.resolve(__dirname, '../.qa/deal-browser08')
fs.mkdirSync(qa, {recursive:true})
const work = fs.mkdtempSync(path.join(qa, 'run-'))
const out = name => path.join(work, name)
Object.assign(process.env, {TEMP:work, TMP:work, TMPDIR:work, PYTHONDONTWRITEBYTECODE:'1'})
const {chromium} = require(require.resolve('playwright',{paths:[__dirname, path.join(process.env.USERPROFILE,'.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules')]}))
const day = '2026-01-01', fundName = 'Keel Opportunities'
const carry = 'B08-ACCRUE', dist = 'B08-PARTIAL'
const desktop = {width:1440,height:960}
const roles = {prepare:['Maker 01','Preparer'],review:['Reviewer 02','Reviewer'],ir:['Delivery 03','Distribution']}
const report = {root,started:new Date().toISOString(),fund:fundName,day,checks:[],screens:[],denials:[],failures:[],http:[]}
const save = () => fs.writeFileSync(out('results.json'), JSON.stringify(report,null,2)+'\n')
let server, browser, page, dialog, role, fund, uid, phase = '启动', lang = 'zh-CN'
const clean = text => String(text).replace(/http:\/\/127\.0\.0\.1:\d+\S*/g,'[demo]').replace(/#[\w-]{20,}/g,'[redacted]').slice(0,900)
function fail(name,actual,expected) {
  report.failures.push({phase,role,name,actual,expected})
  console.error('FAIL',phase,name,JSON.stringify(actual).slice(0,350))
}
function check(name,actual,expected) {
  if (!isDeepStrictEqual(actual,expected)) fail(name,actual,expected)
  else report.checks.push({phase,role,name,actual})
}
function step(name) {
  phase = name
  console.log(phase)
  save()
}
function hashes() {
  return Object.fromEntries(['static/ui.js','static/ui.css','demo.py','deal_example.py','deals.py','tiers.py','operations.py','contracts.py','carry.py','ledger.py','performance.py','accounts.py','flow.py','server.py'].map(file =>
    [file,createHash('sha256').update(fs.readFileSync(path.join(root,'app',file))).digest('hex')]))
}
const allowed = new Set(['status','state','session','training','ops','op_preview','op_submit','op_review','post','ledger'])
async function start() {
  report.files = hashes()
  server = spawn(path.join(root,'runtime/python.exe'),['-B','app/server.py','--headless','--demo','--data',out('demo')],{cwd:root,windowsHide:true})
  server.stderr.on('data',() => fail('样例服务 stderr','有错误输出','无错误输出'))
  const url = await new Promise((resolve,reject) => {
    const timer = setTimeout(()=>reject(Error('样例服务启动超时')),30000)
    const finish = (e,s) => { clearTimeout(timer); e ? reject(e) : resolve(s) }
    createInterface({input:server.stdout}).once('line',s=>finish(null,s.trim()))
    server.once('error',finish)
    server.once('exit',code=>finish(Error('样例服务退出 '+code)))
  })
  if (!/^http:\/\/127\.0\.0\.1:\d+\/#[\w-]+$/.test(url)) throw Error('样例服务地址异常')
  const origin = new URL(url).origin
  browser = await chromium.launch({channel:'chrome',headless:true,downloadsPath:work,env:process.env})
  report.chrome = browser.version()
  page = await browser.newPage({viewport:desktop,reducedMotion:'reduce',serviceWorkers:'block',acceptDownloads:false})
  page.setDefaultTimeout(10000)
  dialog = page.getByRole('dialog')
  page.on('pageerror',e=>fail('页面异常',clean(e.message),'无异常'))
  page.on('response',r=>{
    const endpoint = new URL(r.url()).pathname
    if (endpoint.startsWith('/api/')) report.http.push([phase,role,endpoint,r.status()])
    if (r.status() >= 500) fail(endpoint,r.status(),200)
  })
  await page.context().route('**/*',route=>{
    const req = route.request(), u = new URL(req.url()), api = u.pathname.slice(5)
    const local = u.origin===origin && (u.pathname.startsWith('/api/') ? allowed.has(api) : ['/', '/ui.js','/ui.css','/favicon.ico'].includes(u.pathname))
    if (!local || (['op_preview','op_submit'].includes(api) && !['deal_terms','carry_accrual','distribution'].includes(req.postDataJSON().data?.type))) {
      fail('拦截非验收请求',local ? api : '非许可地址','仅指定本机样例')
      return route.abort()
    }
    return route.continue()
  })
  page.on('console',m=>{if (/same key|unique .key.|duplicate key/i.test(m.text())) fail('重复键',m.type(),'无')})
  const assets=['ui.js','ui.css']
  const responses=assets.map(asset=>page.waitForResponse(r=>r.url()===origin+'/'+asset))
  await Promise.all([page.goto(url),...responses])
  report.served={}
  for (const [i,response] of responses.entries()) {
    const r=await response, k='static/'+assets[i]
    report.served[k]=createHash('sha256').update(await r.body()).digest('hex')
    check('HTTP 加载构建 '+k,[r.status(),report.served[k]],[200,report.files[k]])
  }
  await page.locator('.ids button').first().waitFor()
  await language('en')
}
const button = (name,scope=page) => scope.getByRole('button',{name,exact:true})
const click = (name,scope) => button(name,scope).click()
const field = name => dialog.locator('[name="'+name+'"]')
const log = id => page.locator('.op-log tbody tr').filter({hasText:id})
const text = (s,scope=page) => scope.getByText(s,{exact:true}).first().waitFor()
const tab = s => click(s,page.locator('.op-tabs'))
const pairs = (scope,selector='.pair') => scope.locator(selector).evaluateAll(rows=>Object.fromEntries(rows.map(r=>[r.firstElementChild.innerText,r.lastElementChild.innerText])))
const amounts = scope => scope.locator('.op-stats b').allInnerTexts()


async function language(next) {
  if (lang===next) return
  await click(next==='en'?'Switch to English':'切换到中文',await dialog.count()?dialog:page)
  await page.locator('html[lang="'+next+'"]').waitFor()
  lang = next
}
async function close() {
  await click(lang==='en'?'Close':'关闭',dialog)
  await dialog.waitFor({state:'detached'})
}
async function response(endpoint,action,status=200) {
  const [r] = await Promise.all([page.waitForResponse(r=>new URL(r.url()).pathname==='/api/'+endpoint),action()])
  const body = await r.json()
  if (r.status()!==status) throw Error(endpoint+' HTTP '+r.status()+' / '+String(body.error||'unexpected success'))
  return body
}
// Same-origin browser session. Never copy cookies, bootstrap keys or credentials into evidence.
async function api(endpoint,params={},status=200,reason) {
  const r = await page.evaluate(async ({endpoint,body})=>{
    const res = await fetch('/api/'+endpoint,{method:'POST',headers:{'Content-Type':'application/json','X-FundHarbor':'1'},body:JSON.stringify(body)})
    return {status:res.status,data:await res.json()}
  },{endpoint,body:{fund,asUser:uid,...params}})
  if (status!==200) {
    report.denials.push({role,phase,endpoint,status:r.status,reason:r.data.error})
    check(endpoint+' 拒绝码及业务原因',[r.status,reason.test(r.data.error||'')],[status,true])
  } else if (r.status!==200) throw Error(endpoint+' HTTP '+r.status+' / '+r.data.error)
  return r.data
}
async function profile(next) {
  await language('en')
  const [name,title] = roles[next]
  if (role) await click('Switch profile')
  await page.locator('.ids button').filter({hasText:name}).click()
  await dialog.waitFor({state:'detached'})
  const badge = page.locator('[aria-busy=false] .fundline .kicker').filter({hasText:name})
  await badge.waitFor()
  const select = page.locator('.fundline select')
  if (!role) check('第四个样例基金',(await select.locator('option').allTextContents())[3],fundName)
  if (await select.locator('option:checked').textContent()!==fundName) await select.selectOption({label:fundName})
  await text(fundName,page.locator('h1').locator('..'))
  await badge.waitFor()
  role = next
  fund = await select.inputValue()
  uid = undefined
  const state = await api('state')
  if (state.role!==next || state.fund!==fund || !state.id || !(await badge.innerText()).includes(title)) throw Error('样例角色或基金不符 '+next)
  uid = state.id
  check('当前身份',state.role,next)
}
async function ops() {
  await click('Operations',page.locator('nav'))
  const date = page.locator('.op-bar input[type=date]')
  await date.waitFor()
  if (await date.inputValue()!==day) await response('ops',()=>date.fill(day))
  await page.locator('.op-log table').waitFor()
  check('运营截止日',await date.inputValue(),day)
}
async function open(id,status) {
  await text(status,log(id))
  await click('View',log(id))
  await dialog.locator('.op-hash').waitFor()
}
async function fill(values) {
  for (const [key,value] of Object.entries(values)) {
    const el = field(key)
    if (await el.evaluate(e=>e.tagName)==='SELECT') await el.selectOption(value)
    else await el.fill(value)
  }
}
async function form(name,id,date=day) {
  await click(name,page.locator('.op-bar'))
  await field('number').waitFor()
  await page.evaluate(()=>new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done))))
  check('打开后初始焦点位于抽屉',await dialog.evaluate(el=>el.contains(document.activeElement)),true)
  await fill({number:id,day:date,ref:'Training LPA sec. 08'})
  check('抽屉内焦点',await dialog.evaluate(el=>el.contains(document.activeElement)),true)
}
async function preview() {
  const v = await response('op_preview',()=>click('Preview',dialog))
  await dialog.locator('.op-hash').waitFor()
  return v
}
async function submit(v) {
  const item = await response('op_submit',()=>click('Submit for review',dialog))
  check(item.number+' 送审与预览一致',[item.number,item.status,item.version,item.payload.signature===v.signature],[v.data.number,'pending',1,true])
  await dialog.waitFor({state:'detached'})
  await text('Pending review',log(item.number))
  return item
}
const cmd = item => ({id:item.id,version:item.version})
async function decide(item,post=false) {
  await click(post?'Check and post':'Approve',dialog)
  const confirm = button(post?'Confirm posting':'Confirm approval',dialog)
  const box = dialog.locator('input[type=checkbox]')
  check('须核对后确认',[await box.isChecked(),await box.evaluate(e=>e.required)],[false,true])
  await box.check()
  const result = await response(post?'post':'op_review',()=>confirm.click())
  await dialog.waitFor({state:'detached'})
  await text(post?'Posted':item.payload.lines.length?'To post':'Effective',log(item.number))
  if (!post) check(item.number+' 复核版本及分岗',[result.status,result.version,result.creator!==result.reviewer,result.payload.signature===item.payload.signature],['approved',2,true,true])
  return result
}
async function absent(names,scope=page) {
  for (const name of names) check('无可用入口 '+name,await button(name,scope).count(),0)
}


const state = () => api('ops',{asof:day})
const pool = name => page.locator('.deal-pool').filter({has:page.locator('summary').filter({hasText:name})})
const sum = (rows,key) => rows.reduce((n,r)=>n+r[key],0)
const byCode = (rows,code) => rows.find(r=>r.code===code)
const bands = r => r.bands.map(b=>[b.index,b.rate,b.from,b.through,b.base,b.carry])
const schedule = [[0,1000,60000000,90000000,30000000,3000000],[1,2000,90000000,120000000,30000000,6000000],[2,3000,120000000,150000000,30000000,9000000]]
const termsTab = () => tab('Carry terms')
const distributionTab = () => tab('Distributions')
async function contains(scope,values) {
  const content = (await scope.innerText()).replace(/\s+/g,' ')
  for (const v of values) check('界面 '+v,content.includes(v),true)
}
async function snap(name,focus,width=desktop.width) {
  await page.setViewportSize(width===desktop.width?desktop:{width,height:844})
  await page.locator('.toast:visible').last().waitFor({state:'hidden'})
  await page.mouse.move(1,1)
  await page.evaluate(async()=>{
    await document.fonts.ready
    await Promise.all(document.getAnimations().filter(a=>a.effect.getTiming().iterations!==Infinity).map(a=>a.finished.catch(()=>{})))
  })
  if (focus) await focus.evaluate(e=>e.scrollIntoView({block:'center',inline:'nearest',behavior:'instant'}))
  const info = await page.evaluate(async()=>{
    await new Promise(ok=>requestAnimationFrame(()=>requestAnimationFrame(ok)))
    const d=document.querySelector('[role=dialog]'), root=d||document.querySelector('main')
    const clipped=[],wrapped=[]
    for (const e of [root,...root.querySelectorAll('[class^="deal-"],.op-fields,.op-bar,fieldset,.op-stats,.pair,.basis-box,summary,button,dd')]) {
      if(!e.clientWidth) continue
      if(e.scrollWidth>e.clientWidth+1 && (e===root || !['scroll','auto'].includes(getComputedStyle(e).overflowX))) clipped.push([e.className||e.tagName,e.clientWidth,e.scrollWidth])
      if(!e.children.length && /^-?[\d,]+\.\d{2}$/.test(e.textContent.trim())){
        const range=document.createRange()
        range.selectNodeContents(e)
        if(new Set([...range.getClientRects()].map(r=>r.top)).size>1) wrapped.push(e.textContent)
      }
    }
    const zh=root.innerText.split('\n').map(s=>s.trim()).filter(s=>s!=='中文' && /[\u4e00-\u9fff]/.test(s)).slice(0,5)
    return {lang:document.documentElement.lang,width:innerWidth,doc:document.documentElement.scrollWidth,
      drawer:d&&[d.clientWidth,d.scrollWidth],activeTag:document.activeElement.tagName,clipped,wrapped,zh:document.documentElement.lang==='en'?zh:[],
      raw:/\[\{["']|"(?:tierMetric|project|interest|bands)"\s*:/.test(root.innerText),focus:!d||d.contains(document.activeElement)}
  })
  check(name+' 页面和抽屉宽度、金额行',[info.doc<=width,info.width,info.clipped,info.wrapped],[true,width,[],[]])
  check(name+' 语言、无原始 JSON、焦点',[info.lang,info.zh,info.raw,info.focus],[lang,[],false,true])
  const file=name+'.png'
  await page.screenshot({path:out(file),animations:'disabled',caret:'hide'})
  report.screens.push({phase,role,file,...info})
  save()
  if (width!==desktop.width) await page.setViewportSize(desktop)
}
function bridge(s,estimated,provision,net,gross) {
  const b=s.navBridge
  check('净资产、应提、账面、调整、净值、账面净值（分）',
    [b.gross,b.estimatedCarry,s.carryBalance,b.adjustment,b.net,b.bookNet],
    [gross,estimated,provision,estimated-provision,net,gross-provision])
  check('分户和各池勾稽（分）',[sum(s.people,'carryAccrued'),sum(s.pools,'provision'),sum(s.pools,'gross')],[provision,provision,gross])
}
async function policies(){
  step('B01 · 第四只基金和项目条款')
  await profile('prepare')
  await ops()
  await termsTab()
  const s=await state(), a=s.pools.find(p=>p.name==='Cobalt'), b=s.pools.find(p=>p.name==='Juniper')
  check('政策',[s.dealPolicy.number,s.dealPolicy.day,s.dealPolicy.expenseMode],['POL-01','2025-01-01','net'])
  check('各项目成本、归属、现金上限和余额',[a,b].map(p=>[p.invested,p.allocated,p.available,p.gross,p.ready]),[[100000000,100000000,250000000,250000000,true],[100000000,100000000,0,40000000,true]])
  check('已退出项目收现和存续项目估值',[a.received,b.value],[250000000,40000000])
  check('项目出资和覆盖',[a,b].map(p=>p.people.map(r=>[r.code,r.paid,!!r.override])),[[['L1',60000000,false],['L2',30000000,true],['G',10000000,false]],[['L1',60000000,false],['L2',30000000,false],['G',10000000,false]]])
  bridge(s,24750000,0,265250000,290000000)
  await absent(['Enable deal-by-deal'])
  const book=page.locator('.deal-book'), first=pool('Cobalt')
  await first.locator('summary').click()
  await contains(book,['Deal-by-deal Carry','Deduct shortfall first','POL-01','2025-01-01','Locked','Juniper','Fund reserve'])
  await contains(first,['2,500,000.00','Assigned · Terms ready','Agreement terms · FUND-0','Project override · SIDE-L2','15.00%','1.5000×','2.0000×','10.00%','20.00%','30.00%'])
  await snap('01-cobalt-en',first)
  await snap('02-tiers-en-390',first.locator('.deal-schedule'),390)
  await language('zh-CN')
  await contains(book,['逐项目计提','先分摊缺口','已锁定','项目专属','沿用合同','首档','公共余额'])
  await snap('03-pools-zh-320',book.locator('h3'),320)
  await language('en')
  await first.locator('summary').click()
  await pool('Juniper').locator('summary').click()
  await contains(pool('Juniper'),['400,000.00','Agreement terms · FUND-1','Available 0.00'])
  check('净值摘要',await amounts(page),['2,900,000.00','0.00','247,500.00','2,652,500.00'])
  return {a,b}
}

async function main(){
  console.log('Evidence',work)
  await start()
  const projects=await policies()
  await tierReturn(projects.b)
  await oneProject(projects.a)
  await exercise(projects)
  step('B06 · 双语与窄屏覆盖、实际 HTTP 响应')
  for (const width of [320,390,1440]) {
    check(width+' 像素中英文覆盖',[...new Set(report.screens.filter(s=>s.width===width).map(s=>s.lang))].sort(),['en','zh-CN'])
  }
  check('所有拒绝与预设场景一致',report.http.filter(([p,,endpoint,status])=>status>=400 && !(p==='启动' && endpoint==='/api/state' && status===401)),
    report.denials.map(d=>[d.phase,d.role,'/api/'+d.endpoint,d.status]))
  check('制单三次送审，复核一次退回两次批准，两笔过账',['op_submit','op_review','post'].map(k=>report.http.filter(([,,e,s])=>e==='/api/'+k && s===200).length),[3,3,2])
  check('本次构建及关键源码未变',isDeepStrictEqual(hashes(),report.files),true)
}
main().catch(async e=>{
  fail('中断',clean(e.stack||e),'完成全部步骤')
  if (page && !page.isClosed() && role) await page.screenshot({path:out('failure.png'),animations:'disabled'}).catch(()=>{})
}).finally(async()=>{
  if (browser) await browser.close().catch(()=>fail('Chrome 关闭','失败','完成'))
  if (server?.pid && server.exitCode===null && server.signalCode===null) {
    const done=once(server,'exit')
    server.kill()
    await done
  }
  report.ended=new Date().toISOString()
  report.result=report.failures.length?'FAIL':'PASS'
  save()
  console.log(report.result,report.checks.length+' checks passed, '+report.failures.length+' failures, '+report.screens.length+' screenshots')
  process.exitCode=report.failures.length?1:0
})
async function exercise({a,b}) {
  step('B02 · 全项目试算')
  await form('Accrue Carry',carry)
  check('仅投资项目可计提',(await field('project').locator('option').evaluateAll(xs=>xs.map(x=>x.value))).sort(),['',a.id,b.id].sort())
  const v=await preview()
  check('预览（分）',[v.nav,v.pool,v.prior,v.delta,v.amount,v.target],[290000000,290000000,0,24750000,24750000,24750000])
  const rows=[a,b].flatMap(p=>['L1','L2'].map(k=>v.rows.find(r=>r.code===k&&r.project===p.id)))
  check('同一 LP 跨项目保留四行',[v.rows.length,rows.map(r=>[r.poolName,r.code,r.gross,r.target])],[4,[['Cobalt','L1',150000000,18000000],['Cobalt','L2',75000000,6750000],['Juniper','L1',24000000,0],['Juniper','L2',12000000,0]]])
  check('三档起止、基数与 Carry（分）',bands(rows[0]),schedule)
  const tiers=dialog.locator('.deal-bands').first()
  check('全部项目试算参数为字符串且未指定项目',[Object.values(v.data).every(x=>typeof x==='string'),!!v.data.project],[true,false])
  check('全部项目逐户画面行数',await dialog.locator('.basis-box .deal-member').count(),4)
  await contains(tiers,['Marginal tiers','Tier 1 · 10.00%','Tier 2 · 20.00%','Tier 3 · 30.00%','30,000.00','60,000.00','90,000.00'])
  await snap('04-accrual-en',tiers)
  await language('zh-CN')
  await contains(dialog,['全部项目','业绩报酬变动','分档明细','第 3 档','247,500.00','67,500.00','Juniper'])
  await snap('05-accrual-zh-390',tiers,390)
  await snap('06-accrual-zh-320',tiers,320)
  await language('en')
  const item=await submit(v)
  await rightsAndPost(item,a,b)
}

async function signed(item) {
  await open(item.number,'Pending review')
  await absent(['Approve','Check and post'],dialog)
  await text('Withdraw',dialog)
  await close()
  await api('op_review',{...cmd(item),accept:true},403,/Independent review required/)
  const s=await state()
  check('自审被拒后待审、未入账',[s.records.find(r=>r.id===item.id)?.status,s.carryBalance,s.distributions.length],['pending',item.number===carry?0:24750000,0])
}
async function approvePost(item) {
  const accrual=item.number===carry
  await profile('review')
  await ops()
  await (accrual?termsTab():distributionTab())
  await absent(accrual?['Accrue Carry','Reverse Carry','Assign investment','Project terms','Set terms']:['New distribution','Record payout'])
  await api('op_preview',{data:item.payload.data},403,/Preparer only/)
  await api('op_submit',{data:item.payload.data,signature:item.payload.signature},403,/Preparer only/)
  await api('post',cmd(item),409,/须先复核/)
  await open(item.number,'Pending review')
  await absent(['Withdraw','Check and post'],dialog)
  await contains(dialog,accrual?['Cobalt','Juniper','Marginal tiers','247,500.00','SIDE-L2']:['Cobalt','52,500.00','202,500.00','Carry provision released'])
  await text('Approve',dialog)
  await text('Return',dialog)
  if (accrual) await snap('08-review-en',dialog.locator('.action'))
  const approved=await decide(item)
  check('独立复核人',approved.reviewer===uid,true)
  const s=await state()
  check('批准待过账不改变计提与应付',[s.carryBalance,s.reserved,s.distributions.length],[accrual?0:24750000,0,0])
  await open(item.number,'To post')
  const {seq}=await decide(approved,true)
  await api('post',cmd(approved),409,/已经过账/)
  const ledger=await api('ledger',{month:'2026-01'})
  const entries=ledger.entries.filter(e=>e.item===item.id)
  check('仅一张凭证且总账平衡',[entries.length,ledger.debit===ledger.credit],[1,true])
  const entry=entries[0]
  check('来源、经办、复核、日期与序号',[entry.source,entry.maker,entry.reviewer,entry.day,entry.seq],[item.number,'经办01','复核02',day,seq])
  const debit=sum(entry.lines.filter(l=>l.dr_cr==='D'),'amount_cents')
  const credit=sum(entry.lines.filter(l=>l.dr_cr==='C'),'amount_cents')
  check('单据实际过账借贷（分）',[debit,credit],[accrual?24750000:155250000,accrual?24750000:155250000])
  await open(item.number,'Posted')
  await contains(dialog,['JE-'+String(seq).padStart(6,'0'),'Cobalt',accrual?'247,500.00':'52,500.00'])
  await absent(['Approve','Withdraw','Check and post'],dialog)
  await close()
  return state()
}
async function rightsAndPost(item,a,b){
  step('B03 · 制单自审、IR 访问、复核与实际过账')
  await signed(item)
  await profile('ir')
  await absent(['Operations','Ledger'],page.locator('nav'))
  await api('ops',{asof:day},403,/No access/)
  await api('op_preview',{data:item.payload.data},403,/No access/)
  await api('op_submit',{data:item.payload.data,signature:item.payload.signature},403,/No access/)
  await api('op_review',{...cmd(item),accept:true},403,/No access/)
  await api('post',cmd(item),403,/无总账访问权限/)
  await snap('07-ir-en',page.locator('.fundline'))
  const s=await approvePost(item)
  bridge(s,24750000,24750000,265250000,290000000)
  check('逐项目过账后余额',[a,b].map(p=>s.pools.find(x=>x.id===p.id).provision),[24750000,0])
  check('过账后净值摘要',await amounts(page),['2,900,000.00','247,500.00','0.00','2,652,500.00'])
  await language('zh-CN')
  await snap('09-nav-zh',page.locator('.ops .op-stats'))
  const nav=page.locator('.nav-tie')
  await nav.locator('summary').click()
  const tie=await pairs(nav)
  check('展开净值勾稽与总账口径', ['总账资产','总账负债','账面净额','未入账估值变动','按已计提余额的净值','加回已预提','计提前净资产','假设清算 Carry','扣除预计 Carry 后净值','资产减负债与权益差额'].map(k=>tie[k]),
    ['3,500,000.00','247,500.00','3,252,500.00','-600,000.00','2,652,500.00','247,500.00','2,900,000.00','247,500.00','2,652,500.00','0.00'])
  await snap('09b-reconcile-zh',nav)
  await language('en')
  await distribution(a,b)
}
async function distribution(a,b){
  step('B04 · Juniper 现金不足拒绝与双语提示')
  await profile('prepare')
  await ops()
  await distributionTab()
  const before=await state()
  await form('New distribution','B08-DENIED')
  check('分配池必填',await field('project').evaluate(e=>e.required),true)
  check('分配池选项来自接口',await field('project').locator('option').evaluateAll(xs=>xs.map(x=>x.value).filter(Boolean).sort()),before.pools.map(p=>p.id).sort())
  await fill({project:b.id,amount:'0.01'})
  await contains(dialog,['Juniper','Available to distribute 0.00'])
  const err=await response('op_preview',()=>click('Preview',dialog),409)
  check('超出现金被拒绝',err.error,'Insufficient project cash / 金额超过该项目可分配现金或未结余额')
  report.denials.push({role,phase,endpoint:'op_preview',status:409,reason:err.error})
  const alert=dialog.getByRole('alert')
  await text('Insufficient project cash',alert)
  await absent(['Submit for review'],dialog)
  await snap('10-denied-en',alert)
  // Observe without manually giving focus to the drawer after the rejected request.
  await page.waitForFunction(()=>document.querySelector('[role=dialog]')?.contains(document.activeElement),null,{timeout:1000}).catch(()=>{})
  check('拒绝后焦点仍在抽屉',await dialog.evaluate(d=>d.contains(document.activeElement)?'inside':document.activeElement.tagName),'inside')
  await language('zh-CN')
  await text('金额超过该项目可分配现金或未结余额',alert)
  await snap('11-denied-zh-390',alert,390)
  await close()
  await language('en')
  const now=await state()
  check('拒绝后事项、余额、分配无变化',isDeepStrictEqual([now.records,now.navBridge,now.distributions],[before.records,before.navBridge,before.distributions]),true)
  step('B05 · Cobalt 部分分配、核销与续档')
  await form('New distribution',dist)
  await fill({project:a.id,amount:'1500000'})
  await contains(dialog,['Available to distribute 2,500,000.00'])
  await language('zh-CN')
  check('双语切换保留分配池、金额、编号',[await field('project').inputValue()===a.id,await field('amount').inputValue(),await field('number').inputValue()],[true,'1500000',dist])
  await language('en')
  const v=await preview()
  check('分配与核销（分）',[v.poolName,v.amount,v.principal,v.carry,v.releaseCarry],['Cobalt',150000000,100000000,5250000,5250000])
  check('逐户分配（分）',['L1','L2','G'].map(code=>{const r=byCode(v.rows,code);return [r.gross,r.principal,r.carry,r.due]}),[[90000000,60000000,3000000,87000000],[45000000,30000000,2250000,42750000],[15000000,10000000,0,20250000]])
  check('第一档恰好用完',bands(byCode(v.rows,'L1')),schedule.slice(0,1))
  check('分配试算可见合计',await amounts(dialog),['1,500,000.00','1,000,000.00','0.00','52,500.00'])
  await contains(dialog,['Carry provision released','52,500.00','202,500.00','22,500.00'])
  await snap('12-partial-en',dialog.locator('.op-stats'))
  await dialog.locator('summary').filter({hasText:'Provision released by agreement'}).click()
  await language('zh-CN')
  await snap('13-release-zh',dialog.locator('.deal-trace[open]'))
  await language('en')
  const item=await submit(v)
  await signed(item)
  const s=await approvePost(item)
  bridge(s,19500000,19500000,120500000,140000000)
  check('未付款及剩余（分）',[s.cash,s.reserved,s.available,s.distributions.length,s.distributions[0].remaining],[250000000,150000000,100000000,1,150000000])
  await profile('prepare')
  await ops()
  await distributionTab()
  const history=page.locator('.ops details').filter({has:page.locator('summary').filter({hasText:dist})})
  await history.locator(':scope > summary').click()
  await contains(history,['Cobalt','Unpaid 1,500,000.00','30,000.00','22,500.00','202,500.00'])
  await snap('14-history-en',history.locator(':scope > summary'))
  await form('New distribution','B08-NEXT')
  await fill({project:a.id,amount:'1000000'})
  const next=await preview(), l1=byCode(next.rows,'L1')
  check('续档与核销（分）',[next.principal,next.carry,next.releaseCarry,l1.priorGross,bands(l1)],[0,19500000,19500000,90000000,schedule.slice(1)])
  await contains(dialog,['Prior gross 900,000.00','Tier 2 · 20.00%','Tier 3 · 30.00%','195,000.00'])
  await snap('15-next-en-390',dialog.locator('.deal-bands').first(),390)
  await snap('16-next-en-320',dialog.locator('.deal-bands').first(),320)
  await close()
  const final=await state()
  check('余款只试算，不新增事项',[final.records.some(r=>r.number==='B08-NEXT'),final.distributions.length,final.carryBalance],[false,1,19500000])
}

async function oneProject(a) {
  step('B07 · 单项目试算与抽屉关闭')
  await form('Accrue Carry','B08-ONE')
  await fill({project:a.id})
  const v=await preview()
  check('单选 Cobalt 只返回该项目两户',[v.data.project===a.id,v.rows.length,v.rows.every(r=>r.project===a.id),v.pool,v.target],[true,2,true,250000000,24750000])
  check('单选项目各档与全基金一致',bands(byCode(v.rows,'L1')),schedule)
  check('单项目页面无 Juniper',(await dialog.innerText()).includes('Juniper'),false)
  await contains(dialog,['Cobalt','2,500,000.00','247,500.00','180,000.00','67,500.00'])
  await language('zh-CN')
  await snap('B07-cobalt-only-zh',dialog.locator('.basis-box h3'))
  await page.keyboard.press('Escape')
  await dialog.waitFor({state:'detached'})
  await language('en')
  check('单项目试算无新记录',await log('B08-ONE').count(),0)
}
async function tierReturn(b) {
  step('B08 · 项目条款 MOIC 编辑、独立退回与补正')
  const number='B08-TIERS', reason='Recheck the Cobalt and Juniper schedules'
  const values=async()=>dialog.locator('.deal-tier input').evaluateAll(xs=>xs.map(x=>x.value))
  const thresholds=['1.5000','20','2.0000','30']
  const at=i=>dialog.locator('[data-tier-at="'+i+'"]')
  const rate=i=>dialog.locator('[data-tier-rate="'+i+'"]')
  await form('Project terms',number)
  const people=(await state()).people
  await fill({project:b.id,interest:byCode(people,'L1').id,gp:byCode(people,'G').id,hurdle:'0',carry:'10',tierMetric:'moic'})
  await fill({tierMetric:'irr'})
  await at(0).fill('12.501')
  await rate(0).fill('20')
  check('IRR 超过两位小数不能试算',await button('Preview',dialog).isDisabled(),true)
  await at(0).fill('12.50')
  const irr=await preview()
  check('毛现金流 IRR 条款按基点入参',[irr.terms.tierMetric,irr.terms.tiers],['irr',[{at:1250,rate:2000}]])
  await contains(dialog,['Gross cash flow IRR · ACT/365','Above 12.50%','20.00%'])
  await language('zh-CN')
  await contains(dialog,['毛现金流 IRR · ACT/365','超过 12.50%','20.00%'])
  await snap('B08-irr-zh',dialog.locator('.deal-schedule'))
  await language('en')
  await click('Edit',dialog)
  await fill({tierMetric:'moic'})
  check('切换指标清空起点保留费率',await values(),['','20'])
  await at(0).fill('1.5000')
  await rate(0).fill('20')
  await click('Add tier',dialog)
  await at(1).fill('1.5')
  await rate(1).fill('30')
  await text('Thresholds must increase strictly.',dialog)
  check('拒绝重复 MOIC 起点',await button('Preview',dialog).isDisabled(),true)
  await at(1).fill('2.0000')
  await language('zh-CN')
  check('切换中文保留档位',await values(),thresholds)
  await snap('B08-terms-zh-390',dialog.locator('.deal-tier').first(),390)
  await language('en')
  const v=await preview()
  check('项目条款请求值类型及排除项',[Object.values(v.data).every(x=>typeof x==='string'),['premium','returnFees','prefFees','repayOrder'].some(k=>k in v.data),v.data.project===b.id],[true,false,true])
  check('项目条款试算完整阶梯',[v.terms.carry,v.terms.tierMetric,v.terms.tiers],[1000,'moic',[{at:15000,rate:2000},{at:20000,rate:3000}]])
  await contains(dialog,['Juniper','First tier','10.00%','1.5000×','20.00%','2.0000×','30.00%'])
  await snap('B08-terms-en',dialog.locator('.deal-schedule'))
  await click('Edit',dialog)
  check('试算返回后保留分档',await values(),thresholds)
  const edited=await preview()
  check('无修改时再次试算签名一致',edited.signature===v.signature,true)
  const item=await submit(edited)
  await profile('review')
  await ops()
  await termsTab()
  await open(number,'Pending review')
  await contains(dialog,['Juniper','First tier','1.5000×','2.0000×'])
  await click('Return',dialog)
  await fill({note:reason})
  const returned=await response('op_review',()=>click('Confirm return',dialog))
  check('复核人退回并保留依据',[returned.status,returned.id===item.id,returned.version,returned.reviewer===uid,returned.note],['returned',true,2,true,reason])
  await dialog.waitFor({state:'detached'})
  await text('Returned',log(number))
  await profile('prepare')
  await ops()
  await termsTab()
  const s=await state()
  bridge(s,24750000,0,265250000,290000000)
  check('退回没有改变 Juniper 原条款',byCode(s.pools.find(p=>p.id===b.id).people,'L1').override,false)
  await open(number,'Returned')
  await contains(dialog,[reason,'Juniper','1.5000×','2.0000×'])
  await snap('B08-returned-en',dialog.locator('.deal-schedule'))
  await click('Correct and refile',dialog)
  check('补正保留项目和档位，清空编号',[await field('number').inputValue(),await field('project').inputValue()===b.id,await values()],['',true,thresholds])
  await close()
}
