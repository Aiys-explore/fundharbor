/* SPDX-License-Identifier: AGPL-3.0-only
 * Two fictional exercises. The interactive pages do not read or write a real book.
 * All Keel outputs use integer cents. Quay changes are in whole yuan.
 */
(function (root) {
  "use strict";
  function keel(saleCNY) {
    if (!Number.isSafeInteger(saleCNY) || saleCNY < 1 || saleCNY > 3000000)
      throw new RangeError("Whole CNY from 1 to 3,000,000 required");
    const tier = (from,to,rate) => Math.floor((Math.max(0,Math.min(saleCNY,to)-from)*60*rate+50)/100);
    const driftBandCents = [tier(1000000,1500000,10),tier(1500000,2000000,20),tier(2000000,3000000,30)];
    const drift = driftBandCents.reduce((a,b)=>a+b,0);
    const pineCents = Math.floor((Math.max(0,saleCNY-1000000)*30*15+50)/100);
    const carryCents=drift+pineCents;
    return {saleCNY,driftBandCents,pineCents,carryCents,netCents:(saleCNY+400000)*100-carryCents,
      dueCents:[saleCNY*60-drift,saleCNY*30-pineCents,saleCNY*10+carryCents], remainingCents:40000000};
  }
  function quay(externalPct) {
    if (![0,25,50,75,100].includes(externalPct)) throw new RangeError("Choose an included scenario");
    return {externalPct,profit:2920000+1000*externalPct,ownerProfit:1940000+600*externalPct,
      nciProfit:980000+400*externalPct,unrealized:330000-1000*externalPct};
  }
  if (typeof module !== "undefined" && module.exports) module.exports={keel,quay};
  else root.workedExamples={keel,quay};
})(globalThis);
