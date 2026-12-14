/* Local public-site acceptance. Optional argument: a deployed Pages root. */
const fs=require('node:fs'),path=require('node:path'),http=require('node:http');
const {strict:assert}=require('node:assert'),{chromium}=require('playwright');
const dir=path.resolve(__dirname,'../docs'),out=path.resolve(__dirname,'../.qa/site');
fs.mkdirSync(out,{recursive:true});
const types={'.js':'text/javascript','.html':'text/html','.css':'text/css','.mp4':'video/mp4','.vtt':'text/vtt','.jpg':'image/jpeg','.png':'image/png','.svg':'image/svg+xml'};
function serve(req,res) {
  const p=decodeURIComponent(new URL(req.url,'http://localhost').pathname);
  const name=path.resolve(dir,p==='/'?'index.html':'.'+p);
  if(!name.startsWith(dir+path.sep)||!fs.existsSync(name)||!fs.statSync(name).isFile())return res.writeHead(404).end();
  const total=fs.statSync(name).size,match=/^bytes=(\d+)-(\d*)$/.exec(req.headers.range||'');
  const start=match?Number(match[1]):0,end=match&&match[2]?Math.min(Number(match[2]),total-1):total-1;
  if(start>end||start>=total)return res.writeHead(416).end();
  res.setHeader('Content-Type',(types[path.extname(name)]||'application/octet-stream')+(name.endsWith('.vtt')?'; charset=utf-8':''));
  res.setHeader('Accept-Ranges','bytes');
  res.setHeader('Content-Length',end-start+1);
  if(match)res.setHeader('Content-Range','bytes '+start+'-'+end+'/'+total);
  res.writeHead(match?206:200);
  fs.createReadStream(name,{start,end}).pipe(res);
}
const errors=[];
async function run(){
 const server=http.createServer(serve);
 let browser;
 try{
  let base=process.argv[2];
  if(!base){await new Promise(ok=>server.listen(0,'127.0.0.1',ok));base='http://127.0.0.1:'+server.address().port+'/'}
  browser=await chromium.launch({channel:process.env.BROWSER_CHANNEL||'chrome',headless:true});
  const page=await browser.newPage({viewport:{width:1440,height:960},reducedMotion:'reduce'});
  const at=x=>page.locator(x),snap=async n=>page.screenshot({path:path.join(out,n+'.png')});
  page.setDefaultTimeout(14000);
  page.on('pageerror',e=>errors.push(e.message));
  page.on('response',r=>{if(r.status()>=400)errors.push([r.status(),r.url()])});
  page.on('console',m=>{if(m.type()==='error')errors.push(m.text().slice(0,205))});
  for(const lang of ['zh','en']){
   await page.goto(base+'?lang='+lang,{waitUntil:'load',timeout:45000});
   await at('#keel-output strong').waitFor();
   assert.equal(await at('#keel-output strong').innerText(),'247,500');
   for (const width of [1440,1024,840,768,430,390,360,320]){
    await page.setViewportSize({width,height:width<480?840:930});
    const excess=await page.evaluate(()=>document.documentElement.scrollWidth-innerWidth);
    assert(excess<=1,lang+' / '+width+' overflow '+excess);
    if ([1440,390].includes(width))await snap(lang+'-'+width);
   }
   await page.setViewportSize({width:1280,height:920});
   for(const test of require('../examples/keel.json')){
    await at('#amount').fill(String(test.saleCNY));
    const get=async query=>Math.round(Number((await at(query).innerText()).replaceAll(',',''))*100);
    assert.equal(await get('#keel-output strong'),test.carryCents);
    assert.equal(await get('#keel-output .entry:nth-last-of-type(1) b'),test.dueCents[2]);
   }
   for(const bad of ['','0','1.5','3000001']){
    await at('#amount').fill(bad);await at('#language').click();assert.equal(await at('#amount').inputValue(),bad);
    assert.equal(await at('#amount').getAttribute('aria-invalid'),'true');await at('#language').click();
    assert.equal(await at('#amount').getAttribute('aria-invalid'),'true');assert.equal(await at('#keel-output strong').count(),0);
   }
   await at('#reset').click();await at('[data-money="1500001"]').click();
   await at('[data-pct="75"]').click();assert.equal(await at('#quay-output strong').innerText(),'2,995,000');
   await at('#language').click();
   assert.equal(await at('#amount').inputValue(),'1500001');assert.equal(await at('#external').inputValue(),'75');
   await at('#language').click();
   await at('#reset').click();
   await at('#keel').evaluate(el=>el.scrollIntoView({block:'center'}));await snap(lang+'-keel');
   for(const test of require('../examples/quay.json')){
    await at('[data-pct="'+test.externalPct+'"]').click();
    assert.equal(await at('#quay-output strong').innerText(),test.profit.toLocaleString('en-US'));
   }
   for(const button of await at('.ptab').all()){
    await button.click();await at('#focus img').evaluate(e=>e.decode());
    assert.equal(await button.getAttribute('aria-pressed'),'true');
   }
   assert.equal(await at('.feature').getAttribute('href'),'watch.html?lang='+lang+'&v=film3');
   assert(await at('.feature').innerText().then(x=>x.includes('01:54')));
   await at('.feature').click();
   await page.waitForFunction(()=>Math.abs(document.querySelector('video')?.duration-114)<0.05,null,{timeout:45000});
   await page.waitForFunction(lang=>Array.from(document.querySelector('video').textTracks).some(x=>x.language===lang&&x.mode==='showing'&&x.cues?.length===(lang==='zh'?30:26)),lang,{timeout:45000});
   await page.waitForFunction(()=>[...document.querySelectorAll('video track')].every(el=>
    el.readyState===2&&el.track.cues?.length===(el.srclang==='zh'?30:26)
   ),null,{timeout:45000});
   assert.equal(await at('video source').getAttribute('src'),'media/film3/FundHarbor.mp4');
   assert.equal(await at('.track a').getAttribute('href'),'media/film3/FundHarbor.mp4');
   assert.equal(await at('.links a[download]').getAttribute('href'),'media/film3/FundHarbor-zh.mp4');
   await page.setViewportSize({width:390,height:844});
   const times=[0,5,20,32,48,60.5,66,82,100,109.5];
   assert.deepEqual(await at('[data-time]').evaluateAll(els=>els.map(x=>Number(x.dataset.time))),times);
   for (const start of [...times,82]){
    await at('[data-time="'+start+'"]').click();
    await page.waitForFunction(start=>{
     const v=document.querySelector('video');
     return v.currentTime>start+.06&&v.currentTime<start+2&&v.readyState>=2&&!v.seeking&&
       Number(document.querySelector('[data-time][aria-current=true]')?.dataset.time)===start;
    },start,{timeout:45000});
    assert(await at('video').evaluate(v=>v.getBoundingClientRect().top>=0&&v.getBoundingClientRect().bottom<=innerHeight));
   }
   await at('video').evaluate(v=>v.pause());
   await at('[data-lang="off"]').click();
   assert.equal(await at('video').evaluate(v=>Array.from(v.textTracks).filter(t=>t.mode==='showing').length),0);
   await at('[data-lang="'+lang+'"]').click();
   const before=await at('video').elementHandle();
   await at('#language').click();
   await page.waitForFunction(()=>{const v=document.querySelector('video');return v.currentTime>81.9&&v.currentTime<88&&v.paused&&v.readyState>=2},null,{timeout:45000});
   await at('#language').click();
   assert.equal(await before.evaluate(v=>v===document.querySelector('video')),true);
   await page.waitForFunction(()=>{const v=document.querySelector('video');return !v.seeking&&v.readyState>=3});
   for (const width of [1440,390,320]){
    await page.setViewportSize({width,height:width<480?840:930});
    await page.evaluate(()=>scrollTo(0,0));assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
    await snap(lang+'-player-'+width);
   }
   await at('.edition').click();
   await page.waitForFunction(()=>Math.abs(document.querySelector('video')?.duration-6704/30)<0.05,null,{timeout:45000});
   assert.equal(await at('[data-time]').count(),9);
   assert.equal(await at('.edition').getAttribute('href'),'watch.html?lang='+lang+'&v=film3');
   console.log(lang,'PASS responsive layout, cash and consolidation, language switch, screens, player, chapters and captions');
  }
  assert.deepEqual(errors,[]);
 }finally{if(browser)await browser.close();server.close()}
}
run().catch(e=>{console.error(e.message,errors.slice(0,3));process.exitCode=1});
