// Run from the repository root. Optional argv[2] is an extracted application directory.
// Only the launched app's ephemeral 127.0.0.1 port and these fresh synthetic inputs are used.
'use strict'
const assert=require('node:assert/strict')
const fs=require('node:fs')
const path=require('node:path')
const {createHash,randomBytes}=require('node:crypto')
const {spawn,spawnSync}=require('node:child_process')
const {once}=require('node:events')
const {setTimeout:delay}=require('node:timers/promises')
const repo=path.resolve(__dirname,'..')
const root=fs.realpathSync(path.resolve(process.argv[2]||repo))
const host=path.join(root,'runtime','python.exe')
const fixture=path.join(__dirname,'shadow_fixture08.py')
const qa=path.join(repo,'.qa','verify-native08')
const roles=['prepare','review','read','ir','admin']
const inputs=['TB_Parallel.xlsx','JE_Parallel.xlsx']
const start='2026-02-01', end='2026-02-28',priorStart='2026-01-01'
const trial={book_id:'A',start,end}
const pins=['app/static/ui.js','app/static/ui.css','app/static/index.html','je-lock.json','app/history_replay.cjs',
  'app/engines/je92/engine.js','app/engines/je92/desk.js','app/shadow.py','app/history_copy.py',
  'app/shadow_excel.py','app/history_roll.py','app/native_books.py','app/server.py','app/flow.py','app/team.py']
const hash=bytes=>createHash('sha256').update(bytes).digest('hex')
const signature=()=>Object.fromEntries(pins.map(k=>[k,hash(fs.readFileSync(path.join(root,k)))]))
const btn=(where,name)=>where.getByRole('button',{name,exact:typeof name==='string'})
const fileBytes=(run,f)=>fs.readFileSync(path.join(run,'inputs',f))
const encoded=(run,f)=>fileBytes(run,f).toString('base64')
const stubFiles=(run,names=inputs)=>names.map(name=>({name,data:encoded(run,name)}))
const payload=(run,fmt)=>({start,end,soiStart:'',priorStart,copy:encoded(run,'format'+fmt+'.sqlite3'),
  prior:encoded(run,'prior.sqlite3'),references:stubFiles(run)})
const safeError=e=>String(e.message||e).split('Call log:')[0].replace(/https?:\/\/\S+/g,'[local]').replace(/[A-Za-z0-9+/=_-]{100,}/g,'[bytes]').slice(0,450)

function python(work,mode,params={}){
  const task=spawnSync(host,['-B','-I','-S',fixture,mode,work],{cwd:root,env:process.env,
    input:JSON.stringify(params),timeout:90000,encoding:'utf8',windowsHide:true})
  if(task.status!==0)throw Error('Synthetic '+mode+' failed: '+(task.stderr||task.error||task.status).toString().slice(-540))
  return JSON.parse(task.stdout)
}
function runtime(){
  const candidates=[repo,process.cwd(),process.env.CODEX_MCP_NODE_PATH,
    path.join(process.env.USERPROFILE||'','.cache','codex-runtimes','codex-primary-runtime','dependencies','node')].filter(Boolean)
  const entry=require.resolve('playwright',{paths:candidates})
  const {chromium}=require(entry)
  return {chromium,version:require(path.join(path.dirname(entry),'package.json')).version}
}
async function launch(work){
  const child=spawn(host,['-B','-I','-S','app/launch.py','--headless','--data',path.join(work,'workspace')],
    {cwd:root,env:process.env,windowsHide:true,stdio:['ignore','pipe','pipe']})
  let errors='',line=''
  child.stderr.on('data',x=>{errors=(errors+x).slice(-1500)})
  const address=await new Promise((ok,fail)=>{
    const timer=setTimeout(()=>{child.kill();fail(Error('Application startup timeout'))},35000)
    child.stdout.on('data',chunk=>{line+=chunk
      if(line.includes('\n')){clearTimeout(timer);ok(line.split('\n')[0].trim())}})
    child.once('error',e=>{clearTimeout(timer);fail(e)})
    child.once('exit',()=>{clearTimeout(timer);fail(Error('Launch failed: '+errors.slice(-330)))})
  })
  if(!/^http:\/\/127\.0\.0\.1:\d+\/$/.test(address)){
    child.kill()
    throw Error('Unexpected startup URL or uninitialized workspace')
  }
  return {origin:new URL(address).origin,child,errors:()=>errors}
}
async function closeService(server){
  if(!server||server.child.exitCode!==null||server.child.signalCode)return
  const exit=once(server.child,'exit')
  server.child.kill()
  await exit
}
async function startBrowser(chromium,work){
  const exe=['C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',chromium.executablePath()].find(x=>fs.existsSync(x))
  assert(exe,'Headless Chromium or Chrome required')
  return chromium.launch({executablePath:exe,headless:true,env:process.env,downloadsPath:work,
    args:['--disable-background-networking','--disable-sync','--disable-component-update','--disable-extensions',
          '--no-proxy-server','--no-first-run','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']})
}
async function login({browser,origin,seed,work,record},role,password){
  const context=await browser.newContext({viewport:{width:1440,height:960},locale:'zh-CN',acceptDownloads:true,
    serviceWorkers:'block',baseURL:origin})
  const p=await context.newPage()
  const actor={context,p,role,downloads:0,alterNext:false}
  p.setDefaultTimeout(14000)
  p.on('pageerror',e=>record.browserErrors.push([role,safeError(e)]))
  p.on('download',()=>actor.downloads++)
  p.on('response',res=>{
    if(res.status()>=500)record.browserErrors.push([role,new URL(res.url()).pathname,res.status()])
  })
  await context.route('**/*',async route=>{
    const req=route.request(),u=new URL(req.url())
    if(u.protocol==='blob:'&&u.origin===origin)return route.continue()
    if(u.origin!==origin){record.external++;return route.abort()}
    // Modify one submitted synthetic reference, never replace or fabricate a server response.
    if(actor.alterNext&&u.pathname==='/api/shadow_book'){
      actor.alterNext=false
      const v=req.postDataJSON()
      v.references[0].data=encoded(work,'TB_wrong.xlsx')
      return route.continue({postData:JSON.stringify(v)})
    }
    return route.continue()
  })
  await p.goto(origin+'/',{waitUntil:'domcontentloaded'})
  await p.locator('input[name=user]').fill('QA-'+role)
  await p.locator('input[name=password]').fill(password)
  const [auth]=await Promise.all([p.waitForResponse(r=>r.url()===origin+'/api/login'),btn(p,'登录').click()])
  assert.equal(auth.status(),200)
  const headers={Origin:origin}
  // Reuse only the application's public request marker, never session headers.
  for(const [key,value] of Object.entries(auth.request().headers())){
    if(value==='1'&&key.startsWith('x-'))headers[key]='1'
  }
  assert(Object.keys(headers).length>1,'Missing app request marker')
  await p.locator('.fundline .kicker').filter({hasText:'QA-'+role}).waitFor()
  actor.api=async (route,params={},status=200)=>{
    const body={fund:seed.fund,asUser:seed.ids[role],...params}
    const res=await context.request.post(origin+'/api/'+route,{headers,data:body,timeout:160000,maxRedirects:0})
    try{
      record.api.push([role,route,res.status()])
      if(res.status()!==status){
        const reason=(res.headers()['content-type']||'').includes('json')?(await res.json()).error:'binary'
        throw Error(role+' '+route+' expected '+status+' got '+res.status()+' '+(reason||''))
      }
      assert.equal(res.headers()['cache-control'],'no-store')
      if(status!==200)assert(!res.headers()['content-disposition'])
      return await res.json()
    }finally{await res.dispose()}
  }
  const state=await actor.api('state',role==='admin'?{fund:''}:{})
  if(role==='admin')assert.equal(state.admin,true)
  else {assert.equal(state.role,role);assert.equal(state.fund,seed.fund)}
  return actor
}
function response(p,endpoint){
  return p.waitForResponse(r=>new URL(r.url()).pathname==='/api/'+endpoint,{timeout:160000})
}
async function screenshot(env,actor,name,where){
  const p=actor.p
  // Leave all application styles intact and let the transient export notice clear.
  await p.getByText('已生成核对底稿',{exact:true}).waitFor({state:'hidden',timeout:9000})
  await where.scrollIntoViewIfNeeded()
  const sizes=await p.evaluate(()=>({width:innerWidth,document:document.documentElement.scrollWidth}))
  assert(sizes.document<=sizes.width,'Horizontal page overflow')
  const file=actor.role+'-'+name+'.png'
  await where.screenshot({path:path.join(env.work,file),animations:'disabled',timeout:18000})
  env.record.screens.push(file)
}
async function enterLedger(env,actor){
  const {p,role}=actor
  const nav=btn(p.locator('nav'),'总账')
  if(role==='ir'||role==='admin'){
    assert(!await nav.isVisible())
    assert.equal(await p.locator('.fh-shadow,.native-books').count(),0)
    return
  }
  await nav.click()
  await p.locator('input[type=month][aria-label="账务月份"]').fill('2026-02')
  await btn(p,/多币种核算.*JE/).click()
  await p.locator('.native-books .nb-summary').waitFor()
  assert.equal(await p.locator('.fh-shadow').count(),role==='read'?0:1)
  const current=p.locator('.native-books')
  assert.equal(await current.locator('[name=start]').inputValue(),start)
  assert.equal(await current.locator('[name=end]').inputValue(),end)
  assert.equal(await current.locator('[name=book_id]').inputValue(),'A')
  assert.equal(await current.locator('.nb-controls').evaluate(el=>getComputedStyle(el).display),'flex')
  assert.equal(await current.locator('style').count(),0)
  assert.match(await current.innerText(),/20\.27/)
  assert.equal(await btn(current,/导出完整账簿/).count(),role==='read'?0:1)
}
async function download(env,actor,button,endpoint,file,spec){
  const {p}=actor
  const [r,d]=await Promise.all([response(p,endpoint),p.waitForEvent('download',{timeout:160000}),button.click()])
  assert.equal(r.status(),200)
  assert.match(d.suggestedFilename(),/\.xlsx$/)
  assert.equal(r.headers()['cache-control'],'no-store')
  await d.saveAs(path.join(env.work,file))
  assert.equal(await d.failure(),null)
  const info=python(env.work,'inspect',{name:file,...spec})
  env.record.downloads.push({file,role:actor.role,...info})
  env.expected.push(['QA-'+actor.role,spec.kind==='shadow'?'历史副本核对导出':'JE 多币种账簿导出',
    env.seed.fund,spec.kind==='shadow'?spec.signature:info.sha256])
}
function verifySummary(r,fmt,env){
  assert.equal(r.format,fmt)
  assert.equal(r.revision,31)
  assert.equal(r.hash,env.initial.inputs['format'+fmt+'.sqlite3'])
  assert.equal(r.priorHash,env.initial.inputs['prior.sqlite3'])
  assert.deepEqual(r.references,inputs.map(name=>env.initial.inputs[name]))
  assert.deepEqual([r.start,r.end,r.soiStart],[start,end,start])
  assert.match(r.signature,/^[0-9a-f]{64}$/)
  assert.equal(r.clear,false)
  for(const [type,n] of Object.entries({je:4,tb:2,native:2,fx:4,voucher:2,replayedOpening:2})){
    assert.deepEqual(r.stats[type],{match:n},type)
  }
  assert.deepEqual(r.stats.originalOpening,{difference:2})
  assert.deepEqual(r.stats.previousJE,{difference:1})
  assert.deepEqual(r.stats.movementBridge,{match:2})
  assert.deepEqual(r.changes,[['Parallel Alpha','cash:1','changed','PAR-1','2026-01-31',2,6,'PAR-1','2026-01-31',2,10]])
  assert.deepEqual(r.stats.cashSource,{gap:2})
  assert.deepEqual(r.openings.slice().sort(),[
    ['Parallel Alpha','100',1006,1010,1010,4],['Parallel Alpha','300',-1006,-1010,-1010,-4]])
  assert.equal(r.books.length,1)
  const b=r.books[0]
  assert.deepEqual([b.entity,b.vouchers,b.lines,b.accounts,b.debit,b.credit,b.anchor],
    ['Parallel Alpha',2,4,2,23,23,'2025-12-31'])
  assert(!['checks','journal','tb','soi','roll'].some(k=>k in r))
  assert(!/QA_NO_|QA_LIVE_|Working A|content_b64/.test(JSON.stringify(r)))
}


function checkSupported(r,env,broken=false){
  assert.equal(r.hash,env.initial.inputs[broken?'bank_wrong.sqlite3':'supported.sqlite3'])
  assert.equal(r.priorHash,env.initial.inputs['prior_ok.sqlite3'])
  assert.equal(r.format,2)
  assert.deepEqual(r.stats.cashSource,{match:2})
  assert.deepEqual(r.stats.bank,broken?{match:1,difference:1}:{match:2})
  assert.equal(r.clear,!broken)
  for(const [key,match] of Object.entries({je:4,tb:2,native:2,fx:4,voucher:2,originalOpening:2,replayedOpening:2})){
    assert.deepEqual(r.stats[key],{match},key)
  }
  // The preview lists only exceptions. Both movements are also verified in the workbook.
  assert.deepEqual(r.openings,[])
  assert.deepEqual(r.changes,[])
  assert.deepEqual(r.stats.previousJE,{match:1})
  assert.deepEqual(r.stats.movementBridge,{match:2})
  if(!broken)assert.equal(r.differences.length,0)
}

async function shadowBrowser(env,a,fmt){
  const {p,role}=a, box=p.locator('details.fh-shadow')
  await box.locator('summary').first().click()
  const fields=box.locator('input[type=date]'), files=box.locator('input[type=file]')
  const run=btn(box,'开始平行验证'), extract=btn(box,/核对底稿.*XLSX/)
  assert(await run.isDisabled())
  assert.equal(await fields.nth(0).inputValue(),start)
  assert.equal(await fields.nth(1).inputValue(),end)
  const file=f=>path.join(env.work,'inputs',f)
  await files.nth(0).setInputFiles(file('format'+fmt+'.sqlite3'))
  await files.nth(1).setInputFiles(file('prior.sqlite3'))
  await files.nth(2).setInputFiles(inputs.map(file))
  await run.click()
  await box.locator('[role=alert]').filter({hasText:'前期起日'}).waitFor()
  await fields.nth(3).fill(priorStart)
  const [http]=await Promise.all([response(p,'shadow_preview'),run.click()])
  assert.equal(http.status(),200,'parallel preview')
  const r=await http.json()
  verifySummary(r,fmt,env)
  const result=box.locator('.fh-result')
  await result.getByText(/仍有差异或缺项/).waitFor()
  const opening=result.locator('tr').filter({hasText:'Parallel Alpha'}).filter({hasText:'10.06'}).first()
  assert.deepEqual(await opening.locator('td').allTextContents(),['Parallel Alpha','100','10.06','10.10','10.10','0.04'])
  assert.match(await result.innerText(),new RegExp(r.hash.slice(0,14)))
  await result.getByText('主体和分录概况',{exact:true}).click()
  const book=result.locator('details').first().locator('tbody tr').first()
  assert.deepEqual(await book.locator('td').allTextContents(),['Parallel Alpha','2','4','2','0.23','0.23'])
  await result.getByText(/查看差异/).click()
  const differences=result.locator('details').filter({hasText:'查看差异'})
  assert.equal(await differences.locator('tbody tr').count(),3)
  await result.getByText(/前期凭证变化/).click()
  const transition=result.locator('details').filter({hasText:'前期凭证变化'}).locator('tbody tr')
  assert.deepEqual((await transition.locator('td').allTextContents()).slice(2),['PAR-1','0.06','PAR-1','0.10'])
  await screenshot(env,a,'parallel-fmt'+fmt,box)
  if(role==='prepare'){
    const before=a.downloads
    a.alterNext=true
    const [conflict]=await Promise.all([response(p,'shadow_book'),extract.click()])
    assert.equal(conflict.status(),409)
    assert(!a.alterNext)
    assert(!conflict.headers()['content-disposition'])
    await box.locator('[role=alert]').filter({hasText:/变化|重新核对/}).waitFor()
    assert.equal(a.downloads,before)
    await screenshot(env,a,'stale-reference',box)
    env.record.staleBrowser={status:409,downloads:a.downloads-before}
  }
  await download(env,a,extract,'shadow_book',role+'-parallel.xlsx',{kind:'shadow',format:fmt,signature:r.signature})
  await fields.nth(2).fill('2026-01-01')
  assert.equal(await extract.count(),0)
  assert.equal(await result.count(),0)
  await fields.nth(2).fill('')
  if(role==='review'){
    await files.nth(2).setInputFiles([file('TB_wrong.xlsx'),file(inputs[1])])
    const [bad]=await Promise.all([response(p,'shadow_preview'),run.click()])
    assert.equal(bad.status(),200)
    const wrong=await bad.json()
    assert.deepEqual(wrong.stats.tb,{difference:1,match:1})
    await result.getByText(/查看差异/).click()
    const ref=result.locator('tbody tr').filter({hasText:'R1 / Parallel TB / 3'})
    await ref.waitFor()
    assert.match(await ref.innerText(),/100/)
    await screenshot(env,a,'one-cent',box)
  }
  if(role==='prepare'){
    await files.nth(0).setInputFiles(file('supported.sqlite3'))
    await files.nth(1).setInputFiles(file('prior_ok.sqlite3'))
    const [positive]=await Promise.all([response(p,'shadow_preview'),run.click()])
    assert.equal(positive.status(),200)
    const verified=await positive.json()
    checkSupported(verified,env)
    await result.getByText(/本次对照相符/).waitFor()
    await screenshot(env,a,'supported',box)
    env.record.supported={clear:verified.clear,stats:verified.stats,signature:verified.signature}
    await download(env,a,extract,'shadow_book','prepare-supported.xlsx',
      {kind:'shadow',format:2,supported:true,signature:verified.signature})
  }
  await btn(box,'清空选择').click()
  assert.equal(await result.count(),0)
  assert.equal(await extract.count(),0)
  assert(await run.isDisabled())
  assert.deepEqual(await files.evaluateAll(xs=>xs.map(x=>x.files.length)),[0,0,0])
  await box.locator('summary').first().click()
  env.record.previews[role]={format:fmt,stats:r.stats,openings:r.openings,signature:r.signature,clear:r.clear}
  return r
}

async function nativeBrowser(env,a){
  const {p,role}=a, panel=p.locator('.native-books')
  const state=await a.api('native_trial',trial)
  assert.deepEqual(state.rows.map(x=>[x.code,x.opening,x.debit,x.credit,x.closing]),
    [['100',2010,20,3,2027],['300',-2010,3,20,-2027]])
  assert.deepEqual(state.entries.map(x=>x.balance),[2030,-2030,2027,-2027])
  assert.equal(state.revision,7)
  assert.equal(state.ledger,'JE0092')
  assert.equal(state.balanced,true)
  assert.equal(state.canExport,role!=='read')
  assert(!JSON.stringify(state).includes('Parallel Alpha'))
  if(role==='read'){
    assert(!/QA_LIVE_|"memo"|"source"|"reason"/.test(JSON.stringify(state)))
    assert(!/QA_LIVE_/.test(JSON.stringify(await a.api('je_overview'))))
    assert.equal(await p.locator('.je-head a').count(),0)
  }else{
    assert(JSON.stringify(state).includes('QA_LIVE_MEMO'))
    await download(env,a,btn(panel,/导出完整账簿/),'native_excel',role+'-native.xlsx',{kind:'native'})
  }
  await btn(panel,'100').click()
  const table=panel.locator('.nb-scroll')
  assert.equal(await table.locator('tbody tr').count(),2)
  assert.match(await table.innerText(),/LIVE-A-2/)
  assert.match(await table.innerText(),/20\.30/)
  await table.locator('summary').first().click()
  assert.equal((await table.innerText()).includes('QA_LIVE_MEMO'),role!=='read')
  await btn(panel,/原币发生/).click()
  assert.match(await table.innerText(),/HKD/)
  assert.match(await table.innerText(),/1\.56/)
  await btn(panel,/期前明细/).click()
  assert.match(await table.innerText(),/LIVE-A-1/)
  assert.doesNotMatch(await table.innerText(),/LIVE-A-2/)
  await panel.locator('[name=start]').fill('2026-02-28')
  assert.equal(await btn(panel,/导出完整账簿/).count(),0)
  await btn(panel,'查询').click()
  await panel.locator('.nb-summary').waitFor()
  assert.match(await table.innerText(),/20\.30/)
  assert.match(await table.innerText(),/20\.27/)
  if(role==='prepare'){
    // A draft rate belongs to the preparer's current entity. Do not submit it.
    const firstRow=p.locator('.je-scroll tbody tr input[type=checkbox]').first()
    await firstRow.check()
    await p.locator('.je-batch input[inputmode=decimal]').first().fill('7.777')
  }
  await panel.locator('select[name=book_id]').selectOption('B')
  await panel.locator('.nb-summary').waitFor()
  assert.match(await table.innerText(),/35\.27/)
  assert.doesNotMatch(await table.innerText(),/20\.27/)
  assert.equal(await p.locator('.je-filter select').first().inputValue(),'B')
  if(role==='prepare'){
    await p.locator('.je-scroll tbody tr input[type=checkbox]').first().check()
    assert.equal(await p.locator('.je-batch input[inputmode=decimal]').first().inputValue(),'')
    await p.locator('.je-scroll tbody tr input[type=checkbox]').first().uncheck()
    env.record.rateReset=true
  }
  await screenshot(env,a,'native-B',panel)
  if(role==='review'){
    await p.locator('button.locale').first().click()
    await p.locator('html[lang=en]').waitFor()
    await panel.getByText(/Trial balance/).first().waitFor()
    await p.getByText('Historical comparison',{exact:true}).waitFor()
    await screenshot(env,a,'english',p.locator('.je-desk').filter({has:panel}))
  }
  env.record.native.push(role)
}
async function parallelAPI(env,a,fmt,uiPreview){
  const good=payload(env.work,fmt), other=payload(env.work,3-fmt)
  const r=await a.api('shadow_preview',good)
  verifySummary(r,fmt,env)
  if(uiPreview)assert.equal(r.signature,uiPreview.signature)
  const next=await a.api('shadow_preview',other)
  verifySummary(next,3-fmt,env)
  assert.deepEqual(next.stats,r.stats)
  assert.notEqual(next.signature,r.signature)
  const changed=await a.api('shadow_preview',{...good,references:stubFiles(env.work,['TB_wrong.xlsx',inputs[1]])})
  assert.equal(changed.clear,false)
  assert.deepEqual(changed.stats.tb,{match:1,difference:1})
  assert(changed.differences.some(x=>x.kind==='tb'&&x.key==='100'&&x.location==='R1 / Parallel TB / 3'))
  const rejected=async (changes,expected=409)=>{
    const err=await a.api('shadow_book',{...good,signature:r.signature,...changes},expected)
    assert(err.error)
    if(expected===409)assert.match(err.error,/Inputs changed|已变化/)
  }
  await rejected({references:stubFiles(env.work,['TB_wrong.xlsx',inputs[1]])})
  await rejected({signature:'0'.repeat(64)})
  await rejected({copy:other.copy})
  await rejected({soiStart:priorStart})
  if(a.role==='prepare'){
    const full={...good,copy:encoded(env.work,'supported.sqlite3'),prior:encoded(env.work,'prior_ok.sqlite3')}
    const verified=await a.api('shadow_preview',full)
    checkSupported(verified,env)
    if(env.record.supported)assert.equal(verified.signature,env.record.supported.signature)
    const altered={...full,copy:encoded(env.work,'bank_wrong.sqlite3')}
    const bank=await a.api('shadow_preview',altered)
    checkSupported(bank,env,true)
    assert.deepEqual(bank.differences.map(d=>d.kind),['bank'])
    assert.match(bank.differences[0].note,/HKD.*Δ 1$/)
    assert.notEqual(verified.signature,bank.signature)
    await rejected({...altered,signature:verified.signature})
    env.record.bankMismatch={clear:bank.clear,stats:bank.stats,differences:bank.differences,staleStatus:409}
    const missing=await a.api('shadow_preview',{...good,references:[],prior:''})
    assert.deepEqual(missing.stats.je,{gap:4})
    assert.deepEqual(missing.stats.tb,{gap:2})
    assert.equal(missing.clear,false)
    const noAnchor=await a.api('shadow_preview',{...good,copy:encoded(env.work,'missing.sqlite3')})
    assert.equal(noAnchor.clear,false)
    assert(noAnchor.stats.engine.gap&&noAnchor.stats.tb.gap)
    const mismatch=await a.api('shadow_preview',{...good,references:stubFiles(env.work,[inputs[0],'JE_wrong.xlsx'])})
    assert.deepEqual(mismatch.stats.je,{match:3,difference:2})
    assert.deepEqual(mismatch.stats.fx,{match:3,difference:1})
    assert.equal(mismatch.clear,false)
    env.record.negativeStats={noReferences:missing.stats,missingOpening:noAnchor.stats,
      oneCentJE:mismatch.stats,oneCentTB:changed.stats}
    for(const changes of [
      {prior:good.copy},{references:[good.references[0],good.references[0]]},
      {references:stubFiles(env.work,['TB_period.xlsx',inputs[1]])},
      {copy:fileBytes(env.work,'format1.sqlite3').subarray(0,-512).toString('base64')},
      {start:'2026-02-29'},{priorStart:'2026-02-01'},{soiStart:'2026-03-01'}
    ])await a.api('shadow_preview',{...good,...changes},422)
    await a.api('shadow_preview',{...good,fund:'AUDIT-G'},403)
    await a.api('native_trial',{...trial,fund:'AUDIT-G'},403)
    await a.api('native_trial',{...trial,book_id:'P'},404)
    await a.api('native_excel',{...trial,revision:6},409)
  }else{
    const cross=await a.api('shadow_preview',{...good,fund:'AUDIT-G'})
    assert.notEqual(cross.signature,r.signature)
    await rejected({fund:'AUDIT-G'})
  }
  return r
}
async function forbidden(env,a,r){
  const body=payload(env.work,1)
  await a.api('shadow_preview',body,403)
  await a.api('shadow_book',{...body,signature:r.signature},403)
  if(a.role!=='read')await a.api('native_trial',trial,403)
  await a.api('native_excel',{...trial,revision:7},403)
  assert.equal(a.downloads,0)
  env.record.denied.push(a.role)
}


async function auditRun(version){
  const work=fs.mkdtempSync(path.join(qa,'run-'))
  const report=path.join(work,'audit.json')
  const record={outcome:'RUNNING',run:path.basename(work),started:new Date().toISOString(),
    target:root===repo?'workspace':'extracted',build:version,api:[],browserErrors:[],external:0,
    screens:[],previews:{},downloads:[],native:[],denied:[],steps:[],failures:[]}
  const env={record,work,expected:[]}
  const save=()=>fs.writeFileSync(report,JSON.stringify(record,null,2))
  process.env.TEMP=process.env.TMP=process.env.TMPDIR=work
  let server,browser
  const actors={}
  const step=async (name,task)=>{
    console.log('RUN',name)
    const t=Date.now()
    try{
      const out=await task()
      record.steps.push({name,ms:Date.now()-t})
      console.log('OK ',name)
      return out
    }catch(e){
      const error=safeError(e)
      record.failures.push({name,error})
      console.error('FAIL',name,error)
      const role=name.split(' ')[0]
      if(actors[role]&&!name.endsWith('login'))await actors[role].p.screenshot({
        path:path.join(work,'failure-'+role+'.png'),animations:'disabled',timeout:3000}).catch(()=>{})
    }finally{save()}
  }
  console.log('Evidence:',path.relative(repo,work))
  try{
    const passwords=Object.fromEntries(roles.map(k=>[k,randomBytes(22).toString('hex')]))
    env.seed=python(work,'create',passwords)
    env.initial=python(work,'fingerprint')
    record.inputs=env.initial.inputs
    assert.equal(env.initial.state.je_versions[0],1)
    assert.equal(env.initial.state.postings[0],0)
    server=await launch(work)
    env.origin=server.origin
    const rt=runtime()
    record.playwright=rt.version
    browser=await startBrowser(rt.chromium,work)
    env.browser=browser
    record.chromium=browser.version()
    for(const role of roles){
      actors[role]=await step(role+' login',()=>login(env,role,passwords[role]))
      delete passwords[role]
      if(actors[role])await step(role+' navigation',()=>enterLedger(env,actors[role]))
    }
    const before=python(work,'fingerprint')
    assert.deepEqual(before.state,env.initial.state,'State changed while signing in or entering the ledger')
    assert.equal(before.sessions,roles.length)
    assert.deepEqual(before.audit.slice(env.initial.audit.length),roles.map(role=>['QA-'+role,'登录','','']))
    record.logins=before.sessions
    let first
    for(const role of ['prepare','review']){
      const a=actors[role],fmt=role==='prepare'?1:2
      const ui=await step(role+' parallel UI',()=>shadowBrowser(env,a,fmt))
      const snapshot=python(work,'fingerprint')
      await step(role+' parallel API',async()=>{
        const result=await parallelAPI(env,a,fmt,ui)
        if(role==='prepare')first=result
      })
      await step(role+' preview and rejected downloads unchanged',()=>{
        const after=python(work,'fingerprint')
        assert.deepEqual(after,snapshot)
        assert.deepEqual(after.state,before.state)
      })
      await step(role+' native UI and API',()=>nativeBrowser(env,a))
      assert.equal(a.downloads,env.expected.filter(x=>x[0]==='QA-'+role).length)
    }
    if(!first)first=await actors.prepare.api('shadow_preview',payload(work,1))
    for(const role of ['read','ir','admin']){
      await step(role+' forbidden routes',()=>forbidden(env,actors[role],first))
      if(role==='read')await step(role+' native UI and API',()=>nativeBrowser(env,actors[role]))
    }
    await step('business state, evidence hashes and exact audit delta',()=>{
      const after=python(work,'fingerprint')
      record.storage={tables:Object.keys(after.state).length,unchanged:JSON.stringify(after.state)===JSON.stringify(before.state),
        changedTables:Object.keys(after.state).filter(t=>JSON.stringify(after.state[t])!==JSON.stringify(before.state[t])),
        inputsUnchanged:JSON.stringify(after.inputs)===JSON.stringify(before.inputs),
        tableDigests:after.state,auditDelta:after.audit.slice(before.audit.length),sessions:after.sessions}
      assert.deepEqual(after.state,before.state)
      assert.deepEqual(after.inputs,before.inputs)
      assert.equal(after.sessions,before.sessions)
      assert.deepEqual(after.audit,[...before.audit,...env.expected])
      assert.equal(env.expected.length,5)
      assert.equal(record.external,0)
      assert.deepEqual(record.browserErrors,[])
      assert.equal(record.downloads.length,5)
      assert.equal(record.denied.length,3)
      assert.equal(record.native.length,3)
      assert(server.child.exitCode===null&&!server.child.signalCode)
      assert(!server.errors().trim(),server.errors().slice(-200))
    })
  }catch(e){
    record.failures.push({name:'application',error:safeError(e)})
    console.error(safeError(e))
  }finally{
    if(browser)await browser.close().catch(()=>record.failures.push({name:'browser cleanup'}))
    await closeService(server)
    record.finished=new Date().toISOString()
    const latest=signature()
    record.changedBuildFiles=Object.keys(latest).filter(k=>latest[k]!==version[k])
    record.outcome=record.changedBuildFiles.length?'BUILD_CHANGED':record.failures.length?'FAIL':'PASS'
    save()
  }
  return record
}

async function main(){
  assert(fs.existsSync(host)&&fs.existsSync(path.join(root,'app','launch.py')),'Supply a FundHarbor program root including runtime and app')
  fs.mkdirSync(qa,{recursive:true})
  assert.equal(fs.realpathSync(qa),qa,'Require an isolated in-repository QA directory')
  let last
  for(let i=0;i<3;i++){
    const pinsBefore=signature()
    last=await auditRun(pinsBefore)
    const retry=last.changedBuildFiles.length||last.failures.some(x=>/JE integrity|JE 组件校验|重放失败|JE replay|Invalid JE runtime|JE module changed|指纹不符/i.test(x.error))
    if(!retry||i===2)break
    console.log('Build or 0092 fingerprint changed. Retrying in a new synthetic workspace.')
    await delay(2500)
  }
  console.log(JSON.stringify({outcome:last.outcome,run:last.run,steps:last.steps.length,api:last.api.length,
    files:last.downloads.length,tables:last.storage?.tables,failures:last.failures.length}))
  if(last.outcome!=='PASS')process.exitCode=1
}
main().catch(e=>{console.error(safeError(e));process.exitCode=1})
