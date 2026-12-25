/* Shared chrome of the ease-of-use variant. Every page gets the same bar, edge line, arrival note and icons from here. */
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
  <symbol id="i-list" viewBox="0 0 16 16"><rect x="2" y="3" width="12" height="10" rx="2"/><path d="M6 3v10"/></symbol>
  <symbol id="i-back" viewBox="0 0 16 16"><path d="M6.5 4L3 7.5 6.5 11M3 7.5h7a3 3 0 010 6H8"/></symbol>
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
  <symbol id="i-gh" viewBox="0 0 16 16"><path fill="currentColor" stroke="none" d="M8 .9a7.1 7.1 0 00-2.25 13.84c.36.07.49-.15.49-.34v-1.2c-1.98.43-2.4-.95-2.4-.95-.32-.82-.79-1.04-.79-1.04-.65-.44.05-.43.05-.43.71.05 1.09.73 1.09.73.63 1.09 1.66.77 2.07.59.06-.46.25-.77.45-.95-1.58-.18-3.24-.79-3.24-3.51 0-.78.28-1.41.73-1.91-.07-.18-.32-.9.07-1.88 0 0 .6-.19 1.95.73a6.8 6.8 0 013.56 0c1.35-.92 1.95-.73 1.95-.73.39.98.14 1.7.07 1.88.46.5.73 1.13.73 1.91 0 2.73-1.66 3.33-3.25 3.5.26.22.48.65.48 1.32v1.95c0 .19.13.41.49.34A7.1 7.1 0 008 .9z"/></symbol>
</defs></svg>
`;

/* ---------- E1: the bar. One count for each station, one chip for the other projects. ---------- */
const BAR_DEFAULT={need:3,age:'14m',run:9,unread:4,failed:1,eNeed:2,eFail:1,host:''};
function elsewhereChip(o){
  if(!o.eNeed&&!o.eFail)return '';
  const words=[o.eNeed?`${o.eNeed} decisions wait`:'',o.eFail?`${o.eFail} failed result is unread`:''].filter(Boolean).join(', ');
  const need=o.eNeed?`<span class="en"><i class="g need"></i>${o.eNeed}</span>`:'';
  const fail=o.eFail?`<span class="ef"><i class="g fail"></i>${o.eFail}</span>`:'';
  return `<button class="else" data-go="switch" title="Other projects: ${words}">${need}${fail}<span class="w">elsewhere</span></button>`;
}
const towerCount=o=>o.need?`<span class="pill need"><i class="g need"></i>${o.need}<span class="age"> · ${o.age}</span></span>`:'';
/* While a failed result is unread: the failed count, red with the cross. Else the unread count, green with the check. */
const hangarCount=o=>o.failed?`<span class="pill fail"><i class="g fail"></i>${o.failed}</span>`:o.unread?`<span class="pill ok"><i class="g ok"></i>${o.unread}</span>`:'';
const hostChip=o=>o.host?`<button class="hostdown" data-go="switch" title="Open the hosts in the project switch"><i class="dot off"></i>${o.host}</button>`:'';
function barHTML(opts={}){
  const o={...BAR_DEFAULT,...opts};
  const unreadWords=o.unread?`. ${o.unread} unread${o.failed?', '+o.failed+' failed':''}`:'';
  return `
  <div class="psw">
    <button class="proj" id="projbtn" aria-haspopup="true" aria-expanded="false" data-go="switch" title="Switch project (P)">
      <span class="avatar">pp</span><b>parcel-pilot</b><svg class="i"><use href="#i-down"/></svg>
    </button>${elsewhereChip(o)}
  </div>
  <nav class="stations" aria-label="Stations">
    <a class="stn" data-go="tower" href="#tower-alert" title="Tower: tasks that need you (1)"><i class="sg need"></i>Tower${towerCount(o)}</a>
    <a class="stn" data-go="flight" href="#flight" title="In flight: ${o.run} running and holding tasks (2)"><i class="sg run"></i>In flight<span class="num">${o.run||''}</span></a>
    <a class="stn" data-go="hangar" href="#hangar" title="Hangar: finished and failed tasks${unreadWords} (3)"><i class="sg ok"></i>Hangar${hangarCount(o)}</a>
    <a class="stn" data-go="intake" href="#intake" title="Intake: GitHub issues and pull requests (4)"><svg class="i sgh"><use href="#i-gh"/></svg>Intake</a>
  </nav>
  <span class="sp"></span>
  ${hostChip(o)}
  <button class="search" data-go="palette" title="Find a task or page (⌘K)"><svg class="i"><use href="#i-search"/></svg><span class="st">Find a task or page</span><kbd>⌘K</kbd></button>
  <button class="btn pri newb" data-go="new-task" title="New task (N)"><svg class="i"><use href="#i-plus"/></svg><span class="lb">New task</span></button>
  <button class="btn ghost gbtn" data-go="ground-menu" aria-haspopup="true" title="Ground: Git, Skills, Workflows, Settings, plugin pages (G)"><svg class="i"><use href="#i-grid"/></svg><span class="lb">Ground</span><svg class="i dn"><use href="#i-down"/></svg></button>
`;
}
/* E2 and E10: the edge line, and the note that drops from the Tower station when a decision arrives. */
const EDGE=`<i class="edge" aria-hidden="true"></i>
  <a class="arrnote" data-go="tower" href="#tower-alert" role="status">
    <span class="row"><i class="g need"></i><span class="status t-amber">NEW DECISION</span><span class="grow"></span><span class="mono dim" style="font-size:11px">closes in 6 s</span></span>
    <b>Fix the flaky address validator test</b>
    <span class="sub">Permission · wants to run <span class="mono">pnpm db:reset --env test</span></span>
    <span class="row"><span class="linkbtn">Open in Tower ›</span><span class="grow"></span><span class="dim" style="font-size:11.5px">3 tasks need you now</span></span>
  </a>
`;
const CNAV=`<!-- concept navigator: not part of the design -->
<div class="cnav">
  <span class="cap">Easy</span>
  <select id="navsel" aria-label="Screen">
    <option value="bar">E1 Bar · approved and refined</option>
    <option value="tower-alert">E4 Tower · decisions</option><option value="tower-calm">E4 Tower · calm, return link</option><option value="tower-arrival">E2 Thread · a decision arrives</option>
    <option value="flight">E5 In flight</option><option value="flight-30">E5 In flight · 30 tasks</option>
    <option value="thread">E3 Thread · task list open</option><option value="thread-closed">E3 Thread · task list closed</option>
    <option value="settings">E6 Settings</option><option value="ground-menu">E6 Ground menu</option>
    <option value="switch">E8 Project switch</option><option value="hangar">E7 Hangar</option><option value="intake">E7 Intake</option>
    <option value="palette">Command palette</option><option value="new-task">New task</option>
    <option value="phone-tower">E9 Phone · Tower</option><option value="phone-thread">E9 Phone · Thread</option>
  </select>
  <button class="btn sm" id="navtheme">Light / dark</button>
  <span class="dim">keys 1–4</span>
</div>
`;
if(document.querySelector('.bar.easy')&&document.querySelector('.stage')){
  document.querySelector('.stage').insertAdjacentHTML('afterbegin',EDGE);
}
document.body.insertAdjacentHTML('beforeend',CNAV+ICONS);

/* A page holds only some screens. A missing target gets a detached element, so one script serves every page. */
const $=(q,el=document)=>el.querySelector(q)||document.createElement('div');
const esc=s=>s.replace(/&/g,'&amp;').replace(/</g,'&lt;');
const mode=a=>Object.entries(a.reduce((m,x)=>(m[x]=(m[x]||0)+1,m),{})).sort((x,y)=>y[1]-x[1])[0][0];
const ago=q=>q<1?'now':Math.round(q)+'m';

/* Invented data, the same tasks as the approved mockups.
 * a: degrees clockwise from 12 o'clock; q: minutes since the last output; sg: stage 0..3; o: the last output line. */
const STAGE=['Plan','Build','Verify','Deliver'];
const TASKS=[
 {c:'7638',t:'Speed up the manifest export',s:'run',a:262,q:11,sg:2,st:'Verify 3/4',o:'Ran pnpm bench export · 41 s, still over the target'},
 {c:'7634',t:'Webhook retries for carrier callbacks',s:'run',a:224,q:4,sg:2,st:'Verify 4/5',w:2,o:'Ran pnpm test webhooks/retry · 22 passed'},
 {c:'7640',t:'Rate shopping: add zone tables',s:'run',a:132,q:3,sg:1,st:'Build 3/5',w:3,o:'Sent @7640.2 review the surcharge math'},
 {c:'7631',t:'Batch label PDF rendering',s:'run',a:96,q:1.6,sg:1,st:'Build 2/5',o:'Edit src/labels/batch.ts +38 −4'},
 {c:'7642',t:'Dark mode for the tracking page',s:'run',a:42,q:.6,sg:0,st:'Plan 1/4',o:'Read 4 files in src/tracking/theme'},
 {c:'7619',t:'Customs form generator',s:'hold',a:334,q:48,sg:3,st:'Deliver',wait:'review',o:'Holding: review · PR #409'},
 {c:'7627',t:'Address autocomplete fallback',s:'hold',a:296,q:14,sg:3,st:'Deliver',wait:'CI 7/9',o:'Holding: CI 7/9 · PR #412'},
 {c:'7629',t:'Retry stuck pickups',s:'hold',a:196,q:9,sg:2,st:'Verify',wait:'timer 12m',o:'Holding: timer, 12m left'},
 {c:'7636',t:'Nightly rate sync',s:'hold',a:104,q:6,sg:1,st:'Build',wait:'workers',w:2,o:'Holding: 2 workers still run'},
 {c:'7622',t:'Add a carrier rate cache',s:'need',a:284,wait:'review'},
 {c:'7616',t:'Migrate label printing to the queue worker',s:'need',a:172,wait:'question'},
 {c:'7609',t:'Fix the flaky address validator test',s:'need',a:232,wait:'permission'},
];
/* 30 tasks: [code, title, state, stage (-1 = the workflow has no stages), position in the sector, quiet minutes, wait word] */
const T30=[
 ['7551','Reindex the shipment search','run',2,.62,19],['7566','Trim the label font subset','run',1,.28,14],['7638','Speed up the manifest export','run',2,.3,11],
 ['7675','Batch the tracking webhooks','run',1,.14,8.5],['7640','Rate shopping: add zone tables','run',1,.78,3],['7649','Rebase the customs branch','run',3,.72,5.5],
 ['7663','Fix the pickup time zone test','run',2,.47,4.9],['7658','Cover void labels with tests','run',2,.56,4.8],['7634','Webhook retries for carrier callbacks','run',2,.5,4.4],
 ['7679','Fix a typo in the tracking email','run',-1,.8,4],['7671','Plan the returns flow','run',0,.72,3],['7652','Open a PR for the address cache','run',3,.3,2.2],
 ['7661','Split the rates module','run',1,.47,2],['7655','Cache the carrier service list','run',1,.5,1.7],['7667','Type the quote response','run',1,.55,1.5],
 ['7631','Batch label PDF rendering','run',1,.45,1.4],['7677','Bump the date library','run',-1,.25,1.2],['7642','Dark mode for the tracking page','run',0,.4,.6],
 ['7627','Address autocomplete fallback','hold',3,.24,0,'CI'],['7644','Label reprint keeps customs data','hold',3,.27,0,'CI'],['7646','Outage banner','hold',3,.3,0,'CI'],['7650','Manifest weight units','hold',3,.33,0,'CI'],['7653','UTF-8 BOM in rate import','hold',3,.58,0,'CI'],
 ['7681','Regenerate the API docs','hold',-1,.5,0,'CI'],
 ['7619','Customs form generator','hold',3,.82,0,'review'],['7621','Void reason on labels','hold',3,.86,0,'review'],['7625','Keyboard navigation on tracking','hold',3,.9,0,'review'],
 ['7629','Retry stuck pickups','hold',2,.12,0,'timer'],['7657','Poll the carrier status feed','hold',2,.72,0,'timer'],
 ['7636','Nightly rate sync','hold',1,.2,0,'workers'],
].map(([c,t,s,sg,f,q,wait])=>({c,t,s,sg,q,wait,a:sg<0?-13+f*26:20+sg*80+f*80,st:sg<0?'One step':STAGE[sg],ns:sg<0}));

/* ---------- the scope, unchanged in look. Labels: only the selected task, by its title. ---------- */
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
  if(o.wedge)svg+=`<text class="sector" x="${R}" y="${R-face-8}" text-anchor="middle">ONE STEP</text>`;
  return svg+`<text x="${R+5}" y="${R+zone*.25+11}">now</text><text x="${R+5}" y="${R+zone*.6+11}">5m</text><text x="${R+5}" y="${R+zone+11}">15m</text><text x="${R+5}" y="${R+orbit+11}">HOLDING</text>`;
}
const blipRadius=(t,g)=>t.s==='run'? g.zone*(.16+.84*Math.min(t.q,15)/15) : t.s==='hold'? g.orbit : g.face*.985;
function scopeNodes(size,tasks,g,o){
  const nodes=[];
  for(const t of tasks){
    if(t.s==='need'&&!o.needs) continue;
    const [x,y]=polar(g.R,t.a,blipRadius(t,g)), p={t,x,y};
    const solo=!o.cluster||t.c===o.lock||t.c===o.hov;
    const n=solo?null:nodes.find(n=>!n.solo&&n.k===t.s&&Math.hypot(n.x-x,n.y-y)<size*.045);
    if(n){n.m.push(p);n.x=n.m.reduce((s,q)=>s+q.x,0)/n.m.length;n.y=n.m.reduce((s,q)=>s+q.y,0)/n.m.length}
    else nodes.push({k:t.s,solo,m:[p],x,y});
  }
  return nodes;
}
function clusterBlip(n,left,pos){
  const ts=n.m.map(p=>p.t), hold=n.k==='hold', word=mode(ts.map(t=>hold?t.wait:t.st));
  return `<button class="blip cl ${n.k} ${left?'left':''}" style="${pos}" title="${ts.length} tasks, ${hold?'holding: ':''}${word}. Click to show them in the list." aria-label="${ts.length} tasks, ${hold?'holding on':'running in'} ${word}">${ts.length}</button>`;
}
const STATE_WORD={run:'running',hold:'holding',need:'needs you'};
const blipFact=t=>t.s==='run'?`${t.st} · last output ${ago(t.q)==='now'?'now':ago(t.q)+' ago'}`:t.s==='hold'?`holding: ${t.wait}`:t.wait;
function taskBlip(t,left,pos,o){
  const isLock=o.lock===t.c, isHov=o.hov===t.c;
  const wing=t.w&&!o.mini?`<span class="wing">${'<i></i>'.repeat(t.w)}</span>`:'';
  const tip=isHov?`<span class="tip"><b>${esc(t.t)}</b><small>${blipFact(t)}</small></span>`:'';
  const cls=[t.s,t.ns?'ns':'',left?'left':'',isLock?'lock':'',isHov?'hov':''].join(' ');
  const lbl=isLock&&o.label?`<span class="lbl">${esc(t.t)}</span>`:'';
  return `<button class="blip ${cls}" data-c="${t.c}" style="${pos}" title="${esc(t.t)}" aria-label="${esc(t.t)}, ${STATE_WORD[t.s]}: ${blipFact(t)}"><i class="g ${t.s}"></i>${wing}${lbl}${tip}</button>`;
}
function scope(size,tasks,opts={}){
  const o={needs:true,lock:null,mini:false,wedge:false,cluster:false,hov:null,label:true,...opts};
  const R=size/2, g={R,face:R*.93,orbit:R*.80,zone:R*.66};
  const blips=scopeNodes(size,tasks,g,o).map(n=>{
    const left=n.x<R, pos=`left:${n.x.toFixed(1)}px;top:${n.y.toFixed(1)}px`;
    return n.m.length>1?clusterBlip(n,left,pos):taskBlip(n.m[0].t,left,pos,o);
  }).join('');
  return `<div class="scope easy ${o.mini?'mini':''} ${o.bare?'bare':''}" style="width:${size}px;height:${size}px">${scopeDial(size,g,o)}<div class="sweep"></div>${blips}</div>`;
}

/* ---------- E5: the In flight list. One row = title, stage bar, last output, time since the last output. ---------- */
function stageBar(t){
  if(t.ns)return `<span class="sbar one"><i class="now"></i></span>`;
  return `<span class="sbar">${[0,1,2,3].map(i=>`<i class="${i<t.sg?'done':i===t.sg?(t.s==='hold'?'held':'now'):''}"></i>`).join('')}</span>`;
}
const quietCls=t=>t.s==='run'&&t.q>=10?'late':'';
function flightRow(t,o){
  const cls=['frow',o.dense?'dense':'',t.c===o.lock?'sel':'',t.c===o.hov?'hov':''].join(' ');
  const out=o.dense?'':`<span class="out">${esc(t.o||'')}</span>`;
  const time=o.dense&&t.s==='hold'?t.wait:ago(t.q);
  return `<a class="${cls}" data-c="${t.c}"><i class="g ${t.s}"></i><span class="trunc tt"><span class="ttl">${esc(t.t)}</span>${out}</span>`+
    `<span class="stg">${stageBar(t)}<small>${t.st}</small></span><span class="tm ${quietCls(t)}">${time}</span></a>`;
}
const flightHead=(glyph,name,n,col)=>`<div class="fgh"><i class="g ${glyph}"></i>${name} · ${n}<span class="c1">Stage</span><span class="c2">${col}</span></div>`;
function flightList(tasks,o){
  const run=tasks.filter(t=>t.s==='run').sort((a,b)=>b.q-a.q), hold=tasks.filter(t=>t.s==='hold');
  return flightHead('run','Running',run.length,'Last output')+run.map(t=>flightRow(t,o)).join('')+
    flightHead('hold','Holding',hold.length,o.dense?'Waits for':'Last output')+hold.map(t=>flightRow(t,o)).join('');
}

/* ---------- E3: the task list beside a thread. Titles, not codes. ---------- */
const LIST=[
 ['Needs you',3,[['need','7616','Migrate label printing to the queue worker','question · waiting 14m'],['need','7622','Add a carrier rate cache','review · waiting 6m'],['need','7609','Fix the flaky address validator test','permission · waiting 2m']]],
 ['Working',9,[['run','7640','Rate shopping: add zone tables','last output 3m ago'],['run','7638','Speed up the manifest export','last output 11m ago'],['run','7634','Webhook retries for carrier callbacks','last output 4m ago'],
   ['run','7631','Batch label PDF rendering','last output 2m ago'],['run','7642','Dark mode for the tracking page','last output now'],['hold','7636','Nightly rate sync','holding: workers'],
   ['hold','7629','Retry stuck pickups','holding: timer 12m'],['hold','7627','Address autocomplete fallback','holding: CI 7/9'],['hold','7619','Customs form generator','holding: review']]],
 ['Finished',4,[['fail','7598','Upgrade the PDF engine to v9','failed · 38m ago',1],['ok','7603','Bulk void labels endpoint','finished · 12m ago',1],['ok','7611','Carrier logo sprites','finished · 25m ago',1],['ok','7590','Explain the rate mismatch on order 88213','finished · 1h ago',1]]],
];
const listRow=(r,on,fresh)=>`<a class="lrow ${r[1]===on?'on':''} ${r[4]?'unread':''} ${r[1]===fresh?'fresh':''}" data-go="thread" title="${esc(r[2])} · @${r[1]}"><i class="g ${r[0]}"></i><span class="ttl trunc">${esc(r[2])}</span><span class="f trunc">${r[1]===fresh?'permission · waiting now':r[3]}</span><span class="c">${r[1]===fresh?'<b class="new">NEW</b>':'@'+r[1]}</span></a>`;
function taskList(on,fresh){
  return LIST.map(([name,n,rows])=>`<div class="lgh">${name}<span class="n">${name==='Finished'?n+' unread':n}</span></div>`+rows.map(r=>listRow(r,on,fresh)).join('')).join('')+
    `<a class="lmore" data-go="hangar">7 read results are in Hangar ›</a><span class="grow" style="flex:1"></span>`+
    `<div class="lfoot"><span><kbd>J</kbd> <kbd>K</kbd> next, previous</span><span class="grow"></span><span><kbd>[</kbd> hide</span></div>`;
}

/* ---------- E7: Hangar and Intake rows in plain words. The title leads; the code is secondary (E12). ---------- */
$('#hangar-rows').innerHTML=[
 ['ok','7585','Paginate the shipments list API','PR #406 merged','2h ago','+231 −48 · claude sonnet · $1.02 · ran 41m'],
 ['ok','7581','Document the webhook signature check','PR #404 merged','3h ago'],
 ['ok','7577','Carrier outage: research status feeds','report · no code','3h ago'],
 ['fail','7572','Move address parsing to the new library','failed at Build · retried as a new task','5h ago'],
 ['ok','7570','Add a void reason to the labels table','PR #401 open · review required','6h ago'],
 ['ok','7566','Tracking page: show the estimated day','PR #399 merged','yesterday'],
 ['ok','7561','Stop the duplicate pickup emails','PR #397 merged','yesterday'],
].map(r=>`<div class="r3 ${r[5]?'sel':''}"><i class="g ${r[0]}"></i><span class="trunc">${r[2]}<span class="sub">${r[3]} · <span class="cd2">@${r[1]}</span></span>${r[5]?`<span class="hov-x">${r[5]}</span>`:''}</span><span class="meta">${r[4]}</span></div>`).join('');

const ISSUES=[
 ['431','Label reprint loses customs data','bug · area-labels','ready'],
 ['430','Zone tables for rate shopping','feature · area-rates','run','7640'],
 ['429','Show a carrier outage banner','feature · area-tracking','ready'],
 ['428','Webhook retries for carrier callbacks','bug · area-webhooks','run','7634'],
 ['426','Rate table import rejects a UTF-8 BOM','bug · area-rates','ready'],
 ['425','Bulk void labels','feature · area-labels','done','7603'],
 ['424','Add weight units to the manifest CSV','feature · area-export','ready'],
 ['422','Pickup window crosses midnight','bug · area-pickups','ready'],
 ['419','Reprice on address correction','feature · area-rates','blocked'],
 ['417','Tracking page: keyboard navigation','a11y · area-tracking','ready'],
];
const ISSUE_STATE={
  ready:(i,k)=>['<span class="status t-teal">READY</span>',k===0?'<button class="btn sm pri">Start task</button>':'<span class="linkbtn">Start task ›</span>'],
  run:i=>[`<span class="status t-violet"><i class="g run" style="width:7px;height:7px"></i> A TASK RUNS</span>`,'<span class="more">open the task</span>'],
  done:i=>[`<span class="status t-green">✓ TASK FINISHED</span>`,'<span class="more">open the result</span>'],
  blocked:i=>['<span class="status dim">– BLOCKED</span> <span class="mono dim">by #430</span>',''],
};
$('#issue-rows').innerHTML=ISSUES.map((i,k)=>{const [st,act]=ISSUE_STATE[i[3]](i,k);return `<div class="ir"><span class="num">#${i[0]}</span><span class="trunc">${i[1]}<span class="sub">${i[2]}</span></span><span>${st}</span><span class="act">${act}</span></div>`}).join('')+'<div class="ir" style="grid-template-columns:1fr"><span class="more" style="justify-self:start">2 more ready issues</span></div>';
$('#pr-rows').innerHTML=[
 ['ok','410','Bulk void labels endpoint','checks 9/9 ✓ · approved','<button class="btn sm pri">Merge</button>'],
 ['run','412','Address autocomplete fallback','checks 7/9 running','<span class="more">open the task</span>'],
 ['ok','409','Customs form generator','checks 9/9 ✓ · review required','<span class="linkbtn">Review ›</span>'],
 ['idle','414','Rate shopping: zone tables','draft · checks not started','<span class="more">open the task</span>'],
 ['fail','405','Pickup window validation','m.okafor · 2 checks failed · review required','<span class="linkbtn">Fix with a task ›</span>'],
 ['ok','401','Add a void reason to labels','checks 9/9 ✓ · review required','<span class="linkbtn">Review ›</span>'],
].map(p=>`<div class="r2"><i class="g ${p[0]}"></i><span class="code">#${p[1]}</span><span class="trunc">${p[2]}<span class="sub">${p[3]}</span></span><span>${p[4]}</span></div>`).join('');

/* ---------- render ---------- */
let lock='7640', hover=null;
function render(){
  const s=document.body.dataset.s, big=s==='flight-30';
  $('#scope-tower').innerHTML=scope(360,TASKS,{label:false,bare:true});
  $('#scope-calm').innerHTML=scope(440,TASKS,{needs:false,label:false,bare:true});
  const hov=hover||(big?'7551':null);
  $('#scope-flight').innerHTML=big?scope(400,T30,{lock,wedge:true,cluster:true,hov}):scope(400,TASKS,{needs:false,lock,hov});
  $('#flist').innerHTML=flightList(big?T30:TASKS,{lock,hov,dense:big});
  $('#tlist').innerHTML=taskList('7640',s==='tower-arrival'?'7609':null);
}
function renderBar(s){
  const bar=document.querySelector('.bar.easy');
  if(!bar||bar.dataset.fixed)return;
  bar.innerHTML=barHTML(document.body.classList.contains('calm')?{need:0}:{});
}
document.addEventListener('click',e=>{
  const b=e.target.closest('[data-c]');
  if(b&&b.closest('#st-flight')){lock=b.dataset.c;render();return}
  if(e.target.closest('[data-list]')){toggleList();return}
  const g=e.target.closest('[data-go]');
  if(g){e.preventDefault();const m={tower:document.body.classList.contains('calm')?'tower-calm':'tower-alert'};go(m[g.dataset.go]||g.dataset.go)}
});
/* E5: the list and the scope are linked. Hover a row and its dot is marked, and the reverse. */
document.addEventListener('mouseover',e=>{
  const b=e.target.closest('#st-flight [data-c]'), c=b?b.dataset.c:null;
  if(c===hover)return;
  hover=c;
  document.querySelectorAll('#st-flight [data-c]').forEach(el=>el.classList.toggle('hov',el.dataset.c===c));
});

/* ---------- routing ---------- */
const ST={'tower-alert':0,'tower-calm':0,flight:1,'flight-30':1,hangar:2,intake:3,switch:0,thread:1,'thread-closed':1,'tower-arrival':1,settings:9,'ground-menu':9,'new-task':1,palette:1,bar:9};
const PH={'phone-tower':0,'phone-thread':1};
/* screen id -> page file */
const PAGES={
 index:['tower-alert','tower-calm','flight','flight-30','hangar','intake','switch','new-task','palette'],
 thread:['thread','thread-closed','tower-arrival'],
 ground:['settings','ground-menu'],
 bar:['bar'],
 phone:['phone-tower','phone-thread'],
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
function markCurrent(s,i){
  document.querySelectorAll('.bar.easy:not([data-fixed]) .stn').forEach((e,k)=>k===i?e.setAttribute('aria-current','page'):e.removeAttribute('aria-current'));
  const gb=$('.bar.easy:not([data-fixed]) .gbtn');
  i===9&&s!=='bar'?gb.setAttribute('aria-current','page'):gb.removeAttribute('aria-current');
  gb.setAttribute('aria-expanded',s==='ground-menu');
  $('#projbtn').setAttribute('aria-expanded',s==='switch');
}
/* E3: the task list is open by default only when the reading column keeps 820 px beside it and the instruments:
 * 248 (list) + 24 + 820 + 24 (column and its gutters) + 288 (instruments) = 1,404 px. A toggle by the user wins. */
const LIST_OPEN_MIN=248+24+820+24+288;
let listChoice=null;
const listOpen=s=>s!=='thread-closed'&&(listChoice??innerWidth>=LIST_OPEN_MIN);
function toggleList(){
  listChoice=document.body.classList.contains('nolist');
  const s=document.body.dataset.s, t=listChoice?'thread':'thread-closed';
  s==='tower-arrival'||t===s?route():go(t);
}
function route(){
  const s=location.hash.slice(1)||PAGES[HERE][0];
  if(pageOf(s)!==HERE){go(s);return}
  const b=document.body, phone=s in PH, calm=s==='tower-calm'||s==='switch';
  b.dataset.s=s;
  b.classList.toggle('ph',phone);b.classList.toggle('desk',!phone);
  b.classList.toggle('calm',calm);b.classList.toggle('alert',!calm);
  b.classList.toggle('arrive',s==='tower-arrival');
  b.classList.toggle('nolist',!listOpen(s));
  document.querySelectorAll('[data-only]').forEach(e=>e.hidden=!e.dataset.only.split(' ').includes(s));
  if(!phone){
    const i=ST[s]??0;
    b.dataset.st=i;
    $('#track').style.setProperty('--i',i>3?0:i);
    renderBar(s);markCurrent(s,i);
  }
  $('#navsel').value=s;
  render();
}
addEventListener('hashchange',route);
addEventListener('resize',route);
$('#navsel').addEventListener('change',e=>go(e.target.value));
$('#navtheme').addEventListener('click',()=>document.documentElement.classList.toggle('light'));
/* Digits switch stations and do nothing else (E4). */
const KEYS={p:'switch',g:'ground-menu',n:'new-task','[':null};
function onKey(e){
  if(e.target.matches('input,select,textarea'))return;
  const order=['tower-alert','flight','hangar','intake'], s=document.body.dataset.s, k=e.key.toLowerCase();
  if(/^[1-4]$/.test(k))go(order[k-1]);
  else if(k==='escape')go(order[Math.min(3,ST[s]??0)]);
  else if(k==='['&&pageOf(s)==='thread')toggleList();
  else if(k==='k'&&(e.metaKey||e.ctrlKey)){e.preventDefault();go('palette')}
  else if(KEYS[k])go(KEYS[k]);
}
addEventListener('keydown',onKey);
route();
