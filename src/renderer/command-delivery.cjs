'use strict';
const {sessionAddress} = require('./context-utils.cjs');

// Two saved profiles can point to the same login. Count both for the current
// approval, but only associate past attempts with the original saved session.
function routeOf(c) {
  const telnet = c.protocol === 'telnet';
  return JSON.stringify([telnet ? 'telnet' : 'ssh', c.host.toLowerCase(),
    Number(c.port) || (telnet ? 23 : 22), telnet ? '' : c.username || '', c.profile?.jumpSessionId || '']);
}
function snapshotRecipients(targets) {
  const counts = new Map(), positions = new Map();
  const recipients = targets.map(record => {
    const route = routeOf(record), address = sessionAddress(record);
    counts.set(route, (counts.get(route) || 0) + 1);
    return {record, route, id:record.id, sessionId:record.sessionId, name:record.name, address,
      destination:JSON.stringify([record.sessionId,route]), auth:record.authenticationPrompt.sensitive,
      private:!!record.commandPrivate};
  });
  for (const item of recipients) {
    item.count = counts.get(item.route);
    item.position = (positions.get(item.route) || 0) + 1;
    positions.set(item.route, item.position);
    const suffix = item.count > 1 ? ' · '+item.position+'/'+item.count : '';
    item.label = item.name+' ('+item.address+')'+suffix;
  }
  return recipients;
}
function recipientChanged({record,route,id,sessionId,name,address}) {
  return record.status !== 'connected' || record.id !== id || record.sessionId !== sessionId ||
    record.name !== name || routeOf(record) !== route || sessionAddress(record) !== address;
}

// A tab keeps the same record across reconnects. Weak keys avoid retaining
// terminals and scrollback. Counts still warn when a tab was closed and reopened.
function statusFor(previous, {destination,record}) {
  const group = previous?.get(destination);
  if (!group) return '';
  const status = group.byTab.get(record);
  if (status) return status;
  return (group.accepted && group.unknown ? '수락 및 미확인' : group.accepted ? '수락' : '미확인')+' (다른 탭)';
}
function rememberResults(pending, recipients, results, incomplete) {
  recipients.forEach(({destination,record},index) => {
    let group = pending.get(destination);
    if (!group) {
      if (!incomplete) return;
      group = {byTab:new WeakMap(), accepted:0, unknown:0};
      pending.set(destination,group);
    }
    const last = group.byTab.get(record);
    if (last === '수락') group.accepted--;
    if (last === '미확인') group.unknown--;
    if (incomplete) {
      const accepted = results[index].status === 'fulfilled';
      group.byTab.set(record, accepted ? '수락' : '미확인');
      if (accepted) group.accepted++; else group.unknown++;
    } else {
      group.byTab.delete(record);
      if (!group.accepted && !group.unknown) pending.delete(destination);
    }
  });
}
module.exports = {snapshotRecipients,recipientChanged,statusFor,rememberResults};
