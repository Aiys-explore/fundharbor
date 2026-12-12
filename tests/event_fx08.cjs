// From chengxu: node tests/event_fx08.cjs [unpacked 0.8 program root]
'use strict'
const fs = require('node:fs')
const path = require('node:path')
const {spawn,execFileSync} = require('node:child_process')
const {createInterface} = require('node:readline')
const {once} = require('node:events')
const {createHash} = require('node:crypto')
const {isDeepStrictEqual:equal} = require('node:util')
const repo=path.resolve(__dirname,'..')
if (process.cwd()!==repo || process.argv.length>3) throw Error('Run in chengxu with at most one unpacked program path')
const root=path.resolve(process.argv[2] || repo)
const py=path.join(root,'runtime','python.exe')
const app=file=>path.join(root,'app',file)
const sha=data=>createHash('sha256').update(data).digest('hex')
const files=['static/ui.js','static/ui.css','server.py','core.py','schema.sql','demo.py','team.py','business.py',
  'flow.py','basis.py','fx_control.py','operations.py','carry.py','ledger.py','financials.py','close_control.py','je_workspace.py']
const build=()=>Object.fromEntries(files.map(file=>[file,sha(fs.readFileSync(app(file)))]))
const result={started:new Date().toISOString(),root,build:build(),test:sha(fs.readFileSync(__filename)),
  passed:[],failed:[],http:[],denied:[],screens:[],trials:[],postings:[],stages:[]}
const qa=path.join(repo,'.qa','event-fx08')
for(const folder of [path.dirname(qa),qa]){
  if(!fs.existsSync(folder)) fs.mkdirSync(folder)
  if(fs.realpathSync.native(folder)!==folder) throw Error('Unexpected linked QA directory')
}
const work=fs.mkdtempSync(path.join(qa,'run-'))
const out=(...paths)=>path.join(work,...paths)
for(const folder of ['temp','screens']) fs.mkdirSync(out(folder))
Object.assign(process.env,{TMPDIR:out('temp'),TEMP:out('temp'),TMP:out('temp'),CHROME_LOG_FILE:out('temp','chrome.log'),
  PYTHONDONTWRITEBYTECODE:'1',DEBUG:''})
const {chromium}=require(require.resolve('playwright',{paths:[__dirname,
  path.join(process.env.USERPROFILE,'.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules')]}))
const opts={cwd:repo,windowsHide:true,env:process.env}
const month='2026-01', zero='2026-01-15', gain='2026-01-16', adjust='2026-01-17', reverse='2026-01-18', end='2026-01-31'
const desktop={width:1440,height:980}, small={width:360,height:800}
const names={prepare:'经办01',review:'复核02',read:'只读04',ir:'分发03'}
const book='EV08',entity='Event USD 08',fundName='Event Fund 08'
const acc='carry_accrual',dist='distribution',release='carry_release'
const ticket=(day,eventDate=day!==end)=>({kind:'fx',book,day,eventDate})
const btn=(loc,name)=>loc.getByRole('button',{name,exact:true})
const save=()=>fs.writeFileSync(out('results.json'),JSON.stringify(result,null,2)+'\n')
let phase='初始数据',server,browser,url,origin,fund,active,m,r,q,ir
const safe=s=>String(s).replace(/https?:\/\/\S+/g,'[local]').replace(/[\w-]{32,}/g,'[digest]').slice(0,550)
function step(name){
  phase=name; result.stages.push({name,time:new Date().toISOString()}); save(); console.log(name)
}
function check(name,actual,expected=true,required=false){
  if(equal(actual,expected)){result.passed.push({phase,name,actual});return}
  result.failed.push({phase,name,actual,expected});save()
  console.error('FAIL',phase,name,safe(JSON.stringify({actual,expected})))
  if(required) throw Error(name)
}
const must=(name,actual,expected=true)=>check(name,actual,expected,true)
const hashOK=s=>typeof s==='string' && /^[a-f0-9]{64}$/.test(s)
function python(body){
  const code=String.raw`
from contextlib import closing
from pathlib import Path
import json,sys,sqlite3
work=Path(sys.argv[1]).resolve(strict=True)
assert work.parent==Path.cwd()/'.qa'/'event-fx08' and work.name.startswith('run-')
app=Path(sys.argv[2]).resolve(strict=True)
sys.path[:0]=[str(app),str(app/'engines')]
file=work/'demo'/'training.sqlite'
assert file.resolve().is_relative_to(work)
`+body
  try{
    return JSON.parse(execFileSync(py,['-B','-c','import sys;exec(sys.stdin.buffer.read().decode("utf8"))',work,app('')],
      {...opts,input:code,encoding:'utf8',timeout:60000,stdio:['pipe','pipe','pipe']}))
  }catch(e){throw Error('Fixture: '+safe(e.stderr?.trim().split(/\r?\n/).at(-1)||e.code))}
}
// Only the sample bootstrap, verified opening and paid-in capital precede the live HTTP sessions.
function seed(){
  return python(String.raw`
import business,core,demo,je_workspace,team
assert Path(core.__file__).resolve().parent==app
file.parent.mkdir()
with closing(core.connect(file)) as db:
    core.init(db)
    demo.setup(db)
    db.execute('begin immediate')
    owner=core.one(db,'select id,name,admin from users where admin=1')
    f=business.admin(db,owner,dict(name='Event Fund 08'),'fund')['id']
    users=[]
    for name,role in zip(('经办01','复核02','只读04','分发03'),('prepare','review','read','ir')):
        u=core.one(db,'select id,name,admin from users where name=?',name)
        business.admin(db,owner,dict(uid=u['id'],fund=f,role=role),'grant')
        users.append(u)
    business.dispatch(db,owner,'duty_grant',dict(fund=f,uid=users[0]['id'],role='review',scope='all',
                      start=team.today(),end=team.today(),reason='Synthetic dual-role test'))
    def call(i,ep,**p):
        return business.dispatch(db,users[i],ep,dict(fund=f,**p))
    def approve(a,post=False,op=False):
        call(1,'op_review' if op else 'decision',id=a['id'],version=1,accept=True)
        if post:call(1,'post',id=a['id'],version=2)
        return a['id']
    doc,control=je_workspace.load(db,f)
    assert not doc['stores']['books']
    doc['_rev']=1
    book='EV08'
    tb=dict(date='2025-12-31',status='verified',rows=[dict(code='100',cents=1000),dict(code='300',cents=-1000)])
    doc['stores'].update(books=[dict(id=book,name='Event USD 08',period_kind='month')],
        coa=[dict(book_id=book,code=code,name=name) for code,name in [('100','银行存款'),('300','期初权益')]],
        meta=[dict(id=1,book_id=book,key='historical_opening_tb',value=tb)])
    je_workspace.save(db,f,users[0]['id'],doc,control,'Synthetic opening')
    req=dict(book=book,day=tb['date'],kind='opening')
    state=call(0,'basis_state',**req)
    assert not state['issues']
    req.update(number='EV-OPEN',source='Synthetic TB',signature=state['signature'],holdings=[],
        rows=[dict(code='100',account='银行存款',currency='USD',native='10',usd='10',cny='70'),
              dict(code='300',account='期初权益',currency='USD',native='-10',usd='-10',cny='-70')])
    approve(call(0,'basis_submit',previewSignature=call(0,'basis_preview',**req)['signature'],**req),True)
    start='2026-01-01'
    def op(t,no,**kw):
        d=dict(type=t,number=no,ref='Synthetic contract',day=start,**kw)
        approve(call(0,'op_submit',data=d,signature=call(0,'op_preview',data=d)['signature']),op=True)
    ids=[]
    for kind,n in [('LP','30'),('GP','0.01')]:
        i=approve(call(0,'interest',code=kind+'08',name='Example '+kind,kind=kind,rate='0',effective=start,
                       commit=n,clause='Synthetic capital'))
        ids.append(i)
        op('kyc','EV-KYC-'+kind,interest=i,category='entity',owners='Example',identity='Demo',signer='Demo',
           suitability='Checked',screening='Checked',signed=start,expires='2027-12-31',clearance='passed')
    op('terms','EV-TERMS',gp=ids[1],interest=ids[0],carry='20',hurdle='0',catchup='0')
    p=dict(number='EV-CALL',quarter='2026-Q1',investment='30.01',fee=False,due=start)
    cap=approve(call(0,'capital',signature=call(0,'preview',**p)['signature'],**p))
    approve(call(0,'journal',capital=cap,interest=ids[0],day=start,source='EV-CASH',amount='30'),True)
    db.commit()
    print(json.dumps(dict(posted=db.execute('select count(*) from postings where fund=?',(f,)).fetchone()[0])))
`)
}
async function start(){
  must('期初和实缴已过账',seed().posted,2)
  server=spawn(py,['-B',app('server.py'),'--demo','--headless','--data',out('demo')],opts)
  server.stderr.on('data',()=>check('服务端异常输出',true,false))
  url=await new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>reject(Error('Loopback server timeout')),30000)
    server.once('error',()=>{clearTimeout(timer);reject(Error('Server spawn failed'))})
    server.once('exit',()=>{clearTimeout(timer);reject(Error('Server exited'))})
    createInterface({input:server.stdout}).once('line',line=>{clearTimeout(timer);resolve(line.trim())})
  })
  if(!/^http:\/\/127\.0\.0\.1:\d+\/#[\w-]+$/.test(url)) throw Error('Invalid demo server address')
  origin=new URL(url).origin
  browser=await chromium.launch({channel:'chrome',headless:true,env:process.env,downloadsPath:out('temp'),
    args:['--disable-background-networking','--disable-sync','--no-proxy-server','--log-file='+out('temp','chrome.log')]})
  result.chrome=browser.version()
}
async function stop(){
  try{await browser?.close()}finally{
    if(server?.pid && server.exitCode===null && server.signalCode===null){
      const done=once(server,'exit');server.kill();await done
    }
    check('浏览器、服务退出',[!browser?.isConnected(),!server?.pid||server.exitCode!==null||server.signalCode!==null],[true,true])
  }
}

const allowed=new Set(['status','session','training','state','ledger','je_overview','native_trial','basis_state','basis_preview',
  'basis_submit','basis_decide','decision','post','ops','op_preview','op_submit','op_review','op_void','op_return','switch_duty','financials','close'])
const endpoint=res=>new URL(res.url()).pathname.slice(5)
const idle=c=>c.p.locator('[aria-busy=false] .fundline .kicker').waitFor()
async function get(c,ep,act,want=200){
  active=c
  if(want!==200)c.denied=ep
  try{
    const [res]=await Promise.all([c.p.waitForResponse(x=>endpoint(x)===ep),act()])
    const data=await res.json()
    if(res.status()!==want) throw Error(ep+' '+res.status()+' expected '+want+' '+safe(data.error||''))
    if(want!==200){
      check(c.who+' '+ep+' 拒绝并说明原因 '+want,!!data.error)
      result.denied.push({phase,who:c.who,duty:!!c.duty,ep,status:want,error:safe(data.error)})
    }
    return {data,body:res.request().postDataJSON()}
  }finally{if(want!==200)c.denied=null}
}
const ui=async(...args)=>(await get(...args)).data
function api(c,ep,body={},want=200){
  return ui(c,ep,()=>c.p.evaluate(async({ep,marker,data})=>{
    const response=await fetch('/api/'+ep,{method:'POST',headers:{'Content-Type':'application/json',[marker]:'1'},
      body:JSON.stringify(data)})
    await response.arrayBuffer()
  },{ep,marker:c.marker,data:{...body,fund,asUser:c.id,asDuty:c.duty}}),want)
}
async function lang(c,en){
  const locale=en?'en':'zh-CN'
  if(await c.p.locator('html').getAttribute('lang')!==locale){
    await c.p.locator('.locale:visible').last().click()
    await c.p.locator('html[lang="'+locale+'"]').waitFor()
  }
}
async function login(who){
  const p=await browser.newPage({viewport:desktop,locale:'zh-CN',timezoneId:'Asia/Shanghai',reducedMotion:'reduce',
    acceptDownloads:false,serviceWorkers:'block'})
  const c=active={who,p,nav:p.locator('nav'),basis:p.locator('.fh-basis'),panel:p.locator('.op-panel'),duty:''}
  p.setDefaultTimeout(8000)
  p.on('pageerror',e=>check(who+' 前端异常',safe(e.message),''))
  p.on('response',res=>{
    if(!new URL(res.url()).pathname.startsWith('/api/'))return
    const ep=endpoint(res),status=res.status()
    result.http.push([phase,who,ep,status])
    if(status>=400 && c.denied!==ep && !(status===401 && ep==='state' && !c.id))check(who+' 非预期 '+ep,status,200)
  })
  await p.context().route('**/*',route=>{
    const req=route.request(),u=new URL(req.url()),ep=endpoint(req)
    if(u.origin!==origin || !(u.pathname.startsWith('/api/')?allowed.has(ep):['/','/ui.js','/ui.css','/favicon.ico'].includes(u.pathname))){
      check('拦截非验收请求',u.origin===origin?u.pathname:'非回环请求','仅限验收');return route.abort()
    }
    if(ep==='training')c.marker=Object.keys(req.headers()).find(k=>k.startsWith('x-')&&req.headers()[k]==='1')
    if(['basis_preview','basis_submit','basis_decide','decision','post','op_preview','op_submit','op_review','op_void','op_return','close'].includes(ep)){
      const d=req.postDataJSON()
      check(who+' '+ep+' 基金、身份和岗位',d.fund===fund && d.asUser===c.id && d.asDuty===c.duty)
    }
    return route.continue()
  })
  const [js]=await Promise.all([p.waitForResponse(x=>new URL(x.url()).pathname==='/ui.js'),p.goto(url)])
  must(who+' 加载目标前端',sha(await js.body())===result.build['static/ui.js'])
  await p.locator('.ids button').first().waitFor()
  await lang(c,false)
  let s=await ui(c,'state',()=>p.locator('.ids button').filter({hasText:names[who]}).click())
  c.id=s.id
  await idle(c)
  fund??=s.funds.find(x=>x.name===fundName)?.id
  must(who+' 登录',!!fund && !!c.id && !!c.marker)
  if(s.fund!==fund)s=await ui(c,'state',()=>p.locator('.fundline select').first().selectOption(fund))
  await idle(c)
  must(who+' 独立身份',[s.fund===fund,s.role,s.scope,s.duty],[true,who,'all',''])
  c.reviewDuty=s.duties.find(d=>d.role==='review')?.id
  return c
}
async function selfReview(ep,body){
  await api(m,ep,body,403)
  must('合成临时复核岗有效',!!m.reviewDuty)
  const ctx=await api(m,'switch_duty',{id:m.reviewDuty})
  m.duty=ctx.duty
  must(ep+' 已由同一人切为复核岗',[ctx.role,ctx.baseRole,m.duty===m.reviewDuty],['review','prepare',true])
  try{
    const denied=await api(m,ep,body,403)
    check(ep+' 切岗后仍拦截原经办',/独立|另一名|经办|independent/i.test(denied.error))
  }finally{
    const back=await api(m,'switch_duty',{id:''})
    m.duty=back.duty
    must('恢复经办岗',[back.role,m.duty],['prepare',''])
  }
}
async function snap(c,name,loc){
  await loc.evaluate(el=>el.scrollIntoView({block:'center',inline:'nearest',behavior:'instant'}))
  await c.p.evaluate(()=>new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done))))
  const metrics=await loc.evaluate(el=>{
    const d=document.documentElement,b=el.getBoundingClientRect()
    return {lang:d.lang,width:d.clientWidth,scroll:d.scrollWidth,left:Math.floor(b.left),right:Math.ceil(b.right),
      inView:b.width>0 && b.height>0 && b.top<innerHeight && b.bottom>0}
  })
  const file=name+'-'+metrics.lang+'-'+metrics.width+'.png'
  result.screens.push({file,who:c.who,...metrics})
  check(name+' 页面与控件未横向溢出',metrics.width===metrics.scroll && metrics.left>=-1 && metrics.right<=metrics.width+1 && metrics.inView)
  await c.p.screenshot({path:out('screens',file),animations:'disabled'})
}
async function lastColumn(c,name,table,expected){
  const last=table.locator('tbody tr td:last-child')
  const values=(await last.allInnerTexts()).map(x=>x.trim()).sort()
  check(name+' 窄屏末列金额',values,expected)
  const reachable=await table.evaluate(el=>{
    const cell=el.querySelector('tbody tr td:last-child')
    el.scrollLeft=el.scrollWidth
    const b=cell.getBoundingClientRect(),p=el.getBoundingClientRect()
    return b.left>=p.left-1 && b.right<=p.right+1 && b.right<=innerWidth+1
  })
  check(name+' 表格横向滚动可见末列',reachable)
  await snap(c,name+'-last',last.first())
}
async function ledger(c){
  active=c
  await lang(c,false);await idle(c)
  if(await btn(c.nav,'总账').getAttribute('aria-current')==='page') await btn(c.nav,'工作台').click()
  let s=await ui(c,'ledger',()=>btn(c.nav,'总账').click())
  const date=c.p.locator('.linehead input[type=month]')
  if(await date.inputValue()!==month)s=await ui(c,'ledger',()=>date.fill(month))
  must(c.who+' 账期和基金',[s.month,s.fund===fund],[month,true])
  return s
}
async function openFX(c,day,en=false){
  await ledger(c)
  const je=c.basis
  const overview=await ui(c,'je_overview',()=>c.p.getByRole('button',{name:/^多币种核算\s*JE 0092$/}).click())
  must('选中唯一合成主体',overview.books.map(b=>b.id),[book])
  await ui(c,'basis_state',()=>je.locator('.basis-title').filter({hasText:entity}).click())
  await je.locator('.basis-overview').waitFor()
  let s=await ui(c,'basis_state',()=>btn(je,'期末外币重估').click())
  const mode=je.getByRole('checkbox'),date=je.locator('.basis-toolbar input[type=date]')
  await je.locator('.basis-overview').waitFor()
  check('默认月末模式',[s.day,!!s.eventDate,await mode.isChecked()],[end,false,false])
  if(day!==end){
    await date.fill(day)
    await je.getByText('重估日必须为月末。',{exact:true}).waitFor()
    check('月末模式不接受月中日期',[await btn(je,'重新读取').isDisabled(),await je.locator('.basis-overview').count()],[true,0])
    const got=await get(c,'basis_state',()=>mode.check())
    s=got.data
    must('业务日请求和响应',[got.body.eventDate,s.eventDate,s.day,s.book],[true,true,day,book])
    await je.locator('.basis-overview').waitFor()
    check('中文业务日及月末提示',(await je.innerText()).includes('月中核对后，月末仍需核对。'))
    await lang(c,true)
    check('英文业务日及月末提示',(await je.innerText()).includes('Month-end review is still required.'))
    if(day===zero && (c!==m || !s.certificates?.length))await snap(c,'mode-'+day+'-'+c.who,je.locator('label.tick'))
  }
  await lang(c,en)
  check('切换语言保留日期和模式',[await mode.isChecked(),await date.inputValue()],[day!==end,day])
  return s
}
const gl=()=>api(r,'ledger',{month,precheck:true})
const operation=(type,day,number)=>({type,day,number,ref:'Synthetic LPA 08',...(type===dist?{amount:'100'}:{})})
async function blocked(day){
  for(const type of [acc,dist]){
    const data=operation(type,day,'BLOCK-'+type)
    for(const ep of ['op_preview','op_submit']){
      const denial=await api(m,ep,{data,...(ep==='op_submit'?{signature:'0'.repeat(64)}:{})},409)
      check(type+' '+ep+' 拒绝原因明确指向当日外币核对',denial.error.includes(day)&&/FX review/.test(denial.error))
    }
  }
}
async function submitFX({day,number,prior,target,rate}){
  step(number+' 试算和送审')
  const s=await openFX(m,day)
  must(number+' 无状态阻断',s.issues,[])
  must(number+' 现金强制重估',s.rows.map(x=>[x.currency,x.native,x.usd,x.cny,x.mandatory]),[['USD',1000,1000,prior,true]])
  const editor=m.basis.locator('fieldset'),input=editor.locator('.basis-rates input'),fields=editor.locator('.basis-source input')
  const noEntry=prior===target, amount=Math.abs(target-prior)
  await input.fill(rate)
  await fields.first().fill(number);await fields.last().fill('Synthetic fixing '+number)
  const {data:v,body:d}=await get(m,'basis_preview',()=>btn(editor,'试算分录').click())
  const preview=editor.locator('.basis-preview')
  await preview.waitFor()
  check(number+' 日期、状态签名、模式与来源',[v.day,d.eventDate,!!v.basis.eventDate,hashOK(s.signature),
    v.basis.signature===s.signature,d.signature===s.signature,v.basis.source,v.basis.rows[0].rate,hashOK(v.signature)],
    [day,day!==end,day!==end,true,true,true,'Synthetic fixing '+number,rate,true])
  must(number+' 汇差和原币',v.lines.map(l=>[l.account,l.dr_cr,l.native_cents,l.usd_cents,l.amount_cents]),
    noEntry?[]:[['银行存款','D',0,0,amount],['汇兑损益','C',0,0,amount]])
  check(number+' 目标和单边金额',[!!v.noEntry,v.amount,v.lines[0]?.prior??prior,v.lines[0]?.target??prior],
    [noEntry,amount,prior,target])
  result.trials.push({number,day,prior,target,rate,amount,noEntry,lines:v.lines.length})
  await snap(m,number+'-trial',preview)
  await m.p.setViewportSize(small)
  await lang(m,true)
  check('英文试算与汇率保留',[(await preview.innerText()).includes(noEntry?'No FX difference · No journal':'CNY '+(amount/100).toFixed(2)),
    await input.inputValue(),await m.basis.getByRole('checkbox').isChecked()],[true,rate,day!==end])
  await snap(m,number+'-submit',btn(editor,'Submit for review'))
  if(!noEntry)await lastColumn(m,number,preview.locator('.table'),Array(2).fill((amount/100).toFixed(2)))
  const params={...d,previewSignature:v.signature}
  const wrongRate=noEntry?'7.001':(Number(rate)+0.001).toFixed(3)
  const old=await api(m,'basis_submit',{...params,rows:[{...d.rows[0],rate:wrongRate}]},409)
  check('汇率改变一分钱使试算失效',/Recalculate/.test(old.error))
  await api(m,'basis_submit',{...params,signature:'0'.repeat(64)},409)
  if(noEntry){
    await api(m,'basis_preview',{...d,confirmNoChange:false},409)
    await api(m,'basis_preview',{...d,eventDate:false},409)
    for(const bad of ['true',1,null])await api(m,'basis_preview',{...d,eventDate:bad},422)
    await api(m,'basis_preview',{...d,day:gain},409)
    await api(q,'basis_preview',d,403)
    await api(r,'basis_submit',params,403)
    await api(ir,'basis_state',ticket(day),403)
  }
  const [{data:item,body}]=await Promise.all([get(m,'basis_submit',()=>btn(editor,'Submit for review').click()),
    ui(m,'state',()=>{}), ui(m,'ledger',()=>{})])
  check('提交与试算内容逐字段相同',equal(body,params))
  must('送审类型',[item.status,!!item.noEntry],['pending',noEntry])
  await api(m,'basis_submit',params,409)
  await m.p.setViewportSize(desktop)
  return {item,v,params}
}
async function noDifference(){
  const before=await gl()
  const {item}=await submitFX({day:zero,number:'EV-ZERO',prior:7000,target:7000,rate:'7.0000'})
  step('无汇差待审、切岗防自审')
  await blocked(zero)
  const approve={id:item.id,signature:item.signature,accept:true}
  await selfReview('basis_decide',approve)
  await api(q,'basis_decide',approve,403)
  await api(r,'basis_decide',{...approve,signature:'0'.repeat(64)},409)
  await api(r,'basis_decide',{...approve,accept:'true'},409)
  const read=await api(q,'basis_state',ticket(zero))
  check('查询岗无签名或底稿',[read.rows.length,'signature'in read,'certificates'in read,JSON.stringify(read).includes(item.signature)],
    [0,false,false,false])
  await r.p.setViewportSize(small)
  const s=await openFX(r,zero,true)
  const rec=s.certificates.find(x=>x.id===item.id)
  must('复核岗取得相同签名和业务日依据',[hashOK(item.signature),rec?.status,rec?.signature===item.signature,rec?.basis.eventDate,
    rec?.basis.rows[0].rate,rec?.maker===m.id,rec?.current],[true,'pending',true,true,'7.0000',true,true])
  const panel=r.basis.locator('details.basis-import').filter({hasText:'EV-ZERO'})
  check('复核页显示日期和业务日',(await panel.innerText()).includes(zero+' · Event date'))
  await btn(panel,'Approve no adjustment').click()
  await snap(r,'zero-confirm',btn(panel,'Confirm approval'))
  const [{body,data},refresh]=await Promise.all([get(r,'basis_decide',()=>btn(panel,'Confirm approval').click()),
    get(r,'basis_state',()=>{}),ui(r,'state',()=>{}),ui(r,'ledger',()=>{})])
  check('核准携带原签名及用户确认',[body.signature===item.signature,body.accept,data.status,data.noEntry],[true,true,'approved',true])
  await panel.locator('summary').filter({hasText:'Approved'}).waitFor()
  result.refresh={day:refresh.body.day,mode:refresh.body.eventDate??null,returned:!!refresh.data.eventDate,issues:refresh.data.issues,
    rows:refresh.data.rows.length}
  check('业务日签核刷新保留模式及余额',result.refresh,{day:zero,mode:true,returned:true,issues:[],rows:1})
  const shown=await r.basis.innerText()
  check('业务日签核后无错误月末提示',!/Month end only|请选月末最后一天/.test(shown))
  await snap(r,'zero-approved',panel.locator('summary'))
  await api(r,'basis_decide',approve,409)
  const verified=await api(r,'basis_state',ticket(zero))
  check('重新读取核准状态及签名',[verified.certificates[0].status,verified.certificates[0].signature===item.signature,
    verified.certificates[0].checker===names.review,verified.issues,verified.rows[0]?.cny],['approved',true,true,[],7000])
  const after=await gl()
  check('无汇差不产生凭证',[before.postedCount,after.postedCount,after.signature===before.signature],[2,2,true])
  await r.p.setViewportSize(desktop)
}
async function run(){
  console.log(path.relative(repo,work));save()
  try{
    await start()
    step('四岗登录和估值日校验')
    m=await login('prepare');r=await login('review');q=await login('read');ir=await login('ir')
    must('独立操作人',new Set([m.id,r.id,q.id,ir.id]).size,4)
    await blocked(zero)
    await noDifference()
    await remaining()
  }catch(e){
    const where=e.stack?.split(/\r?\n/).filter(l=>l.includes('event_fx08.cjs:')).slice(0,5).map(l=>l.trim())
    result.fatal={phase,error:safe(e.message),where}
    console.error(result.fatal)
    if(active && !active.p.isClosed())await active.p.screenshot({path:out('failure.png'),timeout:4000}).catch(()=>{})
  }finally{
    await stop()
    const current=build()
    result.changed=files.filter(f=>current[f]!==result.build[f])
    check('运行时构建文件一致',result.changed,[])
    result.finished=new Date().toISOString()
    process.exitCode=result.fatal||result.failed.length?1:0
    result.exit=process.exitCode
    save()
    console.log('passed',result.passed.length,'failed',result.failed.length,'fatal',!!result.fatal,'exit',result.exit)
  }
}

async function bookFX(spec,seq,block=true){
  const {item,v,params}=await submitFX(spec)
  const {day,number}=spec
  step(number+' 独立复核及过账')
  if(block)await blocked(day)
  await selfReview('decision',{id:item.id,version:1,accept:true})
  await api(q,'decision',{id:item.id,version:1,accept:true},403)
  await lang(r,false)
  await r.p.setViewportSize(desktop)
  await btn(r.nav,'复核中心').click()
  const state=await ui(r,'state',()=>btn(r.p,'刷新数据').click())
  const pending=state.items.find(x=>x.id===item.id)
  must('复核岗待审凭证、身份和签名',[pending?.creator===m.id,pending?.status,pending?.payload.signature===v.signature],
    [true,'pending',true])
  const row=r.p.locator('tr').filter({has:r.p.getByText(number,{exact:true})})
  const dlg=r.p.getByRole('dialog')
  await btn(row,'复核').click()
  await dlg.waitFor()
  const text=await dlg.innerText()
  check('复核抽屉日期、汇率来源及状态签名',[day,v.basis.source,v.basis.signature].every(x=>text.includes(x)))
  await snap(r,number+'-review',dlg)
  await btn(dlg,'通过复核').click()
  await dlg.locator('form.action input[type=checkbox]').check()
  const [approved]=await Promise.all([ui(r,'decision',()=>dlg.locator('form.action button[type=submit]').click()),ui(r,'state',()=>{})])
  await dlg.waitFor({state:'detached'})
  check('核准未过账',[approved.status,approved.reviewer===r.id,approved.version,(await gl()).postedCount],['approved',true,2,seq-1])
  if(block)await blocked(day)
  await selfReview('post',{id:item.id,version:2})
  await ledger(r)
  await btn(row,'核对过账').click()
  await r.p.setViewportSize(small)
  await dlg.locator('label.tick input').check()
  await snap(r,number+'-post',btn(dlg,'确认过账'))
  const [posted]=await Promise.all([ui(r,'post',()=>btn(dlg,'确认过账').click()),ui(r,'state',()=>{})])
  await dlg.waitFor({state:'detached'})
  await r.p.setViewportSize(desktop)
  check(number+' 序号',posted.seq,seq)
  await api(r,'post',{id:item.id,version:2},409)
  await api(m,'basis_submit',params,409)
  const ledgerNow=await gl()
  const entry=ledgerNow.entries.find(e=>e.source===number)
  check(number+' 总账快照复核',[entry?.day,entry?.seq,entry?.amount,entry?.maker,entry?.reviewer,entry?.operator,
    equal(entry?.lines,v.lines)],[day,seq,v.amount,names.prepare,names.review,names.review,true])
  const view=await api(q,'state')
  const read=view.items.find(x=>x.id===item.id)
  check(number+' 查询岗无签名和重估证据',!!read && !('basis'in read.payload) && !('signature'in read.payload))
  result.postings.push({number,day,seq:posted.seq,amount:v.amount})
  return v
}
async function ops(c,day,en){
  active=c
  await lang(c,false)
  await idle(c)
  if(await btn(c.nav,'基金运营').getAttribute('aria-current')==='page')await btn(c.nav,'工作台').click()
  await ui(c,'ops',()=>btn(c.nav,'基金运营').click())
  const date=c.p.locator('.op-bar input[type=date]')
  if(await date.inputValue()!==day)await ui(c,'ops',()=>date.fill(day))
  await c.p.locator('.op-log table').waitFor()
  await lang(c,en)
  check('运营界面截止日',await date.inputValue(),day)
}
async function trialUI(type,day,number,en,deny=false,c=m){
  await ops(c,day,en)
  const L=(zh,english)=>en?english:zh
  const isDist=type===dist,dlg=c.panel
  const tab=isDist?L('收益分配','Distributions'):L('Carry 条款','Carry terms')
  const name=isDist?L('发起分配','New distribution'):type===acc?L('计提 Carry','Accrue Carry'):L('冲回 Carry','Reverse Carry')
  await btn(c.p.locator('.op-tabs'),tab).click()
  await btn(c.p.locator('.op-bar'),name).click()
  const data=operation(type,day,number)
  for(const [k,val] of Object.entries(data))if(k!=='type')await dlg.locator('[name="'+k+'"]').fill(val)
  const {data:v,body}=await get(c,'op_preview',()=>btn(dlg,L('试算与核对','Preview')).click(),deny?409:200)
  check(number+' 业务类型与日期',[body.data.type,body.data.day],[type,day])
  await c.p.setViewportSize(small)
  if(deny){
    const error=dlg.locator('[tabindex="-1"]').filter({hasText:day}).last()
    await error.waitFor()
    const message=await error.innerText()
    check(number+' 界面拒绝并标注估值日',message.includes(day) && message.includes(en?'FX review':'重估') && v.error.includes(day))
    check('阻断时无提交按钮',await btn(dlg,L('提交复核','Submit for review')).count(),0)
    await snap(c,number+'-blocked',error)
    await c.p.keyboard.press('Escape');await dlg.waitFor({state:'detached'})
    await c.p.setViewportSize(desktop)
    return
  }
  await dlg.locator('.op-hash').waitFor()
  check('运营试算签名在界面可核对',hashOK(v.signature)&&(await dlg.locator('.op-hash').innerText()).includes(v.signature))
  const summary=dlg.locator(isDist?'.op-stats':'.basis-box').first()
  const display=await summary.innerText()
  check('试算摘要包含金额',display.includes(((isDist?v.carry:v.delta)/100).toFixed(2)))
  await snap(c,number+'-trial',summary)
  const last=isDist?['14.00','86.00']:[(v.target/100).toFixed(2)]
  await lastColumn(c,number,dlg.locator('.table').first(),last)
  await lang(c,!en)
  check('运营切换语言保留原签名',(await dlg.locator('.op-hash').innerText()).includes(v.signature))
  await snap(c,number+'-submit',btn(dlg,en?'提交复核':'Submit for review'))
  return v
}
function validateTrial(v,expected){
  const {type,day,data:{number}}=v
  const actual=Object.fromEntries(Object.keys(expected).map(k=>[k,v[k]]))
  check(number+' 金额按分复算',actual,expected)
  check(number+' 估值证据和试算签名',[hashOK(v.signature),hashOK(v.valuationEvidence),'valuationEvidence'in v],
    [true,type!==release,type!==release])
  const total=side=>v.lines.filter(x=>x.dr_cr===side).reduce((n,l)=>n+l.amount_cents,0)
  check(number+' 借贷各计',[total('D'),total('C')],[expected.amount,expected.amount])
  if(type===dist){
    check('分配逐户守恒',v.rows.map(x=>[x.code,x.principal,x.carry,x.carryIn,x.due]).sort(),
      [['GP08',0,0,1400,1400],['LP08',3000,1400,0,8600]])
  }else{
    check(number+' 费用与负债方向',v.lines.map(x=>[x.account,x.dr_cr,x.amount_cents]),[
      ['业绩报酬费用',type===acc?'D':'C',expected.amount],['预提业绩报酬',type===acc?'C':'D',expected.amount]])
  }
  result.trials.push({number,type,day,...actual,hasValuation:hashOK(v.valuationEvidence)})
}
async function quote(day,nav,carry,suffix){
  const a=await api(m,'op_preview',{data:operation(acc,day,'Q-ACC-'+suffix)})
  const d=await api(m,'op_preview',{data:operation(dist,day,'Q-DIST-'+suffix)})
  validateTrial(a,{nav,prior:0,target:carry,delta:carry,amount:carry})
  validateTrial(d,{amount:10000,principal:3000,preferred:0,carry:1400})
  check('同一天共用核准证据',a.valuationEvidence===d.valuationEvidence)
  return [a,d]
}

async function postOp(type,day,number,en,expected,seq){
  step(number+' 运营试算、复核与过账')
  const v=await trialUI(type,day,number,en)
  validateTrial(v,expected)
  const expired=await api(m,'op_submit',{data:v.data,signature:'0'.repeat(64)},409)
  check('无效运营签名不能送审',/Preview expired/.test(expired.error))
  // Capture the reload triggered by submission before attempting a separate role change.
  const [reloaded,{body,data:item}]=await Promise.all([
    m.p.waitForResponse(x=>endpoint(x)==='ops'),
    get(m,'op_submit',()=>btn(m.panel,en?'提交复核':'Submit for review').click())
  ])
  must('送审后的运营刷新仍使用经办岗',reloaded.status(),200)
  await m.panel.waitFor({state:'detached'})
  await m.p.setViewportSize(desktop)
  must('界面送审与试算完全一致',[equal(body.data,v.data),body.signature===v.signature,item.status,item.version,
    item.payload.signature===v.signature,item.creator===m.id], [true,true,'pending',1,true,true])
  await selfReview('op_review',{id:item.id,version:1,accept:true})
  await api(q,'op_review',{id:item.id,version:1,accept:true},403)
  await ops(r,day,en)
  const L=(zh,eng)=>en?eng:zh
  const row=r.p.locator('.op-log tbody tr').filter({hasText:number})
  for(const post of [false,true]){
    await row.filter({hasText:post?L('待过账','To post'):L('待复核','Pending review')}).waitFor()
    await btn(row,L('查看','View')).click()
    const dlg=r.panel
    await dlg.locator('.op-hash').waitFor()
    check('复核或过账抽屉签名与试算一致',(await dlg.locator('.op-hash').innerText()).includes(v.signature))
    await btn(dlg,post?L('核对过账','Check and post'):L('通过','Approve')).click()
    const box=dlg.locator('form input[type=checkbox]')
    check('需主动确认复核内容',[await box.isChecked(),await box.evaluate(x=>x.required)],[false,true])
    await box.check()
    const confirm=btn(dlg,post?L('确认过账','Confirm posting'):L('确认通过','Confirm approval'))
    await r.p.setViewportSize(small)
    await snap(r,number+(post?'-post':'-review'),confirm)
    const approved=await ui(r,post?'post':'op_review',()=>confirm.click())
    await dlg.waitFor({state:'detached'})
    await r.p.setViewportSize(desktop)
    if(post){
      check('过账序号',approved.seq,seq)
      result.postings.push({day,number,seq:approved.seq,amount:v.amount})
    }else{
      check('他人核准，估值证据和内容不变',[approved.status,approved.version,approved.reviewer===r.id,
        approved.payload.valuationEvidence===v.valuationEvidence,approved.payload.signature===v.signature],
        ['approved',2,true,true,true])
      await selfReview('post',{id:item.id,version:2})
    }
  }
  await row.filter({hasText:L('已过账','Posted')}).waitFor()
  await api(r,'post',{id:item.id,version:2},409)
  const read=await api(q,'ops',{asof:day})
  const entry=read.records.find(x=>x.id===item.id)
  check('只读运营记录隐藏签名和估值证据',!!entry && !('signature'in entry.payload) && !('valuationEvidence'in entry.payload)
    && !JSON.stringify(read).includes(v.signature) && !(v.valuationEvidence && JSON.stringify(read).includes(v.valuationEvidence)))
  return v
}
async function monthBlock(label,visual=false){
  step(label+' 月末独立核对')
  await blocked(end)
  const s=await gl()
  check('业务日核准不替代月末检查',s.hardStops?.some(x=>x.includes(end) && x.includes('FX review required')))
  const denied=await api(r,'close',{month,precheck:s.precheck,signature:s.signature,acceptWarnings:true},409)
  check('接受全部警告也不能绕过月末 FX',denied.error.includes(end)&&denied.error.includes('FX review required'))
  const after=await gl()
  check('快照和锁期未变',[after.cutoff,after.signature===s.signature,after.precheck===s.precheck],['',true,true])
  if(visual){
    await ledger(r)
    const dlg=r.p.getByRole('dialog')
    await btn(r.p,'锁定账期').click()
    await dlg.waitFor()
    check('中文锁期框明确外币阻断',(await dlg.innerText()).includes('期末外币重估'))
    await snap(r,'month-block',dlg)
    await r.p.setViewportSize(small)
    await lang(r,true)
    const msg=await dlg.innerText()
    check('英文锁期框显示截止日且不能确认',[msg.includes('FX review required'),msg.includes(end),await dlg.locator('form input[type=checkbox],form button.ink').count()],[true,true,0])
    await snap(r,'month-block',dlg)
    await r.p.keyboard.press('Escape')
    await dlg.waitFor({state:'detached'})
    await r.p.setViewportSize(desktop)
  }
}
async function remaining(){
  step('无汇差已核准后放行')
  const old=await quote(zero,10000,1400,'SAME')
  await monthBlock('无汇差')
  const held=await holdTrials()
  await bookFX({day:zero,number:'EV-CENT',prior:7000,target:7001,rate:'7.001'},3,false)
  step('同日补记一分钱后重试旧签名')
  await rejectHeld(held)
  const fresh=await quote(zero,10001,1400,'SAME')
  const rec=(await api(r,'basis_state',ticket(zero))).certificates[0]
  check('旧无汇差记录保留且已失效',[rec.status,rec.current],['approved',false])
  for(const [i,v] of old.entries()){
    const next=fresh[i]
    check(v.type+' 同参同金额，估值证据和签名已变',[equal(v.data,next.data),v.amount===next.amount,
      next.valuationEvidence!==v.valuationEvidence,next.signature!==v.signature],[true,true,true,true])
    const error=await api(m,'op_submit',{data:v.data,signature:v.signature},409)
    check('旧试算失效原因',/Preview expired/.test(error.error))
  }
  await blocked(gain)
  await trialUI(acc,gain,'WAIT-ACC',false,true)
  await trialUI(dist,gain,'WAIT-DIST',true,true)
  await bookFX({day:gain,number:'EV-GAIN',prior:7001,target:7200,rate:'7.2'},4)
  await quote(gain,10200,1440,'GAIN')
  await postOp(acc,gain,'EV-ACCRUE',true,{nav:10200,prior:0,target:1440,delta:1440,amount:1440},5)
  await bookFX({day:adjust,number:'EV-FIVE',prior:7200,target:7205,rate:'7.205'},6)
  await postOp(acc,adjust,'EV-PLUS',false,{nav:10205,prior:1440,target:1441,delta:1,amount:1},7)
  const repeat=await api(m,'op_preview',{data:operation(acc,adjust,'EV-REPEAT')},409)
  check('调整后未变化不重复计提',repeat.error.includes('No adjustment'))
  step('次日无 FX 核对，限制计提和分配，允许冲回')
  await blocked(reverse)
  await postOp(release,reverse,'EV-REVERSE',false,{nav:10205,prior:1441,target:0,delta:-1441,amount:1441},8)
  check('冲回后余额清零',(await api(r,'ops',{asof:reverse})).carryBalance,0)
  await monthBlock('月中汇差及次日冲回',true)
  const fx=await bookFX({day:end,number:'EV-END',prior:7205,target:7400,rate:'7.4'},9)
  await quote(end,10400,1480,'END')
  await postOp(dist,end,'EV-DIST',true,{amount:10000,principal:3000,preferred:0,carry:1400},10)
  await postOp(acc,end,'EV-RESIDUAL',false,{nav:400,prior:0,target:80,delta:80,amount:80},11)
  await reconcile(fx)
}

// The same signer keeps an old distribution preview open in a second independent session.
// Both amounts remain identical after the one-fen FX entry. The evidence must still expire.
async function holdTrials(){
  step('保留旧页面、待核准分配和待过账计提')
  const c=await login('prepare')
  must('第二会话同一经办人、独立上下文',c.id===m.id && c.p.context()!==m.p.context())
  const open=await trialUI(dist,zero,'EV-OLD-UI',false,false,c)
  const pending=[]
  for(const [type,number] of [[dist,'EV-OLD-D'],[acc,'EV-OLD-A']]){
    const data=operation(type,zero,number)
    const v=await api(m,'op_preview',{data})
    check(type+' 当日核准后可试算',v.valuationEvidence===open.valuationEvidence)
    const item=await api(m,'op_submit',{data,signature:v.signature})
    check(number+' 可送审',[item.status,item.payload.signature===v.signature],['pending',true])
    pending.push(item.id)
  }
  const [d,a]=pending
  const approved=await api(r,'op_review',{id:a,version:1,accept:true})
  check('无汇差核准后可通过计提复核',[approved.status,approved.version,approved.reviewer===r.id],['approved',2,true])
  return {c,open,d,a}
}
async function rejectHeld({c,open,d,a}){
  const denied=await ui(c,'op_submit',()=>btn(c.panel,'Submit for review').click(),409)
  const error=c.panel.getByText('Preview expired',{exact:true})
  await error.waitFor()
  check('旧分配页面显示重新试算的原因',denied.error.includes('Preview expired') &&
    (await c.panel.locator('.op-hash').innerText()).includes(open.signature))
  await snap(c,'stale-distribution',error)
  await c.p.context().close()
  const review=await api(r,'op_review',{id:d,version:1,accept:true},409)
  const post=await api(r,'post',{id:a,version:2},409)
  check('旧分配复核、旧计提过账均按重算结果拒绝',[review,post].map(x=>x.error.includes('Data changed')),[true,true])
  const rows=(await api(r,'ops',{asof:zero})).records
  check('被拒后版本、状态未动，无旧页新单',rows.filter(x=>x.number.startsWith('EV-OLD-')).map(x=>
    [x.number,x.version,x.status,!!x.posted]).sort(),[['EV-OLD-A',2,'approved',false],['EV-OLD-D',1,'pending',false]])
  const note='Synthetic expired quote'
  const returned=await api(r,'op_return',{id:a,version:2,note})
  check('退回旧计提',[returned.status,returned.version],['returned',3])
  for(const [id,version] of [[a,3],[d,1]]){
    const withdrawn=await api(m,'op_void',{id,version,note})
    check('原经办撤回本次合成旧单',withdrawn.status,'void')
  }
}
async function reconcile(fx){
  step('期末总账、财报与 SQLite 签名回查')
  const s=await gl()
  check('月末重估过账后无 FX 硬阻断',[s.hardStops,s.blocked,s.cutoff],[[],[],''])
  check('累计凭证数和本月借贷总额',[s.postedCount,s.entries.length,s.debit,s.credit],[11,10,16362,16362])
  const balances=Object.fromEntries(s.accounts.map(x=>[x.name,[x.opening,x.debit,x.credit,x.closing]]))
  result.balances=balances
  for(const [name,amounts] of Object.entries({'银行存款':[7000,3400,0,10400],'汇兑损益':[0,0,400,-400],
    '预提业绩报酬':[0,1441,1521,-80],'业绩报酬费用':[0,1521,1441,80],'应付业绩报酬':[0,0,1400,-1400],
    '应付投资人分配':[0,0,8600,-8600]}))check(name+' 期初、借方、贷方、期末',balances[name],amounts)
  const state=await api(r,'ops',{asof:end})
  check('分配后仅确认应付，现金未付',[state.cash,state.reserved,state.available,state.carryBalance,state.navBridge.payableDiff],
    [10400,10000,400,80,{}])
  for(const language of ['zh','en']){
    const fin=await api(r,'financials',{month,language})
    const review=fin.fxReviews[0]
    check(language+' 月末独立签名',[review.kind,review.required,review.issue,review.signature===fx.signature,
      fin.blockers.some(x=>x.includes('FX review required'))],['fx',true,'',true,false])
    const cash=fin.cash
    check(language+' 期初、实际净收支、汇率影响、净变动、期末、差额',
      [cash.opening,cash.netFlows,cash.fxEffect,cash.change,cash.closing,cash.diff],[7000,3000,400,3400,10400,0])
    check(language+' 按日勾稽汇兑和实缴',[cash.bridge.map(x=>[x.day,x.amount]),cash.details.map(x=>[x.kind,x.amount])],
      [[[zero,1],[gain,199],[adjust,5],[end,195]],[['subscription',3000]]])
    result.cash=cash
    result.reportBlockers=fin.blockers
    check(language+' 期末仅余未锁期提示',fin.blockers.map(x=>x.split(' / ')[0]),['Period open'])
    const read=await api(q,'financials',{month,language})
    check(language+' 查询岗财报不含估值签名',!('signature'in read.fxReviews[0]) && !('version'in read.fxReviews[0])
      && !JSON.stringify(read).includes(fx.signature))
  }
  const db=result.audit=audit()
  check('SQLite 完整性及外键',[db.integrity,db.foreignKeys],['ok',0])
  check('原始分录和凭证快照逐项相符',db.postings,[
    [1,'EV-OPEN','2025-12-31',7000],[2,'EV-CASH','2026-01-01',3000],[3,'EV-CENT',zero,1],[4,'EV-GAIN',gain,199],
    [5,'EV-ACCRUE',gain,1440],[6,'EV-FIVE',adjust,5],[7,'EV-PLUS',adjust,1],[8,'EV-REVERSE',reverse,1441],
    [9,'EV-END',end,195],[10,'EV-DIST',end,10000],[11,'EV-RESIDUAL',end,80]])
  check('过账、复核和经办人分离，分录匹配',db.consistent)
  check('无汇差仅一条独立签核，无分录',db.certificates,[['EV-ZERO',zero,true,true,true,0,true]])
  check('复算签名、业务日标识及估值证据',db.signed,[
    ['EV-CENT',true,true,false],['EV-GAIN',true,true,false],['EV-ACCRUE',true,false,true],['EV-FIVE',true,true,false],
    ['EV-PLUS',true,false,true],['EV-REVERSE',true,false,false],
    ['EV-END',true,false,false],['EV-DIST',true,false,true],['EV-RESIDUAL',true,false,true]])
  check('旧单两份均未入账，无拒绝请求产生的其他事项',db.unposted,[['EV-OLD-A','void'],['EV-OLD-D','void']])
  check('核对签名及审计记录',db.certAudit,['提交无汇差核对','核准无汇差核对'])
  check('同一会话截图文件无重名',new Set(result.screens.map(x=>x.file)).size,result.screens.length)
}

// Read-only, standard-library verification. No application signing or serialization helpers.
function audit(){
  return python(String.raw`
from hashlib import sha256
def stamp(obj):
    return sha256(json.dumps(obj,sort_keys=True,separators=(',',':'),ensure_ascii=False).encode()).hexdigest()
def valid(v):
    return stamp({k:x for k,x in v.items() if k!='signature'})==v.get('signature')
assert file.is_file()
with closing(sqlite3.connect(file.as_uri()+'?mode=ro',uri=True)) as db:
    db.row_factory=sqlite3.Row
    db.execute('pragma query_only=on')
    f=db.execute('select id from funds where name=?',('Event Fund 08',)).fetchone()[0]
    result=dict(integrity=db.execute('pragma integrity_check').fetchone()[0],
                foreignKeys=len(db.execute('pragma foreign_key_check').fetchall()),
                postings=[],signed=[],consistent=True,certificates=[])
    rows=db.execute("""select a.number,a.creator,a.reviewer,a.version,a.status,a.payload,p.seq,p.day,p.actor,p.snapshot
        from actions a join postings p on p.item=a.id and p.fund=a.fund where a.fund=? order by p.seq""",(f,))
    for a in rows:
        v=json.loads(a['payload'])
        snap=json.loads(a['snapshot'])
        result['postings'].append([a['seq'],a['number'],a['day'],v['amount']])
        result['consistent'] &= (a['creator']!=a['reviewer']==a['actor'] and a['version']==snap['version']==2
            and a['status']=='approved' and v['lines']==snap['lines'] and v['day']==a['day']
            and v['amount']==snap['amount'] and snap['source']==a['number'])
        if a['seq']>2:
            result['signed'].append([a['number'],valid(v),v.get('basis',{}).get('eventDate',False),
                                     len(v.get('valuationEvidence',''))==64])
    for c in db.execute("""select c.*,d.accepted,d.reviewer from fx_certificates c left join fx_decisions d
                        on d.certificate=c.id where c.fund=?""",(f,)):
        v=json.loads(c['payload'])
        signed=stamp([f,c['maker'],c['id'],v,c['version_hash']])==c['signature'] and valid(v)
        result['certificates'].append([c['number'],c['day'],bool(c['accepted']),c['maker']!=c['reviewer'],
            v['basis'].get('eventDate'),len(v['lines']),signed and v['noEntry'] and v['amount']==0])
    result['certAudit']=[x[0] for x in db.execute("""select a.action from audit a join fx_certificates c
        on a.fund=c.fund and a.ref=c.number and a.note=c.signature where a.fund=? order by a.seq""",(f,))]
    result['unposted']=[list(x) for x in db.execute("""select a.number,a.status from actions a left join postings p
        on p.item=a.id where a.fund=? and p.seq is null and (a.kind='manual' or (a.kind='op'
        and json_extract(a.payload,'$.type') in ('carry_accrual','carry_release','distribution'))) order by a.number""",(f,))]
    print(json.dumps(result))
`)
}

run().catch(e=>{console.error(safe(e.message));process.exitCode=1})
