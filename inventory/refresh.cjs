/* Matching is shared by request generation, live suggestions and export. */
const Finder = (() => {
  'use strict';
  const latin = s => String(s ?? '').replace(/[০-৯]/g, c => '০১২৩৪৫৬৭৮৯'.indexOf(c));
  const clean = s => latin(s).trim().replace(/[\s()-]/g, '');
  const local = s => clean(s).replace(/^\+?88(?=01[68])/, '');
  const valid = n => /^01[68]\d{8}$/.test(n);
  const operator = n => n.startsWith('016') ? 'AIRTEL' : 'ROBI';
  const endpoint = 'https://da-api.robi.com.bd/da-nll/free-msisdn/get-msisdn-list';

  // The selected operator owns the first three digits. The middle must
  // have at least one subscriber digit on each side, even with blank ends.
  function parse(op, start='', middle='', end='') {
    const raw = local(start), mid = clean(middle), tail = clean(end);
    if (!['016','018'].includes(op) || ![raw,mid,tail].every(v => /^\d*$/.test(v))) throw Error('digitsOnly');
    if (/^01[68]/.test(raw) && !raw.startsWith(op)) throw Error('wrongOp');
    if (/^01\d/.test(raw) && !raw.startsWith(op) && raw.length > 8) throw Error('wrongOp');
    const head = raw.startsWith(op) ? raw.slice(3) : raw;
    const left = Math.max(1,head.length);
    const right = 8 - Math.max(1,tail.length) - mid.length;
    if (mid ? left > right : head.length + tail.length > 8) throw Error(mid ? 'midLength' : 'tooLong');
    return {op, head, mid, tail, left, right};
  }
  function matches(value, q) {
    const n = local(value);
    if (!valid(n) || !n.startsWith(q.op + q.head) || !n.endsWith(q.tail)) return false;
    if (!q.mid) return true;
    const pos = n.slice(3).indexOf(q.mid,q.left);
    return pos >= q.left && pos <= q.right;
  }
  // Never conflate a negative availability result with a malformed response.
  function extract(payload, target, q, directOnly=false) {
    if (!payload || (typeof payload.available !== 'boolean' && !Array.isArray(payload.freeMsisdnList))) throw Error('service');
    const rows = new Set();
    if (payload.available === true && matches(target,q)) rows.add(target);
    if (!directOnly && Array.isArray(payload.freeMsisdnList)) {
      for (const entry of payload.freeMsisdnList) {
        const n = local(entry);
        if (n !== target && matches(n,q)) rows.add(n);
      }
    }
    return [...rows];
  }
  async function check(n, signal) {
    if (!valid(n)) throw Error('invalid');
    const stop = new AbortController(), abort = () => stop.abort();
    if (signal.aborted) throw Error('stopped');
    signal.addEventListener('abort',abort,{once:true});
    const timeout = setTimeout(abort,14000);
    try {
      const res = await fetch(endpoint,{
        method:'POST', credentials:'omit', cache:'no-store', signal:stop.signal,
        headers:{'Content-Type':'application/json'},
        body:JSON.stringify({msisdn:'88'+n,brand:operator(n),simCategory:'PREPAID'})
      });
      if (!res.ok) {
        const err=Error(res.status===429?'busy':'service');
        err.temporary=[408,502,503,504].includes(res.status);
        const header=res.headers?.get?.('Retry-After')?.trim();
        if(header){
          const until=/^\d+$/.test(header)?Date.now()+Number(header)*1000:Date.parse(header);
          if(Number.isSafeInteger(until)&&until>Date.now())err.retryAt=until;
        }
        throw err;
      }
      return await res.json();
    } catch(error) {
      if(signal.aborted)throw Error('stopped');
      if(error.name==='AbortError'||error.name==='TypeError')error.temporary=true;
      throw error;
    } finally {
      clearTimeout(timeout);
      signal.removeEventListener('abort',abort);
    }
  }
  function tags(n) {
    const s=n.slice(3), a=[];
    if (/(\d)\1{2}/.test(s)) a.push('repeat');
    if (/(\d)(?!\1)(\d)\1\2/.test(s)) a.push('rhythm');
    if (/(\d)\1(?!\1)(\d)\2/.test(s)) a.push('pair');
    if (/(\d)(?!\1)(\d)\2\1/.test(s)) a.push('mirror');
    for(let i=0;i<=4;i++){
      const part=s.slice(i,i+4);
      if ('0123456789'.includes(part)||'9876543210'.includes(part)){a.push('sequence');break;}
    }
    if (/(\d{3})\1/.test(s)) a.push('trio');
    return a;
  }
  function special(n){
    if(typeof n!=='string'||!valid(n))return null;
    const s=n.slice(3);
    const hits=[];
    function add(id,at,len,priority){
      hits.push({id,from:at+3,to:at+3+len,priority});
    }
    for(let i=0;i<6;i++){
      const rest=s.slice(i);
      const run=rest.match(/^(\d)\1{2,}/);
      if(run)add('repeat',i,run[0].length,run[0].length*10);
      if(rest.length>=6&&rest.slice(0,3)===rest.slice(3,6))add('trio',i,6,52);
      if(rest.length<4)continue;
      const four=rest.slice(0,4),[a,b,c,d]=four;
      if(a!==b&&a===c&&b===d)add('rhythm',i,4,35);
      if(a===b&&b!==c&&c===d)add('pair',i,4,33);
      if((i===0||i===4)&&a!==b&&a===d&&b===c)add('mirror',i,4,31);
      for(let len=rest.length;len>=4;len--){
        const part=rest.slice(0,len);
        if('0123456789'.includes(part)||'9876543210'.includes(part)){
          add('sequence',i,len,8*len+4);break;
        }
      }
    }
    hits.sort((a,b)=>b.priority-a.priority||b.from-a.from);
    if(!hits.length)return null;
    const best=hits[0];
    const twoTriples=/(\d)\1{2}.*(\d)\2{2}/.test(s);
    const tier=best.priority>=44||twoTriples?'premium':best.priority>=35?'gold':'vip';
    return {...best,tier};
  }
  function rank(n) {
    const s = n.slice(3), ids = tags(n);
    const longest = Math.max(...s.match(/(\d)\1*/g).map(x=>x.length));
    const score = Math.min(100, 8*ids.length+({3:17,4:34,5:48,6:55,7:65,8:75}[longest]||0)
      + (ids.includes('trio') ? 30 : 0) + (ids.includes('sequence') ? 12 : 0)
      + (8-new Set(s).size)*3 + (/(\d)\1{2}$/.test(s)?7:0));
    const highlight=special(n);
    return {ids,score,tier:highlight?.tier||'',highlight};
  }
  function* plan(q, seeds=[]) {
    const offsets = q.mid ? Array.from({length:q.right-q.left+1},(_,i)=>i+q.left) : [0];
    const templates = offsets.map(at=>{
      const fixed=Array(8).fill(null);
      for (const [s,start] of [[q.head,0],[q.mid,at],[q.tail,8-q.tail.length]]) {
        [...s].forEach((d,i)=>fixed[start+i]=d);
      }
      return fixed;
    });
    const seen=new Set();
    function* emit(n) {
      if(matches(n,q) && !seen.has(n)) { seen.add(n); yield n; }
    }
    for (const n of seeds) if (matches(n,q)) yield* emit(n);
    // A known series is only a starting point for an operator check.
    const series = [...new Set([...seeds.filter(n=>valid(n)&&n.startsWith(q.op)).map(n=>n.slice(3,5)).slice(0,6),
        ...(q.op==='018'?['04','05','06','07','08','09']:['00','01','02','03','04','05'])])];
    const endings = [ '777777','123456','888888','121212','000000','112233','987654','999999','787878','666666','555555','222222','111111','333333','444444','000786' ];
    const gaps = templates[0].filter(v=>v===null).length;
    const combinations=10**gaps;
    function fill(template,pattern) {
      return q.op+template.map((v,i)=>v??pattern[i]).join('');
    }
    if(gaps===0){yield* emit(fill(templates[0],''));return;}
    // Look near the middle of the subscriber number first.
    if(q.mid && gaps>1){
      const center = Math.ceil((8-q.mid.length)/2);
      const centered = offsets.map((pos,i)=>({pos,t:templates[i]}))
        .sort((a,b)=>Math.abs(a.pos-center)-Math.abs(b.pos-center));
      // Alternate ordinary endings with patterned ones. All candidates,
      // even previous matches, must pass a fresh operator request.
      for (const tail of ['123434','123456']) {
        for(const {t} of centered) yield* emit(fill(t, series[0]+tail));
      }
    }
    // Cycle through different internal offsets. Unrelated operator suggestions
    // never bypass the same positional test, including on continued searches.
    if(gaps>1) for(let j=0;j<endings.length;j++){
      for(const t of templates){
        yield* emit(fill(t,series[j%series.length]+endings[j]));
        if (q.mid || q.tail) yield* emit(fill(t,series[0]+endings[(j+1)%endings.length]));
      }
    }
    for(let k=0;k<combinations;k++){
      const digits=String((k*7919)%combinations).padStart(gaps,'0');
      for(const [i,t] of templates.entries()){
        let cursor=0;
        const rest=t.map(v=>v??digits[cursor++]).join('');
        // Each offset owns only its leftmost match. Keep just the short
        // priority list in memory even when a search runs a long time.
        if(q.mid && rest.indexOf(q.mid,q.left)!==offsets[i])continue;
        const candidate=q.op+rest;
        if(!seen.has(candidate) && matches(candidate,q))yield candidate;
      }
    }
  }
  return {local,clean,valid,operator,parse,matches,extract,check,tags,special,rank,plan};
})();
if(typeof module==='object' && module.exports) module.exports=Finder;

// This code runs in the site and the scheduled inventory job. It never
// considers the network prefix when deciding whether a number is special.
const VipStock=(()=>{
  const maxAge=12*60*60*1000;
  const brands=['018','016'];
  const pattern=Finder.special;
  // Only the eight subscriber digits participate. The two centre digits
  // are independent, including a leading zero.
  const isDouble=n=>typeof n==='string'&&/^018(\d)\1\1\d{2}(\d)\2\2$/.test(n);
  const priority=['67','79'];
  const others=Array.from({length:100},(_,i)=>String(i).padStart(2,'0')).filter(p=>!priority.includes(p));
  const cycle=others.length*200;
  function doubleAt(cursor){
    const slot=cursor%4,group=Math.floor(cursor/4);
    const offset=group*2+slot-2;
    const ends=slot<2?priority[slot]:others[(offset*37+58)%others.length];
    const i=slot<2?group:Math.floor(offset/others.length);
    const middle=String((32+77*i)%100).padStart(2,'0');
    return '018'+ends[0].repeat(3)+middle+ends[1].repeat(3);
  }
  function* doubles(left='',middle='',right=''){
    if(![left,right].every(v=>/^$|^(\d)\1\1$/.test(v))||!/^\d{0,2}$/.test(middle))return;
    const seen=new Set();
    for(let i=0;i<cycle;i++){
      const n=doubleAt(i);
      if((!left||n.startsWith('018'+left))&&(!right||n.endsWith(right))&&
          n.slice(6,8).startsWith(middle)&&!seen.has(n)){
        seen.add(n);yield n;
      }
    }
  }
  function validRow(r,now=Date.now()){
    return !!(r&&pattern(r.n)&&Number.isSafeInteger(r.at)&&r.at>0&&r.at<=now+60000&&now-r.at<maxAge);
  }
  function decode(feed,now=Date.now()){
    if(feed?.schema!==1||!Number.isSafeInteger(feed.checkedAt)||feed.checkedAt<=0||
      feed.checkedAt>now+60000||!Number.isSafeInteger(feed.checked)||feed.checked<1||
      !Array.isArray(feed.rows)||feed.rows.length>256)throw Error('invalid stock');
    const rows=new Map();
    for(const r of feed.rows){
      if(!validRow(r,now)||r.at>feed.checkedAt||rows.get(r.n)?.at>=r.at)continue;
      const added=Number.isSafeInteger(r.added)&&r.added>0&&r.added<=r.at?r.added:0;
      rows.set(r.n,{n:r.n,at:r.at,added});
    }
    const cursor=Number.isSafeInteger(feed.cursor)&&feed.cursor>=0&&feed.cursor<cycle?feed.cursor:0;
    const doubleChecks=Number.isInteger(feed.doubleChecks)&&feed.doubleChecks>=0&&feed.doubleChecks<=feed.checked?feed.doubleChecks:0;
    const started=Number.isSafeInteger(feed.started)&&feed.started>0&&feed.started<=feed.checkedAt?feed.started:feed.checkedAt;
    return {rows,checkedAt:feed.checkedAt,checked:feed.checked,partial:feed.partial===true,cursor,doubleChecks,started};
  }
  function confirm(n,payload){
    if(!pattern(n)||typeof payload?.available!=='boolean')throw Error('service');
    if(payload.msisdn!=null&&Finder.local(payload.msisdn)!==n)throw Error('service');
    return payload.available;
  }
  function prefixes(value,op='both'){
    const n=Finder.local(value);
    if(!/^\d{0,11}$/.test(n))throw Error('digitsOnly');
    if(/^01[68]/.test(n))return [n];
    if(n.length>8)throw Error('wrongOp');
    return (op==='both'?brands:[op]).map(code=>code+n);
  }
  function expand(value,op){
    const lines=value.split(/[\n\r,;|]+/).filter(v=>v.trim());
    let filled=false;
    const masks=lines.flatMap(v=>{
      const n=Finder.local(v);
      if(!/^\d{1,10}$/.test(n))return [v];
      if(n.length>8&&!/^01[68]/.test(n))return [v];
      filled=true;
      return prefixes(n,op).map(p=>p.padEnd(11,'X'));
    });
    return {filled,text:masks.join('\n')};
  }
  // A coprime stride covers all completions of the exact prefix once.
  // Short prefixes begin with likely motifs to avoid a run of plain numbers.
  function* tailored(head,tier,seed){
    const gaps=11-head.length,count=10**gaps,first=new Set();
    if(gaps>=5){
      for(let k=0;k<8;k++){
        const i=(seed+k*13)%10000,d=String(i%10),e=String((i+3)%10);
        const ending=tier==='vip'?d.repeat(3):tier==='gold'?[d.repeat(4),d+e+d+e,'1234','9876'][i%4]:
          (gaps>=6&&k%2===0?d.repeat(3)+e.repeat(3):[d.repeat(5),'12345','54321'][i%3]);
        let filler=String((i*37)%100000).padStart(5,'0');
        if(head.length===3)filler=(head==='018'?'0'+(4+i%6):'0'+i%6)+filler.slice(-3);
        const n=head+filler.slice(0,gaps-ending.length)+ending;
        if(!first.has(n)&&pattern(n)?.tier===tier){first.add(n);yield n}
      }
    }
    for(let i=0;i<count;i++){
      const n=head+(gaps?String((seed+i*7919)%count).padStart(gaps,'0'):'');
      if(!first.has(n)&&pattern(n)?.tier===tier)yield n;
    }
  }
  function focused(heads,tier,seed){
    const sources=heads.map(h=>tailored(h,tier,seed)),seen=new Set(),pool=new Set();
    let i=0;
    function next(){
      if(pool.size&&seen.size%3!==0){
        const n=pool.values().next().value;pool.delete(n);seen.add(n);return {value:n,done:false};
      }
      while(sources.length){
        i%=sources.length;
        const r=sources[i].next();
        if(r.done){sources.splice(i,1);continue}
        i++;
        if(seen.has(r.value))continue;
        pool.delete(r.value);seen.add(r.value);return r;
      }
      return {done:true};
    }
    function offer(json){
      if(!Array.isArray(json.freeMsisdnList))return;
      for(const v of json.freeMsisdnList.slice(0,250)){
        const n=Finder.local(v);
        if(pool.size<40&&!seen.has(n)&&heads.some(h=>n.startsWith(h))&&pattern(n)?.tier===tier)pool.add(n);
      }
    }
    return {next,offer};
  }
  // Switch prefixes, endings and pattern families each run. Operator
  // alternatives enter the queue as candidates only, never as positive rows.
  function candidate(op,seed,index){
    const value=(Math.abs(seed)+index*167)%1000000;
    const d=String(value%9+1),h=String(Math.floor(value/10)%9+1);
    const pair=String(Math.floor(value/17)%100).padStart(2,'0');
    const prefix=(op==='018'?['04','05','06','07','08','09']:['00','01','02','03','04','05'])[value%6];
    const s=String((value*73)%1000).padStart(3,'0');
    const four=['1212','1234','1122','7777','9090','8888','4567','8899','3333','9999'][value%10];
    switch(index%7){
      case 0: return op+prefix+s+d.repeat(3);
      case 1: return op+h.repeat(3)+pair+'666';
      case 2: return op+prefix+pair+four;
      case 3: return op+prefix+'777'+s;
      case 4: return op+'777'+pair+d.repeat(3);
      case 5: return op+prefix+(Number(pair)%2===0?s+s:d.repeat(3)+h.repeat(3));
      default:return op+prefix+pair+h.repeat(4);
    }
  }
  function plan(ops,seed,known=[]){
    const seen=new Set(),groups=ops.map(op=>({op,i:0,turn:0,queue:[],saved:known.filter(n=>pattern(n)&&n.startsWith(op))}));
    let index=0;
    function next(){
      const g=groups[index++%groups.length];
      g.turn++;
      let n;
      while(g.saved.length&&!n){
        const v=g.saved.shift();if(!seen.has(v))n=v;
      }
      if(!n&&g.turn%3!==1){
        while(g.queue.length&&!n){const v=g.queue.shift();if(!seen.has(v))n=v}
      }
      if(!n)do{n=candidate(g.op,seed,g.i++)}while(seen.has(n));
      seen.add(n);
      return n;
    }
    function offer(n,json){
      const g=groups.find(g=>n.startsWith(g.op));
      if(!g||!Array.isArray(json.freeMsisdnList))return;
      const suggestions=json.freeMsisdnList.slice(0,250).map(Finder.local).filter(v=>v.startsWith(g.op)&&!seen.has(v)&&pattern(v));
      g.queue=[...new Set([...g.queue,...suggestions])].sort((a,b)=>Finder.rank(b).score-Finder.rank(a).score).slice(0,50);
    }
    return {next,offer};
  }
  // Earlier positives keep their original timestamp until rechecked.
  // Reserve some checks for discovery even when many numbers are listed.
  function rotation(previous,seed){
    const confirmed=new Map(previous?.rows||[]),seen=new Set();
    let cursor=previous?.cursor||0,pending=null,doubleChecks=0;
    const queue=brands.flatMap(op=>[...confirmed.values()].filter(r=>r.n.startsWith(op))
       .sort((a,b)=>a.at-b.at).slice(0,6).map(r=>r.n));
    const stream=plan(brands,seed,queue);
    function next(dedicated=false){
      let n;
      if(dedicated){
        let pos=cursor;
        do{n=doubleAt(pos);pos=(pos+1)%cycle}while(seen.has(n));
        pending={n,pos};
      }else do{n=stream.next()}while(seen.has(n));
      seen.add(n);return n;
    }
    function record(n,response,at){
      if(confirm(n,response))confirmed.set(n,{n,at,added:confirmed.get(n)?.added??at});
      else confirmed.delete(n);
      if(isDouble(n))doubleChecks++;
      if(pending?.n===n){cursor=pending.pos;pending=null}
      stream.offer(n,response);
    }
    const rows=now=>[...confirmed.values()].filter(r=>validRow(r,now)).sort((a,b)=>b.at-a.at)
      .slice(0,256).map(r=>({...r,tier:pattern(r.n).tier}));
    return {next,record,rows,get cursor(){return cursor},get doubleChecks(){return doubleChecks}};
  }
  return {pattern,validRow,decode,confirm,plan,rotation,maxAge,brands,prefixes,expand,focused,isDouble,doubleAt,doubles};
})();
if(typeof module==='object'&&module.exports)module.exports=VipStock;

// Only the scheduled public inventory is written to the data branch.
// The browser's searches, saved numbers and history are never uploaded.
const branch='vip-inventory';
const repo='robinwebc/nsedo-vip';
const api='https://api.github.com/repos/'+repo+'/contents/stock.json';
const quota=24;
const freshFor=50*60*1000;
const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function inventory(method,body){
  const res=await fetch(api+(method==='GET'?'?ref='+branch:''),{
    method,redirect:'error',signal:AbortSignal.timeout(15000),
    headers:{Accept:'application/vnd.github+json',Authorization:'Bearer '+process.env.GH_TOKEN,'Content-Type':'application/json'},
    body:body?JSON.stringify(body):undefined
  });
  if(method==='GET'&&res.status===404)return null;
  if(!res.ok)throw Error('Inventory '+method+' failed '+res.status);
  return res.json();
}
async function refresh(){
  if(process.env.GITHUB_REPOSITORY!==repo||!process.env.GH_TOKEN)throw Error('Incorrect runner context');
  const old=await inventory('GET');
  const last=old?JSON.parse(Buffer.from(old.content,'base64').toString()):null;
  const previous=last?VipStock.decode(last):null;
  const start=Date.now(),seed=Math.floor(start/60000);
  if(Number.isSafeInteger(last?.resumeAt)&&last.resumeAt>start){
    console.log('Waiting for the operator retry window. No requests sent.');return;
  }
  // Allow the next scheduled tick to cover a missed run without duplicating
  // checks when two delayed ticks arrive close together.
  if(process.env.GITHUB_EVENT_NAME==='schedule'&&previous&&!previous.partial&&start-previous.checkedAt<freshFor){
    console.log('Recent complete inventory found. No checks needed.');return;
  }
  const plan=VipStock.rotation(previous,seed);
  let checked=0,offered=0,checkedAt=0,lastRequest=0,resumeAt=0;
  const signal=new AbortController().signal;
  for(let i=0;i<quota&&Date.now()-start<255000;i++){
    if(i)await wait(Math.max(0,3500-(Date.now()-lastRequest)));
    // Preserve eight new double triples per full cycle at a gentler pace.
    const n=plan.next(i%3===0);
    try{
      lastRequest=Date.now();
      const response=await Finder.check(n,signal),at=Date.now();
      plan.record(n,response,at);
      checkedAt=at;
      checked++;
      offered+=Array.isArray(response.freeMsisdnList)?response.freeMsisdnList.length:0;
    }catch(err){
      const cause=err.message==='busy'?'operator rate limit':err.temporary?'temporary connection or service issue':'unconfirmed response';
      console.warn('::warning::Stopped at check '+(i+1)+' because of '+cause);
      if(Number.isSafeInteger(err.retryAt)&&err.retryAt>Date.now())resumeAt=err.retryAt;
      if(!checked&&previous&&resumeAt){
        await inventory('PUT',{message:'Respect operator retry window',branch,sha:old.sha,content:Buffer.from(JSON.stringify({...last,resumeAt})+'\n').toString('base64')});
        return;
      }
      if(!checked)throw err;
      break;
    }
  }
  if(!checked)throw Error('No checks completed');
  const rows=plan.rows(checkedAt),partial=checked<quota;
  if(partial)console.warn('::warning::Partial inventory. Publishing completed checks only.');
  const feed={schema:1,started:start,checkedAt,checked,doubleChecks:plan.doubleChecks,cursor:plan.cursor,partial,rows};
  if(resumeAt)feed.resumeAt=resumeAt;
  const saved=await inventory('PUT',{message:'Refresh confirmed prepaid VIP inventory',branch,sha:old?.sha,content:Buffer.from(JSON.stringify(feed)+'\n').toString('base64')});
  const check=await inventory('GET');
  if(!check||check.sha!==saved.content.sha)throw Error('Inventory readback failed');
  console.log('Inventory verified.',{checked,offered,displayed:rows.length,partial});
  console.log('Double-triple checks:',plan.doubleChecks,'Saved:',rows.filter(r=>VipStock.isDouble(r.n)).length,'New across all categories:',rows.filter(r=>r.added>=start).length);
}
refresh().catch(err=>{console.error('Could not verify the inventory update.',err.message);process.exitCode=1});
