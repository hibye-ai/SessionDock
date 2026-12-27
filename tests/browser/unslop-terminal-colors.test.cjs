'use strict';

// Real packaged renderer and xterm DOM, with immutable fixture output and in-page
// IPC only. Screenshots independently sample painted cell backgrounds; computed
// text color avoids treating font antialiasing pixels as the nominal foreground.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { before, after, test } = require('node:test');
const { chromium } = require('playwright');
const { createAppProtocol } = require('../../src/lib/app-protocol.cjs');
const { SessionStore } = require('../../src/lib/session-store.cjs');
const fixture = require('./theme-switch-fixture.cjs');
const version = require('../../package.json').version;

const root = path.resolve(__dirname, '../..');
const origin = 'https://sessiondock.invalid';
const proof = process.env.SD_UNSLOP_SCREENSHOTS;
const themes = ['graphite-teal', 'cobalt', 'amber', 'ice', 'sage', 'plum', 'neon'];
const modes = ['dark', 'light'];
const indexed = ['black','red','green','yellow','blue','magenta','cyan','white',
  'brightBlack','brightRed','brightGreen','brightYellow','brightBlue','brightMagenta','brightCyan','brightWhite'];
const ANSI_SHORT = ['Black','Red','Green','Yellow','Blue','Magenta','Cyan','White'];
const ink = { dark: '#f2c77a', light: '#244a80' };
const title = 'Terminal color check / fixture only';
const finished = 'End of color fixture.';
const searchIds = ['normal-error','grey-error','source-rgb'];
const focused = '.terminal-pane.active[data-renderer=dom]';
const profile = fixture.profiles.find(p => p.name === 'CORE-SW-01');
const terminalReport = [];
const luminance = c => c.slice(0,3).map(v=>v/255)
  .map(v=>v<=.04045?v/12.92:((v+.055)/1.055)**2.4)
  .reduce((n,v,i)=>n+v*[.2126,.7152,.0722][i],0);
const ratio = (a,b) => (Math.max(luminance(a),luminance(b))+.05)/(Math.min(luminance(a),luminance(b))+.05);
const difference = (a,b) => Math.max(...a.slice(0,3).map((x,i)=>Math.abs(x-b[i])));
const rounded = n => Number(n.toFixed(5));
const hex = c => '#'+c.slice(0,3).map(x=>Math.round(x).toString(16).padStart(2,'0')).join('');
const rgb = c => c.slice(1).match(/../g).map(s=>parseInt(s,16));
const esc = (codes,text) => codes ? '\x1b['+codes+'m'+text+'\x1b[0m' : text;
let browser;

before(async () => {
  assert.ok(fs.existsSync(path.join(root,'src/renderer/bundle.js')), 'Build with npm run build:renderer first.');
  browser = await chromium.launch({headless:true,executablePath:process.env.SD_CHROMIUM,
    args:['--disable-gpu','--disable-webgl','--disable-dev-shm-usage','--disable-background-networking',
      '--font-render-hinting=none','--disable-lcd-text']});
  if (proof) fs.mkdirSync(proof,{recursive:true});
});
after(async () => {
  if (proof) fs.writeFileSync(path.join(proof,'terminal-color-metrics.json'),JSON.stringify(terminalReport,null,2)+'\n');
  await browser?.close();
});

async function open(config, fn) {
  const { uiTheme, theme, terminalColorScheme='wind', terminalTransparency=0,
    runtimeTransparent=false, width=1280, height=720 } = config;
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'sd-terminal-color-fixture-'));
  const errors=[];
  let p;
  try {
    const settings=new SessionStore(dir).saveSettings({uiTheme,theme,terminalColorScheme,terminalTransparency,
      semanticColoring:true,updateCheckOnStartup:false,focusNewTab:true,copyOnSelect:false,
      fontFamily:'Liberation Mono',fontSize:15,lineHeight:1.15,
    });
    p=await browser.newPage({viewport:{width,height},deviceScaleFactor:1,colorScheme:theme,
      locale:'ko-KR',timezoneId:'Asia/Seoul',serviceWorkers:'block'});
    p.setDefaultTimeout(6500);
    const protocol=createAppProtocol(root);
    p.on('pageerror',e=>errors.push(e.message));
    await p.routeWebSocket(/.*/, ws=>{errors.push(ws.url());ws.close();});
    await p.route('**/*',async route=>{
      const url=new URL(route.request().url());
      if (url.origin!==origin) {errors.push(url.href);return route.abort();}
      const response=await protocol(new Request('sessiondock://app'+url.pathname+url.search,{method:route.request().method()}));
      if(response.status!==200) errors.push(url.pathname+' '+response.status);
      await route.fulfill({status:response.status,headers:Object.fromEntries(response.headers),
        body:Buffer.from(await response.arrayBuffer())});
    });
    await p.addInitScript('('+fixture.init+')('+JSON.stringify({profiles:[profile],folders:[profile.folder],settings,version})+');'+
      'const originalBootstrap=sessionDock.bootstrap;const originalWindowState=sessionDock.windowState;'+
      'sessionDock.windowState=async()=>({...await originalWindowState(),runtimeTransparent:'+runtimeTransparent+'});'+
      'sessionDock.bootstrap=async()=>({...await originalBootstrap(),windowState:await sessionDock.windowState()});');
    await p.goto(origin+'/src/renderer/index.html');
    await p.locator('body[data-ready=true]').waitFor();
    await p.locator('.session-row[data-session-id="'+profile.id+'"] .session-name').dblclick();
    await p.locator(focused+'[data-status=connected]').waitFor();
    await steady(p);
    const output=sample(theme);
    await p.evaluate(({name,data})=>demoIPC.send(name,data),{name:profile.name,data:output.vt});
    await p.waitForFunction(end=>sessionDockTest.text().includes(end),finished);
    await p.waitForFunction(()=>sessionDockTest.colors().decorations.some(
      row=>row.runs.some(run=>run.kind==='error')));
    await steady(p);
    await fn(p,output.probes);
    assert.deepEqual(await p.evaluate(()=>demoIPC.inputs),[],'no terminal input during color inspection');
    assert.deepEqual(await p.evaluate(()=>demoIPC.opened),[profile.name],'exactly one mock connection');
  } finally {
    await p?.close();
    fs.rmSync(dir,{recursive:true,force:true});
    assert.deepEqual(errors,[],'no renderer error or outbound request');
  }
}
async function steady(p) {
  await p.evaluate(async()=>{
    await document.fonts.ready;
    await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));
  });
}
function sample(mode) {
  const colors=[...ANSI_SHORT,...ANSI_SHORT.map(n=>'Bright '+n)];
  const probes=[], rows=[];
  const line=(...pieces)=>{
    let col=0;
    rows.push(pieces.map(piece=>{
      if(typeof piece==='string'){col+=piece.length;return piece;}
      const {label,sgr,...probe}=piece;
      probes.push({...probe,label,line:rows.length,col,len:label.length});
      col+=label.length;
      return esc(sgr,label);
    }).join(''));
  };
  const groups=(count,leading,make)=>{
    for(let i=0;i<count;i+=4) {
      const pieces=[i===0?leading.padEnd(8):'        '];
      for (let j=i;j<i+4;j++) {
        const swatch=make(j);
        pieces.push(swatch,' '.repeat(16-swatch.label.length));
      }
      line(...pieces);
    }
  };
  line(title);
  line();
  groups(16,'ANSI',i=>({id:'ansi-'+i,kind:'ansi',index:i,label:colors[i],sgr:i<8?30+i:90+i-8}));
  groups(8,'Bold',i=>({id:'bold-'+i,kind:'bold',index:i,label:colors[i],sgr:'1;'+(30+i)}));
  line();
  groups(16,'Fill',i=>({id:'bg-'+i,kind:'background',index:i,label:colors[i],sgr:'97;'+(i<8?40+i:100+i-8)}));
  line();
  const words=['ERROR','WARN','OK','192.0.2.9','42'];
  const kinds=['error','warning','success','address','number'];
  for(const [prefix,sgr] of [['normal',null],['grey',90]]) {
    const a=[(prefix==='normal'?'Log':'Grey').padEnd(8)];
    for(let i=0;i<words.length;i++)
      a.push({id:prefix+'-'+kinds[i],kind:'semantic',semantic:kinds[i],label:words[i],sgr},'   ');
    line(...a);
  }
  line('Device  ',{id:'source-rgb',kind:'source',label:'ERROR',sgr:'38;2;'+rgb(ink[mode]).join(';')},
    '  ',{id:'source-ansi',kind:'source',label:'WARN',sgr:31},
    '  ',{id:'source-fill',kind:'source',label:'OK',sgr:'97;44'},
    '  ',{id:'source-italic',kind:'source',label:'WARN',sgr:3},
    '  ',{id:'source-reverse',kind:'source',label:'OK',sgr:7});
  line('Copy    ',{id:'plain',kind:'plain',label:'ready and waiting'});
  line(finished);
  return {probes,vt:'\x1b[2J\x1b[H\x1b[0m'+rows.join('\r\n')};
}
async function painted(p,probes) {
  // Geometry and actual xterm colors are read, not altered. The probe ANSI data
  // uses ASCII to keep logical cell and DOM offsets directly comparable.
  return p.evaluate(({probes,title})=>{
    const model=sessionDockTest.colors(),box=document.querySelector('.terminal-pane.active');
    const rows=[...box.querySelectorAll('.xterm-rows > div')];
    const start=model.lines.findIndex(row=>row.text===title);
    if(start<0)throw new Error('Fixture title must remain in the visible, unwrapped terminal viewport.');
    const canvas=document.createElement('canvas');canvas.width=canvas.height=1;
    const ctx=canvas.getContext('2d',{willReadFrequently:true});
    function rgba(color) {
      const m=color.match(/^rgba?\((.*)\)$/);
      if(m)return m[1].split(',').map(Number).concat([1]).slice(0,4);
      ctx.clearRect(0,0,1,1);ctx.fillStyle='#000';ctx.fillStyle=color;
      ctx.fillRect(0,0,1,1);
      return [...ctx.getImageData(0,0,1,1).data].map((v,i)=>i===3?v/255:v);
    }
    const over=(f,b)=>f.slice(0,3).map((v,i)=>v*f[3]+b[i]*(1-f[3])).concat(1);
    const rect=(node)=>{const r=node.getBoundingClientRect();return {x:r.x,y:r.y,w:r.width,h:r.height};};
    const inside=(r,x,y)=>x>=r.x && x<r.x+r.w && y>=r.y && y<r.y+r.h;
    const selections=[...box.querySelectorAll('.xterm-selection > div')].map(e=>({rect:rect(e),color:rgba(getComputedStyle(e).backgroundColor)}));
    const outlines=[...box.querySelectorAll('.xterm-find-result-decoration')].map(e=>{
      const c=getComputedStyle(e);
      return {rect:rect(e),role:e.style.outline.includes('--sd-find-current')?'current':
        e.style.outline.includes('--sd-find-match')?'match':'unknown',
        color:rgba(c.outlineColor),width:parseFloat(c.outlineWidth),style:c.outlineStyle};
    });
    const reads=Object.fromEntries(probes.map(probe=>{
      const row=model.lines[start+probe.line];
      if(row?.text.slice(probe.col,probe.col+probe.len)!==probe.label)
        throw new Error(probe.id+' missing or wrapped: '+row?.text);
      const rowDOM=rows[start+probe.line];
      let n=probe.col,span;
      for (const candidate of rowDOM?.children||[]) {
        if(n<candidate.textContent.length) {span=candidate;break;}
        n-=candidate.textContent.length;
      }
      if(!span)throw new Error(probe.id+' has no rendered text span');
      const range=document.createRange();range.setStart(span.firstChild,n);range.setEnd(span.firstChild,n+1);
      const r=range.getBoundingClientRect(),cell=rowDOM.getBoundingClientRect();
      const g={x:r.x,y:cell.y,w:r.width,h:cell.height};
      const x=g.x+g.w/2,y=g.y+g.h/2;
      if(g.w<=0||g.h<=0||x<=0||x>=innerWidth||y<=0||y>=innerHeight)throw new Error(probe.id+' is not visible');
      const layers=[];for(let e=span.parentElement;e;e=e.parentElement)layers.unshift(e);
      const styles=layers.map(e=>getComputedStyle(e));
      const under=styles.reduce((bg,s)=>over(rgba(s.backgroundColor),bg),[255,255,255,1]);
      const selection=selections.find(s=>inside(s.rect,x,y))?.color;
      const style=getComputedStyle(span), surface=rgba(style.backgroundColor);
      const bg=over(surface,selection?over(selection,under):under);
      const fg=rgba(style.color);
      fg[3]*=styles.reduce((a,s)=>a*Number(s.opacity),Number(style.opacity));
      const semantic=model.decorations.find(r=>r.row===row.row)?.runs.find(r=>probe.col>=r.x&&probe.col<r.x+r.width)||null;
      return [probe.id,{...probe, row:row.row,g,foreground:over(fg,bg),bg,under,selection:selection||null,
        outlines:outlines.filter(o=>inside(o.rect,x,y)), cells:row.cells.slice(probe.col,probe.col+probe.len),
        semantic,bold:span.classList.contains('xterm-bold')}];
    }));
    return {reads,theme:model.theme,ratio:sessionDockTest.options().minimumContrastRatio,
      workspace:rgba(getComputedStyle(document.getElementById('terminal-workspace')).backgroundColor),
      rawOverride:document.body.style.getPropertyValue('--terminal-surface').trim(),
      defaultSurface:document.body.hasAttribute('data-ui-default-terminal'),
      counter:document.getElementById('search-result').textContent,
      liveCounter:document.getElementById('search-result').getAttribute('aria-live')};
  },{probes,title});
}
// Most frequent interior color around each glyph; exclude outer pixel edges
// so the search outline does not enter the sample.
// xterm's outline, if present, is outside the cell. All screenshots/DPR are
// 1:1, and CSS alpha is measured against Chromium's actual output.
async function pixels(p,reading,saveName,{preserveAlpha=false}={}) {
  const image=await p.screenshot({animations:'disabled',caret:'hide',omitBackground:preserveAlpha});
  if (proof&&saveName)fs.writeFileSync(path.join(proof,'terminal-color-'+saveName+'.png'),image);
  const samples=Object.fromEntries(Object.entries(reading.reads).map(([k,v])=>[k,v.g]));
  return p.evaluate(async({png,samples,preserveAlpha})=>{
    const bytes=Uint8Array.from(atob(png),c=>c.charCodeAt(0));
    const source=await createImageBitmap(new Blob([bytes],{type:'image/png'}));
    const canvas=document.createElement('canvas');canvas.width=source.width;canvas.height=source.height;
    const ctx=canvas.getContext('2d',{willReadFrequently:true});ctx.drawImage(source,0,0);
    const data=ctx.getImageData(0,0,canvas.width,canvas.height).data;source.close();
    return Object.fromEntries(Object.entries(samples).map(([id,r])=>{
      const hits=new Map();
      for(let y=Math.ceil(r.y+2);y<Math.floor(r.y+r.h-2);y++)for(let x=Math.ceil(r.x+1);x<Math.floor(r.x+r.w-1);x++){
        const i=(y*canvas.width+x)*4;
        const key=data[i]*16777216+data[i+1]*65536+data[i+2]*256+data[i+3];
        hits.set(key,(hits.get(key)||0)+1);
      }
      // With a transparent background, glyph coverage can only increase the
      // alpha. Use the least-alpha pixels so anti-aliasing is never mistaken
      // for the sampled background itself.
      const best=[...hits].sort((a,b)=>(preserveAlpha?(a[0]&255)-(b[0]&255):0)||b[1]-a[1])[0];
      if(!best)throw new Error(id+' yielded no screenshot pixels');
      return [id,[best[0]>>>24,(best[0]>>>16)&255,(best[0]>>>8)&255,best[0]&255]];
    }));
  },{png:image.toString('base64'),samples,preserveAlpha});
}
function assess(failures,key,state,meta,sampled,threshold=4.5) {
  const text={};
  for (const [id,m] of Object.entries(meta.reads)) {
    const actual=sampled[id],cr=ratio(m.foreground,actual);
    if (difference(m.bg,actual)>2) failures.push(key+' '+state+' '+id+' computed '+hex(m.bg)+' raster '+hex(actual));
    if (cr<threshold) failures.push(key+' '+state+' '+id+' text contrast '+rounded(cr)+' ('+hex(m.foreground)+' on '+hex(actual)+')');
    text[id]={kind:m.kind,fg:hex(m.foreground),bg:hex(actual),contrast:rounded(cr),selected:!!m.selection};
  }
  return text;
}
function border(failures,key,read,sample,base,details) {
  if(!read || !sample || !base)return;
  const active=read.outlines.find(x=>x.role==='current');
  const match=read.outlines.find(x=>x.role==='match');
  for(const o of active?[active]:match?[match]:[]) {
    const inner=ratio(o.color,sample),outer=ratio(o.color,base);
    if(o.style==='none'||!o.width||Math.min(inner,outer)<3)
      failures.push(key+' '+read.id+' '+o.role+' outline '+rounded(inner)+' inside, '+rounded(outer)+' outside');
    details.push({id:read.id,role:o.role,color:hex(o.color),width:o.width,inside:rounded(inner),outside:rounded(outer)});
  }
}
const keep=(probes, ids)=>probes.filter(p=>ids.includes(p.id));
function select(position,p) {
  return p.evaluate(({row,col,len})=>sessionDockTest.select(col,row,len),position);
}

test('opaque Wind: glyphs, explicit ANSI backgrounds, semantics, search and selection in all 14 combinations', {timeout:150000},async()=>{
  const failures=[];
  for (const uiTheme of themes)for(const mode of modes) {
    const key=uiTheme+'-'+mode;
    await open({uiTheme,theme:mode},async(p,probes)=>{
      const observed=await painted(p,probes);
      const reference=await pixels(p,observed,key==='graphite-teal-dark'?'ansi-dark':
        key==='ice-light'?'ansi-light':null);
      const result={theme:key,renderer:'Chromium xterm DOM',optionMinimum:observed.ratio,
        palette:{},base:assess(failures,key,'base',observed,reference),find:{},borders:[],manual:{}};
      terminalReport.push(result);
      const complain=(pass,msg)=>{if(!pass)failures.push(key+' '+msg);};
      const read=id=>observed.reads[id];
      for(let i=0;i<16;i++) {
        const ansi=read('ansi-'+i), fill=read('bg-'+i);
        result.palette[i]=observed.theme[indexed[i]];
        complain(ansi.cells.every(c=>c.fg===i&&!c.fgDefault&&c.bgDefault),'buffer ANSI slot '+i);
        complain(fill.cells.every(c=>!c.bgDefault),'buffer explicit fill slot '+i);
        complain(hex(reference[fill.id])===result.palette[i],'SGR fill '+i+' changed from actual palette option');
        if(i<8){
          const bold=read('bold-'+i),bright=read('ansi-'+(i+8));
          complain(bold.bold&&bold.cells.every(c=>c.fg===i),'bold preserves ANSI slot '+i+' in buffer');
          complain(hex(bold.foreground)===hex(bright.foreground),'bold ANSI '+i+' renders as bright slot '+(i+8));
        }
      }
      for(const m of Object.values(observed.reads).filter(x=>x.kind==='semantic'))
        complain(m.semantic?.kind===
          probes.find(p=>p.id===m.id).semantic, 'missing semantic category '+m.id);
      for(const m of Object.values(observed.reads).filter(x=>x.kind==='source'))
        complain(!m.semantic,'explicit color/fill/reverse/italic picked up semantic color '+m.id);
      complain(read('source-rgb').cells.every(c=>c.fg===parseInt(ink[mode].slice(1),16)),'truecolor buffer changed');
      complain(hex(read('source-rgb').foreground)===ink[mode],'already-readable truecolor visually changed');

      const searchSet=keep(probes,[...searchIds,'normal-warning','grey-warning','plain']);
      await p.locator('#terminal-search').click();
      const input=p.locator('#terminal-search-input');
      await input.fill('ERROR');
      const renderedCount=p.locator('#search-result');
      await p.waitForFunction(()=>/^[1-3] \/ 3$/.test(document.getElementById('search-result').textContent));
      await p.mouse.move(1,1);await steady(p);
      const hit=await painted(p,searchSet);
      const raster=await pixels(p,hit,key==='cobalt-dark'?'find-dark':key==='ice-light'?'find-light':null);
      result.find=assess(failures,key,'find',hit,raster);
      complain(hit.liveCounter==='polite','search has no live result count');
      const current=searchIds.filter(id=>hit.reads[id].outlines.some(o=>o.role==='current'));
      const matching=searchIds.filter(id=>hit.reads[id].outlines.some(o=>o.role==='match'));
      result.findCounter=hit.counter;
      complain(current.length===1&&matching.length===3,'search current/all outlines ('+current.length+'/'+matching.length+')');
      for(const id of searchIds) {
        const active=id===current[0], m=hit.reads[id];
        const width=m.outlines.find(o=>o.role===(active?'current':'match'))?.width;
        complain(width===(active?2:1),id+' search role shape/width (expected '+(active?'2':'1')+'px)');
        complain(!!m.selection===active,id+' search current differs from other results via selection fill');
        complain(JSON.stringify(m.cells)===JSON.stringify(read(id).cells),id+' contents or attributes changed during search');
        border(failures,key,m,raster[id],reference[id],result.borders);
      }
      for(const id of ['normal-warning','grey-warning','plain'])
        complain(!hit.reads[id].outlines.length&&!hit.reads[id].selection,id+' unrelated text has a search mark');

      // Move the truly active outline via the real Previous/Next controls.
      await p.locator('#find-next').click();await steady(p);
      complain(await renderedCount.textContent()!==hit.counter,'next match did not advance');
      await p.locator('#find-previous').click();await steady(p);
      complain(await renderedCount.textContent()===hit.counter,'previous did not restore original match');

      // Select another result using the already-existing xterm test interface,
      // leaving search active. The result navigation, selection and semantic
      // rules must not rewrite the original cells.
      const overlapping=['normal-error','grey-error'].find(id=>id!==current[0]);
      await p.locator(focused+' .xterm-helper-textarea').focus();
      await select(hit.reads[overlapping],p);await steady(p);
      const crossed=await painted(p,searchSet), crossPixels=await pixels(p,crossed);
      result.overlap=assess(failures,key,'overlap',crossed,crossPixels);
      complain(!!crossed.reads[overlapping].selection,'manual selection did not reach other result');
      complain(crossed.reads[overlapping].outlines.some(o=>o.role==='match'),'ordinary search outline disappears under manual selection');
      border(failures,key+' overlap',crossed.reads[overlapping],crossPixels[overlapping],reference[overlapping],result.borders);
      complain(JSON.stringify(crossed.reads[overlapping].cells)===JSON.stringify(read(overlapping).cells),'overlap mutated buffer');
      complain(crossed.reads[overlapping].semantic?.kind==='error','semantic layer dropped during overlap');

      // Close search without erasing the unrelated selection the user made.
      await p.locator('#close-terminal-search').click();
      await steady(p);
      const afterClose=await painted(p,searchSet);
      complain(!!afterClose.reads[overlapping].selection,'closing search erased an independent text selection');
      complain(Object.values(afterClose.reads).every(m=>!m.outlines.length),'closing search left visible outlines');
      await select(read('grey-error'),p);await steady(p);
      const only=await painted(p,searchSet), onlyPixels=await pixels(p,only,key==='graphite-teal-dark'?'selection-dark':null);
      result.manual=assess(failures,key,'selected',only,onlyPixels);
      complain(!!only.reads['grey-error'].selection&&only.reads['grey-error'].outlines.length===0,'standalone selection and search not separate');
      result.selectionFill=rounded(ratio(onlyPixels['grey-error'],reference['grey-error']));
      complain(difference(onlyPixels['grey-error'],reference['grey-error'])>=12,'cannot visually distinguish selection from untreated text');
      complain(JSON.stringify(only.reads['grey-error'].cells)===JSON.stringify(read('grey-error').cells),'selection mutated cells');
    });
  }
  assert.deepEqual(failures,[],'Rendered measurement failures: '+failures.slice(0,8).join(' | '));
});

test('custom SecureCRT color options and 27% transparency are not overridden by any window theme', {timeout:120000},async()=>{
  const baseline={};
  const failures=[];
  for(const mode of modes)for(const uiTheme of themes) {
    const key=uiTheme+'-'+mode;
    await open({uiTheme,theme:mode,terminalColorScheme:'securecrt',terminalTransparency:27,
      runtimeTransparent:true},async(p,probes)=>{
      const observed=await painted(p,keep(probes,['ansi-1','source-rgb','plain']));
      const native=mode==='dark'?'#000000':'#ffffff';
      assert.equal(observed.rawOverride,native+'ba',key);
      assert.equal(hex(observed.workspace),native,key+' workspace');
      assert.ok(Math.abs(observed.workspace[3]-0.7294)<0.004,key+' workspace alpha '+observed.workspace[3]);
      assert.equal(observed.theme.background,native+'00',key+' transparent xterm backed by CSS');
      assert.equal(observed.theme.red,'#a00000',key+' user-chosen palette option');
      assert.equal(observed.defaultSurface,false,key+' cannot paint UI default over a chosen tone/alpha');
      assert.equal(observed.ratio,mode==='dark'?4.5:7,key+' chosen palette keeps established xterm contrast behavior');
      if(baseline[mode])assert.deepEqual(observed.theme,baseline[mode],key+' color options unchanged by chrome');
      else baseline[mode]=observed.theme;
      const capture=key==='ice-light'?'custom-light':uiTheme==='amber'?'custom-'+key:null;
      const actual=await pixels(p,observed,capture,{preserveAlpha:true});
      const measurements={};
      for(const [id,entry] of Object.entries(observed.reads)){
        if(hex(actual[id])!==native||Math.abs(actual[id][3]-186)>1)
          failures.push(key+' PNG '+id+': RGBA('+actual[id].join(',')+')');
        measurements[id]={fg:hex(entry.foreground),bg:hex(actual[id]),alpha:actual[id][3]};
      }
      terminalReport.push({theme:key,custom:'SecureCRT / 27%',surface:observed.workspace,color:observed.theme.red,measurements});
    });
  }
  // Nonzero Wind also skips UI surface repaint, and mock nontransparent native
  // windows retain (but do not apply) the same requested alpha until restarted.
  for(const runtimeTransparent of [true,false])await open({uiTheme:'cobalt',theme:'dark',
    terminalTransparency:27,runtimeTransparent},async(p,probes)=>{
    const actual=await painted(p,keep(probes,['plain']));
    assert.equal(actual.defaultSurface,false);
    assert.equal(actual.rawOverride,runtimeTransparent?'#1c1c1cba':'#1c1c1cff');
    assert.ok(Math.abs(actual.workspace[3]-(runtimeTransparent?186/255:1))<0.004);
  });
  assert.deepEqual(failures,[],'the fixture PNG must retain the original background and 186/255 alpha');
});

test('switching chrome retains the explicit indexed color supplied by output and an opaque SGR fill stays below passive search',async()=>{
  await open({uiTheme:'graphite-teal',theme:'light',terminalColorScheme:'securecrt'},async(p,probes)=>{
    // Set an indexed color via an isolated sample OSC 4 frame. The fixture never
    // requests a response or sends keys/commands to a device.
    await p.evaluate(name=>demoIPC.send(name,'\x1b]4;4;rgb:31/5c/91\x07'),profile.name);
    await p.waitForFunction(()=>[...document.querySelectorAll('.terminal-pane.active .xterm-bg-4')]
      .some(n=>getComputedStyle(n).backgroundColor==='rgb(49, 92, 145)'));
    const selected=keep(probes,['bg-4','bg-12','source-fill','source-rgb']);
    const before=await painted(p,selected),initial=await pixels(p,before);
    assert.equal(hex(initial['bg-4']),'#315c91');
    assert.equal(hex(initial['source-fill']),'#315c91');
    await p.locator('#open-settings').click();
    await p.locator('[data-settings-page=appearance]').click();
    await p.locator('.ui-theme-card[data-option-theme=plum]').click();
    await p.locator('#settings-apply').click();
    await p.locator('body[data-ui-theme=plum]').waitFor();
    await p.locator('#settings-dialog[open]').waitFor({state:'hidden'});
    await steady(p);
    const changed=await painted(p,selected),after=await pixels(p,changed);
    assert.deepEqual(changed.theme,before.theme,'window chrome did not replace the configured ANSI options');
    assert.deepEqual(after,initial,'window chrome did not reset the live indexed override or fill');
    assert.deepEqual(changed.reads['source-rgb'].cells,before.reads['source-rgb'].cells);
    assert.equal(hex(changed.reads['source-rgb'].foreground),ink.light);

    await p.locator('#terminal-search').click();
    await p.locator('#terminal-search-input').fill('OK');
    await p.waitForFunction(()=>/^[1-4] \/ 4$/.test(document.getElementById('search-result').textContent));
    await p.waitForFunction(()=>document.querySelectorAll('.terminal-pane.active .xterm-find-result-decoration').length===5);
    await steady(p);
    let marked=await painted(p,selected);
    if(marked.reads['source-fill'].outlines.some(o=>o.role==='current')){
      await p.locator('#find-next').click();await steady(p);marked=await painted(p,selected);
    }
    assert.ok(marked.reads['source-fill'].outlines.some(o=>o.role==='match'),JSON.stringify(marked.reads['source-fill']));
    assert.equal(marked.reads['source-fill'].selection,null);
    assert.equal(hex((await pixels(p,marked))['source-fill']),'#315c91','passive search does not replace explicit ANSI fill');
    assert.deepEqual(marked.reads['source-fill'].cells,before.reads['source-fill'].cells);
    terminalReport.push({theme:'graphite-teal-light to plum-light',custom:'SecureCRT / OSC palette index 4',
      fill:'#315c91',unchangedAfterChromeSwitch:true,unchangedDuringPassiveSearch:true});
  });
});

test('Graphite and Neon restore transparent terminals only after the last dialog closes', async () => {
  for (const uiTheme of ['graphite-teal', 'neon']) {
    await open({uiTheme,theme:'dark',terminalColorScheme:'securecrt',
      terminalTransparency:27,runtimeTransparent:true}, async p => {
      await p.evaluate(() => document.querySelector('.menu-popup [data-command="keymap"]').click());
      await p.waitForSelector('#keymap-dialog[open]');
      const result = await p.evaluate(() => {
        const keymap = document.getElementById('keymap-dialog');
        const message = document.getElementById('message-dialog');
        const workspace = document.getElementById('terminal-workspace');
        const color = () => getComputedStyle(workspace).backgroundColor;
        const single = color();
        message.showModal();
        const both = color();
        message.close();
        const remaining = color();
        keymap.close();
        return { single, both, remaining, restored:color(),
          nested:[...document.querySelectorAll('dialog')].filter(d => d.parentNode !== document.body).map(d => d.id) };
      });
      assert.deepEqual(result.nested, []);
      assert.match(result.single, /^rgb\(/, uiTheme);
      assert.equal(result.both, result.single);
      assert.equal(result.remaining, result.single);
      assert.match(result.restored, /^rgba\(0, 0, 0, 0\.7/, uiTheme);
    });
  }
});

test('Neon colors the Classic quick-connect focus ring without moving or intercepting the field', async () => {
  await open({uiTheme:'neon',theme:'dark'}, async p => {
    const address = p.locator('#connection-address');
    const field = p.locator('.connection-field');
    const before = await field.boundingBox();
    const border = () => field.evaluate(el => getComputedStyle(el).borderTopColor);
    const idle = await border();
    await address.click();
    assert.ok(await address.evaluate(el => el === document.activeElement));
    assert.equal(await border(), 'rgb(65, 156, 255)');
    assert.notEqual(await border(), idle);
    assert.deepEqual(await field.boundingBox(), before);
    const protocol = p.locator('#connection-protocol');
    await protocol.focus();
    assert.equal(await border(), 'rgb(65, 156, 255)');
    await p.locator('#session-search').focus();
    assert.equal(await border(), idle);
    assert.deepEqual(await field.boundingBox(), before);
  });
});

test('opaque Wind retains OSC 4 across a UI palette switch and OSC 104 resets to the active palette', async()=>{
  await open({uiTheme:'graphite-teal',theme:'light',terminalColorScheme:'wind'},async(p,probes)=>{
    const selected = keep(probes,['bg-4','bg-12']);
    const sample = async () => {
      await steady(p);
      const view = await painted(p,selected);
      const image = await pixels(p,view);
      return { blue:hex(image['bg-4']), bright:hex(image['bg-12']), theme:view.theme };
    };
    const send = frame => p.evaluate(([name,data])=>demoIPC.send(name,data),[profile.name,frame]);
    await send('\x1b]4;4;rgb:31/5c/91\x07');
    assert.equal((await sample()).blue,'#315c91');
    await p.locator('#open-settings').click();
    await p.locator('[data-settings-page=appearance]').click();
    await p.locator('.ui-theme-card[data-option-theme=plum]').click();
    await p.locator('#settings-apply').click();
    await p.locator('body[data-ui-theme=plum]').waitFor();
    await p.locator('#settings-dialog[open]').waitFor({state:'hidden'});
    const changed = await sample();
    assert.equal(changed.blue,'#315c91');
    assert.equal(changed.bright,changed.theme.brightBlue);
    await send('\x1b]104;4\x07');
    assert.equal((await sample()).blue,changed.theme.blue);
  });
});

test('OSC foreground, background and cursor survive a palette change and reset to its defaults', async () => {
  await open({uiTheme:'cobalt', theme:'dark'}, async p => {
    // Capture only color query replies in the in-page fixture. No device connection.
    await p.evaluate(() => {
      const input = sessionDock.input;
      demoIPC.replies = [];
      sessionDock.input = async (id, data) => {
        const match = /^\x1b\](1[012]);rgb:([a-f\d]{4})\/([a-f\d]{4})\/([a-f\d]{4})\x1b\\$/i.exec(data);
        if (!match) return input(id, data);
        demoIPC.replies.push([Number(match[1]), '#' + match.slice(2).map(c => c.slice(0,2)).join('').toLowerCase()]);
      };
    });
    const send = frames => p.evaluate(([name,frames]) =>
      demoIPC.send(name,frames.map(s => '\x1b]' + s + '\x07').join('')), [profile.name,frames]);
    const read = async () => {
      await send(['10;?', '11;?', '12;?']);
      await p.waitForFunction(() => demoIPC.replies.length >= 3);
      return p.evaluate(() => demoIPC.replies.splice(0));
    };
    const specified = [[10,'#c4dbeb'],[11,'#112335'],[12,'#feb070']];
    await send(specified.map(([id,color]) => id + ';' + color));
    assert.deepEqual(await read(), specified);
    await p.locator('#open-settings').click();
    await p.locator('[data-settings-page=appearance]').click();
    await p.locator('.ui-theme-card[data-option-theme=neon]').click();
    await p.locator('#settings-apply').click();
    await p.locator('body[data-ui-theme=neon]').waitFor();
    await p.locator('#settings-dialog[open]').waitFor({state:'hidden'});
    assert.deepEqual(await read(), specified);
    const theme = await p.evaluate(() => sessionDockTest.colors().theme);
    await send(['110', '111', '112']);
    assert.deepEqual(await read(), [[10,theme.foreground],[11,theme.background.slice(0,7)],[12,theme.cursor]]);
  });
});
