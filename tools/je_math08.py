"""FundHarbor 0.8.0 · 0092 投资成本及制证顺序。对 desk 和解压后的 replay 各调用一次 apply。"""

# 两个程序共用以下原文。仅替换指定片段，保留汇兑、费用、估值转回和原有顺序。
PATCHES = (
    (
        """        const share=size===p.qty?1:size/p.qty;
        costOutC=round(p.costC*share);costOutU=round(p.costU*share);""",
        """        // FH-JE-MATH08: qty() and units() already enforce 8 decimal places.
        // Parse the decimal spelling, including 1e-8. Scaling a Number first can lose units.
        const scaled=q=>{
          const [digits,exp='0']=String(q).split('e');
          const [whole,fraction='']=digits.split('.');
          return BigInt(whole+fraction)*10n**BigInt(8+Number(exp)-fraction.length);
        };
        const sold=scaled(size), held=scaled(p.qty);
        const allocate=cost=>Number((2n*BigInt(cost)*sold+held)/(2n*held));
        costOutC=allocate(p.costC);costOutU=allocate(p.costU);
        const share=size===p.qty?1:size/p.qty; // Legacy valuation adjustment only.""",
    ),
    (
        """    const awaiting=new Set(), unpostedBasis=new Set(), activeAssets=new Set(result.rows.filter(r=>inRange(r.event.date)).map(r=>r.event.asset));""",
        """    const awaiting=new Set(), unpostedBasis=new Set(), activeAssets=new Set(result.rows.filter(r=>inRange(r.event.date)).map(r=>r.event.asset));
    const missingTrade=new Map();""",
    ),
    (
        """      if(row.status==='ready'&&inRange(e.date)&&!saved.has(e.key)&&goldenReady(e,config)){""",
        """      // The replay is sorted by trade date and execution order, even for one-day generation.
      if(e.kind==='SELL'&&row.status==='ready'&&inRange(e.date)&&!saved.has(e.key)&&missingTrade.has(e.asset)){
        const prior=missingTrade.get(e.asset);
        issues.push({event:e,reason:'前序'+(prior.kind==='BUY'?'买入':'卖出')+'未制证，无法结转成本。请先生成 '+prior.date+' 的凭证（'+prior.key+'）。'});
        continue;
      }
      if(row.status==='ready'&&inRange(e.date)&&!saved.has(e.key)&&goldenReady(e,config)){""",
    ),
    (
        """      if((['BUY','SELL'].includes(e.kind)||e.kind==='MARK'&&row.effect?.lines.length)&&
         g.JEInvestmentEngine.activePolicy(book,e.date)&&!e.ignored&&!saved.has(e.key)&&ready.at(-1)?.key!==e.key)
        unpostedBasis.add(e.asset);""",
        """      if((['BUY','SELL'].includes(e.kind)||e.kind==='MARK'&&row.effect?.lines.length)&&
         g.JEInvestmentEngine.activePolicy(book,e.date)&&!e.ignored&&!saved.has(e.key)&&ready.at(-1)?.key!==e.key)
        unpostedBasis.add(e.asset);
      // Opening balances and historical reference trades carry cost without current journals.
      if((e.kind==='BUY'||e.kind==='SELL')&&row.effect?.lines.length&&!saved.has(e.key)&&
         ready.at(-1)?.key!==e.key&&!missingTrade.has(e.asset)&&
         !(book.operating_start&&e.date<book.operating_start)&&
         !(config.anchorStart&&e.date>=config.anchorStart&&e.date<=config.anchorDate))
        missingTrade.set(e.asset,e);""",
    ),
)


def apply(source: str) -> str:
    """只接收一份未打补丁的 0092 JS。定位失败或重复接入时中止生成。"""
    if 'FH-JE-MATH08' in source:
        raise ValueError('FH-JE-MATH08 已应用，不能重复接入')
    for index, (before, after) in enumerate(PATCHES, 1):
        count = source.count(before)
        if count != 1 or after in source:
            raise ValueError(f'FH-JE-MATH08 第 {index} 段基线不符，原文命中 {count} 次')
        source = source.replace(before, after, 1)
    return source
