// node tests/onboarding_ui08.cjs [unpacked program root] from the independent repository.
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
  'basis.py','signing.py','snapshot.py','je_workspace.py','je_link.py','native_books.py','ledger.py','team.py'
].map(file => [file, sha(fs.readFileSync(app(file)))]))
const report = {root, start:new Date().toISOString(), build:fingerprint(), bytes:fs.statSync(app('static/ui.js')).size,
  checks:[], failures:[], http:[], denials:[], downloads:[], screens:[], ledger:[], stops:[]}
const qa = path.join(repo,'.qa','onboard08')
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
const month='2026-01', day='2025-12-31', end='2026-01-31'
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
function fixture(cmd) {
  try {
    return JSON.parse(execFileSync(py,['-B',path.join(__dirname,'onboarding_fixture08.py'),cmd,work],
      {...options,encoding:'utf8',stdio:['ignore','pipe','pipe'],timeout:60000}))
  } catch(e) {
    throw Error('fixture '+cmd+' '+safe(e.stderr?.trim().split(/\r?\n/).at(-1)||e.code))
  }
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
const allowed = new Set(['status','state','session','training','signing_overview','signing_submit','signing_review',
  'signing_download','ledger','je_overview','native_trial','basis_state','basis_preview','basis_submit','basis_excel','decision','post'])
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
  },{ep,data:{...params,fund,asUser:c.id,asDuty:''},marker:c.marker}),status)
}
async function language(c,lang) {
  if (await c.p.locator('html').getAttribute('lang')!==lang) {
    await c.p.locator('.locale:visible').first().click()
    await c.p.locator('html[lang="'+lang+'"]').waitFor()
  }
}
async function login(who) {
  const p=await browser.newPage({viewport:desktop,locale:'zh-CN',timezoneId:'Asia/Shanghai',
    reducedMotion:'reduce',serviceWorkers:'block',acceptDownloads:true})
  const c=active={p,who,sg:p.locator('.fh-signing'),je:p.locator('.fh-basis'),nav:p.locator('nav')}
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
    if (['decision','post','signing_submit','signing_download','signing_review','basis_preview','basis_submit'].includes(ep)) {
      const d=req.postDataJSON()
      check(who+' '+ep+' 身份基金及岗位',[d.asUser===c.id,d.fund===fund,d.asDuty],[true,true,''])
    }
    return route.continue()
  })
  const [bundle]=await Promise.all([p.waitForResponse(r=>new URL(r.url()).pathname==='/ui.js'),p.goto(launch)])
  check(who+' 浏览器脚本匹配构建',sha(await bundle.body()),report.build['static/ui.js'],true)
  await p.locator('.ids button').first().waitFor()
  await language(c,'zh-CN')
  let s=await call(c,'state',()=>p.locator('.ids button').filter({hasText:people[who]}).click())
  c.id=s.id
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
async function openArchive(c) {
  await language(c,'zh-CN')
  await button(c.nav,'投资关系').click()
  const toggle=c.sg.locator('.sg-toggle')
  await toggle.waitFor()
  check(c.who+' 签约默认折叠',await toggle.getAttribute('aria-expanded'),'false')
  const catalog=await call(c,'signing_overview',()=>toggle.click())
  check(c.who+' 仅有两份 LP 合同',catalog.contracts.map(x=>x.code).sort(),['LP-01','LP-02'])
  c.lp=catalog.contracts.find(x=>x.code==='LP-01').id
  await c.sg.locator('select[name=interest]').selectOption(c.lp)
  return catalog
}
async function refreshArchive(c) {
  await language(c,'zh-CN')
  const list=await call(c,'signing_overview',()=>button(c.sg,'刷新').click())
  await c.sg.locator('.sg-body[aria-busy=false]').waitFor()
  return list
}
const record = (c,row) => c.sg.locator('details.sg-record').filter({hasText:row.sha256})
async function expand(c,row) {
  const item=record(c,row)
  if (await item.getAttribute('open')===null) await item.locator('summary').click()
  await item.locator('.sg-detail').waitFor()
  return item
}
const ref = row => ({id:row.id,signature:row.signature})
const reviewParams = row => ({...ref(row),accept:true,note:'QA-08'})
const docs = ['agreement-v1.pdf','kyc-proof.png','agreement-v2.pdf']
async function upload(c,index,prior) {
  const file=docs[index], kyc=index===1, kind=kyc?'kyc':'contract'
  const parties=kyc?'Synthetic issuer 08':'Synthetic parties 08'
  const series=kyc?'KYC-08':'MAIN', version=prior?2:1
  await language(c,'zh-CN')
  if (prior) {
    await refreshArchive(c)
    await button(await expand(c,prior),'新版本').click()
  } else await button(c.sg,'新增归档').click()
  const edit=c.sg.locator('.sg-edit')
  if (kyc) {
    await edit.locator('[name=kind]').selectOption(kind)
    await edit.locator('[name=series]').fill(series)
  }
  await edit.locator('[name=parties]').fill(parties)
  await edit.locator('[name=signed]').fill('2026-01-01')
  await edit.locator('[name=effective]').fill('2026-01-01')
  if (kyc) await edit.locator('[name=expires]').fill('2029-12-31')
  const input=edit.locator('input[type=file]')
  await input.setInputFiles(out('inputs',file))
  await edit.locator('code').filter({hasText:seed.files[file]}).waitFor()
  if (!index) {
    check('中文保护范围与限制',/DPAPI/.test(await c.sg.innerText()) && (await c.sg.innerText()).includes('准入审批'))
    await screen(c,'01-upload',edit.locator('[name=parties]'))
    await c.p.setViewportSize(phone)
    await language(c,'en')
    check('英文归档输入与所选原件保留',[await edit.locator('[name=parties]').inputValue(),
      await input.evaluate(el=>el.files[0]?.name),await edit.locator('code').innerText(),
      await button(edit,'Submit for review').isEnabled()],[parties,file,seed.files[file],true])
    await screen(c,'02-upload',button(edit,'Submit for review'))
  }
  const [{data:row,r},after]=await Promise.all([
    response(c,'signing_submit',()=>edit.locator('button[type=submit]').click()),
    call(c,'signing_overview',()=>{})])
  await c.sg.locator('.sg-body[aria-busy=false]').waitFor()
  check(file+' 经办待审归档',[row.filename,row.kind,row.series,row.version,row.previous??null,row.status,
    row.interest===c.lp,row.maker===c.id,row.signed,row.effective,row.expires,row.parties,row.sha256,row.size,
    row.current,row.latest,row.canReview,row.canDownload],
    [file,kind,series,version,prior?.id??null,'pending',true,true,'2026-01-01','2026-01-01',kyc?'2029-12-31':'',
      parties,seed.files[file],fs.statSync(out('inputs',file)).size,false,true,false,false])
  check(file+' 提交后目录',after.rows.some(x=>x.id===row.id && x.status==='pending'))
  const item=await expand(c,row)
  check(file+' 经办无复核、下载按钮',await item.locator('button').count(),0)
  await api(c,'signing_review',reviewParams(row),403)
  await api(c,'signing_download',ref(row),403)
  return {row,params:r.request().postDataJSON()}
}
async function download(c,row,tag) {
  await language(c,'zh-CN')
  const item=await expand(c,row)
  await button(item,'下载原件').click()
  const confirm=item.locator('.sg-confirm')
  check(tag+' 明文和审计提示',(await confirm.innerText()).includes('明文') && (await confirm.innerText()).includes('记录'))
  if (tag==='pending-0' || tag==='restored-2') {
    await c.p.setViewportSize(phone)
    await language(c,'en')
    check(tag+' 切换后确认提示',(await confirm.innerText()).includes('plaintext'))
    await screen(c,tag,button(confirm,'Confirm download'))
  }
  const [dl,{r}]=await Promise.all([c.p.waitForEvent('download'),
    response(c,'signing_download',()=>confirm.locator('button.ink').click())])
  const file=tag+'-'+row.filename
  const headers=r.headers()
  check(tag+' 安全附件头',[headers['content-disposition']?.startsWith('attachment;'),headers['cache-control'],
    headers['x-content-type-options'],dl.suggestedFilename()],[true,'no-store','nosniff','LP-'+row.id+'-v'+row.version+path.extname(row.filename)])
  await dl.saveAs(out('downloads',file))
  const actual=fs.readFileSync(out('downloads',file)), original=fs.readFileSync(out('inputs',row.filename))
  check(tag+' 原件逐字节与摘要一致',[actual.equals(original),sha(actual),row.sha256],[true,seed.files[row.filename],seed.files[row.filename]])
  report.downloads.push({file,bytes:actual.length,sha256:sha(actual),version:row.version})
  await language(c,'zh-CN')
  await c.sg.locator('.sg-body[aria-busy=false]').waitFor()
}
async function approveArchive(c,submitted,index) {
  const catalog=await refreshArchive(c)
  const row=catalog.rows.find(x=>x.id===submitted.id)
  check('独立复核可查待审原件',[row.canReview,row.canDownload,row.maker!==c.id,row.signature===submitted.signature],[true,true,true,true])
  if (index===2) {
    check('新版核准前旧版与 KYC 仍有效',catalog.rows.filter(x=>x.current).map(x=>x.filename).sort(),docs.slice(0,2).sort())
    check('待审版本链正确',row.previous===catalog.rows.find(x=>x.filename===docs[0]).id)
  }
  await download(c,row,'pending-'+index)
  const item=await expand(c,row)
  const approve=button(item,'核准归档')
  check('勾选前不能核准，未填意见不能退回',[await approve.isDisabled(),await button(item,'退回').isDisabled()],[true,true])
  await item.locator('[name=note]').fill('Synthetic checked 08')
  await item.getByRole('checkbox').check()
  if (index===1) await screen(c,'03-kyc',approve)
  const [approved,after]=await Promise.all([call(c,'signing_review',()=>approve.click()),call(c,'signing_overview',()=>{})])
  await c.sg.locator('.sg-body[aria-busy=false]').waitFor()
  check('核准后已换人、当前版和时间戳',[approved.status,approved.current,approved.reviewer===c.id,!!approved.decided,
    approved.signature!==row.signature,after.rows.find(x=>x.id===row.id).current],['approved',true,true,true,true,true])
  await api(c,'signing_review',reviewParams(row),409)
  return approved
}
async function archive(m,r,read,ir) {
  const empty=await openArchive(m)
  check('初始目录为空',empty.rows.length,0,true)
  await openArchive(r)
  const first=await upload(m,0)
  const v1=await approveArchive(r,first.row,0)
  const proof=await upload(m,1)
  await approveArchive(r,proof.row,1)
  step('O02 主合同替换与历史回读')
  const second=await upload(m,2,v1)
  const v2=await approveArchive(r,second.row,2)
  const catalog=await refreshArchive(r)
  check('两条独立链核准后有效原件',catalog.rows.filter(x=>x.current).map(x=>x.filename).sort(),docs.slice(1).sort())
  const old=catalog.rows.find(x=>x.id===v1.id)
  check('历史版核准且不再生效',[old.status,old.current,old.latest,old.canDownload],['approved',false,false,true])
  await r.p.setViewportSize(desktop)
  await screen(r,'04-history',record(r,old).locator('summary'))
  await download(r,old,'history')
  const switcher=r.sg.locator('select[name=interest]')
  const other=catalog.contracts.find(x=>x.code==='LP-02')
  await button(await expand(r,old),'下载原件').click()
  await r.sg.locator('.sg-confirm').waitFor()
  await switcher.selectOption(other.id)
  const otherText=await r.sg.innerText()
  check('切换 LP 清除前户目录、下载确认及明文文件名',
    [await r.sg.locator('.sg-record,.sg-confirm').count(),docs.some(file=>otherText.includes(file))],
    [0,false])
  check('另一 LP 隔离',otherText.includes('LP-02') && otherText.includes('尚无归档'))
  await switcher.selectOption(r.lp)
  check('切回原合同只恢复目录',[await r.sg.locator('.sg-record').count(),await r.sg.locator('.sg-confirm').count()],[3,0])
  step('O03 签约只读与 IR 隔离')
  const limited=await openArchive(read)
  check('只读脱敏目录',[limited.rows.length,limited.contracts.every(x=>!('name' in x || 'stamp' in x)),
    limited.rows.every(x=>!['filename','parties','maker','reviewer','signature','note','makerName','reviewerName'].some(k=>k in x))],
    [3,true,true])
  await expand(read,v2)
  check('只读无操作入口',await read.sg.locator('.sg-record button,.sg-edit').count(),0)
  await read.p.setViewportSize(phone)
  await screen(read,'05-directory',record(read,v2).locator('summary'))
  await button(ir.nav,'投资关系').click()
  check('IR 无档案和总账入口',[await ir.sg.count(),await button(ir.nav,'总账').count()],[0,0])
  await api(ir,'signing_overview',{},403)
  for (const c of [read,ir]) {
    await api(c,'signing_download',ref(v2),403)
    await api(c,'signing_review',reviewParams(v2),403)
    await api(c,'signing_submit',first.params,403)
  }
  check('越权请求后目录未变化',isDeepStrictEqual((await refreshArchive(r)).rows,catalog.rows))
}
async function section(name,fn) {
  step(name)
  try { await fn() }
  catch(e) {
    const message=safe(e.message)
    console.error('BLOCK',phase,message)
    report.failures.push({phase,message})
    if (active?.p && !active.p.isClosed()) {
      const file='failure-'+report.failures.length+'.png'
      await active.p.screenshot({path:out('screens',file),timeout:3000}).catch(()=>{})
    }
    save()
  }
}
async function ledgerPage(c) {
  await language(c,'zh-CN')
  if (await button(c.nav,'总账').getAttribute('aria-current')!=='page')
    await call(c,'ledger',()=>button(c.nav,'总账').click())
  const date=c.p.locator('.linehead input[type=month]')
  if (await date.inputValue()!==month) await call(c,'ledger',()=>date.fill(month))
  await c.p.locator('.je-title').filter({hasText:'JE 0092'}).waitFor()
  check(c.who+' 总账月份',await date.inputValue(),month)
}
async function openBasis(c) {
  await ledgerPage(c)
  const accounting=c.p.locator('.je-title').filter({hasText:'JE 0092'})
  const count=()=>report.http.filter(r=>r[1]===c.who && r[2]==='basis_state').length
  const before=count()
  if (await accounting.getAttribute('aria-expanded')==='false') {
    const list=await call(c,'je_overview',()=>accounting.click())
    check(c.who+' 预置主体与空 JE 凭证',[list.books.map(x=>x.id),list.vouchers.length],[[seed.book],0],true)
  }
  const entity=c.p.locator('.je-desk:not(.fin-desk):not(.grp-desk) .je-inner > fieldset > .je-filter select').first()
  await entity.selectOption(seed.book)
  const toggle=c.je.locator('.basis-title')
  await toggle.filter({hasText:'Onboard 08'}).waitFor()
  check(c.who+' 期初默认折叠且未读数',[await toggle.getAttribute('aria-expanded'),count()-before],['false',0])
  const state=await call(c,'basis_state',()=>toggle.click())
  await c.je.locator('.basis-overview').waitFor()
  check(c.who+' 主体和期初截止日',[state.book,state.day,state.kind,await c.je.locator('[type=date]').inputValue()],
    [seed.book,day,'opening',day])
  return state
}
const summary = (c,kind,asOf) => api(c,'basis_state',{book:seed.book,day:asOf,kind})
const previewBtn = c => c.je.locator('fieldset > .basis-actions button.ink')
const source = c => c.je.locator('.basis-source input').nth(1)
const number = c => c.je.locator('.basis-source input').first()
const money = (c,code,i) => c.je.locator('input.basis-number[aria-label$=" '+code+' #1"]').nth(i)
const expectedLines = kind => kind==='opening'
  ? [['银行存款','D','USD',1000,1000,7000],['期初权益','C','USD',1000,1000,7000]]
  : [['银行存款','D','USD',0,0,200],['汇兑损益','C','CNY',0,0,200]]
function compareLines(name,v,kind) {
  check(name+' 试算借贷、原币、美元、人民币（分）',
    v.lines.map(l=>[l.account,l.dr_cr,l.native_currency,l.native_cents,l.usd_cents,l.amount_cents]),expectedLines(kind))
  check(name+' 日期与单边合计',[v.day,v.amount],kind==='opening'?[day,7000]:[end,200])
}
async function fillOpening(c,s) {
  check('合成 TB 余额',[s.issues,s.rows.map(x=>[x.code,x.usd]),s.holdings],[[],[['100',1000],['300',-1000]],[]],true)
  await number(c).fill('O08-OPEN')
  await source(c).fill('Synthetic TB 08')
  for (const [code,account,usd,cny] of [['100','银行存款','10.00','70.00'],['300','期初权益','-10.00','-69.99']]) {
    const row=c.je.locator('tr').filter({has:c.p.locator('select[aria-label$=" '+code+' #1"]')})
    await row.locator('select').selectOption(account)
    await row.locator('.basis-ccy').fill('USD')
    check(code+' 默认原币和美元，历史人民币留空',await row.locator('input.basis-number').evaluateAll(els=>els.map(e=>e.value)),[usd,usd,''])
    await money(c,code,0).fill(usd)
    await money(c,code,1).fill(usd)
    await money(c,code,2).fill(cny)
  }
  check('历史人民币差 0.01 禁止试算',[await previewBtn(c).isDisabled(),(await c.je.locator('.basis-totals').innerText()).includes('0.01')],[true,true])
  await money(c,'300',2).fill('-70.00')
  await money(c,'300',1).fill('-9.99')
  check('逐科目 USD 差 0.01 禁止试算',await previewBtn(c).isDisabled())
  await money(c,'300',1).fill('-10.00')
  await c.p.setViewportSize(phone)
  await money(c,'300',2).fill('-70.00')
  await screen(c,'06-opening',money(c,'300',2))
  await language(c,'en')
  check('期初切换英文保留输入',[await money(c,'100',2).inputValue(),await money(c,'300',2).inputValue(),
    await number(c).inputValue(),await previewBtn(c).innerText()],['70.00','-70.00','O08-OPEN','Preview entries'])
  await screen(c,'07-opening',previewBtn(c))
}
async function fillFx(c) {
  await language(c,'zh-CN')
  const state=await call(c,'basis_state',()=>button(c.je,'期末外币重估').click())
  const date=c.je.locator('[type=date]')
  check('重估默认月末、强制现金及余额',[state.day,state.issues,state.rows.map(x=>[x.currency,x.mandatory,x.native,x.usd,x.cny])],
    [end,[],[['USD',true,1000,1000,7000]]],true)
  await date.fill('2026-01-30')
  check('非月末不可重估',[await button(c.je,'重新读取').isDisabled(),await previewBtn(c).count(),
    (await c.je.innerText()).includes('必须为月末')],[true,0,true])
  await call(c,'basis_state',()=>date.fill(end))
  await number(c).fill('O08-FX')
  await source(c).fill('Synthetic FX 08')
  const rate=c.je.locator('.basis-rates input')
  for (const value of ['0','-1','7.200000001']) {
    await rate.fill(value)
    check('禁止汇率 '+value,await previewBtn(c).isDisabled())
  }
  await rate.fill('7.2')
  await screen(c,'10-fx',rate)
  await language(c,'en')
  check('重估英文和汇率保留',[await rate.getAttribute('aria-label'),await rate.inputValue()],['Closing rate USD','7.2'])
  await screen(c,'11-fx',previewBtn(c))
}
async function submitBasis(m,r,read,ir,kind) {
  const before=await call(m,'basis_preview',()=>previewBtn(m).click())
  compareLines('修改前',before,kind)
  await m.je.locator('.basis-preview').waitFor()
  const memo='QA reviewed '+kind+' 08'
  await source(m).fill(memo)
  check('修改依据后试算失效',[await m.je.locator('.basis-preview').count(),await previewBtn(m).innerText()],[0,'Preview entries'])
  const {data:v,r:resp}=await response(m,'basis_preview',()=>previewBtn(m).click())
  const params=resp.request().postDataJSON()
  compareLines('重算',v,kind)
  check('重新试算绑定正确来源与主体',[v.signature!==before.signature,params.source,params.kind,params.book],
    [true,memo,kind,seed.book])
  await m.je.locator('.basis-preview').waitFor()
  await checkPreview(m,kind)
  const valid={...params,previewSignature:v.signature}
  for (const c of [r,read,ir]) {
    await api(c,'basis_preview',params,403)
    await api(c,'basis_submit',valid,403)
  }
  await api(m,'basis_submit',{...params,previewSignature:before.signature},409)
  const [result]=await Promise.all([
    response(m,'basis_submit',()=>button(m.je,'Submit for review').click()),
    call(m,'state',()=>{}),call(m,'ledger',()=>{})])
  const item=result.data
  check('送审仅增加最新试算签名',isDeepStrictEqual(result.r.request().postDataJSON(),valid))
  check('待审记录正确',[item.number,item.status,item.version,item.creator===m.id,item.reviewer],
    [kind==='opening'?'O08-OPEN':'O08-FX','pending',1,true,null])
  compareLines('待审记录',item.payload,kind)
  await api(m,'decision',{id:item.id,version:1,accept:true},403)
  await api(r,'post',{id:item.id,version:1},409)
  return item
}
async function verifyGL(c,stage,n) {
  const gl=await api(c,'ledger',{month})
  const lines=Object.fromEntries(gl.accounts.map(x=>[x.name,[x.opening,x.debit,x.credit,x.closing]]))
  const expected=n===0?{}:{'银行存款':[7000,n===2?200:0,0,n===2?7200:7000],'期初权益':[-7000,0,0,-7000]}
  if (n===2) expected['汇兑损益']=[0,0,200,-200]
  report.ledger.push({stage,month,lines,posted:gl.postedCount})
  check(stage+' 一月总账（分）',[gl.postedCount,gl.debit,gl.credit,lines],[n,n===2?200:0,n===2?200:0,expected])
  if (n===2) {
    const next=await summary(c,'fx','2026-02-28')
    check(stage+' 次月原币、美元与人民币承接（分）',[next.issues,next.rows.map(x=>[x.currency,x.native,x.usd,x.cny])],
      [[],[['USD',1000,1000,7200]]])
  }
}
async function approvePost(m,r,read,item,kind) {
  const opening=kind==='opening', count=opening?0:1
  await verifyGL(r,kind+' 待审',count)
  await language(r,'zh-CN')
  await r.p.setViewportSize(desktop)
  await button(r.nav,'复核中心').click()
  const state=await call(r,'state',()=>button(r.p,'刷新数据').click())
  const pending=state.items.find(x=>x.id===item.id)
  check('复核人看到同一待审凭证',pending?.status==='pending' && pending.author===people.prepare)
  const row=r.p.locator('tr').filter({has:r.p.getByText(item.number,{exact:true})})
  await button(row,'复核').click()
  const dlg=r.p.getByRole('dialog')
  const value=opening?'70.00':'2.00'
  check('复核抽屉可核对编号与借贷额',[(await dlg.innerText()).includes(item.number),
    await dlg.locator('table').filter({hasText:'借方'}).locator('tbody td').filter({hasText:value}).count()],[true,2])
  await checkEvidence(r,dlg,item,'review')
  await button(dlg,'通过复核').click()
  const ack=dlg.locator('form.action input[type=checkbox]')
  check('核准前须确认',await ack.evaluate(e=>e.required&&!e.checked))
  await ack.check()
  if (opening) await screen(r,'09-approve',ack)
  const [approved]=await Promise.all([
    call(r,'decision',()=>dlg.locator('form.action button[type=submit]').click()),call(r,'state',()=>{})])
  await dlg.waitFor({state:'detached'})
  check('独立核准',[approved.id===item.id,approved.status,approved.version,approved.reviewer===r.id],
    [true,'approved',2,true])
  const params={id:item.id,version:2}
  for (const c of [m,read]) await api(c,'post',params,403)
  await verifyGL(r,kind+' 已核准未过账',count)
  await ledgerPage(r)
  await button(row,'核对过账').click()
  check('过账抽屉核对来源和双方',
    (await dlg.innerText()).includes(item.number) && (await dlg.innerText()).includes(people.prepare) &&
    (await dlg.innerText()).includes(people.review))
  await checkEvidence(r,dlg,item,'post')
  if (!opening) {
    await r.p.setViewportSize(phone)
    const rate=dlg.locator('.je-evidence tbody tr td').last()
    await screen(r,'13-fx-rate',rate)
    check('过账窄屏能滚到并读到末列汇率',await rate.evaluate(el=>{
      const box=el.closest('.table').getBoundingClientRect(),cell=el.getBoundingClientRect()
      return el.innerText.trim()==='7.2' && cell.left>=box.left-1 && cell.right<=box.right+1
    }))
  }
  const confirm=button(dlg,'确认过账')
  const tick=dlg.locator('label.tick input[type=checkbox]')
  check('过账前须确认',await tick.evaluate(e=>e.required&&!e.checked))
  await tick.check()
  await screen(r,opening?'09-post':'13-post',confirm)
  const [result]=await Promise.all([call(r,'post',()=>confirm.click()),call(r,'state',()=>{})])
  await dlg.waitFor({state:'detached'})
  check('凭证顺序',result.seq,count+1)
  await api(r,'post',params,409)
  await verifyGL(r,kind+' 已过账',count+1)
}

async function journal(m,r,read,ir) {
  await m.p.setViewportSize(desktop)
  const s=await openBasis(m)
  await verifyGL(m,'建账前',0)
  await workingPaper(r,'opening')
  await fillOpening(m,s)
  const opening=await submitBasis(m,r,read,ir,'opening')
  await approvePost(m,r,read,opening,'opening')
  step('O05 月末重估')
  await workingPaper(r,'fx')
  await fillFx(m)
  const fx=await submitBasis(m,r,read,ir,'fx')
  await approvePost(m,r,read,fx,'fx')
  step('O03 JE 岗位隔离')
  await read.p.setViewportSize(phone)
  await language(read,'zh-CN')
  const state=await call(read,'state',()=>button(read.p,'刷新数据').click())
  const readState=await openBasis(read)
  check('只读期初响应无明细、签名或科目',[readState.rows,readState.accounts,readState.holdings,!!readState.signature],[[],[],[],false])
  check('只读期初 UI 仅汇总',[await read.je.locator('table,fieldset,.basis-history,.basis-overview button').count(),
    (await read.je.innerText()).includes('已过账 2')],[0,true])
  await screen(read,'14-summary',read.je.locator('.basis-overview'))
  const gl=await api(read,'ledger',{month})
  const readerStates={state:state.items,ledger:gl.entries,basis_state:readState}
  for (const [ep,data] of Object.entries(readerStates)) {
    for (const item of [opening,fx]) {
      const b=item.payload.basis
      check('只读 '+ep+' 不得含 '+b.kind+' 依据或签名',
        [JSON.stringify(data).includes(b.source),JSON.stringify(data).includes(b.signature)],[false,false])
    }
  }
  const fields={kind:'opening',day,book:seed.book,signature:s.signature}
  await api(read,'basis_excel',fields,403)
  await api(ir,'basis_state',fields,403)
  await api(ir,'basis_excel',fields,403)
  await api(ir,'ledger',{month},403)
  await button(read.p.locator('.tabs.balance').first(),/本月已过账/).click()
  const row=read.p.locator('tr').filter({has:read.p.getByText(fx.number,{exact:true})})
  await row.waitFor()
  check('只读总账行不显示 FX 取数依据',(await row.innerText()).includes(fx.payload.basis.source),false)
  await read.p.setViewportSize(desktop)
  await screen(read,'15-read-ledger',row)
  await button(row,'凭证明细').click()
  const dlg=read.p.getByRole('dialog')
  check('只读明细不显示 FX 取数依据',(await dlg.innerText()).includes(fx.payload.basis.source),false)
  await screen(read,'16-read-entry',dlg.locator('table'))
}
function verifyDatabase(label,db,n) {
  check(label+' 完整性和外键',[db.integrity,db.foreignKeys],['ok',0])
  check(label+' 原投资关系及 KYC 准入不变',db.originalRecords,seed.originalRecords)
  check(label+' 三份归档均为核准密文且无整份明文',
    [db.digests,db.encrypted,db.independent,db.plaintextFound],[Object.values(seed.files).sort(),true,true,false])
  check(label+' 审计按岗位计数',db.audit,[['下载签约原件','review',n],['提交签约档案','prepare',3],['核准签约归档','review',3]])
  check(label+' 过账版本与经办复核分离',db.postings,
    [['O08-OPEN','approved',2,1,1,day,7000],['O08-FX','approved',2,1,1,end,200]])
}
async function roundTrip() {
  const dbs=report.database=fixture('restore')
  for (const [label,db] of Object.entries(dbs)) verifyDatabase(label,db,4)
  check('备份与恢复清除原会话',[dbs.source.sessions>0,dbs.backup.sessions,dbs.restored.sessions],[true,0,0])
  await start('restored')
  const r=await login('review')
  const catalog=await openArchive(r)
  check('恢复后有效版及历史版',catalog.rows.map(x=>[x.filename,x.status,x.current,x.canDownload]).sort(),
    docs.map((file,i)=>[file,'approved',i!==0,true]).sort())
  for (const [i,file] of docs.entries()) {
    const row=catalog.rows.find(x=>x.filename===file)
    if (!row) throw Error('恢复后缺少 '+file)
    await download(r,row,'restored-'+i)
  }
  await verifyGL(r,'恢复后总账',2)
  await r.p.setViewportSize(desktop)
  await ledgerPage(r)
  const expected=[['银行存款','70.00','2.00','0.00','72.00'],['期初权益','-70.00','0.00','0.00','-70.00'],
    ['汇兑损益','0.00','0.00','2.00','-2.00']]
  const display=await r.p.locator('table').filter({hasText:'期末余额'}).locator('tbody tr')
    .evaluateAll(rows=>rows.map(row=>Array.from(row.cells,cell=>cell.innerText.trim())))
  check('恢复后页面科目试算',display.sort(),expected.sort())
  await screen(r,'17-restore',r.p.locator('.tabs.balance').first())
  await stop()
  report.database.after=fixture('inspect')
  verifyDatabase('恢复回读后',report.database.after,7)
}

const papers=new Map()
async function workingPaper(c,kind) {
  const s=await openBasis(c)
  const sheet=kind==='opening'?s:await call(c,'basis_state',()=>button(c.je,'期末外币重估').click())
  await c.je.locator('.basis-overview').waitFor()
  check(kind+' 复核人只查明细不能制单',[sheet.issues,await c.je.locator('fieldset').count(),
    await c.je.locator('table').count()>0],[[],0,true])
  const [download,{r}]=await Promise.all([c.p.waitForEvent('download'),
    response(c,'basis_excel',()=>button(c.je,'下载底稿').click())])
  const args=r.request().postDataJSON()
  check(kind+' 复核人下载绑定展示状态及日期',
    [args.signature===sheet.signature,args.book,args.kind,args.day,download.suggestedFilename()],
    [true,seed.book,kind,sheet.day,'FundHarbor-'+kind+'-'+sheet.day+'.xlsx'])
  await download.saveAs(out('downloads',kind+'.xlsx'))
  papers.set(kind,sheet)
}
function inspectPapers() {
  report.papers=[]
  for (const [index,paper] of fixture('papers').entries()) {
    const kind=index?'fx':'opening', state=papers.get(kind)
    const {evidence,rows}=paper
    const {signature,...display}=evidence
    report.papers.push({...paper,evidence:display})
    check(kind+' 底稿工作表和持仓',[paper.sheets,paper.holdings],[['Balances','Holdings','Evidence'],0])
    check(kind+' 底稿证据与页面签名',[display,signature===state.signature],[{entity:'Onboard 08',book:seed.book,
      kind,day:index?end:day,revision:1},true])
    if (!index) check('期初底稿两科目 USD（分）',rows.map(x=>[x[0],x[1],x[5]]),[['100','银行存款',1000],['300','期初权益',-1000]])
    else check('重估底稿币种、原币、USD、CNY 与强制重估',rows.map(x=>[x[0],...x.slice(2)]),
      [['100','银行存款','USD',1000,1000,7000,true]])
  }
}
async function checkPreview(c,kind) {
  const preview=c.je.locator('.basis-preview')
  const table=preview.locator('table')
  const labels=await table.locator('tbody tr td:first-child').evaluateAll(cells=>cells.map(el=>el.firstChild.textContent.trim()))
  report.language??={}
  report.language[kind]={labels,memo:await preview.locator('p').innerText()}
  check(kind+' 英文试算内置基金科目本地化',labels.filter(x=>!/[a-z]/i.test(x)||/[\u4e00-\u9fff]/u.test(x)),[])
  const entries=await table.locator('tbody tr').evaluateAll(rows=>rows.map(row=>Array.from(row.cells,cell=>cell.innerText.trim()).slice(1)))
  const cash=kind==='opening', value=cash?'70.00':'2.00'
  check(kind+' 英文试算人民币金额及借贷显示',entries.map(x=>[x[0].includes('Debit')?'D':x[0].includes('Credit')?'C':'?',x[3]]),
    [['D',value],['C',value]])
  await screen(c,kind==='opening'?'08-preview':'12-preview',preview.locator('h3'))
  const last=table.locator('tbody tr').last().locator('td').last()
  await screen(c,kind==='opening'?'08-cny':'12-cny',last)
  check(kind+' 窄屏可横滚到表格人民币末列',await last.evaluate(el=>{
    const clip=el.closest('.table'),cell=el.getBoundingClientRect(),box=clip.getBoundingClientRect()
    return clip.scrollWidth>clip.clientWidth && clip.scrollLeft>0 && cell.left>=box.left-1 && cell.right<=box.right+1
  }))
  await language(c,'zh-CN')
  check(kind+' 切中文试算保留且显示基金科目',
    [await table.locator('tbody tr td:first-child').evaluateAll(cells=>cells.map(el=>el.firstChild.textContent.trim())),
      await previewBtn(c).innerText()],[expectedLines(kind).map(x=>x[0]),'确认送审'])
  await language(c,'en')
}

async function checkEvidence(c,dlg,item,stage) {
  const b=item.payload.basis
  const label=b.kind+' '+stage
  const text=await dlg.innerText()
  const cells=await dlg.locator('.je-evidence tbody tr').evaluateAll(rows=>
    rows.map(r=>Array.from(r.cells,cell=>cell.innerText.trim().replace(/\s+/g,' '))))
  check(label+' 取数依据和版本签名',[text.includes(b.source),text.includes(b.signature)],[true,true])
  check(label+' 页面可复算原币、本位币与汇率',cells,b.kind==='opening'
    ? [['100','银行存款','USD 10.00','10.00','70.00'],['300','期初权益','USD -10.00','-10.00','-70.00']]
    : [['100 银行存款','USD 10.00','70.00','7.2']])
  await screen(c,'evidence-'+b.kind+'-'+stage,dlg)
}

async function main() {
  console.log(work)
  seed=report.seed=fixture('seed')
  await start('demo')
  const m=await login('prepare'),r=await login('review'),read=await login('read'),ir=await login('ir')
  check('独立四人会话',new Set([m.id,r.id,read.id,ir.id]).size,4,true)
  await section('O01 LP 合同与 KYC 送审和核准',()=>archive(m,r,read,ir))
  await section('O04 JE 期初',()=>journal(m,r,read,ir))
  await stop()
  await section('O06 同机恢复与浏览器原件回读',()=>roundTrip())
  await section('O04/O05 复核底稿回读',inspectPapers)
}
main().catch(e=>{
  report.failures.push({phase,message:safe(e.message)})
  console.error('BLOCK',phase,safe(e.message))
}).finally(async()=>{
  if (server || browser) await stop()
  check('实测期间程序文件未变',isDeepStrictEqual(fingerprint(),report.build))
  report.end=new Date().toISOString()
  report.passed=report.failures.length===0
  save()
  console.log('checks',report.checks.length,'failures',report.failures.length,'downloads',report.downloads.length)
  if (!report.passed) process.exitCode=1
})
