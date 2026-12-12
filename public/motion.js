(()=>{
  const selector='.section-head, .about-title, .about-content > p, .glass, .faculty-card, .home-event, .home-empty, .faq-item, .filterbar, .event-card, .empty-state, .member-card, .footer';
  if(!('IntersectionObserver' in window)||window.matchMedia('(prefers-reduced-motion: reduce)').matches)return;
  const observer=new IntersectionObserver(entries=>entries.forEach(entry=>{if(entry.isIntersecting){entry.target.classList.add('motion-visible');observer.unobserve(entry.target)}}),{threshold:.08,rootMargin:'0px 0px -20px 0px'});
  function watch(root=document){const nodes=[];if(root.nodeType===1&&root.matches(selector))nodes.push(root);if(root.querySelectorAll)nodes.push(...root.querySelectorAll(selector));nodes.forEach(node=>{if(node.classList.contains('motion-ready'))return;const siblings=node.parentElement?[...node.parentElement.children].filter(el=>el.matches(selector)):[];const index=Math.max(0,siblings.indexOf(node));node.style.setProperty('--motion-delay',Math.min(index,6)*90+'ms');node.classList.add('motion-ready');observer.observe(node)})}
  watch();new MutationObserver(records=>records.forEach(record=>record.addedNodes.forEach(watch))).observe(document.body,{childList:true,subtree:true});
})();
