"""Fund-scoped, versioned management attribution. No journal or investor writes."""
import json
import re
import unicodedata
from collections import defaultdict
from contextlib import contextmanager
from datetime import date
from fractions import Fraction
from io import BytesIO

import flow
import ledger
import operations
import team
from core import Error, audit, digest, encode, many, now, one, require, uid


def install(db):
    # The host can already be in a transaction. executescript would commit it.
    db.execute("""create table if not exists vehicle_batches(
        id text primary key not null, fund text not null references funds,
        number text not null collate nocase, day text not null, maker text not null references users,
        duty text not null, created text not null, snapshot text not null, signature text not null,
        unique(fund,number))""")
    db.execute('create index if not exists vehicle_period on vehicle_batches(fund,day)')
    db.execute("""create table if not exists vehicle_endorsements(
        id text primary key not null, batch text not null references vehicle_batches,
        reviewer text not null references users, duty text not null, decided text not null,
        note text not null, stamp text not null, seal text not null)""")
    db.execute('create index if not exists vehicle_first on vehicle_endorsements(batch)')
    db.execute("""create table if not exists vehicle_reviews(
        batch text primary key not null references vehicle_batches, reviewer text not null references users,
        duty text not null, decided text not null, accepted integer not null check(accepted in (0,1)),
        note text not null, stamp text not null, seal text not null)""")
    # SQLite REPLACE can otherwise skip DELETE triggers when recursive_triggers is off.
    for table, conflict in (
        ('vehicle_batches', 'id=new.id or (fund=new.fund and number=new.number)'),
        ('vehicle_endorsements', 'id=new.id'), ('vehicle_reviews', 'batch=new.batch')
    ):
        db.execute(f"""create trigger if not exists {table}_no_replace before insert on {table}
            when exists(select 1 from {table} where rowid=new.rowid or {conflict})
            begin select raise(abort,'immutable vehicle record'); end""")
        for verb in ('update', 'delete'):
            db.execute(f"""create trigger if not exists {table}_no_{verb} before {verb} on {table}
                begin select raise(abort,'immutable vehicle record'); end""")


@contextmanager
def _atomic(db):
    outer = db.in_transaction
    db.execute('savepoint vehicle_request' if outer else 'begin immediate')
    try:
        yield
        db.execute('release vehicle_request' if outer else 'commit')
    except BaseException:
        if outer:
            db.execute('rollback to vehicle_request')
            db.execute('release vehicle_request')
        else:
            db.rollback()
        raise


def _hash(x):
    return digest(encode(x).encode())


def _day(raw):
    try:
        if isinstance(raw, str) and re.fullmatch(r'20[0-9]{2}-[0-9]{2}-[0-9]{2}', raw):
            return date.fromisoformat(raw).isoformat()
    except ValueError:
        pass
    raise Error(422, 'Check the calendar date / 请核对日期')


def _text(raw, size=240):
    require(isinstance(raw, str) and 0 < len(raw.strip()) <= size and
            not re.search(r'[\x00-\x1f\x7f-\x9f\ud800-\udfff\ufffe\uffff]', raw),
            'Check names, references and notes / 请核对名称、依据或意见是否为空、过长或含特殊字符')
    return raw.strip()


def _code(raw):
    value = unicodedata.normalize('NFKC', _text(raw, 40)).upper()
    require(re.fullmatch(r'[A-Z0-9\u3400-\u9fff][A-Z0-9\u3400-\u9fff_./-]{0,39}', value),
            'Check the reference code / 编号请用汉字、字母、数字及分隔符')
    return value


def _keys(raw, expected):
    require(type(raw) is dict and set(raw) == set(expected.split()),
            'Check required fields and remove extra fields / 请核对必填字段并移除多余字段')


def _rows(value, limit, empty=False):
    require(type(value) is list and (empty or value) and len(value) <= limit,
            'Check the number of rows / 请核对载体、持股及项目关联行数')
    return value


def _percent(raw):
    require(type(raw) is str and re.fullmatch(r'[0-9]{1,3}(?:\.[0-9]{1,6})?', raw) and
            0 < Fraction(raw) <= 100,
            'Enter a positive percentage up to 100 with at most six decimals / 比例须大于零且不超过 100%，最多六位小数')
    return _decimal(Fraction(raw))


def _decimal(q):
    """Finite decimal inputs have only powers of 2 and 5 in their reduced denominators."""
    n, r = divmod(q.numerator, q.denominator)
    digits = []
    while r:
        digit, r = divmod(10*r, q.denominator)
        digits.append(str(digit))
    return str(n) + ('.' + ''.join(digits) if digits else '')


def _plan(raw):
    _keys(raw, 'number day ref vehicles stakes allocations')
    day = _day(raw['day'])
    nodes, owners, projects = {}, defaultdict(dict), defaultdict(dict)
    for v in _rows(raw['vehicles'], 128):
        _keys(v, 'code name kind currency day ref')
        code, formed = _code(v['code']), _day(v['day'])
        require(code not in nodes and formed <= day and v['kind'] in ('parallel','direct','spv'),
                'Duplicate vehicle, bad type or future date / 载体编号重复、类型错误或日期晚于生效日')
        ccy = _text(v['currency'], 3).upper()
        require(re.fullmatch('[A-Z]{3}', ccy), 'Use a three-letter currency / 请填写三位币种代码')
        nodes[code] = dict(code=code, name=_text(v['name'], 100), kind=v['kind'],
                           currency=ccy, day=formed, ref=_text(v['ref']))
    for e in _rows(raw['stakes'], 1024, True):
        _keys(e, 'owner target percent')
        a, b = _code(e['owner']), _code(e['target'])
        require(a in nodes and b in nodes and nodes[b]['kind']=='spv' and a not in owners[b],
                'Check owners, SPVs and duplicate stakes / 持有人或 SPV 无效，或持股边重复')
        owners[b][a] = _percent(e['percent'])
    for a in _rows(raw['allocations'], 1024):
        _keys(a, 'project vehicle percent')
        pid, v = _text(a['project'], 80), _code(a['vehicle'])
        require(v in nodes and v not in projects[pid],
                'Unknown or repeated direct holder / 项目直接持有人无效或重复')
        projects[pid][v] = _percent(a['percent'])
    for weights in (*owners.values(), *projects.values()):
        require(sum(Fraction(w) for w in weights.values()) == 100,
                'Each SPV and each project must total 100% / 每个 SPV 及每个项目的比例须分别合计 100%')

    # Detect cycles even in unattached components, then reject convergent paths per project.
    done, stack = set(), set()
    def visit(v):
        require(v not in stack, 'Ownership cycle / 持股链存在环路')
        if v in done:
            return
        stack.add(v)
        for a in owners.get(v, {}):
            visit(a)
        stack.remove(v)
        done.add(v)
    for v in nodes:
        visit(v)

    reached, paths = set(), {}
    for pid, weights in sorted(projects.items()):
        seen, roots, direct = set(), [], []
        def trace(v, pct, suffix):
            require(v not in seen,
                    'Repeated route to one project / 同一载体经多条路径关联同一项目，请核对重复权益')
            seen.add(v)
            path = [v, *suffix]
            if v not in owners:
                roots.append((v, pct, path))
            else:
                for a, w in sorted(owners[v].items()):
                    trace(a, pct * Fraction(w) / 100, path)
        for v, w in sorted(weights.items()):
            direct.append((v, Fraction(w), [v]))
            trace(v, Fraction(w), [])
        require(sum(w for _,w,_ in roots) == 100, 'Look-through mismatch / 穿透权益合计异常', 409)
        paths[pid] = dict(direct=direct, ultimate=sorted(roots))
        reached.update(seen)
    require(reached == nodes.keys(), 'Unused vehicle / 存在未关联到项目的载体')
    data = dict(number=_code(raw['number']), day=day, ref=_text(raw['ref']),
                vehicles=[nodes[k] for k in sorted(nodes)],
                stakes=[dict(owner=a,target=b,percent=w) for b in sorted(owners)
                        for a,w in sorted(owners[b].items())],
                allocations=[dict(project=k,vehicle=v,percent=w) for k in sorted(projects)
                             for v,w in sorted(projects[k].items())])
    return data, paths


_METRICS = {
    'invested':'累计投资 / Invested', 'cost':'剩余成本 / Cost', 'receivable':'在途退出款 / Receivable',
    'value':'估值 / Fair value', 'exit':'净退出对价 / Net disposal', 'collected':'退出实收 / Collected',
    'dividend':'分红 / Dividends', 'received':'累计实收 / Received', 'realized':'已实现 / Realized'
}


def _source(db, f, at):
    """Use the same point-in-time model as FH. Only approved project and mark lack a journal."""
    rows = flow.listing(db, f)
    state = operations.model(db, f, at, rows)
    postings = {r['item']:r for r in many(db, """select p.item,p.day,p.seq,p.snapshot
        from postings p join actions a on a.id=p.item and a.fund=p.fund
        where p.fund=? and p.day<=? and a.kind='op'""", f, at)}
    source, sums = defaultdict(list), defaultdict(lambda: defaultdict(int))
    for a in operations.effective(rows, at):
        v, ident = a['payload'], a['id']
        kind = v['type']
        if kind not in ('project','buy','sell','collect','dividend','mark'):
            continue
        pid = ident if kind == 'project' else v['project']
        post = postings.get(ident)
        if kind not in ('project','mark'):
            require(post and post['seq']==a['posted'] and post['day']==v['day'],
                    'Investment posting unavailable / 投资过账凭证缺失或不在本基金',409)
            snap = json.loads(post['snapshot'])
            require(snap['source']==a['number'] and snap['version']==a['version'] and
                    snap['lines']==v['lines'] and snap['amount']==v['amount'],
                    'Posting changed / 原项目与过账凭证不符',409)
        sums[pid][kind] += v['amount']
        source[pid].append(dict(id=ident, number=a['number'], type=kind, day=v['day'],
                                version=a['version'], seq=a['posted'], amount=v['amount'],
                                hash=_hash([f,ident,a['version'],v,post])))
    projects = {}
    for p in state['projects']:
        pid = p['id']
        s = sums[pid]
        if not s['buy']:
            continue
        amounts = {k:p[k] for k in ('invested','cost','receivable','value','received','realized')}
        amounts.update(exit=s['sell'], collected=s['collect'], dividend=s['dividend'])
        require(amounts['invested']==s['buy'] and amounts['receivable']==s['sell']-s['collect'] and
                amounts['received']==s['collect']+s['dividend'] and
                amounts['realized']==s['sell']+s['dividend']-s['buy']+amounts['cost'],
                'Project source mismatch / 退出、回款或成本与原项目不符',409)
        projects[pid] = dict(id=pid, name=p['name'], number=p['number'], valuation=p['valuation'],
                             amounts=amounts, source=source[pid])
    return state['fundName'], projects


def _allocate(amounts, paths):
    rows = [dict(vehicle=v, path=path, percent=_decimal(w), amounts={}, tail={}) for v,w,path in paths]
    delta = {}
    for key, total in amounts.items():
        if total is None:
            for row in rows:
                row['amounts'][key] = None
            delta[key] = None
            continue
        sign = -1 if total < 0 else 1
        parts = [divmod(abs(total)*w/100, 1) for _,w,_ in paths]
        left = abs(total) - sum(value for value,_ in parts)
        extra = set(sorted(range(len(rows)),key=lambda i:(-parts[i][1],rows[i]['vehicle']))[:left])
        for i,row in enumerate(rows):
            row['amounts'][key] = (parts[i][0] + int(i in extra))*sign
            if i in extra:
                row['tail'][key] = sign
        delta[key] = sum(r['amounts'][key] for r in rows) - total
        require(delta[key]==0, 'Attribution does not reconcile / 项目分摊差额不为零',409)
    return rows, delta


def _bridge(project):
    """Roll final cents back up each SPV, without rounding or adding levels together."""
    holders = {r['vehicle']:r['amounts'] for r in project['direct']}
    grouped = {}
    for row in project['ultimate']:
        for i,v in enumerate(row['path'][1:],1):
            if v not in grouped:
                grouped[v] = dict(vehicle=v,path=row['path'][i:],percent=Fraction(0),
                                  amounts=dict.fromkeys(_METRICS,0),direct=holders.get(v),difference=None)
            group = grouped[v]
            group['percent'] += Fraction(row['percent'])
            for k,n in row['amounts'].items():
                if n is None:
                    group['amounts'][k] = None
                else:
                    group['amounts'][k] += n
    for group in grouped.values():
        group['percent'] = _decimal(group['percent'])
        if group['direct'] is not None:
            group['difference'] = {k:None if n is None else n-group['direct'][k]
                                   for k,n in group['amounts'].items()}
    return [grouped[k] for k in sorted(grouped)]


def _brief(p):
    return {k:p[k] for k in ('id','number','name','amounts','valuation')}


def _report(db, f, at, paths):
    name, projects = _source(db, f, at)
    require(paths.keys() <= projects.keys(),
            'Choose posted projects of this fund as of the date / 只可关联本基金截至当日已过账投资项目',409)
    linked, omitted, totals = [], [], defaultdict(lambda: dict.fromkeys(_METRICS,0))
    for pid, p in sorted(projects.items(),key=lambda x:x[1]['number']):
        if pid not in paths:
            omitted.append(_brief(p))
            continue
        for level in ('direct','ultimate'):
            p[level], p[level+'Difference'] = _allocate(p['amounts'],paths[pid][level])
        p['bridge'] = _bridge(p)
        for r in p['ultimate']:
            total = totals[r['vehicle']]
            for k,v in r['amounts'].items():
                total[k] = None if v is None or total[k] is None else total[k]+v
        linked.append(p)
    return dict(fund=f, fundName=name, asof=at, currency='CNY', projects=linked, unassigned=omitted,
                totals=[dict(vehicle=v,amounts=totals[v]) for v in sorted(totals)])


def _exposure(report):
    def amount(a):
        value = a['cost'] if a['value'] is None else a['value']
        return max(a['invested'], value+a['received']+a['receivable'], abs(a['realized']))
    return sum(amount(p['amounts']) for p in report['projects'])



_SUMMARY = """select b.id,b.number,b.day,b.maker,b.duty as makerDuty,m.name as makerName,b.created,
    r.reviewer,u.name as reviewerName,r.duty as reviewDuty,r.decided,
    case r.accepted when 1 then 'approved' when 0 then 'returned' else 'pending' end as status
    from vehicle_batches b join users m on m.id=b.maker
    left join vehicle_reviews r on r.batch=b.id left join users u on u.id=r.reviewer"""
_STALE = 'Record or inputs changed. Reload and recalculate / 记录或试算依据已变化，请刷新后重新试算'
_DENIED = 'Vehicle access denied / 无此投资载体操作权限'
_META = {'fund','asUser','asDuty','_demo','_session'}
_ROUTES = {
    'vehicle_overview': {'asof'}, 'vehicle_detail': {'id'}, 'vehicle_report': {'asof'},
    'vehicle_preview': {'data'}, 'vehicle_submit': {'data','signature'},
    'vehicle_review': {'id','stamp','accept','note'}, 'vehicle_endorse': {'id','stamp','note'},
    'vehicle_excel': {'id','stamp','asof'}
}


def _context(db, user, role, f, path, p):
    who = user['id']
    grant = one(db, """select g.role from grants g join users u on u.id=g.user
        where g.fund=? and g.user=? and u.active=1 and u.admin=0""",f,who)
    require(grant and not dict(user).get('admin') and role in ('prepare','review','read'), _DENIED,403)
    require(p.get('fund',f)==f and p.get('asUser',who)==who, 'Identity changed / 基金或用户已切换',409)
    require(isinstance(p.get('_session',''),str),_DENIED,403)
    require(path in _ROUTES,'Unknown vehicle request / 未知投资载体请求',404)
    require(set(p) <= _META | _ROUTES[path], 'Remove extra fields / 请移除多余字段')
    ctx = team.actor(db,f,grant['role'],user,path,p)
    require(ctx['role']==role, _DENIED,403)
    team.permit(ctx,'operations')
    if path in ('vehicle_preview','vehicle_submit'):
        require(role=='prepare',_DENIED,403)
    if path in ('vehicle_review','vehicle_endorse'):
        require(role=='review',_DENIED,403)
    if path=='vehicle_excel':
        require(role!='read',_DENIED,403)
    return ctx


def _latest(db, f, at='2099-12-31'):
    return one(db, """select b.id,b.day,b.signature from vehicle_batches b
        join vehicle_reviews r on r.batch=b.id where b.fund=? and b.day<=? and r.accepted=1
        order by b.day desc limit 1""", f, at)


def _snapshot(db, f, ident):
    row = one(db, 'select * from vehicle_batches where fund=? and id=?',f,ident)
    require(row, 'Unknown batch / 本基金没有该批次',404)
    record = dict(row)
    snapshot = json.loads(record.pop('snapshot'))
    signature = record.pop('signature')
    require(signature==_hash([record,snapshot]), 'Batch checksum mismatch / 批次校验失败',409)
    return snapshot, signature


def _build(db, f, maker, duty, raw, dealing=None):
    data, paths = _plan(raw)
    day = data['day']
    ledger.guard(db,f,day)
    prev = _latest(db,f)
    if prev:
        require(day > prev['day'], 'Use a later date / 新版须晚于最近核准日，不可回填',409)
        prior = _snapshot(db,f,prev['id'])[0]['data']
        require({r['project'] for r in prior['allocations']} <= paths.keys(),
                'Keep previously linked projects / 新版须保留已关联的项目',409)
        # An old identifier may be retired and reused only for the same entity.
        known = {v['code']:v for v in data['vehicles']}
        for row in db.execute("""select json_extract(b.snapshot,'$.data.vehicles') from vehicle_batches b
                join vehicle_reviews r on r.batch=b.id where b.fund=? and r.accepted=1""",(f,)):
            for v in json.loads(row[0]):
                if v['code'] in known:
                    require(all(v[k]==known[v['code']][k] for k in ('name','kind','currency','day')),
                            'Vehicle identity changed. Use another code / 载体身份已固定，请使用新编号',409)
    require(not one(db, """select 1 from vehicle_batches b left join vehicle_reviews r on r.batch=b.id
        where b.fund=? and b.id!=? and (r.batch is null or b.number=?)""", f,dealing or '',data['number']),
        'Pending plan or duplicate number / 本基金有待复核方案或批次编号重复',409)
    previous = one(db,'select id from vehicle_batches where fund=? and id!=? order by rowid desc limit 1',
                   f,dealing or '')
    report = _report(db,f,day,paths)
    exposure = _exposure(report)
    pol = team.policy(db,f)
    return dict(data=data, report=report, exposure=exposure, policy=pol,
                required=bool(pol['threshold'] and exposure>=pol['threshold']),
                previous=prev['id'] if prev else '', priorSubmission=previous['id'] if previous else '',
                maker=maker,makerDuty=duty)


def _seal(record, signature):
    return _hash([signature,{k:v for k,v in record.items() if k!='seal'}])


def _detail(db, f, ident, role):
    require(type(ident) is str,'Choose a batch / 请选择批次')
    summary = one(db,_SUMMARY+' where b.fund=? and b.id=?',f,ident)
    require(summary and (role!='read' or summary['status']=='approved'),
            'Batch not found / 未找到批次',404)
    snapshot, signature = _snapshot(db,f,ident)
    decision = one(db,'select * from vehicle_reviews where batch=?',ident)
    if decision:
        require(_seal(dict(decision),signature)==decision['seal'], 'Review checksum mismatch / 复核校验失败',409)
    log = many(db,'select * from vehicle_endorsements where batch=? order by rowid',ident)
    for entry in log:
        require(entry['seal']==_seal(entry,signature), 'First review checksum mismatch / 初审校验失败',409)
        entry['name'] = one(db,'select name from users where id=?',entry['reviewer'])['name']
    first = log[-1] if log else None
    if first and not decision and one(db,"select 1 from review_lapses where domain='vehicle' and entry=?",first['id']):
        first = None
    if first and not decision:
        task = dict(scope='operations',amount=snapshot['exposure'],creator=summary['maker'])
        if not any(c['id']==first['reviewer'] and c['duty']==first['duty'] and team.eligible(c,task)
                   for c in team.reviewers(db,f)):
            first = None
    stamp = _hash([signature, [e['seal'] for e in log], first and first['id'], decision and decision['seal']])
    result = dict(snapshot)
    result.update(summary)
    result.update(signature=signature,stamp=stamp,reportHash=_hash(snapshot['report']),first=first,endorsements=log,
                  note=decision['note'] if decision else '',seal=decision['seal'] if decision else '')
    if role=='read':
        result['data'].pop('ref')
        for v in result['data']['vehicles']:
            v.pop('ref')
        for k in ('note','endorsements','first','policy','makerDuty','reviewDuty','priorSubmission'):
            result.pop(k,None)
    return result


def _live(db, f, at, role):
    row = _latest(db,f,at)
    require(row, 'No approved plan at this date / 查询日尚无核准方案',404)
    _, paths = _plan(_snapshot(db,f,row['id'])[0]['data'])
    result = _detail(db,f,row['id'],role)
    report = _report(db,f,at,paths)
    original = result['report']
    changed = ([p['source'] for p in original['projects']] != [p['source'] for p in report['projects']]
               or original['unassigned'] != report['unassigned'])
    if role!='read':result['exportExposure']=max(result['exposure'],_exposure(report))
    result.update(report=report,live=True,sourceChanged=changed,signedReportHash=result['reportHash'],
                  reportHash=_hash(report),stamp=_hash([result['stamp'],report]))
    return result


def _audit(db, f, who, ctx, action, batch, signature):
    audit(db,who,action,batch,f,encode(dict(duty=ctx['duty'],role=ctx['role'],sha256=signature)))


def _submit(db, f, who, ctx, snapshot, p):
    require(p.get('signature')==_hash(snapshot),_STALE,409)
    data = snapshot['data']
    record = dict(id=uid(),fund=f,number=data['number'],day=data['day'],
                  maker=who,duty=ctx['duty'],created=now())
    signature = _hash([record,snapshot])
    db.execute("""insert into vehicle_batches(id,fund,number,day,maker,duty,created,snapshot,signature)
        values(:id,:fund,:number,:day,:maker,:duty,:created,:snapshot,:signature)""",
        dict(record,snapshot=encode(snapshot),signature=signature))
    _audit(db,f,who,ctx,'提交载体分摊',record['id'],signature)
    return _detail(db,f,record['id'],ctx['role'])


def _review(db, f, who, ctx, path, p):
    b = _detail(db,f,p.get('id'),ctx['role'])
    require(who!=b['maker'], 'Independent reviewer required / 禁止经办人自审',403)
    team.permit(ctx,'operations',b['exposure'])
    require(b['status']=='pending' and b['stamp']==p.get('stamp'),_STALE,409)
    endorse = path=='vehicle_endorse'
    accept = True if endorse else p.get('accept')
    require(type(accept) is bool, 'Invalid decision / 请明确复核决定')
    note = _text(p.get('note')) if not accept or p.get('note','')!='' else ''
    if accept:
        # Return remains possible after close or source drift, without changing approved history.
        snapshot = _snapshot(db,f,b['id'])[0]
        current = _build(db,f,b['maker'],b['makerDuty'],b['data'],b['id'])
        require(current==snapshot,_STALE,409)
        if endorse:
            require(b['required'] and not b['first'],'First review unavailable / 无需重复初审',409)
        elif b['required']:
            require(b['first'],'First review required / 达到金额门槛，须先初审',409)
            require(b['first']['reviewer']!=who,'Second reviewer required / 初审与终审不得为同一人',403)
    entry = dict(batch=b['id'],reviewer=who,duty=ctx['duty'],decided=now(),note=note,stamp=b['stamp'])
    if endorse:
        entry['id'] = uid()
        sql = """insert into vehicle_endorsements(id,batch,reviewer,duty,decided,note,stamp,seal)
            values(:id,:batch,:reviewer,:duty,:decided,:note,:stamp,:seal)"""
        action = '初审载体分摊'
    else:
        entry['accepted'] = int(accept)
        sql = """insert into vehicle_reviews(batch,reviewer,duty,decided,accepted,note,stamp,seal)
            values(:batch,:reviewer,:duty,:decided,:accepted,:note,:stamp,:seal)"""
        action = '核准载体分摊' if accept else '退回载体分摊'
    entry['seal'] = _seal(entry,b['signature'])
    db.execute(sql,entry)
    _audit(db,f,who,ctx,action,b['id'],entry['seal'])
    return _detail(db,f,b['id'],ctx['role'])


def handle(db,user,role,f,path,p):
    with _atomic(db):
        ctx = _context(db,user,role,f,path,p)
        who = user['id']
        if path=='vehicle_overview':
            at = _day(p.get('asof'))
            active = _latest(db,f,at)
            name, projects = _source(db,f,at)
            scope = ' and r.accepted=1 and b.day<=?' if role=='read' else ''
            batches = many(db,_SUMMARY+' where b.fund=?'+scope+' order by b.rowid desc',
                           f,*([at] if scope else []))
            if role=='read':
                for row in batches:
                    row.pop('makerDuty')
                    row.pop('reviewDuty')
            return dict(fundName=name,asof=at,cutoff=ledger.cutoff(db,f),active=active['id'] if active else '',
                        projects=[_brief(proj) for proj in projects.values()],batches=batches)
        if path=='vehicle_detail':
            return _detail(db,f,p.get('id'),role)
        if path=='vehicle_report':
            return _live(db,f,_day(p.get('asof')),role)
        if path in ('vehicle_preview','vehicle_submit'):
            snapshot = _build(db,f,who,ctx['duty'],p.get('data'))
            if path=='vehicle_preview':
                return dict(snapshot,signature=_hash(snapshot))
            return _submit(db,f,who,ctx,snapshot,p)
        if path in ('vehicle_review','vehicle_endorse'):
            return _review(db,f,who,ctx,path,p)
        if path=='vehicle_excel':
            b = (_live(db,f,_day(p['asof']),role) if 'asof' in p else _detail(db,f,p.get('id'),role))
            require(b['id']==p.get('id') and b['status']=='approved' and b['stamp']==p.get('stamp'),
                    'Reload the approved report / 请重新打开已核准报告',409)
            team.permit(ctx,'operations',max(b['exposure'],_exposure(b['report'])))
            out = _workbook(b)
            _audit(db,f,who,ctx,'导出载体穿透报告',b['id'],digest(out))
            return out,'FH-Vehicles-'+b['report']['asof']+'-'+b['id'][:8]+'.xlsx'



def _workbook(b):
    from openpyxl import Workbook
    from openpyxl.styles import Alignment, Font, PatternFill
    from openpyxl.utils import get_column_letter

    book = Workbook()
    book.remove(book.active)
    book.properties.creator = 'FundHarbor'
    book.properties.title = '投资载体与穿透 / Vehicle attribution'
    report, data = b['report'], b['data']
    names = {v['code']:v['name'] for v in data['vehicles']}
    money_format = '#,##0.00;[Red](#,##0.00);0.00'
    def amount(n):
        if n is None:
            return None
        # Avoid Excel's 15 significant digit ceiling.
        if abs(n) >= 10**15:
            return ('-' if n<0 else '')+str(abs(n)//100)+'.'+str(abs(n)%100).zfill(2)
        return n/100
    def money(row):
        return [amount(row[k]) for k in _METRICS]
    def sheet(title, labels, freeze='B2'):
        s = book.create_sheet(title)
        s.freeze_panes = freeze
        s.sheet_view.showGridLines = False
        ledger.append(s,labels)
        return s

    control = sheet('Control',['核准及报告信息 / Control','内容 / Value'])
    for label, value in [
        ('基金 / Fund',report['fundName']),('基金 ID / Fund ID',report['fund']),
        ('批次 / Batch',b['number']),('批次 ID / Batch ID',b['id']),('上版 / Prior approval',b['previous']),
        ('生效 / Effective',b['day']),('报告日 / As of',report['asof']),
        ('报告口径 / Scope','查询日重算 / Remeasured' if b.get('live') else '核准快照 / Approved snapshot'),
        ('依据 / Reference',data['ref']),('方案状态 / Plan status','核准 / Approved'),
        ('项目来源变动 / Source change','已变动 / Changed' if b.get('sourceChanged') else '无 / None'),
        ('核准金额快照 / Approved report SHA-256',b.get('signedReportHash',b['reportHash'])),
        ('经办 / Preparer',b['makerName']),('经办 ID / Maker',b['maker']),('经办授权 / Duty',b['makerDuty']),
        ('提交 / Submitted',b['created']),('核准时审批金额 CNY / Exposure',amount(b['exposure'])),
        ('初审门槛 CNY / Threshold',amount(b['policy']['threshold'])),('策略版本 / Policy',b['policy']['version']),
        ('复核 / Reviewer',b['reviewerName']),('复核 ID / Reviewer ID',b['reviewer']),
        ('复核授权 / Duty',b['reviewDuty']),('复核意见 / Note',b['note']),('核准 / Approved at',b['decided']),
        ('快照 / Snapshot SHA-256',b['signature']),('终审 / Decision SHA-256',b['seal']),
        ('报告 / Report SHA-256',b['reportHash']),('导出依据 / Stamp',b['stamp']),
        ('金额单位 / Currency','CNY 元。载体币种仅供识别。 / CNY units. Vehicle currencies are descriptive.'),
        ('用途 / Use','本基金项目管理分摊，无合并或调账。 / Fund management attribution only. No consolidation or postings.'),
        ('层次 / Levels','直接与穿透层分别核对，请勿相加。 / Direct and ultimate are separate views. Do not add.'),
        ('估值 / Fair value','空白表示缺少估值，汇总同样留空。 / Missing marks and affected totals stay blank.'),
        ('分摊 / Allocation','逐项目逐指标一次分到分，负数按绝对值分后恢复符号。 / One allocation per metric, then restore sign.'),
        ('尾差 / Residual','余数降序，同余按编号升序。 / Largest remainder first, then vehicle code ascending.'),
        ('中间层 / SPV bridge','按穿透结果向上汇总。与直接层的差额为分摊尾差，不跨层加总。 / Roll up final cents. Differences to direct amounts are rounding only.'),
        ('范围外项目 / Unassigned',len(report['unassigned'])),
    ]:
        ledger.append(control,[label,value])
    for e in b['endorsements']:
        ledger.append(control,['初审记录 / First review',e['name']+' · '+e['reviewer']+' · '+e['decided']])
        ledger.append(control,['初审授权 / Duty',e['duty']])
        ledger.append(control,['初审意见 / Note',e['note']])
        ledger.append(control,['初审 / SHA-256',e['seal']])
    master = sheet('Vehicles',['编号 / Code','名称 / Vehicle','类型 / Kind','币种 / Currency','日期 / Date','依据 / Reference'])
    for v in data['vehicles']:
        ledger.append(master,[v[k] for k in ('code','name','kind','currency','day','ref')])
    ownership = sheet('Ownership',['持有方 / Holder','目标类别 / Type','目标 / Target','直接比例 / Direct %','目标 ID / Target ID'])
    for e in data['stakes']:
        ledger.append(ownership,[e['owner'],'SPV',e['target'],e['percent']+'%',e['target']])
    numbers = {p['id']:p['number'] for p in report['projects']}
    for a in data['allocations']:
        ledger.append(ownership,[a['vehicle'],'项目 / Project',numbers[a['project']],a['percent']+'%',a['project']])
    src = sheet('Sources',['项目 / Project','项目 ID / Project ID','类型 / Event','日期 / Date','事项 / Reference',
                           '事项 ID / Action ID','版本 / Version','过账序号 / JE seq','金额 CNY / Amount','SHA-256'],'C2')
    heads = ['项目 / Project','载体 / Code','名称 / Name','路径 / Path','权益 / Interest %',*_METRICS.values()]
    views = {'direct':sheet('Direct',heads,'C2'),'ultimate':sheet('LookThrough',heads,'C2')}
    check = sheet('Reconciliation',['项目 / Project','名称 / Project name','估值日 / Mark date',
                                    '指标 / Metric','FH 金额 / FH','直接 / Direct','差额 / Delta',
                                    '穿透 / Ultimate','差额 / Delta','项目 ID / Project ID'],'C2')
    tail = sheet('Rounding',['项目 / Project','层次 / Level','指标 / Metric','载体 / Code','精确权益 / Interest %',
                             '分摊前绝对值 / Abs fen','整数部分 / Floor fen','余数 / Fraction',
                             '补差分 / Signed extra fen','分摊后 / CNY'],'C2')
    bridge = sheet('SPVBridge',['项目 / Project','SPV','路径 / Path','经济权益 / Interest %',
                                '指标 / Metric','穿透汇总 / Roll-up','直接层 / Direct','尾差 / Delta'],'C2')
    for p in report['projects']:
        number = p['number']
        for group in p.get('bridge',[]):
            for key, label in _METRICS.items():
                ledger.append(bridge,[number,group['vehicle'],' → '.join(group['path']),group['percent']+'%',
                                      label,amount(group['amounts'][key]),amount((group['direct'] or {}).get(key)),
                                      amount((group['difference'] or {}).get(key))])
        for s in p['source']:
            ledger.append(src,[number,p['id'],s['type'],s['day'],s['number'],s['id'],s['version'],
                               s['seq'],amount(s['amount']),s['hash']])
        for level, ws in views.items():
            for r in p[level]:
                ledger.append(ws,[number,r['vehicle'],names[r['vehicle']],' → '.join(r['path']),
                                  r['percent']+'%',*money(r['amounts'])])
                for k, n in p['amounts'].items():
                    if n is None:
                        continue
                    q, remainder = divmod(abs(n)*Fraction(r['percent'])/100,1)
                    if remainder:
                        ledger.append(tail,[number,level,_METRICS[k],r['vehicle'],r['percent']+'%',
                                           str(abs(n)),str(q),str(remainder),r['tail'].get(k,0),amount(r['amounts'][k])])
        for k,label in _METRICS.items():
            cells = [number,p['name'],p['valuation'],label,amount(p['amounts'][k])]
            for level in views:
                total = None if p['amounts'][k] is None else sum(r['amounts'][k] for r in p[level])
                cells.extend([amount(total),amount(p[level+'Difference'][k])])
            ledger.append(check,cells+[p['id']])
    combined = sheet('ByVehicle',['编号 / Code','名称 / Ultimate vehicle',*_METRICS.values()],'C2')
    for row in report['totals']:
        ledger.append(combined,[row['vehicle'],names[row['vehicle']],*money(row['amounts'])])
    omitted = sheet('Unassigned',['项目 / Project','未关联 / Unassigned','项目 ID / Project ID',*_METRICS.values()])
    for p in report['unassigned']:
        ledger.append(omitted,[p['number'],p['name'],p['id'],*money(p['amounts'])])

    financial = {'Direct':range(6,15),'LookThrough':range(6,15),'ByVehicle':range(3,12),
                 'Unassigned':range(4,13),'Reconciliation':range(5,10),'Sources':(9,),'Rounding':(10,),'SPVBridge':(6,7,8)}
    fills = [PatternFill('solid',fgColor=color) for color in ('243B34','FFFFFF','F2F6F4')]
    fonts = [Font(name='Microsoft YaHei',size=10,bold=head,color='FFFFFF' if head else '243B34')
             for head in (False,True)]
    for s in book:
        if s!=control:
            s.auto_filter.ref = s.dimensions
        widths = defaultdict(lambda:18)
        for row in s:
            height = 28
            for c in row:
                title = c.row==1
                c.font = fonts[title]
                c.fill = fills[0 if title else 1+c.row%2]
                c.alignment = Alignment(vertical='center',wrap_text=True)
                if not title and c.column in financial.get(s.title,()):
                    c.number_format = money_format
                length = sum(2 if ord(x)>127 else 1 for x in str(c.value or ''))
                width = min(82 if s==control or length==64 else 44,max(18,length+4))
                widths[c.column] = max(width,widths[c.column])
                height = max(height,min(400,18*(1+length//width)+8))
            s.row_dimensions[row[0].row].height = height
        for j,w in widths.items():
            s.column_dimensions[get_column_letter(j)].width = w
    out = BytesIO()
    book.save(out)
    return out.getvalue()
