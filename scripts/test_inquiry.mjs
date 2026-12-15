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
{ // Turnstile
  const realFetch=globalThis.fetch; const mode={v:'ok'};
  globalThis.fetch=async(u,o)=>{ if(String(u).includes('siteverify')){ if(mode.v==='down') throw new Error('net'); if(mode.v==='500') return new Response('x',{status:500}); return new Response(JSON.stringify({success:mode.v==='ok'}),{status:200}); } return realFetch(u,o); };
  t=mkEnv(); t.env.TURNSTILE_SECRET='s'; r=await post(t.env,{...good,'cf-turnstile-response':'tok'}); assert.equal(r.status,200); assert.equal(t.sent.length,2); assert.equal(t.rows[0].status,'sent');
  t=mkEnv(); t.env.TURNSTILE_SECRET='s'; r=await post(t.env,good); assert.equal(r.status,403); assert.equal(t.rows.length,0); assert.equal(t.sent.length,0); // no token
  mode.v='bad'; t=mkEnv(); t.env.TURNSTILE_SECRET='s'; r=await post(t.env,{...good,'cf-turnstile-response':'tok'}); assert.equal(r.status,403); assert.equal(t.rows.length,0); // bot
  t=mkEnv(); t.env.TURNSTILE_SECRET='s'; r=await post(t.env,{...good,email:'nope'}); assert.equal(r.status,400); // invalid still 400 (monitor)
  mode.v='down'; t=mkEnv(); t.env.TURNSTILE_SECRET='s'; r=await post(t.env,{...good,'cf-turnstile-response':'tok'}); assert.equal(r.status,200); assert.equal(t.sent.length,2); assert.match(t.rows[0].status,/unverified/); // Cloudflare down: customer not lost
  mode.v='500'; t=mkEnv(); t.env.TURNSTILE_SECRET='s'; r=await post(t.env,{...good,'cf-turnstile-response':'tok'}); assert.equal(r.status,200); assert.match(t.rows[0].status,/unverified/);
  globalThis.fetch=realFetch;
}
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
// temporary failure is retried once; a recipient/plan refusal is not
{ let n=0; const t3=mkEnv(); t3.env.EMAIL.send=async(m)=>{ n++; if(n===1){const e=new Error('t'); e.code='E_INTERNAL'; throw e;} t3.sent.push(m); };
  t3.env.INQUIRY_TO='a.rosales@metodas.co'; const r3=await post(t3.env,good); assert.equal(r3.status,200); assert.equal(n,2); assert.equal(t3.rows[0].status,'sent');
  let m=0; const t4=mkEnv(); t4.env.INQUIRY_TO='hello@tableandco.co'; t4.env.EMAIL.send=async()=>{ m++; const e=new Error('r'); e.code='E_RECIPIENT_PLAN_RESTRICTED'; throw e; };
  const r4=await post(t4.env,good); assert.equal(r4.status,502); assert.equal(m,1); assert.match(t4.rows[0].status,/E_RECIPIENT_PLAN_RESTRICTED/); }
// health: fresh check + nothing unsent -> 200; stale check or unsent -> 503; never shows an email address
{ const mkH=(last,n)=>({ DB:{ prepare:(sql)=>({ first:async()=>sql.includes('FROM checks')?last:null, bind:()=>({ first:async()=>({n}) }) }) } });
  let r5=await worker.fetch(new Request('https://x.co/api/form-status'),mkH({ran_at:new Date().toISOString(),result:'nothing to alert'},0)); assert.equal(r5.status,200); assert.equal((await r5.json()).ok,true);
  r5=await worker.fetch(new Request('https://x.co/api/form-status'),mkH({ran_at:new Date().toISOString(),result:'nothing to alert'},1)); assert.equal(r5.status,503);
  r5=await worker.fetch(new Request('https://x.co/api/form-status'),mkH({ran_at:new Date(Date.now()-3*3600e3).toISOString(),result:'nothing to alert'},0)); assert.equal(r5.status,503);
  r5=await worker.fetch(new Request('https://x.co/api/form-status'),mkH({ran_at:new Date().toISOString(),result:'1 inquiry(ies), alert sent 0/1 · hello@tableandco.co: X'},0)); const j5=await r5.json(); assert.equal(r5.status,503); assert(!JSON.stringify(j5).includes('hello@tableandco.co'));
  r5=await worker.fetch(new Request('https://x.co/api/form-status'),mkH(null,0)); assert.equal(r5.status,503); }
// blocked name: fake ok, nothing stored, nothing sent
t=mkEnv(); r=await post(t.env,{...good,name:'RobertNow'}); assert.equal(r.status,200); assert.equal((await r.json()).ok,true); assert.equal(t.rows.length,0); assert.equal(t.sent.length,0);
t=mkEnv(); r=await post(t.env,{...good,name:'Anna Robert'}); assert.equal(t.rows.length,1); // normal Robert is not blocked
console.log('ALL TESTS PASS');
