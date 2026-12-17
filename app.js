(function(){
const S=window.SCREENS, Q=window.QUESTIONS;
const FIG="https://www.figma.com/design/kwAZtIks35Sc8Rh6leW81U/iCargoFinsure?node-id=";
const TRACKS={A:["1A","2A","3A","4AA","4BA","4C","5I","5S","5R","6A"],B:["1B","2B","3B","4AB","4BB","4C","4D","5I","5S","5R","6B"]};
const SHARED_ON_A={"4C":1,"5I":1,"5S":1,"5R":1};
const $=s=>document.querySelector(s);
let track="A", key=null, showHs=false;
const store={get(k,d){try{const v=localStorage.getItem(k);return v===null?d:v}catch(e){return d}},set(k,v){try{localStorage.setItem(k,v)}catch(e){}}};
function parse(){const m=location.hash.match(/^#(A|B)\/([0-9A-Z]+)$/); if(m&&TRACKS[m[1]].includes(m[2])){track=m[1];key=m[2];return true} key=null; return false}
function go(t,k){location.hash="#"+t+"/"+k}
function idx(){return TRACKS[track].indexOf(key)}
function toast(msg){const t=$("#toast");t.textContent=msg;t.classList.add("on");clearTimeout(t._h);t._h=setTimeout(()=>t.classList.remove("on"),2600)}
function firstOfStage(n){return TRACKS[track].find(k=>S[k].stage===n)}
function render(){
  const home=!parse();
  document.body.classList.toggle("home",home);
  $("#trA").classList.toggle("on",track==="A"); $("#trB").classList.toggle("on",track==="B");
  if(home){$("#count").textContent=""; renderQ(); return;}
  const s=S[key], i=idx(), n=TRACKS[track].length;
  $("#count").textContent=(i+1)+" of "+n+" · "+s.title;
  $("#prev").disabled=i===0; $("#next").disabled=i===n-1;
  $("#fig").href=FIG+s.node.replace(":","-");
  const wrap=$("#screen"); wrap.style.aspectRatio=s.w+"/"+s.h;
  const img=$("#shot"); img.src="img/"+key+".png"; img.alt=s.title+" — "+(track==="A"?"standalone":"tendered");
  $("#shared").hidden=!(track==="A"&&SHARED_ON_A[key]);
  const L=$("#hs"); L.innerHTML="";
  for(const h of s.hs){const [x,y,w,hh]=h.r; const a=document.createElement("button"); a.className="hs "+h.k+(h.dis?" dis":"");
    a.style.left=(x/s.w*100)+"%"; a.style.top=(y/s.h*100)+"%"; a.style.width=(w/s.w*100)+"%"; a.style.height=(hh/s.h*100)+"%";
    a.title=h.l||(h.k==="stage"?"Go to stage "+h.i:h.k==="sub"?"Go to "+h.i:h.k==="mtype"?(h.i==="A"?"Standalone track":"Tendered track"):"");
    a.setAttribute("aria-label",a.title);
    a.onclick=()=>hot(h); L.appendChild(a);}
  const here=Q.filter(q=>q.on.includes(key));
  $("#qhere").textContent=here.length?here.length+" question"+(here.length>1?"s":"")+" here":"";
  $("#qhere").hidden=!here.length;
  renderQ(); window.scrollTo(0,0);
}
function hot(h){
  const list=TRACKS[track], i=idx();
  if(h.k==="btn"){ if(h.dis){toast("Blocked: this movement is not released yet (Stage 5).");return}
    if(/^Back/.test(h.l)){ if(i>0) go(track,list[i-1]); return}
    if(i<list.length-1) go(track,list[i+1]); else {location.hash=""; toast("End of the "+(track==="A"?"standalone":"tendered")+" flow.");} return;}
  if(h.k==="stage"){const k=firstOfStage(h.i); if(k) go(track,k); return}
  if(h.k==="sub"){const k=list.find(x=>S[x].sub===h.i); if(k) go(track,k); else toast("4D Movement register is used on tendered moves only."); return}
  if(h.k==="mtype"){ if(h.i===track){toast("Already on this track.");return} go(h.i,TRACKS[h.i][1]); toast(h.i==="A"?"Switched to standalone":"Switched to tendered"); }
}
function renderQ(){
  const box=$("#qlist"); box.innerHTML=""; let g="";
  const cur=key;
  for(const q of Q){ if(q.group!==g){g=q.group; const h=document.createElement("h3"); h.textContent=g; box.appendChild(h);}
    const d=document.createElement("div"); d.className="q"+(cur&&q.on.includes(cur)?" here":"");
    const p=document.createElement("p"); p.textContent=q.q; d.appendChild(p);
    const ta=document.createElement("textarea"); ta.placeholder="Your answer"; ta.value=store.get("ans_"+q.id,""); ta.oninput=()=>{store.set("ans_"+q.id,ta.value); count()}; d.appendChild(ta);
    box.appendChild(d);}
  count();
}
function count(){const a=Q.filter(q=>store.get("ans_"+q.id,"").trim()).length; $("#qcount").textContent=a+" / "+Q.length+" answered";}
function copyAnswers(){
  let out="MoRTH ODC prototype · answers\n\n", g="";
  for(const q of Q){ if(q.group!==g){g=q.group; out+="## "+g+"\n";} out+="Q: "+q.q+"\nA: "+(store.get("ans_"+q.id,"").trim()||"—")+"\n\n";}
  const done=()=>toast("Answers copied. Paste them into an email or WhatsApp to Neelam.");
  if(navigator.clipboard) navigator.clipboard.writeText(out).then(done,()=>fallback(out)); else fallback(out);
  function fallback(t){const ta=document.createElement("textarea");ta.value=t;document.body.appendChild(ta);ta.select();try{document.execCommand("copy");done()}catch(e){}ta.remove();}
}
$("#prev").onclick=()=>{const i=idx(); if(i>0) go(track,TRACKS[track][i-1])};
$("#next").onclick=()=>{const i=idx(); if(i<TRACKS[track].length-1) go(track,TRACKS[track][i+1])};
$("#trA").onclick=()=>switchTo("A"); $("#trB").onclick=()=>switchTo("B");
function switchTo(t){ if(document.body.classList.contains("home")){track=t; render(); return}
  const s=S[key]; const k=TRACKS[t].find(x=>x===key)||TRACKS[t].find(x=>S[x].stage===s.stage&&S[x].sub===s.sub)||TRACKS[t].find(x=>S[x].stage===s.stage)||TRACKS[t][0]; go(t,k);}
$("#qbtn").onclick=()=>document.body.classList.toggle("qopen"); $("#qclose").onclick=()=>document.body.classList.remove("qopen");
$("#qhere").onclick=()=>document.body.classList.add("qopen");
$("#copy").onclick=copyAnswers;
$("#hsbtn").onclick=()=>{showHs=!showHs; document.body.classList.toggle("showhs",showHs); $("#hsbtn").setAttribute("aria-pressed",showHs)};
document.querySelectorAll("[data-start]").forEach(b=>b.onclick=()=>go(b.dataset.start,TRACKS[b.dataset.start][0]));
document.addEventListener("keydown",e=>{ if(e.target.tagName==="TEXTAREA") return;
  if(e.key==="ArrowRight") $("#next").click(); if(e.key==="ArrowLeft") $("#prev").click();
  if(e.key==="h"||e.key==="H") $("#hsbtn").click(); if(e.key==="Escape") document.body.classList.remove("qopen");});
window.addEventListener("hashchange",render); render();
})();
