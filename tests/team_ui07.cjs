// A07. node tests/team_ui07.cjs [unpacked FundHarbor directory]
// One headless Chrome, two independent sessions, one new local synthetic demo per run.
'use strict'
const fs = require('node:fs')
const path = require('node:path')
const {spawn} = require('node:child_process')
const {createInterface} = require('node:readline')
const {once} = require('node:events')
const {createHash} = require('node:crypto')
const {isDeepStrictEqual} = require('node:util')
const repo = path.resolve(__dirname,'..')
const root = path.resolve(process.argv[2] || repo)
const qa = path.join(repo,'.qa','team-ui7')
fs.mkdirSync(qa,{recursive:true})
const work = fs.mkdtempSync(path.join(qa,'run-'))
const out = name => path.join(work,name)
Object.assign(process.env,{TMP:work,TEMP:work,TMPDIR:work,PYTHONDONTWRITEBYTECODE:'1',NO_PROXY:'127.0.0.1,localhost'})
delete process.env.CX_ENGINE
delete process.env.CX_QA_PDF
const {chromium} = require('playwright')
const fund = 'Harbor I', manual = 'A07-JE-120', pay = 'A07-PAY', invoice = 'A07-INV', accrual = 'A07-ACC'
const desktop = {width:1440,height:900}, mobile = {width:390,height:844}
const names = {admin:'Admin 05',prepare:'Maker 01',review:'Reviewer 02',read:'Reader 04',ir:'Delivery 03'}
const labels = {admin:'Administrator',prepare:'Preparer',review:'Reviewer',read:'Read only',ir:'Distribution'}
const users = {}, duties = {}, clients = {}
const day = (offset=0) => new Date(Date.now()+8*3600000+offset*86400000).toISOString().slice(0,10)
const report = {test:'A07',root,fund,started:new Date().toISOString(),node:process.version,
  checks:[],failures:[],screens:[],http:[],denials:[],cleanup:{}}
let server, browser, launchURL, origin, fundId, c, page, team, dlg, phase='启动'
const save = () => fs.writeFileSync(out('results.json'),JSON.stringify(report,null,2)+'\n')
const clean = s => String(s).replace(/https?:\/\/\S+/g,'[demo]').replace(/[\w-]{30,}/g,'[id]').slice(0,700)
const source = () => Object.fromEntries(['static/ui.js','static/ui.css','team.py','business.py','demo.py','server.py','flow.py','ledger.py','operations.py']
  .map(f=>[f,createHash('sha256').update(fs.readFileSync(path.join(root,'app',f))).digest('hex')]))
function step(name) {phase=name;console.log(name);save()}
function context(client=c) {return {phase,session:client?.label,user:client?.who,role:client?.role}}
function fail(name,actual,expected,client) {
  report.failures.push({...context(client),name,actual,expected})
  console.error('FAIL',phase,name,JSON.stringify({actual,expected}).slice(0,400))
  save()
}
function check(name,actual,expected,required=false) {
  if(isDeepStrictEqual(actual,expected)) report.checks.push({...context(),name,actual})
  else {
    fail(name,actual,expected)
    if(required) throw Error('关联步骤停止 '+name)
  }
}
function use(label) {
  c=clients[label]; page=c.page; team=page.locator('.team-view'); dlg=page.getByRole('dialog')
}
const button = (name,scope=page) => scope.getByRole('button',{name,exact:true})
const click = (name,scope) => button(name,scope).click()
const nav = name => click(name,page.locator('nav'))
const field = (name,scope=dlg) => scope.locator('[name="'+name+'"]')
const row = (name,scope=team) => scope.locator('tbody tr').filter({hasText:name})
const batch = () => team.locator('.je-batch')
const visible = (text,scope=page) => scope.getByText(text,{exact:true}).first().waitFor()
const ready = () => team.locator('fieldset:enabled').waitFor({state:'attached'})
const close = async () => {await click('Close',dlg);await dlg.waitFor({state:'detached'})}
const api = r => new URL(r.url()).pathname
const endpoints = new Set(['status','state','training','session','team_admin','team_limit','duty_grant','duty_revoke',
  'switch_duty','team_queue','team_assign','team_endorse','ledger','manual','decision','resubmit','post','ops','op_preview','op_submit','op_review'])
const opsTypes = new Set(['accrue','invoice','pay'])
const writes = new Set(['team_limit','duty_grant','duty_revoke','switch_duty','team_assign','team_endorse',
  'manual','decision','resubmit','post','op_submit','op_review'])
async function start() {
  for(const file of ['runtime/python.exe','app/server.py','je-lock.json']){
    if(!fs.existsSync(path.join(root,file)))throw Error('缺少便携程序文件 '+file)
  }
  report.source=source()
  server=spawn(path.join(root,'runtime/python.exe'),['-B',path.join(root,'app/server.py'),'--headless','--demo','--data',out('demo')],
    {cwd:repo,windowsHide:true,env:process.env})
  report.serverPid=server.pid
  server.stderr.on('data',()=>fail('服务错误输出',true,false))
  launchURL=await new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>reject(Error('样例服务启动超时')),30000)
    function end(err,value){clearTimeout(timer);if(err)reject(Error(err));else resolve(value)}
    createInterface({input:server.stdout}).once('line',line=>end(null,line.trim()))
    server.once('error',()=>end('内置 Python 无法启动'))
    server.once('exit',()=>end('样例服务已退出'))
  })
  if(!/^http:\/\/127\.0\.0\.1:\d+\/#[\w-]+$/.test(launchURL)) throw Error('非回环样例服务')
  origin=new URL(launchURL).origin
  browser=await chromium.launch({headless:true,channel:'chrome',downloadsPath:work,env:process.env,
    args:['--disable-background-networking','--no-proxy-server']})
  report.chrome=browser.version()
  for(const label of ['A','B']){
    const p=await browser.newPage({viewport:desktop,serviceWorkers:'block',acceptDownloads:false,
      reducedMotion:'reduce',timezoneId:'Asia/Shanghai'})
    const client=clients[label]={label,page:p}
    p.setDefaultTimeout(9000)
    p.on('pageerror',e=>fail('页面错误',clean(e.message),'',client))
    p.on('request',req=>{
      // Store only booleans. No session values or training request bodies enter evidence.
      const ep=api(req).slice(5)
      if(!writes.has(ep))return
      const data=req.postDataJSON()
      const valid=[req.method()==='POST',data.fund===fundId,data.asUser===users[client.who],
        client.who==='admin'||data.asDuty===client.duty]
      if(!valid.every(Boolean))fail(ep+' 会话、基金和角色绑定',valid,[true,true,true,true],client)
      report.writes=(report.writes||0)+1
    })
    p.on('response',r=>{
      const route=api(r), status=r.status()
      if(route.startsWith('/api/'))report.http.push([phase,label,client.who,route,status])
      if(status>=400 && !(route==='/api/state'&&!client.who&&status===401) &&
          !(client.negative===route && [401,403,409,422].includes(status))) fail('HTTP '+route,status,200,client)
    })
    await p.context().route('**/*',route=>{
      const req=route.request(), u=new URL(req.url()), ep=u.pathname.slice(5)
      if(u.origin===origin && (['/','/ui.js','/ui.css','/favicon.ico'].includes(u.pathname) ||
        (u.pathname.startsWith('/api/') && endpoints.has(ep) &&
         (!['op_preview','op_submit'].includes(ep)||opsTypes.has(req.postDataJSON().data?.type)))))return route.continue()
      fail('拦截非验收请求',u.origin===origin ? u.pathname : '非样例地址','仅允许 A07',client)
      return route.abort()
    })
    await p.goto(launchURL)
    await p.locator('.ids button').first().waitFor()
    use(label); await language('en')
  }
}
async function stop() {
  if(browser) {
    await browser.close()
    report.cleanup.chromeClosed=!browser.isConnected()
  }
}
async function stopServer() {
  if(server?.pid && server.exitCode===null && server.signalCode===null){
    const done=once(server,'exit')
    server.kill()
    await done
  }
  report.cleanup.demoExited=!!server?.pid && (server.exitCode!==null || server.signalCode!==null)
}
async function response(endpoint,action,denial) {
  c.negative=denial?'/api/'+endpoint:null
  try{
    const [r]=await Promise.all([page.waitForResponse(r=>api(r)==='/api/'+endpoint),action()])
    const body=await r.json()
    if(denial){
      report.denials.push({...context(),endpoint,status:r.status(),error:clean(body.error)})
      check(endpoint+' 拒绝及原因',[r.status(),body.error?.split(' / ')[0]],denial,true)
    }else if(r.status()!==200)throw Error(endpoint+' HTTP '+r.status()+' '+clean(body.error))
    return body
  }finally{c.negative=null}
}
async function refreshed(endpoint,action,next) {
  const [result,state]=await Promise.all([response(endpoint,action),page.waitForResponse(r=>api(r)==='/api/'+next)])
  if(state.status()!==200)throw Error(next+' HTTP '+state.status())
  return [result,await state.json()]
}
async function language(lang) {
  if(await page.locator('html').getAttribute('lang')!==lang) await click(lang==='en'?'Switch to English':'切换到中文')
  await page.locator('html[lang="'+lang+'"]').waitFor()
}
async function badge(s) {
  c.role=s.admin?'admin':s.role
  c.duty=s.duty||''
  const kicker=page.locator('[aria-busy=false] .fundline .kicker').filter({hasText:names[c.who]})
  await kicker.waitFor()
  const text=await kicker.innerText()
  check('身份、角色和临时标识',[s.id===users[c.who],text.includes(labels[c.role]),text.includes('Temporary')],
    [true,true,!!s.duty],true)
}
async function login(who) {
  await language('en')
  if(c.who)await click('Switch profile')
  c.who=who
  let s=await response('state',()=>page.locator('.ids button').filter({hasText:names[who]}).click())
  await dlg.waitFor({state:'detached'})
  await page.locator('[aria-busy=false] .fundline .kicker').filter({hasText:names[who]}).waitFor()
  if(who==='admin'){
    for(const x of s.users)users[{'经办01':'prepare','复核02':'review','只读04':'read','分发03':'ir'}[x.name]]=x.id
    users.admin=s.id;fundId=s.funds.find(x=>x.name===fund).id
    check('管理员及独立业务人员',new Set(Object.values(users)).size,5,true)
    check('管理员菜单',await page.locator('nav button:visible').allInnerTexts(),['Access control','Activity','Team'])
  }else{
    const select=page.locator('.fundline select')
    if(await select.inputValue()!==fundId)s=await response('state',()=>select.selectOption(fundId))
    else if(s.fund!==fundId)s=await response('state',()=>click('Refresh'))
    await visible(fund,page.locator('.fundline'))
    check('样例登录后基础身份和基金',[s.fund===fundId,s.baseRole,s.role,s.duty,s.scope],[true,who,who,'','all'],true)
  }
  await badge(s)
  return s
}
async function openTeam() {
  if(await team.isVisible())await nav(c.role==='admin'?'Access control':'Overview')
  let data
  if(c.role==='admin'){
    data=await response('team_admin',()=>nav('Team'))
    await ready()
    const select=team.getByLabel('Fund for access')
    if(await select.inputValue()!==fundId)data=await response('team_admin',()=>select.selectOption(fundId))
    await ready()
    check('授权基金',await select.locator('option:checked').innerText(),fund,true)
  }else if(['prepare','review'].includes(c.role)) data=await response('team_queue',()=>nav('Team'))
  else await nav('Team')
  await ready()
  return data
}
async function switchTo(id,role,scope='all',limit=null) {
  const select=field('roleId',team)
  await select.selectOption(id)
  const [sw,s]=await refreshed('switch_duty',()=>click('Switch acting role',team),'state')
  await badge(s)
  await ready()
  check('切换角色回读和授权范围',[s.baseRole,s.role,s.scope,s.limit,s.duty===id,s.fund===fundId,
    sw.duty===id,await select.inputValue()===id],[c.who,role,scope,limit,true,true,true,true],true)
  return s
}

async function shot(name,lang='en',area=team) {
  await area.waitFor()
  const info=await area.evaluate(async el=>{
    await document.fonts.ready
    await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))
    const clipped=[],scroll=[],wrapped=[]
    for(const n of [el,...el.querySelectorAll('fieldset,.je-inner,.je-batch,.role-switch,.je-scroll,.je-filter,.flex,.stats,.stats>div,.linehead,.table,form,button,label,summary,h3')]){
      if(!n.clientWidth||n.scrollWidth<=n.clientWidth+1)continue
      if(!['auto','scroll'].includes(getComputedStyle(n).overflowX))clipped.push([n.className||n.tagName,n.clientWidth,n.scrollWidth])
      else if(n.matches('.table')){
        const pos=n.scrollLeft
        n.scrollLeft=n.scrollWidth
        const end=n.querySelector('th:last-child')
        scroll.push([end?.innerText,n.scrollLeft>0&&end?.getBoundingClientRect().right<=Math.min(n.getBoundingClientRect().right,innerWidth)+1])
        n.scrollLeft=pos
      }
    }
    for(const td of el.querySelectorAll('td,.stats b')){
      if(!td.clientWidth||!/^[-\d,]+\.\d\d$/.test(td.innerText.trim()))continue
      const range=document.createRange();range.selectNodeContents(td)
      if(new Set([...range.getClientRects()].map(r=>r.top)).size>1)wrapped.push(td.innerText)
    }
    const zh=el.innerText.split('\n').filter(x=>/[\u4e00-\u9fff]/.test(x)).map(x=>x.trim().slice(0,80))
    return {lang:document.documentElement.lang,width:innerWidth,doc:document.documentElement.scrollWidth,clipped,wrapped,scroll,zh}
  })
  const file=name+'.png'
  await page.screenshot({path:out(file),fullPage:area===team,animations:'disabled'})
  report.screens.push({...context(),file,...info})
  check(name+' 页面宽度、裁切、金额换行、可横滚末列',[info.doc<=info.width,info.clipped,info.wrapped,info.scroll.every(x=>x[1])],[true,[],[],true])
  check(name+' 语言和界面文字',[info.lang,lang==='en'?info.zh:!!info.zh.length],[lang,lang==='en'?[]:true])
  save()
}
async function threshold(amount) {
  const box=team.locator('details').filter({has:page.locator('[name=threshold]')})
  if(!await field('threshold',box).isVisible())await box.locator('summary').click()
  await field('threshold',box).fill(amount)
  await field('reason',box).fill('A07 synthetic threshold')
  const [policy,view]=await refreshed('team_limit',()=>click('Save threshold',box),'team_admin')
  await ready()
  const cents=amount?Math.round(Number(amount)*100):null
  check('门槛存储为分并刷新版本',[policy.threshold,view.threshold,view.version===policy.version],[cents,cents,true],true)
  check('门槛展示',await team.locator('.stats b').nth(1).innerText(),amount||'Off')
}
async function grant(key,who,scope,limit,start=day(-1),end=day(1),effective=true) {
  const box=team.locator('details').filter({has:page.locator('[name=uid]')})
  for(const [k,v] of Object.entries({uid:users[who],role:'review',scope}))await field(k,box).selectOption(v)
  for(const [k,v] of Object.entries({start,end,limit,reason:'A07 '+key}))await field(k,box).fill(v)
  const [d,view]=await refreshed('duty_grant',()=>click('Grant temporary role',box),'team_admin')
  await ready()
  const x=view.duties.find(a=>a.id===d.id)
  check('授权 '+key,[x?.uid===users[who],x?.role,x?.scope,x?.limit,x?.start,x?.end,x?.effective],
    [true,'review',scope,limit?Math.round(Number(limit)*100):null,start,end,effective],true)
  duties[key]=d.id
  check('授权对象 '+key,(await row('A07 '+key).locator('td').first().innerText()).includes(names[who]),true)
}
async function setup() {
  step('管理员 · 限时授权、日期与双人门槛')
  use('A');await login('admin')
  const empty=await openTeam()
  check('新建隔离样例无授权或派工',[empty.threshold,empty.duties,empty.assignments],[null,[],[]],true)
  check('基础角色范围',await field('uid',team).locator('option').allInnerTexts().then(x=>x.slice(1).sort()),
    Object.values(names).filter(n=>n!==names.admin).sort())
  await field('role',team).selectOption('ir')
  check('分发仅可选文件与分发且无额度输入',[await field('scope',team).locator('option').allTextContents(),await field('limit',team).count()],
    [['Select','Documents & delivery'],0])
  await field('role',team).selectOption('review')
  use('B');await login('read');await openTeam()
  check('清空样例下无可用临时角色',await button('Switch acting role',team).isDisabled(),true)
  use('A')
  await threshold('120.00')
  await grant('maker','prepare','ledger','')
  await grant('low','read','ledger','119.99')
  await grant('exact','read','ledger','120.00')
  await grant('opLow','read','operations','120.00')
  await grant('opFinal','ir','operations','120.01')
  await grant('expired','read','ledger','',day(-3),day(-2),false)
  await grant('future','read','all','',day(2),day(3),false)
  check('有效授权数、门槛及指派数',await team.locator('.stats b').allInnerTexts(),['5','120.00','0'])
  await shot('01-admin-en')
  await language('zh-CN');await page.setViewportSize(mobile)
  await visible('临时授权与复核规则',team); await visible('确认新增授权',team)
  await shot('02-admin-zh-390','zh-CN')
  await language('en');await shot('03-admin-en-390')
  await page.setViewportSize(desktop)
  use('B')
  step('只读 · 跨会话刷新角色列表')
  await click('Refresh team',team)
  await ready()
  const roles=field('roleId',team).locator('option')
  await roles.nth(3).waitFor({state:'attached',timeout:3500}).catch(e=>{if(e.name!=='TimeoutError')throw e})
  check('跨会话新增授权后，刷新协作信息同步角色菜单',[await roles.count(),await button('Switch acting role',team).isEnabled()],[4,true])
  await shot('00-reader-refresh-en')
  const latest=await response('state',()=>click('Refresh'))
  await ready()
  check('全局刷新后有效授权与实际角色列表', [latest.duties.length,await roles.count(),await button('Switch acting role',team).isEnabled()],[3,4,true])
}
async function createManual() {
  step('经办 · 手工凭证等于门槛，切岗与跨基金')
  use('B');await login('prepare')
  const item=await submitJournal(manual)
  await checkMaker(item)
}
async function submitJournal(number) {
  await response('ledger',()=>nav('Ledger'))
  await click('Manual entry')
  for(const [k,v] of Object.entries({number,day:'2026-01-31',memo:'A07 synthetic bank fee'}))await field(k).fill(v)
  for(const [i,name] of ['银行手续费','应付费用'].entries()){
    await field('account').nth(i).fill(name)
    await field('amount').nth(i).fill('120.00')
  }
  const [item]=await refreshed('manual',()=>click('Submit journal for review',dlg),'state')
  await dlg.waitFor({state:'detached'})
  check('经办提交借贷各 120 元',[item.creator===users.prepare,item.number,item.status,item.payload.amount],
    [true,number,'pending',12000],true)
  return item
}
async function checkMaker(item) {
  const q=await openTeam(),r=q.rows.find(x=>x.number===manual)
  check('等额进入初审',[q.threshold,r?.key==='action/'+item.id,r?.required,r?.amount,r?.scope,r?.version],
    [12000,true,true,12000,'ledger',1],true)
  await switchTo(duties.maker,'review','ledger')
  await openTask(manual,'First review')
  check('换岗不能初审本人凭证',await button('First review',batch()).count(),0)
  await click('Open workflow',batch())
  await click('Review',row(manual,page))
  await visible('You prepared this item. Another reviewer must approve it.',dlg)
  check('自审按钮不可用',await button('Approve',dlg).count(),0)
  await close()
  const select=page.locator('.fundline select')
  const other=await response('state',()=>select.selectOption({label:'Example Growth II'}))
  await badge(other)
  check('其他基金无临时授权',[other.role,other.duty,other.duties,other.items.some(x=>x.number===manual)],['prepare','',[],false])
  const otherTeam=await openTeam()
  check('其他基金门槛和待办独立',[otherTeam.threshold,otherTeam.rows.some(x=>x.number===manual)],[null,false])
  const back=await response('state',()=>select.selectOption(fundId))
  await badge(back)
  check('切回基金保留同一会话工作角色',back.duty===duties.maker,true)
  await openTeam();await switchTo('','prepare')
}
async function openTask(number,stage) {
  const tr=row(number)
  await visible(stage,tr)
  await click('Open task',tr)
  await visible(number,batch().locator('h3'))
}

async function refreshTeam() {
  const q=await response(c.role==='admin'?'team_admin':'team_queue',()=>click('Refresh team',team))
  await ready()
  return q
}
async function propose(who,options) {
  await click('Assign or hand off',batch())
  const select=field('uid',batch())
  if(options)check('仅可选独立且额度及范围足够的人员',
    (await select.locator('option').allTextContents()).slice(1).sort(),options.map(x=>names[x]).sort())
  await select.selectOption(who?users[who]:'')
  await field('reason',batch()).fill('A07 controlled handoff')
}
async function confirmAssignment(who) {
  const [result,q]=await refreshed('team_assign',()=>click('Confirm handoff',batch()),'team_queue')
  await ready()
  const next=q.rows.find(x=>x.key===result.key)
  check('移交后刷新持有人和版本',[result.assigned===(who?users[who]:''),next?.stamp===result.stamp,next?.assigned===result.assigned],
    [true,true,true],true)
  return result
}
async function removal(endpoint) {
  const form=team.locator('form.je-filter')
  await field('reason',form).fill('A07 end of cover')
  const [,view]=await refreshed(endpoint,()=>click('Confirm removal',form),'team_admin')
  await ready()
  return view
}
async function reviewManual(denial) {
  await nav('Reviews')
  await click('Review',row(manual,page))
  await visible('A07 synthetic bank fee',dlg)
  check('英文复核中心的样例内置科目',await dlg.locator('table').last().locator('tbody td:first-child').allInnerTexts(),
    ['Bank fees','Expenses payable'])
  await visible('120.00',dlg)
  await click('Approve',dlg)
  const box=dlg.getByRole('checkbox')
  check('终审前主动确认',await box.evaluate(n=>[n.required,n.checked]),[true,false])
  await box.check()
  const submit=()=>click('Confirm approval',dlg)
  if(denial){
    await response('decision',submit,denial)
    await visible(denial[1],dlg.getByRole('alert'))
    await close()
  }else{
    const [item]=await refreshed('decision',submit,'state')
    await dlg.waitFor({state:'detached'})
    check('独立终审、更新版本',[item.status,item.version,item.creator===users.prepare,item.reviewer===users.read],
      ['approved',2,true,true],true)
  }
}
async function endorse(number,stage='First review') {
  await openTask(number,stage)
  await click('First review',batch())
  const box=batch().getByRole('checkbox')
  check('初审确认框必选且初始未选',await box.evaluate(e=>[e.required,e.checked]),[true,false])
  if(number===manual){
    await language('zh-CN')
    await page.setViewportSize(mobile)
    await visible('确认初审',team);await visible('待初审',team)
    await shot('06-review-zh-390','zh-CN')
    await language('en');await visible('Confirm first review',team)
    await shot('07-review-en-390')
    await page.setViewportSize(desktop)
  }
  await box.check()
  const [r,q]=await refreshed('team_endorse',()=>click('Confirm first review',batch()),'team_queue')
  await ready()
  check(number+' 初审人与版本',[r.number,r.creator===users.prepare,r.endorsedBy===users.review,r.status,
    q.rows.find(x=>x.number===number)?.endorsedBy===users.review],[number,true,true,'pending',true],true)
  await visible('Final review',row(number))
  return r
}
async function handoff() {
  step('管理员解除指派 · 双会话旧版本拦截')
  await openTask(manual,'First review')
  await propose('review',['review','read'])
  const r=await confirmAssignment('review')
  await openTask(manual,'First review')
  await propose('read')
  await shot('04-handoff-en')
  use('A')
  const view=await refreshTeam()
  check('管理员仅看到任务标识与被指派人',[view.assignments.length,view.assignments[0]?.assigned===users.review,
    view.assignments[0]?.stamp===r.stamp,JSON.stringify(view).includes(manual),/amount|payload|lines|memo|number/.test(Object.keys(view.assignments[0]||{}).join(',')),
    (await team.innerText()).includes(manual)],[1,true,true,false,false,false])
  await click('Release assignment',team)
  const released=await removal('team_assign')
  check('管理员解除后无指派',released.assignments,[],true)
  use('B')
  await response('team_assign',()=>click('Confirm handoff',batch()),[409,'Task changed'])
  await visible('Task changed',team.getByRole('alert'))
  const updated=await refreshTeam(),fresh=updated.rows.find(x=>x.number===manual)
  check('旧指派未覆盖新版本',[fresh.stamp!==r.stamp,fresh.assigned],[true,''],true)
  step('复核岗 · 未初审拒绝终审，同人初终审拒绝')
  use('A');await login('review')
  await reviewManual([409,'First review required'])
  await openTeam()
  await team.getByRole('checkbox').check()
  check('仅看本人隐藏未指派的他人单据',await row(manual).count(),0)
  await team.getByRole('checkbox').uncheck()
  const first=await endorse(manual)
  check('初审改变任务版本标记',first.stamp!==fresh.stamp,true)
  await reviewManual([403,'A second reviewer is required'])
  use('B');await refreshTeam()
  await openTask(manual,'Final review')
  await propose('read',['read'])
  const assigned=await confirmAssignment('read')
  check('指派终审保留独立初审',assigned.endorsedBy===users.review,true,true)
  use('A');await reviewManual([403,'Assigned to another reviewer'])
}
async function enterReader() {
  const s=await login('read')
  await openTeam()
  const valid=[duties.low,duties.exact,duties.opLow].sort()
  check('只读仅可见本人与当期有效授权',[s.duties.map(x=>x.id).sort().join()===valid.join(),
    await field('roleId',team).locator('option').count(),await team.locator('table').count(),
    await button('Open task',team).count()],[true,4,0,0])
}
async function postManual(denial) {
  await response('ledger',()=>nav('Ledger'))
  await click('Review & post',row(manual,page))
  await dlg.getByRole('checkbox').check()
  const submit=()=>click('Confirm posting',dlg)
  if(denial){
    await response('post',submit,denial)
    await visible(denial[1],dlg.getByRole('alert'))
    await close()
    return
  }
  const [posted,gl]=await refreshed('post',submit,'ledger')
  await dlg.waitFor({state:'detached'})
  const entries=gl.entries.filter(e=>e.source===manual)
  check('总账一次入账及三方身份',[gl.month,gl.debit===gl.credit,entries.map(e=>[e.seq,e.amount,e.maker,e.reviewer,e.operator])],
    ['2026-01',true,[[posted.seq,12000,'经办01','只读04','复核02']]],true)
  report.journal={number:manual,seq:posted.seq,cents:entries[0].amount,first:'复核02',final:entries[0].reviewer,posted:entries[0].operator}
}
async function independentReview() {
  step('只读代岗 · 会话隔离、限额差一分、独立终审与过账')
  use('B');await enterReader()
  await shot('05-reader-en')
  await switchTo(duties.low,'review','ledger',11999)
  await reviewManual([403,'Approval limit exceeded'])
  await openTeam();await switchTo(duties.opLow,'review','operations',12000)
  check('运营代岗不得查看凭证协作任务',await row(manual).count(),0)
  check('运营代岗未返回手工凭证和总账入口',[await button('Ledger').count(),await button('Reviews').count(),await row(manual,page).count()],[0,0,0],true)
  await openTeam();await switchTo(duties.exact,'review','ledger',12000)
  use('A');await enterReader()
  check('同账号独立会话保留基础角色',await field('roleId',team).inputValue(),'')
  use('B')
  await team.getByRole('checkbox').check()
  await openTask(manual,'Final review')
  check('本人已获指派，不重复初审',[await button('First review',batch()).count(),
    (await batch().innerText()).includes(names.review), (await batch().innerText()).includes(names.read)],[0,true,true])
  await shot('08-final-en')
  await reviewManual()
  const q=await openTeam(),r=q.rows.find(x=>x.number===manual)
  check('终审后待过账重新派工',[r.status,r.version,r.endorsedBy,r.assigned,r.required],['approved',2,'','',false],true)
  await openTask(manual,'Post')
  await propose('review',['read','review'])
  await confirmAssignment('review')
  await postManual([403,'Assigned to another reviewer'])
  await revokeOpenSession()
  use('A');await login('review');await openTeam()
  await openTask(manual,'Post')
  await postManual()
  check('过账后退出协作队列',(await openTeam()).rows.map(x=>x.number),[])
}


async function revokeOpenSession() {
  step('管理员撤权 · 已打开的过账页失效')
  // B keeps the form open while session A revokes B's active role.
  await click('Review & post',row(manual,page))
  await dlg.getByRole('checkbox').check()
  use('A');await login('admin');await openTeam()
  await click('Revoke',row('A07 exact'))
  const view=await removal('duty_revoke')
  check('撤权后失效并保留审计痕迹',view.duties.filter(d=>d.id===duties.exact).map(d=>[d.effective,!!d.revoked]),[[false,true]])
  await visible('Revoked',row('A07 exact'))
  await shot('09-revoked-en')
  use('B')
  await response('post',()=>click('Confirm posting',dlg),[403,'Role expired'])
  await visible('Role expired',dlg.getByRole('alert'))
  await close()
  const s=await response('state',()=>click('Refresh'))
  await badge(s)
  check('撤权后刷新恢复只读角色',[s.role,s.duty,s.duties.some(d=>d.id===duties.exact)],['read','',false],true)
  await openTeam()
  check('撤权后角色菜单无失效授权',await field('roleId',team).locator('option').count(),3)
}
const opRow = number => row(number,page.locator('.op-log'))
const asof = '2026-11-02'
async function ops(date=asof) {
  if(await page.locator('.op-bar').isVisible())await nav('Overview')
  let data=await response('ops',()=>nav('Operations'))
  const at=page.locator('.op-bar input[type=date]')
  if(await at.inputValue()!==date)data=await response('ops',()=>at.fill(date))
  await page.locator('.op-log table').waitFor()
  await click('Expenses',page.locator('.op-tabs'))
  return data
}
async function submitOp(command,number,date,amount) {
  await click(command,page.locator('.op-bar'))
  const fields={number,day:date,ref:'Synthetic cover A07'}
  if(number===pay){
    await field('invoice').selectOption({label:invoice+' · 240.00'})
    fields.bank='A07-DEMO-PAY'
  }else{
    await field('plan').selectOption({label:'Annual audit · AUD-01'})
  }
  if(number===accrual)await field('period').selectOption('2026-10-31')
  else fields.amount=(amount/100).toFixed(2)
  for(const [key,val] of Object.entries(fields))await field(key).fill(val)
  const v=await response('op_preview',()=>click('Preview',dlg))
  check(number+' 运营试算（分）',[v.amount,v.day],[amount,date],true)
  const [item]=await refreshed('op_submit',()=>click('Submit for review',dlg),'ops')
  await dlg.waitFor({state:'detached'})
  await visible('Pending review',opRow(number))
  check(number+' 试算与提交一致',[item.creator===users.prepare,item.payload.signature===v.signature,item.status],[true,true,'pending'],true)
  return item
}
async function opDecision(number,post=false,denial) {
  await visible(post?'To post':'Pending review',opRow(number))
  await click('View',opRow(number))
  await dlg.locator('.op-hash').waitFor()
  if(number===pay)await visible('120.01',dlg)
  await click(post?'Check and post':'Approve',dlg)
  const box=dlg.getByRole('checkbox')
  check(number+' 核对前确认框未选',await box.evaluate(e=>[e.required,e.checked]),[true,false])
  await box.check()
  const submit=()=>click(post?'Confirm posting':'Confirm approval',dlg)
  const endpoint=post?'post':'op_review'
  if(denial){
    await response(endpoint,submit,denial)
    await visible(denial[1],dlg.getByRole('alert'))
    await close()
    return
  }
  const [result,s]=await refreshed(endpoint,submit,'ops')
  await dlg.waitFor({state:'detached'})
  await visible(post?'Posted':'To post',opRow(number))
  const record=s.records.find(x=>x.number===number)
  check(number+(post?' 过账':' 审批')+' 记录回读',
    [record?.status,record?.reviewer===users[number===pay?'ir':'review'],post?record.posted===result.seq:record.version===2],
    ['approved',true,true],true)
  return {result,s}
}
async function expenses() {
  step('运营经办与复核 · 样例审计费预提与发票')
  use('A');await login('admin');await openTeam();await threshold('')
  use('B');await login('prepare');await ops()
  await submitOp('Accrue expense',accrual,'2026-10-31',400000)
  use('A');await login('review');await ops()
  await opDecision(accrual);await opDecision(accrual,true)
  use('B');await ops()
  await submitOp('Reconcile invoice',invoice,'2026-11-01',24000)
  use('A');await ops()
  await opDecision(invoice);await opDecision(invoice,true)
  step('运营支付记录 · 120.01 元，审批限额差一分')
  await login('admin');await openTeam();await threshold('120.01')
  use('B');const before=await ops()
  check('登记前发票未结金额、费用余额（分）',[before.invoices.find(x=>x.number===invoice)?.remaining,before.feesDue],[24000,24000])
  const payment=await submitOp('Record payment',pay,asof,12001)
  const q=await openTeam(),task=q.rows.find(x=>x.number===pay)
  check('运营支付进入双人复核',[task?.scope,task?.required,task?.amount,task?.key==='action/'+payment.id],['operations',true,12001,true],true)
  await openTask(pay,'First review')
  await propose('ir',['review','ir'])
  await confirmAssignment('ir')
  use('A');await login('review')
  await openTeam();await openTask(pay,'First review')
  await response('ops',()=>click('Open workflow',batch()))
  await click('View',opRow(pay))
  await visible('120.01',dlg)
  await close()
  await openTeam();await endorse(pay)
  use('B');await login('read');await openTeam()
  await switchTo(duties.opLow,'review','operations',12000)
  await ops()
  await opDecision(pay,false,[403,'Approval limit exceeded'])
  await login('ir');await openTeam()
  check('分发基础角色无待办、总账和运营',[await team.locator('table').count(),await button('Ledger').count(),await button('Operations').count()],[0,0,0])
  await switchTo(duties.opFinal,'review','operations',12001)
  await openTask(pay,'Final review')
  await page.setViewportSize(mobile)
  await shot('10-operations-en-390')
  await page.setViewportSize(desktop)
  await ops()
  await opDecision(pay)
  const {result,s}=await opDecision(pay,true)
  const after=s.invoices.find(x=>x.number===invoice)
  check('仅扣一次现金及应付，发票剩余 119.99 元（分）',[before.cash-s.cash,s.feesDue,after?.remaining],[12001,11999,11999],true)
  report.payment={number:pay,seq:result.seq,cents:12001,first:'复核02',final:'分发03',cashBefore:before.cash,cashAfter:s.cash,remaining:after.remaining}
  check('支付过账后无待办',(await openTeam()).rows.map(x=>x.number),[])
  await switchTo('','ir')
  check('切回分发后移除运营入口',await button('Operations').count(),0)
}


async function audit() {
  step('操作记录 · 经办、两次签核、过账、移交和撤权')
  use('A')
  const state=await login('prepare')
  await nav('Activity')
  const events=state.history
  const expected=[
    ['管理05','新增临时授权',duties.exact,'A07 exact'],['只读04','切换工作角色',duties.exact,''],
    ['管理05','撤销临时授权',duties.exact,'A07 end of cover'],['管理05','审批门槛调整','120.01','A07 synthetic threshold'],
    ['经办01','提交记账凭证',manual,'R1'],['复核02','金额初审',manual,''],['只读04','通过记账凭证',manual,'R2'],
    ['复核02','总账过账',manual,'JE-'+String(report.journal.seq).padStart(6,'0')],
    ['经办01','提交运营事项',pay,'R1'],['复核02','金额初审',pay,''],['分发03','Ops · pay · approved',pay,'R2'],
    ['分发03','总账过账',pay,'JE-'+String(report.payment.seq).padStart(6,'0')]
  ]
  for(const [actor,action,ref,note] of expected){
    const hits=events.filter(e=>e.actor===actor&&e.action===action&&e.ref===ref)
    check(actor+' '+action+' '+([pay,manual].includes(ref)?ref:'授权与门槛'),[hits.length,hits[0]?.note.includes(note)],[1,true])
  }
  const id=state.items.find(x=>x.number===manual).id
  const transfers=events.filter(x=>x.action==='工作移交'&&x.ref==='action/'+id).reverse()
  check('手工凭证派工、管理员解除、终审与过账重新指派',transfers.map(x=>x.actor),['经办01','管理05','经办01','只读04'])
  for(const [key,reviewer] of [[manual,'Reader 04'],[pay,'Delivery 03']]){
    const rows=row(key,page.locator('main'))
    const actors=await rows.locator('td:nth-child(2)').allInnerTexts()
    check(key+' 英文审计页面仅各一步',actors.reverse(),['Maker 01','Reviewer 02',reviewer,key===manual?'Reviewer 02':'Delivery 03'])
    check(key+' 英文初审记录',await rows.getByText('First review recorded',{exact:true}).count(),1)
  }
  await language('zh-CN')
  check('中文页面两笔金额初审记录',await page.getByText('金额初审',{exact:true}).count(),2)
  await language('en')
  const other=await response('state',()=>page.locator('.fundline select').selectOption({label:'Example Growth II'}))
  check('另一基金没有本基金审计记录',other.history.some(x=>events.some(y=>y.seq===x.seq)),false)
}


async function raceAndReturn() {
  step('双会话并发初审 · 同一版本仅成功一次')
  const number='A07-RETRY'
  use('A');await login('prepare')
  await submitJournal(number)
  const below=(await openTeam()).rows.find(x=>x.number===number)
  check('低于门槛一分不要求初审',[below.amount,below.required],[12000,false])
  await visible('Review',row(number))
  use('B');await login('admin');await openTeam()
  await grant('retry','read','ledger','120.00')
  await threshold('120.00')
  const candidates=[]
  for(const [session,who] of [['A','review'],['B','read']]){
    use(session);await login(who);await openTeam()
    if(who==='read')await switchTo(duties.retry,'review','ledger',12000)
    const r=(await refreshTeam()).rows.find(x=>x.number===number)
    await openTask(number,'First review')
    await click('First review',batch())
    await batch().getByRole('checkbox').check()
    candidates.push({client:c,stamp:r.stamp,button:button('Confirm first review',batch())})
  }
  check('两人核对同一版本且门槛更新后原标记失效',
    [candidates[0].stamp===candidates[1].stamp,below.stamp!==candidates[0].stamp],[true,true],true)
  const outcomes=await Promise.all(candidates.map(async({client,button:confirm})=>{
    client.negative='/api/team_endorse'
    try{
      const [res]=await Promise.all([client.page.waitForResponse(r=>api(r)==='/api/team_endorse'),confirm.click()])
      const body=await res.json()
      if(res.ok())await visible('Final review',row(number,client.page.locator('.team-view')))
      else await visible('Task changed',client.page.getByRole('alert'))
      return {user:client.who,status:res.status(),correct:res.ok()?body.endorsedBy===users[client.who]:body.error?.startsWith('Task changed')}
    }finally{client.negative=null}
  }))
  report.race=outcomes
  check('并发首审一人成功，一人收到版本冲突',outcomes.map(x=>[x.status,x.correct]).sort(),[[200,true],[409,true]],true)
  use('A')
  const winner=outcomes.find(x=>x.status===200).user
  const first=(await refreshTeam()).rows.find(x=>x.number===number)
  check('刷新后初审人与成功会话一致',first.endorsedBy===users[winner],true)
  step('退回重提 · 新版本不沿用初审，撤权清除在途初审')
  await nav('Reviews')
  await click('Review',row(number,page))
  await click('Return',dlg);await field('note').fill('A07 version check')
  const [returned]=await refreshed('decision',()=>click('Confirm return',dlg),'state')
  await dlg.waitFor({state:'detached'})
  check('退回版本',[returned.status,returned.version],['returned',2],true)
  use('B');await login('prepare');await nav('Reviews')
  await page.locator('.tabs button').filter({hasText:'Returned'}).click()
  await click('Open',row(number,page))
  await click('Resubmit',dlg);await field('note').fill('A07 checked again')
  const [submitted]=await refreshed('resubmit',()=>click('Confirm resubmission',dlg),'state')
  await dlg.waitFor({state:'detached'})
  check('重新提交同一凭证',[submitted.status,submitted.version,submitted.id===returned.id],['pending',3,true],true)
  await login('read');await openTeam()
  await switchTo(duties.retry,'review','ledger',12000)
  const retry=(await refreshTeam()).rows.find(x=>x.number===number)
  check('重提重新要求初审',[retry.version,retry.required,retry.endorsedBy,retry.assigned],[3,true,'',''],true)
  await openTask(number,'First review')
  await click('First review',batch());await batch().getByRole('checkbox').check()
  const [done]=await refreshed('team_endorse',()=>click('Confirm first review',batch()),'team_queue')
  check('代岗复核重提新版本',[done.endorsedBy===users.read,done.version],[true,3],true)
  use('A');await login('admin');await openTeam()
  await click('Revoke',row('A07 retry'))
  await removal('duty_revoke')
  await login('review')
  const q=await openTeam(),current=q.rows.find(x=>x.number===number)
  check('撤权清除尚未终审的代岗签核',[current.required,current.endorsedBy,current.stamp!==done.stamp],[true,'',true],true)
  await openTask(number,'First review')
  await shot('11-retry-en')
  await nav('Reviews');await click('Review',row(number,page))
  await click('Approve',dlg);await dlg.getByRole('checkbox').check()
  await response('decision',()=>click('Confirm approval',dlg),[409,'First review required'])
  await close()
  const s=await response('state',()=>click('Refresh'))
  const history=s.history.filter(x=>x.ref===number).reverse()
  check('初审冲突没有写入重复审计记录',history.map(x=>x.action),['提交记账凭证','金额初审','退回记账凭证','重提记账凭证','金额初审'])
  check('两个版本初审人',history.filter(x=>x.action==='金额初审').map(x=>x.actor),[winner==='review'?'复核02':'只读04','只读04'])
  await nav('Activity')
  check('页面显示两个版本各一次初审',await row(number,page.locator('main')).getByText('First review recorded',{exact:true}).count(),2)
}

async function main() {
  console.log('A07',work)
  try{
    await start()
    await setup()
    await createManual()
    await handoff()
    await independentReview()
    await expenses()
    await audit()
    await raceAndReturn()
    const endFiles=source()
    check('本次运行构建一致',Object.keys(endFiles).filter(f=>endFiles[f]!==report.source[f]),[])
    check('业务写入发自独立会话',report.writes>0,true)
  }catch(e){
    fail('执行中断',clean(e.stack||e),'完整执行')
    if(page&&!page.isClosed())await page.screenshot({path:out('failure.png'),animations:'disabled',timeout:3000}).catch(()=>{})
  }finally{
    await stop().catch(e=>fail('关闭本次 Chrome',clean(e),'closed'))
    await stopServer().catch(e=>fail('退出本次样例服务',clean(e),'exited'))
    if(browser)check('关闭本次 Chrome',report.cleanup.chromeClosed,true)
    if(server?.pid)check('退出本次样例服务',report.cleanup.demoExited,true)
    report.finished=new Date().toISOString()
    report.result=report.failures.length?'FAIL':'PASS'
    save()
    console.log(report.result,report.checks.length,'checks,',report.screens.length,'screens,',report.failures.length,'failures')
    if(report.failures.length)process.exitCode=1
  }
}
main().catch(e=>{console.error(clean(e));process.exitCode=1})
