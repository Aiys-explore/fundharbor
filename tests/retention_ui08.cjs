// Keel Opportunities, synthetic holdbacks. node tests/retention_ui08.cjs [unpacked root]
'use strict'
const fs = require('node:fs')
const path = require('node:path')
const {spawn} = require('node:child_process')
const {once} = require('node:events')
const {createInterface} = require('node:readline')
const {createHash} = require('node:crypto')
const {isDeepStrictEqual} = require('node:util')

const repo = path.resolve(__dirname, '..')
const root = path.resolve(process.argv[2] || repo)
const qa = path.join(repo, '.qa', 'retention-browser08')
fs.mkdirSync(qa, {recursive:true})
const work = fs.mkdtempSync(path.join(qa, 'run-'))
const out = name => path.join(work, name)
Object.assign(process.env, {TEMP:work,TMP:work,TMPDIR:work,PYTHONDONTWRITEBYTECODE:'1'})
const day = '2026-01-01', due = '2026-02-01', name = 'Keel Opportunities'
const dist = 'RET08-DEC', first = 'RET08-P1', release = 'RET08-REL'
const refund = 'RET08-C1', second = 'RET08-P2', last = 'RET08-C2'
const roles = {prepare:['Maker 01','Preparer'],review:['Reviewer 02','Reviewer'],read:['Reader 04','Read only'],ir:['Delivery 03','Distribution']}
const report = {root,started:new Date().toISOString(),fund:name,checks:[],failures:[],http:[],denials:[],screens:[],entries:[],balances:[],fixtureEntries:[],switches:[]}
let browser, server, page, drawer, marker, role, uid, fund, project, ids, batch, date=day, lang='zh-CN', phase='启动'
const save = () => fs.writeFileSync(out('results.json'), JSON.stringify(report,null,2)+'\n')
const safe = s => String(s).replace(/https?:\/\/\S+/g,'[local]').replace(/[\w-]{26,}/g,'[redacted]').slice(0,800)
const sha = data => createHash('sha256').update(data).digest('hex')
function hashes(){
  return Object.fromEntries(['static/ui.js','static/ui.css','server.py','operations.py','retention.py','accounts.py',
    'deals.py','deal_example.py','demo.py','ledger.py','financials.py','flow.py','carry.py','contracts.py']
    .map(f=>[f,sha(fs.readFileSync(path.join(root,'app',f)))]))
}
function step(s){phase=s; console.log(s); save()}
function check(label,actual,expected=true){
  const info={phase,role,lang,label,actual}
  if(isDeepStrictEqual(actual,expected)) report.checks.push(info)
  else {
    report.failures.push({...info,expected})
    console.error('FAIL',phase,label,safe(JSON.stringify(actual)).slice(0,270))
  }
}
function must(ok,message){if(!ok) throw new Error(message)}
const endpoints = new Set(['status','training','session','state','ops','op_preview','op_submit','op_review','post','ledger','financials'])
const kinds = new Set(['deal_terms','distribution','payout','clawback','hold_release'])
async function start(){
  report.build=hashes()
  report.test=sha(fs.readFileSync(__filename))
  const {chromium}=require(require.resolve('playwright',{paths:[__dirname,
    path.join(process.env.USERPROFILE || '', '.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules')]}))
  server=spawn(path.join(root,'runtime/python.exe'),['-B','app/server.py','--headless','--demo','--data',out('demo')],
    {cwd:root,windowsHide:true,stdio:['ignore','pipe','pipe']})
  server.stderr.on('data',()=>check('合成服务标准错误','有输出','无输出'))
  const url=await new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>reject(Error('服务启动超时')),30000)
    const finish=(e,v)=>{clearTimeout(timer); e?reject(e):resolve(v)}
    createInterface({input:server.stdout}).once('line',s=>finish(null,s.trim()))
    server.once('error',()=>finish(Error('无法启动随包 Python')))
    server.once('exit',code=>finish(Error('服务退出 '+code)))
  })
  must(/^http:\/\/127\.0\.0\.1:\d+\/#[\w-]+$/.test(url),'样例启动地址不符')
  const origin = new URL(url).origin
  browser=await chromium.launch({channel:'chrome',headless:true,downloadsPath:work,env:process.env})
  report.chrome=browser.version()
  page=await browser.newPage({viewport:{width:1440,height:960},reducedMotion:'reduce',acceptDownloads:false,serviceWorkers:'block'})
  page.setDefaultTimeout(9500)
  drawer=page.getByRole('dialog')
  page.on('pageerror',e=>check('页面异常',safe(e.message),'无'))
  page.on('console',m=>{if(/same key|duplicate key|unique .key./i.test(m.text()))check('重复键',m.type(),'无')})
  page.on('response',r=>{
    const p=new URL(r.url()).pathname
    if(p.startsWith('/api/')) report.http.push([phase,role||'',p.slice(5),r.status()])
    if(r.status()>=500) check('服务器异常 '+p,r.status(),200)
  })
  await page.context().route('**/*',route=>{
    const req=route.request(), u=new URL(req.url()), endpoint=u.pathname.slice(5)
    const api=u.pathname.startsWith('/api/') && endpoints.has(endpoint)
    let permitted=u.origin===origin && (api || ['/', '/ui.js','/ui.css','/favicon.ico'].includes(u.pathname))
    if(permitted && api && req.method()==='POST'){
      // Reuse only the application's fixed "1" request marker. Cookies and login material remain in Chrome.
      if(endpoint==='state'&&!marker) marker=Object.keys(req.headers()).find(k=>k.startsWith('x-') && req.headers()[k]==='1')
      if(['op_preview','op_submit','op_review','post'].includes(endpoint)){
        const body=req.postDataJSON()
        permitted=!!fund && body.fund===fund && body.asUser===uid
        if(endpoint==='op_preview'||endpoint==='op_submit')
          permitted=permitted && kinds.has(body.data?.type) && /^RET08-/.test(body.data?.number)
      }
    }
    if(permitted)return route.continue()
    check('拦截范围外请求',api?endpoint:'其他路径','无')
    return route.abort()
  })
  const files=['ui.js','ui.css']
  const [status,...assets]=await Promise.all([page.waitForResponse(origin+'/api/status'),
    ...files.map(f=>page.waitForResponse(origin+'/'+f)),page.goto(url)])
  must((await status.json()).demo===true,'仅限体验样例')
  report.served={}
  for(const [i,file] of files.entries()){
    const sig=sha(await assets[i].body())
    report.served[file]=sig
    check('HTTP 构建 '+file,[assets[i].status(),sig],[200,report.build['static/'+file]])
  }
  await page.locator('.ids button').first().waitFor()
  must(marker,'未找到应用请求标记')
}
const t=(cn,en)=>lang==='en'?en:cn
const button=(label,scope=page)=>scope.getByRole('button',{name:label,exact:true})
const click=(label,scope)=>button(label,scope).click()
const field=k=>drawer.locator('[name="'+k+'"]')
const bar=()=>page.locator('.op-bar')
const row=no=>page.locator('.op-log tbody tr').filter({hasText:no})
const state=(asof=date)=>api('ops',{asof})
const by=(rows,code)=>rows.find(r=>r.code===code)
const cmd=item=>({id:item.id,version:item.version})
const text=s=>s.replace(/\s+/g,' ').trim()
const visible=async loc=>text(await loc.innerText())
const money=n=>n.toLocaleString('en-US',{minimumFractionDigits:2,maximumFractionDigits:2})
const yuan=n=>n/100
const tableRows=table=>table.locator('tbody tr').evaluateAll(rs=>rs.map(r=>Array.from(r.cells,c=>c.innerText.replace(/\s+/g,' ').trim())))
const pairs=scope=>scope.locator('.pair').evaluateAll(rs=>Object.fromEntries(rs.map(r=>[r.firstElementChild.innerText,r.lastElementChild.innerText])))
async function includes(scope,...expected){
  const content=await visible(scope)
  check('可见文案 '+expected.join(' / '),expected.filter(s=>!content.includes(s)),[])
}
async function api(endpoint,params={},status=200,reason){
  const r=await page.evaluate(async ({endpoint,body,marker})=>{
    const res=await fetch('/api/'+endpoint,{method:'POST',headers:{'Content-Type':'application/json',[marker]:'1'},body:JSON.stringify(body)})
    return {status:res.status,data:await res.json()}
  },{endpoint,body:{fund,asUser:uid,...params},marker})
  if(reason){
    report.denials.push([phase,role,endpoint,r.status,safe(r.data.error)])
    check('接口阻断 '+endpoint+' '+reason.source,[r.status,reason.test(r.data.error||'')],[status,true])
  }
  must(r.status===status,endpoint+' HTTP '+r.status+' '+safe(r.data.error||''))
  return r.data
}
async function action(endpoint,fn,status=200){
  const [r]=await Promise.all([page.waitForResponse(r=>new URL(r.url()).pathname==='/api/'+endpoint),fn()])
  const body=await r.json()
  must(r.status()===status,endpoint+' HTTP '+r.status+' '+safe(body.error||''))
  return body
}
async function language(target){
  if(lang===target)return
  await click(target==='en'?'Switch to English':'切换到中文',await drawer.count()?drawer:page)
  await page.locator('html[lang="'+target+'"]').waitFor()
  lang=target
}
const width=async w=>{if(page.viewportSize().width!==w)await page.setViewportSize({width:w,height:w===360?844:960})}
async function close(){
  await click(t('关闭','Close'),drawer)
  await drawer.waitFor({state:'detached'})
}
async function profile(next,at=day,terms=false){
  await width(1440)
  await language('en')
  if(role!==next){
    if(role)await click('Switch profile')
    const [who,title]=roles[next]
    await page.locator('.ids button').filter({hasText:who}).click()
    await drawer.waitFor({state:'detached'})
    const badge=page.locator('[aria-busy=false] .fundline .kicker').filter({hasText:who})
    await badge.waitFor()
    const select=page.locator('.fundline select')
    if(await select.locator('option:checked').textContent()!==name)await select.selectOption({label:name})
    await page.locator('h1').locator('..').getByText(name,{exact:true}).first().waitFor()
    await badge.waitFor()
    const chosen=await select.inputValue()
    must(!fund || chosen===fund,'切换身份后基金不符')
    fund=chosen; uid=undefined; role=next
    const s=await api('state')
    must(s.role===role && s.fund===fund && s.id && (await visible(badge)).includes(title),'样例身份不符')
    uid=s.id
    check('当前岗位与基金',[role,await select.locator('option:checked').innerText()],[next,name])
  }
  if(next==='ir')return
  if(!await bar().count())await click('Operations',page.locator('nav'))
  const input=bar().locator('input[type=date]')
  await input.waitFor()
  if(await input.inputValue()!==at)await action('ops',()=>input.fill(at))
  date=at
  await click(terms?'Carry terms':'Distributions',page.locator('.op-tabs'))
  await page.locator('.op-log').waitFor()
  check('余额截止日',await input.inputValue(),date)
}
async function fill(values){
  for(const [k,v] of Object.entries(values)){
    const el=field(k)
    if(await el.evaluate(x=>x.tagName)==='SELECT') await el.selectOption(v)
    else await el.fill(v)
  }
}
async function form(label,no,scope=bar()){
  await click(label,scope)
  await field('number').waitFor()
  await fill({number:no,ref:'Synthetic LPA section 8 / '+no})
  check('表单默认日期',await field('day').inputValue(),date)
}
async function preview(){
  const v=await action('op_preview',()=>click(t('试算与核对','Preview'),drawer))
  await drawer.locator('.op-hash').waitFor()
  check('试算编号及签名显示',(await visible(drawer.locator('.op-hash'))).includes(v.signature))
  return v
}
async function open(no,status){
  await row(no).getByText(status,{exact:true}).waitFor()
  await click(t('查看','View'),row(no))
  await drawer.locator('.op-hash').waitFor()
}
async function absent(scope,...names){
  for(const label of names)check('无操作入口 '+label,await button(label,scope).count(),0)
}

async function snap(label,target,scrollEnd=false){
  await page.locator('.toast:visible').last().waitFor({state:'hidden'})
  await page.mouse.move(1,1)
  await page.evaluate(async()=>{
    await document.fonts.ready
    await Promise.all(document.getAnimations().filter(a=>a.effect.getTiming().iterations!==Infinity).map(a=>a.finished.catch(()=>{})))
  })
  await target.evaluate((el,right)=>{
    el.scrollIntoView({block:'center',inline:'nearest',behavior:'instant'})
    const wrap=el.closest('.table') || el.querySelector('.table')
    if(wrap) wrap.scrollLeft=right?wrap.scrollWidth:0
  },scrollEnd)
  const layout=await target.evaluate(async el=>{
    await new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done)))
    const d=document.querySelector('[role=dialog]'), root=d||document.querySelector('main')
    const clipped=[],wrapped=[],tables=[]
    for(const e of [root,...root.querySelectorAll('fieldset,.op-fields,.op-stats,.je-inner,.pair,.pair strong,.note,.deal-schedule,.deal-line,.deal-facts,dd,.action,button')]){
      if(!e.clientWidth || e.closest('.table'))continue
      if(e.scrollWidth>e.clientWidth+1&&!['auto','scroll'].includes(getComputedStyle(e).overflowX))
        clipped.push([e.className||e.tagName,e.clientWidth,e.scrollWidth])
    }
    // Check individual formatted amounts, including ones embedded in a longer line.
    const scan=document.createTreeWalker(root,NodeFilter.SHOW_TEXT)
    while(scan.nextNode()){
      const n=scan.currentNode
      if(!n.parentElement.getClientRects().length)continue
      for(const m of n.data.matchAll(/-?\d{1,3}(?:,\d{3})+\.\d{2}/g)){
        const r=document.createRange()
        r.setStart(n,m.index); r.setEnd(n,m.index+m[0].length)
        const rects=[...r.getClientRects()]
        if(new Set(rects.map(z=>z.top)).size>1) wrapped.push(m[0])
      }
    }
    const wrap=el.closest('.table')||el.querySelector('.table')
    if(wrap){
      const rect=wrap.getBoundingClientRect()
      const cols=[...wrap.querySelectorAll('th')].map(x=>{
        const box=x.getBoundingClientRect()
        return [x.innerText,box.left>=rect.left-1 && box.right<=rect.right+1]
      })
      tables.push({view:wrap.clientWidth,scroll:wrap.scrollWidth,left:wrap.scrollLeft,cols,overflow:getComputedStyle(wrap).overflowX})
    }
    const area=el.getBoundingClientRect()
    const body=(d||el).innerText
    return {width:innerWidth,lang:document.documentElement.lang,doc:document.documentElement.scrollWidth,clipped,wrapped,tables,
      focus:!d||d.contains(document.activeElement),target:area.bottom>0&&area.top<innerHeight&&area.height>0&&area.width>0,
      zh:document.documentElement.lang==='en'?body.split('\n').filter(s=>s.trim()!=='中文' && /[\u4e00-\u9fff]/.test(s)).slice(0,3):[],
      raw:/\[object Object\]|"(?:interest|holdPct|releaseAfter|carryHeld|payableNow)"\s*:/.test(body)}
  })
  const file=label+'-'+(lang==='en'?'en':'zh')+'-'+layout.width+'.png'
  check(file+' 视口、抽屉及金额排版',[layout.width,layout.doc<=layout.width,layout.clipped,layout.wrapped,layout.target],[page.viewportSize().width,true,[],[],true])
  check(file+' 语言、焦点与原始字段',[layout.lang,layout.zh,layout.focus,layout.raw],[lang,[],true,false])
  for(const a of layout.tables){
    if(a.scroll>a.view+1)check(file+' 表可独立横滚',['auto','scroll'].includes(a.overflow))
    if(scrollEnd)check(file+' 末列可见',a.cols.at(-1)?.[1])
  }
  await page.screenshot({path:out(file),animations:'disabled',caret:'hide'})
  if(/quote/.test(label) && layout.width===360){
    // At this width the table header is visually hidden. Measure the rendered labels and values.
    const box=await target.evaluate(el=>{
      const wrap=el.querySelector('.table'), frame=wrap.getBoundingClientRect()
      const cells=[...wrap.querySelectorAll('tbody td')].map(td=>{
        const r=document.createRange()
        r.selectNodeContents(td)
        const b=r.getBoundingClientRect(), cell=td.getBoundingClientRect(), pseudo=getComputedStyle(td,'::before')
        return {label:pseudo.content.replace(/^"|"$/g,''),text:td.innerText,
          visible:pseudo.display!=='none'&&pseudo.visibility==='visible'&&pseudo.opacity!=='0'&&
            b.width>0&&b.height>0&&cell.left>=Math.max(0,frame.left)-1&&cell.right<=Math.min(innerWidth,frame.right)+1&&
            b.left>=cell.left-1&&b.right<=cell.right+1&&cell.top>=0&&cell.bottom<=innerHeight&&
            td.scrollWidth<=td.clientWidth+1&&r.getClientRects().length===1,
          top:cell.top,bottom:cell.bottom}
      })
      return {client:wrap.clientWidth,scroll:wrap.scrollWidth,left:wrap.scrollLeft,cells,
        stacked:cells.every((x,i)=>i===0||x.top>=cells[i-1].bottom-1)}
    })
    layout.gpQuote=box
    check(file+' 无需横滚即可同时看到四个标签和完整金额',
      [box.left,box.scroll<=box.client+1,box.stacked,box.cells.map(x=>x.visible),box.cells.map(x=>x.label),box.cells.map(x=>x.text)],
      [0,true,true,[true,true,true,true],t(['获配账户','获配总额','合同留存','决议日可付'],['Agreement','Entitlement','Held back','Available at declaration']),
        ['G','202,500.00','19,500.00','183,000.00']])
  }
  if(/gp-line|no-payout|available-after/.test(label)){
    const line=await target.evaluate(el=>{
      const a=el.querySelector('strong span'), b=el.querySelector('strong b')
      if(!a||!b)return null
      const debt=document.createRange(), pay=document.createRange()
      debt.selectNodeContents(a); pay.selectNodeContents(b)
      const x=[...debt.getClientRects()].at(-1), y=[...pay.getClientRects()][0]
      if(!x||!y)return null
      return {unpaid:a.innerText,current:b.innerText,gapY:y.top-x.bottom,distinct:y.top>=x.bottom,
        visible:[x,y].every(z=>z.width>0&&z.left>=0&&z.right<=innerWidth&&z.top>=0&&z.bottom<=innerHeight)}
    })
    layout.gpLine=line
    check(file+' 未付与当前可付分行且同时可见',[line?.distinct,line?.visible],[true,true])
  }
  report.screens.push({phase,role,file,...layout})
  save()
}
const BANK='银行存款', INV='应付投资人分配', CARRY='应付业绩报酬', HOLD='应付业绩报酬留存', PROFIT='利润分配', CAPITAL='投资人来款待分配'
const enAccounts={[BANK]:'Bank deposits',[INV]:'Distributions payable',[CARRY]:'Carry payable',[HOLD]:'Contractual Carry holdback',
  [PROFIT]:'Profit allocation',[CAPITAL]:'Unallocated investor funds'}
const vouchers={
  [dist]:[[CAPITAL,1000000],[PROFIT,500000],[INV,-1447500],[CARRY,-33000],[HOLD,-19500]],
  [first]:[[INV,150000],[CARRY,33000],[BANK,-183000]],
  [release]:[[HOLD,4500],[CARRY,-4500]],
  [refund]:[[BANK,33000],[PROFIT,-33000]],
  [second]:[[CARRY,4500],[BANK,-4500]],
  [last]:[[BANK,4500],[PROFIT,-4500]]
}
function verifyLines(no,lines,where){
  const actual=lines.map(l=>[l.account,l.dr_cr,l.amount_cents,l.currency])
  const expected=(vouchers[no]||[]).map(([k,n])=>[k,n>0?'D':'C',Math.abs(n)*100,'CNY'])
  check(no+' '+where+' 科目、方向、金额（分）、币种',actual.sort(),expected.sort())
}
async function entryTable(no){
  const table=drawer.locator('table').filter({has:page.getByRole('columnheader',{name:t('借方','Debit'),exact:true})})
  const expected=vouchers[no].map(([k,n])=>[t(k,enAccounts[k]),n>0?money(n):'—',n<0?money(-n):'—'])
  check(no+' 界面逐行借贷',(await tableRows(table)).sort(),expected.sort())
  return table
}
function financialState(s){
  return [s.cash,s.reserved,s.available,s.navBridge.gross,s.navBridge.accounts,s.distributions,s.retention,s.pools.map(p=>[p.id,p.gross])]
}
function balances(s,key){
  // All expectations below are in yuan and independent of server totals.
  // cash, unpaid batch, GP unpaid, held, currently payable, recoverable, refund pool, L1/L2 funded, L1/L2 refunded
  const expected={
    [dist]:[2500000,1500000,202500,19500,183000,0,0,0,0,0,0],
    [first]:[2317000,1317000,19500,19500,0,33000,0,15000,18000,0,0],
    [release]:[2317000,1317000,19500,15000,4500,33000,0,15000,18000,0,0],
    [refund]:[2350000,1317000,19500,15000,4500,0,33000,15000,18000,15000,18000],
    [second]:[2345500,1312500,15000,15000,0,4500,33000,15000,22500,15000,18000],
    [last]:[2350000,1312500,15000,15000,0,0,37500,15000,22500,15000,22500]
  }[key]
  const [cash,reserved,unpaid,held,now,,returned]=expected
  const b=s.distributions.find(x=>x.number===dist)
  const [a,c,g]=['L1','L2','G'].map(k=>by(b.rows,k))
  const actual=[s.cash,s.reserved,g.remaining,g.retained,g.payableNow,g.recoverable,s.pools.find(p=>p.id==='@refund')?.gross||0,
    a.fundedCarry,c.fundedCarry,a.refundPaid,c.refundPaid].map(yuan)
  check(key+' 现金、批次未付、GP 未付、留存、可付、可回拨、返还池及两户实付与回拨',actual,expected)
  check(key+' 两户来源、GP 留存、决议日总额及可用现金',
    [a.sourceHeld,c.sourceHeld,b.heldBalance,s.retention.total,b.carryHeld,g.due,g.carryIn,b.remaining,s.available].map(yuan),
    [15000,held-15000,held,held,19500,202500,52500,reserved,cash-reserved])
  check(key+' 逐户可付与未付守恒',[yuan(a.payableNow),yuan(c.payableNow),unpaid===held+now,b.rows.reduce((n,x)=>n+x.payableNow,0)===b.remaining-b.heldBalance],
    [870000,427500,true,true])
  const account=k=>yuan(s.navBridge.accounts.find(x=>x.name===k)?.balance??0)
  check(key+' 应付勾稽、总账余额及净资产',[s.navBridge.payableDiff,s.navBridge.diff,s.navBridge.complete,account(BANK),account(INV),account(CARRY),account(HOLD),yuan(s.navBridge.gross)],
    [{},0,true,cash,key===dist?-1447500:-1297500,key===dist?-33000:0-now,-held,1400000+returned])
  check(key+' 按 LP 核到期及剩余',s.retention.rows.map(x=>[x.lp,x.gp,yuan(x.held),yuan(x.released),yuan(x.outstanding),x.earliest,x.ready]).sort(),
    [['L1','G',15000,0,15000,due,s.asof>=due],['L2','G',4500,19500-held,held-15000,due,s.asof>=due&&held===19500]])
  report.balances.push({asof:s.asof,key,cash:actual[0],unpaid:actual[1],gpUnpaid:actual[2],held:actual[3],payable:actual[4],recoverable:actual[5],refundPool:actual[6],gross:yuan(s.navBridge.gross)})
}
async function blocked(label,status,reason){
  const before=await state()
  const err=await action('op_preview',()=>click(t('试算与核对','Preview'),drawer),status)
  report.denials.push([phase,role,'op_preview',status,safe(err.error)])
  check(label+' 业务拒绝原因',reason.test(err.error))
  const alert=drawer.getByRole('alert')
  await alert.first().waitFor()
  check(label+' 仅一个警示',await alert.count(),1)
  for(const target of [lang,lang==='en'?'zh-CN':'en']){
    await language(target)
    check(label+' 本地化原因',await visible(alert.first()),err.error.split(' / ')[lang==='en'?0:1])
    await absent(drawer,t('提交复核','Submit for review'))
    await snap(label,alert.first())
  }
  const after=await state()
  check(label+' 未新增事项或改变余额',isDeepStrictEqual([before.records,financialState(before)],[after.records,financialState(after)]))
}

// Each positive write is made by a visible UI action. Direct requests only read or test rejection.
async function authorize(v){
  const no=v.data.number, terms=v.type==='deal_terms', at=v.day
  const before=financialState(await state())
  verifyLines(no,v.lines,'试算')
  if(!terms)await entryTable(no)
  const item=await action('op_submit',()=>click(t('提交复核','Submit for review'),drawer))
  await drawer.waitFor({state:'detached'})
  check(no+' 经办送审',[item.creator===uid,item.number,item.version,item.status,item.payload.signature===v.signature],[true,no,1,'pending',true])
  await open(no,t('待复核','Pending review'))
  await absent(drawer,t('通过','Approve'),t('核对过账','Check and post'))
  await close()
  await api('op_review',{...cmd(item),accept:true},403,/Independent review required/)
  const pending=await state()
  check(no+' 自审拒绝仍待复核且余额不动',[pending.records.find(x=>x.id===item.id)?.status,isDeepStrictEqual(financialState(pending),before)],['pending',true])
  if(no===release){
    await profile('ir')
    await absent(page.locator('nav'),'Ledger','Operations')
    await api('ops',{asof:at},403,/No access/)
    await api('op_preview',{data:v.data},403,/No access/)
    await api('op_review',{...cmd(item),accept:true},403,/No access/)
    await api('post',cmd(item),403,/无总账访问权限/)
    await snap('07-distribution-role',page.locator('.fundline'))
    await profile('read',at)
    await absent(bar(),'Record payout','Release Carry holdback','Carry clawback')
    check('只读岗不显示待审解付',await row(no).count(),0)
    await api('op_preview',{data:v.data},403,/Preparer only/)
    await api('op_review',{...cmd(item),accept:true},403,/Independent review required/)
    await api('post',cmd(item),403,/只有复核岗/)
    await register(false)
    await snap('07-read-before-release',book(),true)
  }
  await profile('review',at,terms)
  await absent(bar(),...(terms?['Project terms']:['New distribution','Record payout','Release Carry holdback','Carry clawback']))
  await api('op_submit',{data:v.data,signature:v.signature},403,/Preparer only/)
  if(!terms)await api('post',cmd(item),409,/须先复核/)
  await open(no,'Pending review')
  await absent(drawer,'Withdraw','Check and post')
  if(terms)await includes(drawer,'Hold '+Number(v.data.holdPct).toFixed(2)+'%','Release on or after '+due)
  if(no===dist){
    await quote(drawer)
    await snap('02-review-quote',drawer.locator('.deal-schedule'))
    await width(360)
    await snap('02-review-quote',await quote(drawer))
  }
  if(!terms)await entryTable(no)
  if([dist,release,refund,second].includes(no))await language('zh-CN')
  if(no===release){
    await width(360)
    await includes(drawer,'L2 → G','解付后该户留存','4,500.00')
    await snap('04-review-release',await entryTable(no),true)
  }
  if(no===dist)await snap('02-review-quote',await quote(drawer))
  if(!terms)await entryTable(no)
  const confirm=async post=>{
    await click(post?t('核对过账','Check and post'):t('通过','Approve'),drawer)
    const tick=drawer.getByRole('checkbox')
    check(no+' '+(post?'过账':'审批')+' 确认框未预勾且必填',await tick.evaluate(e=>[e.checked,e.required]),[false,true])
    await tick.check()
    const result=await action(post?'post':'op_review',()=>click(post?t('确认过账','Confirm posting'):t('确认通过','Confirm approval'),drawer))
    await drawer.waitFor({state:'detached'})
    return result
  }
  const approved=await confirm(false)
  check(no+' 独立复核与版本',[approved.reviewer===uid,approved.creator!==uid,approved.version,approved.status,approved.payload.signature===v.signature],[true,true,2,'approved',true])
  if(terms){
    await row(no).getByText(t('已生效','Effective'),{exact:true}).waitFor()
    const p=(await state()).pools.find(x=>x.id===project)
    const a=by(p.people,v.code)
    check(no+' 项目覆盖独立生效',[a.override,a.termsId===item.id,a.terms.holdPct,a.terms.releaseAfter,a.terms.carry],[true,true,v.terms.holdPct,due,v.terms.carry])
    return
  }
  check(no+' 批准待过账时未变动',isDeepStrictEqual(financialState(await state()),before))
  await open(no,t('待过账','To post'))
  const {seq}=await confirm(true)
  const je='JE-'+String(seq).padStart(6,'0')
  await open(no,t('已过账','Posted'))
  await includes(drawer,je)
  await absent(drawer,t('通过','Approve'),t('核对过账','Check and post'))
  await close()
  await api('post',cmd(approved),409,/已经过账/)
  const ledger=await api('ledger',{month:at.slice(0,7)})
  const entries=ledger.entries.filter(e=>e.item===item.id)
  check(no+' 仅一张已过账且当月平衡',[entries.length,ledger.debit===ledger.credit],[1,true])
  const e=entries[0]
  check(no+' 过账来源、人员、日期、版本',[e.source,e.maker,e.reviewer,e.day,e.seq,e.version],[no,'经办01','复核02',at,seq,2])
  verifyLines(no,e.lines,'过账')
  const extra=no.startsWith('RET08-MAR-')
  const journal=extra?report.fixtureEntries:report.entries
  journal.push({no,je,day:e.day,maker:e.maker,reviewer:e.reviewer,lines:e.lines.map(l=>[l.account,l.dr_cr,yuan(l.amount_cents)])})
  if(extra)return item.id
  if(no===dist)batch=item.id
  const s=await state()
  balances(s,no)
  if(no===release)check('解付不动现金、未付、可用和净资产',financialState(s).slice(0,4),before.slice(0,4))
}
async function terms(){
  step('R01 两户项目条款与独立复核')
  await profile('prepare',day,true)
  const s=await state()
  const p=s.pools.find(p=>p.name==='Cobalt')
  must(s.fundName===name && p && !s.distributions.length && !s.retention && !s.carryBalance,'需要全新 Keel 样例')
  check('Cobalt 现金与项目本金',[p.available,...['L1','L2','G'].map(k=>by(p.people,k).paid)].map(yuan),[2500000,600000,300000,100000])
  ids=Object.fromEntries(s.people.map(a=>[a.code,a.id]))
  project=p.id
  for(const [lp,rate,held] of [['L1','10','50'],['L2','15','20']]){
    await profile('prepare',day,true)
    if(lp==='L1')await language('zh-CN')
    await form(t('项目专属条款','Project terms'),'RET08-'+lp)
    await fill({project,interest:ids[lp],gp:ids.G,hurdle:'0',carry:rate,catchup:'0',holdPct:held})
    check(lp+' 留存比例非零时必须有日期',await field('releaseAfter').evaluate(e=>e.required && e.validity.valueMissing))
    await fill({releaseAfter:due})
    await width(360)
    await includes(drawer,t('Carry 留存比例','Holdback %'),t('最早解付日','Earliest release'))
    await snap('01-'+lp+'-terms',field('holdPct'))
    await language(t('en','zh-CN'))
    const values=await Promise.all(['project','interest','gp','carry','holdPct','releaseAfter'].map(k=>field(k).inputValue()))
    check(lp+' 切换语言保留项目和分户条件',[values[0]===project,values[1]===ids[lp],values[2]===ids.G,...values.slice(3)],[true,true,true,rate,held,due])
    if(lp==='L1'){
      await fill({holdPct:'100.01'})
      await blocked('01-invalid-rate',422,/Check holdback percentage/)
      await fill({holdPct:held})
    }
    const v=await preview()
    check(lp+' 费率、比例、日期及计息',[v.code,v.terms.gp===ids.G,v.terms.carry,v.terms.holdPct,v.terms.releaseAfter,v.terms.hurdle,v.terms.catchup,v.terms.interestMode,v.terms.dayCount],
      [lp,true,+rate*100,+held*100,due,0,0,'simple','ACT365'])
    await includes(drawer,'Cobalt',lp,held+'.00%',due)
    await snap('01-'+lp+'-preview',drawer.locator('small.deal-line').first())
    await authorize(v)
  }
}
async function quote(scope){
  const q=scope.locator('.deal-schedule').filter({has:page.locator('table')})
  await q.waitFor()
  const heads=await q.locator('th').allInnerTexts()
  check('决议日列标题及 GP 金额',[heads,await tableRows(q)],[
    t(['获配账户','获配总额','合同留存','决议日可付'],['Agreement','Entitlement','Held back','Available at declaration']),
    [['G','202,500.00','19,500.00','183,000.00']]])
  await includes(q,t('决议日可付金额','Available at declaration'),'1,480,500.00 · '+t('合同留存','Held back')+' 19,500.00',
    'L1 · 50.00% · 15,000.00 · '+t('最早解付 ','Earliest release ')+due,'L2 · 20.00% · 4,500.00 · '+t('最早解付 ','Earliest release ')+due)
  for(const [lp,gross,capital,out,incoming,total] of [['L1',900000,600000,30000,0,870000],['L2',450000,300000,22500,0,427500],['G',150000,100000,0,52500,202500]]){
    const member=scope.locator('.deal-member').filter({hasText:' · '+lp+' · '})
    const facts=await member.locator('.deal-facts > div').evaluateAll(xs=>Object.fromEntries(xs.map(x=>[x.firstElementChild.innerText,x.lastElementChild.innerText])))
    check(lp+' 画面毛额、返本、扣出、收到及获配',t(['毛权益','返本','扣 Carry','收 Carry','获配总额'],['Gross','Capital','Carry out','Carry in','Entitlement']).map(k=>facts[k]),[gross,capital,out,incoming,total].map(money))
  }
  return q
}
async function declare(){
  step('R02 分配试算、决议日可付与留存')
  await profile('prepare')
  await form('New distribution',dist)
  await fill({project,amount:'1500000'})
  await language('zh-CN')
  const v=await preview()
  check('分配总额、返本、Carry、留存、当日可付',[v.amount,v.principal,v.carry,v.carryHeld,v.distributable].map(yuan),[1500000,1000000,52500,19500,1480500])
  check('LP 扣款与留存来源、GP 获配及留存',['L1','L2','G'].map(k=>{
    const r=by(v.rows,k)
    return [r.due,r.carry,r.heldFrom||0,r.carryIn,r.carryHeld||0].map(yuan)
  }),[[870000,30000,15000,0,0],[427500,22500,4500,0,0],[202500,0,0,52500,19500]])
  await snap('02-quote',await quote(drawer))
  await width(360)
  await snap('02-quote-start',await quote(drawer))
  await language('en')
  await snap('02-quote-start',await quote(drawer))
  await authorize(v)
}

const book=()=>page.locator('.ops .je-desk').filter({has:page.getByRole('heading',{name:t('Carry 留存台账','Carry holdbacks'),exact:true})})
const history=()=>page.locator('.ops details').filter({has:page.locator('summary').filter({hasText:dist})})
async function register(released){
  const reg=book()
  await reg.waitFor()
  await includes(reg,t('未解付 ','Outstanding ')+(released?'15,000.00':'19,500.00'),
    t('实际付款另行登记','Record the actual payment separately'))
  const status=date<due?t('未到期','Not due'):role==='prepare'?t('申请解付','Request release'):t('已到期','Eligible')
  const rows=await tableRows(reg)
  check('台账逐户金额、日期及状态',rows.sort(),[
    [dist+' L1 → G','15,000.00','0.00','15,000.00',due,status],
    [dist+' L2 → G','4,500.00',released?'4,500.00':'0.00',released?'0.00':'4,500.00',due,released?t('已解付','Released'):status]])
  check('可申请解付的行数',await button(t('申请解付','Request release'),reg).count(),date<due||role!=='prepare'?0:released?1:2)
}
async function gpLine(remaining,now){
  const details=history()
  const summary=details.locator(':scope > summary')
  await summary.waitFor()
  if(!await details.evaluate(e=>e.open))await summary.click()
  const gp=details.locator('.pair').filter({hasText:'Keel GP'})
  await includes(gp,t('未付 ','Unpaid ')+money(remaining),t('当前可付 ','Available now ')+money(now))
  check('GP 快捷付款可用性',await button(t('登记付款','Record payout'),gp).count(),role==='prepare'&&now>0?1:0)
  return gp
}
async function choices(expected){
  const values=await field('interest').locator('option').evaluateAll(opts=>opts.map(o=>o.value).filter(Boolean))
  check('可选对象仅 '+expected.join('、'),values.map(id=>Object.keys(ids).find(k=>ids[k]===id)).sort(),expected.slice().sort())
}
async function noPay(held){
  await language('en')
  const gp=await gpLine(held,0)
  await width(360)
  await snap('03-no-payout-'+held,gp)
  await language('zh-CN')
  await snap('03-no-payout-'+held,await gpLine(held,0))
  await form('分配付款','RET08-NO-PAY')
  await fill({distribution:batch})
  await choices(['L1','L2'])
  await close()
  await api('op_preview',{data:{type:'payout',distribution:batch,interest:ids.G,day:date,number:'RET08-NO-PAY',ref:'Training',amount:'0.01',bank:'SIM-NONE'}},422,/Exceeds available distribution/)
}

// Native required fields must block a real click before any request can leave the form.
async function missingField(no,key){
  const calls=[]
  const listen=req=>{
    const endpoint=new URL(req.url()).pathname
    if(['/api/op_preview','/api/op_submit'].includes(endpoint))calls.push(endpoint)
  }
  page.on('request',listen)
  try{
    const label=t('试算与核对','Preview')
    const el=field(key)
    const blocked=await el.evaluate(e=>e.required && e.willValidate && e.validity.valueMissing && !e.form.noValidate)
    check(no+' 缺少 '+key+'，表单必填校验生效',blocked)
    must(blocked,no+' 改选后仍可沿用 '+key)
    await click(label,drawer)
    await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))))
    check(no+' 缺少 '+key+' 时焦点回到空字段，未试算、未送审',
      [await el.evaluate(e=>document.activeElement===e && e.matches(':invalid')),calls,await drawer.locator('.op-hash').count(),
        await button(t('提交复核','Submit for review'),drawer).count()],[true,[],0,0])
    await snap(no+'-required-'+key,el)
  }finally{page.off('request',listen)}
}

async function changeAndRetype({kind,no,from,to,startAmount,fromBatch,toBatch,changeBatch=false}){
  const cash=kind!=='hold_release'
  const oldBank='SIM-OLD-'+no, newBank='SIM-NEW-'+no, amount='123.45'
  const before=await state()
  if(cash)await fill({bank:oldBank})
  const bankValue=async()=>cash?field('bank').inputValue():null
  check(no+' 变更前有金额和对应流水号',
    [await field('distribution').inputValue()===fromBatch,await field('interest').inputValue()===ids[from],
      await field('amount').inputValue(),await bankValue(),await field('bank').count()],
    [true,true,startAmount,cash?oldBank:null,cash?1:0])
  await snap(no+'-before',field('amount'))
  await fill(changeBatch?{distribution:toBatch}:{interest:ids[to]})
  const cleared=async()=>[await field('amount').inputValue(),await bankValue()]
  const empty=['',cash?'':null]
  const afterChange=await cleared()
  check(no+' 改选即时清空金额及适用的流水号',afterChange,empty)
  check(no+' 改选批次同步重置对象，改户保留批次',
    [await field('distribution').inputValue()===toBatch,await field('interest').inputValue()===(changeBatch?'':ids[to])],[true,true])
  if(changeBatch){
    await snap(no+'-batch-cleared',field('interest'))
    await fill({interest:ids[to]})
  }
  check(no+' 确定新对象后旧值没有恢复',await cleared(),empty)
  const title=kind==='payout'?t('当前可付','Available now'):cash?t('实付可回拨','Paid and recoverable'):t('待解付','Awaiting release')
  const limit=changeBatch?(kind==='payout'?7200:6000):(cash?870000:15000)
  await includes(drawer,to+' · '+title+' '+money(limit))
  await missingField(no,'amount')
  await fill({amount})
  if(cash){
    await missingField(no,'bank')
    await fill({bank:newBank})
  }
  const v=await preview()
  check(no+' 重填后按新对象、新批次、新金额和新流水试算',
    [v.type,v.data.interest===ids[to],v.data.distribution===toBatch,v.amount,v.data.bank??null,v.bank??null],
    [kind,true,true,12345,cash?newBank:null,cash?newBank:null])
  check(no+' 试算后允许送审，未沿用原流水',
    [await button(t('提交复核','Submit for review'),drawer).isEnabled(),(await visible(drawer)).includes(oldBank)],[true,false])
  await includes(drawer,'123.45',to==='L1'?'Drift LP':'Keel GP',...(cash?[newBank]:[]))
  await snap(no+'-retyped',drawer.getByRole('heading',{name:t('记账凭证 · CNY','Journal · CNY')}))
  await close()
  const after=await state()
  check(no+' 只试算，退出后无新记录、余额不变',isDeepStrictEqual([before.records,financialState(before)],[after.records,financialState(after)]))
  report.switches.push({no,kind,lang,from,to,changeBatch,startAmount,afterChange,retyped:yuan(v.amount),
    oldBankCleared:cash?afterChange[1]==='':null,newBankMatched:cash?v.bank===newBank:null})
}
async function checkSwitch(kind,scope,caption,no){
  await width(360)
  await form(caption,no,scope)
  const pay=kind==='payout'
  await changeAndRetype({kind,no,from:pay?'G':'L2',to:'L1',startAmount:pay?'183000.00':'4500.00',fromBatch:batch,toBatch:batch})
}
async function payout(no,unpaid,now,held){
  const initial=no===first
  const code=initial?'03':'06'
  const gp=await gpLine(unpaid,now)
  await width(360)
  await snap(code+'-gp-line',gp)
  await language('zh-CN')
  await snap(code+'-gp-line',await gpLine(unpaid,now))
  await form('登记付款',no,gp)
  check('按 GP 及当前可付额预填',[await field('interest').inputValue()===ids.G,await field('distribution').inputValue()===batch,await field('amount').inputValue()],[true,true,now.toFixed(2)])
  await fill({bank:'SIM-'+no})
  let note=drawer.locator('.note').filter({hasText:'G · '})
  await includes(note,'当前可付 '+money(now),'仍留存 '+money(held))
  await snap(code+'-prefill',note)
  await language('en')
  await includes(note,'Available now '+money(now),'Still held '+money(held))
  await snap(code+'-prefill',note)
  await fill({amount:String(unpaid)})
  await blocked(code+'-whole-unpaid',422,/Exceeds available distribution/)
  await fill({amount:now+'.01'})
  await blocked(code+'-overpay',422,/Exceeds available distribution/)
  await fill({amount:String(now)})
  const v=await preview()
  check(no+' 实付及 Carry 成分',[v.data.interest===ids.G,yuan(v.amount),yuan(v.carryPaid)],[true,now,initial?33000:4500])
  check(no+' 付款来源',v.carrySources.map(x=>[x.code,yuan(x.amount)]).sort(),initial?[['L1',15000],['L2',18000]]:[['L2',4500]])
  await includes(drawer,'Keel GP',money(now),t('其中 Carry','Carry component'))
  await snap(code+'-journal',await entryTable(no),true)
  await authorize(v)
}
async function firstPay(){
  step('R03 GP 可付上限与首次付款')
  await profile('prepare')
  await register(false)
  await snap('03-not-due',book())
  await gpLine(202500,183000)
  await width(360)
  await snap('03-history-quote',await quote(history()))
  await language('zh-CN')
  await snap('03-history-quote',await quote(history()))
  await language('en')
  await checkSwitch('payout',await gpLine(202500,183000),'Record payout','RET08-SWITCH-P')
  await payout(first,202500,183000,19500)
  await profile('prepare')
  await noPay(19500)
}
const tryRelease=(interest,amount)=>api('op_preview',{data:{number:'RET08-DENY',ref:'Training',type:'hold_release',interest,distribution:batch,amount,day:date}},409,/No eligible provision/)
async function unlock(){
  step('R04 解付限制与 L2 到期解付')
  await profile('prepare','2026-01-31')
  await register(false)
  await form('Release Carry holdback','RET08-EARLY')
  await fill({distribution:batch})
  await choices(['L1','L2'])
  await fill({interest:ids.L2,amount:'4500'})
  check('解付不需要银行流水',await field('bank').count(),0)
  await width(360)
  await blocked('04-too-early',409,/earliest release date/)
  await close()
  await profile('prepare',due)
  balances(await state(),first)
  await register(false)
  await tryRelease(ids.G,'1')
  await width(360)
  await snap('04-eligible-source',book())
  await snap('04-eligible',book(),true)
  await language('zh-CN')
  await register(false)
  await snap('04-eligible-source',book())
  await snap('04-eligible',book(),true)
  const source=book().locator('tbody tr').filter({hasText:'L2 → G'})
  await checkSwitch('hold_release',source,'申请解付','RET08-SWITCH-L')
  await form('申请解付',release,source)
  check('按来源预填 L2、金额和批次',[await field('interest').inputValue()===ids.L2,await field('amount').inputValue(),await field('distribution').inputValue()===batch,await field('bank').count()],[true,'4500.00',true,0])
  await includes(drawer,'不生成银行流水','L2 · 待解付 4,500.00 → G','最早解付 '+due)
  await snap('04-release-form',field('amount'))
  await fill({amount:'4500.01'})
  await blocked('04-over-release',409,/Above retained amount/)
  await fill({amount:'4500'})
  const v=await preview()
  check('来源、受益、金额及剩余',[v.charged,v.beneficiary===ids.G,v.name,v.code,yuan(v.amount),v.remaining,v.releaseAfter,!v.bank,!v.data.bank],
    ['L2',true,'Keel GP','G',4500,0,due,true,true])
  await includes(drawer,'Source LP → recipient GP','L2 → G','Balance after release')
  await snap('04-reclassify',await entryTable(release),true)
  await authorize(v)
  await profile('prepare',due)
  await register(true)
  await snap('04-released',book())
  await tryRelease(ids.L2,'0.01')
  await form('Release Carry holdback','RET08-REPEAT')
  await fill({distribution:batch})
  await choices(['L1'])
  await close()
  await gpLine(19500,4500)
  await snap('04-available-after',await gpLine(19500,4500))
  await language('zh-CN')
  await snap('04-available-after',await gpLine(19500,4500))
}
async function claw(no,amount,expected){
  const code=no===refund?'05':'06'
  await profile('prepare',due)
  await width(360)
  await form('Carry clawback',no)
  await fill({distribution:batch})
  await choices(['G'])
  await fill({interest:ids.G,bank:'SIM-'+no,amount:amount+'.01'})
  await includes(drawer,'Paid and recoverable '+money(amount))
  await snap(code+'-recoverable',field('amount'))
  await blocked(code+'-over-clawback',422,/Exceeds paid carry/)
  await fill({amount:String(amount)})
  await includes(drawer,'实付可回拨 '+money(amount))
  const v=await preview()
  check(no+' 按实付来源回拨',v.refunds.map(x=>[x.code,yuan(x.amount)]).sort(),expected)
  await includes(drawer,'回拨返还池 · 分户归属')
  const columns=await pairs(drawer)
  for(const [k,n] of expected)check(no+' 回拨预览 '+k,columns[(k==='L1'?'Drift':'Pine')+' LP · '+k],money(n))
  await snap(code+'-clawback',drawer.getByRole('heading',{name:'回拨返还池 · 分户归属'}))
  await language('en')
  await includes(drawer,'Clawback refunds by agreement')
  await snap(code+'-clawback',drawer.getByRole('heading',{name:'Clawback refunds by agreement'}))
  await authorize(v)
  await profile('prepare',due)
  await form('Carry clawback','RET08-REPEAT-C')
  check('已全额回拨的批次不可重选',await field('distribution').locator('option:not([value=""])').count(),0)
  await close()
  await api('op_preview',{data:{number:'RET08-REPEAT-C',type:'clawback',day:due,interest:ids.G,distribution:batch,amount:'0.01',bank:'SIM-REPEAT',ref:'Training'}},422,/Exceeds paid carry/)
}

async function books(){
  step('R07 只读回查、逐月总账及财报')
  await profile('read',due)
  await register(true)
  await gpLine(15000,0)
  await absent(history(),'Record payout')
  await row(release).getByText('Posted',{exact:true}).waitFor()
  await click('View',row(release))
  await drawer.locator('table').waitFor()
  await entryTable(release)
  await absent(drawer,'Check and post','Approve','Withdraw')
  check('只读详情无制单依据及银行号',/Synthetic LPA|SIM-RET08|SHA-256/.test(await visible(drawer)),false)
  await close()
  await profile('read',day)
  await register(false)
  balances(await state(),first)
  await snap('07-january-history',book())
  await click('Ledger',page.locator('nav'))
  const input=page.locator('input[type=month][aria-label]').first()
  const fin=page.locator('.fin-desk')
  for(const m of ['2026-01','2026-02']){
    await width(1440)
    await language(m==='2026-01'?'en':'zh-CN')
    if(await input.inputValue()!==m)await action('ledger',()=>input.fill(m))
    await fin.locator('.je-title').filter({hasText:m}).waitFor()
    await page.locator('.tabs.balance button').filter({hasText:t('本月已过账','Posted this month')}).click()
    const items=report.entries.filter(x=>x.day.startsWith(m))
    check(m+' 凭证张数',items.length,m==='2026-01'?2:4)
    for(const entry of items){
      const tr=page.locator('tbody tr').filter({hasText:entry.je}).filter({hasText:entry.no})
      await click(t('凭证明细','View entry'),tr)
      await includes(drawer,entry.no,entry.day,t('经办01','Maker 01'),t('复核02','Reviewer 02'))
      const table=await entryTable(entry.no)
      if(entry.no===dist||entry.no===release||entry.no===refund)await snap('07-ledger-'+entry.no,table)
      await close()
    }
    const s=await action('financials',()=>fin.locator('.je-title').click())
    check(m+' 财报留存余额',yuan(s.retention.total),m==='2026-01'?19500:15000)
    await click(t('合伙人权益','Capital'),fin.locator('.fin-preview .tabs'))
    const hold=fin.locator('.fin-preview table').filter({hasText:'LP → GP'})
    await hold.waitFor()
    const feb=m==='2026-02'
    check(m+' 财报分户留存及解付',(await tableRows(hold)).sort(),[
      [dist+' Cobalt','L1 → G','15,000.00','0.00','15,000.00',due],
      [dist+' Cobalt','L2 → G','4,500.00',feb?'4,500.00':'0.00',feb?'0.00':'4,500.00',due]])
    await snap('07-financials-'+m,hold)
    await fin.locator('.je-title').click()
  }
}

// Keep the January/February oracle intact. Two extra March batches give all three selectors
// two actual eligible entries, including paid Carry for the clawback selector.
async function batchSwitches(){
  step('R09 两个可用批次间改选付款、解付与回拨')
  const march='2026-03-01', groups=[]
  const jan=financialState(await state(day)), feb=financialState(await state(due))
  for(const scale of [1,2]){
    await profile('prepare',march)
    const no='RET08-MAR-D'+scale,pay='RET08-MAR-P'+scale
    vouchers[no]=[[PROFIT,100000*scale],[INV,-89500*scale],[CARRY,-6600*scale],[HOLD,-3900*scale]]
    vouchers[pay]=[[INV,10000*scale],[CARRY,3000*scale],[BANK,-13000*scale]]
    await form('New distribution',no)
    await fill({project,amount:String(100000*scale)})
    const v=await preview()
    check(no+' 返本、Carry、留存和决议日 GP 可付',
      [v.principal,v.carry,v.carryHeld,by(v.rows,'G').due-v.carryHeld].map(yuan),[0,10500*scale,3900*scale,16600*scale])
    const id=await authorize(v)
    groups.push(id)
    await profile('prepare',march)
    await form('Record payout',pay)
    await fill({distribution:id,interest:ids.G,amount:String(13000*scale),bank:'SIM-'+pay})
    await authorize(await preview())
    const b=(await state()).distributions.find(b=>b.id===id)
    const gp=by(b.rows,'G')
    check(pay+' 付款后 GP 可付、可回拨及 L1 可解付',
      [gp.payableNow,gp.recoverable,by(b.rows,'L1').sourceHeld].map(yuan),[3600*scale,3000*scale,3000*scale])
  }
  await profile('prepare',march)
  await width(360)
  for(const [kind,label,lp,initial] of [
    ['payout','Record payout','G','3600.00'],
    ['hold_release','Release Carry holdback','L1','3000.00'],
    ['clawback','Carry clawback','G','3000.00']]){
    const no='RET08-BATCH-'+kind.toUpperCase()
    await language('en')
    await form(label,no)
    const eligible=await field('distribution').locator('option').evaluateAll(opts=>opts.map(o=>o.value))
    check(no+' 同时存在两个不同的有效选项',groups[0]!==groups[1]&&groups.every(id=>eligible.includes(id)))
    await fill({distribution:groups[0],interest:ids[lp],amount:initial})
    if(kind!=='payout')await language('zh-CN')
    await changeAndRetype({kind,no,from:lp,to:lp,fromBatch:groups[0],toBatch:groups[1],startAmount:initial,changeBatch:true})
  }
  check('改批次试算未影响一月、二月的余额与分户记录',
    [isDeepStrictEqual(jan,financialState(await state(day))),isDeepStrictEqual(feb,financialState(await state(due)))],[true,true])
  check('两次改户和三次改批均已重填试算',report.switches.map(x=>[x.kind,x.changeBatch,x.retyped]),[
    ['payout',false,123.45],['hold_release',false,123.45],['payout',true,123.45],['hold_release',true,123.45],['clawback',true,123.45]])
  check('补充场景仅过账两笔分配及两笔付款',new Set(report.fixtureEntries.map(x=>x.je)).size,4)
  check('改选仅试算，无额外送审或过账',['op_submit','op_review','post'].map(k=>report.http.filter(([,,e,s])=>e===k&&s===200).length),[12,12,10])
}
async function main(){
  console.log('Evidence',work)
  await start()
  await terms()
  await declare()
  await firstPay()
  await unlock()
  step('R05 按首笔已付 Carry 回拨')
  await claw(refund,33000,[['L1',15000],['L2',18000]])
  step('R06 支付解付部分并按 L2 实付回拨')
  await payout(second,19500,4500,15000)
  await claw(last,4500,[['L2',4500]])
  await noPay(15000)
  await books()
  step('R08 覆盖核对与构建校验')
  for(const w of [1440,360])check(w+' 像素双语覆盖',[...new Set(report.screens.filter(x=>x.width===w).map(x=>x.lang))].sort(),['en','zh-CN'])
  check('四角色覆盖',[...new Set(report.screens.map(x=>x.role))].sort(),Object.keys(roles).sort())
  check('八次经办送审、八次审批、六次过账',['op_submit','op_review','post'].map(k=>report.http.filter(([,,e,s])=>e===k&&s===200).length),[8,8,6])
  check('六张独立凭证',new Set(report.entries.map(x=>x.je)).size,6)
  await batchSwitches()
  check('中英文制单、复核和历史均有 360 像素金额实测',report.screens.filter(x=>x.gpQuote).length,6)
  for(const x of [...report.entries,...report.fixtureEntries]){
    check(x.no+' 原币借贷平衡',x.lines.reduce((sum,[,side,n])=>sum+(side==='D'?n:-n),0),0)
  }
  check('证据无重名且全部落盘',new Set(report.screens.filter(x=>fs.existsSync(out(x.file))).map(x=>x.file)).size,report.screens.length)
  check('HTTP 拒绝与预期完全一致',report.http.filter(([p,,e,s])=>s>=400&&!(p==='启动'&&e==='state'&&s===401)),report.denials.map(x=>x.slice(0,4)))
  check('构建及后端文件未变化',isDeepStrictEqual(hashes(),report.build))
}
main().catch(async e=>{
  check('中断',safe(e.stack||e),'完成全部步骤')
  if(role && page && !page.isClosed())await page.screenshot({path:out('failure.png'),animations:'disabled'}).catch(()=>{})
}).finally(async()=>{
  if(browser)await browser.close().catch(()=>check('浏览器关闭',false))
  if(server?.pid && server.exitCode===null && server.signalCode===null){
    const done=once(server,'exit')
    server.kill()
    await done
  }
  report.ended=new Date().toISOString()
  report.result=report.failures.length?'FAIL':'PASS'
  save()
  console.log(report.result,report.checks.length+' checks, '+report.failures.length+' failures, '+report.screens.length+' screenshots')
  process.exitCode=report.failures.length?1:0
})
