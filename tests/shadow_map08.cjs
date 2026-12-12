// node tests/shadow_map08.cjs [extracted application directory]
// Only generated copies enter the application. The evidence directory belongs to this repository.
'use strict'
const fs = require('node:fs')
const path = require('node:path')
const assert = require('node:assert/strict')
const {compileFunction} = require('node:vm')
const {spawnSync} = require('node:child_process')
const {createHash, randomBytes} = require('node:crypto')
const repo = fs.realpathSync(path.join(__dirname,'..'))
const root = fs.realpathSync(path.resolve(process.argv[2] || repo))
const qa = path.join(repo,'.qa','soi-map-ui08')
const python = path.join(root,'runtime','python.exe')
const helper = path.join(__dirname,'shadow_native08.cjs')
const fixture = path.join(__dirname,'shadow_fixture08.py')
const roles = ['prepare','review','ir','read','admin']
const start = '2026-06-01', end = '2026-06-30'
const mapName = 'FundHarbor-SOI-Mapping-'+end+'.xlsx'
const inputs = ['TB_Map.xlsx','JE_Map.xlsx','SOI_Map.xlsx']
const mapped = 'filled.xlsx'
const fund2 = 'AUDIT-G'
const sha = b => createHash('sha256').update(b).digest('hex')
const digest = file => sha(fs.readFileSync(file))

// The sibling runner has no exports and invokes main() at EOF. Import only its local
// helper declarations, never its runner or output paths. Fail closed on layout changes.
function helpers() {
  const src = fs.readFileSync(helper,'utf8')
  const boundary = src.indexOf('\nasync function download(')
  assert(boundary > 0 && !/\nmain\(\)/.test(src.slice(0,boundary)), 'Check shadow_native08 helper boundary')
  const expose = '\nreturn {runtime,launch,closeService,startBrowser,login,enterLedger,btn,response,encoded,stubFiles,pins}'
  return compileFunction(src.slice(0,boundary)+expose,['require','__dirname'],{filename:helper})(require,__dirname)
}
const native = helpers()
const {btn,response} = native
function build() {
  const modules = fs.readdirSync(path.join(root,'app')).filter(s=>/^(?:soi|shadow|broker|fx_trace|business|core|ledger|launch).*\.py$/i.test(s))
  const files = new Set([...native.pins, ...modules.map(f=>'app/'+f)])
  return Object.fromEntries([...files].sort().map(f=>[f,digest(path.join(root,f))]))
}

// Keep the test self-contained for unpacked builds. Reuse setup(), fingerprint(),
// synthetic(), add_evidence() and pack() with a fresh, separately guarded directory.
const fixtureCode = String.raw`
import importlib.util, json, sqlite3, sys
from contextlib import closing
from io import BytesIO
from pathlib import Path
from zipfile import ZipFile
from xml.etree import ElementTree as ET
from openpyxl import Workbook, load_workbook
testfile, base, folder, action = sys.argv[1:]
base, work = Path(base).resolve(strict=True), Path(folder).resolve(strict=True)
assert __debug__ and work.parent == base and work.name.startswith('run-')
assert base == Path(testfile).resolve().parents[1]/'.qa'/'soi-map-ui08'
params = json.load(sys.stdin)
spec = importlib.util.spec_from_file_location('shadow_fixture08', testfile)
F = importlib.util.module_from_spec(spec)
spec.loader.exec_module(F)
entity, first, last = 'Parallel Alpha', '2026-06-01', '2026-06-30'
source = work/'inputs'
chart = {
 '100': ('Cash', 1010, 20, 3, 1027, 'IGNORE'),
 '300': ('Capital', -1010, 0, 0, -1010, 'IGNORE'),
 '1401': ('Investment cost A', 500, 0, 0, 500, 'COST'),
 '1402': ('Investment FV adjustment', 123, 0, 0, 123, 'FV_ADJ'),
 '1403': ('Investment cost B', 107, 0, 0, 107, 'COST'),
 '3900': ('Opening reserve', -719, 0, 0, -719, 'IGNORE'),
 '6101': ('Realized gain', -11, 3, 20, -28, 'REALIZED')
}
def child(base, name):
    p = (base/name).resolve()
    assert p.parent == base and p.suffix == '.xlsx'
    return p

def save(wb, name, cache=None):
    target = child(source, name)
    buf = BytesIO()
    wb.save(buf)
    raw = buf.getvalue()
    if cache:
        # A valid cached internal reference in the original SOI, and cached constant
        # formulas in the two tamper cases. Never evaluate a spreadsheet formula.
        cell, value, text = cache
        new = BytesIO()
        sheet_id = wb.index(wb['SOI accounts'])+1 if 'SOI accounts' in wb.sheetnames else 1
        with ZipFile(BytesIO(raw)) as src, ZipFile(new,'w') as dest:
            for info in src.infolist():
                content = src.read(info)
                if info.filename == 'xl/worksheets/sheet%d.xml'%sheet_id:
                    tree = ET.fromstring(content)
                    ns = '{http://schemas.openxmlformats.org/spreadsheetml/2006/main}'
                    node = tree.find(".//%sc[@r='%s']"%(ns,cell))
                    assert node is not None and node.find(ns+'f') is not None
                    if text: node.set('t','str')
                    node.find(ns+'v').text = str(value)
                    content = ET.tostring(tree,encoding='utf-8')
                dest.writestr(info,content)
        raw = new.getvalue()
        assert load_workbook(BytesIO(raw),data_only=True).worksheets[sheet_id-1][cell].value == value
        assert load_workbook(BytesIO(raw),data_only=False).worksheets[sheet_id-1][cell].data_type == 'f'
    with target.open('xb') as f: f.write(raw)

def holding():
    s = F.synthetic('P', entity, 1000, 10)
    s['vouchers'] = s['vouchers'][:3]
    s['flows'] = []
    F.add_evidence(s, False)
    s['vouchers'][0]['date'] = '2026-05-31'
    dates = dict(zip(F.DATES, (first,last)))
    for v in s['vouchers'][1:]:
        v['date'] = dates[v['date']]
        v['lines'][1].update(code='6101',account='Realized gain')
        v['rule_snapshot']['lines'][1]['account_expr'] = '"6101"'
    for row in s['flows']+s['checkpoints']: row['date'] = dates[row['date']]
    for code,(name,opening,*_) in list(chart.items())[2:]:
        s['coa'].append(dict(id=len(s['coa'])+1,book_id='P',code=code,name=name))
        s['meta'][0]['value']['rows'].append(dict(code=code,name=name,cents=opening,source='QA opening only'))
    assert sum(a['cents'] for a in s['meta'][0]['value']['rows'])==0
    s['meta'].extend([
        dict(id=11,book_id='P',key='inv.asset',value=dict(key='QA-MAP',name='Synthetic Holding',ccy='USD',category='primary')),
        dict(id=12,book_id='P',key='soi.history',value=dict(asset_key='QA-MAP',
             summary_630=dict(qty=6,cost_ccy=6.07,cost_usd=6.07,fv_ccy=7.30,fv_usd=7.30,ura_usd=1.23,realized_usd=.17)))])
    with closing(sqlite3.connect(':memory:')) as db:
        db.executescript('create table workspace(singleton primary key,format,header,snapshot_sha);create table ledger(store,ordinal,payload);')
        db.execute('insert into workspace values(1,1,?,?)',(F.pack(dict(_ver=9,_rev=32,stores=list(s))),'synthetic'))
        for k,rows in s.items(): db.execute('insert into ledger values(?,?,?)',(k,1,F.pack(rows)))
        db.commit()
        with (source/'holding.sqlite3').open('xb') as out: out.write(db.serialize())
        # Same data and dates, different snapshot. Reject a mapping tied to the first copy.
        db.execute('update workspace set header=? where singleton=1',(F.pack(dict(_ver=9,_rev=33,stores=list(s))),))
        db.commit()
        with (source/'second.sqlite3').open('xb') as out: out.write(db.serialize())
    # Expected journal and trial balance are hand-specified. No product calculation
    # is used to generate an expected amount or to classify an account.
    wb = Workbook()
    t = wb.active
    t.title = 'Map TB'
    t.append(['Entity',entity,'From',first,'Through',last])
    t.append(['科目','名称','期初USD','借USD','贷USD','期末USD'])
    for code,(name,opening,dr,cr,closing_amt,_) in chart.items():
        assert opening+dr-cr == closing_amt
        t.append([code,name,opening/100,dr/100,cr/100,closing_amt/100])
    save(wb,'TB_Map.xlsx')
    wb = Workbook()
    j = wb.active
    j.title = 'Map JE'
    j.append(['Journal No.','Period','Value Date','Code','Account','Currency','FX Rate','Debit SUM','Credit SUM',
              'Converted Debit SUM','Converted Credit SUM'])
    j.append(['PAR-2',6,first,'100','Cash','HKD',7.8,1.56,None,.20,None])
    j.append(['PAR-2',6,first,'6101','Realized gain','HKD',7.8,None,1.56,None,.20])
    j.append(['=1+2',6,last,'100','Cash','USD',1,None,.03,None,.03])
    j.append(['=1+2',6,last,'6101','Realized gain','USD',1,.03,None,.03,None])
    for c in ('A4','A5'): j[c].data_type='s'
    save(wb,'JE_Map.xlsx')
    wb = Workbook()
    soi = wb.active
    soi.title = 'Summary'
    soi['A1'],soi['A3'] = 'Summary of investments',first+' - '+last
    soi['B4'],soi['J4'] = 'Investment','Investment Cost USD'
    soi['A5'],soi['B5'],soi['H5'] = entity,'Synthetic Holding','USD'
    soi['J5'],soi['K5'],soi['M5'],soi['N5'] = 6.07,1.23,"='Lots'!M5",.17
    lots = wb.create_sheet('Lots')
    lots['A1'],lots['A2'],lots['B2'] = 'Synthetic Holding','In USD',entity
    lots['A4'],lots['B4'],lots['M4'] = 'NAV as at',last,7.30
    lots['C3'],lots['C5'],lots['M5'] = 'No of shares',6,'=ROUND(M4,2)'
    save(wb,'SOI_Map.xlsx',('M5',7.30,False))

def create():
    assert not (work/'workspace').exists() and not source.exists()
    seed = F.setup(work,params)
    holding()
    import team,core
    with closing(core.connect(work/'workspace'/'workspace.sqlite')) as db:
        for role in ('prepare','review'):
            for scope in ('ledger','reporting'):
                db.execute('insert into duties values(?,?,?,?,?,?,?,?,?,?,?,null)',
                  ('map-'+role+'-'+scope,F.FUND,seed['ids'][role],role,scope,team.today(),team.today(),None,
                   'Synthetic map test',core.now(),seed['ids']['admin']))
        db.commit()
    return seed

def workbook(name):
    raw = child(work,name).read_bytes()
    with ZipFile(BytesIO(raw)) as z:
        assert z.testzip() is None
        assert not any('externalLinks' in key or key.lower().endswith('.bin') for key in z.namelist())
    wb = load_workbook(BytesIO(raw),data_only=False,keep_links=False)
    for sheet in wb:
        for row in sheet:
            for c in row:
                assert c.data_type not in ('e','f') and not c.hyperlink, (sheet.title,c.coordinate)
                assert not any(mark in str(c.value) for mark in F.MARKERS+('QA_LIVE_', 'Working A','Working B'))
    return wb

def mapping(wb,filled):
    sh = wb['SOI accounts']
    rows = list(sh.values)
    assert rows[0]==('Basis SHA-256','Entity','Code','Account','From','Through','Classification','Reference','Observed JE roles'), rows[0]
    assert len(rows)==len(chart)+1 and {r[2] for r in rows[1:]}==set(chart)
    seal = F.sha(json.dumps(['TB-SOI-v1',F.FUND,F.sha((source/'holding.sqlite3').read_bytes()),first,last,
                             params.get('since',first)],separators=(',',':')).encode())
    for r in rows[1:]:
        code = r[2]
        assert r[:6]==(seal,entity,code,chart[code][0],first,last) and r[8] in (None,''),code
        if filled: assert r[6:8]==(chart[code][-1],'QA reference '+code),code
        else: assert not r[6] and not r[7],code
    return seal

def template():
    wb = workbook(params['name'])
    assert set(wb.sheetnames)=={'SOI accounts','Instructions'}
    seal = mapping(wb,False)
    sh = wb['SOI accounts']
    validations=list(sh.data_validations.dataValidation)
    assert any(d.type=='list' and d.formula1=='"COST,FV_ADJ,REALIZED,IGNORE"' and
               all(('G'+str(i)) in d for i in range(2,9)) for d in validations)
    guide = list(wb['Instructions'].values)
    assert {'COST','FV_ADJ','REALIZED','IGNORE'} <= {r[0] for r in guide}
    result = dict(seal=seal,sheets=wb.sheetnames,accounts=sh.max_row-1,choices=validations[0].formula1)
    if not params.get('fill'): return result
    for row in sh.iter_rows(min_row=2):
        code = row[2].value
        row[6].value = chart[code][-1]
        row[7].value = 'QA reference '+code
    name = params['fill']
    save(wb,name)
    base = child(source,name).read_bytes()
    filled = load_workbook(BytesIO(base))
    assert list(filled['Instructions'].values)==guide
    mapping(filled,True)
    if name != 'filled.xlsx': return result
    def variant(label,operation):
        doc = load_workbook(BytesIO(base))
        sheet = doc['SOI accounts']
        idx = next(r[2].row for r in sheet.iter_rows(min_row=2) if r[2].value=='1403')
        cache = operation(doc,sheet,idx)
        save(doc,label+'.xlsx',cache)
    def cell(col,val):
        def edit(doc,sheet,i): sheet[col+str(i)] = val
        return edit
    def formula(col):
        def edit(doc,sheet,i):
            addr = col+str(i)
            before = sheet[addr].value
            sheet[addr] = '="'+before+'"'
            return (addr,before,True)
        return edit
    def blank(doc,sheet,i):
        sheet['G'+str(i)] = sheet['H'+str(i)] = None
    def duplicate(doc,sheet,i):
        sheet.append([c.value for c in sheet[i]])
    def guide_formula(doc,sheet,i):
        doc['Instructions']['B2'] = '=1+1'
    for label,op in [
        ('incomplete',blank),('understate',cell('G','IGNORE')),('cost-to-fv',cell('G','FV_ADJ')),('wrong-type',cell('G','OTHER')),
        ('no-reference',cell('H',None)),('no-class',cell('G',None)),('spaces',cell('H','   ')),
        ('missing-row',lambda w,s,i:s.delete_rows(i)),('duplicate-row',duplicate),
        ('missing-guide',lambda w,s,i:w.remove(w['Instructions'])),('formula-guide',guide_formula),
        ('formula-G',formula('G')),('formula-H',formula('H')),('formula-C',formula('C')),
        ('changed-A',cell('A','f'*64)),('changed-B',cell('B','Foreign entity')),('changed-C',cell('C','9999')),
        ('changed-D',cell('D','Foreign name')),('changed-E',cell('E','2026-05-01')),
        ('changed-F',cell('F','2026-07-31')),('changed-I',cell('I','cost'))]:
        variant(label,op)
    reverse = load_workbook(BytesIO(base))
    for row in reverse['SOI accounts'].iter_rows(min_row=2):
        if row[2].value=='100': row[6].value='REALIZED'
        if row[2].value=='6101': row[6].value='IGNORE'
    save(reverse,'reverse-realized.xlsx')
    for key,code in [('without-fv','1402'),('without-realized','6101'),('without-cost','1401')]:
        doc = load_workbook(BytesIO(base))
        for row in doc['SOI accounts'].iter_rows(min_row=2):
            if row[2].value==code or key=='without-cost' and row[2].value=='1403': row[6].value='IGNORE'
        save(doc,key+'.xlsx')
    return result

def inspect():
    wb = workbook(params['name'])
    assert {'SOI accounts','SOI bridge','Trial balance','Investments','Journal','Evidence','Exceptions','Reconciliation','Checks'}<=set(wb.sheetnames)
    def body(key):return list(wb[key].values)[1:]
    seal = mapping(wb,True)
    evidence = dict(body('Evidence'))
    assert evidence['signature']==params['signature']
    assert [evidence[k] for k in ('start','end','soiStart','revision','format')]==[first,last,first,32,1]
    assert evidence['hash']==F.sha((source/'holding.sqlite3').read_bytes())
    for i,n in enumerate(params['refs'],1):
        assert evidence['Reference '+str(i)]==F.sha(child(source,n).read_bytes())
    assert len(body('SOI bridge'))==1
    bridge = body('SOI bridge')[0]
    assert bridge[:6]==(entity,'mapped',7,7,1,0),bridge
    assert bridge[6:9]==(None,None,None)
    assert not body('Exceptions'),body('Exceptions')
    journals = body('Journal')
    assert [(r[3],r[5],r[6],r[7]) for r in journals]==[
        ('100','D',156,20),('6101','C',156,20),('100','C',3,3),('6101','D',3,3)]
    assert wb['Journal']['B4'].data_type=='s' and wb['Journal']['B4'].value=='=1+2'
    totals = dict(COST=0,FV_ADJ=0,REALIZED=0,IGNORE=0)
    classes = {r[2]:r[6] for r in body('SOI accounts')}
    trial = body('Trial balance')
    assert len(trial)==7 and {r[1] for r in trial}==set(chart)
    for r in trial:
        code = r[1]
        dr,cr = (sum(l[7] for l in journals if l[3]==code and l[5]==side) for side in 'DC')
        assert r[0]==entity and r[3:7]==r[7:11]==chart[code][1:5]
        assert r[4:6]==(dr,cr) and r[3]+dr-cr==r[6]
        group = classes[code]
        totals[group] += cr-dr if group=='REALIZED' else r[6]
    assert [totals[k] for k in ('COST','FV_ADJ','REALIZED')]==[607,123,17],totals
    mark, = body('Valuation dates')
    assert mark[4:7]==(last,0,'cutoff') and mark[-1]=='R3 / Lots / 4'
    lot, = body('Investments')
    assert lot[:4]==(entity,'Synthetic Holding','USD',6) and int(lot[4])==6
    assert lot[5:13]==(607,607,730,730,123,123,17,17) and lot[13]=='R3 / Summary / 5'
    for i,(value,other) in enumerate([(totals['COST'],lot[5]),(totals['COST']+totals['FV_ADJ'],lot[7]),(totals['REALIZED'],lot[11])]):
        assert bridge[9+4*i:13+4*i]==(value,other,value-other,'match'),bridge
    summary = {r[0]:r[1:] for r in body('Reconciliation')}
    for key in ('soiMap','soiCost','soiFair','soiRealized'):
        assert summary[key]==(1,0,0,0)
        assert [(r[1],r[3]) for r in body('Checks') if r[0]==key]==[(entity,'match')]
    return dict(sheets=wb.sheetnames,seal=seal,bridge=bridge,totals=totals)

result = {'create':create,'template':template,'inspect':inspect,'fingerprint':lambda:F.fingerprint(work)}[action]()
print(json.dumps(result,ensure_ascii=True))
`

function py(env,mode,data={}) {
  const result = spawnSync(python,['-B','-I','-S','-c',fixtureCode,fixture,qa,env.work,mode],{
    input:JSON.stringify(data),cwd:root,env:process.env,windowsHide:true,timeout:90000,encoding:'utf8'})
  if (result.status!==0) throw Error(mode+' '+(result.stderr || result.error || result.status).toString().slice(-680))
  return JSON.parse(result.stdout)
}
const safe = e => String(e?.message || e).split('Call log:')[0].replace(/https?:\/\/\S+/g,'[local]')
  .replace(/[a-f0-9]{44}\b/gi,'[digest]').replace(/[A-Za-z0-9+/=_-]{100,}/g,'[data]').slice(0,790)
const inputFile = (env,file)=>path.join(env.work,'inputs',file)
const body = (env,files=inputs,changes={})=>({start,end,soiStart:'',priorStart:'',
  copy:native.encoded(env.work,'holding.sqlite3'),references:native.stubFiles(env.work,files),...changes})
const withMap = (env,file=mapped,changes={})=>body(env,[...inputs,file],changes)
const signed = (data,r)=>({...data,signature:r.signature})
const emptyTemplate = 'downloaded-blank.xlsx'
function snapshotInputs(env) {
  const hashes = py(env,'fingerprint').inputs
  for(const [name,hash] of Object.entries(env.record.inputs)) assert.equal(hashes[name],hash,'Input changed '+name)
  env.record.inputs = hashes
}
function noteDownload(env,a,route,filename,local,sig) {
  const bytes = fs.readFileSync(path.join(env.work,local))
  const hash = sha(bytes)
  const item = {role:a.role,route,filename,local,sha256:hash,size:bytes.length}
  env.record.downloads.push(item)
  const isMap = route==='shadow_mapping'
  env.expected.push(['QA-'+a.role,isMap?'导出投资科目映射':'历史副本核对导出',env.seed.fund,isMap?hash:sig])
  assert.equal(filename,isMap?mapName:'FundHarbor-Parallel-'+end+'.xlsx')
  assert.equal(bytes.subarray(0,2).toString(),'PK')
  return item
}

async function signIn(env, role, key) {
  // Take the public anti-CSRF request marker from the actual sign-in, never the cookie.
  const headers = {Origin:env.origin}
  const browser = {newContext:async options=>{
    const context = await env.browser.newContext({...options,locale:role==='review'?'en-US':'zh-CN'})
    context.on('request',r=>{
      if (r.url()!==env.origin+'/api/login') return
      for (const [k,v] of Object.entries(r.headers())) if(k.startsWith('x-') && v==='1') headers[k]=v
    })
    return context
  }}
  const a = await native.login({...env,browser},role,key)
  assert(Object.keys(headers).length>1,'Missing app request marker')
  a.headers=headers
  return a
}
function previewSummary(r) {
  return {hash:r.hash,signature:r.signature,refs:r.references,soiStart:r.soiStart,
    end:r.end,clear:r.clear,stats:r.stats,costBridge:r.costBridge,differences:r.differences}
}
async function request(env,a,route,data,status=200,file) {
  const res = await a.context.request.post(env.origin+'/api/'+route,{
    headers:a.headers,data:{fund:env.seed.fund,asUser:env.seed.ids[a.role],...data},timeout:160000,maxRedirects:0})
  try {
    const log = {test:env.current,role:a.role,route,expected:status,status:res.status(),fund:data.fund||env.seed.fund}
    env.record.http.push(log)
    const h = res.headers()
    assert.equal(h['cache-control'],'no-store')
    const json = (h['content-type']||'').includes('json') ? await res.json() : null
    if (json?.error) log.reason=safe(json.error)
    if (json?.stats) log.result=previewSummary(json)
    if (h['content-disposition']) log.attachment=h['content-disposition']
    assert.equal(res.status(),status,a.role+' '+route+' expected '+status+', got '+res.status()+' '+(log.reason||''))
    if(status!==200) {
      assert(!log.attachment && json?.error,'Refusal must be JSON without attachment')
      return json.error
    }
    if(file) {
      const name = log.attachment?.match(/filename="([^"]+)"/)?.[1]
      fs.writeFileSync(path.join(env.work,file),await res.body(),{flag:'wx'})
      return noteDownload(env,a,route,name,file,data.signature)
    }
    assert(json && !log.attachment)
    return json
  } finally { await res.dispose() }
}
function checkPreview(env,r,files,mode='mapped') {
  assert.equal(r.hash,env.record.inputs['holding.sqlite3'])
  assert.deepEqual(r.references,files.map(x=>env.record.inputs[x]))
  assert.match(r.signature,/^[a-f0-9]{64}$/)
  assert.deepEqual([r.start,r.end,r.revision,r.format],[start,end,32,1])
  assert(!Object.hasOwn(r,'mapping') && !Object.hasOwn(r,'journal'))
  assert(!/QA_NO_|QA_LIVE_|Working A|content_b64/.test(JSON.stringify(r)))
  for (const [k,n] of Object.entries({je:4,fx:4,voucher:2,tb:7,native:7,cashSource:2,bank:2})) {
    assert.deepEqual(r.stats[k],{match:n},k)
  }
  if(mode==='missing-soi') assert.deepEqual(r.stats.soi,{gap:1})
  else for(const k of ['soi','quantity','cost_usd','fair_value_usd','realized_usd','unrealized_usd']) {
    assert.deepEqual(r.stats[k],{match:1},k)
  }
  assert.equal(r.costBridge.length,1)
  const b = r.costBridge[0]
  const scope = ({unmapped:'unmapped',incomplete:'incomplete',blank:'incomplete','without-cost':'incomplete'})[mode]||'mapped'
  const classified = ({unmapped:0,blank:0,incomplete:6})[mode]??7
  assert.deepEqual([b.entity,b.scope,b.mapped,b.lines,b.positions],['Parallel Alpha',scope,classified,7,1])
  assert.equal(b.observedCount,0)
  assert.deepEqual([b.linkedDelta,b.observedDelta,b.movementDelta],[null,null,null])
  assert.deepEqual(r.stats.soiMap,scope==='mapped'?{match:1}:{gap:1})
  for(const [field,kind,actual] of [['cost','soiCost',607],['fair','soiFair',730],['realized','soiRealized',17]]) {
    const missing = scope!=='mapped' || (field==='fair' && mode==='without-fv') ||
      (field==='realized' && ['without-realized','different-since'].includes(mode))
    const delta = missing ? null : mode==='understate' && field!=='realized' ? -107 :
      mode==='cost-to-fv' && field==='cost' ? -107 : mode==='reverse-realized' && field==='realized' ? -34 : 0
    const status = missing ? 'gap' : delta===0 ? 'match' : 'difference'
    assert.deepEqual([b[field+'TB'],b[field+'SOI'],b[field+'Delta'],b[field+'Status']],
      [missing?null:actual+delta,actual,delta,status],kind)
    assert.deepEqual(r.stats[kind],{[status]:1},kind)
  }
  assert.equal(r.clear,mode==='mapped','Unexpected clear flag for '+mode)
  if(mode==='understate') assert.deepEqual(r.differences.map(x=>x.kind).sort(),['soiCost','soiFair'])
  if(mode==='cost-to-fv') assert.deepEqual(r.differences.map(x=>x.kind),['soiCost'])
  if(mode==='reverse-realized') assert.deepEqual(r.differences.map(x=>x.kind),['soiRealized'])
  if(mode==='mapped') assert.deepEqual(r.differences,[])
}
async function capture(env,a,label,where) {
  const p=a.p
  await p.getByText(/^(已生成科目映射模板|SOI template ready|已生成核对底稿|Comparison workbook ready)$/).waitFor({state:'hidden',timeout:8500})
  await where.scrollIntoViewIfNeeded()
  const metrics = await where.evaluate(el=>{
    const bounds=el.getBoundingClientRect()
    return {width:innerWidth,height:innerHeight,page:document.documentElement.scrollWidth,
      left:Math.round(bounds.left),right:Math.round(bounds.right),
      controls:[...el.querySelectorAll('.fh-cta button')].map(b=>{
        const rect=b.getBoundingClientRect()
        return [b.textContent,Math.floor(rect.left),Math.ceil(rect.right),b.scrollWidth-b.clientWidth]
      })}
  })
  const filename = a.role+'-'+label+'.png'
  await where.screenshot({path:path.join(env.work,filename),animations:'disabled',timeout:18000})
  env.record.screens.push({filename,...metrics})
  assert(metrics.page<=metrics.width && metrics.left>=0 && metrics.right<=metrics.width,'Page overflow '+JSON.stringify(metrics))
  for(const [text,left,right,overflow] of metrics.controls) {
    assert(left>=0 && right<=metrics.width && overflow<=1,'Clipped control '+text)
  }
}
function panel(a,en) {
  const box = a.p.locator('details.fh-shadow')
  return {box,en,files:box.locator('input[type=file]'),dates:box.locator('input[type=date]'),
    result:box.locator('.fh-result'),go:btn(box,en?'Run comparison':'开始平行验证'),
    map:btn(box,en?'SOI account mapping':'SOI 科目映射'),book:btn(box,en?/Download review.*XLSX/:/核对底稿.*XLSX/),
    clear:btn(box,en?'Clear selection':'清空选择')}
}
async function preparePanel(env,a,en) {
  const p=a.p
  if(en) {
    await p.locator('button.locale').first().click()
    await p.locator('html[lang=en]').waitFor()
    await p.getByText('Historical comparison',{exact:true}).waitFor()
    await p.setViewportSize({width:390,height:844})
  }
  const ui=panel(a,en)
  if(!await ui.box.evaluate(el=>el.open)) await ui.box.locator('summary').first().click()
  await ui.dates.nth(0).fill(start)
  await ui.dates.nth(1).fill(end)
  assert(await ui.go.isDisabled())
  assert.equal(await ui.map.count(),0)
  assert.equal(await ui.files.nth(2).getAttribute('aria-label'),en?'JE + TB, SOI · optional':'JE + TB、SOI · 可多选')
  assert(await ui.files.nth(2).evaluate(el=>el.multiple))
  await ui.files.first().setInputFiles(inputFile(env,'holding.sqlite3'))
  return ui
}
function verifyRequest(env,r,files,signature) {
  const submitted = r.request().postDataJSON()
  assert.equal(submitted.fund,env.seed.fund)
  assert.deepEqual([submitted.start,submitted.end,submitted.soiStart,submitted.priorStart],[start,end,'',''])
  assert.equal(sha(Buffer.from(submitted.copy,'base64')),env.record.inputs['holding.sqlite3'])
  assert.deepEqual(submitted.references.map(x=>[x.name,sha(Buffer.from(x.data,'base64'))]),files.map(n=>[n,env.record.inputs[n]]))
  assert.equal(submitted.signature,signature)
}
async function selectPreview(env,a,ui,files,mode) {
  await ui.files.nth(2).setInputFiles(files.map(f=>inputFile(env,f)))
  assert.equal(await ui.result.count(),0)
  assert.equal(await ui.map.count()+await ui.book.count(),0)
  const [res] = await Promise.all([response(a.p,'shadow_preview'),ui.go.click()])
  env.record.ui.push({role:a.role,route:'shadow_preview',mode,status:res.status()})
  assert.equal(res.status(),200)
  verifyRequest(env,res,files)
  const r = await res.json()
  env.record.previews[a.role+'-'+mode]=previewSummary(r)
  checkPreview(env,r,files,mode)
  const en=ui.en
  const title=r.clear ? (en?'Checks agree':'本次对照相符') : (en?'Differences or missing evidence':'仍有差异或缺项')
  await ui.result.locator('h4').filter({hasText:title}).waitFor()
  assert.equal(await ui.map.count(),1)
  const section=ui.result.locator('details').filter({hasText:en?'SOI to general ledger · USD':'投资明细与总账 · USD'})
  await section.locator('summary').click()
  const row = await section.locator('tbody tr td').allTextContents()
  const name = ({mapped:['已填分类','Mapped'],unmapped:['待映射','Unmapped'],incomplete:['未完整','Incomplete']})[r.costBridge[0].scope][Number(en)]
  const b = r.costBridge[0]
  const num = n=>n==null?'—':(n/100).toFixed(2)
  assert.deepEqual(row,['Parallel Alpha',name,b.mapped+' / 7','—',num(b.costDelta),num(b.fairDelta),num(b.realizedDelta)])
  const text=await ui.result.innerText()
  assert.doesNotMatch(text,/soiMap|soiCost|soiRealized|soiFair|costBridge/)
  if(en) assert.doesNotMatch(text,/[\u3400-\u9fff]/)
  const names = en?['SOI scope','Cost vs TB','Fair value vs TB','Realized P/L vs TB']:
    ['投资科目映射','投资成本与 TB','公允价值与 TB','同期已实现损益']
  for(const [i,key] of ['soiMap','soiCost','soiFair','soiRealized'].entries()) {
    const line=ui.result.locator('table').first().locator('tbody tr').filter({hasText:names[i]})
    assert.deepEqual(await line.locator('td').allTextContents(),[names[i],...['match','difference','gap','excluded'].map(k=>String(r.stats[key][k]||'—'))])
  }
  await capture(env,a,(en?'en-390-':'zh-1440-')+mode,ui.box)
  if(en && mode==='mapped') {
    // The last columns of both tables must be reachable without scrolling the page sideways.
    env.record.narrow=[]
    for(const table of [ui.result.locator('.table').first(),section.locator('.table')]) {
      await table.hover()
      await a.p.mouse.wheel(1100,0)
      await a.p.waitForFunction(el=>el.scrollLeft+el.clientWidth>=el.scrollWidth-1,await table.elementHandle(),{timeout:4000})
      const state=await table.evaluate(el=>{
        const cell=el.querySelector('tbody tr td:last-child').getBoundingClientRect()
        const rect=el.getBoundingClientRect()
        return {width:el.clientWidth,content:el.scrollWidth,left:el.scrollLeft,pageX:window.scrollX,
          last:el.querySelector('th:last-child').textContent,visible:cell.left>=rect.left-1 && cell.right<=rect.right+1}
      })
      env.record.narrow.push(state)
      assert(state.visible && state.pageX===0,'Cannot reach last column of '+state.last)
    }
    await capture(env,a,'en-390-deltas',section)
  }
  return r
}
async function downloadUI(env,a,ui,route,files,r,local) {
  const button = route==='shadow_mapping'?ui.map:ui.book
  const [res,d] = await Promise.all([response(a.p,route),a.p.waitForEvent('download',{timeout:30000}),button.click()])
  env.record.ui.push({role:a.role,route,status:res.status()})
  assert.equal(res.status(),200)
  assert.equal(res.headers()['cache-control'],'no-store')
  verifyRequest(env,res,files,r.signature)
  await d.saveAs(path.join(env.work,local))
  assert.equal(await d.failure(),null)
  const log = noteDownload(env,a,route,d.suggestedFilename(),local,r.signature)
  assert.equal(res.headers()['content-disposition'],'attachment; filename="'+log.filename+'"')
  return log
}

function fillTemplate(env,log,fill,since=start) {
  log.validation=py(env,'template',{name:log.local,fill,since})
  if(fill===mapped) fs.copyFileSync(path.join(env.work,log.local),inputFile(env,emptyTemplate),fs.constants.COPYFILE_EXCL)
  snapshotInputs(env)
}
async function roleUI(env,a) {
  const en=a.role==='review'
  const ui=await preparePanel(env,a,en)
  const initial=await selectPreview(env,a,ui,inputs,'unmapped')
  const log=await downloadUI(env,a,ui,'shadow_mapping',inputs,initial,a.role+'-template.xlsx')
  fillTemplate(env,log,fs.existsSync(inputFile(env,mapped))?null:mapped)
  const files=[...inputs,mapped]
  const r=await selectPreview(env,a,ui,files,'mapped')
  assert.notEqual(initial.signature,r.signature)
  const book=await downloadUI(env,a,ui,'shadow_book',files,r,a.role+'-review.xlsx')
  book.validation=py(env,'inspect',{name:book.local,signature:r.signature,refs:files})
  assert.equal(log.validation.seal,book.validation.seal)
  if(en) {
    await selectPreview(env,a,ui,[...inputs,'incomplete.xlsx'],'incomplete')
  } else {
    await selectPreview(env,a,ui,[...inputs,'understate.xlsx'],'understate')
    await ui.files.nth(2).setInputFiles([...inputs,'formula-H.xlsx'].map(f=>inputFile(env,f)))
    const [bad] = await Promise.all([response(a.p,'shadow_preview'),ui.go.click()])
    env.record.ui.push({role:a.role,route:'shadow_preview',mode:'formula-H',status:bad.status()})
    assert.equal(bad.status(),422)
    await ui.box.locator('[role=alert]').filter({hasText:/公式|仅接受原列|文字/}).waitFor()
    assert.equal(await ui.map.count()+await ui.book.count()+await ui.result.count(),0)
    await capture(env,a,'zh-formula-rejected',ui.box)
  }
  await ui.clear.click()
  assert.deepEqual(await ui.files.evaluateAll(ns=>ns.map(n=>n.files.length)),[0,0,0])
  assert.equal(await ui.map.count()+await ui.book.count()+await ui.result.count(),0)
  assert(await ui.go.isDisabled())
  assert.equal(a.downloads,2)
}
async function forbidden(env,a,data) {
  for(const route of ['shadow_preview','shadow_mapping','shadow_book']) {
    const reason=await request(env,a,route,data,403)
    assert.doesNotMatch(reason,/本机启动页|会话已变化/)
  }
}
async function scopeCases(env,a,data) {
  const change = async scope=>{
    const id=scope?'map-'+a.role+'-'+scope:''
    const state=await a.api('switch_duty',{id})
    env.expected.push(['QA-'+a.role,'切换工作角色',env.seed.fund,''])
    assert.equal(state.role,a.role)
    assert.equal(state.scope,scope||'all')
    assert.equal(state.duty,id)
    return id
  }
  try {
    const id=await change('ledger')
    const p={...data,asDuty:id}
    const r=await request(env,a,'shadow_preview',p)
    checkPreview(env,r,inputs,'unmapped')
    assert.equal(r.signature,data.signature)
    const log=await request(env,a,'shadow_mapping',p,200,a.role+'-ledger.xlsx')
    fillTemplate(env,log,null)
    const other=await change('reporting')
    await forbidden(env,a,{...data,asDuty:other,scope:'ledger'})
    await request(env,a,'shadow_mapping',p,409)
  } finally { await change('') }
}
async function matrix(env,actors,initial) {
  const {test}=env
  const {prepare:a,review:b}=actors
  const plain=body(env)
  const valid=signed(plain,initial)
  for(const role of ['read','ir','admin']) {
    await test('M06 '+role+' denied',async()=>{
      const user=actors[role]
      await forbidden(env,user,valid)
      assert.equal(user.downloads,0)
      assert.equal(await user.p.locator('.fh-shadow').count(),0)
    })
  }
  await test('M07 unassigned fund',()=>forbidden(env,a,{...valid,fund:fund2}))
  for(const user of [a,b]) if(user) await test('M06 '+user.role+' ledger and reporting',()=>scopeCases(env,user,valid))
  await test('M01 no holdings control',async()=>{
    const sample=native.stubFiles(env.work)
    const r=await request(env,a,'shadow_preview',{...plain,start:'2026-02-01',end:'2026-02-28',
      copy:native.encoded(env.work,'supported.sqlite3'),references:sample})
    assert.deepEqual(r.costBridge,[])
    assert.equal(r.clear,true)
    assert(!('soiMap' in r.stats))
  })
  await test('M02 changed signature',()=>request(env,a,'shadow_mapping',{...plain,signature:'0'.repeat(64)},409))
  await test('M02 no signature',()=>request(env,a,'shadow_mapping',plain,409))
  await test('M02 changed files',()=>request(env,a,'shadow_mapping',{...valid,references:plain.references.slice(0,2)},409))
  await test('M07 stale signature in other authorized fund',async()=>{
    const foreign={...plain,fund:fund2}
    const r=await request(env,b,'shadow_preview',foreign)
    checkPreview(env,r,inputs,'unmapped')
    assert.notEqual(r.signature,initial.signature)
    await request(env,b,'shadow_mapping',{...valid,fund:fund2},409)
    await request(env,b,'shadow_book',{...valid,fund:fund2},409)
  })
  if(!fs.existsSync(inputFile(env,mapped))) {
    await test('M02 API fallback for template',async()=>{
      const log=await request(env,a,'shadow_mapping',valid,200,'api-template.xlsx')
      fillTemplate(env,log,mapped)
    })
  }
  const complete=withMap(env)
  const verified=await test('M03 independent API replay',async()=>{
    const result=await request(env,a,'shadow_preview',complete)
    checkPreview(env,result,[...inputs,mapped])
    const second=await request(env,b,'shadow_preview',complete)
    assert.deepEqual(second,result)
    assert.notEqual(result.signature,initial.signature)
    for(const role of ['prepare','review']) {
      const ui=env.record.previews[role+'-mapped']
      if(ui) assert.deepEqual(ui,previewSummary(result))
    }
    return result
  })
  if(verified) {
    await test('M05 stale filled mapping',async()=>{
      for(const endpoint of ['shadow_mapping','shadow_book']) {
        await request(env,a,endpoint,signed(withMap(env,'understate.xlsx'),verified),409)
      }
    })
    await test('M04 identical signed payload for both downloads',async()=>{
      const data=signed(complete,verified)
      const map=await request(env,b,'shadow_mapping',data,200,'review-fresh-blank.xlsx')
      fillTemplate(env,map,null)
      const report=await request(env,b,'shadow_book',data,200,'review-direct.xlsx')
      report.validation=py(env,'inspect',{name:report.local,signature:verified.signature,refs:[...inputs,mapped]})
      assert.equal(report.validation.seal,map.validation.seal)
    })
  }
  for(const mode of ['blank','incomplete','understate','cost-to-fv','reverse-realized','without-cost','without-fv','without-realized','missing-soi']) {
    await test('M05 '+mode,async()=>{
      const list=mode==='missing-soi'?[...inputs.slice(0,2),mapped]:[...inputs,mode==='blank'?emptyTemplate:mode+'.xlsx']
      const r=await request(env,a,'shadow_preview',body(env,list))
      checkPreview(env,r,list,mode)
    })
  }
  await test('M07 complete template in other authorized fund',async()=>{
    const why=await request(env,b,'shadow_preview',{...complete,fund:fund2},409)
    assert.match(why,/Stale mapping|基金、账套/)
  })
  await test('M08 wrong end date without unrelated references',async()=>{
    const onlyMap=body(env,[mapped])
    const baseline=await request(env,b,'shadow_preview',onlyMap)
    assert(!baseline.clear)
    assert.deepEqual(baseline.stats.soiMap,{match:1})
    const next={end:'2026-07-01'}
    const control=await request(env,b,'shadow_preview',body(env,[],next))
    assert.equal(control.costBridge[0].lines,7)
    const why=await request(env,b,'shadow_preview',{...onlyMap,...next},409)
    assert.match(why,/Stale mapping|基金、账套/)
  })
  await test('M08 same ledger in a different snapshot',async()=>{
    const other={copy:native.encoded(env.work,'second.sqlite3')}
    const clean=await request(env,b,'shadow_preview',{...plain,...other})
    assert.equal(clean.revision,33)
    assert.notEqual(clean.hash,initial.hash)
    assert.deepEqual(clean.costBridge,initial.costBridge)
    const reason=await request(env,b,'shadow_preview',{...complete,...other},409)
    assert.match(reason,/Stale mapping|基金、账套/)
  })
  await test('M08 different SOI start',async()=>{
    const since='2026-05-31'
    const raw={...plain,soiStart:since}
    const r=await request(env,b,'shadow_preview',raw)
    assert.equal(r.soiStart,since)
    await request(env,b,'shadow_preview',{...complete,soiStart:since},409)
    const log=await request(env,b,'shadow_mapping',signed(raw,r),200,'different-since.xlsx')
    fillTemplate(env,log,'different-start.xlsx',since)
    const files=[...inputs,'different-start.xlsx']
    const updated=await request(env,b,'shadow_preview',body(env,files,{soiStart:since}))
    checkPreview(env,updated,files,'different-since')
  })
  for(const name of ['missing-row','changed-A','changed-B','changed-C','changed-D','changed-E','changed-F','changed-I']) {
    await test('M08 '+name,async()=>{
      const reason=await request(env,b,'shadow_preview',withMap(env,name+'.xlsx'),409)
      assert.match(reason,/Mapping scope changed|Stale mapping|科目行|科目映射/)
    })
  }
  for(const name of ['duplicate-row','missing-guide','wrong-type','no-class','no-reference','spaces','formula-C','formula-G','formula-H','formula-guide']) {
    await test('M08 '+name,async()=>{
      const reason=await request(env,a,'shadow_preview',withMap(env,name+'.xlsx'),422)
      if(name.startsWith('formula-')) assert.match(reason,/公式|[Tt]ext only|[Mm]apping|映射|[Ii]nstructions|说明/)
    })
  }
  await test('M08 two maps',()=>request(env,b,'shadow_preview',body(env,[...inputs,mapped,emptyTemplate]),422))
}

async function main() {
  assert(process.argv.length<=3,'Usage: node tests/shadow_map08.cjs [extracted application directory]')
  assert(fs.existsSync(python) && fs.existsSync(path.join(root,'app','launch.py')),'Expected an application root')
  for(const dir of [path.dirname(qa),qa]) {
    if(!fs.existsSync(dir)) fs.mkdirSync(dir)
    assert.equal(fs.realpathSync(dir),dir,'Require a local in-repository QA directory')
  }
  const work=fs.mkdtempSync(path.join(qa,'run-'))
  process.env.TEMP=process.env.TMP=process.env.TMPDIR=work
  const record={run:path.basename(work),outcome:'RUNNING',started:new Date().toISOString(),
    target:root===repo?'workspace':'extracted',build:build(),script:digest(__filename),steps:[],failures:[],
    api:[],http:[],ui:[],browserErrors:[],external:0,downloads:[],inputs:{},previews:{},screens:[]}
  const save=()=>fs.writeFileSync(path.join(work,'audit.json'),JSON.stringify(record,null,2))
  const actors={}
  const env={work,record,expected:[]}
  let service
  console.log('Evidence:',path.relative(repo,work))
  const fail=(name,e)=>{
    const error=safe(e)
    record.failures.push({name,error})
    console.error('FAIL',name,error)
  }
  const test=env.test=async (name,fn)=>{
    const before=Date.now()
    env.current=name
    try {
      const out=await fn()
      record.steps.push({name,ms:Date.now()-before})
      console.log('OK',name)
      return out
    } catch(e) {
      fail(name,e)
      const actor=actors[name.split(' ').find(k=>actors[k])]
      if(actor && name.includes(' UI')) {
        await actor.p.screenshot({path:path.join(work,'failure-'+actor.role+'.png'),animations:'disabled',timeout:4000}).catch(()=>{})
      }
    } finally {save()}
  }
  try {
    const keys=Object.fromEntries(roles.map(k=>[k,randomBytes(22).toString('hex')]))
    env.seed=py(env,'create',keys)
    assert.notEqual(env.seed.ids.prepare,env.seed.ids.review)
    const initial=py(env,'fingerprint')
    record.inputs=initial.inputs
    assert.equal(initial.state.postings[0],0)
    service=await native.launch(work)
    env.origin=service.origin
    const rt=native.runtime()
    record.playwright=rt.version
    env.browser=await native.startBrowser(rt.chromium,work)
    record.chromium=env.browser.version()
    for(const role of roles) {
      const a=actors[role]=await test('M06 '+role+' login',()=>signIn(env,role,keys[role]))
      delete keys[role]
      if(a) await test('M06 '+role+' navigation',()=>native.enterLedger(env,a))
    }
    const before=py(env,'fingerprint')
    await test('M06 independent identities',()=>{
      assert.equal(before.sessions,roles.length)
      assert.deepEqual(before.audit.slice(initial.audit.length),roles.map(role=>['QA-'+role,'登录','','']))
      assert.deepEqual(before.state,initial.state)
    })
    const base=await test('M01 unmapped API',async()=>{
      const r=await request(env,actors.prepare,'shadow_preview',body(env))
      checkPreview(env,r,inputs,'unmapped')
      return r
    })
    for(const role of ['prepare','review']) if(actors[role]) {
      await test('M02-M05 M09 '+role+' UI',()=>roleUI(env,actors[role]))
    }
    if(base) await matrix(env,actors,base)
    else {
      // Still exercise the negative routes if the initial statistics regressed.
      const r=await request(env,actors.prepare,'shadow_preview',body(env))
      await matrix(env,actors,r)
    }
    await test('M10 source and ledger hashes',()=>{
      const after=py(env,'fingerprint')
      record.storage={sessions:after.sessions,businessTables:Object.keys(initial.state).length,
        initial:initial.state,final:after.state,inputsUnchanged:JSON.stringify(after.inputs)===JSON.stringify(record.inputs),
        originalInputCount:Object.keys(initial.inputs).length,totalInputCount:Object.keys(after.inputs).length,
        auditDelta:after.audit.slice(before.audit.length)}
      assert.deepEqual(after.state,initial.state)
      for (const [file,hash] of Object.entries(initial.inputs)) assert.equal(after.inputs[file],hash,file)
      assert.deepEqual(after.inputs,record.inputs)
      assert.equal(after.sessions,before.sessions)
      for(const log of record.downloads) assert.equal(digest(path.join(work,log.local)),log.sha256,log.local)
    })
    await test('M10 exact audit delta',()=>{
      assert.deepEqual(record.storage.auditDelta,env.expected)
      assert.equal(record.downloads.filter(x=>x.route==='shadow_book').length,3)
      assert.equal(record.downloads.filter(x=>x.route==='shadow_mapping').length,6)
    })
    await test('M10 browser and application',()=>{
      assert.equal(record.external,0)
      assert.deepEqual(record.browserErrors,[])
      assert.equal(record.screens.length,8)
      assert.equal(service.child.exitCode,null)
      assert.equal(service.errors().trim().length,0,'Unexpected application stderr')
    })
  } catch(e) {fail('application',e)}
  finally {
    if(env.browser) await env.browser.close().catch(e=>fail('browser cleanup',e))
    await native.closeService(service).catch(e=>fail('service cleanup',e))
    const latest=build()
    record.changedBuildFiles=[...new Set([...Object.keys(record.build),...Object.keys(latest)])].filter(f=>record.build[f]!==latest[f])
    record.finished=new Date().toISOString()
    record.outcome=record.changedBuildFiles.length?'BUILD_CHANGED':record.failures.length?'FAIL':'PASS'
    save()
  }
  console.log(JSON.stringify({outcome:record.outcome,run:record.run,passed:record.steps.length,failed:record.failures.length,
    direct:record.http.length,ui:record.ui.length,screens:record.screens.length,downloads:record.downloads.length}))
  if(record.outcome!=='PASS') process.exitCode=1
}
main().catch(e=>{console.error(safe(e));process.exitCode=1})
