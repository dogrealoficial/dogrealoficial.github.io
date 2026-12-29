// Dog Real: guarda o sistema no aparelho para abrir sem internet.
// Ao publicar uma versão nova, troque o número abaixo.
const C='dogreal-v154';
const FILES=['./','index.html','manifest.webmanifest','icon-180.png','icon-192.png','icon-512.png','fb.js','img/milkshake.jpg','img/banana-split.jpg','img/brownie.jpg'];
self.addEventListener('install',e=>{e.waitUntil(caches.open(C).then(c=>c.addAll(FILES)));self.skipWaiting()});
self.addEventListener('activate',e=>{e.waitUntil(caches.keys().then(k=>Promise.all(k.filter(x=>x!==C).map(x=>caches.delete(x)))).then(()=>self.clients.claim()))});
self.addEventListener('fetch',e=>{
  const r=e.request;if(r.method!=='GET'||new URL(r.url).origin!==location.origin)return;
  if(new URL(r.url).pathname.startsWith('/pedir'))return; // link curto do cardápio online: não guardar
  if(new URL(r.url).pathname.startsWith('/previa'))return; // prévias de teste: nunca guardar no lugar do sistema
  if(r.mode==='navigate'){ // página: tenta a internet (para pegar atualizações), senão usa a cópia guardada
    e.respondWith(Promise.race([fetch(r,{cache:'no-cache'}),new Promise((_,no)=>setTimeout(no,3000))])
      .then(res=>{const cp=res.clone();caches.open(C).then(c=>c.put('index.html',cp));return res})
      .catch(()=>caches.match('index.html')));return}
  e.respondWith(caches.match(r,{ignoreSearch:true}).then(c=>c||fetch(r)));
});
