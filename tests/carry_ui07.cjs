// C07-03/04/06. node tests/carry_ui07.cjs [unpacked FundHarbor directory]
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
const qa = path.resolve(__dirname, '../.qa/roleui07')
fs.mkdirSync(qa, {recursive:true})
const work = fs.mkdtempSync(path.join(qa, 'run-'))
const out = name => path.join(work, name)
Object.assign(process.env, {TEMP:work, TMP:work, TMPDIR:work, PYTHONDONTWRITEBYTECODE:'1'})
const {chromium} = require('playwright')
const day = '2026-01-01', fundName = 'Harbor I'
const terms = 'C07-ATLAS', fee = 'C07-FEE', carry = 'C07-CARRY'
const desktop = {width:1440,height:900}, narrow = {width:390,height:844}
const roles = {prepare:['Maker 01','Preparer'],review:['Reviewer 02','Reviewer'],read:['Reader 04','Read only'],ir:['Delivery 03','Distribution']}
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
  return Object.fromEntries(['static/ui.js','static/ui.css','demo.py','operations.py','contracts.py','carry.py','ledger.py','performance.py','accounts.py','flow.py','server.py'].map(file =>
    [file,createHash('sha256').update(fs.readFileSync(path.join(root,'app',file))).digest('hex')]))
}
const allowed = new Set(['status','state','session','training','ops','op_preview','op_submit','op_review','post','ledger','preview'])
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
    if (!local || (['op_preview','op_submit'].includes(api) && !['terms','fee_rule','plan','carry_accrual'].includes(req.postDataJSON().data?.type))) {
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
const log = id => page.locator('.op-log tbody tr').filter({hasText:id})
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
  if (!role) check('第三个样例基金',(await select.locator('option').allTextContents())[2],fundName)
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
  await page.screenshot({path:out(file),fullPage:!info.drawer,animations:'disabled'})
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
    if (grids.length) await snap(name+'-right')
    await scope.locator('.table:visible').evaluateAll(nodes=>nodes.forEach(n=>{n.scrollLeft=0}))
  } finally { await page.setViewportSize(desktop) }
}
async function rules() {
  step('经办 · Harbor I 投资人合同与管理费条款')
  await profile('prepare')
  await ops()
  await tab('Carry terms')
  await form('Set terms',terms,'2025-06-01')
  const options = {returnFees:'yes',prefFees:'no',repayOrder:'investment_first',interestMode:'compound',dayCount:'ACT365'}
  await fill({interest:{label:'Atlas LP · A'},gp:{label:'Harbor GP · GP'},hurdle:'8',carry:'20',catchup:'0',...options})
  const atlas = await field('interest').inputValue(), gp = await field('gp').inputValue()
  for (const locale of ['zh-CN','en']) {
    await language(locale)
    const labels = locale==='en' ? ['Return management fee contributions','Fees earn preferred return','Return order','Preference method','Day count'] :
      ['返还管理费实缴额','管理费计入优先基数','返还顺序','优先收益计息方式','计日基础']
    const input = await dialog.locator('.op-fields select').evaluateAll(elements=>Object.fromEntries(elements.map(e=>[e.name,[e.parentNode.firstChild.textContent,e.value]])))
    check(locale+' 切换后合同字段及选值',Object.keys(options).map(k=>input[k]),Object.values(options).map((v,i)=>[labels[i],v]))
    await snap('01-terms-'+locale,field('repayOrder'))
  }
  const termPreview = await preview()
  check('新合同预览',{...pick(termPreview.terms,Object.keys(options)),gp:termPreview.terms.gp,hurdle:termPreview.terms.hurdle,carry:termPreview.terms.carry},
    {...options,gp,hurdle:800,carry:2000})
  const termItem = await submit(termPreview)
  await tab('Expenses')
  await form('Fee terms',fee,'2026-08-15')
  const policy = {base:'invested',dayCount:'ACT365',paymentOrder:'fee_first'}
  await fill({interest:atlas,rate:'3.65',...policy})
  await language('zh-CN')
  await text('管理费条款',dialog)
  await snap('02-fee-zh')
  await language('en')
  const feePreview = await preview()
  check('管理费条款预览',feePreview.rule,{...policy,rate:365})
  const labels = ['Fee basis','Day count','Receipt order']
  check('管理费条款显示',pick(await pairs(dialog),labels),{'Fee basis':'Paid-in for investment','Day count':'ACT / 365','Receipt order':'Fees first'})
  await snap('03-fee-en')
  const feeItem = await submit(feePreview)
  step('复核 · 两份条款独立核准')
  await profile('review')
  await ops()
  for (const item of [termItem,feeItem]) {
    await api('op_preview',{data:item.payload.data},403,/Preparer only/)
    await api('op_submit',{data:item.payload.data,signature:item.payload.signature},403,/Preparer only/)
    await open(item.number,'Pending review')
    await decide(item)
  }
  await tab('Carry terms')
  await absent(['Accrue Carry','Reverse Carry','Set terms'])
  const section = page.locator('.ops details').filter({hasText:'Atlas LP'}).first()
  await section.locator('summary').click()
  const en = {'Return management fee contributions':'Yes','Fees earn preferred return':'No','Return order':'Investment first','Preference method':'Compound · effective annual rate','Day count':'ACT / 365'}
  const zh = {'返还管理费实缴额':'是','管理费计入优先基数':'否','返还顺序':'投资优先','优先收益计息方式':'复利 · 年有效利率','计日基础':'ACT / 365'}
  check('核准后英文合同明细',pick(await pairs(section),Object.keys(en)),en)
  check('原批次投资实缴与管理费拆分',await cells(section.locator('table')),[['2025-01-01','CC-01','H-IN-0','6,000,000.00','0.00','Pro rata']])
  await snap('04-effective-en',section)
  await language('zh-CN')
  check('核准后中文合同明细',pick(await pairs(section),Object.keys(zh)),zh)
  await narrowShot('05-effective-zh-mobile',section)
  await language('en')
  return {atlas,gp,termId:termItem.id}
}
async function feeCall() {
  await click('Capital calls',page.locator('nav'))
  await click('New capital call',page.locator('.fundline'))
  await fill({number:'CC-C07',quarter:'2026-Q3',due:'2026-10-15',investment:'0'})
  await field('fee').check()
  check('默认采用分段合同',await field('feeMode').isChecked(),true)
  await dialog.locator('summary').filter({hasText:'Excused investors'}).click()
  const exclude = dialog.locator('label').filter({hasText:'Beacon LP'}).locator('input')
  await exclude.check()
  await fill({exclusionReason:'Synthetic waiver p.08'})
  const call = await response('preview',()=>click('Preview allocation',dialog))
  await text('Fee schedule',dialog)
  return call
}
async function fees(ids) {
  step('经办 · 分段计费及项目排除')
  await profile('prepare')
  const v = await feeCall()
  // Atlas has 6m paid in. Q3 has 45 days at zero and 47 days at 3.65% ACT/365 = 28,200.
  check('缴款试算分户及排除', [v.feeMode,v.total,v.rows.map(r=>[r.code,r.fee,r.due]),v.exclusionReason],
    ['contract',2820000,[['A',2820000,2820000],['GP',0,0]],'Synthetic waiver p.08'])
  const a = v.rows.find(r=>r.code==='A')
  check('按生效日切段及计费基数',a.feeSegments.map(x=>[x.start,x.end,x.days,x.base,x.principal,x.rate,x.dayCount,x.amount]),
    [['2026-07-01','2026-08-14',45,'commitment',600000000,0,'QUARTER',0],['2026-08-15','2026-09-30',47,'invested',600000000,365,'ACT365',2820000]])
  check('管理费及本次应缴',await dialog.locator('.parts b').allInnerTexts(),['0.00','28,200.00','28,200.00'])
  check('实际可见缴款行',await cells(dialog.locator('table')),[['Atlas LP A · LP','3.65%','0.00','28,200.00','28,200.00'],['Harbor GP GP · GP','0%','0.00','0.00','0.00']])
  check('排除合同和依据',(await pairs(dialog))['Excluded agreements'],'B · Synthetic waiver p.08')
  const schedule = dialog.locator('details').filter({hasText:fee})
  await schedule.locator('summary').click()
  const detail = (await schedule.innerText()).replace(/\s+/g,' ')
  for (const value of ['2026-07-01 — 2026-08-14 45d QUARTER','2026-08-15 — 2026-09-30 47d ACT365','6,000,000.00 × 3.65% · Synthetic LPA p.07','28,200.00']) {
    check('分段明细 '+value,detail.includes(value),true)
  }
  await snap('06-schedule-en',schedule)
  await language('zh-CN')
  await text('分段计费明细',dialog)
  await narrowShot('07-schedule-zh-mobile',schedule)
  await close()
  await language('en')
  await ops()
  await tab('Expenses')
  step('经办 · 9 月免收条款待审时仍按已核准费率试算')
  await form('Fee terms','C07-WAIVE','2026-09-01')
  await fill({interest:ids.atlas,rate:'0',base:'invested',dayCount:'ACT360',paymentOrder:'pro_rata'})
  const waiver = await submit(await preview())
  const pending = await feeCall()
  check('免收未经复核不能改变原试算及签名',[pending.signature===v.signature,pending.total],[true,2820000])
  check('待审期间界面金额',await dialog.locator('.parts b').allInnerTexts(),['0.00','28,200.00','28,200.00'])
  await close()
  step('复核后重算 · 8 月 17 天收费，9 月 30 天免收')
  await profile('review')
  await ops()
  await open(waiver.number,'Pending review')
  await decide(waiver)
  await profile('prepare')
  const changed = await feeCall()
  const segments = changed.rows.find(r=>r.code==='A').feeSegments
  check('已审核免收按生效日切段（分）',segments.map(g=>[g.start,g.end,g.days,g.rate,g.dayCount,g.amount]),[
    ['2026-07-01','2026-08-14',45,0,'QUARTER',0],
    ['2026-08-15','2026-08-31',17,365,'ACT365',1020000],
    ['2026-09-01','2026-09-30',30,0,'ACT360',0]])
  check('生效后费率版本、总额与签名变化',[segments.at(-1).rule===waiver.id,changed.total,changed.signature!==v.signature],[true,1020000,true])
  check('生效后界面金额',await dialog.locator('.parts b').allInnerTexts(),['0.00','10,200.00','10,200.00'])
  const revised = dialog.locator('details').filter({hasText:waiver.number})
  await revised.locator('summary').click()
  check('界面展示零费率期间',/2026-09-01\s+—\s+2026-09-30\s+30d\s+ACT360/.test(await revised.innerText()),true)
  await snap('07-waiver-approved-en',revised)
  await close()
  step('经办 · 费用计划预览')
  await ops()
  await tab('Expenses')
  await form('Expense plan','C07-PLAN')
  await fill({name:'Management',vendor:'Demo',start:'2026-01-01',end:'2026-01-31',method:'rate'})
  await fill({base:'36500',rate:'10',step:'2026-01-11'})
  await fill({rate2:'20'})
  const plan = await preview()
  check('费用计划 10 天 × 10 元 + 21 天 × 20 元',plan.schedule.map(x=>[x.days,x.amount]),[[31,52000]])
  await text('520.00',dialog)
  await snap('08-plan-en')
  await close()
}

// Independent expectations in yuan. For 365 days Atlas earns 480k and Beacon 228k.
// (9m - 6m - 480k) × 20% + (5.7m - 3.8m - 228k) × 15% = 754,800.
const before = ['15,000,000.00','0.00','754,800.00','14,245,200.00']
const after = ['15,000,000.00','754,800.00','0.00','14,245,200.00']
async function submitCarry(ids) {
  step('经办 · 计提、逐户追溯、借贷及禁止自审')
  await tab('Carry terms')
  check('过账前的计提余额和预计调整',await amounts(page),before)
  await form('Accrue Carry',carry)
  const v = await preview()
  check('计提前净资产、原余额、本次调整、期末余额（分）',[v.nav,v.prior,v.delta,v.target],[1500000000,0,75480000,75480000])
  check('合同、优先收益及 Carry 归属（分）',v.rows.map(r=>[r.code,r.gp===ids.gp,r.gross,r.preferred,r.prior,r.delta,r.target]),
    [['A',true,900000000,48000000,0,50400000,50400000],['B',true,570000000,22800000,0,25080000,25080000]])
  check('新合同版本和投资人',v.rows[0].terms===ids.termId && v.rows[0].interest===ids.atlas,true)
  const box = dialog.locator('.basis-box')
  check('英文计提明细',await pairs(box,':scope > .pair'),{'NAV before Carry':'15,000,000.00','Previously accrued':'0.00',Adjustment:'754,800.00','Closing accrual':'754,800.00'})
  check('两户关联版本及受益 GP',await cells(box.locator('table')),[
    ['A '+terms,'Harbor GP · GP','0.00','504,000.00','504,000.00'],
    ['B TERM-1','Harbor GP · GP','0.00','250,800.00','250,800.00']])
  await box.locator('summary').click()
  const trace = await pairs(box.locator('details'))
  check('优先收益、本金、追补与剩余',Object.entries(trace).map(([k,v])=>[k,v.match(/[\d,]+\.\d{2}%?/g)]),
    [['A',['6,000,000.00','8.00%','480,000.00','6,000,000.00','480,000.00','0.00','2,520,000.00']],
     ['B',['3,800,000.00','6.00%','228,000.00','3,800,000.00','228,000.00','0.00','1,672,000.00']]])
  await snap('09-carry-detail-en',box)
  const journal = dialog.locator('table').last()
  await snap('10-journal-en',journal)
  await language('zh-CN')
  await text('业绩报酬变动',dialog)
  check('中文两户借贷明细',await cells(journal),[
    ['业绩报酬费用','504,000.00','—'],['预提业绩报酬','—','504,000.00'],
    ['业绩报酬费用','250,800.00','—'],['预提业绩报酬','—','250,800.00']])
  await narrowShot('11-carry-detail-zh-mobile',box)
  await snap('12-journal-zh',journal)
  await language('en')
  const item = await submit(v)
  await open(carry,'Pending review')
  await absent(['Approve','Check and post'],dialog)
  await text('Withdraw',dialog)
  await close()
  await api('op_review',{...cmd(item),accept:true},403,/Independent review required/)
  const current = await api('ops',{asof:day})
  check('自审被拒后仍待复核且未入账',[current.records.find(r=>r.id===item.id)?.status,current.carryBalance],['pending',0])
  return item
}
async function restricted(item) {
  step('只读与分发 · 限制待审记录及审批操作')
  await profile('read')
  await ops()
  await tab('Carry terms')
  await absent(['Accrue Carry','Set terms','Reverse Carry'])
  check('只读不可查看待复核计提',await log(carry).count(),0)
  await api('op_preview',{data:item.payload.data},403,/Preparer only/)
  await api('op_submit',{data:item.payload.data,signature:item.payload.signature},403,/Preparer only/)
  await api('op_review',{...cmd(item),accept:true},403,/Independent review required/)
  await snap('13-reader-pending')
  await profile('ir')
  await absent(['Operations','Ledger'],page.locator('nav'))
  await api('ops',{asof:day},403,/No access/)
  await api('op_review',{...cmd(item),accept:true},403,/No access/)
  await api('post',cmd(item),403,/无总账访问权限/)
  await snap('14-distribution')
}
async function book(item) {
  step('复核 · 核准后未过账，检查经办与只读均不能过账')
  await profile('review')
  await ops()
  await tab('Carry terms')
  await api('op_preview',{data:item.payload.data},403,/Preparer only/)
  await api('op_submit',{data:item.payload.data,signature:item.payload.signature},403,/Preparer only/)
  await api('post',cmd(item),409,/须先复核/)
  await open(carry,'Pending review')
  await absent(['Withdraw','Check and post'],dialog)
  await snap('15-review-en',dialog.locator('.action'))
  const approved = await decide(item)
  check('核准未过账不扣减余额',await amounts(page),before)
  for (const next of ['prepare','read']) {
    await profile(next)
    await ops()
    await tab('Carry terms')
    if (next==='prepare') {
      await open(carry,'To post')
      await absent(['Check and post','Approve','Withdraw'],dialog)
      await close()
    } else check('只读不显示待过账事项',await log(carry).count(),0)
    await api('post',cmd(approved),403,/只有复核岗可以过账/)
    const ledger = await api('ledger',{month:'2026-01'})
    check('越权请求后总账仍无本次计提',ledger.entries.filter(r=>r.item===item.id).length,0)
  }
  step('复核 · 确认过账、重复过账拦截及凭证追溯')
  await profile('review')
  await ops()
  await tab('Carry terms')
  await open(carry,'To post')
  const {seq} = await decide(approved,true)
  check('过账后余额、预计调整与假设清算净值',await amounts(page),after)
  await api('post',cmd(approved),409,/已经过账/)
  const ledger = await api('ledger',{month:'2026-01'})
  const entries = ledger.entries.filter(r=>r.item===item.id)
  check('仅有一张计提凭证且总账平衡',[entries.length,ledger.credit===ledger.debit],[1,true])
  const entry = entries[0]
  check('过账凭证来源、经办、复核与日期',[entry.source,entry.maker,entry.reviewer,entry.day,entry.seq],[carry,'经办01','复核02',day,seq])
  check('借贷分户及受益人归属',entry.lines.map(l=>[l.contract,l.account,l.dr_cr,l.amount_cents,
    approved.payload.rows.some(r=>r.interest===l.interest && r.code===l.contract && r.gp===l.gp && r.terms===l.terms)]),
    [['A','业绩报酬费用','D',50400000,true],['A','预提业绩报酬','C',50400000,true],
     ['B','业绩报酬费用','D',25080000,true],['B','预提业绩报酬','C',25080000,true]])
  await open(carry,'Posted')
  await text('Posted',dialog)
  await language('zh-CN')
  await snap('15-posted-zh',dialog.locator('.basis-box'))
  await language('en')
  check('已过账详情的 JE 编号',(await dialog.innerText()).includes('JE-'+String(seq).padStart(6,'0')),true)
  await absent(['Approve','Check and post','Withdraw'],dialog)
  await close()
}
async function nav() {
  step('只读 · 期末净值、总账勾稽及分户汇总')
  await profile('read')
  await ops()
  check('过账不动现金、费用应付或分配应付',await amounts(page),['15,000,000.00','0.00','0.00','15,000,000.00'])
  await tab('Carry terms')
  await open(carry,'Posted',true)
  await absent(['Approve','Check and post','Withdraw','Return'],dialog)
  check('只读详情无原件依据',(await dialog.innerText()).includes('Synthetic LPA'),false)
  await close()
  await tab('Performance')
  await absent(['Export Excel'])
  await page.locator('.nav-tie summary').click()
  check('净值勾稽表',await pairs(page.locator('.nav-tie')),{
    Assets:'15,000,000.00',Liabilities:'754,800.00','Book equity':'14,245,200.00','Unbooked value change':'0.00',
    'NAV with booked accrual':'14,245,200.00','Add back provision':'754,800.00','Before Carry':'15,000,000.00',
    'Hypothetical Carry':'754,800.00','NAV after estimated Carry':'14,245,200.00','Balance sheet difference':'0.00'})
  const table = page.locator('.ops table')
  const rows = await cells(table)
  const heads = await table.locator('th').allInnerTexts()
  check('分户及基金期末 NAV',rows.filter(r=>!r[0].includes('Tide Analytics')).map(r=>[r[0],r[heads.indexOf('NAV')]]),
    [['Harbor I fund','14,245,200.00'],['Atlas LP LP','8,496,000.00'],['Beacon LP LP','5,449,200.00'],['Harbor GP GP','300,000.00']])
  check('基金净 XIRR 与汇总卡片',[rows[0][heads.indexOf('XIRR')],(await amounts(page))[0]],['42.45%','42.45%'])
  const s = await api('ops',{asof:day})
  check('分户净值之和等于基金净值且只扣一次 Carry（分）',
    [s.metrics.filter(m=>['LP','GP'].includes(m.scope)).reduce((a,m)=>a+m.nav,0),s.metrics[0].nav,s.navBridge.bookNet,s.navBridge.adjustment,s.navBridge.provisionDiff,s.navBridge.complete],
    [1424520000,1424520000,1424520000,0,0,true])
  await snap('16-nav-en',table)
  await narrowShot('17-nav-en-mobile',table)
  await language('zh-CN')
  await text('净值勾稽与总账口径')
  check('中文期末净值',(await pairs(page.locator('.nav-tie')))['按已计提余额的净值'],'14,245,200.00')
  await snap('18-nav-zh',table)
}
async function duplicate() {
  step('经办 · 同日重提应拒绝，原计提保持不变')
  await profile('prepare')
  await ops()
  await tab('Carry terms')
  await form('Accrue Carry','C07-REPEAT')
  const err = await response('op_preview',()=>click('Preview',dialog),409)
  check('无差额重提拒绝原因',/No adjustment/.test(err.error),true)
  await text('No adjustment',dialog)
  await absent(['Submit for review'],dialog)
  await snap('19-repeat-en',dialog.locator('[role=alert]'))
  await close()
  const s = await api('ops',{asof:day})
  check('重提后仅原记录已过账',[s.records.filter(r=>r.payload.type==='carry_accrual').map(r=>[r.number,!!r.posted]),s.carryBalance],[[[carry,true]],75480000])
}
async function run() {
  console.log('Evidence',work)
  await start()
  const ids = await rules()
  await fees(ids)
  const item = await submitCarry(ids)
  await restricted(item)
  await book(item)
  await nav()
  await duplicate()
  check('运行期间打包前端及业务代码未变',isDeepStrictEqual(hashes(),report.files),true)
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
  }
  report.ended = new Date().toISOString()
  report.result = report.failures.length ? 'FAIL' : 'PASS'
  save()
  console.log(report.result,report.checks.length+' checks passed, '+report.failures.length+' failures, '+report.screens.length+' screenshots')
  process.exitCode = report.failures.length ? 1 : 0
})
