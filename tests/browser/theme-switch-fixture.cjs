'use strict';
// Deterministic, fictional RFC 5737 data for all four visual samples.
// No SSH/Telnet or filesystem access: the only transport is an in-page callback.
const groups = [
  ['Backbone', 'CORE-SW-01','CORE-SW-02','EDGE-RTR-01','EDGE-RTR-02'],
  ['Data Center', 'LEAF-01','LEAF-02','SPINE-01','SPINE-02'],
  ['Security', 'FW-HA-01','FW-HA-02','VPN-GW-01'],
  ['Services', 'DNS-01','LOG-RELAY','NMS-01'],
  ['Test Lab', 'LAB-RTR-01','LAB-SW-01']
];
const profiles = groups.flatMap(([folder,...names],g) => names.map((name,n) => ({
  id:'d0000000-0000-4000-8000-'+String(1+g*10+n).padStart(12,'0'), name,folder,
  host:'192.0.2.'+(10+10*g+n+1),username:'netops',port:g===4?23:22,protocol:g===4?'telnet':'ssh',
  favorite:[0,2,20].includes(10*g+n),autoReconnect:false,cursorBlink:false,authType:'password'
})));
const ansi=(s,rgb)=>'\x1b[38;2;'+rgb+'m'+s+'\x1b[0m';
const dim=s=>ansi(s,'145;164;185'), accent=s=>ansi(s,'136;188;255'), ok=s=>ansi(s,'115;213;167'), warn=s=>ansi(s,'235;186;107'),label=s=>ansi(s,'199;210;227');
function output(name,split) {
  const p=()=>accent(name)+dim('# '), cmd=s=>p()+label(s), hr=n=>dim('-'.repeat(n));
  const a=['\x1b[2J\x1b[H'+cmd('show interfaces status')];
  const isEdge=name.startsWith('EDGE');
  if(isEdge) {
    a.push('',dim('Interface   Address           State       Protocol'),hr(52));
    const names=['Eth0/0','Eth0/1','Eth0/2','Eth0/3','Eth0/4','Lo0'];
    names.forEach((s,i)=>a.push(s.padEnd(12)+label((i===5?'192.0.2.13/32':'198.51.100.'+(i*4+1)+'/30').padEnd(18))+(i===4?warn('down        down'):ok('up          up'))));
    a.push('',cmd('show ip bgp summary'),'',dim('BGP router identifier 192.0.2.13, local AS 64512'),'BGP table version is 8147, main routing table 8147','52 network entries using 13,312 bytes','88 path entries using 9,152 bytes','',dim('Neighbor           AS      Uptime      State/PfxRcd'),hr(53));
    [1,2,3,4].forEach((n,i)=>a.push(label(('203.0.113.'+(12+n)).padEnd(19))+(64512+n)+'   '+['03w1d','02w3d','06d04h','08d15h'][i].padEnd(12)+ok(['24','24','16','16'][i])));
    a.push('',cmd('show ip route summary'),'',dim('Route source      Networks     Subnets     Memory'),hr(50),'connected                0          11      1408','static                   0           3       384','bgp 64512                0          52      6656','',label('Total                    0          66      8448'),'',p());
  } else {
    const ports=[
      ['Uplink / EDGE-01','trunk','10G','SFP-10G-SR'],['Uplink / EDGE-02','trunk','10G','SFP-10G-SR'],['Fabric / SPINE-01','trunk','40G','QSFP-40G'],['Fabric / SPINE-02','trunk','40G','QSFP-40G'],
      ['Access / Floor 01','110','1G','1000BaseT'],['Access / Floor 02','120','1G','1000BaseT'],['Access / Floor 03','130','1G','1000BaseT'],['Access / Floor 04','140','1G','1000BaseT'],
      ['Transit / FW-01','210','10G','SFP-10G-SR'],['Transit / FW-02','210','10G','SFP-10G-SR'],['Mirror / Collector','350','1G','1000BaseT'],['Spare','1','auto','1000BaseT']
    ];
    a.push('',dim(split?'Port      Name                 State      VLAN    Speed':'Port       Description               Status         VLAN       Duplex     Speed      Type'),hr(split?55:94));
    ports.forEach(([labelText,v,s,t],i)=>{
      const down=i===11;
      a.push(('Eth1/'+(i+1)).padEnd(split?10:11)+labelText.padEnd(split?21:26)+(down?warn('disabled'.padEnd(split?11:15)):ok((split?'up':'connected').padEnd(split?11:15)))+label(v.padEnd(split?8:11))+(split?'':(down?'auto':'full').padEnd(11))+s.padEnd(split?0:11)+(split?'':dim(t)));
    });
    a.push('',cmd('show port-channel summary'),'',dim('Flags:  D - down     P - bundled in port-channel'),dim('        S - switched U - in use'),'',dim('Group  Port-channel  Protocol    Member ports'),hr(split?55:72));
    ['Eth1/1(P)  Eth1/2(P)','Eth1/3(P)  Eth1/4(P)','Eth1/9(P)  Eth1/10(P)'].forEach((s,i)=>a.push(String((i+1)*10).padEnd(7)+'Po'+(i+1)+'0'+ok('(SU)')+'      LACP        '+s));
    a.push('',cmd('show system resources'),'',dim('Load average:   1 minute    5 minutes    15 minutes'),'                   0.21         0.17          0.14','CPU states   : '+label(' 3.4% user,  1.2% kernel, 95.4% idle'),'Memory usage : '+label(' 4096 MB total, 1682 MB used'),'',p());
  }
  return a.join('\r\n');
}
function init({profiles,folders,settings,version}) {
  const listeners=new Set(), connections=new Map();
  const emit=e=>listeners.forEach(fn=>fn(e));
  const noop=async()=>null, empty=async()=>[], ws=async()=>({maximized:false,focused:true,runtimeTransparent:false});
  const qa=window.demoIPC={inputs:[],events:[],packets:[],opened:[],emit,send:(name,data)=>{
    const c=[...connections.values()].find(c=>c.name===name);
    if(!c)throw new Error('Unknown test session');
    const bytes=new TextEncoder().encode(data);qa.packets.push([name,bytes.length]);emit({type:'data',id:c.id,data:bytes,sequence:++c.sequence});
  }};
  let layout=settings.layout;
  window.sessionDock={
    bootstrap: async()=>({version,settings,sessions:profiles,folders,snippets:[],credentials:[],sharedSources:[],defaultLogDirectory:'C:\\SessionDock\\Logs',defaultConfigPath:'',encryptionAvailable:false,testMode:true,windowState:await ws()}),
    listSnippets:empty,listCredentials:empty,listBatchTemplates:empty,listSessionsByIds:async ids=>profiles.filter(p=>ids.includes(p.id)),
    readLayout:async()=>layout,saveLayout:async l=>layout=l,saveSettings:async s=>Object.assign(settings,s),logPreview:async()=>'C:\\SessionDock\\Logs\\CORE-SW-01.log',
    onEvent(fn){listeners.add(fn);return ()=>listeners.delete(fn)},
    connect:async sessionId=>{
      const s=profiles.find(p=>p.id===sessionId); if(!s)throw new Error('Fixture only');
      const id='demo-'+s.name;
      const c={id,sessionId,protocol:s.protocol,status:'connecting',name:s.name,username:s.username,sequence:0};connections.set(id,c);qa.opened.push(s.name);
      const o=new MutationObserver(()=>{if(!document.querySelector('.terminal-pane[data-connection-id="'+id+'"]'))return;o.disconnect();c.status='connected';queueMicrotask(()=>emit({type:'status',...c}));});
      o.observe(document.body,{subtree:true,childList:true});return {id};
    },
    input:async(id,s)=>qa.inputs.push({id,s}),connectionInfo:async id=>connections.get(id)??null,
    disconnect:noop,disconnectAndWaitClosed:async()=>true,resize:noop,resizeMany:noop,outputAck:()=>{},acknowledgeOutput:()=>{},rendererReady:noop,
    updateStatus:async()=>({folder:null,candidate:null,generation:0,prepared:false,busy:false}),updateRestartPending:async()=>false,updateResult:noop,takeUpdateNotice:noop,takeSharedStartupNotice:noop,windowState:ws,
    batchSummary:noop,automationJobs:empty,systemFonts:async()=>({families:['Consolas','Cascadia Mono','DejaVu Sans Mono','Liberation Mono'],available:true})
  };
}
module.exports={profiles,folders:groups.map(g=>g[0]),init,output};
