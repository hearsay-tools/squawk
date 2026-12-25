// Writes the gallery: one self-contained page, images embedded as data URIs, no network.
// Usage: node gallery.mjs [out.html]. The default is four-stations-gallery.html in the temp directory.
// The page is about 2 MiB of generated data: do not commit it.
import { readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const A = name => ({ key: `a/${name}`, file: join(here, '..', 'fable', 'screenshots', `${name}.webp`) })
const R = name => ({ key: `r/${name}`, file: join(here, 'screenshots', `${name}.webp`) })
const pair = (approved, refined, caption) => ({ approved: A(approved), refined: R(refined), caption })
const one = (refined, caption, label = 'Refined') => ({ refined: R(refined), caption, label })

// [id, title, problem, change, cost, shots]
const ITEMS = [
  ['E1', 'The bar shows one count for each station',
    'About 13 count pills in three groups that look alike. The reader cannot tell which number is "here" and which is "other projects".',
    'One count for each station at most, one chip for the other projects ("◆ 2 ✕ 1 elsewhere"), and a visible search field. Hangar shows the failed count in red while a failed result is unread, else the unread count in green. The lock chip, the key hints, the branch and the healthy host leave the bar.',
    'The bar no longer shows the working count of other projects, the issue count, the last opened task, the branch or a healthy host. Below about 1,200 px the search field is a button.',
    [one('01-bar-desktop-dark', 'Reference screen. Each state shows the approved bar, then the refined bar.', 'Approved and refined')]],
  ['E2', 'One quiet line on the edge; it glows once when a decision arrives',
    'Two edge tabs with rotated text, one on a side that moves. The wide amber gradient never leaves, so the user learns to ignore it.',
    'A 4 px amber line on the left edge while tasks need you, on every page but Tower. A new decision makes the edge glow once for about 2 s. The words and the click target are the Tower station in the bar.',
    'The edge is not a button and carries no number. A failed result shows on the Hangar station only.',
    [pair('03-in-flight-desktop-dark', '05-flight-desktop-dark', 'Settled: one line on the left edge, no tabs.'),
     pair('06-thread-desktop-dark', '04-tower-arrival-desktop-dark', 'The moment a decision arrives: the glow, frozen at its peak. The note under Tower is E10.')]],
  ['E3', 'A thread has a task list with titles',
    'The 56 px rack lists marks and four-digit codes. People know a task by its title; nobody remembers 7634.',
    'A 248 px list in the groups Needs you, Working and Finished. Each row has the state glyph, the title, one muted fact and the code as secondary text. A header button and [ toggle it. J and K move between tasks.',
    '192 px more than the rack. The list is open by default only from 1,404 px window width, where the 820 px reading column and the 288 px instruments fit beside it. Below that it is closed until the user opens it.',
    [pair('06-thread-desktop-dark', '07-thread-desktop-dark', 'Open: the default at 1,404 px and wider.'),
     one('08-thread-closed-desktop-dark', 'Closed: the list takes no width. The button at the left of the thread header opens it.')]],
  ['E4', 'Tower is one focus column, and digits only switch stations',
    'A second column repeats the counts of the bar in six lines. The page says "calls". The keys 1 and 2 answer a question, but 1 to 4 also switch stations.',
    '"3 tasks need you", the first decision open, the others one row each. Answers are a list: ↑ ↓ move, Enter answers. After the last answer, calm Tower shows a link back to the task you came from. That link replaces the lock chip.',
    'The second answer takes two keys, not one. The In flight, Hangar, Intake and Hosts lines leave Tower.',
    [pair('01-overview-alert-desktop-dark', '02-tower-alert-desktop-dark', 'Decisions wait.'),
     pair('02-overview-calm-desktop-dark', '03-tower-calm-desktop-dark', 'Calm, with the return link.')]],
  ['E5', 'In flight shows the list and the scope together',
    'The scope is the default and the list is behind a Scope/Strips switch. The user must learn two encodings and a legend before a task can be found.',
    'No switch. The list has the title, a stage bar, the last output and the time since it; the quietest task is first. The scope is on the right. A row and its dot mark each other. The selected task has its detail under the scope, titled Lock.',
    'The scope shrinks from 590 px to 400 px and labels only the selected task. One more data field is needed: the last output line.',
    [pair('03-in-flight-desktop-dark', '05-flight-desktop-dark', '9 tasks.'),
     pair('11-flight-30-desktop-dark', '06-flight-30-desktop-dark', '30 tasks: one-line rows, the list scrolls, the scope clusters. The first row is under the pointer; its dot is marked.')]],
  ['E6', 'A Ground page has no tab row',
    'Three navigation levels: the bar, a 44 px tab row and the section list. The "‹ Tower Esc" link repeats the stations that the bar already has.',
    'A Ground page is the bar, with Ground marked as current, and the page. The Ground menu moves between Ground pages. A station click leaves.',
    'From one Ground page to another is two clicks, not one. 44 px of height come back.',
    [pair('14-settings-desktop-dark', '09-settings-desktop-dark', 'Settings keeps its section list as the first column.'),
     pair('08-page-map-desktop-dark', '10-ground-menu-desktop-dark', 'The Ground menu, open over Settings. The approved side is the page map that showed the menu.')]],
  ['E7', 'Aviation words name places; everything else is plain',
    'Too many new words at once: calls, strips, blips, airborne, landed, Apron, Departures, Arrivals, Autopilot.',
    'An aviation word names a place, the squawk code, the scope or the lock. All else is plain: task, decision, running, holding, finished, failed, unread results, issues, pull requests. A station page has the station name as an eyebrow and a plain heading.',
    'Less flavour. The words that the spec reserves (Apron, Departures, Arrivals, Autopilot) have no use in this variant.',
    [pair('04-hangar-desktop-dark', '12-hangar-desktop-dark', 'Hangar: "4 unread results", "Read results".'),
     pair('05-intake-desktop-dark', '13-intake-desktop-dark', 'Intake: "12 issues are ready for a task", "Pull requests", "Automations".')]],
  ['E8', 'The project switch leads with what needs you',
    'The panel lists projects by host. The projects that wait for the user are somewhere in that list.',
    'The first group is "Need you": other projects with a decision or an unread failed result, most urgent first. Then the other projects by host. One fact for each row. The search field has focus.',
    'A project that needs you is not under its host. "All projects" moves to the end. Digits do not choose a project.',
    [pair('07-project-switch-desktop-dark', '11-switch-desktop-dark', '')]],
  ['E9', 'Phone: one count for each tab',
    'The tab bar repeats the pill groups of the desktop bar.',
    'The tab bar follows E1. The top bar has the project switch with the chip, search and New task. Tower follows E4 and E7.',
    'The tab bar no longer shows finished and failed counts apart, or the issue count.',
    [pair('01-overview-alert-phone-dark', '14-phone-tower-phone-dark', 'Tower.'),
     pair('06-thread-phone-dark', '15-phone-thread-phone-dark', 'Thread: the title leads, the edge is a line without a gradient.')]],
  ['E10', 'Addition: a note says what arrived',
    'The glow of E2 says that something arrived, not what. The user must leave the page to learn if it can wait.',
    'For about 6 s a note hangs from the Tower station: the task title, the kind of decision and "Open in Tower". It never takes focus.',
    'It covers part of the page for a few seconds. It is one more transient part to build and test.',
    [one('04-tower-arrival-desktop-dark', 'The note under the Tower station, with the glow of E2.')]],
  ['E11', 'Addition: one page skeleton, the same sides in every state',
    'Approved Tower moves its main column from the left (decisions) to the right (calm). Each station opens with a different kind of heading.',
    'Every station starts the same way: station name as an eyebrow, a heading that states the count in plain words, one sentence. The main column is on the left in every state and the scope is on the right.',
    'The scope on calm Tower shrinks from 560 px to 440 px.',
    [pair('02-overview-calm-desktop-dark', '03-tower-calm-desktop-dark', 'Calm Tower keeps the main column on the left.')]],
  ['E12', 'Addition: the title leads in every row',
    'E3 fixes the thread list only. Tower rows, Hangar rows, the palette and the scope labels still start with the code.',
    'A row starts with the state glyph and the title. The code is the last, muted part of the second line. Issue and pull request numbers stay in front.',
    'A user who thinks in codes must look at the end of a row. The palette still finds a task by its code.',
    [pair('18-palette-desktop-dark', '16-palette-desktop-dark', 'The command palette, opened from the search field.')]],
  ['Light', 'The light theme',
    'The dark theme leads. The light theme must hold every refinement.',
    'The same four screens in the light theme.',
    'None.',
    [one('01-bar-desktop-light', 'The bar reference.', 'Approved and refined'),
     pair('01-overview-alert-desktop-light', '02-tower-alert-desktop-light', 'Tower.'),
     pair('03-in-flight-desktop-light', '05-flight-desktop-light', 'In flight.'),
     pair('06-thread-desktop-light', '07-thread-desktop-light', 'Thread.')]],
]

const images = {}
const uri = ({ key, file }) => {
  images[key] ??= `data:image/webp;base64,${readFileSync(file).toString('base64')}`
  return key
}
const esc = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;')
const figure = (shot, label, cls) =>
  `<figure class="${cls}"><figcaption>${label}</figcaption><button class="shot" data-img="${uri(shot)}" aria-label="${label} screenshot, enlarge"><img alt="${label} screenshot" data-img="${uri(shot)}"></button></figure>`
const shotRow = s => {
  const phone = s.refined.key.includes('-phone-')
  const body = s.approved
    ? `<div class="pair ${phone ? 'phone' : ''}">${figure(s.approved, 'Approved', 'old')}${figure(s.refined, 'Refined', 'new')}</div>`
    : `<div class="single">${figure(s.refined, s.label, 'new')}</div>`
  return body + (s.caption ? `<p class="caption">${esc(s.caption)}</p>` : '')
}
const section = ([id, title, problem, change, cost, shots]) => `
<section id="${id}">
  <header><span class="id">${id}</span><h2>${esc(title)}</h2></header>
  <dl><dt>Problem</dt><dd>${esc(problem)}</dd><dt>Change</dt><dd>${esc(change)}</dd><dt>Cost</dt><dd>${esc(cost)}</dd></dl>
  ${shots.map(shotRow).join('\n  ')}
</section>`

const body = ITEMS.map(section).join('\n')
const nav = ITEMS.map(([id]) => `<a href="#${id}">${id}</a>`).join('')
const css = `
:root{--bg:#f6f7f9;--card:#fff;--text:#161b26;--text2:#4a5364;--muted:#6b7385;--border:#d9dde5;--old:#6b7385;--new:#0f766e;--newbg:#e6f4f2;--amber:#8a5a00;--shadow:0 8px 30px rgba(15,23,42,.10)}
:root.dark{--bg:#15171b;--card:#1d2026;--text:#e6e8ec;--text2:#b4bac6;--muted:#8d95a3;--border:#30343c;--old:#8d95a3;--new:#5fd0c2;--newbg:#16302e;--amber:#f0c04a;--shadow:0 8px 30px rgba(0,0,0,.5)}
*{box-sizing:border-box;margin:0}
html{scroll-behavior:smooth;scroll-padding-top:64px}
body{background:var(--bg);color:var(--text);font:15px/1.55 system-ui,-apple-system,'Segoe UI',Roboto,'Helvetica Neue',sans-serif}
.top{position:sticky;top:0;z-index:5;display:flex;align-items:center;gap:6px;flex-wrap:wrap;padding:10px 24px;background:var(--bg);border-bottom:1px solid var(--border)}
.top b{margin-right:10px}
.top a{color:var(--text2);text-decoration:none;font:600 12.5px/1 ui-monospace,Menlo,monospace;padding:6px 8px;border-radius:6px}
.top a:hover{background:var(--card);color:var(--text)}
.top button{margin-left:auto;font:inherit;font-size:13px;color:var(--text);background:var(--card);border:1px solid var(--border);border-radius:8px;padding:6px 12px;cursor:pointer}
main{max-width:1500px;margin:0 auto;padding:28px 24px 80px}
.intro{max-width:860px;margin-bottom:8px}
.intro h1{font-size:28px;line-height:1.2;letter-spacing:-.01em;margin-bottom:10px}
.intro p{color:var(--text2);margin-bottom:10px}
.intro ul{color:var(--text2);padding-left:20px;margin-bottom:10px}
.intro li{margin-bottom:4px}
.intro strong{color:var(--text)}
section{padding:36px 0 8px;border-top:1px solid var(--border);margin-top:36px}
section header{display:flex;align-items:baseline;gap:12px;margin-bottom:12px}
.id{font:700 13px/1 ui-monospace,Menlo,monospace;color:var(--new);background:var(--newbg);padding:6px 8px;border-radius:6px;flex:none}
h2{font-size:21px;line-height:1.25;letter-spacing:-.01em}
dl{display:grid;grid-template-columns:84px minmax(0,1fr);gap:6px 14px;max-width:980px;margin-bottom:20px}
dt{font:600 11.5px/1.9 ui-monospace,Menlo,monospace;letter-spacing:.08em;text-transform:uppercase;color:var(--muted)}
dd{color:var(--text2)}
dd:nth-of-type(2){color:var(--text)}
.pair{display:grid;grid-template-columns:1fr 1fr;gap:18px;margin-top:14px}
.pair.phone{max-width:700px}
.single{margin-top:14px;max-width:calc(50% - 9px)}
#E1 .single,#Light .single{max-width:none}
figure{min-width:0}
figcaption{font:700 11.5px/1 ui-monospace,Menlo,monospace;letter-spacing:.1em;text-transform:uppercase;margin-bottom:8px;color:var(--old)}
figure.new figcaption{color:var(--new)}
.shot{display:block;width:100%;padding:0;border:1px solid var(--border);border-radius:10px;overflow:hidden;background:var(--card);cursor:zoom-in;box-shadow:var(--shadow)}
figure.new .shot{border-color:var(--new)}
.shot img{display:block;width:100%;height:auto}
.caption{color:var(--muted);font-size:13.5px;margin:8px 0 6px}
#zoom{position:fixed;inset:0;z-index:20;background:rgba(10,12,16,.88);display:none;align-items:center;justify-content:center;padding:20px;cursor:zoom-out}
#zoom.on{display:flex}
#zoom img{max-width:100%;max-height:100%;border-radius:8px}
@media (max-width:900px){.pair{grid-template-columns:1fr}.single{max-width:none}dl{grid-template-columns:1fr}}
`
const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Four stations: approved and ease-of-use variant, side by side</title>
<style>${css}</style>
</head>
<body>
<nav class="top"><b>Four stations</b>${nav}<button id="theme" type="button">Dark page</button></nav>
<main>
<div class="intro">
  <h1>Four stations: the approved mockups and the ease-of-use variant</h1>
  <p>The variant keeps the approved decisions: one bar, four stations with their names and order, Ground, the look, the scope, the new-task panel, the cards and the palette. It changes what a person must read, learn and remember before the first click.</p>
  <p>Each section states one problem and one change, then shows the approved screenshot on the left and the refined screenshot on the right. Click a picture to enlarge it. All content is invented.</p>
  <ul>
    <li><strong>E1 to E9</strong> are the refinements of the brief. <strong>E10 to E12</strong> are additions of the designer.</li>
    <li><strong>Adopted:</strong> the owner adopted E1 to E12 on 2026-12-25, with two corrections that these pictures include: the Hangar count ("✕ 1" while a failed result is unread, else "✓ 3") and the default-open width of the task list (1,404 px).</li>
    <li><strong>The test for each screen:</strong> can a person who has never seen the cockpit say within five seconds what needs them, and where to click?</li>
  </ul>
  <p>NOTES.md in the same directory has the full table, the open questions and what did not work.</p>
</div>
${body}
</main>
<div id="zoom" role="dialog" aria-label="Enlarged screenshot"><img alt="Enlarged screenshot"></div>
<script>
const IMG=${JSON.stringify(images)};
document.querySelectorAll('img[data-img]').forEach(i=>{i.src=IMG[i.dataset.img]});
const zoom=document.getElementById('zoom');
document.addEventListener('click',e=>{
  const s=e.target.closest('.shot');
  if(s){zoom.querySelector('img').src=IMG[s.dataset.img];zoom.classList.add('on');return}
  if(e.target.closest('#zoom'))zoom.classList.remove('on');
});
document.addEventListener('keydown',e=>{if(e.key==='Escape')zoom.classList.remove('on')});
const btn=document.getElementById('theme');
btn.addEventListener('click',()=>{const d=document.documentElement.classList.toggle('dark');btn.textContent=d?'Light page':'Dark page'});
</script>
</body>
</html>
`
const out = resolve(process.argv[2] ?? join(tmpdir(), 'four-stations-gallery.html'))
writeFileSync(out, html)
console.log(`${out}: ${Object.keys(images).length} images, ${(Buffer.byteLength(html) / 1048576).toFixed(2)} MiB`)
