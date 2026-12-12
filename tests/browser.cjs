const {chromium}=require('playwright'),{spawn}=require('child_process'),fs=require('fs'),os=require('os'),assert=require('assert/strict'),path=require('path')
const root=path.resolve(process.argv[2]||'.'),shots=path.resolve('.qa')
fs.mkdirSync(shots,{recursive:true})
const work=fs.mkdtempSync(path.join(shots,'FundHarbor 验收-'))
const servers=[],errors=[],requests=new Set()
const desktop=process.env.CX_ENGINE==='word'
const portable=path.join(root,'runtime/python.exe')
function selectHost(){
 if(!desktop)return portable
 const {execFileSync}=require('child_process')
 const output=execFileSync('cmd.exe',['/d','/c','call','"FundHarbor Demo.cmd"','--check'],{cwd:root,windowsHide:true,windowsVerbatimArguments:true,encoding:'utf8'})
 assert(output.includes('Checked sample'))
 if(output.includes('| portable'))return portable
 assert(output.includes('| installed CPython 3.14'))
 for(const host of [path.join(process.env.LOCALAPPDATA,'Programs/Python/Python314/python.exe'),path.join(process.env.ProgramFiles,'Python314/python.exe')]){
   if(!fs.existsSync(host))continue
   try{execFileSync(host,['-I','-S','-B','app/launch.py','--probe'],{cwd:root,windowsHide:true});return host}catch{}
 }
 throw new Error('No compatible desktop host')
}
const host=selectHost()
async function start(demo){
 const proc=spawn(host,['-I','-S','-B','app/launch.py','--headless','--data',work,...(demo?['--demo']:[])],{cwd:root,windowsHide:true})
 servers.push(proc)
 proc.stderr.on('data',s=>{errors.push(s.toString());console.error(s.toString().slice(0,700))})
 proc.on('error',e=>errors.push(e.message))
 return new Promise((res,rej)=>{proc.stdout.once('data',s=>res(s.toString().trim()));proc.once('exit',()=>rej(Error('Server exit')))})
}
async function main(){
 const browser=await chromium.launch({channel:'chrome',headless:true})
 const page=await browser.newPage({viewport:{width:1366,height:768},acceptDownloads:true})
 page.setDefaultTimeout(4400)
 page.on('pageerror',e=>errors.push(e.message))
 await page.route('**/*',r=>{const u=new URL(r.request().url());if(u.hostname==='127.0.0.1'||u.protocol==='blob:')return r.continue();requests.add(u.hostname);return r.abort()})
 const role=(s)=>page.getByRole('button',{name:s,exact:true}),click=s=>role(s).last().click()
 const fill=(n,v)=>page.locator('[name="'+n+'"]').fill(v),visible=s=>page.getByText(s,{exact:true}).first().waitFor({state:'visible'})
 const shot=async name=>{await page.screenshot({path:path.join(shots,name+'.png'),animations:'disabled',fullPage:true})}
 const close=async()=>{await click('关闭');await page.locator('[role=dialog]').waitFor({state:'detached'})}
 const switchTo=async name=>{await click('换身份');await page.locator('.ids button').filter({hasText:name}).click();await page.locator('[role=dialog]').waitFor({state:'detached'});await page.locator('.user b').filter({hasText:name}).waitFor({state:'attached'})}
 const row=async (v,b)=>page.locator('tbody tr').filter({hasText:v}).getByRole('button',{name:b}).click()
 const approve=async()=>{await click('通过复核');await page.locator('.drawer input[type=checkbox]').check();await click('确认通过');await page.locator('[role=dialog]').waitFor({state:'detached'})}
 const download=async(b,suffix)=>{const [d]=await Promise.all([page.waitForEvent('download'),b.click()]);assert(d.suggestedFilename().endsWith(suffix));assert(fs.statSync(await d.path()).size>1500)
 if(desktop&&suffix==='.pdf'){
    const pdf=path.join(work,'desktop.pdf')
    await d.saveAs(pdf)
    require('child_process').execFileSync(portable,['-B','-c',"import pymupdf,sys;d=pymupdf.open(sys.argv[1]);assert d.page_count>0 and 'Word' in d.metadata['producer']",pdf])
 }
 }
 const fit=async()=>{const info=await page.evaluate(()=>[innerWidth,document.documentElement.scrollWidth]);assert(info[0]>=info[1],info.toString())}
 try{
  const url=await start(true);await page.goto(url)
  await visible('选择样例身份');await shot('login')
  await page.locator('.ids button').filter({hasText:'经办01'}).click()
  await visible('1,400,000.00');await fit();await shot('home')
  await page.locator('select[aria-label="切换基金"]').selectOption({index:1})
  await page.locator('.kicker').filter({hasText:'独立复核'}).waitFor()
  assert.equal(await role('新增投资关系').count(),0)
  await page.locator('select[aria-label="切换基金"]').selectOption({index:0})
  await click('发起缴款');await click('试算分摊');await visible('5,442,500.00')
  await shot('split');await click('提交复核');await visible('缴款批次已提交复核')
  await switchTo('复核02');await click('复核中心');await row('CC-08','复核');await approve()
  await row('DEMO-0712-02','复核');await shot('review');await approve()
  await click('缴款批次');await row('CC-08','打开');await download(role('导出 Excel 底稿'),'.xlsx');await close()
  await switchTo('分发03');await click('缴款批次');await row('CC-08','打开')
  await download(page.locator('.drawer tr').filter({hasText:'样例乙投资'}).getByRole('button'),'.docx');await close()
  await switchTo('经办01');await click('收款与凭证');await click('登记收款');await fill('source','BANK-A');await fill('amount','10000');await click('生成候选并提交复核')
  await visible('BANK-A')
  await page.reload();await visible('5,842,500.00')
  await switchTo('复核02');await click('复核中心');await row('BANK-A','复核');await click('退回');await fill('note','实际仅收九千');await click('确认退回');await visible('BANK-A 已退回')
  await switchTo('经办01');await click('收款与凭证');await row('BANK-A','打开');await click('更正收款')
  assert(await page.locator('[name="source"]').evaluate(el=>el.readOnly))
  await fill('amount','9000');await fill('note','核对流水更正');await click('更正并提交复核');await visible('9,000.00')
  await switchTo('复核02');await click('复核中心');await row('BANK-A','复核')
  await page.locator('summary').click();await page.getByText(/实际仅收九千/).waitFor();await approve()
  await click('工作台');await visible('5,833,500.00')
  await click('总账')
  for(const ref of ['DEMO-0710-01','DEMO-0712-02','BANK-A']){
    await row(ref,'核对过账')
    await page.locator('[role=dialog] input[type=checkbox]').check()
    await click('确认过账')
    await page.locator('[role=dialog]').waitFor({state:'detached'})
  }
  await page.locator('input[type=month]').fill('2026-12')
  await click('锁定账期')
  await page.locator('[role=dialog] input[type=checkbox]').check()
  await click('确认锁账')
  await visible('2026-12-31')
  await click('本月已过账 1')
  await shot('ledger')
  await download(role('导出总账'),'.xlsx')
  await switchTo('经办01');await click('报告与分发');await click('新建文件')
  await page.locator('select[name=cutoff]').selectOption('2026-12-31')
  const [sheet]=await Promise.all([page.waitForEvent('download'),click('下载 Excel 底稿')])
  const file=path.join(work,'工作底稿.xlsx')
  await sheet.saveAs(file)
  require('child_process').execFileSync(path.join(root,'runtime/python.exe'),['-B','-c',"import sys,openpyxl;w=openpyxl.load_workbook(sys.argv[1]);s=w.active;s.cell(s.max_row,4).value='local@example.invalid';w.save(sys.argv[1])",file])
  await page.locator('[name=excel]').setInputFiles(file)
  await shot('merge')
  await click('校验并合并 Word')
  await visible('local@example.invalid')
  await shot('packet')
  await download(role('合并稿'),'.docx')
  if(process.env.CX_SKIP_PDF!=='1'){
    await click(desktop?'使用 Word 原版转档并送审':'本地排版 PDF 并送审')
    await page.getByText('PDF 已转档并送审',{exact:true}).waitFor({timeout:110000})
    await switchTo('复核02');await click('报告与分发');await click('查看文件')
    await download(role('下载 PDF'),'.pdf');await page.locator('.stage input[type=checkbox]').check()
    await click('确认核准');await visible('PDF 已核准')
    await switchTo('分发03');await click('报告与分发');await click('查看文件')
    await download(role('下载 EML 草稿'),'.eml')
    assert.equal(await role('保存到 Outlook').count(),0)
    await shot('distribution');await close()
    console.log(desktop?'Microsoft Word PDF, approval and local EML OK':'Local PDF approval / local EML and disabled demo mailbox write OK')
  }else await close()
  console.log('Posting, close, ledger, document merge, downloads OK')
  await switchTo('只读04')
  for(const w of [1280,390]){await page.setViewportSize({width:w,height:800});for(const title of ['工作台','投资关系','缴款批次','收款与凭证','复核中心','操作记录']){await page.locator('nav').getByText(title,{exact:true}).click();await fit();if(w===390&&title==='工作台')await shot('narrow')}}
  await page.setViewportSize({width:1366,height:768})
  console.log('Demo role switching, calls, receipt review, page reload, Word, Excel, layout OK')
  await page.goto(await start(false));await visible('创建本机工作区')
  const pw=require('crypto').randomBytes(18).toString('hex')
  await fill('org','虚构机构');await fill('user','管理');await fill('password',pw);await click('创建工作区')
  await click('创建基金');await fill('name','虚构产品');await click('创建基金');await visible('已创建基金')
  await click('新增用户');await fill('user','经办甲');await fill('password',pw);await click('新增用户')
  await row('经办甲','管理');await page.locator('[name="role"]').selectOption('prepare');await click('保存授权');await visible('基金权限已更新');await shot('settings')
  await click('退出登录');await fill('user','经办甲');await fill('password',pw);await click('登录');await click('新增投资关系')
  for(const [k,v] of Object.entries({name:'投资人甲',code:'L01',commit:'10000',rate:'1',clause:'主合同'}))await fill(k,v)
  await click('提交复核');await visible('投资关系已提交复核');await click('投资关系');await visible('L01')
  assert.deepEqual(errors,[]);assert.equal(requests.size,0)
  console.log('First startup, administrator, scope, password login, new subscription OK. No external requests or page exceptions.')
 }catch(e){
  console.log((await page.locator('body').innerText()).slice(-450))
  await shot('failure');throw e
 }finally{await browser.close()}
}
main().catch(e=>{console.error(String(e).replace(/#[\w-]{30,}/g,'#...'));process.exitCode=1}).finally(()=>{for(let s of servers)s.kill()})
