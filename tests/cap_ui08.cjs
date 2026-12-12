// node tests/cap_ui08.cjs [unpacked FundHarbor root] · isolated synthetic demo only
'use strict'
const fs = require('node:fs')
const path = require('node:path')
const {spawn,spawnSync} = require('node:child_process')
const {once} = require('node:events')
const {createInterface} = require('node:readline')
const {createHash} = require('node:crypto')
const {isDeepStrictEqual:eq} = require('node:util')
const repo = path.resolve(__dirname,'..'), root = path.resolve(process.argv[2] || repo)
const qa = path.join(repo,'.qa','cap-ui08')
for(const d of [path.dirname(qa),qa]){
  if(!fs.existsSync(d))fs.mkdirSync(d)
  if(fs.realpathSync(d)!==d)throw Error('Expected local QA folders')
}
const work=fs.mkdtempSync(path.join(qa,'run-')), out=name=>path.join(work,name)
Object.assign(process.env,{TEMP:work,TMP:work,TMPDIR:work,PYTHONDONTWRITEBYTECODE:'1'})
const {chromium}=require(require.resolve('playwright',{paths:[__dirname,path.join(process.env.USERPROFILE||'','.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules')]}))
const python=path.join(root,'runtime/python.exe'), app=path.join(root,'app')
const D='2026-01-01', A='2026-02-01', M='2026-03-01', name='Keel Opportunities'
const mainBatch='CAP08-COB', heldBatch='CAP08-HELD', redir='CAP08-TO-LP'
const names={prepare:'Maker 01',review:'Reviewer 02',read:'Reader 04',ir:'Delivery 03',admin:'Admin 05'}
const sha=data=>createHash('sha256').update(data).digest('hex')
const build=()=>Object.fromEntries(['static/ui.js','static/ui.css','carry_review.py','operations.py','retention.py','deals.py','reporting.py','financials.py','statement_files.py','ledger.py','team.py','packets.py','server.py','deal_example.py','launch.py','accounts.py','flow.py','performance.py','carry.py','contracts.py','tiers.py','carry_note.py'].map(f=>[f,sha(fs.readFileSync(path.join(app,f)))]))
const report={started:new Date().toISOString(),root,script:sha(fs.readFileSync(__filename)),build:build(),checks:[],failures:[],denials:[],http:[],screens:[],workbooks:[],entries:[],snapshots:[],races:[]}
let browser,server,launchUrl,origin,scenario,phase='启动',clients,fund,ids,project,batch,active
const save=()=>fs.writeFileSync(out('results.json'),JSON.stringify(report,null,2)+'\n')
const clean=s=>String(s).replace(/https?:\/\/\S+|#[\w-]{12,}|[\w-]{30,}/g,'[local]').slice(0,720)
function step(s){phase=s;console.log(s);save()}
function must(ok,label){if(!ok)throw Error(label)}
function check(label,actual,expected=true){
  const info={phase,role:active?.role,lang:active?.lang,label,actual}
  if(eq(actual,expected))report.checks.push(info)
  else{
    report.failures.push({...info,expected})
    console.error('FAIL',phase,label,clean(JSON.stringify(actual)).slice(0,180))
  }
}
const endpoints=new Set(['status','state','session','training','ops','op_preview','op_submit','op_review','post','op_report','ledger','financials','financial_preview','sheet','duty_grant','duty_revoke','switch_duty'])
const kinds=new Set(['distribution','payout','clawback','deal_terms','hold_return','hold_release','kyc','freeze'])
async function start(key,roles){
  scenario=key;clients={};active=fund=ids=batch=project=undefined
  const data=out(key)
  fs.mkdirSync(data)
  server=spawn(python,['-I','-S','-B',path.join(app,'launch.py'),'--headless','--demo','--data',data],{cwd:repo,windowsHide:true,stdio:['ignore','pipe','pipe']})
  server.stderr.on('data',()=>check('合成服务标准错误',true,false))
  launchUrl=await new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>reject(Error('Demo start timeout')),30000)
    const done=(e,s)=>{clearTimeout(timer);e?reject(e):resolve(s)}
    server.once('error',()=>done(Error('Cannot start bundled Python')))
    server.once('exit',n=>done(Error('Demo exit '+n)))
    createInterface({input:server.stdout}).once('line',line=>done(null,line.trim()))
  })
  must(/^http:\/\/127\.0\.0\.1:\d+\/#[\w-]+$/.test(launchUrl),'Expected loopback demo')
  origin=new URL(launchUrl).origin
  await login('prepare')
  await Promise.all(roles.map(login))
  active=clients.prepare
  const s=await state()
  must(s.fundName===name && !s.distributions.length && !s.retention && s.cash===250000000,'Expected fresh Keel demo')
  ids=Object.fromEntries(s.people.map(x=>[x.code,x.id]))
  project=s.pools.find(p=>p.name==='Cobalt').id
  check('合成身份互相独立',new Set(Object.values(clients).map(c=>c.uid)).size,roles.length+1)
}
async function stop(){
  for(const c of Object.values(clients||{}))await c.page.context().close().catch(()=>check('关闭浏览器会话',false))
  if(server?.pid && server.exitCode===null && server.signalCode===null){
    const done=once(server,'exit');server.kill();await done
  }
}
const btn=(loc,label)=>loc.getByRole('button',{name:label,exact:true})
const click=(loc,label)=>btn(loc,label).click()
const t=(zh,en)=>active.lang==='en'?en:zh
const page=()=>active.page, dialog=()=>page().getByRole('dialog')
const tabs=()=>page().locator('.op-tabs'), bar=()=>page().locator('.op-bar')
const row=no=>page().locator('.op-log tbody tr').filter({hasText:no})
const field=k=>dialog().locator('[name="'+k+'"]')
const norm=s=>s.replace(/\s+/g,' ').trim()
const content=async loc=>norm(await loc.innerText())
const by=(rows,code)=>rows.find(r=>r.code===code)
const keys=(r,ks)=>ks.split(' ').map(k=>r[k])
const money=n=>n==null?t('待核','Unverified'):n.toLocaleString('en-US',{minimumFractionDigits:2,maximumFractionDigits:2})
const fen=n=>n==null?null:Math.round(n*100)
const tableRows=loc=>loc.locator('tbody tr').evaluateAll(rs=>rs.map(r=>[...r.cells].map(td=>td.innerText.replace(/\s+/g,' ').trim())))
const state=(asof=D,role=active.role)=>api(role,'ops',{asof})
const cmd=item=>({id:item.id,version:item.version})
async function includes(loc,...words){
  const body=await content(loc)
  check('可见 '+words.join(' / '),words.filter(x=>!body.includes(x)),[])
}
async function login(role){
  const p=await browser.newPage({viewport:{width:1440,height:960},reducedMotion:'reduce',serviceWorkers:'block',acceptDownloads:true})
  const c=clients[role]={role,page:p,lang:'en',duty:''}
  p.setDefaultTimeout(9000)
  p.on('pageerror',e=>check(role+' 页面异常',clean(e.message),'无'))
  p.on('console',m=>{if(/same key|duplicate key|unique .key./i.test(m.text()))check(role+' 重复键',true,false)})
  p.on('response',r=>{
    const url=new URL(r.url())
    if(url.pathname.startsWith('/api/'))report.http.push([scenario,phase,role,url.pathname.slice(5),r.status()])
    if(r.status()>=500)check(role+' 服务器错误 '+url.pathname,r.status(),200)
  })
  await p.context().route('**/*',route=>{
    const req=route.request(),url=new URL(req.url()),ep=url.pathname.slice(5)
    let ok=url.origin===origin && (['/','/ui.js','/ui.css','/favicon.ico'].includes(url.pathname)||url.pathname.startsWith('/api/')&&endpoints.has(ep))
    if(ok && ep==='state' && !c.marker)c.marker=Object.keys(req.headers()).find(k=>k.startsWith('x-')&&req.headers()[k]==='1')
    if(ok && ['op_preview','op_submit','op_review','post','duty_grant','duty_revoke','switch_duty','sheet','financial_preview'].includes(ep)){
      const body=req.postDataJSON()
      ok=!!fund && body.fund===fund && !!c.uid && body.asUser===c.uid
      if(['op_preview','op_submit'].includes(ep))ok=ok && kinds.has(body.data?.type) && /^CAP08-/.test(body.data.number)
      if(ep==='financial_preview')ok=ok && body.format==='xlsx'
    }
    if(ok)return route.continue()
    check(role+' 拦截范围外请求',endpoints.has(ep)?ep:'其他','无')
    return route.abort()
  })
  const assets=['ui.js','ui.css']
  const [status,...files]=await Promise.all([p.waitForResponse(origin+'/api/status'),...assets.map(x=>p.waitForResponse(origin+'/'+x)),p.goto(launchUrl)])
  must((await status.json()).demo===true,'Demo required')
  if(role==='prepare')for(const [i,x] of assets.entries())check('浏览器加载 '+x,sha(await files[i].body()),report.build['static/'+x])
  await p.locator('.ids button').first().waitFor()
  must(c.marker,'Missing request marker')
  await click(p,'Switch to English')
  await p.locator('.ids button').filter({hasText:names[role]}).click()
  const badge=p.locator('[aria-busy=false] .fundline .kicker').filter({hasText:names[role]})
  await badge.waitFor()
  if(role!=='admin'){
    const select=p.locator('.fundline select')
    if(await select.locator('option:checked').textContent()!==name)await select.selectOption({label:name})
    await p.locator('h1').filter({hasText:name}).waitFor()
    await badge.waitFor()
    const id=await select.inputValue()
    must(!fund || id===fund,'Fund mismatch')
    fund=id
  }
  const s=await api(role,'state',{fund:role==='admin'?'':fund})
  must(s.id && (role==='admin'?s.admin:s.role===role && s.fund===fund),'Demo role mismatch '+role)
  c.uid=s.id;c.harbor=s.funds.find(x=>x.name==='Harbor I')?.id
  check(role+' 独立样例登录',(await content(badge)).includes(names[role]))
}
async function request(role,ep,params={}){
  const c=clients[role]
  return c.page.evaluate(async({ep,body,marker})=>{
    const r=await fetch('/api/'+ep,{method:'POST',headers:{'Content-Type':'application/json',[marker]:'1'},body:JSON.stringify(body)})
    if(r.headers.get('Content-Type')?.includes('octet-stream')){
      const b=new Uint8Array(await r.arrayBuffer())
      let raw=''
      for(let i=0;i<b.length;i+=8192)raw+=String.fromCharCode(...b.slice(i,i+8192))
      return {status:r.status,bytes:btoa(raw)}
    }
    return {status:r.status,data:await r.json()}
  },{ep,body:{fund,asUser:c.uid,asDuty:c.duty,...params},marker:c.marker})
}
function rejection(role,ep,r,status,why){
  const error=clean(r.data?.error||'')
  report.denials.push({phase,role,ep,status:r.status,error,expected:status,reason:why?.source})
  check(role+' '+ep+' 拒绝 '+(why?.source||status),[r.status,!!error&&(!why||why.test(error))],[status,true])
}
async function api(role,ep,params={},status=200,why){
  const r=await request(role,ep,params)
  if(status!==200)rejection(role,ep,r,status,why)
  else must(r.status===200,role+' '+ep+' '+r.status+' '+clean(r.data?.error))
  return r.data??Buffer.from(r.bytes||'','base64')
}
async function action(ep,fn,status=200,why){
  const [r]=await Promise.all([page().waitForResponse(origin+'/api/'+ep),fn()])
  const data=await r.json()
  if(status!==200)rejection(active.role,ep,{status:r.status(),data},status,why)
  else must(r.status()===200,ep+' '+r.status()+' '+clean(data.error))
  return data
}
async function language(lang){
  if(active.lang===lang)return
  await click(await dialog().count()?dialog():page(),lang==='en'?'Switch to English':'切换到中文')
  await page().locator('html[lang="'+lang+'"]').waitFor()
  active.lang=lang
}
async function width(w){
  if(page().viewportSize().width!==w)await page().setViewportSize({width:w,height:w===360?844:960})
}
async function visit(role,at=D){
  active=clients[role]
  await width(1440);await language('en')
  // Re-enter Operations to read events posted in a different browser session.
  if(await bar().count())await page().locator('header .top > button').first().click()
  await click(page().locator('nav'),'Operations')
  const input=bar().locator('input[type=date]')
  await input.waitFor()
  if(await input.inputValue()!==at)await action('ops',()=>input.fill(at))
  await click(tabs(),'Distributions')
  await page().locator('.op-log').waitFor()
  check('收益分配截止日',await input.inputValue(),at)
}
async function expand(loc){
  await loc.waitFor()
  if(!await loc.evaluate(e=>e.open))await loc.locator(':scope > summary').click()
  await loc.locator(':scope > summary').waitFor()
}
async function close(){await click(dialog(),t('关闭','Close'));await dialog().waitFor({state:'detached'})}
async function fill(values){
  for(const [k,v] of Object.entries(values)){
    const el=field(k)
    if(await el.evaluate(e=>e.tagName)==='SELECT')await el.selectOption(v)
    else await el.fill(v)
  }
}


// Measure actual text ranges, including each formatted amount inside a sentence.
// Local scrolling is allowed only if the full range can be reached within its own table.
async function snap(label,target,scope=target){
  await target.waitFor()
  await page().mouse.move(1,1)
  await target.evaluate(async el=>{
    await document.fonts.ready
    await Promise.all(document.getAnimations().filter(a=>a.effect.getTiming().iterations!==Infinity).map(a=>a.finished.catch(()=>{})))
    el.scrollIntoView({block:'center',inline:'nearest',behavior:'instant'})
    await new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done)))
  })
  const metric=await scope.evaluate(root=>{
    const bad=[],amounts=[],labels=[],tables=[]
    const scan=document.createTreeWalker(root,NodeFilter.SHOW_TEXT)
    while(scan.nextNode()){
      const n=scan.currentNode,el=n.parentElement
      if(!el.getClientRects().length || el.closest('option,select,thead'))continue
      for(const m of n.data.matchAll(/-?\d{1,3}(?:,\d{3})*\.\d{2}(?!\d)/g)){
        const range=document.createRange()
        range.setStart(n,m.index);range.setEnd(n,m.index+m[0].length)
        const rects=[...range.getClientRects()].filter(x=>x.width&&x.height)
        if(!rects.length){bad.push([m[0],'invisible']);continue}
        amounts.push(m[0])
        const box=range.getBoundingClientRect()
        if(new Set(rects.map(r=>r.top)).size>1)bad.push([m[0],'wrapped'])
        let scroller=false
        for(let a=el;a&&a!==document.body;a=a.parentElement){
          const css=getComputedStyle(a),b=a.getBoundingClientRect()
          if(css.visibility==='hidden'||css.opacity==='0')bad.push([m[0],'hidden'])
          if(!a.clientWidth)continue
          if(css.overflowX==='auto'||css.overflowX==='scroll'){
            if(box.left+a.scrollLeft<b.left-1 || box.right+a.scrollLeft>b.left+a.scrollWidth+2 || box.width>a.clientWidth+1)bad.push([m[0],'unreachable'])
            scroller=true;break
          }
          if((['hidden','clip'].includes(css.overflowX)||a.matches('td,.carry-cards>div'))&&(box.left<b.left-1||box.right>b.right+1))bad.push([m[0],'clipped',a.tagName])
        }
        if(!scroller && (box.left< -1||box.right>innerWidth+1))bad.push([m[0],'outside'])
      }
    }
    for(const el of root.querySelectorAll('.table')){
      if(!el.clientWidth)continue
      const overflow=getComputedStyle(el).overflowX
      tables.push([el.clientWidth,el.scrollWidth,overflow])
      if(el.scrollWidth>el.clientWidth+1&&!['auto','scroll'].includes(overflow))bad.push(['table','clipped'])
      if(innerWidth<=600&&el.closest('.hold-quote')){
        if(el.scrollWidth>el.clientWidth+1)bad.push(['mobile stack','scroll'])
        for(const td of el.querySelectorAll('tbody td')){
          const style=getComputedStyle(td,'::before'),label=style.content.replace(/^"|"$/g,'')
          if(!label||label!==td.dataset.label||style.display==='none'||td.scrollWidth>td.clientWidth+1)bad.push(['label',label,td.dataset.label])
          labels.push(label)
        }
      }
    }
    const english=document.documentElement.lang==='en',drawer=document.querySelector('[role=dialog]')
    return {width:innerWidth,doc:document.documentElement.scrollWidth,body:document.body.scrollWidth,
      lang:document.documentElement.lang,bad,amounts,labels,tables,focus:!drawer||drawer.contains(document.activeElement),
      untranslated:english?root.innerText.split('\n').filter(x=>x.trim()!=='中文'&&/[\u4e00-\u9fff]/.test(x)).slice(0,4):[]}
  })
  const file=label+'-'+active.lang+'-'+metric.width+'.png'
  check(file+' 可读数字及横向边界',[metric.width,Math.max(metric.doc,metric.body)<=metric.width,metric.bad],[page().viewportSize().width,true,[]])
  check(file+' 语言及焦点',[metric.lang,metric.untranslated,metric.focus],[active.lang,[],true])
  const box=await target.boundingBox()
  check(file+' 目标在视口内',!!box&&box.height>0&&box.y<page().viewportSize().height&&box.y+box.height>0)
  await page().screenshot({path:out(file),animations:'disabled',caret:'hide'})
  report.screens.push({phase,role:active.role,file,...metric})
  save()
}
async function matrix(fn,full=true){
  for(const [lang,w] of full?[['en',1440],['zh-CN',1440],['zh-CN',360],['en',360]]:[['zh-CN',1440],['en',360]]){
    await language(lang);await width(w);await fn()
  }
  await width(1440);await language('en')
}
const fields='whole declared residual projected refunded excess paid paidRisk held heldRisk'
// Independent LP oracle in yuan. First 1.5m under flat project terms, or the original 2.5m with L1 bands.
function expected({before=false,held=false,paid=[0,0],returned=[0,0],reserve=[0,0]}={}){
  const out={}
  for(const i of [0,1]){
    const whole=[54000,27000][i],declared=before?0:(held?[30000,22500]:[180000,67500])[i]
    const residual=before?[180000,67500][i]:held?[60000,45000][i]:0
    const net=declared-returned[i],excess=Math.max(net-whole,0)
    out['L'+(i+1)]=[whole,declared,residual,net+residual,returned[i],excess,paid[i],paid[i]===null?null:Math.max(paid[i]-whole,0),reserve[i],Math.min(reserve[i],excess)]
  }
  out.Total=out.L1.map((x,i)=>x==null||out.L2[i]==null?null:x+out.L2[i])
  return out
}
function traceRows(mode){
  const result=[]
  for(const [code,funded,base] of [['L1',1200000,540000],['L2',600000,270000]]){
    const add=(number,gross,capital)=>result.push([code,'G',mode==='held'&&number==='Residual'?A:D,number,funded,gross,capital,0,0,gross-capital,(gross-capital)/10])
    if(mode==='split'){
      const f=funded/1200000
      result.push([code,'G',D,'CAP08-B1',funded,900000*f,900000*f,0,0,0,0],
        [code,'G','2026-01-02','CAP08-B2',funded,600000*f,300000*f,0,0,300000*f,30000*f],
        [code,'G',A,'Residual',funded,240000*f,0,0,0,240000*f,24000*f])
    }else if(mode==='before')add('Residual',funded+base,funded)
    else if(mode==='held'){
      add(heldBatch,funded*0.75,funded*0.75)
      add('Residual',funded*0.25+base,funded*0.25)
    }else{
      add(mainBatch,funded*1.25,funded)
      add('Residual',base-funded*0.25,0)
    }
  }
  return result
}
function compare(s,want,mode){
  const r=s.carryReview,missing=want.Total[7]===null
  must(r?.totals,'No comparison '+clean(r?.issues?.join(' ')))
  check('场景截止日、户数及缺证标记',[r.asof,r.rows.length,r.issues.length],[s.asof,2,missing?1:0])
  const actual={}
  for(const code of ['L1','L2','Total']){
    const row=code==='Total'?r.totals:by(r.rows,code)
    actual[code]=keys(row,fields)
    check(code+' 整数分 '+fields,actual[code],want[code].map(fen))
    if(code!=='Total')check(code+' 归属',[row.id===ids[code],row.fundGP],[true,'G'])
  }
  const trace=r.trace.map(x=>keys(x,'code gp day batch funded gross principal preferred catchup residual carry'))
  check('重算日期、来源、实缴至 Carry 每列',trace.slice().sort(),traceRows(mode).map(a=>[...a.slice(0,4),...a.slice(4).map(fen)]).sort())
  check('净值桥剩余计提及分户勾稽',[s.navBridge.estimatedCarry,s.navBridge.payableDiff],[fen(want.Total[2]),{}])
  report.snapshots.push({phase,asof:s.asof,fields,fen:actual,trace,issues:r.issues})
}
async function reviewPanel(tag,at,want,mode,full=false){
  const panel=page().locator('details.carry-review'),detail=panel.locator('details')
  const s=await state(at)
  compare(s,want,mode)
  await expand(panel);await expand(detail)
  const missing=want.Total[7]===null
  await matrix(async()=>{
    await includes(panel,t('逐户回拨复核','Clawback review by LP'),at,t('假设清算','Hypothetical liquidation'),
      t('不会自动追索或入账','This creates no claim or posting.'),t('整基金分配重算明细','Whole-fund replay detail'))
    if(missing)await includes(panel.locator('[role=status]'),t('须补核受益归属','Verify attribution'))
    else check('无虚假缺证提示',await panel.locator('[role=status]').count(),0)
    const cards=panel.locator('.carry-cards')
    check('卡片标签',await cards.locator('small').allInnerTexts(),t(['整基金情景','逐项目情景','已宣告超额','已付超额'],['Whole-fund scenario','Deal scenario','Declared excess','Paid above scenario']))
    check('情景卡片数值',await cards.locator('b').allInnerTexts(),[0,3,5,7].map(i=>money(want.Total[i])))
    const tables=panel.locator('table')
    check('复核、留存、展开重算三表',await tables.count(),3)
    for(const [i,idx] of [[0,[0,1,4,5,6,7]],[1,[2,3,8,9]]]){
      const rows=Object.entries(want).map(([code,x])=>[code==='Total'?t('合计','Total'):code+' G',...idx.map(j=>money(x[j]))])
      check('分户及合计表 '+(i+1),(await tableRows(tables.nth(i))).sort(),rows.sort())
    }
    const lines=traceRows(mode).map(([code,gp,day,b,...nums])=>[code+' '+day+' · '+(b==='Residual'?t('期末假设清算','Residual'):b),...nums.map(money)])
    check('展开后每个批次和剩余价值逐列核对',(await tableRows(detail)).sort(),lines.sort())
    await snap(tag+'-cards',cards,panel)
    if(full||mode==='held')await snap(tag+'-trace',detail.locator('tbody tr').first(),detail)
    if(missing||full)await snap(tag+'-lp',tables.first().locator('tbody tr').first(),tables.first().locator('..'))
  },full)
  return s
}
async function run(){
  console.log('Evidence',work)
  browser=await chromium.launch({channel:'chrome',headless:true,downloadsPath:work,env:process.env})
  report.chrome=browser.version()
  for(const [key,roles,test] of [['review',['review','read'],scenarios],['redirect',['review','read','ir','admin'],redirects],['batches',['review'],twoBatches]]){
    try{step('启动 '+key);await start(key,roles);await test()}
    catch(e){
      check('场景中断',clean(e.stack||e),'全部完成')
      if(active?.uid)await page().screenshot({path:out(key+'-failure.png')}).catch(()=>{})
    }finally{await stop()}
  }
  step('E01 证据完整性与构建复验')
  const endBuild=build()
  report.changed=Object.keys(endBuild).filter(k=>endBuild[k]!==report.build[k])
  check('前后构建文件一致',report.changed,[])
  check('测试脚本未变',sha(fs.readFileSync(__filename)),report.script)
  check('两组并发都完成',report.races.length,2)
  check('UI 转付、两次付款和实收回拨凭证',report.entries.map(e=>e.no),[redir,'CAP08-PAY-L1','CAP08-PAY-G','CAP08-REAL'])
  for(const w of [1440,360])check('两种语言及视口 '+w,[...new Set(report.screens.filter(s=>s.width===w).map(s=>s.lang))].sort(),['en','zh-CN'])
  const errors=report.http.filter(([,,role,ep,status])=>status>=400&&!(status===401&&ep==='state')).map(([,,role,ep,status])=>[role,ep,status]).sort()
  check('所有 HTTP 拒绝与预期一一对应',errors,report.denials.map(x=>[x.role,x.ep,x.status]).sort())
  check('仅未登录初次读取各一次 401',report.http.filter(x=>x[4]===401).length,10)
  check('工作簿字节与回读证据一致',report.workbooks.filter(w=>w.sha256!==sha(fs.readFileSync(out(w.file)))).map(w=>w.file),[])
  check('截图文件唯一且存在',new Set(report.screens.filter(x=>fs.existsSync(out(x.file))).map(x=>x.file)).size,report.screens.length)
}
run().catch(e=>check('启动中断',clean(e.stack||e),'完成')).finally(async()=>{
  if(browser)await browser.close()
  report.ended=new Date().toISOString()
  report.result=report.failures.length?'FAIL':'PASS'
  save()
  console.log(report.result,report.checks.length+' checks',report.failures.length+' failures',report.screens.length+' screenshots',report.workbooks.length+' workbooks')
  process.exitCode=report.failures.length?1:0
})

async function scenarios(){
  step('C01 清算情景与未宣告余额')
  await visit('prepare')
  const ledger=await api('review','ledger',{month:'2026-01'})
  const baseline=await state()
  const before=await reviewPanel('01-before',D,expected({before:true}),'before')
  check('清算不产生应付或预提',[before.reserved,before.carryBalance,before.navBridge.net],[0,0,265250000])
  await performanceBook('before',D,expected({before:true}),'before')
  check('展开及导出未生成事项或凭证',[eq(baseline,await state()),eq(ledger,await api('review','ledger',{month:'2026-01'}))],[true,true])
  await declarations()
  await settlements()
}
async function redirects(){
  step('R01 合同留存与到期')
  await visit('prepare',A)
  await transferCases()
  await redirection()
}


const make=(type,number,day,values)=>({type,number,day,ref:'Synthetic LPA 8 and approval '+number,...values})
async function submit(data){
  const v=await api('prepare','op_preview',{data})
  const item=await api('prepare','op_submit',{data:v.data,signature:v.signature})
  check(data.number+' 经办送审',[item.creator===clients.prepare.uid,item.status,item.version,eq(v,item.payload)],[true,'pending',1,true])
  return item
}
async function approve(item){
  const a=await api('review','op_review',{...cmd(item),accept:true})
  check(item.number+' 独立审批',[a.status,a.version,a.reviewer===clients.review.uid,a.creator!==a.reviewer],['approved',2,true,true])
  return a
}
async function event(data){
  const a=await approve(await submit(data))
  if(a.payload.lines.length){
    const result=await api('review','post',cmd(a))
    check(data.number+' 已过账',Number.isInteger(result.seq))
  }
  return a
}
async function declarations(){
  const a=await event(make('distribution',mainBatch,D,{project,amount:'2500000'}))
  batch=a.id
  const v=a.payload
  check('Cobalt 250 万元分户毛额、扣提、收到及应付',['L1','L2','G'].map(k=>keys(by(v.rows,k),'gross carry carryIn due')),
    [[150000000,18000000,0,132000000],[75000000,6750000,0,68250000],[25000000,0,24750000,49750000]])
  step('C02 已宣告未付')
  await visit('read')
  await reviewPanel('02-declared',D,expected(),'declared',true)
}
async function transferCases(){
  for(const [code,carry,holdPct] of [['L1','10','50'],['L2','15','20']])
    await event(make('deal_terms','CAP08-TERM-'+code,D,{interest:ids[code],project,gp:ids.G,hurdle:'0',carry,catchup:'0',dayCount:'ACT365',interestMode:'simple',holdPct,releaseAfter:A}))
  const a=await event(make('distribution',heldBatch,D,{project,amount:'1500000'}))
  batch=a.id
  check('150 万元决议、原留存和初始可付',keys(a.payload,'amount carry carryHeld distributable'),[150000000,5250000,1950000,148050000])
  await visit('prepare',A)
  await reviewPanel('10-held',A,expected({held:true,reserve:[15000,4500]}),'held')
}


// Reread the browser's downloaded bytes using the matching bundled openpyxl, never Office.
function workbook(file){
  const prog=[
    'import json,sys',
    'sys.path.append(sys.argv[1])',
    'from openpyxl import load_workbook',
    'w=load_workbook(sys.argv[2],read_only=True,data_only=True)',
    's={k:list(w[k].values) for k in sys.argv[3:] if k in w.sheetnames}',
    'print(json.dumps(dict(names=w.sheetnames,sheets=s),default=str,ensure_ascii=True))',
    'w.close()'
  ].join('\n')
  const p=spawnSync(python,['-I','-S','-B','-c',prog,path.join(root,'runtime/Lib/site-packages'),out(file),
    'Carry review','Whole fund replay','Review basis','Carry retention','Waterfall','Events','Journal','Cash flows','Capital','Balance sheet','Evidence','AFS_Output'],
    {cwd:repo,windowsHide:true,encoding:'utf8',maxBuffer:4*1024*1024})
  must(p.status===0,'Workbook read failed '+file+' '+clean(p.stderr).slice(-200))
  const {names,sheets}=JSON.parse(p.stdout)
  report.workbooks.push({phase,file,bytes:fs.statSync(out(file)).size,sha256:sha(fs.readFileSync(out(file))),names})
  return sheets
}
async function download(ep,scope,label,file){
  const [r,d]=await Promise.all([page().waitForResponse(origin+'/api/'+ep),page().waitForEvent('download'),click(scope,label)])
  must(r.ok()&&d.suggestedFilename().endsWith('.xlsx'),'Expected XLSX '+ep)
  await d.saveAs(out(file))
  check(file+' 真下载字节一致',sha(fs.readFileSync(out(file))),sha(await r.body()))
  return workbook(file)
}
const heldRows=[
  [heldBatch,D,'L1','G',15000,0,5000,A,'Cobalt',10000],
  [heldBatch,D,'L2','G',4500,0,4500,A,'Cobalt',0]
]
async function performanceBook(label,at,want,mode){
  await width(1440);await language('en')
  await click(tabs(),'Performance')
  const w=await download('op_report',page().locator('.ops'),'Export Excel','performance-'+label+'.xlsx')
  const [header,...rows]=w['Carry review']
  check('Carry review 表头',header,['LP','Fund GP','Deal GP','Whole-fund scenario','Declared','Remaining target','Deal scenario net',
    'Returned or redirected','Declared excess','GP paid net','Paid above scenario','Held','Held within excess'])
  check('Carry review 逐户及合计数值与空值',rows.map(x=>[x[0],...x.slice(3)]).sort(),Object.entries(want).map(([k,v])=>[k,...v]).sort())
  check('Whole fund replay 重算来源及七项金额',w['Whole fund replay'].slice(1).sort(),traceRows(mode).sort())
  const note=Object.fromEntries(w['Review basis'])
  check('Review basis 截止日、情景与缺证说明',[note['As of'],note.Case.includes('No automatic claim or posting'),!!note.Review],[at,true,want.Total[7]===null])
  if(mode==='held'){
    check('业绩表留存转付逐户原数、余额和日期',w['Carry retention'].slice(1).sort(),heldRows)
    check('转付来源、日期、金额、依据与过账',w.Events.filter(x=>x[0]===redir).map(x=>x.slice(0,9)),
      [[redir,A,'hold_return',10000,'Synthetic LPA 8 and approval '+redir,null,'经办01','复核02',report.entries.find(e=>e.no===redir).seq]])
    if(label==='redirect')check('分配表原始获配与当前未付',w.Waterfall.filter(x=>x[0]===heldBatch).map(x=>[x[2],x[12],x[13]]).sort(),
      [['G',202500,192500],['L1',870000,880000],['L2',427500,427500]])
  }
  await click(tabs(),'Distributions')
}
async function noticePair(stage){
  const result={}
  for(const code of ['G','L1']){
    const file='notice-'+stage+'-'+code+'.xlsx'
    const raw=await api('prepare','sheet',{capital:batch,interest:ids[code]})
    fs.writeFileSync(out(file),raw,{flag:'wx'})
    const sheet=workbook(file).AFS_Output
    const fields=Object.fromEntries(sheet.slice(5).map(row=>[row[0],row[3]]))
    check(code+' 通知源字段不变',[fields.NUMBER,fields.CODE,fields.TOTAL,fields.ENTITLEMENT??null,fields.CARRY_HELD??null,fields.EMAIL??null],
      [heldBatch,code,...(code==='G'?[183000,202500,19500]:[870000,null,null]),null])
    result[code]=sha(JSON.stringify(sheet))
  }
  report.snapshots.push({phase,stage,noticeCellsSHA256:result})
  return result
}
const pay=(number,code,amount,at=D,type='payout')=>make(type,'CAP08-'+number,at,{distribution:batch,interest:ids[code],amount:String(amount),bank:'SIM-'+number})
async function settlements(){
  await click(tabs(),'Performance')
  check('查询岗无业绩下载入口',await btn(page().locator('.ops'),'Export Excel').count(),0)
  await api('read','op_report',{asof:D},403,/Read only/)
  await visit('review')
  await performanceBook('declared',D,expected(),'declared')
  await api('prepare','op_preview',{data:pay('TOO-EARLY','G','0.01',D,'clawback')},422,/Exceeds paid carry/)
  step('C03 部分付款缺少分户来源')
  const partial=await event(pay('PART','G',260000))
  check('GP 自投后已付 Carry 缺少来源',[partial.payload.carryPaid,!!partial.payload.carrySources],[1000000,false])
  const unknown=expected({paid:[null,null]})
  await visit('review')
  await reviewPanel('03-partial',D,unknown,'declared')
  await performanceBook('partial',D,unknown,'declared')
  step('C04 GP 全付后实付超额')
  await event(pay('REST','G',237500))
  const paid=expected({paid:[180000,67500]})
  await visit('read')
  const s=await reviewPanel('04-paid',D,paid,'declared')
  check('查询岗无流水号、提交依据、签名',s.records.every(r=>!['signature','bank','data'].some(k=>k in r.payload))&&!JSON.stringify(s).includes('SIM-PART'))
  check('全付已付超额及 GP 可回拨',[s.carryReview.totals.paidRisk,by(s.distributions[0].rows,'G').recoverable],[16650000,24750000])
  await visit('prepare')
  await performanceBook('paid',D,paid,'declared')
  step('C05 实收回拨、按原批次归属和返还池再分配')
  await api('prepare','op_preview',{data:pay('TOO-BIG','G','247500.01',D,'clawback')},422,/Exceeds paid carry/)
  const back=await event(pay('CASH-BACK','G',247500,D,'clawback'))
  check('实收回拨按原批次 LP 分摊',back.payload.refunds.map(x=>[x.code,x.amount]).sort(),[['L1',18000000],['L2',6750000]])
  const returned=expected({returned:[180000,67500]})
  const x=await state()
  compare(x,returned,'declared')
  check('返还池初始金额',x.pools.find(p=>p.id==='@refund').gross,24750000)
  await api('prepare','op_preview',{data:pay('AGAIN','G','0.01',D,'clawback')},422,/Exceeds paid carry/)
  const re=await event(make('distribution','CAP08-POOL',D,{project:'@refund',amount:'247500'}))
  check('返还池分配无二次提取',[re.payload.carry,re.payload.rows.map(r=>[r.code,r.due]).sort()],[0,[['L1',18000000],['L2',6750000]]])
  await visit('review')
  const y=await reviewPanel('05-pool',D,returned,'declared')
  check('返还池分配不重复计算回拨',eq(x.carryReview,y.carryReview))
  await performanceBook('pool',D,returned,'declared')
  const short=await state('2025-12-01')
  check('估值缺失禁用情景',[short.carryReview.totals,short.carryReview.rows,short.carryReview.issues.length>0],[null,[],true])
  await visit('review','2025-12-01')
  const missingPanel=page().locator('.carry-review')
  await expand(missingPanel)
  await matrix(async()=>{
    check('缺估值展示原因，禁用情景卡片与伪零值',[await missingPanel.locator('[role=status]').count(),await missingPanel.locator('.carry-cards,table').count()],[1,0])
    await snap('06-no-price',missingPanel)
  },false)
  const harbor=await api('review','ops',{fund:clients.review.harbor,asof:D})
  check('整基金样例不展示逐项目复核','carryReview' in harbor,false)
}


const HOLD='应付业绩报酬留存',INV='应付投资人分配',CARRY='应付业绩报酬',BANK='银行存款'
const namesEn={[HOLD]:'Contractual Carry holdback',[INV]:'Distributions payable',[CARRY]:'Carry payable',[BANK]:'Bank deposits','利润分配':'Profit allocation'}
const book=()=>page().locator('.hold-book')
const history=()=>page().locator('.ops details').filter({has:page().locator('summary').filter({hasText:heldBatch})})
const transfer=(number,code='L1',amount='10000',day=A,key=batch)=>make('hold_return',number,day,{distribution:key,interest:ids[code],amount})
const heading=()=>t('留存转付 LP','Redirect holdback to LP')
const previewLabel=()=>t('试算与核对','Preview')
const submitLabel=()=>t('提交复核','Submit for review')
const choice=async k=>field(k).locator('option').evaluateAll(xs=>xs.map(x=>x.value).filter(Boolean).sort())
const totals=s=>[s.cash,s.reserved,s.available,s.carryBalance,...keys(s.navBridge,'cash gross net bookNet liabilities assets diff complete payableDiff')]
const balanceHash=s=>sha(JSON.stringify([totals(s),s.distributions,s.retention,s.carryReview]))
async function startForm(data,scope=bar(),label=heading()){
  await click(scope,label)
  await field('number').waitFor()
  check('默认生效日',await field('day').inputValue(),data.day)
  await fill({number:data.number,ref:data.ref})
}
async function preview(){
  const v=await action('op_preview',()=>click(dialog(),previewLabel()))
  await dialog().locator('.op-hash').waitFor()
  check('显示当前试算签名',(await content(dialog().locator('.op-hash'))).includes(v.signature))
  return v
}
async function required(k){
  const input=field(k)
  check(k+' 必填且为空',await input.evaluate(e=>e.willValidate&&e.required&&e.validity.valueMissing))
  const count=()=>report.http.filter(x=>['op_preview','op_submit'].includes(x[3])).length
  const before=count()
  await click(dialog(),previewLabel())
  check(k+' 空值被原生校验阻断且未试算',[await input.evaluate(e=>e===document.activeElement&&e.matches(':invalid')),count()-before,await btn(dialog(),submitLabel()).count()],[true,0,0])
}
async function deniedForm(label,reason){
  const r=await action('op_preview',()=>click(dialog(),previewLabel()),409,reason)
  const alert=dialog().getByRole('alert')
  await alert.waitFor()
  await matrix(async()=>{
    check('拒绝文案及禁止送审',[await content(alert),await btn(dialog(),submitLabel()).count()],[r.error.split(' / ')[t(1,0)],0])
    await snap(label,alert,dialog())
  },false)
}
async function journalView(lines){
  const table=dialog().locator('table').filter({has:page().getByRole('columnheader',{name:t('借方','Debit'),exact:true})})
  await table.waitFor()
  check('凭证画面按科目逐行核对',(await tableRows(table)).sort(),lines.map(([k,n])=>[t(k,namesEn[k]),n>0?money(n):'—',n<0?money(-n):'—']).sort())
  return table
}
function verifyLines(no,lines,expected){
  check(no+' 借贷方向、整数分及币种',lines.map(l=>keys(l,'account dr_cr amount_cents currency')).sort(),
    expected.map(([k,n])=>[k,n>0?'D':'C',fen(Math.abs(n)),'CNY']).sort())
}
const redirectLines=[[HOLD,10000],[INV,-10000]]
async function previewScreen(tag,full){
  await matrix(async()=>{
    await includes(dialog(),t('原分配批次','Distribution'),heldBatch,t('原受益 GP → 来源 LP','Original GP → source LP'),'G → L1',
      t('转付后该户留存','Balance after redirection'),'5,000.00','10,000.00')
    check('试算后金额、来源与批次锁定',await dialog().locator('[name=amount],[name=interest],[name=distribution]').count(),0)
    await snap(tag,await journalView(redirectLines),dialog())
  },full)
}
async function validateInput(){
  step('R02 到期、来源户、金额、批次、凭据和签名')
  const d=transfer(redir),before=await state(A)
  for(const [change,status,reason] of [
    [{interest:ids.G},409,/No eligible provision/],[{interest:'missing'},409,/No eligible provision/],
    [{distribution:project},404],[{day:'2026-02-29'},422],[{day:'2026-01-31'},409,/earliest release date/],
    [{bank:'SIM-NO-CASH'},409,/No cash entry/],[{ref:' '},422],[{ref:'X'.repeat(501)},422],
    [{amount:'0'},422],[{amount:'-1'},422],[{amount:'0.001'},422],[{amount:'1e3'},422],
    [{amount:'15000.01'},409,/Above retained amount/],[{interest:ids.L2,amount:'4500.01'},409,/Above retained amount/]
  ])await api('prepare','op_preview',{data:{...d,...change}},status,reason)
  await startForm(d)
  await fill({distribution:batch})
  check('可选来源仅限有留存的两户 LP',await choice('interest'),[ids.L1,ids.L2].sort())
  await fill({interest:ids.L1,amount:'10000'})
  await matrix(async()=>{
    check('无银行流水输入且保留金额',[await field('bank').count(),await field('amount').inputValue(),await field('interest').inputValue()===ids.L1],[0,'10000',true])
    await includes(dialog(),heading(),t('留存来源 LP','Source LP'),t('引用合同及批准文件','Cite the agreement and approval'),
      t('可转付上限','Held for this LP')+' 15,000.00','G → L1',t('最早转付 ','Earliest redirection ')+A)
    await snap('11-return-form',field('amount'),dialog())
  })
  await fill({day:'2026-01-31'})
  await deniedForm('12-too-early',/earliest release date/)
  await fill({day:A,amount:'15000.01'})
  await deniedForm('12-over',/Above retained amount/)
  await width(360);await language('zh-CN')
  await fill({amount:'10000',interest:ids.L2})
  check('改户立即清空旧金额，保留批次',[await field('amount').inputValue(),await field('distribution').inputValue()===batch],['',true])
  await includes(dialog(),'G → L2','可转付上限 4,500.00')
  await required('amount')
  await snap('13-source-cleared',field('amount'),dialog())
  await fill({amount:'123.45',ref:''})
  await required('ref')
  await fill({ref:d.ref})
  const test=await preview()
  check('改户重填试算按新户上限',[test.code,test.amount,test.remaining],['L2',12345,437655])
  await click(dialog(),'调整参数')
  await fill({interest:ids.L1})
  check('试算返回重选不带旧金额或签名',[await field('amount').inputValue(),await dialog().locator('.op-hash').count()],['',0])
  await fill({amount:'10000'})
  const v=await preview()
  check('转付锁定来源、对象、金额与剩余',[v.type,v.data.distribution===batch,v.data.interest===ids.L1,v.beneficiary===ids.L1,
    v.code,v.fromGP,v.batch,v.amount,v.remaining,v.releaseAfter,v.project===project,!!v.bank],['hold_return',true,true,true,'L1','G',heldBatch,1000000,500000,A,true,false])
  verifyLines(redir,v.lines,redirectLines)
  await previewScreen('14-preview',true)
  for(const item of [{amount:'9999.99'},{day:'2026-02-02'},{type:'hold_release'},{ref:'Altered approval'}])
    await api('prepare','op_submit',{data:{...v.data,...item},signature:v.signature},409,/Preview expired/)
  await api('prepare','op_submit',{data:{...test.data,interest:ids.L1},signature:test.signature},409,/Preview expired/)
  check('只试算及签名拦截未改变账套',eq(before,await state(A)))
  return v
}
async function openEvent(no,status){
  await row(no).getByText(status,{exact:true}).waitFor()
  await click(row(no),t('查看','View'))
  await dialog().waitFor()
}
async function confirm(post){
  await click(dialog(),post?t('核对过账','Check and post'):t('通过','Approve'))
  const box=dialog().getByRole('checkbox')
  check('确认框必填且未预选',await box.evaluate(e=>[e.required,e.checked]),[true,false])
  await box.check()
  const r=await action(post?'post':'op_review',()=>click(dialog(),post?t('确认过账','Confirm posting'):t('确认通过','Confirm approval')))
  await dialog().waitFor({state:'detached'})
  return r
}
async function grant(scope,limit){
  const c=clients.read
  const date=n=>new Date(Date.now()+8*3600000+n*86400000).toISOString().slice(0,10)
  const {id}=await api('admin','duty_grant',{uid:c.uid,role:'review',scope,limit,start:date(0),end:date(1),reason:'Synthetic CAP08 limit'})
  const result=await api('read','switch_duty',{id})
  c.duty=id
  check('临时授权范围与限额',[result.role,result.scope,result.limit],['review',scope,fen(+limit)])
  return id
}
async function revoke(id){
  await api('admin','duty_revoke',{id,reason:'Synthetic CAP08 complete'})
  await api('read','ops',{asof:A},403,/Role expired/)
  clients.read.duty=''
  check('撤权后恢复查询角色',(await api('read','state')).role,'read')
}
async function guardPending(item,v){
  await api('prepare','op_submit',{data:v.data,signature:v.signature},409)
  await api('prepare','op_review',{...cmd(item),accept:true},403,/Independent review required/)
  for(const role of ['review','read','ir','admin']){
    await api(role,'op_preview',{data:v.data},403)
    await api(role,'op_submit',{data:v.data,signature:v.signature},403)
    if(role!=='review')await api(role,'op_review',{...cmd(item),accept:true},403)
    if(['admin','ir'].includes(role)){
      check(role+' 无运营导航',await btn(clients[role].page.locator('nav'),'Operations').count(),0)
      await api(role,'ops',{asof:A},403)
    }
    if(role!=='review')await api(role,'op_report',{asof:A},403)
  }
  await visit('read',A)
  check('查询岗无转付入口或待审行',[await btn(bar(),heading()).count(),await row(redir).count()],[0,0])
  await snap('15-read-pending',book())
  for(const scope of ['ledger','investor']){
    const id=await grant(scope,'10000')
    const s=await state(A)
    check(scope+' 授权隔离复核和留存',['carryReview' in s,'retention' in s,s.distributions.length],[false,false,0])
    await api('read','op_review',{...cmd(item),accept:true},403,/Outside delegated scope/)
    await api('read','op_report',{asof:A},403,/Outside delegated scope/)
    await revoke(id)
  }
  const low=await grant('operations','9999.99')
  check('运营授权可读场景',(await state(A)).carryReview.totals.held,1950000)
  await api('read','op_review',{...cmd(item),accept:true},403,/Approval limit exceeded/)
  await api('review','post',cmd(item),409,/须先复核/)
  return low
}


async function execute(v,lines){
  const no=v.data.number,isReturn=no===redir
  const before=balanceHash(await state(A))
  const item=await action('op_submit',()=>click(dialog(),submitLabel()))
  await dialog().waitFor({state:'detached'})
  check(no+' 试算送审',[item.creator===clients.prepare.uid,item.version,item.status,eq(v,item.payload)],[true,1,'pending',true])
  let low
  if(isReturn){
    step('R03 独立复核、查询、分发、授权范围和限额')
    await openEvent(no,'Pending review')
    check('经办不得自审或过账',[await btn(dialog(),'Approve').count(),await btn(dialog(),'Check and post').count()],[0,0])
    await close()
    low=await guardPending(item,v)
  }
  await visit('review',A)
  check('复核岗无经办入口',await btn(bar(),heading()).count(),0)
  await openEvent(no,'Pending review')
  if(isReturn){
    await previewScreen('16-review',false)
    await language('zh-CN');await width(360)
  }
  await journalView(lines)
  const a=await confirm(false)
  check(no+' 复核人、版本与签名',[a.reviewer===clients.review.uid,a.creator!==a.reviewer,a.status,a.version,a.payload.signature===v.signature],
    [true,true,'approved',2,true])
  check(no+' 未过账不改余额',balanceHash(await state(A)),before)
  if(isReturn){
    await api('read','post',cmd(a),403,/Approval limit exceeded/)
    await revoke(low)
    for(const role of ['prepare','read','ir','admin'])await api(role,'post',cmd(a),403)
    await api('review','op_review',{...cmd(item),accept:true},409,/Stale version/)
  }
  await openEvent(no,t('待过账','To post'))
  await journalView(lines)
  const {seq}=await confirm(true)
  await openEvent(no,t('已过账','Posted'))
  const je='JE-'+String(seq).padStart(6,'0')
  await includes(dialog(),je)
  if(isReturn)await snap('17-posted',await journalView(lines),dialog())
  await close()
  await api('review','post',cmd(a),409,/已经过账/)
  const ledger=await api('review','ledger',{month:'2026-02'})
  const postings=ledger.entries.filter(e=>e.item===item.id)
  check(no+' 仅一张且总账平衡',[postings.length,ledger.debit===ledger.credit],[1,true])
  const e=postings[0]
  check(no+' 过账来源及职责',keys(e,'source maker reviewer operator day version seq'),[no,'经办01','复核02','复核02',A,2,seq])
  verifyLines(no,e.lines,lines)
  report.entries.push({no,je,seq,lines,day:A,via:'UI'})
  return item
}
async function redirection(){
  const before=await state(A),notices=await noticePair('before')
  const v=await validateInput()
  await execute(v,redirectLines)
  step('R04 转付后应付、留存和通知原件')
  const after=await state(A)
  check('转付不动现金、净值、总应付或资产负债',totals(after),totals(before))
  check('通知底稿含源摘要与逐行单元格未变',await noticePair('after'),notices)
  const want=expected({held:true,reserve:[5000,4500],returned:[10000,0]})
  await reviewPanel('18-redirected',A,want,'held')
  await performanceBook('redirect',A,want,'held')
  await verifyRegister(before,after)
  await statements(false)
  await payAndRecover(notices)
  await statements(true)
  await laterBatches()
}


const gpLine=()=>history().locator('.pair').filter({hasText:'Keel GP'})
const lpLine=()=>history().locator('.pair').filter({hasText:'Drift LP'})
async function verifyRegister(before,s){
  const rows=s.distributions.find(b=>b.id===batch).rows
  const gp=by(rows,'G'),lp=by(rows,'L1')
  check('转付后 GP 原获配、未付、可付、留存、转走及可回拨',keys(gp,'due remaining payableNow retained redirected recoverable'),[20250000,19250000,18300000,950000,1000000,0])
  check('L1 原获配、未付、可付、剩余留存和转入',keys(lp,'due remaining payableNow sourceHeld transferred'),[87000000,88000000,88000000,500000,1000000])
  check('L2 无变化',eq(by(rows,'L2'),by(before.distributions[0].rows,'L2')))
  check('未发生银行回拨，无返还池',s.pools.some(p=>p.id==='@refund'),false)
  check('台账逐户金额与日期',s.retention.rows.map(r=>keys(r,'number day lp gp held released outstanding earliest project transferred')
    .map((x,i)=>[4,5,6,9].includes(i)?x/100:x)).sort(),heldRows)
  check('银行、分配应付、业绩报酬应付和留存余额',[BANK,INV,CARRY,HOLD].map(k=>s.navBridge.accounts.find(a=>a.name===k).balance),[250000000,-145750000,-3300000,-950000])
  for(const type of ['hold_release','hold_return'])
    await api('prepare','op_preview',{data:{...transfer('CAP08-OVER'),type}},409,/Above retained amount/)
  await api('prepare','op_preview',{data:pay('GP-EXCESS','G','183000.01',A)},422,/Exceeds available distribution/)
  await api('prepare','op_preview',{data:pay('L1-EXCESS','L1','880000.01',A)},422,/Exceeds available distribution/)
  await api('prepare','op_preview',{data:pay('NON-CASH','G','0.01',A,'clawback')},422,/Exceeds paid carry/)
  await visit('read',A)
  await openEvent(redir,'Posted')
  check('查询详情隐藏签名与依据',/Synthetic LPA|SHA-256|SIM-/.test(await content(dialog())),false)
  await includes(dialog(),'G → L1','5,000.00')
  await journalView(redirectLines)
  await close()
  await expand(history())
  await matrix(async()=>{
    const status=t('已到期','Eligible')
    check('留存台账末列转付',await book().locator('th').last().innerText(),t('转付 LP','Redirected to LP'))
    check('留存台账双语逐行数据',(await tableRows(book())).sort(),[
      [heldBatch+' L1 → G','15,000.00','0.00','5,000.00',A,status,'10,000.00'],
      [heldBatch+' L2 → G','4,500.00','0.00','4,500.00',A,status,'0.00']])
    await includes(book(),t('未解付 ','Outstanding ')+'9,500.00')
    await snap('19-register',book())
    await includes(gpLine(),t('未付 ','Unpaid ')+'192,500.00',t('已转给 LP ','Redirected to LP ')+'10,000.00',t('当前可付 ','Available now ')+'183,000.00')
    await includes(lpLine(),t('未付 ','Unpaid ')+'880,000.00',t('转入应付 ','Redirected in ')+'10,000.00')
    check('查询岗无付款按钮',await btn(history(),t('登记付款','Record payout')).count(),0)
    await snap('19-gp',gpLine(),history().locator('.pair').filter({hasText:'Keel GP'}))
    await snap('19-lp',lpLine())
    const quote=history().locator('.hold-quote')
    check('原始决议日金额不变',await tableRows(quote),[['G','202,500.00','19,500.00','183,000.00']])
  })
  await visit('read',D)
  const jan=await state(D)
  check('回看决议日未含转付',[jan.retention.total,by(jan.distributions[0].rows,'G').remaining,by(jan.distributions[0].rows,'L1').remaining,jan.carryReview.totals.refunded],
    [1950000,20250000,87000000,0])
  check('未到期且无转付列',(await tableRows(book())).map(r=>r.slice(5)),[['Not due'],['Not due']])
}
async function statements(final){
  const tag=final?'22-settled':'20-redirect'
  step(final?'R07 双方付款及实际回拨后的财报':'R05 转付后 JE、合伙人权益和财报')
  await visit('review',A)
  await click(page().locator('nav'),'Ledger')
  const input=page().locator('input[type=month][aria-label]').first(),fin=page().locator('.fin-desk')
  if(await input.inputValue()!=='2026-02')await action('ledger',()=>input.fill('2026-02'))
  await fin.locator('.je-title').filter({hasText:'2026-02'}).waitFor()
  await page().locator('.tabs.balance button').filter({hasText:'Posted this month'}).click()
  for(const e of report.entries){
    const tr=page().locator('tbody tr').filter({hasText:e.je}).filter({hasText:e.no})
    await click(tr,'View entry')
    await includes(dialog(),e.no,A,'Maker 01','Reviewer 02')
    await journalView(e.lines)
    if(!final)await matrix(async()=>{const table=await journalView(e.lines);await snap(tag+'-je',table,table.locator('..'))},false)
    await close()
  }
  const s=await action('financials',()=>fin.locator('.je-title').click())
  const cash=final?1470000:2500000
  check('财报二月收付、净值与留存',[s.cash.opening,s.cash.change,s.cash.closing,s.cash.diff,s.balance.gross,s.balance.net,s.balance.diff,s.retention.total],
    [250000000,fen(cash-2500000),fen(cash),0,fen(final?1433000:1400000),fen(final?1328000:1295000),0,950000])
  check('转付不列入现金流',[s.cash.details.length,s.cash.details.some(x=>x.seq===report.entries[0].seq)],[final?3:0,false])
  check('财报期间仅含已过账凭证',s.journal.map(x=>x.source).sort(),report.entries.map(x=>x.no).sort())
  report.snapshots.push({phase,blockers:s.blockers,net:s.balance.net,closingCash:s.cash.closing,retention:s.retention.total})
  await click(fin.locator('.fin-preview .tabs'),'Capital')
  const hold=fin.locator('.fin-preview table').filter({hasText:'LP → GP'})
  await hold.waitFor()
  await matrix(async()=>{
    check('财报转付列标题',await hold.locator('th').last().innerText(),t('转付 LP','Redirected to LP'))
    check('财报画面逐户合同留存与转付',(await tableRows(hold)).sort(),[
      [heldBatch+' Cobalt','L1 → G','15,000.00','0.00','5,000.00',A,'10,000.00'],
      [heldBatch+' Cobalt','L2 → G','4,500.00','0.00','4,500.00',A,'0.00']])
    const end=hold.locator('tbody tr').first().locator('td').last()
    await end.evaluate(e=>e.scrollIntoView({block:'center',inline:'end',behavior:'instant'}))
    await snap(tag+'-capital',end,hold.locator('..'))
    const b=await end.boundingBox()
    check('局部滚动可完整看到转付末列',b.x>=-1&&b.x+b.width<=page().viewportSize().width+1)
  },!final)
  const w=await download('financial_preview',fin,'Draft XLSX','financial-'+tag+'.xlsx')
  check('财报工作簿合同留存数值',w['Carry retention'].slice(1).sort(),heldRows)
  check('财报工作簿二月现金净变动及期末',w['Cash flows'].slice(1,5).map(r=>r[1]),[2500000,cash-2500000,cash,0])
  check('财报工作簿留存科目余额',w['Balance sheet'].find(r=>r[0]?.endsWith(HOLD))?.[1],-9500)
  check('财报工作簿实付与未付分配',w.Capital.slice(1).map(r=>[r[0],...r.slice(13,16)]).sort(),
    [['G',final?0:150000,final?150000:0,0],['L1',final?0:880000,final?880000:0,0],['L2',427500,0,0]])
  check('工作簿凭证、经办及独立复核',w.Journal.slice(1).map(r=>[...r.slice(0,3),...r.slice(4)]).sort(),
    report.entries.flatMap(e=>e.lines.map(([k,n])=>[e.je,A,e.no,k,Math.max(0,n),Math.max(0,-n),'经办01','复核02','复核02'])).sort())
  check('财报取数依据可追溯',w.Evidence.slice(1).filter(r=>r[1]===redir&&r[0]===report.entries[0].je&&r[2]===2&&/^[a-f0-9]{64}$/.test(r[3])).length,1)
}


async function payAndRecover(notices){
  step('R06 LP、GP 分别按上限付款及实际回拨')
  for(const [code,amount,lines] of [
    ['L1',880000,[[INV,880000],[BANK,-880000]]],
    ['G',183000,[[INV,150000],[CARRY,33000],[BANK,-183000]]]
  ]){
    await visit('prepare',A);await expand(history());await width(360)
    if(code==='L1')await language('zh-CN')
    const scope=code==='L1'?lpLine():gpLine()
    const d=pay('PAY-'+code,code,amount,A)
    await startForm(d,scope,t('登记付款','Record payout'))
    check(code+' 付款预填批次、对象及上限',[await field('distribution').inputValue()===batch,await field('interest').inputValue()===ids[code],await field('amount').inputValue()],[true,true,amount.toFixed(2)])
    await fill({bank:d.bank})
    await includes(dialog(),t('当前可付 ','Available now ')+money(amount))
    await snap('21-pay-'+code,field('amount'),dialog())
    const v=await preview()
    check('付款中 GP 实收 Carry',v.carryPaid,code==='G'?3300000:0)
    if(code==='G')check('GP 已付 Carry 只含可付来源',v.carrySources.map(r=>[r.code,r.amount]).sort(),[['L1',1500000],['L2',1800000]])
    await execute(v,lines)
    await api('prepare','op_preview',{data:pay('REPEAT-'+code,code,'0.01',A)},422,/Exceeds available distribution/)
  }
  await visit('prepare',A)
  await expand(history())
  check('GP 与 L1 无重复付款入口',[await btn(gpLine(),'Record payout').count(),await btn(lpLine(),'Record payout').count()],[0,0])
  await includes(gpLine(),'Unpaid 9,500.00','Available now 0.00')
  await includes(lpLine(),'Unpaid 0.00','Redirected in 10,000.00')
  await width(360);await snap('21-no-repeat',gpLine())
  const paid=await state(A)
  compare(paid,expected({held:true,reserve:[5000,4500],returned:[10000,0],paid:[15000,18000]}),'held')
  check('付款后批次和 GP 实付可回拨',[paid.cash,paid.reserved,paid.available,by(paid.distributions[0].rows,'G').recoverable],[143700000,43700000,100000000,3300000])
  await api('prepare','op_preview',{data:pay('DOUBLE','G','33000.01',A,'clawback')},422,/Exceeds paid carry/)
  const d=pay('REAL','G',33000,A,'clawback')
  await startForm(d,bar(),'Carry clawback')
  await fill({distribution:batch})
  check('回拨对象仅 GP',await choice('interest'),[ids.G])
  await fill({interest:ids.G,amount:d.amount,bank:d.bank})
  await includes(dialog(),'Paid and recoverable 33,000.00')
  const v=await preview()
  check('转付未重复进入实收回拨',v.refunds.map(r=>[r.code,r.amount]).sort(),[['L1',1500000],['L2',1800000]])
  await snap('21-cash-back',dialog().getByText('Clawback refunds by agreement',{exact:true}),dialog())
  await execute(v,[[BANK,33000],['利润分配',-33000]])
  const want=expected({held:true,reserve:[5000,4500],returned:[25000,18000]})
  const final=await reviewPanel('21-recovered',A,want,'held')
  check('回拨累计含转付 43000，现金返还池只有 33000',[final.carryReview.totals.refunded,final.pools.find(p=>p.id==='@refund').gross,final.retention.total],[4300000,3300000,950000])
  await api('prepare','op_preview',{data:pay('NO-MORE','G','0.01',A,'clawback')},422,/Exceeds paid carry/)
  await performanceBook('recovered',A,want,'held')
  check('付款及回拨后原始通知仍一致',await noticePair('recovered'),notices)
}
async function laterBatches(){
  step('R08 更换有效批次、重新录入与来源清空')
  const feb=await state(A,'prepare')
  const more=await event(make('distribution','CAP08-NEXT',M,{project,amount:'100000'}))
  check('第二个有效批次留存',[more.payload.carryHeld,by(more.payload.rows,'L1').heldFrom],[390000,300000])
  await visit('prepare',M)
  await width(360)
  const d=transfer('CAP08-SWITCH','L1','5000',M)
  await startForm(d)
  check('两个真实可用批次',await choice('distribution'),[batch,more.id].sort())
  await fill({distribution:batch,interest:ids.L1,amount:'5000'})
  await includes(dialog(),'Held for this LP 5,000.00')
  await fill({distribution:more.id})
  check('换批清空来源与金额',[await field('interest').inputValue(),await field('amount').inputValue()],['',''])
  await required('interest')
  await snap('23-batch-cleared',field('distribution'),dialog())
  await fill({interest:ids.L1})
  await required('amount')
  await includes(dialog(),'Held for this LP 3,000.00')
  await fill({amount:'123.45'})
  const previewed=await preview()
  check('换批重填仅按新批次试算',[previewed.batch,previewed.code,previewed.amount,previewed.remaining],['CAP08-NEXT','L1',12345,287655])
  await snap('23-retyped',await journalView([[HOLD,123.45],[INV,-123.45]]),dialog())
  await close()
  await checkKyc(more.id)
  await competing(more.id)
  check('三月追加用例未改变二月截止日财务余额',balanceHash(await state(A,'prepare')),balanceHash(feb))
}


const raceDay='2026-03-02'
async function checkKyc(key){
  step('R09 准入在送审后变更、恢复及过期')
  const makeFor=(no,day=M)=>transfer('CAP08-KYC-'+no,'L2','100',day,key)
  const pending=await submit(makeFor('PEND')), approved=await approve(await submit(makeFor('READY')))
  const prior=await state(M)
  await event(make('freeze','CAP08-FREEZE',M,{interest:ids.L2}))
  await api('prepare','op_preview',{data:makeFor('DENY')},409,/Check recipient KYC/)
  await api('review','op_review',{...cmd(pending),accept:true},409,/Check recipient KYC/)
  await api('review','post',cmd(approved),409,/Check recipient KYC/)
  const frozen=await state(M)
  check('冻结后无留存转移',[by(frozen.people,'L2').status,frozen.retention.total,frozen.reserved],['frozen',prior.retention.total,prior.reserved])
  await event(make('kyc','CAP08-RENEW',raceDay,{interest:ids.L2,category:'entity',owners:'QA',identity:'Synthetic',
    signer:'QA',screening:'Synthetic pass',clearance:'passed',suitability:'Checked',signed:raceDay,expires:raceDay}))
  check('恢复准入当日可试算',(await api('prepare','op_preview',{data:makeFor('RESTORE',raceDay)})).amount,10000)
  await api('prepare','op_preview',{data:makeFor('EXPIRED','2026-03-03')},409,/Check recipient KYC/)
}
async function competing(key){
  step('R10 两个独立复核会话并发占用同一来源')
  const duty=await grant('operations','2000')
  const register=s=>s.distributions.find(b=>b.id===key)
  for(const [code,amount,other,initial] of [['L1',2000,'hold_return',3000],['L2',600,'hold_release',900]]){
    const actions=[]
    for(const [i,type] of ['hold_return',other].entries()){
      const data={...transfer('CAP08-RACE-'+code+'-'+i,code,String(amount),raceDay,key),type}
      const item=await submit(data)
      if(i===0){
        const a=await api('read','op_review',{...cmd(item),accept:true})
        check('限额内授权复核',[a.version,a.reviewer===clients.read.uid],[2,true])
        actions.push(a)
      }else actions.push(await approve(item))
    }
    const prior=await state(raceDay,'review')
    const roles=['read','review']
    const responses=await Promise.all(roles.map((r,i)=>request(r,'post',cmd(actions[i]))))
    const statuses=responses.map(r=>r.status)
    check(code+' 并发仅一笔成功',statuses.slice().sort(),[200,409])
    must(statuses.includes(200)&&statuses.includes(409),'Unexpected race result')
    const win=statuses.indexOf(200),lose=1-win,winner=actions[win],loser=actions[lose]
    rejection(roles[lose],'post',responses[lose],409,/Above retained amount|Data changed/)
    await api('review','post',cmd(loser),409,/Above retained amount|Data changed/)
    const gl=await api('review','ledger',{month:'2026-03'})
    const post=gl.entries.filter(x=>actions.some(a=>a.id===x.item))
    check(code+' 胜出凭证唯一，另一项未过账',[post.length,post[0]?.item===winner.id,gl.blocked.includes(loser.number),gl.debit===gl.credit],[1,true,true,true])
    const directed=winner.payload.type==='hold_return',shift=directed?fen(amount):0
    verifyLines(winner.number,post[0].lines,[[HOLD,amount],[directed?INV:CARRY,-amount]])
    const after=await state(raceDay,'review'),r=register(after),old=register(prior)
    const source=after.retention.rows.find(x=>x.number===r.number&&x.lp===code)
    check(code+' 未解付、已转和已解付守恒',keys(source,'held outstanding transferred released'),
      [fen(initial),fen(initial-amount),shift,fen(amount)-shift])
    check(code+' 并发后应付、净值及现金',[
      by(r.rows,code).remaining-by(old.rows,code).remaining,by(old.rows,'G').remaining-by(r.rows,'G').remaining,
      by(r.rows,'G').payableNow-by(old.rows,'G').payableNow,eq(totals(after),totals(prior)),after.navBridge.payableDiff],
      [shift,shift,fen(amount)-shift,true,{}])
    report.races.push({code,roles:['read as operations reviewer','review'],actions:actions.map(a=>a.payload.type),statuses,winner:winner.number,postedSeq:post[0].seq,source})
  }
  await revoke(duty)
}


// A separate book keeps the two-batch cash proof independent of the holdback case.
async function twoBatches(){
  step('C06 两个批次分别实收回拨、逐户正差与返还池')
  const first=await event(make('distribution','CAP08-B1',D,{project,amount:'1500000'}))
  const second=await event(make('distribution','CAP08-B2','2026-01-02',{project,amount:'1000000'}))
  check('两批次宣告 Carry',[first.payload.carry,second.payload.carry],[5250000,19500000])
  batch=second.id
  await event(pay('P2','G',295000,'2026-01-31'))
  batch=first.id
  await api('prepare','op_preview',{data:pay('WRONG-BATCH','G','0.01',A,'clawback')},422,/Exceeds paid carry/)
  await event(pay('P1','G',202500,'2026-01-31'))
  await api('prepare','op_preview',{data:pay('OVER-B1','G','52500.01',A,'clawback')},422,/Exceeds paid carry/)
  const r1=await event(pay('BACK-B1','G',52500,A,'clawback'))
  check('第一批回拨按户核对',r1.payload.refunds.map(r=>[r.code,r.amount]).sort(),[['L1',3000000],['L2',2250000]])
  await api('prepare','op_preview',{data:pay('AGAIN-B1','G','0.01',A,'clawback')},422,/Exceeds paid carry/)
  batch=second.id
  const r2=await event(pay('BACK-B2','G',19500,A,'clawback'))
  check('第二批部分回拨按户核对',r2.payload.refunds.map(r=>[r.code,r.amount]).sort(),[['L1',1500000],['L2',450000]])
  const s=await state(A)
  check('各批实际可回拨与返还池',[...s.distributions.map(b=>by(b.rows,'G').recoverable),s.pools.find(p=>p.id==='@refund').gross],[0,17550000,7200000])
  const want=expected({returned:[45000,27000],paid:[135000,40500]})
  compare(s,want,'split')
  const re=await event(make('distribution','CAP08-REPAY',A,{project:'@refund',amount:'72000'}))
  check('两批回拨共 72000 按原户返还',re.payload.rows.map(r=>[r.code,r.due]).sort(),[['L1',4500000],['L2',2700000]])
  await visit('review',A)
  const end=await reviewPanel('24-two-batches',A,want,'split')
  check('返还池不改变已核差额或重算明细',[eq(s.carryReview,end.carryReview),end.carryReview.totals.excess],[true,9450000])
  await performanceBook('two-batches',A,want,'split')
}
