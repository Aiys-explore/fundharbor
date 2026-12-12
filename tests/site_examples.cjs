const {strict:assert}=require('node:assert');
const {keel,quay}=require('../docs/figures.js');
for(const r of require('../examples/keel.json')) assert.deepEqual(keel(r.saleCNY),r);
for(const r of require('../examples/quay.json')) assert.deepEqual(quay(r.externalPct),r);
for(const bad of [0,-1,3000001,2.5,'1',null,NaN,Infinity]) assert.throws(()=>keel(bad),RangeError);
for(const bad of [1,-25,125,2.5,'0',null,NaN,Infinity]) assert.throws(()=>quay(bad),RangeError);
for(let n=1;n<=3000000;n+=193){
 const v=keel(n);
 assert(v.dueCents.every(Number.isSafeInteger));
 assert.equal(v.dueCents.reduce((a,b)=>a+b),n*100);
 assert.equal(v.carryCents+v.netCents,n*100+40000000);
}
console.log('PASS | 14 Keel + 5 Quay engine fixtures, input guards and allocation conservation');
