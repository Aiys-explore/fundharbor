// Run from chengxu: node tests/vehicles_ui08.cjs [candidate root]. No production writes.
'use strict'
const fs = require('node:fs')
const path = require('node:path')
const {createHash} = require('node:crypto')
const {spawn,execFileSync} = require('node:child_process')
const {once} = require('node:events')
const {createInterface} = require('node:readline')
const {isDeepStrictEqual:equal} = require('node:util')
const repo = path.resolve(__dirname,'..')
if (process.cwd()!==repo || process.argv.length>3) throw Error('Run from chengxu with at most one candidate path')
const root = fs.realpathSync.native(path.resolve(process.argv[2]||repo))
const py = path.join(root,'runtime','python.exe')
const qa = path.join(repo,'.qa','vehicles-accept08')
for (const dir of [path.dirname(qa),qa]) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir)
  if (fs.realpathSync.native(dir)!==dir) throw Error('Unsafe QA location')
}
const work = fs.mkdtempSync(path.join(qa,'run-'))
const out = name=>path.join(work,name)
fs.mkdirSync(out('temp'))
Object.assign(process.env,{TEMP:out('temp'),TMP:out('temp'),TMPDIR:out('temp'),PYTHONDONTWRITEBYTECODE:'1',CHROME_LOG_FILE:out('temp/chrome.log')})
const options={cwd:repo,windowsHide:true,env:process.env}
const {chromium}=require(require.resolve('playwright',{paths:[__dirname,path.join(process.env.USERPROFILE,'.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules')]}))
const sha=b=>createHash('sha256').update(b).digest('hex')
const files=['runtime/python.exe',...fs.readdirSync(path.join(root,'runtime')).filter(f=>f.endsWith('._pth')).map(f=>'runtime/'+f), ...['server.py','core.py','demo.py','deal_example.py','business.py',
  'team.py','flow.py','ledger.py','operations.py','vehicles.py','static/index.html','static/ui.js','static/ui.css'].map(f=>'app/'+f)]
const hashes=()=>Object.fromEntries(files.map(f=>[f,sha(fs.readFileSync(path.join(root,f)))]))
const D1='2025-12-30', MARK='2025-12-31', EXIT='2026-01-01', D2='2026-01-02', KEEL='Keel Opportunities'
const names={prepare:'经办01',review:'复核02',read:'只读04',ir:'分发03'}
const desktop={width:1440,height:960},phone={width:390,height:844}
const report={root,tests:Object.fromEntries(['vehicles_ui08.cjs','vehicles_fixture08.py'].map(f=>[f,sha(fs.readFileSync(path.join(__dirname,f)))])),observations:[],started:new Date().toISOString(),checks:[],failures:[],http:[],denials:[],screens:[],exports:[]}
let phase='启动',server,browser,url,origin,active,seed,before,first,second,ret
const safe=s=>String(s).replace(/https?:\/\/\S+|#[\w-]{16,}|(key|token|password)\s*[:=].*/gi,'[local]').slice(0,700)
const save=()=>fs.writeFileSync(out('results.json'),JSON.stringify(report,null,2)+'\n')
function step(next){phase=next;save();console.log(phase)}
function check(name,actual,want=true,required=false){
  const item={phase,who:active?.who,duty:active?.dutyName||'base',name}
  if(equal(actual,want)) {report.checks.push(item);return}
  report.failures.push({...item,actual,want});save()
  console.error('FAIL',phase,name,safe(JSON.stringify({actual,want})))
  if(required)throw Error(name)
}
function fixture(op,...extra){
  try{return JSON.parse(execFileSync(py,['-B',path.join(__dirname,'vehicles_fixture08.py'),op,work,root,...extra],
    {...options,encoding:'utf8',stdio:['ignore','pipe','pipe'],timeout:45000}))}
  catch(e){throw Error('fixture '+op+' '+safe(e.stderr?.trim().split(/\r?\n/).at(-1)||e.code))}
}
async function start(){
  console.log(path.relative(repo,work))
  report.build=hashes()
  seed=fixture('seed'); before=fixture('evidence')
  check('合成基金门槛与空载体历史',[seed.threshold,before.batches,before.log],[350000000,[],[]],true)
  server=spawn(py,['-B',path.join(root,'app/server.py'),'--headless','--demo','--data',out('demo')],options)
  server.stderr.on('data',()=>check('服务异常输出',true,false))
  url=await new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>reject(Error('服务启动超时')),35000)
    createInterface({input:server.stdout}).once('line',s=>{clearTimeout(timer);resolve(s.trim())})
    for(const e of ['error','exit']) server.once(e,()=>{clearTimeout(timer);reject(Error('服务启动失败'))})
  })
  if(!/^http:\/\/127\.0\.0\.1:\d+\/#[\w-]+$/.test(url))throw Error('非预期本机地址')
  origin=new URL(url).origin
  browser=await chromium.launch({channel:'chrome',headless:true,downloadsPath:out('temp'),env:process.env,
    args:['--disable-background-networking','--disable-sync','--no-proxy-server','--log-file='+out('temp/chrome.log')]})
  report.chrome=browser.version()
}
const allow=new Set(['status','session','training','state','ops','team_queue','switch_duty',
  ...['overview','preview','submit','detail','review','endorse','report','excel'].map(x=>'vehicle_'+x)])
const endpoint=r=>new URL(r.url()).pathname.slice(5)
const btn=(loc,name)=>loc.getByRole('button',{name,exact:true})
const action=(c,name)=>c.v.locator('[data-vehicle="'+name+'"]')
const field=(c,name,i=0)=>c.v.locator('[name="'+name+'"]').nth(i)
const tr=(c,zh,en)=>c.en?en:zh
const idle=c=>c.v.locator('[aria-busy=false]').waitFor()
async function call(c,ep,fn,want=200){
  active=c
  c.expected=want===200?null:ep
  try {
    const [r]=await Promise.all([c.p.waitForResponse(r=>endpoint(r)===ep),fn()])
    const body=r.headers()['content-type']?.includes('json')?await r.json():null
    if(want!==200){
      const attachment=!!r.headers()['content-disposition']
      report.denials.push({phase,who:c.who,duty:c.dutyName||'base',ep,status:r.status(),reason:safe(body?.error||''),attachment})
      if(ep==='vehicle_excel')check('拒绝导出时无附件头',attachment,false)
    }
    if(r.status()!==want)throw Error(ep+' HTTP '+r.status()+' expected '+want+' '+safe(body?.error||''))
    return body
  }finally{c.expected=null}
}
const vehicle=async(c,ep,fn,want)=>{
  const data=await call(c,'vehicle_'+ep,fn,want)
  await idle(c)
  return data
}
async function denied(c,op,args,want,reason){
  const ep='vehicle_'+op
  const data=await call(c,ep,()=>c.p.evaluate(async({ep,payload,marker})=>{
    const r=await fetch('/api/'+ep,{method:'POST',headers:{'Content-Type':'application/json',[marker]:'1'},body:JSON.stringify(payload)})
    await r.arrayBuffer()
  },{ep,marker:c.marker,payload:{fund:c.fund,asUser:c.id,asDuty:c.duty,...args}}),want)
  check(op+' 拒绝原因及无业务数据',[reason.test(data?.error||''),Object.keys(data||{})],[true,['error']])
}
async function language(c,en){
  active=c
  const locale=en?'en':'zh-CN'
  if(await c.p.locator('html').getAttribute('lang')!==locale)await c.p.locator('.locale:visible').first().click()
  await c.p.locator('html[lang="'+locale+'"]').waitFor()
  c.en=en
}
async function choose(c,fund){
  const state=await call(c,'state',()=>c.p.locator('.fundline select').selectOption(fund))
  await c.p.locator('[aria-busy=false] .fundline h1').filter({hasText:state.funds.find(f=>f.id===fund).name}).waitFor()
  c.fund=state.fund;c.duty=state.duty
  check('切换基金与岗位',[state.id,state.fund,state.role],[c.id,fund,c.who],true)
  return state
}
async function login(who){
  const p=await browser.newPage({viewport:desktop,serviceWorkers:'block',acceptDownloads:true,locale:'zh-CN',
    timezoneId:'Asia/Shanghai',reducedMotion:'reduce'})
  const c=active={p,who,v:p.locator('.fh-vehicles'),nav:p.locator('nav'),en:false}
  p.setDefaultTimeout(6500)
  p.on('pageerror',e=>check(who+' 页面异常',safe(e.message),''))
  p.on('console',m=>{if(/same key|unique .key.|duplicate key/i.test(m.text()))check(who+' 重复键',true,false)})
  p.on('response',r=>{
    if(!new URL(r.url()).pathname.startsWith('/api/'))return
    const ep=endpoint(r),status=r.status()
    report.http.push([phase,who,ep,status])
    if(status>=400 && !(status===401 && ep==='state'&&!c.id) && c.expected!==ep)check(who+' 非预期响应 '+ep,status,200)
  })
  await p.context().route('**/*',route=>{
    const req=route.request(),u=new URL(req.url()),ep=endpoint(req)
    if(u.origin!==origin || !(u.pathname.startsWith('/api/')?allow.has(ep):['/','/ui.js','/ui.css','/favicon.ico'].includes(u.pathname))){
      check(who+' 拦截非验收请求',u.origin===origin?u.pathname:'非回环地址','本机样例')
      return route.abort()
    }
    if(ep==='training')c.marker=Object.keys(req.headers()).find(k=>k.startsWith('x-')&&req.headers()[k]==='1')
    if(ep.startsWith('vehicle_')&&!c.expected){
      const body=req.postDataJSON()
      check(who+' '+ep+' 基金、用户和岗位',[body.fund,body.asUser,body.asDuty],[c.fund,c.id,c.duty])
    }
    if(ep==='vehicle_report'&&c.delay){
      const gate=c.delay
      c.delay=null
      return gate.then(()=>route.continue())
    }
    return route.continue()
  })
  const assets=['ui.js','ui.css']
  const responses=await Promise.all([...assets.map(f=>p.waitForResponse(r=>r.url()===origin+'/'+f)),p.goto(url)])
  for(const [i,f] of assets.entries())check(who+' HTTP 构建 '+f,sha(await responses[i].body()),report.build['app/static/'+f],true)
  await p.locator('.ids button').first().waitFor()
  const s=await call(c,'state',()=>p.locator('.ids button').filter({hasText:names[who]}).click())
  c.id=s.id;c.harbor=s.funds.find(f=>f.name==='Harbor I')?.id
  check('合成登录与样例基金',!!(c.id&&c.harbor&&c.marker&&seed.fund&&s.demo!==false),true,true)
  await p.locator('[aria-busy=false] .fundline .kicker').filter({hasText:names[who]}).waitFor()
  await choose(c,seed.fund)
  return c
}

async function screen(c,name,loc){
  await loc.evaluate(el=>el.scrollIntoView({block:'center',inline:'nearest',behavior:'instant'}))
  await c.p.evaluate(()=>new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done))))
  const layout=await loc.evaluate(el=>{
    const doc=document.documentElement,b=el.getBoundingClientRect()
    return {width:doc.clientWidth,scroll:doc.scrollWidth,left:Math.round(b.left),right:Math.round(b.right),
      visible:b.width>0&&b.height>0,lang:doc.lang}
  })
  const file=name+'-'+layout.lang+'-'+layout.width+'.png'
  check(name+' 视口与控件位置',layout.width===layout.scroll&&layout.left>=-1&&layout.right<=layout.width+1&&layout.visible)
  report.screens.push({file,who:c.who,...layout})
  await c.p.screenshot({path:out(file),animations:'disabled'})
}
async function date(c,at){
  const input=c.p.locator('.op-bar input[type=date]')
  await input.waitFor()
  if(await input.inputValue()!==at)await call(c,'ops',()=>input.fill(at))
  await c.p.locator('.op-log table').waitFor()
  check('运营查询日',await input.inputValue(),at)
}
async function open(c,at,{enter=true}={}){
  active=c
  const count=()=>report.http.filter(r=>r[1]===c.who&&r[2].startsWith('vehicle_')).length
  const calls=count()
  if(enter)await call(c,'ops',()=>btn(c.nav,tr(c,'基金运营','Operations')).click())
  await date(c,at)
  const investments=btn(c.p.locator('.op-tabs'),tr(c,'投资交易','Investments'))
  if(await investments.getAttribute('aria-pressed')!=='true')await investments.click()
  const toggle=action(c,'toggle')
  await toggle.waitFor()
  check('默认折叠，无预加载，无旧内容',[await toggle.getAttribute('aria-expanded'),count()-calls,await c.v.locator('fieldset').count()],['false',0,0])
  check('入口语言和日期',(await toggle.innerText()).includes(tr(c,'投资载体与穿透','Vehicles & look-through'))&&(await toggle.innerText()).includes(at))
  const s=await vehicle(c,'overview',()=>toggle.click())
  check('穿透目录日期及基金',[s.asof,s.fundName],[at,c.fund===seed.fund?KEEL:'Harbor I'])
  return s
}
async function duty(c,key){
  active=c
  const id=key?seed.duties[key]:''
  await btn(c.nav,tr(c,'协作','Team')).click()
  const select=c.p.locator('select[name=roleId]')
  await select.selectOption(id)
  const s=await call(c,'state',()=>btn(c.p,tr(c,'切换工作角色','Switch acting role')).click())
  c.duty=s.duty;c.dutyName=key||'base';c.limit=s.limit
  check('当前临时岗位 '+(key||'基础'),[s.duty,s.role,s.scope,s.limit],[id,key?'review':c.who,key?(key==='ledger'?'ledger':'operations'):'all',
    ({short:349999999,full:350000000,exitShort:249999999,exitExact:250000000})[key]??null],true)
  await c.p.locator('[aria-busy=false] .fundline').waitFor()
}
const fill=(c,key,val,i=0)=>field(c,key,i).fill(val)
const select=(c,key,val,i=0)=>field(c,key,i).selectOption(val)
const click=(c,name)=>action(c,name).click()
const stamp=b=>({id:b.id,stamp:b.stamp})
const detail=(c,no)=>vehicle(c,'detail',()=>action(c,'detail').filter({hasText:no}).click())
const back=c=>vehicle(c,'overview',()=>click(c,'back'))
const live=c=>vehicle(c,'report',()=>click(c,'report'))
const refresh=c=>vehicle(c,'overview',()=>btn(c.v,tr(c,'刷新','Refresh')).click())
const preview=c=>vehicle(c,'preview',()=>click(c,'preview'))
const denyRole=/权限|denied|No access/i
async function invalid(c,reason,status=422){
  const res=await vehicle(c,'preview',()=>click(c,'preview'),status)
  const alert=c.v.getByRole('alert')
  await alert.waitFor()
  const msg=await alert.innerText()
  check('错误提示 '+reason,[reason.test(msg),msg.trim()===res.error.split(' / ')[c.en?0:1],await action(c,'submit').count(),
    await field(c,'number').inputValue()],[true,true,0,'VH-RETURN'])
}
const edges=[['M','S','50'],['B','S','50'],['A','M','25'],['C','M','75']]
async function link(c,i,project,code,pct){
  if(i)await click(c,'add-link')
  await select(c,'project',project,i); await select(c,'vehicle',code,i);await fill(c,'percent',pct,i)
}
async function editor(c,catalog){
  await click(c,'new')
  await fill(c,'number','VH-RETURN');await fill(c,'ref','VH-PRIVATE Schedule 8')
  check('初始持股按钮禁用',await action(c,'add-stake').isDisabled())
  for(const [i,code] of [...'ABCDMS'].entries()){
    if(i)await click(c,'add-vehicle')
    await fill(c,'code',code,i);await fill(c,'name','Test '+code,i)
    await select(c,'kind','MS'.includes(code)?'spv':code==='D'?'direct':'parallel',i)
    await fill(c,'vehicleRef','VH-PRIVATE Register '+code,i)
    if(code==='A')await fill(c,'currency','USD',i)
    check('默认登记日 '+code,await field(c,'vehicleDay',i).inputValue(),D1)
  }
  await c.p.setViewportSize(phone)
  await screen(c,'editor',field(c,'name'))
  await language(c,true)
  await screen(c,'vehicles',field(c,'kind',3))
  check('英文无未翻译字段',/[\u3400-\u9fff]/.test(await c.v.innerText()),false)
  for(const [i,[owner,target,pct]] of edges.entries()){
    await click(c,'add-stake')
    await select(c,'owner',owner,i);await select(c,'target',target,i);await fill(c,'stakePercent',pct,i)
  }
  const cobalt=catalog.projects.find(p=>p.number==='IC-0').id
  check('可选项目',(await field(c,'project').locator('option').allTextContents()).sort(),['Choose','IC-0 · Cobalt','IC-1 · Juniper'])
  await link(c,0,cobalt,'S','80');await link(c,1,cobalt,'D','19.999999')
  await screen(c,'gap',action(c,'preview'))
  await invalid(c,/total 100%/)
  await screen(c,'error',c.v.getByRole('alert'))
  await fill(c,'percent','20',1)
  await select(c,'owner','S',2)
  await language(c,false)
  await invalid(c,/环路/)
  await screen(c,'cycle',c.v.getByRole('alert'))
  await select(c,'owner','A',2)
  await select(c,'vehicle','A',1)
  await invalid(c,/多条路径/)
  await select(c,'vehicle','D',1)
  await fill(c,'stakePercent','25.0000001',2)
  await invalid(c,/六位/)
  await fill(c,'stakePercent','25',2)
  check('两个 SPV 及项目合计各 100%',await c.v.locator('form .vh-ok').count(),3)
  await c.p.setViewportSize(desktop)
  const b=await preview(c)
  await screen(c,'preview',c.v.locator('.vh-facts'))
  return b
}
async function main(){
  await start()
  step('V01 交割前后项目范围')
  const m=await login('prepare')
  const empty=await open(m,'2024-12-31')
  check('交割前无项目和新建入口',[empty.projects.length,await action(m,'new').count()],[0,0])
  await language(m,true)
  check('空项目英语提示',(await m.v.innerText()).includes('No purchases posted'))
  const catalog=await open(m,D1,{enter:false})
  check('Keel 项目',catalog.projects.map(p=>p.name).sort(),['Cobalt','Juniper'])
  await language(m,false)
  step('V02 中英文录入与异常比例')
  const v=await editor(m,catalog)
  await amountsUI(m,v,D1)
  await workflow(m,v,catalog)
}
async function workflow(m,v,catalog){
  check('首次试算金额、已关联及未关联',[v.exposure,v.report.projects.map(p=>p.number),v.report.unassigned.map(p=>p.number)],[100000000,['IC-0'],['IC-1']])
  check('四条穿透链',v.report.projects[0].ultimate.map(r=>[r.path.join('/'),r.percent]),[['A/M/S','10'],['B/S','40'],['C/M/S','30'],['D','20']])
  step('V03 经办送审与退回')
  const sent=await vehicle(m,'submit',()=>click(m,'submit'))
  check('送审状态与提交内容',[sent.status,sent.data,sent.report],['pending',v.data,v.report])
  check('待复核无导出和自审按钮',[await action(m,'excel').count(),await m.v.locator('.vh-review').count()],[0,0])
  await denied(m,'review',{...stamp(sent),accept:true},403,denyRole)
  await denied(m,'excel',stamp(sent),409,/approved/i)
  const r=await login('review')
  await language(r,true)
  await open(r,D1)
  await detail(r,sent.number)
  await denied(r,'review',{...stamp(sent),accept:false,note:'   '},422,/required|text|填写|依据|空|check/i)
  check('无退回意见禁止退回',await action(r,'return').isDisabled())
  await fill(r,'note','  ')
  check('纯空格禁止退回',await action(r,'return').isDisabled())
  await fill(r,'note','VH-PRIVATE Check section 8')
  await screen(r,'return',action(r,'return'))
  ret=await vehicle(r,'review',()=>click(r,'return'))
  check('复核退回',[ret.status,ret.note,ret.reviewer,ret.maker],['returned','VH-PRIVATE Check section 8',r.id,m.id])
  await denied(r,'review',{...stamp(sent),accept:true},409,/changed/i)
  await denied(r,'excel',stamp(ret),409,/approved/i)
  await back(m)
  await detail(m,ret.number)
  await btn(m.v,'复制修订').click()
  check('修订保留登记并清空编号及依据',[await field(m,'number').inputValue(),await field(m,'ref').inputValue(),await m.v.locator('.vh-master').count()],['','',6])
  await fill(m,'number','VH-V1');await fill(m,'ref','VH-PRIVATE Annex V1')
  const v1=await preview(m)
  const p1=await vehicle(m,'submit',()=>click(m,'submit'))
  check('修订版更换 ID、继承原比例链',[p1.id!==sent.id,p1.priorSubmission,p1.report,p1.data.stakes],[true,sent.id,v1.report,sent.data.stakes])
  await back(r)
  await detail(r,p1.number)
  await fill(r,'note','VH-PRIVATE Approved V1')
  first=await vehicle(r,'review',()=>click(r,'approve'))
  check('经办与复核分岗',[first.status,first.required,first.maker,first.reviewer],['approved',false,m.id,r.id])
  await screen(r,'approved',r.v.locator('.vh-facts'))
  await denied(m,'preview',{data:{...first.data,day:EXIT,number:'VH-EXTRA',amount:1}},422,/fields|format|字段|格式/i)
  await history(m,r,catalog,p1)
}
async function history(m,r,catalog,p1){
  step('V04 历史快照与退出后重算')
  await denied(r,'review',{...stamp(p1),accept:true},409,/changed/i)
  await denied(r,'preview',{data:first.data},403,denyRole)
  await denied(r,'submit',{data:first.data,signature:first.signature},403,denyRole)
  await back(m)
  check('同日禁止新建',await action(m,'new').count(),0)
  await denied(m,'preview',{data:{...first.data,number:'VH-BACK'}},409,/later date/i)
  const old=await detail(m,'VH-V1')
  check('旧快照保留',[old.report,old.signature,old.seal],[first.report,first.signature,first.seal])
  await amountsUI(m,old,D1)
  await open(m,MARK,{enter:false})
  const marked=await live(m)
  await amountsUI(m,marked,MARK)
  check('跨日估值生效',[marked.live,marked.report.projects[0].amounts.value],[true,100000000])
  await open(m,EXIT,{enter:false})
  const sold=await live(m)
  await amountsUI(m,sold,EXIT)
  check('退出项目仍保留',[sold.id,sold.report.projects[0].amounts.received,sold.report.projects[0].amounts.realized],[first.id,250000000,150000000])
  await screen(m,'remeasured',m.v.locator('.vh-facts'))
  await denied(m,'excel',{...stamp(old),asof:EXIT},409,/reload/i)
  await denied(m,'excel',stamp(sold),409,/reload/i)
  await back(m)
  let release
  m.delay=new Promise(resolve=>{release=resolve})
  const delayed=m.p.waitForResponse(res=>endpoint(res)==='vehicle_report')
  try{
    await Promise.all([m.p.waitForRequest(req=>endpoint(req)==='vehicle_report'),click(m,'report')])
    await choose(m,m.harbor)
  }finally{release()}
  const response=await delayed
  const previousFund=await response.json()
  check('切至 Harbor I 后收到延迟的 Keel 报告',[response.status(),previousFund.report.fundName,previousFund.id],[200,KEEL,first.id])
  check('延迟响应未恢复旧报告',[await m.v.count(),await m.p.locator('.fundline h1').innerText()],[0,'Harbor I'])
  const other=await open(m,D2)
  await screen(m,'fund-switch',action(m,'toggle'))
  check('切换后没有 Keel 持股和记录',[other.batches.length,other.active,/Keel|Cobalt|Juniper|VH-/.test(await m.v.innerText())],[0,'',false])
  await denied(m,'detail',{id:first.id},404,/not found/i)
  await denied(m,'excel',stamp(first),404,/not found/i)
  await denied(m,'preview',{data:{...first.data,day:D2,number:'VH-CROSS'}},409,/posted projects/i)
  await choose(m,seed.fund)
  const latest=await open(m,D2)
  check('切回 Keel 后仅有本基金两版记录',[latest.active,latest.batches.map(b=>b.number)],[first.id,['VH-V1','VH-RETURN']])
  step('V05 新版双项目及授权门槛')
  await language(m,true)
  await vehicle(m,'detail',()=>click(m,'new'))
  check('复制上版保留六个载体、四条持股、两个直接权益',[await m.v.locator('.vh-master').count(),await m.v.locator('[name=owner]').count(),await m.v.locator('[name=project]').count()],[6,4,2])
  await fill(m,'number','VH-V2');await fill(m,'ref','VH-PRIVATE Annex V2')
  const juniper=catalog.projects.find(p=>p.number==='IC-1').id
  await link(m,2,juniper,'S','33.333333')
  await link(m,3,juniper,'D','66.666667')
  const sIndex=(await m.v.locator('[name=vehicle]').evaluateAll(els=>els.map(e=>e.value))).slice(0,2).indexOf('S')
  check('复制上版保留 Cobalt 直接份额',sIndex>=0,true,true)
  await fill(m,'percent','33.333333',sIndex);await fill(m,'percent','66.666667',1-sIndex)
  await amountsUI(m,await preview(m),D2,true,true)
  await click(m,'edit')
  await fill(m,'percent','80',sIndex);await fill(m,'percent','20',1-sIndex)
  const v2=await preview(m)
  await amountsUI(m,v2,D2,true)
  check('门槛恰好命中',[v2.required,v2.exposure,v2.previous],[true,350000000,first.id])
  await denied(m,'preview',{data:{...v2.data,allocations:v2.data.allocations.filter(a=>a.project===juniper)}},409,/previously linked/i)
  await denied(m,'submit',{data:{...v2.data,ref:'Changed'},signature:v2.signature},409,/changed/i)
  const pending=await vehicle(m,'submit',()=>click(m,'submit'))
  check('新版沿用及待审控制',[pending.status,pending.previous,await action(m,'excel').count(),await m.v.locator('.vh-review').count()],['pending',first.id,0,0])
  await denied(m,'submit',{data:v2.data,signature:v2.signature},409,/pending/i)
  await denied(m,'endorse',stamp(pending),403,denyRole)
  const waiting=await back(m)
  check('在审时旧版继续生效且不可另建',[waiting.active,await action(m,'new').count()],[first.id,0])
  await duty(m,'selfReview')
  await open(m,D2)
  await detail(m,'VH-V2')
  check('经办转复核无本人审批入口',await m.v.locator('.vh-review').count(),0)
  await denied(m,'endorse',stamp(pending),403,/independent/i)
  await denied(m,'review',{...stamp(pending),accept:false,note:'test'},403,/independent/i)
  await denied(m,'overview',{asof:D2,asDuty:''},409,/role changed/i)
  await duty(m,'')
  await open(m,D2)
  step('V06 查询、分发与临时复核')
  const q=await login('read')
  const qcat=await open(q,D2)
  check('只读无待审和退回',[qcat.batches.map(b=>b.number),await action(q,'new').count(),await action(q,'detail').count()],[['VH-V1'],0,1])
  await denied(q,'detail',{id:ret.id},404,/not found/i)
  await denied(q,'detail',{id:pending.id},404,/not found/i)
  await denied(q,'preview',{data:v2.data},403,denyRole)
  await denied(q,'submit',{data:v2.data,signature:v2.signature},403,denyRole)
  await denied(q,'review',{...stamp(pending),accept:true},403,denyRole)
  await denied(q,'endorse',stamp(pending),403,denyRole)
  await denied(q,'excel',stamp(first),403,denyRole)
  const i=await login('ir')
  check('分发岗无运营导航及载体面板',[await btn(i.nav,'基金运营').count(),await i.v.count()],[0,0])
  for(const [op,params] of [['overview',{asof:D2}],['detail',{id:first.id}],['report',{asof:D2}],['excel',stamp(first)],['review',{...stamp(pending),accept:true}]])
    await denied(i,op,params,403,denyRole)
  await duty(i,'ledger')
  await denied(i,'overview',{asof:D2},403,/scope/i)
  await call(i,'ops',()=>btn(i.nav,'基金运营').click())
  await i.p.locator('.op-tabs').waitFor()
  check('总账临时岗无投资交易页和穿透面板',[await btn(i.p.locator('.op-tabs'),'投资交易').count(),await i.v.count()],[0,0])
  await duty(i,'short')
  await open(i,D2);await detail(i,'VH-V2')
  await fill(i,'note','Insufficient limit')
  check('少一分钱不能退回或初审',[await action(i,'return').isDisabled(),await action(i,'endorse').isDisabled(),(await i.v.innerText()).includes('超出本次授权额度')],[true,true,true])
  await screen(i,'limit',i.v.locator('.vh-review'))
  await denied(i,'endorse',stamp(pending),403,/limit/i)
  await denied(i,'review',{...stamp(pending),accept:false,note:'Below'},403,/limit/i)
  await open(r,D2,{enter:false})
  await detail(r,'VH-V2')
  await denied(r,'review',{...stamp(pending),accept:true},409,/first review required/i)
  await duty(i,'full')
  await open(i,D2);await detail(i,'VH-V2')
  await fill(i,'note','VH-PRIVATE First V2')
  await i.p.setViewportSize(phone)
  await screen(i,'first-review',i.v.locator('.vh-review'))
  const endorsed=await vehicle(i,'endorse',()=>click(i,'endorse'))
  check('初审完成，禁止同人终审',[endorsed.first.reviewer,endorsed.first.duty,endorsed.status,await action(i,'approve').isDisabled()],[i.id,seed.duties.full,'pending',true])
  await denied(i,'review',{...stamp(endorsed),accept:true},403,/second reviewer/i)
  await vehicle(r,'endorse',()=>click(r,'endorse'),409)
  const stale=r.v.getByRole('alert')
  check('另一复核岗过时页面初审被阻止并显示英文',(await stale.innerText()).includes('Record or inputs changed'))
  await screen(r,'stale-review',stale)
  await back(r);await detail(r,'VH-V2')
  await fill(r,'note','VH-PRIVATE Final V2')
  await r.p.setViewportSize(phone)
  await screen(r,'final-review',r.v.locator('.vh-review'))
  second=await vehicle(r,'review',()=>click(r,'approve'))
  check('三人签核',[second.maker,second.first.reviewer,second.reviewer,second.status,second.signature],[m.id,i.id,r.id,'approved',pending.signature])
  await denied(r,'review',{...stamp(endorsed),accept:true},409,/changed/i)
  await r.p.setViewportSize(desktop)
  await duty(i,'')
  await denied(i,'detail',{id:second.id},403,denyRole)
  await verifyRead(q)
  await exportsAndAudit(m,r,i)
}
async function verifyRead(q){
  const visible=await refresh(q)
  check('查询岗仅见两版核准记录',visible.batches.map(x=>x.number),['VH-V2','VH-V1'])
  await language(q,true)
  const read=await detail(q,'VH-V2')
  await q.v.locator('.vh-report > details').first().locator(':scope > summary').click()
  check('查询岗脱敏且无导出和签核',[JSON.stringify(read).includes('VH-PRIVATE'),(await q.v.innerText()).includes('VH-PRIVATE'),await action(q,'excel').count(),
    await q.v.locator('.vh-review').count(),read.data.vehicles.some(v=>'ref' in v),['note','first','policy','endorsements','makerDuty','reviewDuty','priorSubmission'].some(k=>k in read)],[false,false,0,0,false,false])
  await screen(q,'redacted',q.v.locator('.vh-report > details').first())
  await amountsUI(q,read,D2,true)
  await denied(q,'excel',stamp(read),403,denyRole)
  const prior=await open(q,EXIT,{enter:false})
  check('查询日过滤未来审批',[prior.active,prior.batches.map(b=>b.number)],[first.id,['VH-V1']])
  const remeasured=await live(q)
  check('查询旧版重算无泄露',[remeasured.id,JSON.stringify(remeasured).includes('VH-PRIVATE'),await action(q,'excel').count()],[first.id,false,0])
  check('查询岗重算不返回导出审批额度','exportExposure' in remeasured,false)
  await amountsUI(q,remeasured,EXIT)
  const none=await open(q,'2025-12-29',{enter:false})
  check('核准生效之前无记录和报告',[none.active,none.batches.length,await action(q,'report').count()],['',0,0])
  await denied(q,'report',{asof:'2025-12-29'},404,/no approved/i)
}

// Fixed economics of the two Keel purchases, independent of application responses.
// Percentages are expressed in 1/800,000,000 shares, including the 1/8 A branch.
const metrics=['invested','cost','receivable','value','exit','collected','dividend','received','realized']
const labelsZh=['累计投资','剩余成本','在途退出款','估值','净退出对价','退出实收','分红','累计实收','已实现']
const labelsEn=['Invested','Cost','Receivable','Fair value','Net disposal','Exit cash','Dividends','Received','Realized']
const object=values=>Object.fromEntries(metrics.map((k,i)=>[k,values[i]]))
const values=a=>metrics.map(k=>a[k])
const pathOf=r=>r.path.join(' → ')
const cash=n=>n==null?'—':(n/100).toLocaleString('en-US',{minimumFractionDigits:2,maximumFractionDigits:2}).replace('-','−')
const amount=n=>n==null?null:n/100
const sumRows=rows=>object(metrics.map(k=>rows.some(r=>r.amounts[k]==null)?null:rows.reduce((s,r)=>s+r.amounts[k],0)))
const unit=800000000n
const pct=w=>(String(w*125n).padStart(10,'0').replace(/(\d{9})$/,'.$1').replace(/0+$/,'').replace(/\.$/,''))
const gcd=(a,b)=>b?gcd(b,a%b):a
function split(total,parts,number,level,rounding){
  const rows=parts.map(([path,w])=>({vehicle:path[0],path:[...path],percent:pct(w),amounts:{},tail:{}}))
  for(const k of metrics){
    const n=total[k]
    if(n===null){for(const r of rows)r.amounts[k]=null;continue}
    const remainders=parts.map(([,w],i)=>{
      const product=BigInt(n)*w
      rows[i].amounts[k]=Number(product/unit)
      return {i,rem:product%unit}
    })
    const count=n-rows.reduce((v,r)=>v+r.amounts[k],0)
    // Parts are declared in ascending code order. Stable ties award the earlier code.
    remainders.sort((a,b)=>Number(b.rem-a.rem))
    for(const {i} of remainders.slice(0,count)){rows[i].amounts[k]++; rows[i].tail[k]=1}
    for(const {i,rem} of remainders)if(rem){
      const r=rows[i],extra=r.tail[k]||0,g=gcd(unit,rem)
      rounding.push([number,level,labelsZh[metrics.indexOf(k)],r.vehicle,r.percent+'%',String(n),
        String(r.amounts[k]-extra),String(rem/g)+'/'+String(unit/g),extra,amount(r.amounts[k])])
    }
  }
  return rows
}
function oracle(at,both=false,probe=false){
  const rounding=[],projects=[],omitted=[]
  for(let i=0;i<2;i++){
    const number='IC-'+i,name=i?'Juniper':'Cobalt',sold=!i&&at>=EXIT
    const fv=at<MARK?null:at<EXIT?100000000:i?40000000:0
    const amounts=object([100000000,sold?0:100000000,0,fv,sold?250000000:0,sold?250000000:0,0,sold?250000000:0,sold?150000000:0])
    if(i&&!both){omitted.push({number,name,amounts});continue}
    const s=i||probe?33333333n:80000000n,d=unit-s*8n
    const direct=split(amounts,[['D',d],['S',s*8n]],number,'direct',rounding)
    const ultimate=split(amounts,[['AMS',s],['BS',s*4n],['CMS',s*3n],['D',d]],number,'ultimate',rounding)
    const bridge=['M','S'].map(vehicle=>{
      const rows=ultimate.filter(r=>r.path.includes(vehicle)),rolled=sumRows(rows)
      const directAmounts=vehicle==='S'?direct[1].amounts:null
      return {vehicle,path:vehicle==='S'?['S']:['M','S'],percent:pct(s*(vehicle==='S'?8n:4n)),
        amounts:rolled,direct:directAmounts,difference:directAmounts?object(metrics.map(k=>rolled[k]==null?null:rolled[k]-directAmounts[k])):null}
    })
    const sources=[number,'BUY-'+i,...(at>=MARK?['OPEN-FV-'+i]:[]),...(at>=EXIT?(i?['FV-B']:['EXIT-A','RECEIVE-A']):[])]
    projects.push({number,name,amounts,direct,ultimate,bridge,sources,valuation:fv?at>=EXIT?EXIT:MARK:''})
  }
  const totals=[...'ABCD'].map((vehicle,i)=>({vehicle,amounts:sumRows(projects.map(p=>p.ultimate[i]))}))
  return {projects,totals,omitted,rounding}
}
const sorted=rows=>[...rows].sort((a,b)=>JSON.stringify(a).localeCompare(JSON.stringify(b)))
const lines=rows=>rows.map(r=>[pathOf(r),r.percent+'%',...values(r.amounts).map(cash)])
const totalLines=rows=>rows.map(r=>[r.vehicle,...values(r.amounts).map(cash)])
const deltas=n=>[n,n,n===null?null:0,n,n===null?null:0]
async function matrix(scope){
  return scope.locator('tbody tr').evaluateAll(rows=>rows.map(row=>Array.from(row.cells,cell=>{
    const c=cell.cloneNode(true)
    c.querySelectorAll('sup').forEach(s=>s.remove())
    return c.textContent.trim()
  })))
}
async function expand(loc){
  if(await loc.getAttribute('open')===null)await loc.locator(':scope > summary').click()
}
async function amountsUI(c,b,at,both=false,probe=false){
  active=c
  const e=oracle(at,both,probe),root=c.v.locator('.vh-report'),labels=c.en?labelsEn:labelsZh
  await root.waitFor()
  const rootFacts=await root.locator('.vh-facts').innerText()
  check('报告基金、截止日、项目数及币种',[b.report.fund,b.report.asof,b.report.projects.length,b.report.currency],[seed.fund,at,e.projects.length,'CNY'])
  check('独立核算穿透汇总',b.report.totals,e.totals)
  check('界面全部汇总金额',await matrix(root.locator(':scope > .vh-scroll')),totalLines(e.totals))
  check('排除项目独立列示',b.report.unassigned.map(({number,name,amounts})=>({number,name,amounts})),e.omitted)
  check('界面未关联提示',await root.locator('details.vh-status').count(),e.omitted.length)
  if(b.live){
    check('重算日期、独立摘要及来源变化',[b.sourceChanged,b.reportHash!==b.signedReportHash],[at!==b.day,at!==b.day])
    const content=await root.innerText()
    check('重算报告呈现独立摘要和方案核准标记',[content.includes(b.reportHash),content.includes(tr(c,'结构已核准','Plan approved'))],[true,true])
    if(b.sourceChanged)check('重算报告提示来源已变',content.includes(tr(c,'项目来源已变化','Sources changed after approval')))
  }
  check('界面报告抬头、日期、审批金额',[KEEL,at,'CNY '+cash(both?350000000:100000000)].every(t=>rootFacts.includes(t)))
  check('界面签名可追溯',(await root.locator('.vh-hash').innerText()).includes(b.signature))
  for(const [i,p] of e.projects.entries()){
    const got=b.report.projects[i],box=root.locator('.vh-project').nth(i)
    await expand(box)
    const tables=box.locator(':scope > .vh-scroll')
    check(p.name+' 项目、估值日及九项金额',[got.number,got.name,got.valuation,got.amounts],[p.number,p.name,p.valuation,p.amounts])
    check(p.name+' 来源与凭证',sorted(got.source.map(x=>[x.number,x.seq??null,x.version])),sorted(p.sources.map(n=>[n,...before.sources[n]])))
    for(const [j,k] of ['ultimate','direct'].entries()){
      check(p.name+' '+k+' 逐行比例、金额和补差',got[k],p[k])
      check(p.name+' '+k+' 界面逐行金额',await matrix(tables.nth(j)),lines(p[k]))
      check(p.name+' '+k+' 零差异及缺估值',got[k+'Difference'],object(values(p.amounts).map(n=>n===null?null:0)))
      const supers=await tables.nth(j).locator('tbody tr').evaluateAll(rs=>rs.map(r=>Array.from(r.cells).slice(2).map(c=>c.querySelector('sup')?.textContent||'')))
      check(p.name+' '+k+' 界面余分上标',supers,p[k].map(r=>metrics.map(metric=>r.tail[metric]?'+1':'')))
    }
    check(p.name+' 逐层回汇',got.bridge,p.bridge)
    const bridge=box.locator('[data-vehicle=bridge]')
    const found=await bridge.count()
    check(p.name+' 逐层汇总入口',found,1)
    if(found){
      await expand(bridge)
      const matrices=bridge.locator('.vh-scroll')
      check(p.name+' SPV 回汇表',await matrix(matrices.first()),lines(p.bridge))
      if(probe&&i===0){
        const s=p.bridge[1]
        check('同余给 D 后 S 差一分',[s.direct.received,s.amounts.received,s.difference.received],[83333332,83333333,1])
        check('分差的来源及方向',await matrix(matrices.nth(1)),metrics.flatMap((k,j)=>s.difference[k]?[['S',labels[j],cash(s.direct[k]),cash(s.amounts[k]),'+1']]:[]))
        await screen(c,'spv-cent',matrices.last())
      }
    }
    check(p.name+' 界面勾稽',await matrix(tables.nth(2)),values(p.amounts).map((n,j)=>[labels[j],...deltas(n).map(cash)]))
    const refs=box.locator(':scope > details').last()
    await expand(refs)
    const sourceRows=await matrix(refs)
    check(p.name+' 界面逐条过账序号',sorted(sourceRows.map(r=>[r[0],r[4]])),sorted(p.sources.map(n=>{
      const [seq,version]=before.sources[n]
      return [n+' · R'+version,seq?'JE-'+String(seq).padStart(6,'0'):tr(c,'核准事项','Approved event')]
    })))
  }
  if(c.en)check('英文报告无未翻译中文',/[\u3400-\u9fff]/.test(await root.innerText()),false)
  report.numeric??=[]
  report.numeric.push({phase,who:c.who,asof:at,number:b.data.number,live:!!b.live,probe,totals:e.totals,rounding:e.rounding.length})
}
async function download(c,b,name){
  active=c
  const [attachment,r]=await Promise.all([c.p.waitForEvent('download'),c.p.waitForResponse(r=>endpoint(r)==='vehicle_excel'),click(c,'excel')])
  const file=name+'.xlsx'
  await attachment.saveAs(out(file))
  await idle(c)
  const digest=sha(fs.readFileSync(out(file)))
  check('实际下载文件名及内容 '+name,[attachment.suggestedFilename(),r.status(),sha(await r.body())],['FH-Vehicles-'+b.report.asof+'-'+b.id.slice(0,8)+'.xlsx',200,digest])
  const x=fixture('workbook',file)
  report.exports.push({file,who:c.who,number:b.number,date:b.report.asof,sha256:digest,sheets:Object.fromEntries(Object.entries(x).map(([n,rows])=>[n,rows.length-1]))})
  validateBook(x,b)
}
// VH-UI-01: require a visible, genuinely disabled control and the localized
// warning, even if direct HTTP permission checks would independently pass.
async function blockedExport(c,b,label,approved,expected){
  const button=action(c,'excel'),wasEnglish=c.en
  const evidence={case:label,cap:c.limit,exposure:b.exposure,exportExposure:b.exportExposure,
    asof:b.report.asof,live:!!b.live,ui:[],requests:0}
  report.observations.push(evidence)
  check(label+' 核准金额及低一分授权',[b.exposure,c.limit],[approved,expected-1])
  if(b.live)check(label+' 重算导出金额',b.exportExposure,expected)
  const track=req=>{if(endpoint(req)==='vehicle_excel')evidence.requests++}
  c.p.on('request',track)
  try {
    for(const en of [false,true]){
      await language(c,en)
      const text=tr(c,'当前穿透金额超过授权额度，无法导出。','Export unavailable. Exposure exceeds your delegated limit.')
      const bar=c.v.locator('fieldset > .vh-bar').first()
      const warnings=await bar.locator('[role=alert]:visible').allInnerTexts()
      const shown=await button.isVisible()
      const disabled=shown&&await button.isDisabled()&&await button.evaluate(el=>el.disabled)
      const row={lang:en?'en':'zh-CN',shown,disabled,warnings}
      evidence.ui.push(row)
      check(label+' '+row.lang+' 导出按钮可见、禁用、限额提示',[shown,disabled,warnings],[true,true,[text]])
      if(disabled)await button.evaluate(el=>el.click())
      await screen(c,label+'-limit',bar)
    }
  }finally{
    c.p.off('request',track)
    await language(c,wasEnglish)
  }
  check(label+' 禁用按钮未发出下载请求',evidence.requests,0)
}
async function exportAfterExit(c,logBefore,blocked){
  await back(c)
  const current=await live(c)
  check('同日重算使用 VH-V2',[current.id,current.live,current.report.asof],[second.id,true,D2])
  await blockedExport(c,current,'V2-live',350000000,350000000)
  await denied(c,'excel',{...stamp(current),asof:D2},403,/approval limit exceeded/i)

  await duty(c,'exitShort')
  await open(c,MARK)
  const pre=await live(c)
  check('退出前已核准和重算均在限额内',[pre.id,pre.exposure,pre.exportExposure,await action(c,'excel').isEnabled()],
    [first.id,100000000,100000000,true])
  await open(c,EXIT,{enter:false})
  const snapshot=await detail(c,'VH-V1')
  check('查询日改变后同一授权仍可导出原核准快照',
    [snapshot.id,snapshot.exposure,snapshot.report.asof,await action(c,'excel').isEnabled()],[first.id,100000000,D1,true])
  await back(c)
  const sold=await live(c)
  check('退出后仅更新重算金额，核准签字未变',
    [sold.id,sold.live,sold.report.asof,sold.report.projects[0].amounts.received,sold.signature,sold.signedReportHash],
    [first.id,true,EXIT,250000000,snapshot.signature,snapshot.reportHash])
  await blockedExport(c,sold,'V1-after-exit',100000000,250000000)
  await denied(c,'excel',{...stamp(sold),asof:EXIT},403,/approval limit exceeded/i)
  c.p.off('download',blocked.count)
  check('三次限额拒绝均未下载，未新增成功审计',[blocked.downloads,fixture('evidence').log],[0,logBefore])
  const deniedFiles=report.denials.filter(d=>d.phase===phase&&d.ep==='vehicle_excel'&&d.status===403)
  check('低于快照或重算金额一分均因额度不足拒绝',
    deniedFiles.map(d=>[d.duty,/approval limit exceeded/i.test(d.reason),d.attachment]),
    [['short',true,false],['short',true,false],['exitShort',true,false]])
  report.limitRecheck={denied:deniedFiles,downloads:blocked.downloads,auditEntriesBefore:logBefore.length,
    auditEntriesAfter:fixture('evidence').log.length}

  await duty(c,'exitExact')
  await open(c,EXIT)
  const exact=await live(c)
  const button=action(c,'excel')
  check('授权恰等于重算导出金额时按钮启用且无超限提示',
    [c.limit,exact.id,exact.exposure,exact.exportExposure,await button.isVisible(),await button.isEnabled(),await c.v.getByRole('alert').count()],
    [250000000,first.id,100000000,250000000,true,true,0])
  await screen(c,'V1-exact-limit',button)
  await download(c,exact,'V1-exact-limit')
}
async function exportsAndAudit(m,r,i){
  step('V07 核准快照、重算导出和审计')
  await amountsUI(r,second,D2,true)
  await download(r,second,'V2-signed')
  await language(m,false)
  const history=await refresh(m)
  check('退回版及两次核准完整保留',history.batches.map(b=>[b.number,b.status]),[['VH-V2','approved'],['VH-V1','approved'],['VH-RETURN','returned']])
  const rejected=await detail(m,'VH-RETURN')
  check('退回原版未变',[rejected.signature,rejected.note,rejected.seal,await action(m,'excel').count()],[ret.signature,ret.note,ret.seal,0])
  await back(m)
  const old=await detail(m,'VH-V1')
  check('新核准后旧版金额与签核不变',[old.report,old.signature,old.seal],[first.report,first.signature,first.seal])
  await download(m,old,'V1-signed')
  await open(m,EXIT,{enter:false})
  const asof=await live(m)
  check('旧查询日仍匹配原版',[asof.id,asof.signedReportHash,asof.sourceChanged],[first.id,first.reportHash,true])
  await download(m,asof,'V1-remeasured')
  await open(m,D2,{enter:false})
  const latest=await live(m)
  check('核准日重算一致',[latest.id,latest.report,latest.sourceChanged],[second.id,second.report,false])
  await amountsUI(m,latest,D2,true)
  await denied(m,'excel',{...stamp(asof),asof:D2},409,/reload/i)
  await duty(i,'short')
  await open(i,D2)
  const restricted=await detail(i,'VH-V2')
  const logBefore=fixture('evidence').log
  const blocked={downloads:0}
  blocked.count=()=>blocked.downloads++
  i.p.on('download',blocked.count)
  await blockedExport(i,restricted,'V2-snapshot',350000000,350000000)
  await denied(i,'excel',stamp(restricted),403,/limit/i)
  const exportButton=action(i,'excel')
  const enabled=await exportButton.isVisible()&&await exportButton.isEnabled()
  const observation={case:'限额少一分导出',enabled,downloads:0,cap:349999999,exposure:restricted.exposure}
  report.observations.push(observation)
  if(enabled){
    const count=()=>observation.downloads++
    i.p.on('download',count)
    await screen(i,'over-cap-button',exportButton)
    await vehicle(i,'excel',()=>click(i,'excel'),403)
    observation.status=403
    const alert=i.v.locator('.vh-caption [role=alert]')
    observation.message=await alert.innerText()
    check('限额不足导出提示',observation.message.includes('超过当前审批额度'))
    await screen(i,'over-cap-denied',alert)
    i.p.off('download',count)
    check('限额不足无下载事件',observation.downloads,0)
  }
  await exportAfterExit(i,logBefore,blocked)
  await duty(i,'')
  const audit=fixture('evidence')
  report.ledger={before:before.ledger,after:audit.ledger}
  check('事项、历史和过账逐表摘要未变',audit.ledger,before.ledger)
  check('无越基金写入、退回与核准均留痕',[audit.outside,audit.batches],[0,[ret,first,second].map(b=>[b.number,Number(b.status==='approved'),b.signature,b.seal])])
  const events=[['提交载体分摊',ret.number,'经办01',ret.signature],['退回载体分摊',ret.number,'复核02',ret.seal],
    ['提交载体分摊',first.number,'经办01',first.signature],['核准载体分摊',first.number,'复核02',first.seal],
    ['提交载体分摊',second.number,'经办01',second.signature],['初审载体分摊',second.number,'分发03',second.first.seal],
    ['核准载体分摊',second.number,'复核02',second.seal],...report.exports.map(x=>['导出载体穿透报告',x.number,names[x.who],x.sha256])]
  report.audit=audit.log
  check('成功日志逐项核对经办、退回、初终审及文件摘要',audit.log,events)
  step('V08 窄屏双语与切换')
  await narrow(m)
}
async function narrow(c){
  await c.p.setViewportSize(phone)
  for(const en of [false,true]){
    await language(c,en)
    const root=c.v.locator('.vh-report'),box=root.locator('.vh-project').nth(1)
    await expand(box)
    const scroller=box.locator(':scope > .vh-scroll').first()
    await screen(c,'paths',scroller)
    const bounds=await scroller.evaluate(el=>{
      el.scrollLeft=el.scrollWidth
      const rect=el.getBoundingClientRect(),row=el.querySelector('tbody tr'),last=row.lastElementChild.getBoundingClientRect()
      return [el.scrollWidth>el.clientWidth,el.scrollLeft>0,last.right<=rect.right+1,last.left>=row.firstElementChild.getBoundingClientRect().right-1]
    })
    check('窄屏宽表独立滚动并能看到末列',bounds,[true,true,true,true])
    await screen(c,'last-column',scroller)
    await scroller.evaluate(el=>{el.scrollLeft=0})
    await click(c,'toggle')
    check('收起后隐藏明细',await root.isVisible(),false)
    await click(c,'toggle')
    check('同基金同日展开保留原版',(await root.locator('h3').innerText()).includes('VH-V2'))
  }
  await c.p.setViewportSize(desktop)
  await language(c,false)
  await btn(c.p,'换身份').click()
  const state=await call(c,'state',()=>c.p.locator('.ids button').filter({hasText:'只读04'}).click())
  await c.p.locator('[aria-busy=false] .fundline .kicker').filter({hasText:'只读04'}).waitFor()
  const previous=c.id
  c.id=state.id;c.who='read';c.duty=state.duty;c.fund=state.fund
  check('换身份清空上个岗位界面',[state.role,await c.v.count(),(await c.p.locator('body').innerText()).includes('VH-PRIVATE')],['read',0,false])
  if(c.fund!==seed.fund)await choose(c,seed.fund)
  await denied(c,'overview',{asof:D2,asUser:previous},409,/身份|identity/i)
  await open(c,D2)
  const read=await detail(c,'VH-V2')
  check('换身份后按查询权限取数',[JSON.stringify(read).includes('VH-PRIVATE'),await action(c,'excel').count()],[false,0])
}
function validateBook(x,b){
  const both=b.number==='VH-V2',e=oracle(b.report.asof,both),cols=Object.fromEntries(x.Control.slice(1))
  const headers=['Control','Vehicles','Ownership','Sources','Direct','LookThrough','Reconciliation','Rounding','SPVBridge','ByVehicle','Unassigned']
  check('工作簿完整表单',Object.keys(x).sort(),headers.sort())
  const wanted={'基金 / Fund':KEEL,'基金 ID / Fund ID':seed.fund,'批次 / Batch':b.number,'批次 ID / Batch ID':b.id,
    '上版 / Prior approval':both?first.id:null,'生效 / Effective':both?D2:D1,'报告日 / As of':b.report.asof,
    '报告口径 / Scope':b.live?'查询日重算 / Remeasured':'核准快照 / Approved snapshot',
    '依据 / Reference':'VH-PRIVATE Annex '+(both?'V2':'V1'),'方案状态 / Plan status':'核准 / Approved',
    '项目来源变动 / Source change':b.live?'已变动 / Changed':'无 / None','核准金额快照 / Approved report SHA-256':both?second.reportHash:first.reportHash,
    '经办 / Preparer':'经办01','复核 / Reviewer':'复核02','核准时审批金额 CNY / Exposure':both?3500000:1000000,
    '初审门槛 CNY / Threshold':3500000,'快照 / Snapshot SHA-256':b.signature,'终审 / Decision SHA-256':b.seal,
    '报告 / Report SHA-256':b.reportHash,'导出依据 / Stamp':b.stamp,'复核意见 / Note':b.note,
    '范围外项目 / Unassigned':e.omitted.length}
  for(const [key,v] of Object.entries(wanted))check('Control '+key,cols[key],v)
  if(both)check('工作簿初审及授权',[cols['初审 / SHA-256'],cols['初审授权 / Duty'],cols['初审意见 / Note']],[second.first.seal,seed.duties.full,'VH-PRIVATE First V2'])
  check('载体登记及币种',x.Vehicles.slice(1),[...'ABCDMS'].map(k=>[k,'Test '+k,'MS'.includes(k)?'spv':k==='D'?'direct':'parallel',k==='A'?'USD':'CNY',D1,'VH-PRIVATE Register '+k]))
  check('直接比例及四条持股边',sorted(x.Ownership.slice(1).map(r=>[r[0],r[2],r[3]])),
    sorted([...edges.map(([a,t,p])=>[a,t,p+'%']),...e.projects.flatMap(p=>p.direct.map(r=>[r.vehicle,p.number,r.percent+'%']))]))
  const src=x.Sources.slice(1)
  check('XLSX 事项、版本与过账凭证',sorted(src.map(r=>[r[0],r[4],r[7],r[6]])),sorted(e.projects.flatMap(p=>p.sources.map(n=>[p.number,n,...before.sources[n]]))))
  check('XLSX 来源逐项摘要',src.every(r=>/^[a-f0-9]{64}$/.test(r[9])&&b.report.projects.find(p=>p.number===r[0])?.source.some(s=>s.hash===r[9]&&s.id===r[5]&&amount(s.amount)===r[8])))
  for(const [title,level] of [['Direct','direct'],['LookThrough','ultimate']]){
    check('XLSX '+title+' 路径及九项金额',x[title].slice(1),e.projects.flatMap(p=>p[level].map(r=>
      [p.number,r.vehicle,'Test '+r.vehicle,pathOf(r),r.percent+'%',...values(r.amounts).map(amount)])))
  }
  const metric=s=>s.split(' / ')[0]
  check('XLSX 逐项目勾稽',x.Reconciliation.slice(1).map(r=>[...r.slice(0,3),metric(r[3]),...r.slice(4,9)]),
    e.projects.flatMap(p=>metrics.map((k,j)=>[p.number,p.name,p.valuation||null,labelsZh[j],...deltas(p.amounts[k]).map(amount)])))
  check('XLSX 直接及最终层每笔余分',sorted(x.Rounding.slice(1).map(r=>[...r.slice(0,2),metric(r[2]),...r.slice(3)])),sorted(e.rounding))
  check('XLSX 逐层 SPV 回汇和分差',x.SPVBridge.slice(1).map(r=>[...r.slice(0,4),metric(r[4]),...r.slice(5)]),
    e.projects.flatMap(p=>p.bridge.flatMap(r=>metrics.map((k,j)=>[p.number,r.vehicle,pathOf(r),r.percent+'%',labelsZh[j],
      amount(r.amounts[k]),amount(r.direct?.[k]),amount(r.difference?.[k])]))))
  check('XLSX 穿透汇总',x.ByVehicle.slice(1),e.totals.map(r=>[r.vehicle,'Test '+r.vehicle,...values(r.amounts).map(amount)]))
  check('XLSX 未关联项目',x.Unassigned.slice(1).map(r=>[...r.slice(0,2),...r.slice(3)]),e.omitted.map(p=>[p.number,p.name,...values(p.amounts).map(amount)]))
}

main().catch(async e=>{
  const err=safe(e.stack||e)
  console.error(err);report.failures.push({phase,who:active?.who,error:err})
  if(active)await active.p.screenshot({path:out('failure.png'),timeout:3500}).catch(()=>{})
}).finally(async()=>{
  try {if(browser)await browser.close()}
  finally{
    if(server?.pid&&server.exitCode===null&&server.signalCode===null){const done=once(server,'exit');server.kill();await done}
    check('服务及浏览器已关闭',[!browser?.isConnected(),!server?.pid||server.exitCode!==null||server.signalCode!==null],[true,true])
    check('被测构建未中途变化',hashes(),report.build)
    report.ended=new Date().toISOString();save()
    console.log('checks',report.checks.length,'failures',report.failures.length,'denials',report.denials.length,'screens',report.screens.length,'exports',report.exports.length)
    if(report.failures.length)process.exitCode=1
  }
})
