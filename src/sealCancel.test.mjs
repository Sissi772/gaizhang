import assert from 'node:assert/strict';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { test } from 'node:test';

// Run the real webhook and CLI argument parser against a disposable table.
test('quoted cancellation through the registration webhook', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seal-cancel-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const db = path.join(dir, 'db.json');
  const load = () => JSON.parse(fs.readFileSync(db, 'utf8'));
  const save = data => fs.writeFileSync(db, JSON.stringify(data));
  save({ rows: {}, next: 0, updates: [], search: [] });
  const cli = path.join(dir, 'fake.cjs');
  fs.writeFileSync(cli, `
    const fs = require('node:fs');
    const db = JSON.parse(fs.readFileSync('db.json','utf8'));
    const [, , , , tool, ...args] = process.argv;
    const payload = JSON.parse(args.find(arg => arg.startsWith('payload='))?.slice(8) || '{}');
    let data;
    switch (tool) {
      case 'popo_doc_field_list':
        data = {fields:[{id:'title',name:'需求概述'},
          {id:'internal',type:11,name:'内部客户标识'}, {id:'finished',type:5,name:'完结日期'},
          {id:'progress',type:3,name:'处理进度',property:{options:[{name:'已完结',id:'done'},{name:'OA流程中',id:'oa'}]}}, {id:'project',name:'项目',property:{options:[{name:'网易游戏',id:'game'}]}}, {id:'sales', name:'销售', property:{options:[{name:'赵琪'},{name:'测试甲'},{name:'杨巨成',id:'yang'}]}}]};
        break;
      case 'popo_doc_record_batch_create': {
        const records = payload.records.map(row => {
          const recordId = 'r' + (++db.next);
          db.rows[recordId] = {title: row.title};
          if ('sales' in row) db.rows[recordId].sales = {name:row.sales==='yang'?'杨巨成':row.sales, id:row.sales, color:2};
          if (row.project) db.rows[recordId].project = {name:'网易游戏',id:row.project};
          if (row.internal) db.rows[recordId].internal = row.internal;
          if (row.progress) db.rows[recordId].progress = {name:'OA流程中',id:row.progress};
          return {recordId};
        });
        data = {success:records.length,fail:0,records};
        break;
      }
      case 'popo_doc_record_batch_get':
        data = payload.recordIds.filter(id=>db.rows[id]).map(recordId=>({recordId,data:db.rows[recordId]}));
        break;
      case 'popo_doc_record_filter': {
        const filter = payload.filterInfo.conditions[0];
        if (filter.fieldId !== 'title' || filter.operator !== 'is') process.exit(4);
        data = {records:Object.entries(db.rows).filter(([,row]) => row.title === filter.value)
          .map(([recordId,row])=>({recordId,data:row,createdAt:row.createdAt}))};
        break;
      }
      case 'popo_doc_record_batch_update': {
        const [{recordId, data:patch}] = payload.records;
        if (payload.records.length !== 1 || Object.keys(patch).sort().join() !== 'finished,progress' ||
            patch.progress !== 'done' || typeof patch.finished !== 'number') process.exit(2);
        db.updates.push(recordId);
        if (!db.keep) Object.assign(db.rows[recordId],patch,{progress:{id:'done',name:'已完结'}});
        data = {success:1,fail:0};
        break;
      }
      case 'popo_message_search':
        db.searchCount = (db.searchCount || 0) + 1;
        data = {result_list: db.search};
        break;
      default: process.exit(3);
    }
    fs.writeFileSync('db.json', JSON.stringify(db));
    console.log(JSON.stringify({ok:true,data:{status:1,data}}));
  `);
  Object.assign(process.env, {
    WORKSPACE: dir, SEAL_REQUEST_STATE_PATH: path.join(dir, 'state.json'),
    POPO_FABRIC_CLI: cli, POPO_GROUP_TID: 'oa', POPO_SEAL_GROUP_TID: 'test,other',
    SEAL_TABLE_ENABLED:'true', SEAL_TABLE_DRY_RUN:'true', DRY_RUN:'false',
    POPO_PRIVATE_SEAL_ENABLED:'true', POPO_OPEN_ACCESS_TOKEN:'offline',
    POPO_ROBOT_SEND_URL:'https://offline.invalid/send',
  });
  const sent = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, 'https://offline.invalid/send');
    sent.push(JSON.parse(options.body));
    return Response.json({errcode:0});
  });
  let receive;
  t.mock.method(http, 'createServer', handler => { receive = handler; return { listen() {} }; });
  const { config } = await import('./config.mjs');
  const { getSealRequest, updateSealRequest } = await import('./state.mjs');
  const { isCancellation } = await import('./sealCancel.mjs');
  assert.equal(config.sealTable.dryRun, true);
  process.argv.push('--live-table');
  try {
    await import('./webhook.mjs');
  } finally {
    process.argv.pop();
  }
  assert.equal(config.sealTable.enabled, true);
  assert.equal(config.sealTable.dryRun, false);
  const person = 'tester@example.com';
  const stamp = Date.parse('2026-01-01T10:04:13+08:00');
  async function deliver(uuid, text, extra = {}, channel = 'group') {
    const eventData = {uuid, from:person, sessionId:'test', text, ...extra};
    const req = Readable.from([Buffer.from(JSON.stringify({channel, eventData}))]);
    req.method = 'POST';
    req.socket = {remoteAddress:'127.0.0.1'};
    await receive(req, {writeHead(){return this;},end(){}});
  }
  async function reply(...args) {
    const before = sent.length;
    await deliver(...args);
    await t.waitFor(() => assert.equal(sent.length,before+1), {timeout:6000});
    return sent.at(-1).message.content;
  }
  const form = '@盖章小能手 盖章\n销售：测试甲\n客户：样例\n文件类型：报价单';
  const cancel = '@盖章小能手 取消盖章';
  const attachment = {fileInfo:{name:'a.doc'},timetag:stamp};
  const quote = uuid => ({quoteInfo:{uuid}});
  await t.test('same fields in two rows complete only the quoted row, dedupe callbacks', async () => {
    assert.match(await reply('one',form),/已记录/);
    assert.match(await reply('two',form,attachment),/已记录/);
    assert.equal(await reply('cancel1',form+' '+cancel,quote('two')), '已取消');
    await deliver('cancel1',form+' '+cancel,quote('two'));
    assert.equal(await reply('cancel2',cancel,quote('two')), '已取消');
    assert.deepEqual(load().updates,['r2']);
    assert.deepEqual(Object.keys(load().rows),['r1','r2']);
    assert.equal(load().rows.r1.finished,undefined);
    const row = load().rows.r2;
    assert.equal(row.title,'样例-报价单');
    assert.equal(row.progress.name,'已完结');
    assert.equal(row.finished,Date.parse(new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai'}).format(new Date())+'T00:00:00+08:00'));
    assert.equal(sent.length,4);
    assert.equal(getSealRequest('two').status,'cancelled');
  });
  await t.test('unquoted, unknown, cross-group and ambiguous requests leave records intact',async () => {
    assert.match(await reply('unquoted',cancel),/引用/);
    assert.match(await reply('missing',cancel,quote('invalid')),/未找到/);
    assert.match(await reply('cross',cancel,{...quote('one'),sessionId:'other'}),/未找到/);
    assert.match(await reply('multiple',cancel,{quoteInfos:[{uuid:'one'},{uuid:'two'}]}),/唯一/);
    const wrongForm = {quoteInfo:{uuid:'one', content:form.replace('测试甲','其他')}};
    assert.match(await reply('wrongForm',cancel,wrongForm),/不一致/);
    assert.equal(isCancellation({raw:{text:'取消盖章'}}),false);
    assert.equal(isCancellation({raw:{text:'@盖章小能手 不要取消盖章'}}),false);
    assert.equal(isCancellation({raw:{text:cancel+'吗'}}),false);
    assert.equal(isCancellation({raw:{text:form,quoteInfo:{text:cancel}}}),false);
    assert.deepEqual(load().updates,['r2']);
  });
  await t.test('require all original fields, valid provenance and a single saved ID',async () => {
    const original = load();
    const request = getSealRequest('one');
    for (const [id, patch] of [['customer',{title:'其他-报价单'}],['kind',{title:'样例-对账单'}],['name',{sales:{name:'测试乙'}}]]) {
      save({...original,rows:{r1:{...original.rows.r1,...patch}}});
      assert.match(await reply(id,cancel,quote('one')),/不一致/);
      assert.deepEqual(load().updates,['r2']);
    }
    save(original);
    updateSealRequest('one',{registrationSource:undefined,files:[]});
    assert.match(await reply('noFile',cancel,quote('one')),/未找到/);
    updateSealRequest('one',{registrationSource:request.registrationSource,files:request.files,recordIds:['r1','r2']});
    assert.match(await reply('twoIds',cancel,quote('one')),/未找到/);
    updateSealRequest('one',{recordIds:request.recordIds});
    config.sealTable.dryRun = true;
    assert.match(await reply('preview',cancel,quote('one')),/未更新/);
    config.sealTable.dryRun = false;
    assert.deepEqual(load().updates,['r2']);
  });
  await t.test('private cancellation with customer 无 uses sender-scoped ID',async () => {
    const dm = form.slice(1).replace('样例','无');
    assert.match(await reply('one',dm,{},'private'),/已记录/);
    const text = '盖章小能手，帮我取消盖章';
    assert.match(await reply('cancel3',text,{...quote('one'),from:'other@example.com'},'private'),/未找到/);
    assert.equal(await reply('cancel4',text,{quoteInfo:{msg_id:'one'}},'private'),'已取消');
    assert.equal(sent.at(-1).receiver,person);
    assert.deepEqual(load().updates,['r2','r3']);
  });
  await t.test('POPO 211 concatenated reply with minute-only citation rejects ties',async () => {
    const original = {msg_id:'one',nfrom:person,t_msg:stamp,session_id:'test',content:form+' a.doc'};
    const text = form+' '+cancel;
    const citation = {msg_type:211,msg_id:'time',nfrom:person,t_msg:stamp+10000,session_id:'test',content:text,
      quotedMsg:[{time:'2026-01-01 10:04',content:form}]};
    save({...load(),search:[citation,original,{...original,msg_id:'two'}]});
    assert.match(await reply('tie',text,citation),/唯一/);
    save({...load(),search:[citation,original]});
    assert.equal(await reply('time',text,{msgType:211,timetag:stamp+10000}),'已取消');
    assert.deepEqual(load().updates,['r2','r3','r1']);
  });
  await t.test('private timed citation matches only the original private sender',async () => {
    const dm = form.slice(1);
    await reply('dmTime',dm,attachment,'private');
    const citation = {msgType:211, quotedMsg:[{time:'2026-01-01 10:04',content:dm}]};
    assert.equal(await reply('dmTimed',dm+' 盖章小能手 帮我取消盖章',citation,'private'),'已取消');
    assert.equal(sent.at(-1).receiver,person);
    assert.deepEqual(load().updates,['r2','r3','r1','r4']);
  });
  await t.test('failed completion readback cannot produce success or a second write',async () => {
    await reply('three',form,attachment);
    save({...load(),keep:true});
    assert.match(await reply('cancel5',cancel,quote('three')),/无法确认/);
    assert.match(await reply('cancel6',cancel,quote('three')),/无法确认/);
    assert.deepEqual(load().updates,['r2','r3','r1','r4','r5']);
  });
  await t.test('private quote includes a filename and the original SDK stamp is in seconds', async () => {
    const dm = form.slice(1);
    await reply('fileQuote', dm, { ...attachment, timetag: stamp / 1000 + 60 }, 'private');
    const quotedMsg = [{ time: '2026-01-01 10:05', content: dm + ' a.doc' }];
    save({ ...load(), keep: false });
    assert.equal(await reply('dmWithName', '盖章小能手，帮我取消盖章', { quotedMsg }, 'private'), '已取消');
    assert.equal(load().updates.at(-1), 'r6');
  });
  await t.test('a registration completed by filename still cancels by its original ID', async () => {
    const partial = '@盖章小能手 盖章\n销售：测试甲\n客户：样例';
    await reply('from-file',partial,{fileInfo:{name:'其他客户对账函.doc'}});
    assert.equal(load().rows.r7.title,'样例-对账函');
    assert.equal(await reply('cancel-file',cancel,{quoteInfo:{uuid:'from-file',content:partial}}),'已取消');
    assert.equal(load().updates.at(-1),'r7');
  });
  await t.test('complete group and DM forms write directly and cancel by message ID', async () => {
    const text = '盖章小能手 盖章\n销售：杨巨成\n客户：江娱\n文件类型：报价单';
    const expected = '该盖章需求已记录\n客户：江娱\n文件类型：报价单\n销售：杨巨成';
    const before = load();
    assert.equal(await reply('rich', '@盖章小能手 @' + text,
      {timetag:stamp, fileInfo:{name:'另一客户合同.doc'}}), expected);
    await deliver('separate','',{msgType:171,fileInfo:{name:'江娱报价单.doc'}});
    assert.equal(await reply('plain','@' + text,{timetag:stamp}), expected);
    assert.equal(await reply('dm',text,{timetag:stamp},'private'), expected);
    const after = load();
    assert.equal(after.next, before.next + 3);
    assert.equal(after.searchCount, before.searchCount);
    for (const id of ['r8','r9','r10']) {
      assert.equal(after.rows[id].title,'江娱-报价单');
      assert.equal(after.rows[id].sales.name,'杨巨成');
    }
    assert.equal(await reply('cancel-plain',cancel,quote('plain')),'已取消');
    assert.equal(await reply('cancel-dm','盖章小能手 取消盖章',quote('dm'),'private'),'已取消');
    assert.deepEqual(load().updates.slice(-2),['r9','r10']);
    assert.ok(load().rows.r8);
  });
  await t.test('AE and newly joined groups can cancel only their own table records', async () => {
    for (const sessionId of ['oa', 'new-group']) {
      const id = 'form-' + sessionId;
      const ae = sessionId === 'oa';
      const result = await reply(id, ae ? '@盖章小能手 盖章' : form, {sessionId, ...attachment});
      assert.match(result, /已记录/);
      const recordId = getSealRequest(id).recordIds[0];
      const snapshot = load();
      const row = snapshot.rows[recordId];
      if (ae) {
        assert.equal(result, '该盖章需求已记录\n需求概述：a.doc\n项目：网易游戏');
        assert.equal(row.title,'a.doc');
        assert.equal(row.sales,undefined);
        assert.equal(row.project.name,'网易游戏');
        assert.equal(row.internal,true);
        row.project.name = '其他项目';
        save(snapshot);
        assert.match(await reply('mismatch-' + id, cancel, {...quote(id), sessionId}),/项目.*未取消/);
        assert.ok(load().rows[recordId]);
        row.project.name = '网易游戏';
        save(snapshot);
      } else {
        assert.equal(row.title,'样例-报价单');
        assert.equal(row.sales.name,'测试甲');
        assert.equal(row.project,undefined);
        assert.equal(row.internal,undefined);
      }
      assert.match(await reply('wrong-' + id, cancel, {...quote(id), sessionId:'other'}), /未找到/);
      assert.equal(await reply('cancel-' + id, cancel, {...quote(id), sessionId}), '已取消');
      assert.equal(getSealRequest(id).status, 'cancelled');
    }
  });
  await t.test('AE table payload omits sales and preserves duplicate filenames as separate rows', async () => {
    const names = ['B 结算.xlsx', 'A 对账函.pdf', 'B 结算.xlsx'];
    const extra = {sessionId:'oa', attachments:names.map(name => ({file_name:name}))};
    const text = '@盖章小能手 盖章 销售：杨巨成';
    const result = await reply('ae-batch', text, extra);
    assert.equal(result, ['该盖章需求已记录（共3条）', '1. B 结算.xlsx', '2. A 对账函.pdf', '3. B 结算.xlsx', '项目：网易游戏'].join('\n'));
    const { recordIds } = getSealRequest('ae-batch');
    const snapshot = load();
    assert.equal(new Set(recordIds).size, 3);
    assert.deepEqual(recordIds.map(id => snapshot.rows[id]), names.map(title => ({title, project:{name:'网易游戏',id:'game'},internal:true})));
    await deliver('ae-batch', text, extra);
    assert.equal(load().next, snapshot.next);
    assert.match(await reply('ae-batch-cancel', cancel, {...quote('ae-batch'), sessionId:'oa'}), /多份/);
    assert.deepEqual(load().updates, snapshot.updates);
  });
  await t.test('211 private reply with the original form and a second wake word never registers a new row', async () => {
    const dm = '盖章小能手         盖章\n销售：杨巨成\n客户：江娱\n文件类型：报价单';
    for (const wake of ['盖章小能手 取消盖章','盖章小助手，取消盖章']) {
      const minute = wake.includes('助手') ? 12 : 11;
      const time = '2026-01-01 10:' + minute;
      await reply('dm'+minute,dm,{timetag:Date.parse(time.replace(' ','T')+':48+08:00')},'private');
      const before = load().next;
      const citation = {msgType:211,quotedMsg:[{time,content:dm}]};
      assert.equal(await reply('cancelDM'+minute,dm+' '+wake,citation,'private'),'已取消');
      assert.equal(load().next,before);
      assert.equal(load().rows['r'+before].progress.name,'已完结');
    }
    const before = load().next;
    assert.match(await reply('dmMiss',dm+' 盖章小助手，取消盖章',{msgType:211},'private'),/唯一/);
    assert.equal(load().next,before);
  });
  await t.test('group reply without a space resolves search and SDK IDs using time and original body',async () => {
    const body = form.replace('样例','引用示例');
    await reply('sdk',body,{timetag:stamp});
    const before = load();
    save({...before,search:[{msg_id:'search-id',nfrom:person,t_msg:stamp,session_id:'test',content:body+' 报价单.doc'}]});
    const quotedMsg = [{time:'2026-01-01 10:04',content:body}];
    const command = body+' @盖章小能手取消盖章';
    assert.equal(await reply('groupReply',command,{msgType:211,quotedMsg}),'已取消');
    assert.equal(load().next,before.next);
    assert.equal(load().updates.at(-1),getSealRequest('sdk').recordIds[0]);
  });
  await t.test('AE MPC helper marks every row internal and keeps the original OA progress', () => {
    const helper = fileURLToPath(new URL('./registerMpcToTable.mjs',import.meta.url));
    const output = execFileSync(process.execPath,[helper,'A.xlsx','B.xlsx'],{cwd:dir, encoding:'utf8'});
    const result = JSON.parse(output);
    const rows = result.records.map(record => load().rows[record.recordId]);
    assert.deepEqual(rows.map(row=>row.title), ['A.xlsx','B.xlsx']);
    assert.ok(rows.every(row=>row.internal && row.project.id==='game' && row.progress.id==='oa'));
  });
  await t.test('group citation can recover an unlinked original but skips a malformed duplicate', async () => {
    const text = form.replace('样例','原始客户');
    const snapshot = load();
    const original = {title:'原始客户-报价单',sales:{name:'测试甲'},createdAt:stamp+5000};
    snapshot.rows.historical = original;
    snapshot.rows.erroneous = {...original,title:original.title+' 盖章小助手，取消盖章'};
    snapshot.search = [{msg_id:'old-uuid',nfrom:person,t_msg:stamp,session_id:'test',content:text+' 文件.doc'}];
    save(snapshot);
    const extra = {msgType:211,quotedMsg:[{time:'2026-01-01 10:04',content:text}]};
    assert.equal(await reply('old-cancel',text+' '+cancel,extra),'已取消');
    assert.equal(load().rows.historical.progress.name,'已完结');
    assert.equal(load().rows.erroneous.progress,undefined);
    assert.equal(load().next,snapshot.next);
  });
  await t.test('batch-created AE card resolves by exact file and project and refuses duplicate contracts',async () => {
    const body = '@盖章小能手 盖章 12345678';
    const sessionId = 'oa';
    const name = '海外报价 12345678.xlsx';
    const snapshot = load();
    const row = {title:name,project:{name:'网易游戏'},internal:true,createdAt:stamp+10000};
    snapshot.rows.old = row;
    snapshot.rows.other = row;
    snapshot.search = [{msg_id:'from-batch',nfrom:person,t_msg:stamp,session_id:sessionId,content:body+' '+name}];
    save(snapshot);
    const extra = {sessionId,msgType:211,quotedMsg:[{time:'2026-01-01 10:04',content:body}]};
    assert.match(await reply('batch-ambiguous',body+' '+cancel,extra),/唯一/);
    delete snapshot.rows.other;
    save(snapshot);
    assert.equal(await reply('batch-known',body+' '+cancel,extra),'已取消');
    assert.equal(load().rows.old.progress.name,'已完结');
    assert.equal(load().rows.old.internal,true);
    assert.equal(load().next,snapshot.next);
  });
});
