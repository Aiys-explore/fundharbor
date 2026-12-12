"""Workbook is a dated read model. No pending or unposted event enters reported amounts."""
from datetime import date
from openpyxl import Workbook
from core import require
from ledger import append,excel

def report(s,params):
    wb=Workbook()
    main=wb.active
    main.title='Performance'
    labels={'paid':'Paid in','received':'Received','nav':'NAV','dpi':'DPI','rvpi':'RVPI','tvpi':'TVPI','moic':'MOIC','irr':'XIRR'}
    cols=params.get('columns',list(labels))
    require(type(cols)==list and 1<=len(cols)<=len(labels) and all(isinstance(c,str) and c in labels for c in cols)
            and len(set(cols))==len(cols),'Select report columns / 请选择报表列')
    append(main,['Scope','Name','As of','ID',*[labels[c] for c in cols],'XIRR status'])
    flows=wb.create_sheet('Cash flows')
    append(flows,['Scope','Name','Date','Signed CNY','Source','ID'])
    for m in s['metrics']:
        def value(k):
            if k=='irr':return m[k]['rate']
            if k in ('paid','received','nav') and m[k]!=None:return m[k]/100
            return m[k]
        append(main,[m['scope'],m['name'],s['asof'],m['id'],*[value(c) for c in cols],m['irr']['status']])
        for i,k in enumerate(cols,5):
            main.cell(main.max_row,i).number_format='0.0000%' if k=='irr' else ('#,##0.00' if k in ('paid','received','nav') else '0.0000"x"')
        for dt,n,src in m['flows']:
            append(flows,[m['scope'],m['name'],date.fromisoformat(dt),n/100,src,m['id']])
    pos=wb.create_sheet('Portfolio')
    append(pos,['Project','Name','Instrument','Units','Invested','Cost','Proceeds','Receivable','Realized','Value','Valuation date','Unrealized'])
    for a in s['projects']:
        append(pos,[a['number'],a['name'],a['instrument'],*[a[k]/100 if a[k]!=None else None for k in
            ['units','invested','cost','received','receivable','realized','value']],a['valuation'],
            None if a['value'] is None else (a['value']-a['cost'])/100])
    dist=wb.create_sheet('Waterfall')
    cols=['gross','principal','preferred','catchup','residual','carry','net','carryIn','due','remaining','carryRemaining']
    advanced=s.get('carryDetail')
    append(dist,['Batch','Date','Code','Name',*cols,'Terms ID']+(['Project','Project ID'] if advanced else []))
    for b in s['distributions']:
        for row in b['rows']:
            append(dist,[b['number'],b['day'],row['code'],row['name'],*[row[x]/100 for x in cols],row.get('terms','')]+
                   ([b.get('poolName','Whole fund'),b.get('project','')] if advanced else []))
    if advanced:
        import carry_note
        from statement_files import unit
        for name,rows in carry_note.sheets(advanced,lambda zh,en:en,unit).items():
            tab=wb.create_sheet(name)
            for line in rows:append(tab,line)
        settled=wb.create_sheet('Declared tiers')
        append(settled,['Batch','Date','Project','Interest','GP','Metric','Tier','Rate %','Base (fen)','Declared Carry CNY'])
        persons={a['id']:a['code'] for a in s['people']}
        for b in s['distributions']:
            for r in b['rows']:
                if not r.get('gp') or r['kind']!='LP':continue
                key=[b['number'],b['day'],b.get('poolName','Whole fund'),r['code'],persons[r['gp']]]
                if r['catchup']:
                    append(settled,key+['Catch-up',0,r['catchRate']/100,r['layer'],unit(r['catchup'])])
                if not r.get('tierMetric'):
                    append(settled,key+['Flat',1,r['rate']/100,r['residual'],unit(r['carry']-r['catchup'])])
                for band in r.get('bands',[]):
                    append(settled,key+[r['tierMetric'].upper(),band['index']+1,band['rate']/100,
                                        band.get('exactBase',band['base']),unit(band['carry'])])
    if s.get('carryReview'):
        import carry_review
        carry_review.add_sheets(wb,s['carryReview'])
    if s.get('retention'):
        import retention
        tab=wb.create_sheet('Carry retention')
        for row in retention.table(s,lambda zh,en:en,lambda x:x/100):append(tab,row)
    fees=wb.create_sheet('Expenses')
    append(fees,['Plan','Vendor','Name','Accrued','Unbilled','Invoiced','Paid','Prepaid','Due'])
    for r in s['plans']:
        append(fees,[r['number'],r['vendor'],r['name'],*[r[k]/100 for k in ('accrued','unbilled','invoiced','paid','prepaid','due')]])
    evt=wb.create_sheet('Events')
    append(evt,['Source','Date','Type','Amount','Evidence','Bank ref','Author','Reviewer','JE','Hash'])
    for r in s['records']:
        a=r['payload']
        if r['status']!='approved' or a['day']>s['asof'] or a['lines'] and not r['posted'] or a['type'] in ('kyc','freeze'):continue
        append(evt,[r['number'],a['day'],a['type'],a['amount']/100,a['data']['ref'],a.get('bank',''),r['author'],r['checker'],r['posted'],a['signature']])
    if s.get('premiums'):
        pr=wb.create_sheet('Equalisation')
        append(pr,['Terms','Effective','Payer','Recipient','Start incl.','End excl.','Basis','Notional','Annual rate %','Due','Received','Paid','Outstanding','Held'])
        persons={r['id']:r['code'] for r in s['people']}
        for r in s['premiums']:
            append(pr,[r['number'],r['day'],persons[r['payer']],persons[r['beneficiary']],r['start'],r['end'],r['dayCount'],
                      *[r[k]/100 for k in ('base','rate','amount','received','paid','outstanding','held')]])
    info=wb.create_sheet('Notes')
    for line in [('Fund',s['fundName']),('As of',s['asof']),('Currency','CNY'),('Closed through',s['cutoff'] or 'Open'),
        ('Status','Closed' if s['cutoff']>=s['asof'] else 'Working figures · open period'),('Cash',s['cash']/100),
        ('Distributions payable',s['reserved']/100),('Expenses due',s['feesDue']/100),('Premium held for LPs',s.get('premiumHeld',0)/100),('Available',s['available']/100),
        ('Project','Gross. Actual cash plus remaining fair value and open receivables.'),
        ('Fund / LP / GP','Paid-in incl. GP capital. Net of fees and simulated Carry. GP carry receipts excluded.'),
        ('NAV','Posted assets less liabilities plus the unbooked valuation difference. Add back accrued Carry before simulating residual Carry. Unclassified balances block NAV.'),
        ('XIRR','ACT/365. Filter Cash flows by ID. No selected rate if ambiguous or missing value.')]:
        append(info,line)
    if advanced:
        append(info,['Waterfall',advanced['mode']+' '+advanced['election']])
        append(info,['Carry positions','Remaining hypothetical liquidation. Declared tiers reports earlier distributions separately.'])
        for issue in advanced['hardStops']:append(info,['Unresolved',issue])
    for sh in wb:
        for row in list(sh.rows)[1:]:
            for c in row:
                if c.data_type=='n' and c.value is not None and c.number_format=='General':c.number_format='#,##0.00;[Red](#,##0.00);0.00'
        sh.auto_filter.ref=sh.dimensions
    result=excel(wb)
    return result
