import worker, { parseInquiry, dailyCheck } from '../worker.js';
import assert from 'node:assert/strict';
function mkEnv({dbFail=false, mailFail=false, failTo=null}={}) {
  const rows=[], sent=[];
  const env = {
    INQUIRY_TO:'hello@tableandco.co,a.rosales@metodas.co', INQUIRY_FROM:'forms@mail.tableandco.co',
    ASSETS:{fetch:async()=>new Response('asset')},
    DB:{ exec:async()=>{ if(dbFail) throw new Error('db down'); },
      prepare:(sql)=>({ bind:(...a)=>({ run:async()=>{ if(dbFail) throw new Error('db down');
        if(sql.startsWith('INSERT')){ rows.push({id:rows.length+1,args:a,status:'pending'}); return {meta:{last_row_id:rows.length}}; }
        if(sql.startsWith('UPDATE')){ rows.find(r=>r.id===a[1]).status=a[0]; return {}; } } }) }) },
    EMAIL:{ send: async(m)=>{ if(mailFail||(failTo&&m.to.includes(failTo))){const e=new Error('x'); e.code='E_DELIVERY_FAILED'; throw e;} sent.push(m); return {messageId:'m1'}; } },
  };
  return {env,rows,sent};
}
const post=(env,body,ct='application/json')=>worker.fetch(new Request('https://x.co/api/inquiry',{method:'POST',headers:{'content-type':ct},body:typeof body==='string'?body:JSON.stringify(body)}),env);
const good={name:'Ana <b>Test</b>',email:'ana@example.com',event_date:'2027-05-01',guests:'40',occasion:'Dinner party',message:'Hello & welcome',_honey:''};
let t;
t=mkEnv(); let r=await post(t.env,good); assert.equal(r.status,200); assert.equal((await r.json()).ok,true);
assert.equal(t.rows.length,1); assert.equal(t.rows[0].status,'sent'); assert.equal(t.sent.length,2);
assert.deepEqual(t.sent.map(m=>m.to[0]).sort(),['a.rosales@metodas.co','hello@tableandco.co']);
assert.equal(t.sent[0].replyTo.email,'ana@example.com'); assert(t.sent[0].html.includes('&lt;b&gt;Test')); assert(!t.sent[0].html.includes('<b>Test'));
t=mkEnv({mailFail:true}); r=await post(t.env,good); assert.equal(r.status,502); assert.match(t.rows[0].status,/^FAILED · /); // saved in DB, visitor told to email us (never silent)
t=mkEnv({failTo:'hello@tableandco.co'}); r=await post(t.env,good); assert.equal(r.status,200); assert.equal(t.sent.length,1); assert.equal(t.sent[0].to[0],'a.rosales@metodas.co'); assert.match(t.rows[0].status,/PARTIAL 1\/2/); // one refused, other still gets it
t=mkEnv({dbFail:true}); r=await post(t.env,good); assert.equal(r.status,200); assert.equal(t.sent.length,2); // emailed, db down
t=mkEnv({dbFail:true,mailFail:true}); r=await post(t.env,good); assert.equal(r.status,502); assert.equal((await r.json()).ok,false); // honest error
t=mkEnv(); r=await post(t.env,{...good,email:'nope'}); assert.equal(r.status,400); assert.equal(t.rows.length,0);
t=mkEnv(); r=await post(t.env,{...good,_honey:'spam'}); assert.equal(r.status,200); assert.equal(t.rows.length,0); assert.equal(t.sent.length,0);
t=mkEnv(); r=await post(t.env,'x'.repeat(30000)); assert.equal(r.status,413);
t=mkEnv(); r=await post(t.env,'not json'); assert.equal(r.status,400);
t=mkEnv(); r=await worker.fetch(new Request('https://x.co/api/inquiry'),t.env); assert.equal(r.status,405);
t=mkEnv(); r=await worker.fetch(new Request('https://x.co/'),t.env); assert.equal(await r.text(),'asset');
// hourly check: alerts only when something was not fully emailed, marks it alerted, always logs a run
{
  const sent=[], updates=[], checks=[];
  const mk=(rows)=>({ INQUIRY_TO:'hello@tableandco.co,a.rosales@metodas.co', INQUIRY_ALERT:'a.rosales@metodas.co', INQUIRY_FROM:'forms@mail.tableandco.co',
    DB:{ exec:async()=>{}, prepare:(sql)=>({ bind:(...a)=>({ all:async()=>({results:rows}), run:async()=>{ if(sql.startsWith('UPDATE')) updates.push(a); if(sql.startsWith('INSERT INTO checks')) checks.push(a); return {}; } }) }) },
    EMAIL:{ send:async(m)=>{ sent.push(m); } } });
  assert.equal(await dailyCheck(mk([])),0); assert.equal(sent.length,0); assert.equal(checks.length,1); assert.equal(checks[0][1],'nothing to alert');
  assert.equal(await dailyCheck(mk([{id:7,created_at:'2026-12-08T10:00:00Z',name:'Ann',email:'a@b.co',event_date:'2027-05-01',guests:'40',occasion:'',message:'hi',email_status:'FAILED'}])),1);
  assert.equal(sent.length,1); assert.deepEqual(sent[0].to,['a.rosales@metodas.co']); assert.match(sent[0].text,/Ann/);
  assert.equal(updates[0][1],7); assert.match(updates[0][0],/^alerted \(FAILED\)/); assert.match(checks[1][1],/alert sent 1\/1/);
}
// the exact error of a refused address is kept in the status
{ const t2=mkEnv({failTo:'hello@tableandco.co'}); await post(t2.env,good); assert.match(t2.rows[0].status,/PARTIAL 1\/2 · hello@tableandco.co: E_DELIVERY_FAILED/); }
console.log('ALL TESTS PASS');
