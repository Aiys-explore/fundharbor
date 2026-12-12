// R07. node tests/statements_ui07.cjs [unpacked FundHarbor directory]
// One Chrome tab, two sequential disposable copies of Harbor I. All actions use the UI.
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
const python = path.join(root, 'runtime/python.exe')
const qa = path.join(repo, '.qa/statements-ui7')
fs.mkdirSync(qa, {recursive:true})
const work = fs.mkdtempSync(path.join(qa, 'run-'))
const out = name => path.join(work, name)
Object.assign(process.env, {TEMP:work, TMP:work, TMPDIR:work, PYTHONDONTWRITEBYTECODE:'1'})
const {chromium} = require('playwright')
const month = '2026-01', start = month+'-01', end = month+'-31'
const fund = 'Harbor I', number = 'R07-CA-01', preset = 'R07 Harbor monthly'
const title = 'Harbor I · January 2026', zhTitle = 'Harbor I 一月财务报告'
const roles = {prepare:['Maker 01','Preparer'], review:['Reviewer 02','Reviewer'], read:['Reader 04','Read only'], ir:['Delivery 03','Distribution']}
const desktop = {width:1440,height:900}, mobile = {width:390,height:844}
const results = {root,fund,month,started:new Date().toISOString(),checks:[],failures:[],screens:[],downloads:[],http:[]}
let server, browser, page, desk, preview, snapshot, dialog, role, fundId, switching, phase = '启动样例'
const actors=new Map(), failedRequests=[]
const save = () => fs.writeFileSync(out('results.json'), JSON.stringify(results,null,2)+'\n')
const hash = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex')
function source() {
  return Object.fromEntries(['static/ui.js','static/ui.css','demo.py','server.py','ledger.py','financials.py',
    'statement_files.py','operations.py','carry.py','performance.py','flow.py'].map(f=>[f,hash(path.join(root,'app',f))]))
}
function step(name) { phase=name; console.log(name); save() }
function check(name,actual,expected) {
  if (isDeepStrictEqual(actual,expected)) results.checks.push({phase,role,name,actual})
  else {
    results.failures.push({phase,role,name,actual,expected})
    console.error('FAIL',phase,name,JSON.stringify(actual ?? null).slice(0,280))
  }
}
const clean = s => String(s).replace(/https?:\/\/[^\s"']+/g,'[local]').replace(/#[\w-]{20,}/g,'[hidden]').slice(0,900)
const button = (name,scope=page) => scope.getByRole('button',{name,exact:true})
const click = (name,scope) => button(name,scope).click()
const nav = name => click(name,page.locator('nav'))
const visible = (name,scope) => scope.getByText(name,{exact:true}).first().waitFor()
const cells = table => table.locator('tbody tr').evaluateAll(rows=>rows.map(r=>Array.from(r.cells,c=>c.innerText.replace(/\s+/g,' ').trim())))
const apiPath = r => new URL(r.url()).pathname
async function response(endpoint, action, match=()=>true) {
  const [r] = await Promise.all([
    page.waitForResponse(r=>apiPath(r)==='/api/'+endpoint && match(r.request().postDataJSON())),
    action()
  ])
  if (r.status()!==200) throw Error(endpoint+' HTTP '+r.status())
  return r.json()
}
const allowed = new Set(['status','state','session','training','ops','op_preview','op_submit','op_review','post',
  'ledger','close','financials','financial_format','financial_preview','financial_submit','financial_view','financial_review','financial_file'])
let origin
async function startDemo(folder) {
  server = spawn(python,['-B',path.join(root,'app/server.py'),'--headless','--demo','--data',out(folder)],{cwd:repo,windowsHide:true})
  server.stderr.on('data',()=>check('样例服务错误输出',true,false))
  const url = await new Promise((resolve,reject)=>{
    const timer = setTimeout(()=>reject(Error('样例服务启动超时')),30000)
    createInterface({input:server.stdout}).once('line',line=>{clearTimeout(timer);resolve(line.trim())})
    server.once('error',()=>{clearTimeout(timer); reject(Error('无法启动内置 Python'))})
    server.once('exit',()=>{clearTimeout(timer); reject(Error('样例服务已退出'))})
  })
  if (!/^http:\/\/127\.0\.0\.1:\d+\/#[\w-]+$/.test(url)) throw Error('样例服务地址异常')
  origin = new URL(url).origin
  return url
}
async function stopDemo() {
  if (server?.pid && server.exitCode===null && server.signalCode===null) {
    const ended=once(server,'exit')
    server.kill()
    await ended
  }
}
async function launch() {
  results.source=source()
  const url=await startDemo('demo')
  browser = await chromium.launch({channel:'chrome',headless:true,downloadsPath:work,env:process.env})
  results.chrome = browser.version()
  page = await browser.newPage({viewport:desktop,acceptDownloads:true,serviceWorkers:'block',reducedMotion:'reduce'})
  page.setDefaultTimeout(10000)
  dialog = page.getByRole('dialog')
  desk = page.locator('.fin-desk')
  preview = desk.locator('fieldset > .fin-preview')
  snapshot = desk.locator('.je-batch .fin-preview')
  page.on('pageerror',err=>check('页面错误',clean(err.message),''))
  page.on('response',r=>{
    const url = apiPath(r)
    if (url.startsWith('/api/')) results.http.push([phase,switching||role,url,r.status()])
    if (r.status()>=400 && !(url==='/api/state' && !role && r.status()===401)) {
      const context={phase,role:switching||role,name:url,actual:r.status(),expected:200}
      results.failures.push(context)
      console.error('FAIL',phase,context.role,url,r.status())
      if (url==='/api/ledger') {
        const request=r.request().postDataJSON()
        failedRequests.push(r.json().then(body=>{
          context.reason=clean(body.error)
          context.requestRole=actors.get(request.asUser)
          context.fund=request.fund===fundId?fund:'Other demo fund'
        }).catch(()=>{}))
      }
    }
  })
  await page.context().route('**/*',route=>{
    const req=route.request(), u=new URL(req.url()), api=u.pathname.slice(5)
    if (u.origin===origin && (u.protocol==='blob:' || ['/','/ui.js','/ui.css','/favicon.ico'].includes(u.pathname)
      || (u.pathname.startsWith('/api/') && allowed.has(api)
       && (!['op_preview','op_submit'].includes(api) || req.postDataJSON().data?.type==='carry_accrual')))) return route.continue()
    check('拦截非验收请求',u.origin===origin ? api : '非本机样例',null)
    return route.abort()
  })
  await page.goto(url)
  await page.locator('.ids button').first().waitFor()
  await language('en')
}

async function language(lang) {
  const html = page.locator('html')
  if (await html.getAttribute('lang')!==lang) await click(lang==='en'?'Switch to English':'切换到中文')
  await page.locator('html[lang="'+lang+'"]').waitFor()
}
async function profile(next) {
  await language('en')
  const [name,caption] = roles[next]
  switching=role ? role+' → '+next : next
  if (role) await click('Switch profile')
  const state=await response('state',()=>page.locator('.ids button').filter({hasText:name}).click())
  actors.set(state.id,next)
  await dialog.waitFor({state:'detached'})
  const badge = page.locator('[aria-busy=false] .fundline .kicker').filter({hasText:name})
  await badge.waitFor()
  const select = page.locator('.fundline select')
  if (await select.locator('option:checked').textContent()!==fund) await select.selectOption({label:fund})
  await visible(fund,page.locator('h1').locator('..'))
  await badge.waitFor()
  role=next
  switching=null
  const id=await select.inputValue()
  if (!fundId) fundId=id
  if (!id || id!==fundId || !(await badge.innerText()).includes(caption)) throw Error('身份或基金不符 '+name)
  check('浏览器身份和基金',[name,await select.locator('option:checked').textContent()],[name,fund])
}
async function shot(name,scope=desk,focus=scope) {
  await focus.evaluate(e=>e.scrollIntoView({block:'center',inline:'nearest'}))
  const info = await scope.evaluate(async el=>{
    await document.fonts.ready
    await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))
    const clipped=[],wrapped=[],grids=[]
    for (const n of [el,...el.querySelectorAll('fieldset,.je-inner,.je-head,.je-title,.fin-layout,.fin-caption,.fin-preview,.je-batch,.stats,.stats>div,.tabs,.flex,.je-filter,.linehead,form,button,label,.table')]) {
      if (!n.clientWidth || n.scrollWidth<=n.clientWidth+1) continue
      if (['auto','scroll'].includes(getComputedStyle(n).overflowX)) {
        if (n.matches('.table')) {
          const before=n.scrollLeft
          n.scrollLeft=n.scrollWidth
          const last=n.querySelector('th:last-child').getBoundingClientRect()
          grids.push({column:n.querySelector('th:last-child').innerText,
            reachable:n.scrollLeft>0 && last.right<=Math.min(innerWidth,n.getBoundingClientRect().right)+1})
          n.scrollLeft=before
        }
      } else clipped.push([n.className||n.tagName,n.clientWidth,n.scrollWidth,n.innerText.slice(0,30)])
    }
    for (const n of el.querySelectorAll('.stats b,td')) {
      if (!n.clientWidth || !/^-?[\d,]+\.\d\d$/.test(n.innerText.trim())) continue
      const range=document.createRange()
      range.selectNodeContents(n)
      if (new Set([...range.getClientRects()].map(r=>r.top)).size>1) wrapped.push(n.innerText)
    }
    return {lang:document.documentElement.lang,width:innerWidth,doc:document.documentElement.scrollWidth,
      clipped,wrapped,grids}
  })
  const file=name+'.png'
  await page.screenshot({path:out(file),animations:'disabled',fullPage:scope!==dialog})
  results.screens.push({phase,role,file,...info})
  check(name+' 页面宽度、内容裁切、金额换行与表格末列',
    [info.doc<=info.width,info.clipped,info.wrapped,info.grids.every(g=>g.reachable)],[true,[],[],true])
  save()
}
async function openDesk(where,cn=false) {
  await nav(where)
  const titleButton=desk.locator('.je-title')
  await titleButton.waitFor()
  const label=cn?'财务报告与签核':'Financial statements'
  check(where+' 标题与初始折叠',[await titleButton.locator('span').innerText(),await titleButton.getAttribute('aria-expanded')],[label,'false'])
  let s=await response('financials',()=>titleButton.click())
  const date=desk.locator('input[type=month]')
  if (await date.inputValue()!==month) {
    if (where==='Ledger'||where==='总账') {
      // Changing the parent ledger period remounts the statement section.
      await response('ledger',()=>date.fill(month),p=>p.month===month)
      await desk.locator('.je-title[aria-expanded=false]').waitFor()
      s=await response('financials',()=>titleButton.click(),p=>p.month===month)
    } else s=await response('financials',()=>date.fill(month),p=>p.month===month)
  }
  await ready(s)
  check(where+' 展开及截止日',[await titleButton.getAttribute('aria-expanded'),s.fund,s.fundName,s.start,s.end],['true',fundId,fund,start,end])
  return s
}
async function ready(s) {
  await desk.locator('fieldset:enabled').waitFor()
  await preview.locator('.je-hash').filter({hasText:s.signature}).waitFor()
}
async function refresh() {
  const s=await response('financials',()=>click('Refresh figures',desk))
  await ready(s)
  return s
}
const stats = area => area.locator('.stats b').allInnerTexts()
const historyRow = rev => desk.locator('fieldset > .table tbody tr').filter({hasText:'R'+rev})
const layout = () => desk.locator('.fin-layout')
const titles = () => layout().locator('label > input:not([type])')
const langSelect = () => desk.locator('fieldset > .je-filter select').last()
const order = ['income','balance','cash','capital','portfolio','journal']
const labels = ['Income','Balance sheet','Cash flows','Capital','Portfolio','Journal']
const approvedFigures = ['15,000,000.00','744,098.63','14,255,901.37','4,255,901.37']
const accrued = 74409863, net = 1425590137
function configCheck(s,name) {
  check(name,[s.title,s.language,s.span,s.sections],[title,'en','month',order])
}
async function usePreset() {
  await click(preset,desk)
  await preview.waitFor({state:'detached'})
  const s=await refresh()
  configCheck(s,'模板跨页面恢复标题、语言、期间及栏目顺序')
  check('预览栏目顺序',await preview.locator('.tabs button').allInnerTexts(),labels)
  return s
}

async function blockedAndPreset() {
  step('经办 · 总账未锁、未计提及中英文预览')
  await profile('prepare')
  await language('zh-CN')
  const s=await openDesk('总账',true)
  const alert=preview.getByRole('alert')
  check('未计提时模拟净值、原余额及差额（分）',
    [s.balance.gross,s.balance.estimatedCarry,s.balance.net,s.balance.carryBalance,s.balance.adjustment],
    [1500000000,accrued,net,0,accrued])
  check('中文阻断及禁止提交',[(await alert.innerText()).includes('该期间尚未锁账'),(await alert.innerText()).includes('尚有未入账的 Carry 差额'),
    await button('提交财报复核',desk).isDisabled(),s.history],[true,true,true,[]])
  check('过账前四项金额',await stats(preview),[...approvedFigures.slice(0,3),'5,000,000.00'])
  await shot('01-open-zh')
  await layout().locator('summary').click()
  await titles().fill(zhTitle)
  await page.setViewportSize(mobile)
  const zh=await response('financials',()=>click('重新取数',desk))
  await ready(zh)
  check('中文标题、输出语言及首页', [await preview.locator('.fin-caption b').innerText(),zh.language,await preview.locator('.tabs button').first().innerText()],
    [zhTitle,'zh','资产负债及净值'])
  await shot('02-custom-zh-mobile')
  await page.setViewportSize(desktop)
  await language('en')
  check('切换界面语言保留输出语言',await langSelect().inputValue(),'zh')
  check('英文阻断及禁用提交',[(await alert.innerText()).includes('Period open'),(await alert.innerText()).includes('Adjust Carry before approval'),
    await button('Submit statements',desk).isDisabled()],[true,true,true])
  await download(zh,'xlsx',false)
  await download(zh,'pdf',false)
  step('经办 · 英文自选栏目、排序及模板')
  await langSelect().selectOption('en')
  await titles().fill(title)
  await layout().getByRole('checkbox',{name:'Performance',exact:true}).uncheck()
  await click('Move earlier Income',layout())
  check('配置变化清除旧签名和送审入口',[await preview.count(),await button('Submit statements',desk).count()],[0,0])
  check('空模板名不可保存',await button('Save preset',desk).isDisabled(),true)
  await layout().getByPlaceholder('New preset name').fill(preset)
  const [fmt,custom]=await Promise.all([response('financial_format',()=>click('Save preset',desk)),
    page.waitForResponse(r=>apiPath(r)==='/api/financials').then(r=>r.json())])
  await ready(custom)
  configCheck(custom,'保存时报告配置')
  check('模板保存后回读',[custom.formats[0]?.id===fmt.id,custom.formats[0]?.name,custom.formats.length],[true,preset,1])
  check('页面自选顺序和送审状态',[await preview.locator('.tabs button').allInnerTexts(),await button('Submit statements',desk).isDisabled()],[labels,true])
  await shot('03-preset-en')
  await nav('Overview')
  await openDesk('Reports & delivery')
  const restored=await usePreset()
  check('重新载入模板后同一账务快照指纹',restored.signature,custom.signature)
  await shot('04-reports-restore')
}
async function ops() {
  await nav('Operations')
  const date=page.locator('.op-bar input[type=date]')
  if (await date.inputValue()!==end) await response('ops',()=>date.fill(end),p=>p.asof===end)
  await page.locator('.op-log table').waitFor()
  await click('Carry terms',page.locator('.op-tabs'))
}
const carryRow = () => page.locator('.op-log tbody tr').filter({hasText:number})
async function decide(post) {
  await visible(post?'To post':'Pending review',carryRow())
  await click('View',carryRow())
  await dialog.locator('.op-hash').waitFor()
  await click(post?'Check and post':'Approve',dialog)
  const box=dialog.getByRole('checkbox')
  check('计提'+(post?'过账':'审批')+'须人工勾选',await box.evaluate(e=>[e.required,e.checked]),[true,false])
  await box.check()
  const result=await response(post?'post':'op_review',()=>click(post?'Confirm posting':'Confirm approval',dialog))
  await dialog.waitFor({state:'detached'})
  await visible(post?'Posted':'To post',carryRow())
  return result
}
async function book() {
  step('经办 · 1 月 31 日 Carry 试算与送审')
  await ops()
  await click('Accrue Carry',page.locator('.op-bar'))
  for (const [key,val] of Object.entries({number,day:end,ref:'R07 synthetic terms'})) await dialog.locator('[name="'+key+'"]').fill(val)
  const v=await response('op_preview',()=>click('Preview',dialog))
  await dialog.locator('.basis-box').waitFor()
  // 395 days. A: (9m - 6m - 519452.05) * 20%, B: (5.7m - 3.8m - 246739.73) * 15%.
  check('两户优先收益与计提（分）',v.rows.map(r=>[r.code,r.preferred,r.delta]),[['A',51945205,49610959],['B',24673973,24798904]])
  check('本次计提及期末余额（分）',[v.prior,v.delta,v.target],[0,accrued,accrued])
  await visible('744,098.63',dialog)
  await shot('05-carry',dialog,dialog.locator('.basis-box'))
  const item=await response('op_submit',()=>click('Submit for review',dialog))
  await dialog.waitFor({state:'detached'})
  await visible('Pending review',carryRow())
  check('经办发起计提与预览一致',[item.number,item.status,item.payload.signature],[number,'pending',v.signature])
  step('复核 · 核准计提、过账及锁账')
  await profile('review')
  await ops()
  const approved=await decide(false)
  check('计提独立复核',[approved.id,approved.status,approved.creator!==approved.reviewer],[item.id,'approved',true])
  const {seq}=await decide(true)
  const gl=await response('ledger',()=>nav('Ledger'))
  const entry=gl.entries.filter(e=>e.item===item.id)
  check('总账借贷、计提唯一性及经办复核记录',
    [gl.month,gl.debit===gl.credit,gl.blocked,entry.map(e=>[e.seq,e.day,e.source,e.maker,e.reviewer,e.operator])],
    [month,true,[],[[seq,end,number,'经办01','复核02','复核02']]])
  const closeButton=button('Close period')
  await closeButton.waitFor()
  await shot('06-ledger-open',page.locator('main'))
  return {seq,gl}
}

async function lock(gl) {
  step('经办 · 计提已入账、仅锁账条件未满足')
  await profile('prepare')
  const open=await openDesk('Reports & delivery')
  check('只剩未锁账阻断且不可送审',[open.balance.carryBalance,open.balance.adjustment,open.blockers,await button('Submit statements',desk).isDisabled()],
    [accrued,0,['Period open / 该期间尚未锁账'],true])
  await shot('07-only-open')
  step('复核 · 核对账务快照并封账')
  await profile('review')
  await nav('Ledger')
  await click('Close period')
  await visible(gl.signature.slice(0,16),dialog)
  const box=dialog.getByRole('checkbox')
  check('锁账确认日期及勾选要求',[(await dialog.innerText()).includes(end),await box.evaluate(e=>[e.required,e.checked])],[true,[true,false]])
  await shot('08-lock',dialog)
  await box.check()
  const closed=await response('close',()=>click('Confirm close',dialog))
  await dialog.waitFor({state:'detached'})
  await visible(end,page.locator('main > .stats, main .stats').first())
  check('封账凭据和重复锁账限制',[closed.signature,closed.end,await button('Close period').isDisabled()],[gl.signature,end,true])
}
async function submit({seq,gl}) {
  step('经办 · 已封账模板取数、总账核对及财报送审')
  await profile('prepare')
  await openDesk('Reports & delivery')
  const s=await usePreset()
  check('封账快照和送审条件',[s.lock?.cutoff,s.lock?.signature,s.blockers,await button('Submit statements',desk).isEnabled()],[end,gl.signature,[],true])
  check('已过账总览',await stats(preview),approvedFigures)
  check('净值、损益与现金勾稽（分）',[s.balance.diff,s.income.diff,s.cash.diff,s.income.opening,s.income.net,s.income.closing,s.cash.closing],
    [0,0,0,1000000000,425590137,net,1500000000])
  await click('Income',preview)
  const pnl=Object.fromEntries(await cells(preview.locator('table')))
  check('损益栏首尾净值、费用与期间损益',[pnl['Opening NAV'],pnl.Expenses,pnl['Period result'],pnl['Closing NAV'],pnl.Difference],
    ['10,000,000.00','744,098.63','4,255,901.37','14,255,901.37','0.00'])
  await click('Cash flows',preview)
  const cash=Object.fromEntries(await cells(preview.locator('table').first()))
  check('现金收支与收款凭证',[cash['Closing cash'],cash.Difference,(await preview.innerText()).includes('BANK-01')],['15,000,000.00','0.00',true])
  await click('Portfolio',preview)
  await visible('Tide Analytics',preview)
  await click('Journal',preview)
  const je='JE-'+String(seq).padStart(6,'0')
  const rows=(await cells(preview.locator('table'))).filter(r=>r[0]===je)
  check('送审凭证匹配计提两户借贷',rows.map(r=>[r[1],...r.slice(-2)]),
    [[end,'496,109.59','—'],[end,'—','496,109.59'],[end,'247,989.04','—'],[end,'—','247,989.04']])
  await shot('09-journal')
  await click('Capital',preview)
  await shot('10-capital')
  const pending=await response('financial_submit',()=>click('Submit statements',desk))
  const row=historyRow(1)
  await visible('Pending',row)
  check('经办页版本摘要',await row.locator('td:first-child small').innerText(),s.signature.slice(0,12))
  check('送审版本和原始指纹',[pending.revision,pending.status,pending.signature],[1,'pending',s.signature])
  check('禁止重复送审，待核准无正式文件',[await button('Submit statements',desk).isDisabled(),await button('XLSX',row).count(),await button('PDF',row).count()],[true,0,0])
  await click('View snapshot',row)
  await snapshot.waitFor()
  check('经办可查阅且不能自审',[await desk.locator('.je-batch form').count(),await snapshot.locator('.fin-caption b').innerText()],[0,title])
  await shot('11-maker-pending')
  return {...pending,glSignature:gl.signature,je}
}
async function approve(pending) {
  step('复核 · 送审快照、逐户权益、窄屏确认及正式文件')
  await profile('review')
  const current=await openDesk('Ledger')
  check('复核岗无送审与保存模板入口',[await button('Submit statements',desk).count(),await layout().locator('input[placeholder]').count()],[0,0])
  const row=historyRow(1)
  const s=await response('financial_view',()=>click('View snapshot',row))
  await snapshot.waitFor()
  configCheck(s,'复核读取经办送审配置')
  check('独立复核快照匹配送审版',[s.id,s.author,s.status,s.signature,s.lock.signature],[pending.id,current.history[0].creator,'pending',pending.signature,pending.glSignature])
  check('复核页标题、指纹和金额',[await snapshot.locator('.fin-caption b').innerText(),(await snapshot.locator('.je-hash').innerText()).includes(pending.signature),await stats(snapshot)],
    [title,true,approvedFigures])
  await click('Capital',snapshot)
  const cap=await cells(snapshot.locator('table'))
  check('LP、GP 已计提、模拟扣除、分户净权益和 GP 所得',cap.map(r=>[r[0].split(' ')[0],...r.slice(3,6),r[7]]),
    [['Atlas','496,109.59','496,109.59','8,503,890.41','0.00'],['Beacon','247,989.04','247,989.04','5,452,010.96','0.00'],['Harbor','0.00','0.00','300,000.00','744,098.63']])
  await page.setViewportSize(mobile)
  await shot('12-review-mobile',desk,snapshot)
  const form=desk.locator('.je-batch form'), box=form.getByRole('checkbox')
  const choice=form.locator('select[name=choice]')
  check('结论和核对框均未预选且必填',await form.evaluate(f=>[f.choice.value,f.choice.required,f.querySelector('input[type=checkbox]').checked,f.checkValidity()]),['',true,false,false])
  await choice.selectOption('ok')
  check('仅选择核准仍不可提交',await form.evaluate(f=>f.checkValidity()),false)
  await box.check()
  await shot('13-approve-mobile',desk,form)
  const approved=await response('financial_review',()=>click('Confirm report decision',form))
  await visible('Approved',row)
  check('复核后版本摘要',await row.locator('td:first-child small').innerText(),pending.signature.slice(0,12))
  check('核准版本及复核人',[approved.id,approved.status,approved.version,(await cells(row.locator('xpath=ancestor::table')))[0].slice(1,4)],
    [pending.id,'approved',2,['Maker 01','Reviewer 02','Approved']])
  await shot('14-approved-mobile',desk,row)
  await page.setViewportSize(desktop)
  await download(s,'xlsx',true)
  await download(s,'pdf',true)
  await shot('15-approved')
}

// Read the actual browser downloads using the portable package's offline libraries.
const inspector = String.raw`
import json, sys
p = sys.argv[1]
if p.endswith('.xlsx'):
    import openpyxl
    book = openpyxl.load_workbook(p, read_only=True, data_only=False)
    data = {ws.title:list(ws.values) for ws in book}
    book.close()
else:
    import pymupdf
    with pymupdf.open(p) as pdf:
        data = dict(title=pdf.metadata['title'], subject=pdf.metadata['subject'],
                    pages=[page.get_text() for page in pdf])
print(json.dumps(data, ensure_ascii=True))
`
async function download(s,fmt,approved) {
  const kind=approved?'financial_file':'financial_preview'
  const name=(approved?'':'Draft ')+fmt.toUpperCase()
  const [d,r]=await Promise.all([page.waitForEvent('download'),page.waitForResponse(r=>apiPath(r)==='/api/'+kind),
    click(name,approved?historyRow(1):desk)])
  const file=(approved?'FundHarbor-2026-01-R1':'FundHarbor-DRAFT-2026-01')+'.'+fmt
  await d.saveAs(out(file))
  check(file+' 下载文件名、状态及内容',[d.suggestedFilename(),r.status(),await d.failure(),hash(out(file))===createHash('sha256').update(await r.body()).digest('hex')],[file,200,null,true])
  await d.delete() // Only the temporary Playwright copy, after all download checks.
  const evidence={file,approved,bytes:fs.statSync(out(file)).size,sha256:hash(out(file)),signature:s.signature}
  results.downloads.push(evidence)
  let info
  try {
    info=JSON.parse(execFileSync(python,['-B','-c',inspector,out(file)],{cwd:repo,windowsHide:true,encoding:'utf8',stdio:['ignore','pipe','pipe']}))
  } catch (err) {
    check(file+' 文件回读',clean(err.stderr || err.message),'正常')
    return
  }
  const tag=approved?'APPROVED':'DRAFT'
  if (fmt==='xlsx') {
    const fields=Object.fromEntries(info.Summary)
    evidence.sheets=Object.keys(info)
    check(file+' 封面和工作表顺序',evidence.sheets,['Summary',...(approved?labels:['Balance sheet','Income','Cash flows','Capital','Portfolio','Performance','Journal']),'Evidence'])
    check(file+' 标题、基金、期间、指纹、签核状态及金额',
      [fields.FundHarbor,fields[approved?'Fund':'基金'],fields[approved?'Period':'期间'],fields[approved?'Snapshot SHA-256':'取数指纹'],
       fields[approved?'Version':'版本'],fields[approved?'Estimated Carry':'模拟清算业绩报酬'],fields[approved?'Net NAV':'模拟清算后净值']],
      [s.title,fund,start+' — '+end,s.signature,approved?'R1 · APPROVED':'草稿 · DRAFT',744098.63,14255901.37])
    if (approved) {
      check('核准工作簿封账日期、经办、复核及签核时间',[fields['Locked through'],fields['Prepared by'],fields['Approved by'],!!fields['Approved at']],[end,'经办01','复核02',true])
      check('核准工作簿损益及逐户金额',[Object.fromEntries(info.Income)['Period result'],info.Capital.slice(1).map(r=>[r[0],r[9],r[11]])],
        [4255901.37,[['A',496109.59,8503890.41],['B',247989.04,5452010.96],['GP',0,300000]]])
      const lines=info.Journal.slice(1).filter(r=>r[2]===number)
      check('工作簿凭证及取数依据',[lines.length, ...[5,6].map(i=>lines.reduce((a,r)=>a+Math.round(100*r[i]),0)),
        info.Evidence.slice(1).map(r=>[r[1],r[3]])],[4,accrued,accrued,s.evidence.map(r=>[r.number,r.sha])])
    } else check('草稿列出两项阻断',['该期间尚未锁账','尚有未入账的 Carry 差额'].every(x=>info.Summary.some(r=>r[1]===x)),true)
  } else {
    evidence.pages=info.pages.length
    const compact=x=>x.replace(/\s/g,'')
    const pages=info.pages.map(compact),cover=pages[0],body=pages.slice(1).join('\n')
    const required=[s.title,fund,'15,000,000.00','744,098.63','14,255,901.37',...(approved?['经办01','复核02']:['该期间尚未锁账','尚有未入账的 Carry 差额'])]
    check(file+' PDF 封面与元数据',[info.title,info.subject,required.filter(x=>!cover.includes(compact(x)))],[s.title,s.signature,[]])
    check(file+' PDF 逐页状态、期间、指纹和版本',pages.every(p=>[tag,start,end,s.signature,approved?'APPROVED/R1':'DRAFT'].every(k=>p.includes(k)) && !p.includes(approved?'DRAFT':'APPROVED')),true)
    if (approved) {
      // Match page headers only. Cash flows also contains adjacent CNY and Journal columns.
      const heads=pages.slice(1).map(p=>p.split('HarborISHA-256')[0].split('·CNY').at(-1))
      const pos=['Income','Balancesheet','Cashflows','Capital1/3','Portfolio','Journal','Evidence'].map(k=>heads.indexOf(k)+1)
      evidence.headings=heads
      check('核准 PDF 自选顺序、净损益、逐户金额与凭证',
        [pos.every((x,i)=>x>0 && (!i || x>pos[i-1])),heads.includes('Performance'),['4,255,901.37','8,503,890.41','5,452,010.96',number].every(v=>body.includes(v))],
        [true,false,true])
    } else check('中文草稿正文', ['资产负债与净值','期间损益与净值变动','取数依据'].every(v=>body.includes(v)),true)
  }
  save()
}

async function audit(pending) {
  step('经办 · 已签核版本及操作记录')
  await profile('prepare')  // Reload server history after the two browser downloads.
  await openDesk('Reports & delivery')
  const same=await usePreset()
  check('核准后指纹、版本及禁止重送',[same.signature,same.history.map(h=>[h.revision,h.status,h.author,h.checker]),await button('Submit statements',desk).isDisabled()],
    [pending.signature,[[1,'approved','经办01','复核02']],true])
  await click('View snapshot',historyRow(1))
  await snapshot.waitFor()
  check('核准快照无二次审批入口',await desk.locator('.je-batch form').count(),0)
  await language('zh-CN')
  await visible('已核准',historyRow(1))
  await shot('16-signed-zh')
  await nav('操作记录')
  const table=page.locator('main table')
  const rows=await cells(table)
  const get=action=>rows.filter(r=>r[2]===action).map(r=>[r[1],r[3],r[4]])
  check('计提过账和锁账摘要',[get('总账过账').find(r=>r[1]===number),get('锁定账期')],[['复核02',number,pending.je],[['复核02',end,pending.glSignature]]])
  check('送审和核准留存同一指纹',[get('提交财务报告'),get('核准财务报告')],
    [[['经办01',month+' R1',pending.signature]],[['复核02',month+' R1',pending.signature]]])
  for (const approved of [false,true]) {
    const name=approved?'下载核准财报':'导出财务草稿'
    check(name+' 的审计摘要匹配本机文件哈希',get(name),results.downloads.filter(d=>d.approved===approved).reverse().map(d=>[approved?'复核02':'经办01',approved?month+' R1':month,d.sha256]))
  }
  await shot('17-audit-zh',table,table.locator('tbody tr').first())
  await language('en')
  const actions=(await cells(table)).slice(0,16).map(r=>r[2])
  check('英文操作记录财报动作翻译',[...new Set(actions.filter(v=>/财报|财务报告|财务草稿/.test(v)))],[])
  await shot('18-audit-en',table,table.locator('tbody tr').first())
}
async function restricted() {
  step('只读和分发 · 浏览与导出权限')
  await profile('read')
  await openDesk('Ledger')
  await visible('Approved',historyRow(1))
  check('只读无报告分发页、送审、快照和下载入口',[await button('Reports & delivery',page.locator('nav')).count(),
    await desk.getByRole('button',{name:/^(Draft )?(XLSX|PDF)$|Submit statements|View snapshot|Save preset/}).count()],[0,0])
  await page.setViewportSize(mobile)
  await shot('19-read-mobile')
  await page.setViewportSize(desktop)
  await profile('ir')
  await nav('Reports & delivery')
  await page.locator('nav button[aria-current=page]').filter({hasText:'Reports & delivery'}).waitFor()
  check('分发无总账和财报入口',[await button('Ledger',page.locator('nav')).count(),await desk.count()],[0,0])
}
// Closing January before booking Carry is irreversible. Keep this negative control in a fresh demo.
async function lockedWithoutCarry() {
  step('独立样例 · 已封账、未计提仍须阻止送审')
  await page.goto('about:blank')
  await stopDemo()
  role=fundId=null
  actors.clear()
  await page.goto(await startDemo('unaccrued'))
  await page.locator('.ids button').first().waitFor()
  await profile('review')
  const gl=await response('ledger',()=>nav('Ledger'))
  check('对照样例未含当月计提',[gl.month,gl.entries.map(e=>e.source),gl.cutoff],[month,['EXIT-01','BANK-01'],''])
  await click('Close period')
  await dialog.getByRole('checkbox').check()
  await response('close',()=>click('Confirm close',dialog))
  await dialog.waitFor({state:'detached'})
  await visible(end,page.locator('main .stats').first())
  await profile('prepare')
  const s=await openDesk('Reports & delivery')
  const issue=await preview.getByRole('alert').innerText()
  check('无锁账阻断时仍须补计提',[s.lock?.cutoff,s.balance.carryBalance,s.balance.adjustment,issue.includes('Period open'),
    issue.includes('Adjust Carry before approval'),await button('Submit statements',desk).isDisabled(),s.history],
    [end,0,accrued,false,true,true,[]])
  await shot('20-locked-unaccrued')
}
async function main() {
  console.log('Evidence',work)
  await launch()
  await blockedAndPreset()
  const bookData=await book()
  await lock(bookData.gl)
  const pending=await submit(bookData)
  await approve(pending)
  await audit(pending)
  await restricted()
  await lockedWithoutCarry()
  check('只启动单页浏览器',page.context().pages().length,1)
  check('业务源码及前端构建未变',isDeepStrictEqual(results.source,source()),true)
}
main().catch(async err=>{
  check('中断',clean(err.stack||err),'全部完成')
  if (page && !page.isClosed()) await page.screenshot({path:out('failure.png'),animations:'disabled'}).catch(()=>{})
}).finally(async()=>{
  await Promise.all(failedRequests)
  if (browser) await browser.close().catch(()=>check('关闭浏览器',false,true))
  await stopDemo()
  results.ended=new Date().toISOString()
  results.result=results.failures.length?'FAIL':'PASS'
  save()
  console.log(results.result,results.checks.length+' passed, '+results.failures.length+' failed, '+results.screens.length+' screenshots, '+results.downloads.length+' downloads')
  process.exitCode=results.failures.length?1:0
})
