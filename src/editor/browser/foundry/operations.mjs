export const version = 1;
export const operations = ['inspect','read','fill','click','search','navigate'];
export const commonOperations = ['capabilities','tabs',...operations];
const pageSize=80;
export function capabilities(adapter,mode,extra=[]) {
  return {version,adapter,mode,operations:[...commonOperations,...extra],tabPageSize:pageSize,
    domainFilter:adapter==='extension' && mode==='all'};
}
const field=(v,max)=>typeof v==='string' && v.length>0 && v.length<=max;
const sleep=ms=>new Promise(resolve=>setTimeout(resolve, ms));

export function tabPage(tabs,offset=0,summary=x=>x){
  if(!Number.isSafeInteger(offset)||offset<0)return {error:'invalid-offset'};
  const end=offset+pageSize;
  return {total:tabs.length,tabs:tabs.slice(offset,end).map(summary),...(end<tabs.length && {nextOffset:end})};
}

// Only pass the fields used by a known operation across the page boundary.
export async function execute(command, run, allowed, pause = sleep) {
  const {op, selector, text, limit=5, documentKey, button, results, timeout=4000}=command;
  if (!operations.includes(op)) return {error:'unsupported'};
  if (!Number.isInteger(limit) || limit<(op==='inspect'?0:1) || limit>20 ||
      (op!=='inspect' && !field(documentKey,96)) ||
      (!['navigate','inspect'].includes(op) && !field(selector,512)) ||
      (['navigate','fill','search'].includes(op) && !field(text,2048)) ||
      (op==='search' && (!field(button,512) || !field(results,512) ||
       !Number.isInteger(timeout) || timeout<100 || timeout>8000))) return {error:'invalid-arguments'};
  async function step(data) {
    if (!allowed()) return {error:'denied'};
    const out=await run({...data,documentKey});
    return allowed() ? out : {error:'denied'};
  }
  if(op==='inspect') return step({op:'identify',preview:true,limit});
  if(op!=='search') return step({op,selector,text,limit});
  const collect=()=>step({op:'read',selector:results,limit});
  const before=await collect();
  if(before.error) return before;
  const fill=await step({op:'fill',selector,text});
  if(!fill.filled) return fill.error ? fill : {error:'fill-failed'};
  const click=await step({op:'click',selector:button});
  if(!click.dispatched) return click;
  // Observe only. Never retry the click if delivery or confirmation is uncertain.
  const previous=JSON.stringify(before.items), until=Date.now()+timeout;
  for(let delay=40;;delay=Math.min(400,delay*2)){
    const now=await collect();
    if(now.error) return {...now,dispatched:true};
    if(now.items.length && JSON.stringify(now.items)!==previous) return now;
    const left=until-Date.now();
    if(left<=0) return {error:'unconfirmed',dispatched:true};
    await pause(Math.min(left,delay));
  }
}
