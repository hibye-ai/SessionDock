'use strict';
const NON_ASCII = /[^\x00-\x7f]/;
const labelKey=value=>(NON_ASCII.test(value)?value.normalize('NFKC'):value).toLowerCase().replace(/[_\-\s]+/gu,' ').trim();
// Check user@host and user@host:port without retaining concatenated aliases.
function matchesParts(value, prefix, target) {
  return value.length === prefix.length + target.length &&
    value.startsWith(prefix) && value.endsWith(target);
}

class SessionFinder {
  constructor(sessions) {
    this.records = sessions.map(SessionFinder.record);
  }
  replace(index, session) {
    this.records[index] = SessionFinder.record(session);
  }
  static record(session) {
      const protocol=session.protocol==='telnet'?'telnet':'ssh',host=session.host.toLowerCase(),name=session.name.toLowerCase();
      const authority=`${host.includes(':')?`[${host}]`:host}:${session.port||(protocol==='ssh'?22:23)}`;
      const user=session.username?`${session.username.toLowerCase()}@`:'';
      const suffix = `${session.folder||''} ${(session.tags||[]).join(' ')}`;
      // Fixed aliases need no per-session hash table. Keep the bracketed
      // IPv6 authority distinct from the unbracketed user@host form.
      return {
        session, protocol, name, host, label: labelKey(name),
        authority, user,
        text: `${name} ${host} ${suffix}`.toLowerCase(),
        normalized: labelKey(`${name} ${suffix}`)
      };
  }
  search(value,limit=12,protocol=null) {
    const query=value.trim().toLowerCase();if(!query)return {items:[],total:0,exactIds:[]};
    const normalized=labelKey(query),words=normalized.split(' ').filter(Boolean);if(!normalized)return {items:[],total:0,exactIds:[]};
    const hasUser = query.includes('@');
    const scheme = query.startsWith('ssh://') ? 'ssh' : query.startsWith('telnet://') ? 'telnet' : null;
    const address = scheme && query.slice(scheme.length + 3);
    const matches=[],exactIds=[];
    // Keep stable ordering on equal keys: insert after existing equal entries.
    // Other slice() limits retain the original full-sort semantics.
    const bounded=Number.isSafeInteger(limit)&&limit>=0&&limit<=128;
    const compare=(a,b)=>a.rank-b.rank||SessionFinder.collator.compare(a.session.name,b.session.name)||(a.session.id===b.session.id?0:SessionFinder.idCollator.compare(a.session.id,b.session.id));
    let total=0;
    for(const record of this.records){
      if(protocol&&record.protocol!==protocol)continue;
      const rawExact = record.name === query || record.host === query ||
        record.authority === query ||
        (hasUser && (matchesParts(query, record.user, record.host) ||
          matchesParts(query, record.user, record.authority))) ||
        (scheme === record.protocol && matchesParts(address, record.user, record.authority));
      const labelExact=record.label===normalized,exact=rawExact||labelExact;
      if(!exact&&!record.text.includes(query)&&!words.every(word=>record.normalized.includes(word)))continue;
      if(exact)exactIds.push(record.session.id);
      const rank=record.name===query?0:rawExact?1:labelExact?2:record.name.startsWith(query)?3:record.label.startsWith(normalized)?4:record.host.startsWith(query)?5:record.name.includes(query)?6:record.label.includes(normalized)?7:words.every(word=>record.label.includes(word))?8:9;
      total++;
      const item={session:record.session,rank};
      if(!bounded) matches.push(item);
      else if(limit && (matches.length<limit||compare(item,matches[matches.length-1])<0)) {
        let lo=0,hi=matches.length;
        while(lo<hi){const mid=(lo+hi)>>>1;if(compare(item,matches[mid])<0)hi=mid;else lo=mid+1;}
        matches.splice(lo,0,item);if(matches.length>limit)matches.pop();
      }
    }
    if(!bounded) matches.sort(compare);
    return {items:matches.slice(0,limit).map(item=>item.session),total,exactIds};
  }
}
SessionFinder.collator=new Intl.Collator('ko');
SessionFinder.idCollator=new Intl.Collator();
module.exports={SessionFinder};
