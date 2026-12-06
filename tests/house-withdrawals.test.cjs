const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const read = file => fs.readFileSync(path.join(__dirname,'..',file),'utf8');
function backend() {
  const sheets = new Map(); let locked=false, lost=false;
  const ss={getId:()=> 'sheet', getSheets:()=>[{getName:()=> 'Products'}], getSheetByName:name=>sheets.get(name), insertSheet(name) {
    assert.equal(name,'HouseWithdrawals'); assert.equal(locked,true);
    const rows=[];
    const sheet={rows,getLastRow:()=>rows.length,setFrozenRows(){},deleteRow(r){assert.equal(locked,true);rows.splice(r-1,1);},appendRow(row){assert.equal(locked,true); rows.push(row);if(lost){lost=false;throw new Error('lost response');}},getRange(r,c,h=1,w=1){return {
      getValues:()=>Array.from({length:h},(_,i)=>Array.from({length:w},(_,j)=>rows[r+i-1]?.[c+j-1]??'')),
      getFormulas:()=>Array.from({length:h},()=>Array(w).fill('')),
      setValue(value){assert.equal(locked,true);rows[r-1][c-1]=value;},
      setValues(values){assert.equal(locked,true);values.forEach((row,i)=>{rows[r+i-1]=row.slice();});}
    };}};
    sheets.set(name,sheet);return sheet;
  }};
  const ctx=vm.createContext({SpreadsheetApp:{getActiveSpreadsheet:()=>ss,flush(){}},LockService:{getScriptLock:()=>({waitLock(){assert.equal(locked,false);locked=true;},releaseLock(){locked=false;}})},ContentService:{MimeType:{JSON:'json'},createTextOutput:text=>({text,setMimeType(){return this;}})}});
  vm.runInContext(read('apps-script-write-api.gs'),ctx);
  const call=(action,extra={})=>JSON.parse(ctx.doPost({postData:{contents:JSON.stringify({action,secret:'snt',spreadsheetId:'sheet',...extra})}}).text);
  return {call,sheets,lose(){lost=true;}};
}
test('house read is side-effect free; additions accumulate without touching finance sheets',()=>{
  const h=backend();
  assert.equal(h.call('getHouseWithdrawals').result.total,0);
  assert.equal(h.sheets.size,0);
  assert.equal(h.call('addHouseWithdrawal',{requestId:'request-000000001',amount:100.25}).result.total,100.25);
  assert.equal(h.call('addHouseWithdrawal',{requestId:'request-000000002',amount:50.10}).result.total,150.35);
  assert.deepEqual([...h.sheets.keys()],['HouseWithdrawals']);
});
test('lost response and duplicate submissions never add the same amount twice',()=>{
  const h=backend(), payload={requestId:'request-000000001',amount:100};
  h.lose(); assert.equal(h.call('addHouseWithdrawal',payload).ok,false);
  assert.equal(h.call('addHouseWithdrawal',payload).result.total,100);
  assert.equal(h.call('addHouseWithdrawal',payload).result.total,100);
  assert.equal(h.call('addHouseWithdrawal',{...payload,amount:200}).ok,false);
  assert.equal(h.sheets.get('HouseWithdrawals').rows.length,2);
});
test('reject wrong source, unauthorized requests, invalid amounts and malformed ledger',()=>{
  const h=backend();
  for(const amount of [0,-1,1.234,'10',1000000001]) assert.equal(h.call('addHouseWithdrawal',{requestId:'request-000000001',amount}).ok,false);
  assert.equal(h.call('getHouseWithdrawals',{spreadsheetId:'other'}).ok,false);
  assert.equal(h.call('getHouseWithdrawals',{secret:'wrong'}).ok,false);
  assert.equal(h.sheets.size,0);
  h.call('addHouseWithdrawal',{requestId:'request-000000001',amount:10});
  h.sheets.get('HouseWithdrawals').rows[0][0]='Other';
  assert.equal(h.call('getHouseWithdrawals').ok,false);
});
function frontend() {
  const nodes=new Map(), storage=new Map(), calls=[]; let handler;
  const get=id=>{if(!nodes.has(id))nodes.set(id,{textContent:'',value:'',disabled:false,dataset:{},listeners:{},addEventListener(type,fn){this.listeners[type]=fn;}});return nodes.get(id);};
  const ctx=vm.createContext({window:{confirm:()=>true},config:{sheetId:'sheet',sheetName:'Products',webAppUrl:'test'},document:{getElementById:get},localStorage:{getItem:k=>storage.get(k),setItem:(k,v)=>storage.set(k,v),removeItem:k=>storage.delete(k)},crypto:{randomUUID:()=> 'request-000000001'},callWriteApi:async(action,payload)=>{calls.push({action,payload});return handler(action,payload);}});
  vm.runInContext(read('house-withdrawals.js'),ctx);
  return {api:ctx.window.SNTHouse,get,calls,storage,handler:fn=>handler=fn,submit:()=>get('houseForm').listeners.submit({preventDefault(){}})};
}
const state=(total=0,records=[])=>({spreadsheetId:'sheet',total,records});
test('edit preserves added date, rejects stale amount, and delete retries are safe',()=>{
  const h=backend(), requestId='request-000000001';
  const before=h.call('addHouseWithdrawal',{requestId,amount:100}).result;
  assert.ok(Number.isFinite(Date.parse(before.records[0].date)));
  const edit={requestId,expectedCents:10000,amount:250};
  const after=h.call('editHouseWithdrawal',edit).result;
  assert.equal(after.total,250);assert.equal(after.records[0].date,before.records[0].date);
  assert.equal(h.call('editHouseWithdrawal',edit).result.total,250);
  assert.equal(h.call('editHouseWithdrawal',{...edit,amount:300}).ok,false);
  assert.equal(h.call('deleteHouseWithdrawal',{requestId,expectedCents:10000}).ok,false);
  assert.equal(h.call('editHouseWithdrawal',{...edit,expectedCents:25000,amount:-10}).ok,false);
  assert.equal(h.call('deleteHouseWithdrawal',{requestId,expectedCents:25000,secret:'wrong'}).ok,false);
  assert.equal(h.call('deleteHouseWithdrawal',{requestId,expectedCents:25000}).result.total,0);
  assert.equal(h.call('deleteHouseWithdrawal',{requestId,expectedCents:25000}).result.total,0);
  assert.equal(h.call('editHouseWithdrawal',edit).ok,false);
  assert.deepEqual([...h.sheets.keys()],['HouseWithdrawals']);
});
test('history renders Bangkok dates; edit updates total and delete recalculates balance',async()=>{
  const h=frontend(), id='request-000000001', date='2026-12-05T18:00:00.000Z';
  h.handler(()=>state(100,[{id,cents:10000,date}]));await h.api.refresh();h.api.setProfit(500);
  assert.match(h.get('houseHistory').innerHTML,/01:00/);
  h.handler((action,p)=>{assert.equal(action,'editHouseWithdrawal');assert.equal(p.expectedCents,10000);return state(150,[{id,cents:15000,date}]);});
  await h.get('houseHistory').listeners.submit({preventDefault(){},target:{elements:{amount:{value:'150'}},dataset:{houseEdit:id}}});
  assert.equal(h.get('accountBalance').textContent,'฿350');
  h.handler((action,p)=>{assert.equal(action,'deleteHouseWithdrawal');assert.equal(p.expectedCents,15000);return state();});
  await h.get('houseHistory').listeners.click({target:{closest:()=>({dataset:{houseDelete:id}})}});
  assert.equal(h.get('accountBalance').textContent,'฿500');
  assert.match(h.get('houseHistory').innerHTML,/ยังไม่มีรายการ/);
});
test('failed edit requires reload before further mutation',async()=>{
  const h=frontend(), id='request-000000001';
  h.handler(()=>state(100,[{id,cents:10000}]));await h.api.refresh();
  h.handler(()=>{throw new Error('offline');});
  await h.get('houseHistory').listeners.submit({preventDefault(){},target:{elements:{amount:{value:'150'}},dataset:{houseEdit:id}}});
  assert.equal(h.get('houseTotal').textContent,'—');assert.equal(h.get('houseSave').disabled,true);
  assert.match(h.get('houseFeedback').textContent,/โหลดล่าสุด/);
});
test('balance uses authoritative profit minus withdrawals and allows negative results',async()=>{
  const h=frontend();h.handler(()=>state(125.50));await h.api.refresh();
  h.api.setProfit(100);assert.equal(h.get('accountBalance').textContent,'฿-25.5');
  h.api.setProfit(null);assert.equal(h.get('accountBalance').textContent,'—');
  h.api.setProfit(200);assert.equal(h.get('accountBalance').textContent,'฿74.5');
});
test('frontend retries durable request id after response loss, without changing amount',async()=>{
  const h=frontend();h.handler(()=>state());await h.api.refresh();
  h.get('houseAmount').value='100';h.handler(()=>{throw new Error('offline');});await h.submit();
  assert.equal(h.storage.size,1);assert.equal(h.get('houseAmount').disabled,true);
  h.handler((action,p)=>({...state(100,[{id:p.requestId,cents:10000}]),savedRequestId:p.requestId}));
  await h.submit();
  assert.equal(h.storage.size,0);assert.equal(h.get('houseTotal').textContent,'฿100');
  assert.equal(h.calls[1].payload.requestId,h.calls[2].payload.requestId);
  assert.equal(h.calls[2].payload.amount,100);
});
test('unknown backend never invents zero and keeps input blocked; markup is collapsed by default',async()=>{
  const h=frontend();h.handler(()=>{throw new Error('unknown action');});await h.api.refresh();
  assert.equal(h.get('houseTotal').textContent,'—');assert.equal(h.get('houseSave').disabled,true);
  for(const file of ['index.html','seek-n-tique-dashboard.html']) {
    const source=read(file);
    assert.match(source,/<details class="house-entry">/);
    assert.equal((source.match(/id="houseForm"/g)||[]).length,1);
    assert.equal((source.match(/id="accountBalance"/g)||[]).length,1);
  }
});
