"""Generate a signed sample from an in-memory training fund. No live workspace writes."""
import sys
from pathlib import Path
root=Path(sys.argv[1] if len(sys.argv)>1 else '.').resolve()
sys.path[:0]=[str(root/'app'),str(root/'app/engines')]
import core,demo,business
db=core.connect(':memory:')
core.init(db)
demo.setup(db)
f=core.one(db,"select id from funds where name='Harbor I'")['id']
def call(role,path,**params):
    who=core.one(db,"select users.id,users.name from grants join users on users.id=grants.user where grants.fund=? and grants.role=?",f,role)
    user=dict(id=who['id'],user=who['name'],admin=False)
    return business.dispatch(db,user,path,dict(params,fund=f,_demo=True))
def maker(path,**params):return call('prepare',path,**params)
def review(path,**params):return call('review',path,**params)
month='2026-01'
data=dict(type='carry_accrual',day='2026-01-31',number='DEMO-CA-1',ref='Harbor training terms · approved amendments')
v=maker('op_preview',data=data)
x=maker('op_submit',signature=v['signature'],data=data)
v=review('op_review',id=x['id'],version=1,accept=True)
review('post',id=x['id'],version=v['version'])
book=review('ledger',month=month,precheck=True)
assert not book['warnings'],book['warnings']
review('close',month=month,signature=book['signature'],precheck=book['precheck'])
out=Path('.qa/fh-statements');out.mkdir(exist_ok=True,parents=True)
for language in ('zh','en'):
    config=dict(month=month,language=language,title='基金月度财务报告 · 虚构示例' if language=='zh' else 'Monthly statements · Synthetic example')
    s=maker('financials',**config)
    assert not s['blockers'],s['blockers']
    print(language,s['balance']['net'],s['balance']['carryBalance'],s['income']['net'],s['signature'])
    y=maker('financial_submit',**config,signature=s['signature'])
    review('financial_review',id=y['id'],version=y['version'],accept=True)
    for fmt in ('xlsx','pdf'):
        blob,_=maker('financial_file',id=y['id'],format=fmt)
        (out/('Harbor-I-'+language+'.'+fmt)).write_bytes(blob)
db.close()
