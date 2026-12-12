// D07 — node tests/batch_ui07.cjs [unpacked FundHarbor directory]
// One browser and tab. All changes go through the sample UI. No system clipboard.
'use strict'
const fs = require('node:fs')
const path = require('node:path')
const assert = require('node:assert/strict')
const {createHash} = require('node:crypto')
const {spawn, spawnSync} = require('node:child_process')
const {createInterface} = require('node:readline')
const {once} = require('node:events')
const repo = path.resolve(__dirname, '..')
const root = path.resolve(process.argv[2] || repo)
const python = path.join(root, 'runtime/python.exe')
const qa = path.join(repo, '.qa/batch-ui7')
fs.mkdirSync(qa, {recursive:true})
const dir = fs.mkdtempSync(path.join(qa, 'run-'))
const out = name => path.join(dir, name)
Object.assign(process.env, {TMPDIR:dir, TEMP:dir, TMP:dir, PYTHONDONTWRITEBYTECODE:'1', PYTHONUTF8:'1'})
const {chromium} = require('playwright')
const sha = data => createHash('sha256').update(data).digest('hex')
const report = {root, started:new Date().toISOString(), checks:[], failures:[], screens:[], pdf:[], archives:[], blocked:[], http:[]}
const desktop = {width:1440,height:900}, narrow = {width:390,height:844}
let server, browser, page, origin, section, plan, dialog, phase = '启动', en = false
const t = (zh,eng) => en ? eng : zh
const ok = (name, detail) => report.checks.push({name,detail})
function fail(reason) {
  const message = String(reason).replace(/https?:\/\/\S+/g,'[URL]').split('\n').slice(0,5).join('\n')
  report.failures.push({phase,message})
  console.error(phase, message)
}
const button = (el, name) => el.getByRole('button',{name,exact:true})
const click = (el,zh,eng) => button(el,t(zh,eng)).click()
const count = op => report.http.filter(x=>x.op===op).length
const ready = () => section.locator('fieldset:not([disabled])').waitFor()
const addressesOK = rows => rows.every(r => [r.address,...r.cc,...r.bcc].every(v=>/^[a-z0-9.+_-]+@[a-z0-9.-]+\.invalid$/i.test(v)))
const permitted = new Set(['training','state','session','batch_jobs','batch_plan','batch_start','batch_step','sign','artifact','mail_plan','mail_zip'])
const steps = new Map()
let pauseNext, serverError = false
async function guard(route) {
  const req = route.request(), url = new URL(req.url()), op = url.pathname.slice(5)
  const deny = label => {report.blocked.push(label); return route.abort('blockedbyclient')}
  if (url.origin!==origin) return deny('非本应用来源')
  if (req.method()==='GET' && ['/', '/ui.js','/ui.css','/api/status'].includes(url.pathname)) return route.continue()
  if (req.method()!=='POST' || !url.pathname.startsWith('/api/') || !permitted.has(op)) return deny('未授权接口')
  const data = req.postDataJSON()
  if (op==='batch_start'||op==='batch_plan') {
    if (data.engine!=='local' || data.template || !addressesOK(data.contacts)) return deny('排版或地址越界')
  }
  if (op==='artifact' && data.format!=='pdf') return deny('非 PDF 下载')
  if (op==='batch_step' && pauseNext) {
    // Hold the actual first request until the user has clicked Pause. No synthetic response.
    const wait = pauseNext
    pauseNext = null
    await wait
  }
  return route.continue()
}
async function start() {
  report.uiSha256 = sha(fs.readFileSync(path.join(root,'app/static/ui.js')))
  server = spawn(python,['-B','app/server.py','--headless','--demo','--data',out('sample')],{cwd:root,windowsHide:true})
  server.stderr.on('data',()=>{serverError=true})
  const url = await new Promise((resolve,reject)=>{
    const timer = setTimeout(()=>reject(Error('样例启动超时')),30000)
    const lines = createInterface({input:server.stdout})
    server.once('error',reject)
    server.once('exit',()=>reject(Error('样例提前退出')))
    lines.once('line',s=>{clearTimeout(timer);resolve(new URL(s.trim()))})
  })
  assert.equal(url.protocol,'http:'); assert.equal(url.hostname,'127.0.0.1'); assert(url.port)
  origin = url.origin
  browser = await chromium.launch({headless:true,channel:'chrome',downloadsPath:dir,
    args:['--disable-background-networking','--disable-sync','--no-proxy-server','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']})
  const context = await browser.newContext({viewport:desktop,acceptDownloads:true,serviceWorkers:'block',reducedMotion:'reduce'})
  await context.route('**/*',guard)
  await context.routeWebSocket(/.*/,ws=>{report.blocked.push('WebSocket');return ws.close()})
  page = await context.newPage()
  page.setDefaultTimeout(9000)
  page.on('pageerror',e=>fail('页面错误 '+e.name))
  page.on('popup',p=>{fail('意外新窗口');void p.close()})
  page.on('response',res=>{
    const u = new URL(res.url())
    if (!u.pathname.startsWith('/api/')) return
    const op = u.pathname.slice(5), status = res.status()
    report.http.push({op,status})
    // A fresh sample probes the session before the profile chooser is mounted.
    if (op==='state' && status===401 && count('state')===1 && !count('training')) {
      ok('首次登录前匿名访问 state 被拒绝',401)
      return
    }
    if (status>=400 && !(op==='batch_plan'&&status===422)) fail(op+' HTTP '+status)
  })
  section = page.locator('section.delivery')
  plan = section.locator('form.je-batch')
  dialog = page.locator('[role=dialog].stage')
  const [status] = await Promise.all([response('status'), page.goto(url.href)])
  assert.equal((await status.json()).demo,true)
  await page.locator('.ids button').first().waitFor()
  assert.deepEqual(report.http.filter(r=>r.op==='state'),[{op:'state',status:401}])
}
const response = op => page.waitForResponse(r=>r.url()===origin+'/api/'+op,{timeout:25000})
async function action(op, fn, expected=200) {
  const [r] = await Promise.all([response(op),fn()])
  assert.equal(r.status(),expected,op+' HTTP '+r.status())
  return r.json()
}
async function screenshot(name, el=section) {
  await el.scrollIntoViewIfNeeded()
  const size = await el.evaluate(e=>({viewport:innerWidth,document:document.documentElement.scrollWidth,
    box:e.clientWidth,content:e.scrollWidth}))
  if (size.document>size.viewport || size.content>size.box+1) fail(name+' 横向溢出 '+JSON.stringify(size))
  await el.screenshot({path:out(name+'.png'),animations:'disabled'})
  report.screens.push({name,...size})
}
async function language(english) {
  if(en!==english) await click(page.locator('.tools'),'Switch to English','切换到中文')
  en = english
  await page.locator(english?'html[lang=en]':'html[lang=zh-CN]').waitFor({state:'attached'})
}
const people = {prepare:['经办01','Maker 01','批量制稿','Batch preparation'],review:['复核02','Reviewer 02','批量制稿进度','Preparation batches'],ir:['分发03','Delivery 03','批量分发','Batch delivery']}
const users = new Map()
async function as(role,first=false) {
  phase = '切换身份 '+role
  const [zh,name,title,heading] = people[role]
  if(!first) await click(page.locator('.tools'),'换身份','Switch profile')
  const [login] = await Promise.all([response('training'),page.locator('.ids button').filter({hasText:t(zh,name)}).click()])
  const actor = (await login.json()).id
  assert(actor)
  if(users.has(role)) assert.equal(users.get(role),actor)
  users.set(role,actor); assert.equal(new Set(users.values()).size,users.size)
  await page.locator('[role=dialog]').waitFor({state:'detached'})
  await page.locator('.fundline .kicker').filter({hasText:t(zh,name)}).waitFor()
  if(first) await page.locator('.fundline select').selectOption({label:'Harbor I'})
  await page.getByRole('heading',{name:'Harbor I',exact:true,level:1}).waitFor()
  await click(page.locator('nav'),'报告与分发','Reports & delivery')
  await click(section,title,heading)
  await ready()
  assert.equal(await page.locator('.fundline option:checked').innerText(),'Harbor I')
  if(role==='prepare'){
    assert.equal(await section.locator('select[name=engine]').inputValue(),'local')
    assert.match(await section.locator('.je-filter select').first().locator('option:checked').innerText(),/^CC-01 · 2025-Q1$/)
    assert.equal(await section.locator('.je-filter select').nth(1).inputValue(),'')
  } else assert.equal(await section.locator('[name=engine]').count(),0)
  ok('Harbor I · '+t(zh,name),t(title,heading))
}

const fixtures = [['A','Atlas LP','6,000,000.00'],['B','Beacon LP','3,800,000.00'],['GP','Harbor GP','200,000.00']]
const subject = '缴款通知 / Capital call · {{FUND}} · {{NUMBER}} · {{CODE}}'
const body = '致 {{NAME}} / Dear {{NAME}}\n{{FUND}} · {{NUMBER}} · {{CODE}}\n应缴 / Amount due CNY {{TOTAL}}\n请核对附件 / Please check the attached PDF.'
function household(index,rev=1) {
  const [code,name,total] = fixtures[index], prefix = code.toLowerCase()+rev
  const fields = {CODE:code, NAME:name, TOTAL:total, FUND:'Harbor I', NUMBER:'CC-01'}
  const fill = s => s.replace(/\{\{(\w+)\}\}/g,(_,k)=>fields[k])
  return {code,name,total,rev,address:prefix+'@to.invalid',cc:[prefix+'@copy.invalid',prefix+'@ops.invalid'],
    bcc:[prefix+'@audit.invalid'],group:index===2?'GP':'LP',subject:fill(subject),body:fill(body),style:rev===1?'plain':'letter'}
}
const first = fixtures.map((_,i)=>household(i)), revised = [household(1,2),household(2,2)]
const rowValues = r => [r.code,r.address,r.cc.join(','),r.bcc.join(','),r.group]
const tabRows = rows => rows.map(r=>rowValues(r).join('\t')).join('\n')
const csvRows = rows => rows.map(r=>rowValues(r).map(v=>v.includes(',')?'"'+v+'"':v).join(',')).join('\n')
const field = (code,key) => section.locator('input[aria-label="'+code+' '+key+'"]')
async function grid() {
  return section.locator('tbody tr').evaluateAll(rows=>rows.map(tr=>[tr.querySelector('b').textContent,
    ...Array.from(tr.querySelectorAll('input'),el=>el.value)]).sort((a,b)=>a[0].localeCompare(b[0])))
}
async function paste(text) {
  const area = section.locator('details textarea:not([name])')
  if(!await area.isVisible()) await section.locator('form details summary').first().click()
  await area.fill('')
  // Chromium does not insert the data of an untrusted paste event by default.
  await area.evaluate((el,text)=>{
    const data = new DataTransfer()
    data.setData('text/plain',text)
    el.focus()
    if(el.dispatchEvent(new ClipboardEvent('paste',{clipboardData:data,bubbles:true,cancelable:true})))
      document.execCommand('insertText',false,text)
  },text)
  assert.equal(await area.inputValue(),text)
  await click(section,'按合同匹配','Match agreements')
}
async function checkPaste() {
  phase = '地址匹配'
  const blank = await grid(), alert = section.getByRole('alert')
  assert.deepEqual(blank,first.map(r=>[r.code,'','','','']))
  for(const code of ['Z','A']) {
    await paste(tabRows([first[0],{...first[1],code}]))
    await alert.filter({hasText:'· '+code}).waitFor()
    assert.deepEqual(await grid(),blank)
    ok('整批拒绝，未部分填入',code==='A'?'重复合同':'未知合同')
  }
  phase = 'CSV'
  const simple = first.map(r=>({...r,cc:r.cc.slice(0,1)}))
  const rejected = []
  for(const [kind,rows] of [['simple',simple],['quoted',first]]) {
    const before = await grid()
    await paste(csvRows([rows[1],rows[2],rows[0]]))
    if(await alert.isVisible()) {
      await screenshot('zh-csv-'+kind+'-rejected')
      rejected.push(kind+' '+await alert.innerText())
      assert.deepEqual(await grid(),before)
    } else {
      try {assert.deepEqual(await grid(),rows.map(rowValues));ok('CSV 三户 '+kind)}
      catch(e){fail(e.message)}
    }
  }
  if(rejected.length) fail('CSV 合同匹配失败，'+rejected.join(' / '))
  phase = 'TSV 与不合格地址'
  await paste(tabRows([first[2],first[0],first[1]]))
  assert.deepEqual(await grid(),first.map(rowValues))
  assert.equal(await alert.count(),0)
  await section.locator('form details summary').first().click()
  ok('TSV 乱序匹配 A、B、GP，逐列核对 To、Cc、Bcc、组名')
  for(const [code,key,value,reason] of [
    ['B','address',first[0].address,/授权依据/],
    ['A','bcc',first[0].address,/地址重复/],
    ['GP','cc','bad..copy@qa.invalid',/有效邮箱/]
  ]) {
    const input = field(code,key), original = await input.inputValue()
    await input.fill(value)
    const err = await action('batch_plan',()=>click(section,'预览批量制稿','Preview batch'),422)
    assert.match(err.error,reason)
    await alert.filter({hasText:reason}).waitFor()
    assert.equal(await plan.count(),0); assert.equal(count('batch_start'),0)
    ok('预览拒绝',err.error)
    await input.fill(original)
  }
}
async function setRows(rows) {
  for(const {code} of first) if(!rows.some(r=>r.code===code)) await field(code,'address').fill('')
  await paste(tabRows(rows.toReversed()))
  await section.locator('form details summary').first().click()
  assert.deepEqual((await grid()).filter(v=>v[1]),rows.map(rowValues))
}
async function preview(rows,name) {
  phase = name+' 预览制稿'
  const details = section.locator('details').filter({has:page.locator('[name=subject]')})
  if(!await details.locator('[name=subject]').isVisible()) await details.locator('summary').click()
  await details.locator('[name=subject]').fill(subject)
  await details.locator('[name=body]').fill(body)
  await details.locator('summary').click()
  await section.locator('[name=style]').selectOption(rows[0].style)
  const data = await action('batch_plan',()=>click(section,'预览批量制稿','Preview batch'))
  assert.equal(data.total,rows.length)
  await plan.locator('h3').filter({hasText:t('逐户清单','Recipient list')+' · '+rows.length}).waitFor()
  assert.equal(await plan.locator('.mail-preview').count(),rows.length)
  const ordered = data.rows.map(v=>rows.find(r=>r.code===v.code))
  assert.equal(new Set(ordered).size,rows.length)
  for(const [i,r] of ordered.entries()) {
    const v = data.rows[i]
    for(const k of ['code','address','name','cc','bcc','group']) assert.deepEqual(v[k],r[k])
    assert.equal(v.number,'CC-01')
    assert.equal(v.total,Number(r.total.replaceAll(',',''))*100)
    assert.equal(v.previous,r.rev===1?null:first.find(x=>x.code===r.code).id)
    const text = await plan.locator('.mail-preview').nth(i).innerText()
    for(const s of [r.name,r.address,...r.cc,...r.bcc,r.group,r.total]) assert(text.includes(s),s)
  }
  const initial = count('batch_start')
  await click(plan,'确认逐户制稿','Prepare documents')
  assert(await plan.locator('input:invalid').count()===1 && count('batch_start')===initial)
  await screenshot(name+'-preview')
  ok('核对分户、金额、上版文件，未确认不可制稿',ordered.map(r=>r.code))
  return ordered
}
async function prepare(rows, pause=false) {
  phase = '逐户制稿 '+rows.map(r=>r.code).join(',')
  await plan.getByRole('checkbox').check()
  let release
  if(pause) pauseNext = new Promise(resolve=>{release=resolve})
  const deliveries = []
  const collect = r => {if (r.url()===origin+'/api/batch_step') deliveries.push(r)}
  page.on('response',collect)
  let job
  try {
    job = await action('batch_start',()=>click(plan,'确认逐户制稿','Prepare documents'))
    if(pause) {
      await click(section,'本户完成后暂停','Pause after this row')
      release()
    }
    await section.locator('fieldset:not([disabled]) details[open] summary').filter({hasText:'CC-01'}).waitFor({timeout:30000})
    await ready()
  } finally {
    release?.();pauseNext=null
    page.off('response',collect)
  }
  assert.equal(job.total,rows.length)
  assert.equal(deliveries.length,pause?1:rows.length)
  for(const [i,res] of deliveries.entries()) {
    const step = await res.json(), input = res.request().postDataJSON()
    assert.equal(input.job,job.id); assert.equal(input.index,i);assert.equal(input.retry,false)
    assert.equal(step.status,'pending',step.error)
    assert.match(step.hash,/^[a-f0-9]{64}$/)
    Object.assign(rows[i],{id:step.packet,hash:step.hash})
    steps.set(step.packet,rows[i])
  }
  await section.locator('details[open] .mail-preview').filter({hasText:rows[0].address}).getByRole('button',{name:t('核对文件','Inspect file')}).waitFor()
  ok(pause?'暂停后只完成首户':'本地逐户制稿成功',deliveries.length)
  return job.id
}

// Use the tested package's Python runtime. Do not call application validators.
const inspect = String.raw`
import sys, json, zipfile, email.policy, email.parser, html, hashlib, re, pathlib
import pymupdf
p=json.load(sys.stdin)
sha=lambda b:hashlib.sha256(b).hexdigest()
read=lambda f:pathlib.Path(f).read_bytes()
def verify_pdf(row):
    content=read(row['file'])
    assert content.startswith(b'%PDF-') and sha(content)==row['hash']
    with pymupdf.open(stream=content,filetype='pdf') as pdf:
        text=''.join(''.join(page.get_text() for page in pdf).split())
        for value in ['HarborI','CC-01','2025-01-01',row['name'],row['total'],'投资关系'+row['code']+'批次版本']:
            assert value.replace(' ','') in text, (row['code'],value)
        assert '{{' not in text and '}}' not in text
        for other in p['others']:
            assert other.replace(' ','') not in text,other
        return dict(pages=len(pdf),size=len(content),sha256=sha(content))
def verify_zip():
    proofs=[]
    with zipfile.ZipFile(p['file']) as z:
        manifest=json.loads(z.read('manifest.json'))
        rows=manifest['rows']
        assert manifest['signature']==p['signature']
        assert len(rows)==manifest['total']==len(p['expected'])
        assert sorted(z.namelist())==sorted(['manifest.json']+[r['filename'] for r in rows])
        assert len(set(z.namelist()))==len(rows)+1 and z.testzip() is None
        assert sorted(r['id'] for r in rows)==sorted(r['id'] for r in p['expected'])
        for r in rows:
            exp=next(x for x in p['expected'] if x['id']==r['id'])
            for k in ('code','rev','name','address','cc','bcc','subject','body','group','hash'):
                assert r[k]==exp[k],(k,r['code'])
            assert r['number']=='CC-01' and not r['draft']
            assert r.get('style','plain')==exp['style']
            slug='FH-'+exp['id'][:10]+'-R'+str(exp['rev'])
            assert r['filename']==slug+'.eml'
            raw=z.read(r['filename'])
            assert sha(raw)==r['emlHash']
            msg=email.parser.BytesParser(policy=email.policy.default).parsebytes(raw)
            assert all(not part.defects for part in msg.walk())
            assert msg.get_all('X-Unsent')==['1'] and msg.get_all('Subject')==[exp['subject']]
            for key,wanted in [('To',[exp['address']]),('Cc',exp['cc']),('Bcc',exp['bcc'])]:
                assert len(msg.get_all(key,[]))==1
                assert [a.addr_spec for a in msg[key].addresses]==wanted
            assert not any(k.lower().startswith('resent-') for k in msg)
            leaf=[m.get_content_type() for m in msg.walk() if not m.is_multipart()]
            assert leaf==(['text/plain','text/html','application/pdf'] if exp['style']=='letter' else ['text/plain','application/pdf'])
            plain=msg.get_body(('plain',))
            assert plain.get_content_charset()=='utf-8'
            assert plain.get_content().replace('\r\n','\n')==exp['body']+'\n'
            if exp['style']=='letter':
                rich=msg.get_body(('html',))
                assert rich.get_content_charset()=='utf-8'
                actual=html.unescape(re.sub('<[^>]*>','',rich.get_content().replace('<br>','\n'))).strip()
                assert actual==exp['body']
            attachment,=msg.iter_attachments()
            assert attachment.get_content_type()=='application/pdf' and attachment.get_filename()==slug+'.pdf'
            data=attachment.get_payload(decode=True)
            assert data==read(exp['file']) and sha(data)==exp['hash']
            proofs.append(dict(code=r['code'],rev=r['rev'],to=r['address'],cc=r['cc'],bcc=r['bcc'],subject=r['subject'],
                               body=r['body'],style=exp['style'],pdfHash=sha(data),emlHash=sha(raw)))
    return proofs
print(json.dumps(verify_zip() if 'expected' in p else verify_pdf(p['row'])))
`
function verify(data) {
  const check = spawnSync(python,['-B','-X','utf8','-c',inspect],{cwd:dir,windowsHide:true,encoding:'utf8',input:JSON.stringify(data),timeout:20000})
  if(check.status!==0) throw Error('下载文件核验失败 '+(check.stderr||String(check.error)).slice(-400))
  return JSON.parse(check.stdout)
}
async function download(el,zh,eng,file) {
  const [value] = await Promise.all([page.waitForEvent('download'),click(el,zh,eng)])
  await value.saveAs(out(file))
  assert.equal(await value.failure(),null)
  const name = value.suggestedFilename()
  await value.delete() // discard only the browser's temporary copy after saveAs
  return name
}
function jobRow(r) {
  return section.locator('details .mail-preview').filter({hasText:r.address,has:page.locator('button').filter({hasText:t('核对文件','Inspect file')})})
}
async function review(r,approve=true) {
  phase = '独立复核 '+r.code+' R'+r.rev
  const container = jobRow(r).locator('..')
  await container.waitFor({state:'attached'})
  if(!await container.evaluate(el=>el.open)) await container.locator('summary').click()
  await click(jobRow(r),'核对文件','Inspect file')
  await dialog.waitFor()
  const text = await dialog.innerText()
  for (const v of [r.address,...r.cc,...r.bcc,r.subject,r.total,r.name+' · '+r.code,'CC-01 · 2025-Q1','R'+r.rev,
    t('本地重排','Local layout')]) assert(text.includes(v),v)
  assert.equal(await dialog.locator('.letter').textContent(),r.body)
  const accept = button(dialog,t('确认核准','Confirm approval')), box = dialog.getByRole('checkbox')
  assert(await accept.isDisabled() && await box.isDisabled())
  r.file = r.code+'-R'+r.rev+'.pdf'
  const got = await download(dialog,'下载 PDF','Download PDF',r.file)
  assert.equal(got,'FH-'+r.id.slice(0,10)+'-R'+r.rev+'.pdf')
  const evidence = verify({row:r,others:first.filter(x=>x.code!==r.code).flatMap(x=>[x.name,x.total])})
  report.pdf.push({file:r.file,code:r.code,amount:r.total,...evidence})
  await dialog.locator('fieldset:not([disabled])').waitFor()
  assert(await accept.isEnabled() && await box.isEnabled())
  if(approve) await box.check()
  else {
    await click(dialog,'退回','Return')
    await dialog.locator('input[name=note]').fill('D07 · Recheck GP routing')
  }
  await screenshot('review-'+r.code+'-R'+r.rev,dialog)
  const [res] = await Promise.all([response('sign'),approve?accept.click():click(dialog,'确认退回','Confirm return')])
  const req = res.request().postDataJSON()
  assert.equal(req.asUser,users.get('review')); assert.equal(req.id,r.id)
  assert.equal(req.hash,evidence.sha256);assert.equal(req.accept,approve)
  assert.equal((await res.json()).status,approve?'approved':'returned')
  await dialog.waitFor({state:'detached'})
  await jobRow(r).filter({hasText:approve?t('已核准','Approved'):t('已退回','Returned')}).waitFor()
  ok(phase,approve?'下载并核准':'下载后退回')
}
async function staleJob(job,stale) {
  phase = '原批次恢复与重试'
  const previous = section.locator('fieldset > details').filter({hasText:stale.address}).filter({hasText:'1/2'})
  assert.equal(await previous.count(),1)
  if(!await previous.evaluate(el=>el.open)) await previous.locator('summary').click()
  const failedRow = previous.locator('.mail-preview').filter({hasText:stale.address})
  for(const retry of [false,true]) {
    const [res] = await Promise.all([response('batch_step'),retry?click(failedRow,'重试该户','Retry row'):click(previous,'继续未完成项','Resume remaining')])
    const data = res.request().postDataJSON(), result = await res.json()
    assert.equal(data.job,job);assert.equal(data.index,1);assert.equal(data.retry,retry)
    assert.equal(result.status,'failed')
    assert.match(result.error,/当前文件已有新版本|Stale document|版本已更新/i)
    assert(!result.packet)
    await ready()
    await failedRow.filter({hasText:'Failed'}).waitFor()
    ok(retry?'只重试过期行，未覆盖新稿':'旧任务恢复拒绝过期行',result.error)
  }
  await screenshot('en-stale-retry')
}

const group = () => section.locator('.je-filter select')
const selected = () => section.locator('fieldset > .je-scroll .tick')
async function checkList(rows) {
  const labels = await selected().allInnerTexts()
  assert.equal(labels.length,rows.length)
  for(const r of rows) assert(labels.some(s=>s.includes('CC-01 · '+r.code)&&s.includes(r.address)&&s.includes('R'+r.rev)),r.code)
  assert.equal(await section.locator('input:checked').count(),0)
  assert.equal(await plan.count(),0)
  assert(await button(section,t('核对分发清单','Review delivery list')).isDisabled())
}
async function planDelivery(rows) {
  await checkList(rows)
  await section.locator('fieldset > label.tick input').check()
  assert.equal(await selected().locator('input:checked').count(),rows.length)
  const data = await action('mail_plan',()=>click(section,'核对分发清单','Review delivery list'))
  assert.equal(data.total,rows.length)
  assert.deepEqual(data.rows.map(r=>r.id).sort(),rows.map(r=>r.id).sort())
  await plan.locator('h3').filter({hasText:t('逐户清单','Recipient list')+' · '+rows.length}).waitFor()
  assert.deepEqual(await plan.locator('select option').evaluateAll(opts=>opts.map(o=>o.value)),['zip'])
  assert.equal(await plan.locator('select').inputValue(),'zip')
  assert.equal(await plan.locator('.mail-preview').count(),rows.length)
  for(const r of rows) {
    const row = plan.locator('.mail-preview').filter({hasText:r.address})
    const text = await row.innerText()
    for(const v of [r.name,...r.cc,...r.bcc,r.hash,r.subject]) assert(text.includes(v),v)
    assert.equal(await row.locator('.letter').textContent(),r.body)
  }
  return data.signature
}
async function archive(name,rows,switchToEnglish=false) {
  phase = name+' EML'
  const signature = await planDelivery(rows)
  const before = count('mail_zip')
  await click(plan,'导出 EML 压缩包','Download EML archive')
  assert.equal(await plan.locator('input:invalid').count(),1);assert.equal(before,count('mail_zip'))
  await plan.getByRole('checkbox').check()
  await screenshot(name+'-delivery')
  const file = name+'.zip'
  const expectedToast = t('已导出逐户邮件及核对清单','Exported drafts and manifest')
  const [got] = await Promise.all([
    download(plan,'导出 EML 压缩包','Download EML archive',file),
    page.locator('.toast').filter({hasText:expectedToast}).waitFor()
  ])
  assert.equal(got,'FundHarbor-'+signature.slice(0,12)+'.zip')
  if(switchToEnglish) {
    await language(true)
    await button(section,'Download EML archive').waitFor()
    const messages = await page.locator('.toast').allInnerTexts()
    if(messages.some(text=>text.includes(expectedToast))) {
      await page.screenshot({path:out('en-after-zh-export.png'),animations:'disabled'})
      fail('中文导出后立即切换英文，成功提示仍显示“'+expectedToast+'”')
    } else ok('切换英文后无遗留中文导出提示')
  }
  const proofs = verify({file,signature,expected:rows})
  report.archives.push({file,sha256:sha(fs.readFileSync(out(file))),proofs})
  ok(phase+' 清单、To/Cc/Bcc、主题、正文、唯一 PDF 与独立下载原件逐字节相符',proofs.length)
}
async function main() {
  await start()
  await as('prepare',true)
  await checkPaste()
  const initial = await preview(first,'zh-desktop')
  await language(true)
  await page.setViewportSize(narrow)
  assert.deepEqual(await grid(),first.map(rowValues))
  await screenshot('en-narrow-prepare')
  await language(false)
  await page.setViewportSize(desktop)
  await prepare(initial)
  assert.equal(steps.size,3)
  await click(jobRow(first[0]),'核对文件','Inspect file')
  await dialog.waitFor()
  assert.equal(await button(dialog,'确认核准').count(),0)
  await click(dialog,'关闭','Close')
  await dialog.waitFor({state:'detached'})
  ok('经办不能自批')
  await language(true)
  await as('review')
  for(const r of first) await review(r,r.code!=='GP')
  await as('ir')
  await archive('en-approved-lp',first.slice(0,2))
  ok('分发岗看不到退回 GP')
  await as('prepare')
  await setRows(revised)
  const ordered = await preview(revised,'en-revision')
  const job = await prepare(ordered,true)
  const stale = ordered[1]
  await setRows([stale])
  await prepare(await preview([stale],'en-single'))
  await staleJob(job,stale)
  assert.equal(steps.size,5)
  await as('ir')
  await checkList([first[0]])
  await screenshot('en-only-current')
  ok('旧核准 B、退回 GP 与两份新待核准件均未列出')
  await language(false)
  await page.setViewportSize(narrow)
  await as('review')
  for (const r of revised) await review(r)
  await as('ir')
  const current = [first[0],...revised], lp = current.slice(0,2)
  phase = '分组筛选'
  await checkList(current)
  await group().selectOption('GP')
  await planDelivery([revised[1]])
  await group().selectOption('LP')
  await checkList(lp)
  ok('由 GP 切换到 LP 后清空旧勾选与预览')
  await archive('zh-narrow-lp',lp,true)
  await group().selectOption('')
  await checkList(current)
  await screenshot('en-narrow-current')
  await page.setViewportSize(desktop)
  await archive('en-desktop-all',current)
  assert.equal(count('batch_step'),7)
  assert.equal(count('sign'),5)
  assert.equal(count('artifact'),5)
  assert.equal(count('mail_zip'),3)
  assert.equal(report.http.filter(r=>r.status===422).length,3)
  assert.equal(report.http.filter(r=>r.status===401).length,1)
  assert.equal(browser.contexts().length,1)
  assert.equal(page.context().pages().length,1)
  assert.equal(report.uiSha256,sha(fs.readFileSync(path.join(root,'app/static/ui.js'))),'验收期间构建产物被更换')
  ok('浏览器 1 个，标签页 1 个，制稿步骤 7 次含 2 次过期拒绝，下载复核 5 份，ZIP 3 个')
}
;(async()=>{
  try {await main()}
  catch(e) {
    fail(e.message)
    if(page && !page.isClosed()) await page.screenshot({path:out('failure.png'),fullPage:true,animations:'disabled'}).catch(()=>{})
  } finally {
    if(browser) await browser.close().catch(()=>fail('浏览器清理失败'))
    if(server?.pid && server.exitCode===null && server.signalCode===null) {
      const stopped = once(server,'exit')
      server.kill()
      await stopped
    }
    if(serverError) fail('样例进程有标准错误输出')
    report.downloads = {pdf:report.pdf.length,zip:report.archives.length,eml:report.archives.reduce((n,x)=>n+x.proofs.length,0)}
    if(report.blocked.length) fail('已拦截非许可请求 '+report.blocked.length)
    report.finished = new Date().toISOString()
    report.passed = report.failures.length===0
    fs.writeFileSync(out('report.json'),JSON.stringify(report,null,2)+'\n')
    console.log(JSON.stringify({dir,checks:report.checks.length,failures:report.failures.length,pdf:report.pdf.length,
      eml:report.archives.map(a=>a.proofs.length),blocked:report.blocked.length}))
    if(!report.passed) process.exitCode=1
  }
})()
