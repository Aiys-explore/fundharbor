// D01. From the checkout: node tests/roles_ui.cjs [unpacked-FundHarbor-directory]
// Use only the bundled runtime, a fresh --demo database and Chrome. No desktop Office.
'use strict'
const { chromium } = require('playwright')
const { spawn, execFileSync } = require('node:child_process')
const { createHash } = require('node:crypto')
const { isDeepStrictEqual } = require('node:util')
const { once } = require('node:events')
const { createInterface } = require('node:readline')
const assert = require('node:assert/strict')
const path = require('node:path')
const fs = require('node:fs')

const root = path.resolve(process.argv[2] || path.join(__dirname, '..'))
const evidence = path.resolve(__dirname, '../.qa/role-d')
fs.mkdirSync(evidence, {recursive:true})
const work = fs.mkdtempSync(path.join(evidence, 'D01-'))
const out = name => path.join(work, name)
const python = path.join(root, 'runtime/python.exe')
const env = {...process.env, TEMP:work, TMP:work, TMPDIR:work, PYTHONDONTWRITEBYTECODE:'1'}
const sha = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex')
const number = 'D01-HARBOR-01', day = '2026-01-01', address = 'atlas-d01@example.invalid'
const fields = {number,day,amount:'15000000',ref:'Demo LPA section 6 / D01'}
const tabs = ['Activity & tasks','Onboarding','Investments','Expenses','Carry terms','Distributions','Performance']
const pages = ['Overview','Investors','Capital calls','Receipts','Reviews','Activity','Ledger','Reports & delivery','Operations','Team']
const profiles = {
  prepare:['经办01','Maker 01','业务经办','Preparer'], review:['复核02','Reviewer 02','独立复核','Reviewer'],
  read:['只读04','Reader 04','只读','Read only'], ir:['分发03','Delivery 03','通知分发','Distribution'],
  admin:['管理05','Admin 05','管理员','Administrator']
}
const report = {test:'D01',root,work,started:new Date().toISOString(),node:process.version,
  playwright:require('playwright/package.json').version, input:fields, checks:[],screens:[],failures:[],requests:[]}
let server, browser, page, dialog, english = false, current, phase, posted, packet
const save = () => fs.writeFileSync(out('results.json'), JSON.stringify(report,null,2)+'\n')
const redact = e => String(e).replace(/http:\/\/127\.0\.0\.1:\d+\/#[\w-]+/g,'[demo]').slice(0,1800)
function fail(name, actual, expected) {
  report.failures.push({phase,name,actual,expected})
  console.error('FAIL',phase,name,JSON.stringify({actual,expected}).slice(0,900))
}
function check(name,actual,expected,required=false) {
  const pass = isDeepStrictEqual(actual,expected)
  report.checks.push({phase,name,actual,expected,pass})
  if (!pass) {
    fail(name,actual,expected)
    if (required) throw Error('Stopped dependent steps: '+name)
  }
}
async function start() {
  report.files = Object.fromEntries(['app/static/ui.js','app/static/ui.css','app/demo.py','app/operations.py',
    'app/flow.py','app/ledger.py','app/packets.py','app/server.py'].map(f=>[f,sha(path.join(root,f))]))
  server = spawn(python,['-B','app/server.py','--headless','--demo','--data',work],{cwd:root,env,windowsHide:true})
  server.stderr.on('data', b => fail('server stderr',redact(b),''))
  const stream = createInterface({input:server.stdout})
  const url = await new Promise((resolve,reject)=>{
    const timer = setTimeout(()=>reject(Error('Demo startup timeout')),30000)
    function end(error,value) { clearTimeout(timer); if (error) reject(error); else resolve(value) }
    stream.once('line', s=>end(null,s.trim()))
    server.once('error',end)
    server.once('exit',code=>end(Error('Demo stopped: '+code)))
  })
  assert.match(url,/^http:\/\/127\.0\.0\.1:\d+\/#[\w-]+$/)
  browser = await chromium.launch({channel:'chrome',headless:true,env,downloadsPath:work})
  report.chrome = browser.version()
  page = await browser.newPage({viewport:{width:1440,height:900},acceptDownloads:true,reducedMotion:'reduce',serviceWorkers:'block'})
  page.setDefaultTimeout(6500)
  dialog = page.locator('[role=dialog]')
  page.on('pageerror', e=>fail('page error',redact(e),''))
  page.on('response', r=>{
    const p = new URL(r.url()).pathname
    if (p.startsWith('/api/')) report.requests.push([phase,p,r.status()])
    if (r.status()>=400 && !(p==='/api/state' && r.status()===401 && !current))
      fail('HTTP '+p,r.status(),200)
  })
  const origin = new URL(url).origin
  await page.context().route('**/*',route=>{
    const r = route.request(), u = new URL(r.url())
    if (u.origin!==origin || u.pathname==='/api/outlook' ||
        (u.pathname==='/api/convert' && r.postDataJSON().engine!=='local') ||
        (u.pathname==='/api/op_submit' && r.postDataJSON().data.type!=='distribution')) {
      fail('blocked request',u.hostname+u.pathname,'local D01 only')
      return route.abort()
    }
    return route.continue()
  })
  await page.goto(url)
  await visible('选择样例身份')
}
const button = (name,scope=page) => scope.getByRole('button',{name,exact:true})
const click = (name,scope) => button(name,scope).click()
const visible = (s,scope=page) => scope.getByText(s,{exact:true}).first().waitFor({state:'visible'})
const request = async (endpoint,action,timeout=10000) => {
  const [r] = await Promise.all([
    page.waitForResponse(r=>new URL(r.url()).pathname==='/api/'+endpoint,{timeout}), action()
  ])
  const data = await r.json()
  if (!r.ok()) throw Error(endpoint+' '+r.status()+' '+data.error)
  return data
}
async function width(w) {
  await page.setViewportSize({width:w,height:w===390?844:900})
}
async function snap(name, language=english) {
  await page.evaluate(async()=>{await document.fonts.ready; await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))})
  const info = await page.evaluate(()=>{
    const root = document.documentElement
    const scrollable=[], clipped=[]
    for (const e of document.querySelectorAll('nav,.top,.fundline,.table,.ops,.op-tabs,.op-bar,.op-log,.op-grid,.linehead,.drawer,.stats,.stats>div,button,h1,h2,h3,.op-checks,.flex,.pair,.block')) {
      if (!e.clientWidth || e.scrollWidth<=e.clientWidth+1) continue
      const item = [e.className||e.localName,e.clientWidth,e.scrollWidth]
      if (['scroll','auto'].includes(getComputedStyle(e).overflowX)) scrollable.push(item)
      else clipped.push([...item,e.innerText.slice(0,60)])
    }
    const wrapped=[]
    for (const cell of document.querySelectorAll('td,.stats b')) {
      if (!cell.clientWidth || cell.childElementCount || !/^-?[\d,]+\.\d{2}$/.test(cell.textContent.trim())) continue
      const range=document.createRange()
      range.selectNodeContents(cell)
      const lines=new Set([...range.getClientRects()].map(r=>r.top)).size
      if (lines>1) wrapped.push({column:cell.closest('table')?.querySelectorAll('th')[cell.cellIndex]?.innerText,amount:cell.textContent,lines})
    }
    const zh = document.body.innerText.split('\n').map(x=>x.trim()).filter(x=>x!=='中文' && /[\u4e00-\u9fff]/.test(x))
    return {width:innerWidth,doc:root.scrollWidth,lang:root.lang,scrollable,clipped,wrapped,zh:[...new Set(zh)].slice(0,12)}
  })
  if (!language) delete info.zh
  const file = name+'.png'
  await page.screenshot({path:out(file),fullPage:true,animations:'disabled'})
  report.screens.push({file,phase,profile:current,...info})
  if (info.doc>info.width || info.clipped.length) fail(file+' horizontal overflow',info,{doc:info.width,clipped:[]})
  if (info.wrapped.length) fail(file+' wrapped amounts',info.wrapped,[])
  if (language && (info.lang!=='en' || info.zh.length)) fail(file+' English UI',{lang:info.lang,zh:info.zh},{lang:'en',zh:[]})
  save()
}
async function lang(en,scope=page) {
  if (english===en) return
  await click(en?'Switch to English':'切换到中文',scope)
  await page.locator(en?'html[lang=en]':'html[lang=zh-CN]').waitFor()
  english=en
}
async function close() {
  await click(english?'Close':'关闭',dialog)
  await dialog.waitFor({state:'detached'})
}
async function selectFund(first=false) {
  const select=page.locator('.fundline select')
  const labels=await select.locator('option').allTextContents()
  if (first) check('Third sample fund',labels[2],'Harbor I',true)
  if (await select.locator('option:checked').textContent()!=='Harbor I') {
    await select.selectOption({label:'Harbor I'})
  }
  await visible('Harbor I',page.locator('.fundline h1').locator('..'))
  await page.locator('[aria-busy=false] .fundline').waitFor()
}
async function login(role) {
  const [user,roleName] = [profiles[role][+english],profiles[role][2+Number(english)]]
  if (current) await click(english?'Switch profile':'换身份')
  await page.locator('.ids button').filter({hasText:user}).click()
  current=role
  await dialog.waitFor({state:'detached'})
  await page.locator('[aria-busy=false] .fundline .kicker').filter({hasText:user}).waitFor()
  if (role!=='admin') await selectFund(role==='prepare' && !report.fund)
  report.fund='Harbor I'
  const badge=await page.locator('.fundline .kicker').innerText()
  check('Identity '+user,badge.includes(user)&&badge.includes(roleName),true,true)
  check('Profile landing page',await page.locator('nav [aria-current=page]').innerText(),
    role==='admin'?'Access control':english?'Overview':'工作台',true)
}
async function nav(name) {
  await click(name,page.locator('nav'))
  await page.locator('nav [aria-current=page]').filter({hasText:name}).waitFor()
  if (name==='Ledger') await visible('Trial balance')
  if (name==='Operations'||name==='基金运营') await page.locator('.op-tabs').waitFor()
}
async function tab(name) {
  const b=page.locator('.op-tabs button').filter({hasText:name})
  await b.click()
  await page.locator('.op-tabs [aria-pressed=true]').filter({hasText:name}).waitFor()
}
const row = () => page.locator('.op-log tbody tr').filter({hasText:number})
const amounts = scope => scope.locator('.op-stats b').allInnerTexts()
const pending = ['15,000,000.00','0.00','15,000,000.00','0.00']
const booked = ['15,000,000.00','15,000,000.00','0.00','0.00']
async function distribution() {
  await nav(english?'Operations':'基金运营')
  await tab(english?'Distributions':'收益分配')
}
async function openRecord(state,reader=false) {
  await visible(state,row())
  await click(english?'View':'查看',row())
  if(reader){
    await dialog.locator('h3.balance').waitFor()
    check('Read-only role cannot see the submission signature',await dialog.locator('.op-hash').count(),0)
  }else await dialog.locator('.op-hash').waitFor()
}
async function formAndSubmit() {
  await login('prepare')
  await distribution()
  check('Initial cash, unpaid, available, paid carry',await amounts(page),pending,true)
  await click('发起分配')
  for (const [k,v] of Object.entries(fields)) await dialog.locator('[name='+k+']').fill(v)
  const proof='D01-evidence.txt'
  fs.writeFileSync(out(proof),JSON.stringify(fields))
  for (const selected of [false,true]) {
    if (selected) await dialog.locator('[name=proof]').setInputFiles(out(proof))
    const expectedProof=selected?{name:proof,size:fs.statSync(out(proof)).size}:{name:'',size:0}
    for (const en of [true,false]) {
      await lang(en,dialog)
      await visible(en?'Preview':'试算与核对',dialog)
      const values=await dialog.locator('form').evaluate(f=>Object.fromEntries(
        [...new FormData(f)].map(([k,v])=>[k,v instanceof File?{name:v.name,size:v.size}:v])))
      const label='form-'+(selected?'attached-':'empty-')+(en?'en':'zh')
      await snap(label)
      check(label+' values',values,{...fields,proof:expectedProof},true)
    }
  }
  const v=await request('op_preview',()=>click('试算与核对',dialog))
  await dialog.locator('.op-stats').waitFor()
  await snap('zh-preview')
  check('Retained evidence fingerprint',v.data.evidenceHash,sha(out(proof)),true)
  const summary=await amounts(dialog)
  check('Preview CNY pool, capital, preference, carry',summary,
    ['15,000,000.00','10,000,000.00','708,000.00','754,800.00'],true)
  check('Preview response in fen',[v.amount,v.principal,v.preferred,v.carry],[1500000000,1000000000,70800000,75480000],true)
  const rows=await dialog.locator('table').first().locator('tbody tr').evaluateAll(rows=>Object.fromEntries(
    rows.map(tr=>[tr.querySelector('b').textContent,[...tr.cells].slice(1).map(td=>td.innerText)])))
  check('Gross, capital, preference, catch-up, carry out, carry in, payable',rows,{
    A:['9,000,000.00','6,000,000.00','480,000.00','0.00','504,000.00','0.00','8,496,000.00'],
    B:['5,700,000.00','3,800,000.00','228,000.00','0.00','250,800.00','0.00','5,449,200.00'],
    GP:['300,000.00','200,000.00','0.00','0.00','0.00','754,800.00','1,054,800.00']
  },true)
  const item=await request('op_submit',()=>click('提交复核',dialog))
  check('Submitted',[item.number,item.status,item.version,item.payload.signature===v.signature],[number,'pending',1,true],true)
  await openRecord('待复核')
  check('Maker cannot approve or post',await dialog.locator('.action button').allInnerTexts(),['撤回'])
  await snap('zh-maker-pending')
  await close()
  await login('review')
  await distribution()
  await openRecord('待复核')
  check('Review unchanged',await amounts(dialog),summary,true)
  check('Preparer and reviewer distinct',await dialog.innerText().then(t=>t.includes('R1 · 经办01')),true,true)
  await click('通过',dialog)
  await dialog.locator('input[type=checkbox]').check()
  await snap('zh-review-confirm')
  const approved=await request('op_review',()=>click('确认通过',dialog))
  check('Independent approval',[approved.status,approved.version,approved.creator!==approved.reviewer,approved.payload.signature===v.signature],['approved',2,true,true],true)
  await openRecord('待过账')
  check('Approved distribution has no posting yet',await amounts(page.locator('.ops')),pending,true)
  check('Review attribution',(await dialog.innerText()).includes('R2 · 经办01 / 复核02'),true,true)
  await snap('zh-approved-before-post')
  await click('核对过账',dialog)
  await dialog.locator('input[type=checkbox]').check()
  const entry=await request('post',()=>click('确认过账',dialog))
  await openRecord('已过账')
  const je='JE-'+String(entry.seq).padStart(6,'0')
  check('Posted voucher on screen',(await dialog.innerText()).includes(je),true,true)
  check('Posted waterfall',await amounts(dialog),summary,true)
  await snap('zh-posted-detail')
  await close()
  check('Cash, unpaid, available, paid carry after posting',await amounts(page),booked,true)
  await snap('zh-posted')
  posted=report.posted=je
}

async function ledger() {
  await nav('总账')
  const month=page.locator('input[type=month]')
  await month.waitFor()
  if (await month.inputValue()==='2026-01') {
    const earlier=await request('ledger',()=>month.fill('2025-12'))
    check('December control month',earlier.month,'2025-12',true)
    await month.waitFor()
  }
  const gl=await request('ledger',()=>month.fill('2026-01'))
  check('January response month',gl.month,'2026-01',true)
  await visible('应付业绩报酬')
  const entries=gl.entries.filter(x=>x.source===number)
  check('Unique ledger entry',entries.length,1,true)
  const e=entries[0]
  check('Date, maker, reviewer, posting operator, seq',[e.day,e.maker,e.reviewer,e.operator,e.seq],[day,'经办01','复核02','复核02',Number(posted.slice(3))])
  check('Posted lines CNY fen',Object.fromEntries(e.lines.map(l=>[l.account,(l.dr_cr==='D'?1:-1)*l.amount_cents])),{
    '投资人来款待分配':1000000000,'利润分配':500000000,'应付投资人分配':-1424520000,'应付业绩报酬':-75480000
  })
  await snap('zh-trial-balance')
  await page.locator('.tabs button').filter({hasText:'本月已过账'}).click()
  const item=page.locator('main tbody tr').filter({hasText:number})
  await visible(posted,item)
  check('Posted row',await item.locator('td').nth(3).innerText(),'15,000,000.00')
  await snap('zh-ledger-posted')
  await click('凭证明细',item)
  await visible(number,dialog)
  check('Posted voucher CNY',await dialog.locator('tbody tr').evaluateAll(rows=>rows.map(r=>[...r.cells].map(c=>c.innerText))),[
    ['投资人来款待分配','10,000,000.00','—'],['利润分配','5,000,000.00','—'],
    ['应付投资人分配','—','14,245,200.00'],['应付业绩报酬','—','754,800.00']
  ])
  await snap('zh-ledger-voucher')
  await close()
  check('Trial balance carry payable',await page.locator('tbody tr').filter({hasText:'应付业绩报酬'}).locator('td').allInnerTexts(),
    ['应付业绩报酬','0.00','0.00','754,800.00','-754,800.00'])
}
const writeAction=/^(?:New |Add investor|Record |Submit|Approve$|Check and post|Confirm |Return$|Withdraw|Correct and refile|Renew$|Start$|Set terms|KYC and signing|Suspend access|Set up project|Buy investment|Sell investment|Receive proceeds|Expense plan|Accrue|Reconcile invoice|Prepay expense|Reverse accrual|Carry clawback|Manual entry|Close period|Export|Download|Save to Outlook|Review$)/
async function restricted(name,scope=page.locator('main')) {
  const actions=await scope.locator('button:visible').allInnerTexts()
  check(name+' no submit, review, post or export',actions.filter(t=>writeAction.test(t.trim())),[])
  check(name+' no submission form',await scope.locator('form:visible').count(),0)
}
const slug = s => s.toLowerCase().replace(/[^a-z]+/g,'-')
// A whole label may wrap at the space. Measure each word separately after the fonts load.
async function checkPayableLabel(scope, screen) {
  const cell=scope.getByRole('cell',{name:'Distributions payable',exact:true})
  await cell.waitFor()
  const metrics=await cell.evaluate(async td=>{
    await document.fonts.ready
    const box=td.getBoundingClientRect(), style=getComputedStyle(td)
    const words=[]
    const walker=document.createTreeWalker(td,NodeFilter.SHOW_TEXT)
    for (let node=walker.nextNode();node;node=walker.nextNode()) {
      for (const m of node.data.matchAll(/\S+/g)) {
        const range=document.createRange()
        range.setStart(node,m.index)
        range.setEnd(node,m.index+m[0].length)
        const rects=[...range.getClientRects()].filter(r=>r.width>0)
        words.push({word:m[0],lines:new Set(rects.map(r=>r.top)).size,
          inside:rects.length>0 && rects.every(r=>r.left>=box.left-0.5 && r.right<=box.right+0.5),
          rects:rects.map(r=>({x:r.left-box.left,y:r.top-box.top,width:r.width}))})
      }
    }
    return {viewport:innerWidth,firstColumn:td.cellIndex===0,minWidth:style.minWidth,width:box.width,words}
  })
  report.payableLabels ??= {}
  report.payableLabels[screen]=metrics
  check(screen+' narrow first column',[metrics.viewport,metrics.firstColumn,metrics.minWidth,metrics.width>=128],
    [390,true,'128px',true])
  check(screen+' intact account words',metrics.words.map(w=>[w.word,w.lines,w.inside]),
    [['Distributions',1,true],['payable',1,true]])
}
async function tour(role,w) {
  await width(w)
  const prefix=role+'-'+w+'-'
  const read=role==='read', names=pages.filter(s=>!read||s!=='Reports & delivery')
  check('Visible menu '+prefix,await page.locator('nav button:visible').allInnerTexts(),names)
  for (const name of names) {
    await nav(name)
    if (name==='Operations') break
    if (name==='Ledger' && posted) {
      await visible('Carry payable')
      await page.locator('.tabs button').filter({hasText:'Posted this month'}).click()
      const entry=page.locator('main tbody tr').filter({hasText:number})
      await visible(posted,entry)
      if (w===390) await checkPayableLabel(page.locator('main'),prefix+'ledger')
      if (read) {
        await click('View entry',entry)
        await visible(number,dialog)
        await restricted('Read-only ledger entry',dialog)
        if (w===390) await checkPayableLabel(dialog,prefix+'ledger-detail')
        await snap(prefix+'ledger-detail')
        await close()
      }
    }
    if (read) await restricted(name)
    await snap(prefix+slug(name))
  }
  const labels=await page.locator('.op-tabs button').evaluateAll(bs=>bs.map(b=>b.firstChild.textContent))
  check('All operations tabs '+prefix,labels,tabs)
  for (const name of tabs) {
    await tab(name)
    const ident=prefix+slug(name)
    if (name==='Distributions' && posted) {
      await visible('Posted',row())
      check(ident+' after sign-in',await amounts(page),booked)
      await page.locator('.ops summary').filter({hasText:number}).click()
    }
    if (name==='Performance') await visible('Fund net XIRR')
    if (read) {
      await restricted(name,page.locator('.ops'))
      check(name+' read-only toolbar',await page.locator('.op-bar button:visible').count(),0)
      if (name==='Onboarding') check('No KYC case details',await page.locator('.op-log tr').count(),0)
    }
    await snap(ident)
    if (read && name==='Distributions' && posted) {
      await openRecord('Posted',true)
      await restricted('Read-only posted record',dialog)
      check('No actions in read-only detail',await dialog.locator('fieldset button').count(),0)
      if (w===390) await checkPayableLabel(dialog,ident+'-detail')
      await snap(ident+'-detail')
      check('Distribution account labels',await dialog.locator('table').last().locator('tbody tr td:first-child').allInnerTexts(),
        ['Unallocated investor funds','Profit allocation','Distributions payable','Carry payable'])
      await close()
    }
  }
}
async function admin() {
  await width(1440)
  await login('admin')
  await visible('Funds and users')
  await page.locator('main select').selectOption({label:'Harbor I'})
  check('Admin menu',await page.locator('nav button:visible').allInnerTexts(),['Access control','Activity','Team'])
  check('Admin roles in Harbor I',(await page.locator('tbody tr td:nth-child(2)').allInnerTexts()).sort(),
    ['Preparer','Reviewer','Distribution','Read only'].sort())
  for (const name of ['Access control','Activity']) {
    await nav(name)
    await restricted('Administrator '+name)
    await snap('admin-'+slug(name))
    await width(390)
    await snap('admin-390-'+slug(name))
    await width(1440)
  }
}
async function download(label,name) {
  const [file]=await Promise.all([page.waitForEvent('download'),click(label,dialog)])
  assert.equal(path.extname(file.suggestedFilename()),path.extname(name))
  await file.saveAs(out(name))
  assert(fs.statSync(out(name)).size>1500)
  await file.delete()
  return out(name)
}
function runPython(code,...args) {
  return execFileSync(python,['-B','-c',code,...args],{cwd:work,env,encoding:'utf8',windowsHide:true,timeout:30000})
}
async function prepareNotice() {
  await width(1440)
  await login('prepare')
  await nav('Reports & delivery')
  await click('New document')
  const capital=dialog.locator('[name=capital]')
  const label=number+' · Distribution'
  await capital.selectOption({label})
  await dialog.locator('[name=interest]').selectOption({label:'Atlas LP · A'})
  check('Posted distribution notice',await dialog.locator('[name=cutoff] option:checked').innerText(),'Distribution notice',true)
  const file=await download('Download Excel workbook','atlas.xlsx')
  // Read the demo template and fill only EMAIL. No Excel, Word or Outlook process.
  runPython("import sys,openpyxl\nw=openpyxl.load_workbook(sys.argv[1]);s=w.active\nrows={r[0].value:r[3] for r in s.iter_rows(min_row=6)}\nassert rows['NUMBER'].value==sys.argv[2] and rows['TOTAL'].value==8496000 and rows['CODE'].value=='A'\nrows['EMAIL'].value=sys.argv[3];w.save(sys.argv[1])",file,number,address)
  await dialog.locator('[name=excel]').setInputFiles(file)
  await dialog.locator('summary').click()
  await dialog.locator('[name=subject]').fill('D01 {{NUMBER}} - {{CODE}}')
  await dialog.locator('[name=body]').fill('For {{NAME}}, CNY {{TOTAL}}.')
  const assembled=await request('assemble',()=>click('Validate and merge Word',dialog))
  await visible(address,dialog)
  await visible('8,496,000.00',dialog)
  const conversion=await request('convert',()=>click('Create local PDF & submit',dialog),90000)
  await dialog.waitFor({state:'detached'})
  await visible('Pending approval')
  await snap('notice-pending')
  check('Prepared then pending PDF',[assembled.status,conversion.status],['prepared','pending'],true)
  packet=report.pdfSha256=conversion.hash
}
async function delivery(approved) {
  await width(1440)
  await login('ir')
  const menu=await page.locator('nav button:visible').allInnerTexts()
  check('Distribution has no Operations or Ledger',menu.filter(n=>['Operations','Ledger'].includes(n)),[])
  await nav('Reports & delivery')
  await visible('Approved files and drafts')
  await snap(approved?'ir-approved':'ir-pending-hidden')
  await width(390)
  await snap(approved?'ir-390-approved':'ir-390-pending-hidden')
  await width(1440)
  check('IR file controls',await page.locator('main .inner button:visible').allInnerTexts(),approved?['Batch delivery','View file']:['Batch delivery'])
  check('IR visible packet rows',await page.locator('main tbody tr').count(),approved?1:0)
  if (!approved) {
    check('Pending file hidden from distribution',(await page.locator('main').innerText()).includes(number),false)
    await visible('No approved files yet.')
    return
  }
  await visible(number+' · A')
  await visible('Approved')
  await click('View file')
  await visible(address,dialog)
  await visible('8,496,000.00',dialog)
  await snap('ir-approved-detail')
  check('Distribution downloads only',await dialog.locator('fieldset button:visible').allInnerTexts(),['Download PDF','Download EML draft'])
  const pdf=await download('Download PDF','ir-atlas.pdf')
  check('IR receives reviewed PDF',sha(pdf),packet)
  await close()
}
async function reviewNotice() {
  await login('review')
  await nav('Reports & delivery')
  await visible('Pending approval')
  await click('View file')
  await visible(address,dialog)
  await visible('For Atlas LP, CNY 8,496,000.00.',dialog)
  check('Review before PDF download disabled',await button('Confirm approval',dialog).isDisabled(),true)
  const pdf=await download('Download PDF','review-atlas.pdf')
  check('Reviewed PDF hash',sha(pdf),packet,true)
  runPython("import sys,pymupdf\nwith pymupdf.open(sys.argv[1]) as doc:\n text=''.join(''.join(p.get_text() for p in doc).split())\n assert all(x in text for x in ['AtlasLP','HarborI',sys.argv[2],'8,496,000.00','2026-01-01'])",pdf,number)
  await dialog.locator('input[type=checkbox]').check()
  await snap('review-before-sign')
  const decision=await request('sign',()=>click('Confirm approval',dialog))
  await dialog.waitFor({state:'detached'})
  check('Independent final approval',decision.status,'approved',true)
  report.signed=true
}

async function step(name, fn) {
  phase=name
  console.log(name)
  try { await fn() }
  catch (err) {
    fail('Execution',redact(err.stack||err),'completed')
    if (page && !page.isClosed()) {
      await snap('failure-'+name,false).catch(()=>{})
      if (await dialog.isVisible()) await close().catch(()=>{})
    }
  }
  save()
}
async function main() {
  console.log('D01 evidence:',work)
  try {
    phase='launch'
    await start()
    await step('distribution',formAndSubmit)
    if (posted) await step('ledger',ledger)
    await step('english',async()=>{await lang(true);await login('prepare')})
    for (const w of [1440,1280,390]) await step('prepare-'+w,()=>tour('prepare',w))
    await step('read',async()=>{await width(1440);await login('read');await tour('read',1440)})
    await step('read-390',()=>tour('read',390))
    await step('admin',admin)
    if (posted) await step('notice',prepareNotice)
    await step('ir-before',()=>delivery(false))
    if (packet) await step('review-notice',reviewNotice)
    if (report.signed) await step('ir-after',()=>delivery(true))
    phase='coverage'
    check('Business and delivery completed',[!!posted,!!packet,!!report.signed],[true,true,true])
    for (const [file,hash] of Object.entries(report.files)) check('Unchanged build '+file,sha(path.join(root,file)),hash)
  } catch(e) { fail('Fatal',redact(e.stack||e),'completed') }
  finally {
    if (browser) await browser.close().catch(e=>fail('Chrome cleanup',redact(e),'closed'))
    if (server?.pid && server.exitCode===null) {
      const done=once(server,'exit')
      server.kill()
      await done
    }
    report.finished=new Date().toISOString()
    report.result=report.failures.length?'FAIL':'PASS'
    save()
    console.log(report.result,report.checks.length,'checks,',report.screens.length,'screens,',report.failures.length,'failures')
    if (report.failures.length) process.exitCode=1
  }
}
main().catch(e=>{console.error(redact(e));process.exitCode=1})
