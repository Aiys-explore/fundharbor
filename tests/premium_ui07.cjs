// P07 · node tests/premium_ui07.cjs [unpacked FundHarbor directory]
// One Chrome page, one fresh bundled demo, no Office, network services or real books.
'use strict'
const fs = require('node:fs')
const path = require('node:path')
const {spawn} = require('node:child_process')
const {createInterface} = require('node:readline')
const {createHash} = require('node:crypto')
const {isDeepStrictEqual} = require('node:util')
const {once} = require('node:events')

const root = path.resolve(process.argv[2] || path.join(__dirname, '..'))
const qa = path.resolve(__dirname, '../.qa/premium-ui7')
fs.mkdirSync(qa, {recursive:true})
const work = fs.mkdtempSync(path.join(qa, 'run-'))
const out = name => path.join(work, name)
Object.assign(process.env, {TEMP:work, TMP:work, TMPDIR:work, PYTHONDONTWRITEBYTECODE:'1'})
const {chromium} = require('playwright')
const day = '2026-10-31', fundName = 'Harbor I'
const startDay = '2026-07-08', endDay = '2026-10-16', month = day.slice(0,7)
const terms = 'P07-AGENCY', quote = 'P07-QUOTE', bank = '银行存款', heldAccount = '代收补偿利息'
const A = 'Atlas LP · A', B = 'Beacon LP · B', GP = 'Harbor GP · GP'
const receipt = 'premium_receipt', payout = 'premium_payout'
const collect = 'Collect equalisation', remit = 'Remit equalisation'
// Expected cents. 100,000 × 3.65% × 100/365 = 1,000.00.
const due = 100000, cash = 1500000000
// 668 days of preference, 20% of (3m - 878,465.75) and 15% of (1.9m - 417,271.23).
const carry = 42430685 + 22240932, nav = cash - carry
const moves = [
  ['P07-R1', endDay, receipt, 33333, 33333, 0],
  ['P07-P1', '2026-10-17', payout, 13332, 33333, 13332],
  ['P07-R2', '2026-10-18', receipt, 66667, 100000, 13332],
  ['P07-P2', '2026-10-19', payout, 86667, 100000, 99999],
  ['P07-P3', '2026-10-20', payout, 1, 100000, 100000]
].map(([number,date,type,amount,received,paid])=>({number,date,type,amount,received,paid,bank:'SYN-'+number}))
const fmt = cents => (cents/100).toLocaleString('en-US',{minimumFractionDigits:2,maximumFractionDigits:2})
const yuan = cents => (cents/100).toFixed(2)
const ids = {}
let otherFund, otherLP, lp, beneficiary, gp, term, baseline
const desktop = {width:1440,height:900}, narrow = {width:390,height:844}
const roles = {admin:['Admin 05','Administrator'],prepare:['Maker 01','Preparer'],review:['Reviewer 02','Reviewer'],read:['Reader 04','Read only'],ir:['Delivery 03','Distribution']}
const report = {root,started:new Date().toISOString(),fund:fundName,day,unit:'分',postings:[],checks:[],screens:[],denials:[],failures:[],http:[]}
const save = () => fs.writeFileSync(out('results.json'), JSON.stringify(report,null,2)+'\n')
let server, browser, page, dialog, role, fund, uid, phase = '启动', lang = 'zh-CN'
const clean = text => String(text).replace(/http:\/\/127\.0\.0\.1:\d+\S*/g,'[demo]').replace(/#[\w-]{20,}/g,'[redacted]').slice(0,900)
function fail(name,actual,expected) {
  report.failures.push({phase,role,name,actual,expected})
  console.error('FAIL',phase,name,JSON.stringify({actual,expected}).slice(0,450))
  save()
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
  return Object.fromEntries(['static/ui.js','static/ui.css','demo.py','business.py','operations.py','premium.py','team.py','contracts.py','carry.py','ledger.py','performance.py','accounts.py','flow.py','server.py'].map(file =>
    [file,createHash('sha256').update(fs.readFileSync(path.join(root,'app',file))).digest('hex')]))
}
const allowed = new Set(['status','state','session','training','ops','op_preview','op_submit','op_review','post','ledger'])
async function start() {
  report.files = hashes()
  server = spawn(path.join(root,'runtime/python.exe'),['-B',path.join(root,'app/server.py'),'--headless','--demo','--data',out('demo')],{cwd:work,windowsHide:true,env:process.env})
  report.pid = server.pid
  // Retain stack locations and exception classes only, never raw server output.
  createInterface({input:server.stderr}).on('line',line=>{
    const frame=line.match(/File "[^"]*[\\/]([\w.-]+\.py)", line (\d+)/)
    const error=line.match(/^([\w.]+(?:Error|Exception)):/)
    if (frame) (report.trace ||= []).push(frame[1]+':'+frame[2])
    if (error) (report.exceptions ||= []).push(error[1])
    if (!report.stderr) {
      report.stderr=true
      fail('样例服务 stderr','有错误输出','无错误输出')
    }
  })
  const url = await new Promise((resolve,reject) => {
    const timer = setTimeout(()=>reject(Error('样例服务启动超时')),30000)
    const finish = (e,s) => { clearTimeout(timer); e ? reject(e) : resolve(s) }
    createInterface({input:server.stdout}).once('line',s=>finish(null,s.trim()))
    server.once('error',finish)
    server.once('exit',code=>finish(Error('样例服务退出 '+code)))
  })
  if (!/^http:\/\/127\.0\.0\.1:\d+\/#[\w-]+$/.test(url)) throw Error('样例服务地址异常')
  const origin = new URL(url).origin
  browser = await chromium.launch({channel:'chrome',headless:true,downloadsPath:work,env:process.env,args:['--disable-background-networking','--no-proxy-server']})
  report.chrome = browser.version()
  page = await browser.newPage({viewport:desktop,reducedMotion:'reduce',serviceWorkers:'block',acceptDownloads:false})
  page.setDefaultTimeout(7500)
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
    if (!local || (['op_preview','op_submit'].includes(api) && !['terms',receipt,payout].includes(req.postDataJSON().data?.type))) {
      fail('拦截非验收请求',local ? api : '非许可地址','仅指定本机样例')
      return route.abort()
    }
    return route.continue()
  })
  await page.goto(url)
  await page.locator('.ids button').first().waitFor()
  await language('en')
}
const button = (name,scope=page) => scope.getByRole('button',{name,exact:true})
const click = (name,scope) => button(name,scope).click()
const field = name => dialog.locator('[name="'+name+'"]')
const log = id => page.locator('.op-log tbody tr').filter({hasText:id+' · R'})
const text = (s,scope=page) => scope.getByText(s,{exact:true}).first().waitFor()
const tab = s => click(s,page.locator('.op-tabs'))
const pairs = (scope,selector='.pair') => scope.locator(selector).evaluateAll(rows=>Object.fromEntries(rows.map(r=>[r.firstElementChild.innerText,r.lastElementChild.innerText])))
const amounts = scope => scope.locator('.op-stats b').allInnerTexts()
const cells = table => table.locator('tbody tr').evaluateAll(rows=>rows.map(r=>Array.from(r.cells,c=>c.innerText.replace(/\s+/g,' ').trim())))
const pick = (obj,keys) => Object.fromEntries(keys.map(k=>[k,obj[k]]))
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
  if (status===200 && !['ops','ledger'].includes(endpoint)) throw Error('成功写操作须使用界面')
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
  let state = await response('state',()=>page.locator('.ids button').filter({hasText:name}).click())
  await dialog.waitFor({state:'detached'})
  const badge = page.locator('[aria-busy=false] .fundline .kicker').filter({hasText:name})
  await badge.waitFor()
  if (!fund) {
    fund = state.funds.find(x=>x.name===fundName)?.id
    otherFund = state.funds.find(x=>x.id!==fund && x.role==='prepare')?.id
    if (!fund || !otherFund) throw Error('未找到两只同经办样例基金')
  }
  if (next!=='admin' && state.fund!==fund)
    state = await response('state',()=>page.locator('.fundline select').selectOption(fund))
  await badge.waitFor()
  if (!state.id || (next==='admin'?!state.admin:(state.role!==next || state.fund!==fund)) ||
      !(await badge.innerText()).includes(title)) throw Error('样例角色或基金不符 '+next)
  role = next
  uid = ids[role] = state.id
  check('当前身份',state.admin?'admin':state.role,next)
}
async function asOf(date) {
  const input = page.locator('.op-bar input[type=date]')
  await input.waitFor()
  if (await input.inputValue()!==date) await response('ops',()=>input.fill(date))
  await page.locator('.ops .op-stats').waitFor()
  check('运营截止日',await input.inputValue(),date)
}
async function enter(next) {
  await profile(next)
  await click('Operations',page.locator('nav'))
  await asOf(day)
  await tab('Carry terms')
  if (next!=='prepare') await absent(['Set terms',collect,remit],page.locator('.op-bar'))
}
async function open(id,status,reader=false) {
  await text(status,log(id))
  await click('View',log(id))
  if(reader){
    await dialog.locator('h3.balance').waitFor()
    check('只读详情不暴露送审签名',await dialog.locator('.op-hash').count(),0)
  }else await dialog.locator('.op-hash').waitFor()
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
  await fill({number:id,day:date,ref:'Synthetic LPA p.07'})
}
async function preview() {
  const v = await response('op_preview',()=>click('Preview',dialog))
  await dialog.locator('.op-hash').waitFor()
  return v
}
async function submit(v) {
  const item = await response('op_submit',()=>click('Submit for review',dialog))
  check(item.number+' 送审与预览一致',[item.number,item.status,item.version,item.creator===ids.prepare && item.payload.signature===v.signature],[v.data.number,'pending',1,true])
  await dialog.waitFor({state:'detached'})
  await text('Pending review',log(item.number))
  return item
}
const cmd = item => ({id:item.id,version:item.version})
async function decide(item,post=false) {
  const zh = item.payload.type===payout
  if (zh) await language('zh-CN')
  await click(zh?(post?'核对过账':'通过'):(post?'Check and post':'Approve'),dialog)
  const confirm = button(zh?(post?'确认过账':'确认通过'):(post?'Confirm posting':'Confirm approval'),dialog)
  const box = dialog.locator('input[type=checkbox]')
  check('须核对后确认',[await box.isChecked(),await box.evaluate(e=>e.required)],[false,true])
  await box.check()
  const result = await response(post?'post':'op_review',()=>confirm.click())
  await dialog.waitFor({state:'detached'})
  if (zh) {
    await text(post?'已过账':'待过账',log(item.number))
    await language('en')
  }
  await text(post?'Posted':item.payload.lines.length?'To post':'Effective',log(item.number))
  if (!post) check(item.number+' 复核版本及分岗',[result.status,result.version,result.creator===ids.prepare && result.reviewer===ids.review && result.creator!==result.reviewer,result.payload.signature===item.payload.signature],['approved',2,true,true])
  return result
}
async function absent(names,scope=page) {
  for (const name of names) check('无可用入口 '+name,await button(name,scope).count(),0)
}

async function snap(name,focus) {
  if (focus) await focus.evaluate(el=>el.scrollIntoView({block:'center',inline:'nearest'}))
  const info = await page.evaluate(async ()=>{
    await document.fonts.ready
    await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))
    const drawer = document.querySelector('[role=dialog]')
    const root = drawer || document.querySelector('main')
    const clipped = [], wrapped = [], scrollers = []
    const nodes = root.querySelectorAll('.op-fields,.op-bar,.op-tabs,.op-log,.ops,.linehead,.pair,.table,.stats,.stats>div,.block,.flex,.action,button,h2,h3,summary,fieldset,details')
    for (const e of [root,...nodes]) {
      if (!e.clientWidth || e.scrollWidth<=e.clientWidth+1) continue
      const label = [e.className||e.tagName,e.clientWidth,e.scrollWidth]
      if (e!==root && ['auto','scroll'].includes(getComputedStyle(e).overflowX)) scrollers.push(label)
      else clipped.push([...label,e.innerText.slice(0,45)])
    }
    for (const e of root.querySelectorAll('td,b,.pair strong')) {
      if (e.childElementCount || !/^-?[\d,]+\.\d{2}$/.test(e.textContent.trim())) continue
      const range = document.createRange()
      range.selectNodeContents(e)
      if (new Set(Array.from(range.getClientRects(),r=>r.top)).size>1) wrapped.push(e.textContent)
    }
    const zh = root.innerText.split('\n').map(x=>x.trim()).filter(x=>x!=='中文' && /[\u4e00-\u9fff]/.test(x))
    return {lang:document.documentElement.lang,viewport:[innerWidth,innerHeight],doc:document.documentElement.scrollWidth,
      drawer:drawer && [drawer.clientWidth,drawer.scrollWidth],clipped,wrapped,scrollers,zh:[...new Set(zh)].slice(0,10)}
  })
  if (lang!=='en') delete info.zh
  const file = name+'.png'
  await page.screenshot({path:out(file),animations:'disabled'})
  report.screens.push({phase,role,file,...info})
  check(file+' 文档及面板无横向溢出',[info.doc<=info.viewport[0],info.clipped,info.wrapped],[true,[],[]])
  check(file+' 语言',info.lang,lang)
  if (lang==='en') check(file+' 英文界面无中文残留',info.zh,[])
  save()
}
async function narrowShot(name,focus) {
  await page.setViewportSize(narrow)
  try {
    await snap(name,focus)
    // A narrow data grid can scroll locally. Verify its last column is actually reachable.
    const scope = await dialog.count() ? dialog : page.locator('.ops')
    const grids = await scope.locator('.table:visible').evaluateAll(nodes=>nodes.filter(n=>n.scrollWidth>n.clientWidth+1).map(n=>{
      n.scrollLeft = n.scrollWidth
      const right = n.querySelector('th:last-child').getBoundingClientRect().right
      return {column:n.querySelector('th:last-child').innerText,reachable:n.scrollLeft>0 && right<=n.getBoundingClientRect().right+1 && right<=innerWidth+1}
    }))
    for (const g of grids) check(name+' 末列可达 '+g.column,g.reachable,true)
    if (grids.length) await snap(name+'-right',focus)
    await scope.locator('.table:visible').evaluateAll(nodes=>nodes.forEach(n=>{n.scrollLeft=0}))
  } finally { await page.setViewportSize(desktop) }
}

const ops = (asof=day) => api('ops',{asof})
const ledger = () => api('ledger',{month})
const book = () => page.locator('.ops .je-desk').filter({has:page.locator('h3',{hasText:/Partner equalisation|补偿利息台账/})})
const options = k => field(k).locator('option:not([value=""])').allTextContents()
const eventData = (number,type,amount,date=endDay) => ({number,type,amount,day:date,bank:'SYN-'+number,
  ref:'Synthetic LPA p.07',termsId:term.id})
async function rejectPreview(en,zh,shot,status=409) {
  const v=await response('op_preview',()=>click('Preview',dialog),status)
  report.denials.push({phase,role,endpoint:'op_preview',status,reason:v.error})
  check('拒绝原因 '+en,v.error,en+' / '+zh)
  await text(en,dialog)
  await absent(['Submit for review'],dialog)
  await language('zh-CN')
  await text(zh,dialog)
  await absent(['提交复核'],dialog)
  if (shot) await snap(shot,dialog.locator('[role=alert]'))
  await language('en')
}
async function chooseTerms(type,limit) {
  const labels=await options('termsId')
  check('收付表单方向',await dialog.locator('h2').innerText(),type===receipt?collect:remit)
  check('仅列可收付条款、方向及余额',labels,limit?[terms+' · '+A+' → '+B+' · '+fmt(limit)]:[])
  if (limit) {
    await fill({termsId:term.id})
    check('自动填入可收付上限',await field('amount').inputValue(),yuan(limit))
  } else {
    check('无可选条款时禁止送审',[await field('termsId').evaluate(e=>e.required&&!e.validity.valid),
      await field('termsId').locator('option:checked').textContent()],[true,'No eligible records'])
  }
}
async function noChoice(type) {
  await click(type===receipt?collect:remit,page.locator('.op-bar'))
  await chooseTerms(type,0)
  await close()
}
async function setup() {
  step('经办 · 样例准入、仅试算及计日口径')
  await enter('prepare')
  baseline=await ops()
  const people=baseline.people
  check('三户有效且已准入',people.map(p=>[p.code,p.kind,p.status,p.paid]),[
    ['A','LP','admitted',600000000],['B','LP','admitted',380000000],['GP','GP','admitted',20000000]])
  ;[lp,beneficiary,gp]=people.map(x=>x.id)
  const foreign=await api('ops',{fund:otherFund,asof:day})
  otherLP=foreign.people.find(x=>x.kind==='LP'&&x.status==='admitted')?.id
  if (!otherLP || people.some(x=>x.id===otherLP)) throw Error('缺少独立的跨基金 LP')
  check('初始台账及总账',[baseline.premiums,baseline.premiumHeld,baseline.cash,baseline.available,(await ledger()).entries.length],
    [[],0,cash,cash,0])
  check('初始净值与 Carry',await amounts(page),[fmt(cash),'0.00',fmt(carry),fmt(nav)])
  await noChoice(receipt)
  await form('Set terms',quote,'2026-07-07')
  await fill({interest:lp,gp,hurdle:'8',carry:'20',premium:'3.65'})
  check('默认仅试算，按 ACT/365',[await field('premiumMode').inputValue(),await field('premiumDays').inputValue(),
    await field('beneficiaryId').count(),await options('premiumDays')],['quote','ACT365',0,['ACT/365','ACT/360','ACT/ACT']])
  await fill({base:'100000',purpose:'Equalisation',beneficiary:'Demo estimate',start:startDay,end:endDay,premiumDays:'ACT360'})
  const q=await preview()
  check('ACT/360 一次舍入至分',[q.premium,q.lines,(await pairs(dialog))['Separate premium estimate']],[101389,[],'1,013.89'])
  await snap('01-quote-en',dialog.locator('.pair').first())
  const pending=await submit(q)
  await enter('review')
  await open(quote,'Pending review')
  const approved=await decide(pending)
  check('仅试算核准后不产生收付台账',[(await ops()).premiums,await book().count()],[[],0])
  await api('post',cmd(approved),422,/No journal/)
  step('经办 · 指定不同 LP，验证日期、试算签名及跨基金')
  await enter('prepare')
  await noChoice(receipt)
  await form('Set terms',terms,startDay)
  await fill({interest:lp,gp,hurdle:'8',carry:'20',premium:'3.65',premiumMode:'agency',
    base:'100000',purpose:'Equalisation',start:startDay,end:startDay})
  check('付款人仅 LP，受益人排除本人和 GP',[await options('interest'),await options('beneficiaryId'),await field('beneficiary').count()],[[A,B],[B],0])
  await fill({beneficiaryId:beneficiary,interest:beneficiary})
  check('更换付款人后清空旧受益户',[await field('beneficiaryId').inputValue(),await options('beneficiaryId')],['',[A]])
  await fill({interest:lp,beneficiaryId:beneficiary})
  await rejectPreview('Check premium period and rate','补偿期间或费率错误',null,422)
  await fill({start:'2027-10-15',end:'2028-10-15',premiumDays:'ACTACT'})
  const leap=await preview()
  check('跨闰年 ACT/ACT 78/365 + 288/366',[leap.premium,(await pairs(dialog))['Separate premium estimate']],[365213,'3,652.13'])
  await click('Edit',dialog)
  await fill({premiumDays:'ACT365',start:startDay,end:endDay})
  for (const lang of ['zh-CN','en']) {
    await language(lang)
    const labels=await dialog.locator('.op-fields select').evaluateAll(es=>Object.fromEntries(es.map(e=>[e.name,[e.parentElement.firstChild.textContent,e.selectedOptions[0].textContent]])))
    check(lang+' 条款双语与选值',[labels.premiumMode,labels.premiumDays,labels.beneficiaryId],lang==='en'?
      [['Equalisation handling','Collect on behalf of an LP'],['Premium day count','ACT/365'],['Receiving LP',B]]:
      [['补偿处理','逐户代收代付'],['补偿计日','ACT/365'],['代付受益 LP',B]])
    await snap('02-agency-'+lang,field('premiumMode'))
  }
  const v=await preview()
  check('100 天 ACT/365，条款不生成分录',[v.premium,v.lines,v.data.interest===lp,v.data.beneficiaryId===beneficiary,
    Object.hasOwn(v.data,'beneficiary'),v.data.start,v.data.end],[due,[],true,true,false,startDay,endDay])
  const p=await pairs(dialog)
  check('试算金额及受益 LP',[p['Separate premium estimate'],p['Receiving LP'],p['Premium day count']],['1,000.00',B,'ACT/365'])
  for (const id of [lp,gp]) await api('op_preview',{data:{...v.data,beneficiaryId:id}},422,/Another active LP required/)
  await api('op_preview',{data:{...v.data,beneficiaryId:otherLP}},404,/Missing or inactive reference/)
  await api('op_submit',{data:{...v.data,premiumDays:'ACT360'},signature:v.signature},409,/Preview expired/)
  term=await submit(v)
  check('待审不挂账',[(await ops()).premiums,await book().count()],[[],0])
  for (const id of [approved.id,term.id])
    await api('op_preview',{data:{...eventData('P07-EARLY',receipt,'1'),termsId:id}},404,/Missing or inactive reference/)
  await api('op_review',{...cmd(term),accept:true},403,/Independent review required/)
  step('复核 · 生效日期、中文试算与台账')
  await enter('review')
  await open(terms,'Pending review')
  await language('zh-CN')
  const zh=await pairs(dialog)
  check('中文条款预览',[zh['单列补偿试算'],zh['代付受益 LP'],zh['补偿处理']],['1,000.00',B,'逐户代收代付'])
  await snap('03-review-zh',dialog.locator('.pair').first())
  await language('en')
  term=await decide(term)
  await asOf('2026-07-07')
  check('生效日前不可见',await book().count(),0)
  await asOf(startDay)
  await checkBook(0,0)
  await asOf(day)
  await checkBalances(0,0)
  check('核准两条款后当月凭证数',(await ledger()).entries.length,0)
}

async function checkBook(received,paid) {
  const held=received-paid, en=lang==='en'
  const section=book()
  await section.waitFor()
  check('台账表头 '+lang,await section.locator('th').allInnerTexts(),en?
    ['Terms','Payer → recipient','Due','Received','Remitted','Outstanding','Held']:
    ['条款','付款 → 受益','应收','累计已收','累计已付','未收','待付'])
  check('按条款逐项核对 '+lang,await cells(section),[[terms+' '+startDay+' → '+endDay+' · ACT365',A+' → '+B,
    ...[due,received,paid,due-received,held].map(fmt)]])
  check('台账合计 '+lang,(await section.locator('.linehead b').innerText()).replace(/\s+/g,' '),
    (en?'Held for LPs ':'已收未付 ')+fmt(held))
}
async function checkBalances(received,paid) {
  await checkBook(received,paid)
  const s=await ops(), held=received-paid, b=s.navBridge
  check('应收、累计收付、未收、待付及合同关联',s.premiums.map(r=>[r.id===term.id,r.payer===lp,r.beneficiary===beneficiary,
    r.amount,r.received,r.paid,r.outstanding,r.held]),[[true,true,true,due,received,paid,due-received,held]])
  check('待付从可用资金扣减',[s.premiumHeld,s.cash,s.feesDue,s.reserved,s.available],[held,cash+held,0,0,cash])
  check('LP 收付归属及 GP 隔离',s.people.map(p=>[p.code,p.premiumOut,p.premiumIn]),[['A',received,0],['B',0,paid],['GP',0,0]])
  const equity=x=>x.people.map(p=>pick(p,['commit','paid','paidInvestment','paidFees','flows','basis','paidOut','returned','carryAccrued','unpaid']))
  check('认缴、实缴、权益现金流、项目和业绩不变',[isDeepStrictEqual(equity(s),equity(baseline)),
    isDeepStrictEqual(s.projects,baseline.projects),isDeepStrictEqual(s.metrics,baseline.metrics)],[true,true,true])
  check('资产、负债及净值',[b.assets,b.liabilities,b.bookNet,b.gross,b.estimatedCarry,b.net,b.complete,b.diff,b.provisionDiff],
    [cash+held,held,cash,cash,carry,nav,true,0,0])
  check('界面 Carry 试算及净值',await amounts(page),[fmt(cash),'0.00',fmt(carry),fmt(nav)])
  return s
}
async function invalid() {
  step('经办 · 到期、未收先付、超收、重复条款与 KYC')
  await enter('prepare')
  await noChoice(payout)
  const first=eventData('P07-FIRST',receipt,'0.01')
  await api('op_preview',{data:{...first,type:payout}},409,/Over settlement/)
  await api('op_preview',{fund:otherFund,data:first},404,/Missing or inactive reference/)
  await api('op_preview',{data:{...term.payload.data,day:'2026-10-31',number:'P07-REPLACE'}},409,/Unsettled premium/)
  await form(collect,'P07-INVALID','2026-10-15')
  await chooseTerms(receipt,due)
  await fill({amount:'1.00',bank:'SYN-CHECK'})
  await rejectPreview('Premium period open','补偿计息期间尚未结束','04-period-zh')
  await fill({day:'2030-01-01'})
  await rejectPreview('Check both parties','收付双方均须通过有效 KYC')
  await fill({day:endDay,amount:'1000.01'})
  await rejectPreview('Over settlement','超出应收未收或已收未付余额','05-limit-zh')
  await close()
  await checkBalances(0,0)
}
function journalRows(m,en) {
  const names=en?['Bank deposits','Equalisation held for partners']:[bank,heldAccount]
  const debit=m.type===receipt?0:1
  return names.map((name,i)=>[name,i===debit?fmt(m.amount):'—',i!==debit?fmt(m.amount):'—'])
}
async function detail(m) {
  const en=lang==='en', p=await pairs(dialog)
  const keys=en?['Event amount · CNY','Paying LP → receiving LP','Balance after posting','Equalisation terms','Bank reference']:
    ['业务金额 · CNY','付款 LP → 受益 LP','本次后余额','原补偿条款','银行流水号']
  check('明细 '+lang+' '+m.number,keys.map(k=>p[k]),[fmt(m.amount),'A → B',fmt(m.type===receipt?due-m.received:m.received-m.paid),terms,m.bank])
  check('借贷科目和金额 '+lang,await cells(dialog),journalRows(m,en))
}
async function refile(m) {
  // A returned attempt must leave the amount available and allow correcting the same bank leg.
  await form(collect,'P07-RETURN',m.date)
  await chooseTerms(receipt,due)
  await fill({amount:'333.32',bank:m.bank})
  const attempt=await submit(await preview())
  await enter('review')
  await open(attempt.number,'Pending review')
  await click('Return',dialog)
  const note='Synthetic check: confirm the final cent'
  await fill({note})
  const returned=await response('op_review',()=>click('Confirm return',dialog))
  await text('Returned',log(attempt.number))
  check('退回版本、原因和未入账',[returned.status,returned.version,returned.note,(await ledger()).entries.length],
    ['returned',2,note,0])
  await checkBalances(0,0)
  await enter('prepare')
  await open(attempt.number,'Returned')
  await text(note,dialog)
  await click('Correct and refile',dialog)
  check('补正清空编号，保留原条款、日期、流水与金额',[await field('number').inputValue(),
    await field('termsId').inputValue()===term.id,await field('day').inputValue(),await field('bank').inputValue(),
    await field('amount').inputValue()],['',true,m.date,m.bank,'333.32'])
  await fill({number:m.number})
}
async function prepare(m,i,before) {
  step('经办 · '+m.number+' '+(m.type===receipt?'代收 ':'代付 ')+fmt(m.amount))
  if (role!=='prepare') await enter('prepare')
  const limit=m.type===receipt?due-before.received:before.received-before.paid
  if (i===0) await refile(m)
  else {
    await form(m.type===receipt?collect:remit,m.number,m.date)
    await chooseTerms(m.type,limit)
  }
  await fill({bank:m.bank,amount:yuan(m.amount)})
  if (i<2) {
    await text('Record confirmed bank activity only. No bank instruction is sent.',dialog)
    await language('zh-CN')
    await text('仅登记已发生的银行交易，不发起银行指令。',dialog)
    check('切换语言后合同及输入金额保留',[await field('termsId').inputValue()===term.id,await field('amount').inputValue()],[true,yuan(m.amount)])
    await snap('06-form-'+m.number+'-zh',field('termsId'))
    await language('en')
  }
  if (i===1) {
    await fill({amount:'333.34'})
    await rejectPreview('Over settlement','超出应收未收或已收未付余额','07-excess-payout-zh')
    await fill({bank:'  syn-p07-r1  ',amount:yuan(m.amount)})
    await rejectPreview('Duplicate bank reference','银行流水已登记')
    await fill({bank:m.bank})
  }
  if (i===2) {
    await fill({day:endDay})
    await rejectPreview('Later settlement','此条款已有后续收付')
    await fill({day:m.date,amount:'666.68'})
    await rejectPreview('Over settlement','超出应收未收或已收未付余额')
    await fill({amount:yuan(m.amount)})
  }
  const v=await preview()
  check('收付试算、签约双方、可用余额及本次发生',[v.type,v.day,v.amount,v.payer,v.beneficiary,v.remaining,
    v.settlement.id===term.id,v.settlement.received,v.settlement.paid],[m.type,m.date,m.amount,'A','B',limit-m.amount,true,before.received,before.paid])
  await detail(m)
  if (i<2) {
    await snap('08-preview-'+m.number+'-en',dialog.locator('table'))
    await language('zh-CN')
    await detail(m)
    await narrowShot('09-preview-'+m.number+'-zh-mobile',dialog.locator('table'))
    await language('en')
    await api('op_submit',{data:{...v.data,amount:'0.02'},signature:v.signature},409,/Preview expired/)
  }
  const pending=await submit(v)
  await open(m.number,'Pending review')
  await absent(['Approve','Check and post'],dialog)
  await text('Withdraw',dialog)
  await close()
  await api('op_review',{...cmd(pending),accept:true},403,/Independent review required/)
  if (i===0) await api('op_preview',{data:{...v.data,number:'P07-DUP',bank:m.bank.toLowerCase()}},409,/Duplicate bank reference/)
  await checkBalances(before.received,before.paid)
  return pending
}

async function restricted(item) {
  step('只读、分发、管理员 · '+item.number+' 权限')
  for (const next of ['read','ir','admin']) {
    if (next==='read') {
      await enter(next)
      check('只读不显示待审事项',await log(item.number).count(),0)
    } else {
      await profile(next)
      await absent(['Operations','Ledger'],page.locator('nav'))
      await api('ops',{asof:day},403,next==='admin'?/管理账号/:/No access/)
    }
    const rule=next==='admin'?/管理账号/:next==='ir'?/No access/:/Preparer only/
    await api('op_preview',{data:item.payload.data},403,rule)
    await api('op_submit',{data:item.payload.data,signature:item.payload.signature},403,rule)
    await api('op_review',{...cmd(item),accept:true},403,next==='read'?/Independent review required/:rule)
    if (next!=='read') await api('post',cmd(item),403,next==='admin'?/管理账号/:/无总账访问权限/)
  }
}
async function post(m,i,before,pending) {
  step('复核 · '+m.number+' 版本、独立核准与本地过账')
  await enter('review')
  if (i<2) {
    await api('op_preview',{data:pending.payload.data},403,/Preparer only/)
    await api('op_submit',{data:pending.payload.data,signature:pending.payload.signature},403,/Preparer only/)
    await api('op_review',{...cmd(pending),fund:otherFund,accept:true},404,/不存在于当前基金/)
    await api('post',cmd(pending),409,/须先复核/)
  }
  await open(m.number,'Pending review')
  await absent(['Check and post','Withdraw'],dialog)
  await detail(m)
  const approved=await decide(pending)
  await checkBalances(before.received,before.paid)
  const gl=await ledger()
  check('待过账只列为未处理，不产生凭证',[gl.blocked.includes(m.number),gl.entries.length],[true,i])
  if (i<2) {
    await api('op_review',{...cmd(pending),accept:true},409,/Stale version/)
    await api('post',cmd(pending),409,/须先复核/)
    await api('post',{...cmd(approved),fund:otherFund},404,/不存在于当前基金/)
    for (const next of ['prepare','read']) {
      await enter(next)
      if (next==='prepare') {
        await open(m.number,'To post')
        await absent(['Approve','Check and post','Withdraw'],dialog)
        await close()
      } else check('只读运营页不显示未过账事项',await log(m.number).count(),0)
      await api('post',cmd(approved),403,/只有复核岗可以过账/)
    }
    await enter('review')
  }
  await open(m.number,'To post')
  await detail(m)
  const {seq}=await decide(approved,true)
  await api('post',cmd(approved),409,/已经过账/)
  await checkBalances(m.received,m.paid)
  const posted=await ledger()
  const entries=posted.entries.filter(x=>x.item===approved.id)
  check('重复请求后仅一张凭证',[entries.length,posted.entries.length,posted.debit,posted.credit,posted.blocked],
    [1,i+1,m.received+m.paid,m.received+m.paid,[]])
  const e=entries[0]
  check('过账凭证来源及经办复核',[e.source,e.day,e.seq,e.amount,e.version,e.maker,e.reviewer,e.operator],
    [m.number,m.date,seq,m.amount,2,'经办01','复核02','复核02'])
  check('借贷金额、币种与条款和双方逐行关联',e.lines.map(l=>[l.account,l.dr_cr,l.amount_cents,l.currency,
    l.terms===term.id,l.payer===lp,l.beneficiary===beneficiary]),[bank,heldAccount].map((a,j)=>
      [a,(m.type===receipt)===(j===0)?'D':'C',m.amount,'CNY',true,true,true]))
  const held=m.received-m.paid
  const account=name=>posted.accounts.find(x=>x.name===name)
  const fields=['opening','debit','credit','closing']
  check('银行与代收科目试算平衡',[bank,heldAccount].map(a=>fields.map(k=>account(a)?.[k])),
    [[cash,m.received,m.paid,cash+held],[0,m.paid,m.received,m.paid-m.received]])
  const je='JE-'+String(seq).padStart(6,'0')
  await open(m.number,'Posted')
  check('界面凭证编号',(await dialog.innerText()).includes(je),true)
  await absent(['Approve','Check and post','Return','Withdraw'],dialog)
  if (i===0 || i===moves.length-1) await snap('10-posted-'+m.number+'-en',dialog.locator('table'))
  await close()
  report.postings.push({source:m.number,date:m.date,je,amount:m.amount,received:m.received,paid:m.paid,
    outstanding:due-m.received,held,cash:cash+held,available:cash})
  save()
}
async function reader(m,final) {
  step('只读 · '+(final?'结清、截止日回查与总账':'代收余额、可用资金与净值'))
  await enter('read')
  const s=await checkBalances(m.received,m.paid)
  check('只读不显示退回事项',await log('P07-RETURN').count(),0)
  check('已过账事项隐藏原件和银行流水',s.records.filter(x=>[receipt,payout].includes(x.payload.type)).map(x=>
    ['data','bank'].some(k=>Object.hasOwn(x.payload,k))),report.postings.map(()=>false))
  await open(m.number,'Posted',true)
  const detailText=await dialog.innerText()
  check('只读详情隐藏原件及流水',[detailText.includes('Synthetic LPA'),detailText.includes(m.bank)],[false,false])
  await absent(['Approve','Check and post','Return','Withdraw'],dialog)
  await close()
  await snap(final?'13-cleared-en':'11-held-en',book())
  await language('zh-CN')
  await checkBook(m.received,m.paid)
  if (final) await snap('13-cleared-zh',book())
  else await narrowShot('11-held-zh-mobile',book())
  await language('en')
  if (final) {
    for (const cut of [{date:'2026-10-15',received:0,paid:0},...moves]) {
      await asOf(cut.date)
      await checkBook(cut.received,cut.paid)
    }
    await asOf(day)
  }
  const held=m.received-m.paid
  await tab('Distributions')
  check('可分配上限排除代收余额',await amounts(page),[fmt(cash+held),'0.00',fmt(cash),'0.00'])
  await tab('Performance')
  await absent(['Export Excel'],page.locator('.ops'))
  const tie=page.locator('.nav-tie')
  await tie.locator('summary').click()
  const p=await pairs(tie)
  check('净值勾稽',[p.Assets,p.Liabilities,p['Book equity'],p['Hypothetical Carry'],p['NAV after estimated Carry'],p['Balance sheet difference']],
    [cash+held,held,cash,carry,nav,0].map(fmt))
  const table=page.locator('.ops table'), heads=await table.locator('th').allInnerTexts()
  const rows=(await cells(table)).filter(r=>!r[0].includes('Tide Analytics'))
  check('基金与 LP、GP 权益',rows.map(r=>[r[0],r[heads.indexOf('NAV')]]),[
    ['Harbor I fund',fmt(nav)],['Atlas LP LP',fmt(857569315)],['Beacon LP LP',fmt(547759068)],['Harbor GP GP',fmt(30000000)]])
  if (!final) await snap('12-nav-en',tie)
  await language('zh-CN')
  const zh=await pairs(tie)
  check('中文总账负债和净值',[zh['总账负债'],zh['扣除预计 Carry 后净值']],[fmt(held),fmt(nav)])
  await language('en')
  await click('Ledger',page.locator('nav'))
  const date=page.locator('input[type=month]').first()
  await date.waitFor()
  if (await date.inputValue()!==month) await response('ledger',()=>date.fill(month))
  const account=page.getByRole('cell',{name:'Equalisation held for partners',exact:true})
  await account.waitFor()
  const trial=account.locator('xpath=ancestor::table')
  check('总账代收科目期初、借贷、期末',(await cells(trial)).find(r=>r[0]==='Equalisation held for partners'),
    ['Equalisation held for partners','0.00',fmt(m.paid),fmt(m.received),fmt(m.paid-m.received)])
  await absent(['Export ledger','Lock period'],page.locator('main'))
  await page.getByRole('button',{name:/^Posted this month/}).click()
  const posted=page.locator('main table').filter({has:button('View entry')})
  await posted.waitFor()
  const vouchers=await cells(posted)
  check('当月凭证来源、编号、日期和金额',vouchers.map(r=>[r[0],r[1],r[3]]).sort(),
    report.postings.map(x=>[x.source+' '+x.je,x.date,fmt(x.amount)]).sort())
  await snap(final?'14-ledger-en':'12-ledger-en',posted)
  const row=posted.locator('tbody tr').filter({hasText:m.number})
  await click('View entry',row)
  await dialog.locator('table').waitFor()
  check('只读总账英文分录',await cells(dialog),journalRows(m,true))
  await language('zh-CN')
  check('只读总账中文分录',await cells(dialog),journalRows(m,false))
  await absent(['确认过账','发起冲销'],dialog)
  await snap(final?'15-cleared-je-zh':'12-held-je-zh',dialog.locator('table'))
  await close()
}

async function run() {
  console.log('Evidence',work)
  await start()
  await setup()
  await invalid()
  for (const [i,m] of moves.entries()) {
    const before=moves[i-1]||{received:0,paid:0}
    const pending=await prepare(m,i,before)
    if (i<2) await restricted(pending)
    await post(m,i,before,pending)
    if (i===1 || i===moves.length-1) await reader(m,i===moves.length-1)
  }
  step('经办 · 结清后双向余额均不可再用')
  await enter('prepare')
  for (const type of [receipt,payout]) {
    await noChoice(type)
    await api('op_preview',{data:eventData('P07-EXTRA',type,'0.01',day)},409,/Over settlement/)
  }
  check('跨基金无代收条款',(await api('ops',{fund:otherFund,asof:day})).premiums,[])
  check('五种独立身份',new Set(Object.values(ids)).size,5)
  check('全部过账来自浏览器',[report.postings.length,report.http.filter(x=>x[2]==='/api/post'&&x[3]===200).length],[5,5])
  // A fresh browser can request /state once before a training identity is selected.
  const unexpected=report.http.filter(r=>r[3]>=400)
  for (const d of report.denials) {
    const i=unexpected.findIndex(([stage,who,key,status])=>stage===d.phase && who===d.role &&
      key==='/api/'+d.endpoint && status===d.status)
    if (i<0) fail('拒绝记录缺少 HTTP 证据',d.endpoint,d.status)
    else unexpected.splice(i,1)
  }
  const first=unexpected[0]
  if (first && first[0]==='启动' && !first[1] && first[2]==='/api/state' && first[3]===401) unexpected.shift()
  check('未预期的 HTTP 错误',unexpected,[])
  check('验收期间打包程序未变',isDeepStrictEqual(hashes(),report.files),true)
}
run().catch(async e=>{
  fail('中断',clean(e.stack||e),'完成全部步骤')
  if (page && !page.isClosed()) await page.screenshot({path:out('failure.png'),animations:'disabled'}).catch(()=>{})
}).finally(async()=>{
  if (browser) await browser.close().catch(()=>fail('Chrome 关闭','失败','完成'))
  if (server?.pid && server.exitCode===null && server.signalCode===null) {
    const done = once(server,'exit')
    server.kill()
    await done
    report.serverStopped = true
  }
  report.ended = new Date().toISOString()
  report.result = report.failures.length ? 'FAIL' : 'PASS'
  save()
  console.log(report.result,report.checks.length+' checks passed, '+report.failures.length+' failures, '+report.screens.length+' screenshots')
  process.exitCode = report.failures.length ? 1 : 0
})
