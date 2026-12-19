// One self-contained function. WebExtensions serialise func without its closure.
// The WebView2 adapter embeds this exact source, never script supplied by a caller.
export function pageOperation(command) {
  const { op, selector, text, limit, documentKey } = command;
  if (!/^https?:$/.test(location.protocol)) return { error: 'restricted' };
  if (command.expectedUrl && command.expectedUrl !== location.href) return {error:'stale-document'};
  if (command.origin && command.origin !== location.origin) return {error:'restricted'};
  const key = '__bfDocumentV1';
  if (!globalThis[key]) {
    // Same-document history changes can replace a site's content without a load event.
    let url, identity;
    Object.defineProperty(globalThis,key,{get(){
      if (url!==location.href) {
        url=location.href;
        identity=Array.from(crypto.getRandomValues(new Uint32Array(4))).join('-');
      }
      return identity;
    }});
  }
  const current = globalThis[key];
  if (op === 'identify' && !command.preview) return { documentKey:current };
  if (op !== 'identify' && documentKey !== current) return { error:'stale-document' };
  if (op === 'navigate') {
    let url;
    try { url = new URL(text); } catch { return { error:'bad-url' }; }
    if (!/^https?:$/.test(url.protocol) || url.username || url.password) return { error:'bad-url' };
    location.assign(url.href);
    return { requested:true };
  }
  // Stop at the requested limit. Never serialise markup, form values or page scripts.
  const label = node => {
    const parts = [];
    let left = 240;
    const walker = document.createTreeWalker(node, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
      acceptNode(n) {
        if (n.nodeType === 3) return NodeFilter.FILTER_ACCEPT;
        return n.matches('script,style,template,textarea,input,[hidden],[aria-hidden=true],[contenteditable]')
          ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_SKIP;
      }
    });
    for (let n, count=0; left && count<128 && (n=walker.nextNode()); count++) {
      const chunk = n.data.slice(0, left).replace(/\s+/g,' ').trim();
      if (chunk) { parts.push(chunk); left-=chunk.length; }
    }
    return parts.join(' ').slice(0,240);
  };
  try {
    if (op === 'read' || op === 'identify') {
      const preview=op==='identify';
      const identity=preview && {documentKey:current,site:location.origin,title:document.title.slice(0,100)};
      if(preview && limit===0)return identity;
      const match=preview?'button,a[href],input,textarea,select,[role=button]':selector;
      const items=[];
      const walker=document.createTreeWalker(document.documentElement, NodeFilter.SHOW_ELEMENT);
      for (let n; items.length<limit && (n=walker.nextNode());) {
        if (!n.matches(match) || n.closest('script,style,template,[hidden],[aria-hidden=true],[contenteditable],input[type=password],input[type=hidden]')) continue;
        const name=n.getAttribute('aria-label')?.slice(0,240) || (n.localName!=='textarea' && label(n)) || n.getAttribute('placeholder')?.slice(0,120) || n.localName;
        if (!preview) items.push(name);
        else items.push({tag:n.localName,label:name.slice(0,80),selector:n.id && n.id.length<=80?'#'+CSS.escape(n.id):undefined});
      }
      return preview ? {...identity,controls:items} : { items };
    }
    const matches=document.querySelectorAll(selector);
    const node=matches[0];
    if (!node) return {error:'no-match'};
    if (matches.length !== 1) return {error:'ambiguous'};
    if (!node.getClientRects().length || node.matches(':disabled,[aria-disabled=true]') ||
        node.closest('[hidden],[inert]') || getComputedStyle(node).visibility !== 'visible') return {error:'not-interactive'};
    if (op === 'fill') {
      const proto = node instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype :
        node instanceof HTMLInputElement && ['text','search','email','url','tel'].includes(node.type) ? HTMLInputElement.prototype : null;
      if (!proto || node.readOnly || /password|cc-|one-time-code/i.test(node.autocomplete)) return {error:'unsupported-field'};
      Object.getOwnPropertyDescriptor(proto,'value').set.call(node,text);
      node.dispatchEvent(new Event('input',{bubbles:true}));
      node.dispatchEvent(new Event('change',{bubbles:true}));
      return { filled:node.value===text };
    }
    if (op !== 'click' || !(node instanceof HTMLElement) || node.matches('input[type=file],input[type=password]')) return {error:'unsupported'};
    node.click();
    return { dispatched:true };
  } catch (e) { return {error:e.name==='SyntaxError'?'invalid-selector':'page-error'}; }
}
