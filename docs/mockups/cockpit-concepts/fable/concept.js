/* Shared chrome. Every page gets the same bar, edge cues, Concept control and icons from here. */
const BAR=`
  <button class="proj" id="projbtn" aria-haspopup="true" aria-expanded="false" data-go="switch" title="Switch project (P)">
    <span class="avatar" id="projav">pp</span><b id="projname">parcel-pilot</b><span class="mono dim">main</span>
    <svg class="i"><use href="#i-down"/></svg>
  </button>
  <button class="others" data-go="switch" title="4 other projects: 2 need you, 7 working, 1 failed">
    <span>+4</span>
    <span class="pill need"><i class="g need"></i>2</span><span class="pill run"><i class="g run"></i>7</span><span class="pill fail"><i class="g fail"></i>1</span>
  </button>
  <nav class="stations" aria-label="Stations">
    <a class="stn" data-go="tower" href="#tower-alert"><kbd>1</kbd>Tower <span class="pill need cnt-need"><i class="g need"></i>3</span><span class="pill zero cnt-clear">clear</span></a>
    <a class="stn" data-go="flight" href="#flight"><kbd>2</kbd>In flight <span class="pill run"><i class="g run"></i>9</span></a>
    <a class="stn" data-go="hangar" href="#hangar"><kbd>3</kbd>Hangar <span class="pill fail"><i class="g fail"></i>1</span><span class="pill ok"><i class="g ok"></i>3</span></a>
    <a class="stn" data-go="intake" href="#intake"><kbd>4</kbd>Intake <span class="pill zero">12</span></a>
  </nav>
  <span class="sp"></span>
  <a class="lockchip" data-go="thread" href="#thread" title="Locked task. Follows you to every station."><svg class="i"><use href="#i-lock"/></svg><span class="mono">@7640</span><i class="g run"></i></a>
  <button class="search" data-go="palette" title="Find a task, page or action"><svg class="i"><use href="#i-search"/></svg><kbd>⌘K</kbd></button>
  <button class="btn pri" data-go="new-task" title="New task (N)"><svg class="i"><use href="#i-plus"/></svg>New task</button>
  <button class="btn ghost gbtn" data-go="map" title="Ground: Git, Skills, Workflows, Settings, plugins (G)"><svg class="i"><use href="#i-grid"/></svg>Ground</button>
  <button class="hostchip" data-go="switch" title="Host: harbor-01 (this host). 2 of 3 hosts online."><i class="dot"></i>harbor-01</button>
`;
const CUES=`  <!-- edge cues -->
  <a class="cue l amber" data-go="tower" href="#tower-alert" aria-label="3 tasks need you, oldest 14 minutes. Go to Tower."><span class="tab">‹‹ <i class="g need"></i> 3 NEED YOU <small>oldest 14m</small></span></a>
  <a class="cue r red" data-go="hangar" href="#hangar" aria-label="1 failed task unread. Go to Hangar."><span class="tab">✕ 1 FAILED <small>unread</small> ››</span></a>
  <a class="cue l red stack2" data-go="hangar" href="#hangar" aria-label="1 failed task unread. Go to Hangar." style="align-items:flex-end"><span class="tab" style="color:#fff">‹‹ ✕ 1 FAILED</span></a>
`;
const CNAV=`<!-- concept navigator: not part of the design -->
<div class="cnav">
  <span class="cap">Concept</span>
  <select id="navsel" aria-label="Screen">
    <option value="tower-alert">1 Tower · alert</option><option value="tower-calm">2 Tower · calm</option><option value="flight">3 In flight · lock</option>
    <option value="hangar">4 Hangar</option><option value="intake">5 Intake</option><option value="thread">6 Task thread</option>
    <option value="switch">7 Project switch</option><option value="map">8 Map of pages</option>
    <option value="thread-call">9 Thread · needs you</option><option value="flight-30">10 In flight · 30 tasks</option><option value="vocabulary">11 Vocabulary</option><option value="slice-1">12 First build slice</option><option value="slice-1-thread">12b First build slice · thread</option>
    <option value="settings">13 Settings (Ground)</option><option value="new-task">14 New task</option><option value="new-task-issue">14b New task · from an issue</option><option value="cards">15 Cards</option><option value="cards-thread">15b Cards beside the thread</option><option value="palette">16 Command palette</option><option value="empty">17 Empty project</option>
    <option value="phone-settings">Phone · Settings</option><option value="phone-new-task">Phone · New task</option><option value="phone-cards">Phone · Card, question</option><option value="phone-cards-merge">Phone · Card, Merge PR</option>
    <option value="phone-thread-call">Phone · Thread, needs you</option><option value="phone-flight-30">Phone · In flight, 30 tasks</option><option value="phone-tower">Phone · Tower</option><option value="phone-flight">Phone · In flight</option><option value="phone-thread">Phone · Thread</option><option value="phone-model">Phone · swipe model</option>
  </select>
  <button class="btn sm" id="navtheme">Light / dark</button>
  <span class="dim">keys 1–4, ← →</span>
</div>
`;
const ICONS=`<!-- icons -->
<svg width="0" height="0" style="position:absolute" aria-hidden="true"><defs>
  <symbol id="i-down" viewBox="0 0 16 16"><path d="M4 6l4 4 4-4"/></symbol>
  <symbol id="i-search" viewBox="0 0 16 16"><circle cx="7" cy="7" r="4.5"/><path d="M10.5 10.5L14 14"/></symbol>
  <symbol id="i-plus" viewBox="0 0 16 16"><path d="M8 3v10M3 8h10"/></symbol>
  <symbol id="i-grid" viewBox="0 0 16 16"><rect x="2.5" y="2.5" width="4.5" height="4.5" rx="1"/><rect x="9" y="2.5" width="4.5" height="4.5" rx="1"/><rect x="2.5" y="9" width="4.5" height="4.5" rx="1"/><rect x="9" y="9" width="4.5" height="4.5" rx="1"/></symbol>
  <symbol id="i-lock" viewBox="0 0 16 16"><path d="M2 5V2h3M11 2h3v3M14 11v3h-3M5 14H2v-3"/><circle cx="8" cy="8" r="1.6"/></symbol>
  <symbol id="i-sun" viewBox="0 0 16 16"><circle cx="8" cy="8" r="3"/><path d="M8 1.5v1.5M8 13v1.5M1.5 8H3M13 8h1.5M3.4 3.4l1 1M11.6 11.6l1 1M3.4 12.6l1-1M11.6 4.4l1-1"/></symbol>
  <symbol id="i-send" viewBox="0 0 16 16"><path d="M14 2L7 9M14 2l-4.5 12L7 9 2 6.5z"/></symbol>
  <symbol id="i-more" viewBox="0 0 16 16"><circle cx="3.5" cy="8" r=".6"/><circle cx="8" cy="8" r=".6"/><circle cx="12.5" cy="8" r=".6"/></symbol>
  <symbol id="i-panel" viewBox="0 0 16 16"><rect x="2" y="3" width="12" height="10" rx="2"/><path d="M10 3v10"/></symbol>
  <symbol id="i-edit" viewBox="0 0 16 16"><path d="M3 13l.6-2.8L11 2.8l2.2 2.2-7.4 7.4z"/></symbol>
  <symbol id="i-term" viewBox="0 0 16 16"><rect x="2" y="3" width="12" height="10" rx="2"/><path d="M5 7l2 1.5L5 10M9 10h2"/></symbol>
  <symbol id="i-branch" viewBox="0 0 16 16"><circle cx="4.5" cy="3.5" r="1.5"/><circle cx="4.5" cy="12.5" r="1.5"/><circle cx="11.5" cy="5.5" r="1.5"/><path d="M4.5 5v6M11.5 7c0 3-7 1.5-7 4"/></symbol>
  <symbol id="i-pr" viewBox="0 0 16 16"><circle cx="4" cy="4" r="1.5"/><circle cx="4" cy="12" r="1.5"/><circle cx="12" cy="12" r="1.5"/><path d="M4 5.5v5M12 10.5V7a2 2 0 00-2-2H8M9.5 3.5L8 5l1.5 1.5"/></symbol>
  <symbol id="i-spark" viewBox="0 0 16 16"><path d="M8 2l1.5 4.5L14 8l-4.5 1.5L8 14l-1.5-4.5L2 8l4.5-1.5z"/></symbol>
  <symbol id="i-flow" viewBox="0 0 16 16"><rect x="2" y="2.5" width="5" height="4" rx="1"/><rect x="9" y="9.5" width="5" height="4" rx="1"/><path d="M4.5 6.5v3a2 2 0 002 2H9"/></symbol>
  <symbol id="i-gear" viewBox="0 0 16 16"><circle cx="8" cy="8" r="2.2"/><path d="M8 1.8v2M8 12.2v2M1.8 8h2M12.2 8h2M3.6 3.6l1.4 1.4M11 11l1.4 1.4M3.6 12.4L5 11M11 5l1.4-1.4"/></symbol>
  <symbol id="i-puzzle" viewBox="0 0 16 16"><path d="M6 3h4v2.2a1.3 1.3 0 102.6 0V5H14v4h-1.4a1.3 1.3 0 100 2.6H14V14H3V3h3z" transform="scale(.94) translate(.3 .3)"/></symbol>
  <symbol id="i-server" viewBox="0 0 16 16"><rect x="2.5" y="2.5" width="11" height="4.5" rx="1"/><rect x="2.5" y="9" width="11" height="4.5" rx="1"/><path d="M5 4.8h.5M5 11.3h.5"/></symbol>
  <symbol id="i-wrench" viewBox="0 0 16 16"><path d="M10 2.5a3.5 3.5 0 00-3.2 4.9L2.5 11.7l1.8 1.8 4.3-4.3A3.5 3.5 0 0013.5 6l-2.2 2.2-1.5-1.5L12 4.5a3.5 3.5 0 00-2-2z" transform="scale(.95)"/></symbol>
  <symbol id="i-clip" viewBox="0 0 16 16"><path d="M13 7.5l-5 5a3 3 0 01-4.2-4.2l5.5-5.5a2 2 0 012.8 2.8L6.8 10.9a1 1 0 01-1.4-1.4L10 5"/></symbol>
  <symbol id="i-mic" viewBox="0 0 16 16"><rect x="6" y="2" width="4" height="7.5" rx="2"/><path d="M3.5 7.5a4.5 4.5 0 009 0M8 12v2"/></symbol>
  <symbol id="i-chat" viewBox="0 0 16 16"><path d="M2.5 3.5h11v7.5H7l-3 2.5V11H2.5z"/></symbol>
</defs></svg>
`;
if(document.querySelector('.bar')){
  document.querySelector('.bar').innerHTML=BAR;
  document.querySelector('.stage').insertAdjacentHTML('afterbegin',CUES);
}
document.body.insertAdjacentHTML('beforeend',CNAV+ICONS);

/* Invented data. a: degrees clockwise from 12 o'clock; q: minutes since the last output. */
const TASKS=[
 {c:'7642',t:'Dark mode for the tracking page',s:'run',a:42,q:.6,st:'plan 1/4',ag:'4m',r:'claude · sonnet'},
 {c:'7631',t:'Batch label PDF rendering',s:'run',a:118,q:1.6,st:'build 2/5',ag:'18m',r:'claude · sonnet',side:'l'},
 {c:'7640',t:'Rate shopping: add zone tables',s:'run',a:150,q:6.2,st:'build 3/5',ag:'27m',r:'claude · opus',w:3},
 {c:'7634',t:'Webhook retries for carrier callbacks',s:'run',a:224,q:3.6,st:'verify 4/5',ag:'46m',r:'codex · high',w:2,side:'l'},
 {c:'7638',t:'Speed up the manifest export',s:'run',a:262,q:11,st:'verify 3/4',ag:'1h 02m',r:'codex · high',side:'l',quiet:'quiet 11m'},
 {c:'7636',t:'Nightly rate sync',s:'hold',a:104,wait:'workers',st:'build',ag:'33m',r:'claude · opus',w:2},
 {c:'7629',t:'Retry stuck pickups',s:'hold',a:196,wait:'timer 12m',st:'verify',ag:'51m',r:'claude · sonnet',side:'l'},
 {c:'7627',t:'Address autocomplete fallback',s:'hold',a:296,wait:'CI 7/9',st:'PR #412',ag:'1h 20m',r:'claude · sonnet',side:'l'},
 {c:'7619',t:'Customs form generator',s:'hold',a:334,wait:'review',st:'PR #409',ag:'2h 10m',r:'claude · opus',side:'l'},
 {c:'7622',t:'Add a carrier rate cache',s:'need',a:284,wait:'review',side:'l'},
 {c:'7616',t:'Migrate label printing to the queue worker',s:'need',a:172,wait:'question',side:'r'},
 {c:'7609',t:'Fix the flaky address validator test',s:'need',a:232,wait:'permission',side:'l'},
];
/* 30 tasks for the stress screen: [code, title, state, stage (-1 = the workflow has no stages), position in the sector, quiet minutes, wait word] */
const STAGE=['plan','build','verify','deliver'];
const T30=[
 ['7551','Reindex the shipment search','run',2,.62,19],['7566','Trim the label font subset','run',1,.28,14],['7638','Speed up the manifest export','run',2,.3,11],
 ['7631','Batch label PDF rendering','run',1,.45,1.4],['7655','Cache the carrier service list','run',1,.5,1.7],['7661','Split the rates module','run',1,.47,2],['7667','Type the quote response','run',1,.55,1.5],
 ['7634','Webhook retries for carrier callbacks','run',2,.5,4.4],['7658','Cover void labels with tests','run',2,.56,4.8],['7663','Fix the pickup time zone test','run',2,.47,4.9],
 ['7640','Rate shopping: add zone tables','run',1,.78,6.2],
 ['7642','Dark mode for the tracking page','run',0,.4,.6],['7671','Plan the returns flow','run',0,.72,3],
 ['7652','Open a PR for the address cache','run',3,.3,2.2],['7649','Rebase the customs branch','run',3,.72,5.5],['7675','Batch the tracking webhooks','run',1,.14,8.5],
 ['7677','Bump the date library','run',-1,.25,1.2],['7679','Fix a typo in the tracking email','run',-1,.8,4],
 ['7627','Address autocomplete fallback','hold',3,.24,0,'CI'],['7644','Label reprint keeps customs data','hold',3,.27,0,'CI'],['7646','Outage banner','hold',3,.3,0,'CI'],['7650','Manifest weight units','hold',3,.33,0,'CI'],['7653','UTF-8 BOM in rate import','hold',3,.58,0,'CI'],
 ['7619','Customs form generator','hold',3,.82,0,'review'],['7621','Void reason on labels','hold',3,.86,0,'review'],['7625','Keyboard navigation on tracking','hold',3,.9,0,'review'],
 ['7629','Retry stuck pickups','hold',2,.12,0,'timer'],['7657','Poll the carrier status feed','hold',2,.72,0,'timer'],
 ['7636','Nightly rate sync','hold',1,.2,0,'workers'],
 ['7681','Regenerate the API docs','hold',-1,.5,0,'CI'],
].map(([c,t,s,sg,f,q,wait])=>({c,t,s,sg,q,wait,a:sg<0?-13+f*26:20+sg*80+f*80,st:sg<0?'one step':STAGE[sg],ns:sg<0}));

/* A page holds only some screens. A missing target gets a detached element, so one script serves every page. */
const $=(q,el=document)=>el.querySelector(q)||document.createElement('div');
const esc=s=>s.replace(/&/g,'&amp;').replace(/</g,'&lt;');
const mode=a=>Object.entries(a.reduce((m,x)=>(m[x]=(m[x]||0)+1,m),{})).sort((x,y)=>y[1]-x[1])[0][0];

/* The scope is drawn in steps: dial, positions, clusters, blips. */
const polar=(R,deg,r)=>[R+Math.sin(deg*Math.PI/180)*r, R-Math.cos(deg*Math.PI/180)*r];
function scopeDial(size,g,o){
  const {R,face,orbit,zone}=g, pol=(d,r)=>polar(R,d,r), ring=r=>`<circle class="ring" cx="${R}" cy="${R}" r="${r}"/>`;
  let svg=`<svg viewBox="0 0 ${size} ${size}" aria-hidden="true"><circle class="face" cx="${R}" cy="${R}" r="${face}"/>`;
  if(o.wedge){const [x1,y1]=pol(-20,face),[x2,y2]=pol(20,face);svg+=`<path class="wedge" d="M${R} ${R}L${x1} ${y1}A${face} ${face} 0 0 1 ${x2} ${y2}Z"/>`}
  svg+=ring(face)+ring(zone)+ring(zone*.6)+ring(zone*.25)+`<circle class="orbit" cx="${R}" cy="${R}" r="${orbit}"/>`;
  for(const d of (o.wedge?[20,100,180,260,340]:[0,90,180,270])){const [x,y]=pol(d,face);svg+=`<line class="axis" x1="${R}" y1="${R}" x2="${x}" y2="${y}"/>`}
  if(!o.mini)svg+=scopeText(size,g,o);
  return svg+'</svg>';
}
function scopeText(size,g,o){
  const {R,face,orbit,zone}=g;
  let svg='';
  ['PLAN','BUILD','VERIFY','DELIVER'].forEach((n,i)=>{const right=i<2, top=i===0||i===3;svg+=`<text class="sector" x="${right?size-2:2}" y="${top?12:size-4}" text-anchor="${right?'end':'start'}">${n}</text>`});
  if(o.wedge)svg+=`<text class="sector" x="${R}" y="${R-face-8}" text-anchor="middle">NO STAGES</text>`;
  return svg+`<text x="${R+5}" y="${R+zone*.25+11}">now</text><text x="${R+5}" y="${R+zone*.6+11}">5m</text><text x="${R+5}" y="${R+zone+11}">15m</text><text x="${R+5}" y="${R+orbit+11}">HOLD</text>`;
}
const blipRadius=(t,g)=>t.s==='run'? g.zone*(.16+.84*Math.min(t.q,15)/15) : t.s==='hold'? g.orbit : g.face*.985;
function scopeNodes(size,tasks,g,o){
  const nodes=[];
  for(const t of tasks){
    if(t.s==='need'&&!o.needs) continue;
    const [x,y]=polar(g.R,t.a,blipRadius(t,g)), p={t,x,y};
    const solo=!o.cluster||t.c===o.lock||t.c===o.hov;
    const n=solo?null:nodes.find(n=>!n.solo&&n.k===t.s&&Math.hypot(n.x-x,n.y-y)<size*.04);
    if(n){n.m.push(p);n.x=n.m.reduce((s,q)=>s+q.x,0)/n.m.length;n.y=n.m.reduce((s,q)=>s+q.y,0)/n.m.length}
    else nodes.push({k:t.s,solo,m:[p],x,y});
  }
  return nodes;
}
function clusterBlip(n,left,pos){
  const ts=n.m.map(p=>p.t), hold=n.k==='hold', word=mode(ts.map(t=>hold?t.wait:t.st));
  const lbl=ts.length>2?`<span class="lbl">${ts.length} tasks<small>${hold?'holding: ':''}${word}</small></span>`:'';
  return `<button class="blip cl ${n.k} ${left?'left':''}" style="${pos}" aria-label="${ts.length} tasks, ${hold?'holding on':'running in'} ${word}: ${ts.map(t=>'@'+t.c).join(', ')}">${ts.length}${lbl}</button>`;
}
const STATE_WORD={run:'running',hold:'holding',need:'needs you'};
function blipLabel(t,o,few){
  const isLock=o.lock===t.c;
  const run=o.labels==='few'&&!isLock?'quiet '+Math.round(t.q)+'m':(t.quiet||t.st);
  const sub=t.s==='run'?run:t.wait;
  const show=o.labels==='all'||isLock||t.s==='need'||(o.labels==='few'&&few.has(t.c));
  return {sub,show};
}
function taskBlip(t,left,pos,o,few){
  const isLock=o.lock===t.c, isHov=o.hov===t.c, {sub,show}=blipLabel(t,o,few);
  const side=t.side?t.side==='l':left;
  const wing=t.w?`<span class="wing">${'<i></i>'.repeat(t.w)}</span>`:'';
  const tip=isHov?`<span class="tip"><b class="mono">@${t.c}</b> ${esc(t.t)}<small>${t.st} · quiet ${Math.round(t.q)}m · codex · high</small><small>hover shows the strip · click locks</small></span>`:'';
  const cls=[t.s,t.ns?'ns':'',side?'left':'',isLock?'lock':'',isHov?'hov':''].join(' ');
  const lbl=show?`<span class="lbl">@${t.c}<small>${sub}</small></span>`:'';
  return `<button class="blip ${cls}" data-c="${t.c}" style="${pos}" aria-label="@${t.c} ${esc(t.t)}, ${STATE_WORD[t.s]}: ${sub}"><i class="g ${t.s}"></i>${wing}${lbl}${tip}</button>`;
}
function scope(size,tasks,opts={}){
  const o={needs:true,lock:null,mini:false,labels:'all',wedge:false,cluster:false,hov:null,quiet:false,...opts};
  const R=size/2, g={R,face:R*.93,orbit:R*.80,zone:R*.66};
  const nodes=scopeNodes(size,tasks,g,o);
  const few=new Set(nodes.filter(n=>n.m.length===1&&n.k==='run').map(n=>n.m[0].t).sort((a,b)=>b.q-a.q).slice(0,3).map(t=>t.c));
  const blips=nodes.map(n=>{
    const left=n.x<R, pos=`left:${n.x.toFixed(1)}px;top:${n.y.toFixed(1)}px`;
    return n.m.length>1?clusterBlip(n,left,pos):taskBlip(n.m[0].t,left,pos,o,few);
  }).join('');
  const cls=[o.mini?'mini':'',o.quiet?'quiet':'',size<300&&!o.mini?'compact':''].join(' ');
  return `<div class="scope ${cls}" style="width:${size}px;height:${size}px">${scopeDial(size,g,o)}<div class="sweep"></div>${blips}</div>`;
}
const r1=(t,sel)=>`<div class="r1 ${sel?'sel':''}"><i class="g ${t.s}"></i><span class="code">@${t.c}</span><span class="trunc">${esc(t.t)}</span><span class="meta">${t.s==='hold'?t.wait:t.st+' · '+(t.q<1?'now':Math.round(t.q)+'m')}</span></div>`;

let lock='7640';
function render(){
  const s=document.body.dataset.s, calm=document.body.classList.contains('calm'), big=s==='flight-30';
  $('#scope-tower').innerHTML=scope(380,TASKS,{quiet:true});
  $('#scope-calm').innerHTML=scope(560,TASKS,{needs:false});
  $('#scope-flight').innerHTML=big?scope(590,T30,{lock,labels:'few',wedge:true,cluster:true,hov:'7675'}):scope(590,TASKS,{needs:false,lock});
  $('#scope-pflight').innerHTML=scope(262,TASKS,{needs:false,lock});
  $('#scope-p30').innerHTML=scope(124,T30,{mini:true,wedge:true});
  const run=T30.filter(t=>t.s==='run').sort((a,b)=>b.q-a.q), hold=T30.filter(t=>t.s==='hold');
  const waits=['CI','review','timer','workers'].map(w=>[w,hold.filter(t=>t.wait===w)]);
  const eta={CI:'next result in ~2m',review:'no ETA',timer:'next in 4m',workers:'1 worker running'};
  $('#list30').innerHTML=
    `<div class="gh"><i class="g run"></i>Quiet over 10m · 3<span class="c">look here first</span></div>`+run.slice(0,3).map(t=>r1(t)).join('')+
    `<div class="gh"><i class="g run"></i>Running · 15<span class="c">quiet first</span></div>`+run.slice(3,10).map(t=>r1(t,t.c===lock)).join('')+
    `<div class="r1"><span></span><span></span><span class="more" style="justify-self:start">8 more running</span><span class="meta">S opens all strips</span></div>`+
    `<div class="gh"><i class="g hold"></i>Holding · 12<span class="c">by wait word</span></div>`+waits.map(([w,a])=>`<div class="r1"><i class="g hold"></i><span class="code">${a.length} ×</span><span class="trunc">${w}</span><span class="meta">${eta[w]}</span></div>`).join('');
  $('#p-list30').innerHTML=
    `<div class="gh"><i class="g run"></i>Quiet over 10m · 3</div>`+run.slice(0,3).map(t=>r1(t)).join('')+
    `<div class="gh"><i class="g run"></i>Running · 15</div>`+run.slice(3,9).map(t=>r1(t,t.c===lock)).join('')+
    `<div class="r1"><span></span><span></span><span class="more" style="justify-self:start">9 more running</span><span></span></div>`+
    `<div class="gh"><i class="g hold"></i>Holding · 12</div>`+waits.map(([w,a])=>`<div class="r1"><i class="g hold"></i><span class="code">${a.length} ×</span><span class="trunc">${w}</span><span class="meta">${eta[w]}</span></div>`).join('');
  document.querySelectorAll('.cnt-need').forEach(e=>e.style.display=calm?'none':'');
  document.querySelectorAll('.cnt-clear').forEach(e=>e.style.display=calm?'':'none');
}
document.addEventListener('click',e=>{
  const b=e.target.closest('[data-c]');
  if(b&&(b.closest('#st-flight'))){lock=b.dataset.c;render();return}
  const g=e.target.closest('[data-go]');
  if(g){e.preventDefault();const m={tower:document.body.classList.contains('calm')?'tower-calm':'tower-alert'};go(m[g.dataset.go]||g.dataset.go)}
  const p=e.target.closest('[data-pi]');
  if(p){$('#ptrack').scrollTo({left:p.dataset.pi*$('#ptrack').clientWidth,behavior:'smooth'})}
});

$('#hangar-rows').innerHTML=[
 ['ok','7585','Paginate the shipments list API','PR #406 merged','2h ago','+231 −48 · claude sonnet · $1.02 · ran 41m'],
 ['ok','7581','Document the webhook signature check','PR #404 merged','3h ago'],
 ['ok','7577','Carrier outage: research status feeds','report · no code','3h ago'],
 ['fail','7572','Move address parsing to the new library','failed at Build · retried as @7609','5h ago'],
 ['ok','7570','Add a void reason to the labels table','PR #401 open · review required','6h ago'],
 ['ok','7566','Tracking page: show the estimated day','PR #399 merged','yesterday'],
 ['ok','7561','Stop the duplicate pickup emails','PR #397 merged','yesterday'],
].map(r=>`<div class="r2 ${r[5]?'sel':''}"><i class="g ${r[0]}"></i><span class="code">@${r[1]}</span><span class="trunc">${r[2]}<span class="sub">${r[3]}</span>${r[5]?`<span class="hov-x">${r[5]}</span>`:''}</span><span class="meta">${r[4]}</span></div>`).join('');

const ISSUES=[
 ['431','Label reprint loses customs data','bug · area-labels','ready'],
 ['430','Zone tables for rate shopping','feature · area-rates','fly','7640'],
 ['429','Show a carrier outage banner','feature · area-tracking','ready'],
 ['428','Webhook retries for carrier callbacks','bug · area-webhooks','fly','7634'],
 ['426','Rate table import rejects a UTF-8 BOM','bug · area-rates','ready'],
 ['425','Bulk void labels','feature · area-labels','land','7603'],
 ['424','Add weight units to the manifest CSV','feature · area-export','ready'],
 ['422','Pickup window crosses midnight','bug · area-pickups','ready'],
 ['419','Reprice on address correction','feature · area-rates','blocked'],
 ['417','Tracking page: keyboard navigation','a11y · area-tracking','ready'],
];
const stat=(i,k)=>i[3]==='ready'?['<span class="status t-teal">READY</span>',k===0?'<button class="btn sm pri">Launch ›</button>':'<span class="linkbtn">Launch ›</span>']
  :i[3]==='fly'?[`<span class="status t-violet"><i class="g run" style="width:7px;height:7px"></i> IN FLIGHT</span> <span class="mono sec">@${i[4]}</span>`,'<span class="more">lock</span>']
  :i[3]==='land'?[`<span class="status t-green">✓ LANDED</span> <span class="mono sec">@${i[4]}</span>`,'<span class="more">inspect</span>']
  :['<span class="status dim">– BLOCKED</span> <span class="mono dim">by #430</span>',''];
$('#issue-rows').innerHTML=ISSUES.map((i,k)=>`<div class="ir"><span class="num">#${i[0]}</span><span class="trunc">${i[1]}<span class="sub">${i[2]}</span></span><span>${stat(i,k)[0]}</span><span class="act">${stat(i,k)[1]}</span></div>`).join('')+'<div class="ir" style="grid-template-columns:1fr"><span class="more" style="justify-self:start">2 more ready issues</span></div>';
$('#p-issues').innerHTML=ISSUES.filter(i=>i[3]==='ready').slice(0,6).map(i=>`<div class="strip two"><i class="g idle"></i><span class="code">#${i[0]}</span><span class="trunc"><span class="ttl">${i[1]}</span><span class="sub">${i[2]}</span></span><button class="btn sm pri">Launch</button></div>`).join('');
$('#pr-rows').innerHTML=[
 ['ok','410','Bulk void labels endpoint','@7603 · checks 9/9 ✓ · approved','<button class="btn sm pri">Merge</button>'],
 ['run','412','Address autocomplete fallback','@7627 · checks 7/9 running','<span class="more">lock</span>'],
 ['ok','409','Customs form generator','@7619 · checks 9/9 ✓ · review required','<span class="linkbtn">Review ›</span>'],
 ['idle','414','Rate shopping: zone tables','@7640 · draft · checks not started','<span class="more">lock</span>'],
 ['fail','405','Pickup window validation','m.okafor · 2 checks failed · review required','<span class="linkbtn">Fix with a task ›</span>'],
 ['ok','401','Add a void reason to labels','@7570 · checks 9/9 ✓ · review required','<span class="linkbtn">Review ›</span>'],
].map(p=>`<div class="r2"><i class="g ${p[0]}"></i><span class="code">#${p[1]}</span><span class="trunc">${p[2]}<span class="sub">${p[3]}</span></span><span>${p[4]}</span></div>`).join('');

const rack=on=>['need:7616','need:7622','need:7609','-','run:7640','run:7638','run:7634','run:7631','run:7642','hold:7636','hold:7629','hold:7627','hold:7619','-','fail:7598','ok:7603']
 .map(x=>{if(x==='-')return '<hr>';const [s,c]=x.split(':');return `<a class="mr ${c===on?'on':''}" title="@${c}"><i class="g ${s}"></i>${c}</a>`}).join('')+'<span class="grow" style="flex:1"></span><a class="mr" title="Expand the strip rack ([)">[ ›</a>';
$('#minirack').innerHTML=rack('7640');$('#minirack2').innerHTML=rack('7616');$('#minirack3').innerHTML=rack('7616').replace('>7616<','>7644<');

/* the card family, collapsed: one row per kind, as a call on Tower. [code, kind, text, blocking, action] */
$('#card-rows').innerHTML='<div class="cap">Collapsed · one row on Tower</div>'+[
 ['7616','Question','Which retry policy should label printing follow?',1,'2 options'],
 ['7644','Question · 3 parts','Customs data on a reprint',1,'1 of 3'],
 ['7652','Question','Name the cache table',1,'Write a reply'],
 ['7609','Permission requested','pnpm db:reset --env test',1,'Allow once'],
 ['7622','Ready for review','7 files changed, tests pass',1,'Review changes'],
 ['7603','Merge PR','#410 Bulk void labels endpoint',0,'Merge'],
 ['7634','Manual','Rotate the sandbox webhook secret',0,'Done'],
 ['7649','Manual · To do','Before the release · 1 of 3 done',0,'Open'],
 ['7627','Deploy window','Pick a window for the address cache',1,'Open'],
 ['7640','Start task','Backfill zone tables for the old rates',0,'Start task'],
 ['7598','Task failed','Migration test timed out',0,'Retry task'],
 ['7658','Waiting for your reply','"Should void labels keep the barcode?"',1,'Reply'],
].map(r=>`<div class="crow"><span class="trunc"><b>${esc(r[2])}</b><span class="sub"><i class="g ${r[1]==='Task failed'?'fail':'need'}"></i><span class="${r[1]==='Task failed'?'t-red':'t-amber'}">@${r[0]}</span>${r[3]?'<span class="req">REQUIRED</span>':''}<span class="trunc">${r[1]}</span></span></span><span class="btn sm ${r[3]?'':'ghost'}">${r[4]}</span></div>`).join('')+
 '';
$('#scope-empty').innerHTML=scope(420,[],{needs:false});

$('#voc-a').innerHTML=[
 ['Tower','Where you answer what tasks ask.','Needs you list plus the project overview (station 1).'],
 ['In flight','Tasks that work or wait now.','Working page: running and holding tasks (station 2).'],
 ['Hangar','Finished tasks.','Finished routes and the archive (station 3).'],
 ['Apron','Results you have not read.','Unread finished and failed tasks, at the top of Hangar.'],
 ['Intake','Where tasks come from.','GitHub issues and pull requests (station 4).'],
 ['Departures','Issues a task can take.','The issue list, with Launch.'],
 ['Arrivals','Pull requests to review or merge.','The pull request list.'],
 ['Autopilot','Tasks that start without you.','Automations: GitHub polls and schedules.'],
 ['Ground','Everything that is not a task.','Git, Skills, Workflows, Tools, Settings, plugin pages.'],
 ['Lock','The one task you watch.','A selected task; its state stays in the bar on every screen.'],
 ['Strip','One row for one task.','The task row: code, title, state, runner, age.'],
 ['Squawk code','The short id of a task.','The existing code, such as <span class="mono">@7616</span>. It was always an aviation word.'],
 ['Holding','Waits for something that is not you.','The existing holding state, with its wait word.'],
].map(r=>`<div class="vr a"><b>${r[0]}</b><span class="p">${r[1]}</span><span class="p">${r[2]}</span></div>`).join('');
$('#voc-b').innerHTML=[
 ['Flight plan','The plan a task files before it starts.','now','Plan first exists in the composer; pilots file a plan before takeoff, as a task does.'],
 ['Clearance','A permission or approval the task asks for.','now','Names the existing permission cards and merge approvals in one word.'],
 ['Checklist','The steps of a workflow and its required checks.','now','Workflow steps already run in order and block on a failed item.'],
 ['Go-around','A retry from a stage after a failed verify.','now','"Retry from Verify" is exactly a second approach.'],
 ['Crew','The workers under one task.','now','Replaces "workers" where a task and its workers act as one unit.'],
 ['Logbook','The record of what a task did.','now','The Activity tab and the archive; no new data needed.'],
 ['Fuel','Context window used, and spend against a budget.','now','The context gauge exists. Use it only next to the number.'],
 ['Captain / first officer','The root task that decides, and its independent reviewer.','later','Workers have no fixed roles today. Fits when review roles are part of a workflow.'],
 ['Manifest','What a finished task delivers: files, commits, PR, artifacts.','later','Clear in a factory. Clashes with "plugin manifest", so pick one meaning first.'],
 ['Load and balance','How tasks spread over hosts and runner limits.','later','Needs host scheduling and limits that the user can see and set.'],
 ['Runway','The queue of tasks that wait to start.','later','A queue exists, but it is short and rarely seen. Fits when queues grow.'],
 ['Fleet','All projects on all hosts.','later','Good for the workspace scope, once that scope has its own screen.'],
 ['Callsign','A second name for a task.','no','The squawk code already names the task. Two names for one thing.'],
 ['Wingman','A helper task.','no','Same thing as crew. One word for one thing.'],
 ['Mayday','A failed task.','no','"Failed" is exact. An emergency word for a red test wears out fast.'],
 ['Turbulence','Flaky checks or a slow host.','no','Names a feeling, not a state the product records.'],
].map(r=>`<div class="vr b"><b>${r[0]}</b><span class="p">${r[1]}</span><span class="vd ${r[2]}">${r[2]==='now'?'FITS NOW':r[2]==='later'?'FITS LATER':'DO NOT USE'}</span><span class="why">${r[3]}</span></div>`).join('');

/* ---------- routing ---------- */
const ST={'tower-alert':0,'tower-calm':0,flight:1,'flight-30':1,hangar:2,intake:3,switch:0,thread:1,'thread-call':0,map:0,vocabulary:0,'slice-1':0,settings:0,cards:0,'cards-thread':0,'slice-1-thread':0,empty:0,'new-task':1,'new-task-issue':3,palette:1};
const OVER=['thread','thread-call','map','vocabulary','slice-1','settings','cards','cards-thread','slice-1-thread','empty'];
const NOSTN=['map','vocabulary','settings','cards','slice-1','slice-1-thread'];
const PH={'phone-tower':0,'phone-flight':1,'phone-flight-30':1,'phone-thread':1,'phone-thread-call':0,'phone-model':1,'phone-settings':0,'phone-new-task':3,'phone-cards':0,'phone-cards-merge':0};
/* screen id -> page file */
const PAGES={
 index:['tower-alert','tower-calm','flight','flight-30','hangar','intake','switch','new-task','new-task-issue','palette','empty'],
 thread:['thread','thread-call','cards','cards-thread'],
 ground:['map','settings'],
 reference:['vocabulary','slice-1','slice-1-thread'],
 phone:['phone-tower','phone-flight','phone-flight-30','phone-thread','phone-thread-call','phone-settings','phone-new-task','phone-cards','phone-cards-merge','phone-model'],
};
const HERE=document.body.dataset.page;
const pageOf=id=>Object.keys(PAGES).find(p=>PAGES[p].includes(id))||HERE;
function go(id){
  const p=pageOf(id);
  if(p===HERE){location.hash=id;return}
  const q=[];
  if(document.documentElement.classList.contains('light'))q.push('theme=light');
  if(document.body.classList.contains('shot'))q.push('shot=1');
  location.href=p+'.html'+(q.length?'?'+q.join('&'):'')+'#'+id;
}
const qs=new URLSearchParams(location.search);
if(qs.get('theme')==='light')document.documentElement.classList.add('light');
if(qs.has('shot'))document.body.classList.add('shot');
function route(){
  const s=location.hash.slice(1)||PAGES[HERE][0];
  if(pageOf(s)!==HERE){go(s);return}
  const b=document.body, phone=s in PH;
  b.dataset.s=s;
  b.classList.toggle('ph',phone);b.classList.toggle('desk',!phone);
  const calm=s==='tower-calm'||s==='switch'||s==='empty';
  document.querySelectorAll('[data-only]').forEach(e=>e.hidden=!e.dataset.only.split(' ').includes(s));
  $('#projname').textContent=s==='empty'?'tide-docs':'parcel-pilot';$('#projav').textContent=s==='empty'?'td':'pp';
  const gb=$('.gbtn');s==='settings'||s==='map'?gb.setAttribute('aria-current','page'):gb.removeAttribute('aria-current');
  b.classList.toggle('calm',calm);b.classList.toggle('alert',!calm);
  if(!phone){
    const i=ST[s]??0;b.dataset.st=OVER.includes(s)?'9':i;
    $('#track').style.setProperty('--i',i);
    document.querySelectorAll('.stn').forEach((e,k)=>k===i&&!NOSTN.includes(s)?e.setAttribute('aria-current','page'):e.removeAttribute('aria-current'));
    $('#projbtn').setAttribute('aria-expanded',s==='switch');
  }else{
    const i=PH[s];const tr=$('#ptrack');
    requestAnimationFrame(()=>{tr.scrollLeft=i*tr.clientWidth;pt(i)});
  }
  $('#navsel').value=s;
  render();
}
function pt(i){document.querySelectorAll('.pt').forEach((e,k)=>e.classList.toggle('on',k===i))}
$('#ptrack').addEventListener('scroll',e=>pt(Math.round(e.target.scrollLeft/e.target.clientWidth)));
addEventListener('hashchange',route);
$('#navsel').addEventListener('change',e=>go(e.target.value));
$('#navtheme').addEventListener('click',()=>document.documentElement.classList.toggle('light'));
addEventListener('keydown',e=>{
  if(e.target.matches(e.key==='Enter'?'input,select,textarea,a,button':'input,select,textarea'))return;
  const order=['tower-alert','flight','hangar','intake'];
  const cur=ST[document.body.dataset.s]??0;
  if(/^[1-4]$/.test(e.key))go(order[e.key-1]);
  else if(e.key==='ArrowRight')go(order[Math.min(3,cur+1)]);
  else if(e.key==='ArrowLeft')go(order[Math.max(0,cur-1)]);
  else if(e.key==='Escape')go(order[cur]);
  else if(e.key==='Enter'&&document.body.dataset.s==='flight')go('thread');
  else if(e.key==='p'||e.key==='P')go('switch');
  else if(e.key==='g'||e.key==='G')go('map');
  else if(e.key==='n'||e.key==='N')go('new-task');
  else if(e.key==='k'&&(e.metaKey||e.ctrlKey)){e.preventDefault();go('palette')}
});
route();
