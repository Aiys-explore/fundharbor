// node tests/equity_ui08.cjs [unpacked candidate root] from chengxu. Synthetic Chrome UI only.
'use strict'
const fs = require('node:fs')
const path = require('node:path')
const {execFileSync,spawn} = require('node:child_process')
const {once} = require('node:events')
const {createInterface} = require('node:readline')
const {isDeepStrictEqual:equal} = require('node:util')
const {createHash} = require('node:crypto')

const repo = path.resolve(__dirname,'..')
if (process.cwd()!==repo || process.argv.length>3) throw Error('Run from chengxu with at most one candidate directory')
const root=fs.realpathSync.native(path.resolve(process.argv[2]||repo))
const python=path.join(root,'runtime/python.exe')
const qa=path.join(repo,'.qa/equity-ui08')
for(const dir of [path.dirname(qa),qa]){
  if(!fs.existsSync(dir)) fs.mkdirSync(dir)
  if(fs.realpathSync.native(dir)!==dir) throw Error('Unexpected QA directory')
}
const work=fs.mkdtempSync(path.join(qa,'run-'))
function out(name){
  const f=path.resolve(work,name)
  if(path.dirname(f)!==work)throw Error('Unexpected file path')
  return f
}
const temp=out('temp')
fs.mkdirSync(temp)
const log=path.join(temp,'chrome.log')
Object.assign(process.env,{TEMP:temp,TMP:temp,TMPDIR:temp,PYTHONDONTWRITEBYTECODE:'1',CHROME_LOG_FILE:log})
for(const k of ['CX_ENGINE','CX_QA_PDF','DEBUG','PWDEBUG','NODE_DEBUG'])delete process.env[k]
const options={cwd:repo,windowsHide:true,env:process.env}
const {chromium}=require(require.resolve('playwright',{paths:[__dirname,
  path.join(process.env.USERPROFILE,'.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules')]}))
const sha=x=>createHash('sha256').update(x).digest('hex')
const hash=f=>sha(fs.readFileSync(f))
const build=()=>Object.fromEntries(['static/ui.js','static/ui.css','static/index.html','equity_compare.py','server.py',
  'financials.py','team.py','flow.py','business.py','demo.py','core.py','carry_note.py','ledger.py','performance.py',
  'operations.py','carry.py','deals.py','schema.sql'].map(f=>[f,hash(path.join(root,'app',f))]))
const tests=()=>Object.fromEntries(['equity_ui08.cjs','equity_fixture08.py'].map(f=>[f,hash(path.join(__dirname,f))]))
const report={root,started:new Date().toISOString(),build:build(),tests:tests(),checks:[],failures:[],http:[],
  denials:[],screens:[],downloads:[],previews:[],alerts:[],errors:[]}
const save=()=>fs.writeFileSync(out('results.json'),JSON.stringify(report,null,2)+'\n')
const clean=s=>String(s).replace(/https?:\/\/\S+|#[\w-]{20,}/g,'[local]').split(/\r?\n/)[0].slice(0,350)
let server,browser,url,origin,seed,phase='准备合成库',active
const JAN='2026-01',FEB='2026-02'
const desktop={width:1440,height:940}
const people={prepare:'经办01',review:'复核02',admin:'管理05',read:'只读04',ir:'分发03'}
const tr=(c,zh,en)=>c.en?en:zh
const who=c=>[c?.role,c?.scope,c?.key].filter(Boolean).join('/')
function step(name,c){
  active=c;phase=name
  console.log(name)
  save()
}
function check(name,actual,want=true,critical=false){
  const item={phase,who:who(active),name}
  if(equal(actual,want)){report.checks.push(item);return}
  report.failures.push({...item,actual,want})
  console.error('FAIL',phase,name,clean(JSON.stringify(actual)))
  save()
  if(critical)throw Error(name)
}
function fixture(command,...args){
  try{
    return JSON.parse(execFileSync(python,['-B',path.join(__dirname,'equity_fixture08.py'),command,work,root,...args],
      {...options,encoding:'utf8',timeout:60000,stdio:['ignore','pipe','pipe'],maxBuffer:10000000}))
  }catch(e){throw Error(command+': '+clean(e.stderr?.trim().split(/\r?\n/).at(-1)||e.code))}
}
async function start(){
  console.log(path.relative(repo,work))
  seed=fixture('seed')
  report.books=seed.books
  report.before=fixture('evidence')
  check('月末真实过账借贷、锁账截止、凭证数',Object.values(seed.books).map(x=>[x.posted,x.cutoff,x.evidence.length]),
    [[[74409863,74409863],'2026-01-31',7],[[7500,7500],'2026-01-31',8]],true)
  check('已过账分录中的 LP、受益 GP 与金额',Object.values(seed.books).map(x=>x.booked.sort()),
    [[['A','GP',49610959],['B','GP',24798904]],[['L1','G1',6000],['L2','G2',1500]]])
  check('初始化无核对下载',report.before.audit,[])
  server=spawn(python,['-B',path.join(root,'app/server.py'),'--headless','--demo','--data',out('demo')],options)
  server.stderr.on('data',()=>report.errors.push('服务端异常输出'))
  url=await new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>reject(Error('服务启动超时')),35000)
    createInterface({input:server.stdout}).once('line',s=>{clearTimeout(timer);resolve(s.trim())})
    for(const ev of ['error','exit'])server.once(ev,()=>{clearTimeout(timer);reject(Error('服务启动失败'))})
  })
  if(!/^http:\/\/127\.0\.0\.1:\d+\/#[\w-]+$/.test(url))throw Error('Unexpected demo origin')
  origin=new URL(url).origin
  browser=await chromium.launch({channel:'chrome',headless:true,downloadsPath:temp,env:process.env,
    args:['--disable-background-networking','--disable-sync','--no-proxy-server','--log-file='+log]})
  report.chrome=browser.version()
}

const paths=['equity_template','equity_preview','equity_book']
const allowed=new Set(['status','state','training','session','ledger','team_queue','team_admin','switch_duty','duty_revoke',...paths])
const endpoint=r=>new URL(r.url()).pathname.slice(5)
const btn=(loc,name)=>loc.getByRole('button',{name,exact:true})
const action=(c,zh,en)=>btn(c.eq,tr(c,zh,en))
const nav=(c,zh,en)=>btn(c.p.locator('nav'),tr(c,zh,en))
const title=c=>c.eq.locator('.je-title')
const month=c=>c.eq.locator('input[type=month]')
const selectFile=c=>action(c,'选择底稿','Choose workbook')
const compare=c=>action(c,'开始核对','Compare')
const exportBtn=c=>action(c,'导出核对清单','Export comparison')
const idle=c=>c.eq.locator('fieldset[aria-busy=false]').waitFor()
async function response(c,ep,fn,status=200){
  active=c
  c.expected=ep
  try{
    const [r]=await Promise.all([c.p.waitForResponse(r=>endpoint(r)===ep),fn()])
    const got=r.status(),attachment=!!r.headers()['content-disposition']
    const data=r.headers()['content-type']?.includes('json')?await r.json():null
    if(status!==200||got!==200){
      report.denials.push({phase,who:who(c),ep,got,status,reason:clean(data?.error||''),attachment})
      check(ep+' 拒绝无附件、无业务内容',[attachment,Object.keys(data||{}),!!data?.error],[false,['error'],true])
    }
    check(ep+' HTTP',got,status)
    if(got!==status)throw Error(ep+' HTTP '+got+' expected '+status)
    return data
  }finally{c.expected=null}
}
async function language(c,en){
  const lang=en?'en':'zh-CN'
  if(await c.p.locator('html').getAttribute('lang')!==lang)await c.p.locator('.locale:visible').first().click()
  await c.p.locator('html[lang="'+lang+'"]').waitFor()
  c.en=en
}
async function choose(c,key){
  const fund=seed.books[key].fund
  const s=await response(c,'state',()=>c.p.locator('.fundline select').selectOption(fund))
  await c.p.locator('[aria-busy=false] .fundline').waitFor()
  Object.assign(c,{fund:s.fund,key,scope:s.scope,duty:s.duty})
  check('所选基金及基础岗',[s.fund,s.id,s.role,s.scope,s.duty],[fund,c.id,c.role,'all',''],true)
}
async function login(role,phone=false){
  const p=await browser.newPage({viewport:phone?{width:360,height:800}:desktop,isMobile:phone,hasTouch:phone,
    locale:'zh-CN',timezoneId:'Asia/Shanghai',reducedMotion:'reduce',acceptDownloads:true,serviceWorkers:'block'})
  p.setDefaultTimeout(8000)
  const c=active={p,role,en:false,eq:p.locator('.eq-compare'),res:p.locator('.eq-result'),downloadCount:0}
  p.on('pageerror',e=>report.errors.push([role,clean(e.message)]))
  p.on('download',()=>c.downloadCount++)
  p.on('console',m=>{if(/same key|unique .key.|duplicate key/i.test(m.text()))report.errors.push([role,'重复键'])})
  p.on('response',r=>{
    if(!new URL(r.url()).pathname.startsWith('/api/'))return
    const ep=endpoint(r),http=r.status()
    const length=paths.includes(ep)?r.request().postDataBuffer()?.length:undefined
    report.http.push({phase,who:who(c),ep,http,length})
    if(http>=400 && c.expected!==ep && !(ep==='state'&&http===401&&!c.id))report.errors.push([role,ep,http])
  })
  await p.context().route('**/*',route=>{
    const req=route.request(),u=new URL(req.url()),ep=endpoint(req)
    if(u.origin!==origin || !(u.pathname.startsWith('/api/')?allowed.has(ep):['/','/ui.js','/ui.css','/favicon.ico'].includes(u.pathname))){
      report.errors.push([role,u.origin===origin?u.pathname:'非本机请求'])
      return route.abort()
    }
    if(ep==='training')c.marker=Object.keys(req.headers()).find(k=>k.startsWith('x-')&&req.headers()[k]==='1')
    if(ep==='duty_revoke'&&(role!=='admin'||req.postDataJSON().id!==seed.duties.reporting))return route.abort()
    if(paths.includes(ep)&&!c.direct){
      const b=req.postDataJSON()
      check(ep+' 浏览器基金、用户、岗位与月份',[b.fund,b.asUser,b.asDuty,b.month],[c.fund,c.id,c.duty,c.month])
    }
    return route.continue()
  })
  const assets=['ui.js','ui.css']
  const served=await Promise.all([...assets.map(f=>p.waitForResponse(r=>r.url()===origin+'/'+f)),p.goto(url)])
  for(const [i,f] of assets.entries())check('浏览器加载构建 '+f,sha(await served[i].body()),report.build['static/'+f],true)
  await p.locator('.ids button').first().waitFor()
  await language(c,false)
  const s=await response(c,'state',()=>p.locator('.ids button').filter({hasText:people[role]}).click())
  c.id=s.id
  await p.locator('[aria-busy=false] .fundline .kicker').filter({hasText:people[role]}).waitFor()
  check('隔离样例登录',[s.id,!!s.admin,!!c.marker],[seed.ids[role],role==='admin',true],true)
  if(role!=='admin')await choose(c,'H')
  else Object.assign(c,{fund:seed.books.H.fund,duty:'',key:'H'})
  return c
}

async function period(c,value){
  c.month=value
  if(await month(c).inputValue()!==value)await month(c).fill(value)
  await idle(c)
  check('核对月份与清空状态',[await month(c).inputValue(),await compare(c).isDisabled(),await c.res.count(),await exportBtn(c).count()],
    [value,true,0,0])
}
async function open(c,ledger=false){
  if(ledger)await response(c,'ledger',()=>nav(c,'总账','Ledger').click())
  else await nav(c,'报告与分发','Reports & delivery').click()
  await title(c).waitFor()
  check('入口默认折叠，标题随语言',[await title(c).getAttribute('aria-expanded'),await title(c).locator('span').innerText()],
    ['false',tr(c,'历史 LP/GP 权益与净值核对','Historical LP/GP equity and NAV')])
  await title(c).click()
  await period(c,JAN)
}
async function screen(c,label,focus=c.res.locator('.fin-caption')){
  await c.p.locator('.toast').waitFor({state:'hidden'})
  await focus.evaluate(el=>el.scrollIntoView({block:'center',behavior:'instant'}))
  const info=await c.eq.evaluate(async el=>{
    await document.fonts.ready
    await new Promise(f=>requestAnimationFrame(()=>requestAnimationFrame(f)))
    const doc=document.documentElement,rect=el.getBoundingClientRect(),over=[],wrap=[]
    for(const e of [el,...el.querySelectorAll('fieldset,.je-inner,.eq-actions,.eq-file,.je-title,.eq-result,.stats,.tabs,.stats>div,.eq-grid,.eq-checks,button,td,details[open] small,.note')]){
      if(!e.clientWidth)continue
      if(e.scrollWidth>e.clientWidth+1)over.push([e.className||e.tagName,e.clientWidth,e.scrollWidth])
      if(e.tagName==='TD'&&/^[−\d,]+\.\d\d$/.test(e.innerText.trim())){
        const range=document.createRange()
        range.selectNodeContents(e)
        if(new Set([...range.getClientRects()].map(r=>r.top)).size>1)wrap.push(e.innerText)
      }
    }
    return {lang:doc.lang,width:doc.clientWidth,scroll:doc.scrollWidth,left:Math.round(rect.left),
      right:Math.round(rect.right),over,wrap}
  })
  const file=label+'-'+info.lang+'-'+info.width+'.png'
  report.screens.push({who:who(c),file,...info})
  await c.p.screenshot({path:out(file),animations:'disabled'})
  check(label+' 视口、面板和金额换行',[info.width,info.scroll,info.left>=0,info.right<=info.width,info.over,info.wrap],
    [c.p.viewportSize().width,c.p.viewportSize().width,true,true,[],[]])
}
async function download(c,name,template=false){
  const ep=template?'equity_template':'equity_book'
  const button=template?action(c,'下载模板','Download template'):exportBtn(c)
  const [_,download]=await Promise.all([response(c,ep,()=>button.click()),c.p.waitForEvent('download')])
  const filename='FundHarbor-Equity-'+(template?'Template-':'Comparison-')+c.month+'.xlsx'
  check('文件名与传输完成',[download.suggestedFilename(),await download.failure()],[filename,null])
  const file=name+'.xlsx'
  await download.saveAs(out(file))
  await idle(c)
  report.downloads.push({who:c.role,key:c.key,month:c.month,ep,file,sha:hash(out(file)),bytes:fs.statSync(out(file)).size})
  return fixture('inspect',file)
}
async function pick(c,input){
  const [picker]=await Promise.all([c.p.waitForEvent('filechooser'),selectFile(c).click()])
  await picker.setFiles(typeof input==='string'?out(input):input)
  const name=typeof input==='string'?input:input.name
  await c.eq.locator('.eq-file').filter({hasText:name}).waitFor()
  check('选择 '+name+' 清除旧结果和导出入口',[await c.res.count(),await exportBtn(c).count(),await compare(c).isEnabled()],[0,0,true])
}
const statuses=['match','difference','missing','no_basis','not_applicable']
const zhStatus=['相符','差异','缺失','无依据','不适用'],enStatus=['Match','Difference','Missing','No basis','N/A']
const owner=r=>['LP','GP'].includes(r.kind)?r.code:r.key
const idx=r=>owner(r)+'/'+r.metric
const fileData=name=>({filename:name,file:fs.readFileSync(out(name)).toString('base64')})
const amounts=x=>x===null?null:Math.round(x*100)
const money=x=>x===null?'—':(x<0?'−':'')+(Math.abs(x)/100).toLocaleString('en-US',{minimumFractionDigits:2,maximumFractionDigits:2})
function compareRows(label,actual,want){
  const bad=[]
  for(let i=0;i<Math.max(actual.length,want.length);i++)if(!equal(actual[i],want[i]))bad.push([i+1,actual[i],want[i]])
  check(label+' · '+want.length+' 行',bad.slice(0,5),[])
}
async function template(c,prefix,prepare=true){
  const name=prefix+'-template'
  const book=await download(c,name,true)
  const spec=seed.books[c.key],end=c.month===JAN?'2026-01-31':'2026-02-28'
  const [head,...rows]=book.Equity
  const signature=book.Guide[5][1]
  check(name+' 双页、单位和版本',[Object.keys(book),head.length,head[5],head[6],head[7],rows.length,
    book.Guide.slice(1,5).map(x=>x[1]),/^[a-f0-9]{64}$/.test(signature)],
    [['Equity','Guide'],16,'运行数 FH · CNY','外部核准数 Approved · CNY','外部出处 External reference',
      c.key==='H'?79:92,[c.fund,spec.name,c.month,end],true])
  check(name+' 空白 G/H 与逐行基金、日期、合同、来源、签名',
    rows.every(r=>r[6]===null&&r[7]===null&&r[9]===c.fund&&r[10]===c.month&&r[11]===end&&r[12]&&
      r[13]===signature&&r[14]===spec.name&&(!['LP','GP'].includes(r[0])||spec.people[r[1]]===r[8])))
  if(!prepare)return
  const wp=fixture('prepare',c.key,name+'.xlsx',prefix)
  const value=(r)=>wp.values[['LP','GP'].includes(r[0])?r[1]:r[8]][r[3]]??null
  compareRows(name+' F 列按独立底稿逐项复算',rows.map(r=>[r[8],r[3],amounts(r[5])]),rows.map(r=>[r[8],r[3],value(r)]))
  const supporting=fixture('inspect',prefix+'-support.xlsx')['WP-'+prefix]
  const approved=fixture('inspect',prefix+'-approved.xlsx').Equity
  const sourceRows=supporting.slice(1).map(([owner,metric,amount])=>{
    const row=approved[wp.positions[owner+'/'+metric]-1]
    return [owner,metric,amounts(amount),amounts(row[6]),row[7]]
  })
  compareRows('合成底稿金额与 G/H 实际单元格回读',sourceRows,
    supporting.slice(1).map(([owner,metric],i)=>[owner,metric,wp.values[owner][metric],wp.values[owner][metric],'WP-'+prefix+'!C'+(i+2)]))
  check('底稿每一可比指标独立取数',Object.keys(wp.refs).length,c.key==='H'?70:80)
  return {...wp,signature,rows}
}
async function preview(c,file,expected,match,wp){
  await pick(c,file)
  const x=await response(c,'equity_preview',()=>compare(c).click())
  await idle(c)
  await c.res.waitFor()
  const counts=statuses.map(k=>x.counts[k])
  const status=await c.res.locator('.fin-caption [role=status]').innerText()
  const caption=await c.res.locator('.fin-caption b').innerText()
  const issues=x.rows.filter(r=>!['match','not_applicable'].includes(r.status))
  report.previews.push({who:who(c),file,month:c.month,counts,allMatch:x.allMatch,blockers:x.blockers,
    ties:x.checks,sha:x.sha256,signature:x.signature,status,caption,issues:issues.map(r=>[idx(r),r.reason,r.delta])})
  check(file+' 逐项状态与全合',[counts,x.allMatch],[expected,match])
  check('预览文件、月末与基金',[x.filename,x.sha256,x.fund,x.fundName,x.month,x.end,caption],
    [file,hash(out(file)),c.fund,seed.books[c.key].name,c.month,c.month===JAN?'2026-01-31':'2026-02-28',
      seed.books[c.key].name+' · '+x.end+' · CNY'])
  check('统计与结论同步',[await c.res.locator('.stats b').allInnerTexts(),await c.res.locator('.stats small').allInnerTexts(),status],
    [counts.map(String),c.en?enStatus:zhStatus,x.allMatch?tr(c,'数据相符','Figures match'):tr(c,'待核查','Review needed')])
  if(wp){
    check('报告与模板签名一致',x.reportSignature,wp.signature)
    const expectedRows=x.rows.map(r=>{
      const n=wp.values[owner(r)][r.metric]??null
      return [idx(r),n,n,n===null?null:0,n===null?'not_applicable':'match',wp.refs[idx(r)]||'',wp.positions[idx(r)]]
    })
    compareRows('系统数、外部核准数、分差、状态与原行',x.rows.map(r=>[idx(r),r.running,r.external,r.delta,r.status,r.source,r.row]),expectedRows)
    check('完整文件金额勾稽',x.checks,[])
  }
  const details=c.res.locator('details:not(.eq-checks)')
  await details.locator('summary').click()
  const text=await details.innerText()
  check('显示三项 SHA-256',[x.reportSignature,x.sha256,x.signature].every(v=>/^[a-f0-9]{64}$/.test(v)&&text.includes(v)))
  await details.locator('summary').click()
  return x
}

async function exportCheck(c,name,x,wp){
  const b=await download(c,name)
  const spec=seed.books[c.key]
  check(name+' 六页签名、锁账及口径',[Object.keys(b),b.Summary[1][1],b.Summary.slice(3,12).map(a=>a[1])],
    [['Summary','Differences','Sources','Checks','GP attribution','Evidence'],
      x.allMatch?'数据相符 / Figures match':'待核查 / Check exceptions',
      [spec.name,c.fund,c.month,x.end,c.month===JAN?x.end:'—',x.filename,x.sha256,x.reportSignature,x.signature]])
  const labels=statuses.map((s,i)=>zhStatus[i]+' / '+enStatus[i])
  check('Summary 五种状态、勾稽及阻断',b.Summary.slice(16),[
    ...statuses.map((s,i)=>[labels[i],x.counts[s]]),['勾稽差异 / Failed checks',x.checks.length],
    ...x.blockers.map(v=>['财报阻断 / Blocker',v])])
  const reasons={no_row:'缺整行 / Missing row',no_amount:'未填外部金额 / No external value',
    no_source:'缺外部出处 / Missing reference',no_running:'运行缺取数依据 / No FH basis',
    unexpected:'不适用却填有金额 / Unexpected amount'}
  const want=x.rows.map(r=>[labels[statuses.indexOf(r.status)],r.code,r.kind,r.name,r.zh+' / '+r.en,
    r.running,r.external,r.delta,reasons[r.reason]||null,r.source||null,r.row?'Equity!G'+r.row:'—',r.origin,r.key,r.metric,c.fund,x.end])
  const unpack=r=>[...r.slice(0,5),...r.slice(5,8).map(amounts),...r.slice(8)]
  compareRows('Sources 逐行合同、口径、金额、差额、出处、坐标',b.Sources.slice(1).map(unpack),want)
  compareRows('Differences 仅含全部例外',b.Differences.slice(1).map(unpack),want.filter(r=>![labels[0],labels[4]].includes(r[0])))
  compareRows('Checks 左减右',b.Checks.slice(1).map(r=>[...r.slice(0,4),...r.slice(4).map(amounts)]),
    x.checks.map(r=>[r.side==='external'?'外部 / External':'运行 / FH',r.key,r.metric,r.formula,r.left,r.right,r.delta]))
  compareRows('GP attribution 受益人和归属金额',b['GP attribution'].slice(1).map(r=>[r[0],r[1],r[3],r[4],amounts(r[5]),r[6],amounts(r[7]),r[8]]).sort(),
    Object.entries(wp.links).map(([lp,[gp,amt]],i)=>[lp,spec.people[lp],'TERM-'+(c.key==='H'?i:lp),gp,amt,gp,amt,x.end]).sort())
  compareRows('Evidence 已过账序号、编号、ID、版本与凭证摘要',b.Evidence.slice(1),spec.evidence)
}
async function part(name,c,fn){
  step(name,c)
  try{await fn()}catch(e){
    report.errors.push([name,clean(e.message),e.stack?.split('\n').find(s=>s.includes('equity_ui08.cjs:'))?.trim()])
    console.error('ERROR',name,clean(e.message))
    if(c)await c.p.screenshot({path:out('error-'+report.errors.length+'.png')}).catch(()=>{})
  }
  save()
}
const hCounts=[70,0,0,0,9],tCounts=[80,0,0,0,12]
let H,T,harbor,twin
async function run(){
  await start()
  const maker=await login('prepare')
  await part('UI08-01/02 经办中文 · Harbor I 月末与 GP 归属',maker,async()=>{
    await open(maker)
    H=await template(maker,'H')
    harbor=await preview(maker,'H-approved.xlsx',hCounts,true,H)
    await screen(maker,'harbor')
    await exportCheck(maker,'H-result',harbor,H)
  })
  await part('UI08-04 经办中文 · 双 GP 全合',maker,async()=>{
    await choose(maker,'T')
    await open(maker)
    T=await template(maker,'T')
    twin=await preview(maker,'T-approved.xlsx',tCounts,true,T)
    await screen(maker,'twin')
    await exportCheck(maker,'T-result',twin,T)
  })
  await scenarios(maker)
  await roles(maker)
  await part('UI08-05/09 核对动作的中英文操作记录',maker,()=>activity(maker))
}
async function scenarios(maker){
  await part('UI08-03/04 逐户分差、缺失与勾稽',maker,()=>changed(maker))
  await part('UI08-06/10 输入错误与未锁账',maker,()=>invalid(maker))
  await part('UI08-07 大于 500 KB 的未压缩工作簿',maker,async()=>{
    await period(maker,JAN)
    const file='stored.xlsx',bytes=fs.statSync(out(file)).size
    const x=await preview(maker,file,tCounts,true,T)
    check('实际文件不足 10 MB，预览请求超过 500 KB',[bytes<10000000,
      report.http.findLast(r=>r.ep==='equity_preview').length>500000],[true,true])
    check('压缩与未压缩数据逐行相同，文件及预览签名变化',[equal(x.rows,twin.rows),x.sha256!==twin.sha256,x.signature!==twin.signature],
      [true,true,true])
    await exportCheck(maker,'stored-result',x,T)
    check('导出请求超过 500 KB',report.http.findLast(r=>r.ep==='equity_book').length>500000)
  })
  await part('UI08-09 复核英文手机 · 总账入口、分页和下载',null,async()=>{
    const reviewer=await login('review',true)
    await language(reviewer,true)
    await open(reviewer,true)
    await template(reviewer,'review-H',false)
    const h=await preview(reviewer,'H-approved.xlsx',hCounts,true)
    check('同一底稿经办与复核预览完全一致',equal(h,harbor))
    await filters(reviewer,h)
    await choose(reviewer,'T')
    await open(reviewer,true)
    await template(reviewer,'review-T',false)
    const x=await preview(reviewer,'T-approved.xlsx',tCounts,true,T)
    await screen(reviewer,'match')
    await filters(reviewer,x)
    await exportCheck(reviewer,'review-result',x,T)
    await reviewer.p.setViewportSize({width:320,height:740})
    await language(reviewer,false)
    await grid(reviewer,x.rows.slice(60,90),'切换中文保留页码')
    await screen(reviewer,'narrow',reviewer.res.locator('tbody tr').first())
    await uiError(reviewer,'fixed.xlsx',409,/固定字段或运行金额已改动/)
    await screen(reviewer,'error',reviewer.eq.locator('fieldset [role=alert]'))
    await language(reviewer,true)
    await uiError(reviewer,'precision.xlsx',422,/Invalid CNY amount/)
    await screen(reviewer,'error',reviewer.eq.locator('fieldset [role=alert]'))
    const offset=await preview(reviewer,'offset.xlsx',[78,2,0,0,12],false)
    await grid(reviewer,offset.rows.filter(r=>r.status==='difference'),'手机错户两笔差异')
    await screen(reviewer,'offset-phone',reviewer.res.locator('.eq-checks'))
    await language(reviewer,false)
    await screen(reviewer,'offset-phone',reviewer.res.locator('tbody tr').first())
  })
}
async function finish(){
  if(browser)await browser.close()
  if(server?.pid&&server.exitCode===null&&server.signalCode===null){
    const done=once(server,'exit')
    server.kill()
    await done
  }
  if(report.before){
    step('UI08-05/10 账务、关账、审计与候选文件回读')
    report.after=fixture('evidence')
    check('五个浏览器登录完成',report.http.filter(r=>r.ep==='training'&&r.http===200).length,5)
    check('预期模板和清单均实际下载',paths.map(ep=>report.http.filter(r=>r.ep===ep&&r.http===200).length),[6,11,8])
    check('每份附件均落盘回读',report.downloads.length,14)
    check('SQLite 完整性及七张表内容不变',[report.after.integrity,report.after.state],['ok',report.before.state])
    compareRows('每次下载各一条摘要审计，预览、拒绝无额外记录',report.after.audit,report.downloads.map(d=>[
      seed.ids[d.who],d.ep==='equity_book'?'导出权益核对清单':'导出权益核对模板',d.month,seed.books[d.key].fund,d.sha]))
    check('运行期间候选文件变化',Object.entries(build()).filter(([k,v])=>report.build[k]!==v).map(([k])=>k),[])
    check('运行期间测试文件变化',tests(),report.tests)
  }
}
// Negative checks use the real browser's current session. There is no mock response.
async function denied(c,ep,extra,status,reason){
  c.direct=true
  try{
    const payload={month:JAN,fund:c.fund,asUser:c.id,asDuty:c.duty,...extra}
    const d=await response(c,ep,()=>c.p.evaluate(async({ep,marker,payload})=>{
      const result=await fetch('/api/'+ep,{method:'POST',headers:{'Content-Type':'application/json',[marker]:'1'},
        body:JSON.stringify(payload)})
      await result.arrayBuffer()
    },{ep,marker:c.marker,payload}),status)
    check(ep+' 拒绝原因',reason.test(d.error))
  }finally{c.direct=false}
}
async function deniedAll(c,extra,status,reason,book='H'){
  const x=book==='H'?harbor:twin
  if(!x)throw Error('缺少有效预览签名 '+book)
  const file=fileData(book+'-approved.xlsx')
  for(const ep of paths)await denied(c,ep,{
    ...(ep==='equity_template'?{}:file),...(ep==='equity_book'?{signature:x.signature}:{}),...extra
  },status,reason)
}
async function acting(c,scope){
  await nav(c,'协作','Team').click()
  const id=seed.duties[scope]||''
  await c.p.locator('select[name=roleId]').selectOption(id)
  const s=await response(c,'state',()=>btn(c.p,tr(c,'切换工作角色','Switch acting role')).click())
  c.duty=s.duty
  c.scope=s.scope
  check('当前委托范围及基础岗',[s.id,s.fund,s.baseRole,s.role,s.scope,s.duty],
    [c.id,c.fund,'ir',id?'review':'ir',scope,id],true)
  await c.p.locator('[aria-busy=false] .fundline').waitFor()
}
async function revoke(admin){
  active=admin
  await response(admin,'team_admin',()=>nav(admin,'协作','Team').click())
  const team=admin.p.locator('.team-view')
  const box=team.getByLabel('授权基金')
  if(await box.inputValue()!==seed.books.H.fund)await response(admin,'team_admin',()=>box.selectOption(seed.books.H.fund))
  const row=team.locator('tbody tr').filter({hasText:'财务报告'}).filter({hasText:'分发03'})
  await btn(row,'撤销授权').click()
  const form=team.locator('form').filter({has:btn(admin.p,'确认解除')})
  await form.locator('[name=reason]').fill('UI08 synthetic session expiry')
  const s=await response(admin,'duty_revoke',()=>btn(form,'确认解除').click())
  await row.getByText('已撤销').waitFor()
  check('管理员仅撤销合成财报委托',s.id,seed.duties.reporting)
}
async function roles(maker){
  let admin,ir
  await part('UI08-06 文件、签名与用户上下文',maker,async()=>{
    await deniedAll(maker,{asUser:seed.ids.review},409,/身份已切换/,'T')
    const original=fileData('T-approved.xlsx')
    for(const extra of [{filename:'renamed.xlsx'},{file:fileData('offset.xlsx').file},{signature:''}]){
      await denied(maker,'equity_book',{...original,signature:twin.signature,...extra},409,/Preview changed/)
    }
    await denied(maker,'equity_book',{...original,month:FEB,signature:twin.signature},409,/Fund, period or figures changed/)
    await denied(maker,'equity_book',{...original,fund:seed.books.H.fund,signature:twin.signature},409,/Fund, period or figures changed/)
  })
  await part('UI08-08 管理员',null,async()=>{
    admin=await login('admin')
    check('管理页无业务菜单或核对入口',[await nav(admin,'总账','Ledger').count(),
      await nav(admin,'报告与分发','Reports & delivery').count(),await admin.eq.count()],[0,0,0])
    await deniedAll(admin,{},403,/管理账号/)
  })
  await part('UI08-08 只读与未授权基金',null,async()=>{
    const c=await login('read')
    await language(c,true)
    await response(c,'ledger',()=>nav(c,'总账','Ledger').click())
    await c.p.locator('.fin-desk').waitFor()
    check('只读可浏览总账，无核对面板和报告菜单',[await c.eq.count(),await nav(c,'报告与分发','Reports & delivery').isVisible()],[0,false])
    await deniedAll(c,{},403,/Reporting preparer or reviewer required/)
    check('第二基金未列入只读授权',await c.p.locator('.fundline option').filter({hasText:seed.books.T.name}).count(),0)
    await deniedAll(c,{fund:seed.books.T.fund},403,/没有这只基金的权限/,'T')
  })
  await part('UI08-08 分发基础岗',null,async()=>{
    ir=await login('ir')
    await nav(ir,'报告与分发','Reports & delivery').click()
    await ir.p.locator('.docstrip').waitFor()
    check('分发仅文件入口，没有核对面板或总账',[await ir.eq.count(),await nav(ir,'总账','Ledger').isVisible()],[0,false])
    await deniedAll(ir,{},403,/Reporting preparer or reviewer required/)
  })
  if(!ir){report.errors.push('分发登录失败，未执行依赖该会话的委托用例');return}
  await part('UI08-08 总账委托和过时岗位',ir,async()=>{
    await acting(ir,'ledger')
    await response(ir,'ledger',()=>nav(ir,'总账','Ledger').click())
    await ir.p.locator('.linehead input[type=month]').first().waitFor()
    check('总账委托无核对面板或报告入口',[await ir.eq.count(),await nav(ir,'报告与分发','Reports & delivery').isVisible()],[0,false])
    await deniedAll(ir,{},403,/Outside delegated scope/)
    await deniedAll(ir,{asDuty:seed.duties.reporting},409,/Role changed/)
  })
  await part('UI08-08 财报临时复核与跨基金访问',ir,async()=>{
    await language(ir,true)
    await acting(ir,'reporting')
    await open(ir)
    check('仅财报委托不见文件和总账',[await ir.p.locator('.docstrip').count(),await nav(ir,'总账','Ledger').isVisible()],[0,false])
    await template(ir,'duty-H',false)
    const x=await preview(ir,'H-approved.xlsx',hCounts,true)
    check('财报委托预览与基础经办一致',equal(x,harbor))
    await exportCheck(ir,'duty-result',x,H)
    await deniedAll(ir,{fund:seed.books.T.fund},403,/没有这只基金的权限/,'T')
  })
  if(!admin||ir.scope!=='reporting'){report.errors.push('缺少管理员或临时复核会话，未执行撤权用例');return}
  await part('UI08-08 撤权后旧页导出、预览及模板',ir,async()=>{
    await revoke(admin)
    active=ir
    await uiError(ir,null,403,/Role expired/)
    await screen(ir,'revoked',ir.eq.locator('fieldset [role=alert]'))
    await deniedAll(ir,{},403,/Role expired/)
    const s=await response(ir,'state',()=>ir.p.reload())
    await ir.p.locator('[aria-busy=false] .fundline').waitFor()
    if(s.fund!==seed.books.H.fund)await choose(ir,'H')
    await nav(ir,'报告与分发','Reports & delivery').click()
    await ir.p.locator('.docstrip').waitFor()
    check('刷新后回到分发，无遗留核对视图',await ir.eq.count(),0)
    ir.duty='';ir.scope='all'
    await deniedAll(ir,{},403,/Reporting preparer or reviewer required/)
  })
}

async function activity(c){
  await language(c,false)
  await choose(c,'H')
  await nav(c,'操作记录','Activity').click()
  const find=async()=>c.p.locator('table tbody tr').evaluateAll((rows,files)=>rows.filter(r=>files.includes(r.cells[4]?.textContent))
    .map(r=>[r.cells[2].textContent,r.cells[3].textContent,r.cells[4].textContent]),report.downloads.filter(d=>d.key==='H').map(d=>d.sha))
  const zh=await find()
  const downloads=report.downloads.filter(d=>d.key==='H').reverse()
  check('按摘要逐笔找回模板和清单',zh,downloads.map(d=>[d.ep==='equity_book'?'导出权益核对清单':'导出权益核对模板',d.month,d.sha]))
  await language(c,true)
  const en=await find()
  report.activity={zh,en}
  check('英文 Activity 两种动作翻译',[en.length,[...new Set(en.map(r=>r[0]).filter(s=>/[\u4e00-\u9fff]/.test(s)))],
    new Set(en.map(r=>r[0])).size],[zh.length,[],2])
  await c.p.locator('.toast').waitFor({state:'hidden'})
  await c.p.screenshot({path:out('activity-en.png')})
  report.activity.file='activity-en.png'
}

async function grid(c,expected,label){
  const actual=await c.res.locator('tbody tr').evaluateAll(rows=>rows.map(row=>{
    const [a,b,d,e,f,g]=row.cells
    return [a.querySelector('small').textContent,a.querySelector('small:last-child').textContent,
      b.textContent,d.textContent,e.textContent,f.querySelector('span').textContent,g.firstChild.textContent,
      g.querySelector('small')?.textContent||'']
  }))
  compareRows('浏览器 '+label,actual,expected.map(r=>[c.en?r.en:r.zh,r.origin,money(r.running),money(r.external),
    money(r.delta),(c.en?enStatus:zhStatus)[statuses.indexOf(r.status)],r.source||'—',r.row?'Equity!G'+r.row:'']))
  if(expected.length){
    const headings=c.en?['System','Approved','Delta','Result','Reference']:['运行数','外部核准数','差额','核对结果','外部出处']
    const first=c.res.locator('tbody tr').first()
    check(label+' 表头与移动标签',await first.locator('td[data-label]').evaluateAll(tds=>tds.map(td=>td.dataset.label)),headings)
    if(c.p.viewportSize().width<=390)check('手机每一金额栏显示口径',await first.locator('td[data-label]').evaluateAll(
      tds=>tds.every(td=>getComputedStyle(td,'::before').content===JSON.stringify(td.dataset.label))),true)
  }
}
async function filters(c,x){
  const tabs=c.res.locator('.tabs')
  const names=c.en?['Exceptions','Fund','Totals','LP','GP','All']:['差异与缺项','基金','合计','LP','GP','全部']
  check('中英文筛选栏及顺序',await tabs.locator('button').allInnerTexts(),names)
  for(const [i,group] of ['issues','FUND','TOTAL','LP','GP','all'].entries()){
    await btn(tabs,names[i]).click()
    const rows=x.rows.filter(r=>group==='issues'?!['not_applicable','match'].includes(r.status):group==='all'||r.kind===group)
    if(!rows.length){
      check('空筛选无需翻页',await c.res.getByText(tr(c,'此筛选下没有记录','No records in this view'),{exact:true}).count(),1)
      continue
    }
    const pages=Math.ceil(rows.length/30)
    for(let n=0;n<pages;n++){
      const prev=action(c,'上一页','Previous'),next=action(c,'下一页','Next')
      if(n)await next.click()
      if(pages>1)check('翻页边界 '+group,[await prev.isDisabled(),await next.isDisabled(),
        await c.res.locator('.eq-pages small').innerText()],[n===0,n===pages-1,(n+1)+' / '+pages])
      await grid(c,rows.slice(n*30,n*30+30),group+' '+(n+1))
      if(group==='GP')await screen(c,'gp-'+c.key,c.res.locator('tbody tr').nth(7))
    }
    if(pages>1){
      await action(c,'上一页','Previous').click()
      await grid(c,rows.slice((pages-2)*30,(pages-1)*30),group+' 上一页')
    }
  }
}
async function changed(c){
  const x=await preview(c,'offset.xlsx',[78,2,0,0,12],false)
  const issues=x.rows.filter(r=>r.status==='difference')
  check('两户 GP 正负分差，合计不抵消明细',issues.map(r=>[idx(r),r.running,r.external,r.delta]).sort(),
    [['G1/gpAccrued',6000,6001,-1],['G2/gpAccrued',1500,1499,1]])
  check('GP 小计及总计仍相符',x.rows.filter(r=>r.kind==='TOTAL'&&r.metric==='gpAccrued').map(r=>[r.external,r.delta]),
    [[7500,0],[7500,0]])
  check('错户仅产生两条外部勾稽',x.checks.map(t=>[t.side,t.key,t.formula,t.delta]).sort(),
    [['external',seed.books.T.people.G1,'gpAccrued / carryIn',1],['external',seed.books.T.people.G2,'gpAccrued / carryIn',-1]].sort())
  await grid(c,issues,'错户例外')
  await screen(c,'offset',c.res.locator('.eq-checks'))
  await exportCheck(c,'offset-result',x,T)
  const y=await preview(c,'exceptions.xlsx',[74,3,2,2,11],false)
  const bad=y.rows.filter(r=>!['match','not_applicable'].includes(r.status))
  check('缺行、金额、出处、引用、越界填数、分差',bad.map(r=>[idx(r),r.status,r.reason,r.delta]).sort(),
    [['L1/paid','missing','no_amount',null],['L2/net','missing','no_row',null],
      ['G1/carryPaid','no_basis','no_source',null],['L2/unpaid','no_basis','no_source',null],
      ['L1/carryIn','difference','unexpected',null],['@fund/nav','difference','',-1],['@total/gross','difference','',1]].sort())
  check('缺行无坐标，缺金额不当作零',bad.filter(r=>r.status==='missing').map(r=>[idx(r),r.external,r.row===null]).sort(),
    [['L1/paid',null,false],['L2/net',null,true]])
  check('外部总计及 NAV 独立勾稽',y.checks.map(t=>[t.side,t.formula,t.delta]).sort(),
    ['SUM ALL / @total','net + unpaid / nav','@total.gross / @fund.gross','@total.nav / @fund.nav']
      .map((s,i)=>['external',s,i===0?1:-1]).sort())
  await grid(c,bad,'异常七行')
  await screen(c,'issues',c.res.locator('tbody tr').first())
  await language(c,!c.en)
  await grid(c,bad,'切换语言后保留异常与出处')
  const reason=await c.res.locator('tbody td:nth-child(5) small').allInnerTexts()
  check('逐行原因翻译',reason.sort(),(c.en?['No external amount','Row absent','No reference','No reference','Unexpected amount on N/A row']:
    ['未填核准数','缺整行','缺外部出处','缺外部出处','不适用却填有金额']).sort())
  await screen(c,'issues',c.res.locator('tbody tr').nth(2))
  await exportCheck(c,'exceptions-result',y,T)
}
async function uiError(c,input,status,reason){
  const prev=c.downloadCount
  if(input)await pick(c,input)
  const ep=input?'equity_preview':'equity_book'
  const button=input?compare(c):exportBtn(c)
  const count=report.http.filter(r=>r.ep===ep).length
  if(!status)await button.click()
  else await response(c,ep,()=>button.click(),status)
  const alert=c.eq.locator('fieldset [role=alert]')
  await alert.waitFor()
  await idle(c)
  const text=await alert.innerText()
  report.alerts.push({phase,who:who(c),file:input?.name||input,lang:c.en?'en':'zh',status,text})
  check('提示语言和原因 '+(input?.name||input||ep),[reason.test(text),/[\u4e00-\u9fff]/.test(text),c.downloadCount===prev,
    await c.res.count(),await exportBtn(c).count(),report.http.filter(r=>r.ep===ep).length-count],[true,!c.en,true,0,0,status?1:0])
}
async function invalid(c){
  await language(c,true)
  for(const [name,bytes] of [['zero.xlsx',0],['wrong.csv',12],['over.xlsx',10000001]]){
    await uiError(c,{name,mimeType:'application/octet-stream',buffer:Buffer.alloc(bytes)},0,/non-empty XLSX up to 10 MB/)
  }
  await uiError(c,{name:'invalid.xlsx',mimeType:'application/octet-stream',buffer:Buffer.from('invalid')},422,/original two-sheet/)
  await uiError(c,'formula.xlsx',422,/Values only/)
  await screen(c,'formula',c.eq.locator('fieldset [role=alert]'))
  await uiError(c,'duplicate.xlsx',422,/Duplicate key/)
  await uiError(c,'H-approved.xlsx',409,/Fund, period or figures changed/)
  await language(c,false)
  await uiError(c,'precision.xlsx',422,/最多两位小数/)
  await uiError(c,'fixed.xlsx',409,/固定字段或运行金额已改动/)
  await screen(c,'fixed',c.eq.locator('fieldset [role=alert]'))
  await period(c,FEB)
  await uiError(c,'T-approved.xlsx',409,/基金、月份或取数已变/)
  const f=await template(c,'Feb')
  const x=await preview(c,'Feb-approved.xlsx',tCounts,false,f)
  check('金额全部相符仍受未锁账阻断',[x.blockers,await c.res.getByRole('alert').innerText()],
    [['Period open / 该期间尚未锁账'],'该期间尚未锁账'])
  await screen(c,'open',c.res.getByRole('alert'))
  await exportCheck(c,'Feb-result',x,f)
  await period(c,JAN)
  const blank=await preview(c,'T-template.xlsx',[0,0,80,0,12],false)
  check('零和非零均须提供外部依据',blank.rows.every(r=>r.applicable?
    r.reason==='no_amount'&&r.status==='missing'&&r.external===null&&r.delta===null:r.status==='not_applicable'))
  await title(c).click()
  check('折叠时销毁旧核对',[await c.res.count(),await exportBtn(c).count()],[0,0])
  await title(c).click()
  await period(c,JAN)
}

;(async()=>{
  try{await run()}catch(e){report.errors.push(['run',clean(e.message)])}
  try{await finish()}catch(e){report.errors.push(['finish',clean(e.message)])}
  report.finished=new Date().toISOString()
  save()
  console.log(JSON.stringify({checks:report.checks.length,failures:report.failures.length,errors:report.errors,
    downloads:report.downloads.length,screens:report.screens.length,run:path.relative(repo,work)}))
  if(report.failures.length||report.errors.length)process.exitCode=1
})()
