import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { test } from 'node:test';

test('all groups register, only the AE group queues OA tasks', async (t) => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'seal-group-'));
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
  Object.assign(process.env, {
    WORKSPACE: workspace, SEAL_REQUEST_STATE_PATH: path.join(workspace, 'state.json'),
    POPO_GROUP_TID: 'oa', POPO_SEAL_GROUP_TID: 'test', SEAL_TABLE_ENABLED: 'true',
    SEAL_TABLE_DRY_RUN: 'true', SEAL_TABLE_SALES_OPTIONS: '杨巨成',
    POPO_OPEN_ACCESS_TOKEN: 'offline', POPO_ROBOT_SEND_URL: 'https://offline.invalid/send',
  });
  const original = '@盖章小能手 @盖章小能手 盖章\n销售：杨巨成\n客户：江娱\n文件类型：报价单';
  const stamp = 1798500000000;
  // Simulate the two POPO views of the same rich message, including a
  // neighbouring file from the same sender which must never be selected.
  const fakeCli = path.join(workspace, 'fabric.cjs');
  fs.writeFileSync(fakeCli, `
    const args = process.argv.slice(2);
    require('node:fs').appendFileSync('file-queries.txt', '1');
    const body = ${JSON.stringify(original.split("客户：")[0].trim())};
    const stamp = ${stamp};
    const param = key => JSON.parse(args.find(v => v.startsWith(key+'=')).slice(key.length+1));
    if (args[2] === 'popo_message_search' && !args.some(value => value.startsWith('sessionList='))) {
      const result_list = ['oa', 'other', 'test', ''].map(group => ({
        session_id: group, msg_id: 'poll-' + group, content: '@盖章小能手 盖章 12345678', t_msg: Date.now(),
      }));
      console.log(JSON.stringify({data:{result_list}}));
      process.exit(0);
    }
    const ids = ['inline', 'separate', 'multi', 'manual', 'ae-inline'];
    const names = [' 江娱报价单.doc', '', ' A.doc B.doc', '', ' 【结算】#366558 海外项目 2026年10&amp;11月.xlsx 海外 2026.11 结算.pdf\\n附件 3.docx'];
    const group = id => id === 'ae-inline' ? 'oa' : 'test';
    const row = id => ({uuid:id, nfrom:'sender', context:id === 'ae-inline' ? '@盖章小能手 盖章' :
      body+(id==='manual'?' 江娱报价单.doc':'')});
    if (args[2] === 'popo_message_search') {
      const result_list = ids.map((id,i) => ({msg_id:id,nfrom:'sender',session_id:group(id),sessionType:3,
        t_msg:stamp,content:row(id).context.replaceAll('盖章小能手','<HLT>盖章小能手</HLT>')+names[i]}));
      console.log(JSON.stringify({data:{result_list}}));
    } else if (args[2] === 'popo_message_context') {
      const target = param('sessionMsg')[0].uuids[0];
      const contextInfo = [[{uuid:'previous',nfrom:'sender',context:'A.doc'},row(target)]];
      console.log(JSON.stringify({data:{msgContext:[{sessionId:group(target),contextInfo}]}}));
    } else process.exit(1);
  `);
  process.env.POPO_FABRIC_CLI = fakeCli;
  const sent = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, 'https://offline.invalid/send');
    sent.push(JSON.parse(options.body));
    return Response.json({errcode: 0});
  });
  let receive;
  t.mock.method(http, 'createServer', (handler) => {
    receive = handler;
    return { listen() {} };
  });
  await import('./webhook.mjs');
  const { getSealRequest, readState, queuedSealTriggers } = await import('./state.mjs');
  async function deliver(uuid, sessionId, text, extra = {}) {
    const eventData = { uuid, sessionId, text, from: 'sender', ...extra };
    const req = Readable.from([Buffer.from(JSON.stringify({eventData}))]);
    req.method = 'POST';
    await receive(req, { writeHead() { return this; }, end() {} });
  }
  const caption = '@盖章小能手 销售：杨巨成 客户：江娱 文件类型：报价单';
  await deliver('test', 'test', caption, { fileInfo: {name: '江娱报价单.doc', fileId: 'abc'} });
  assert.deepEqual(getSealRequest('test').files, []);
  await t.waitFor(() => assert.equal(sent.length, 1));
  assert.equal(sent[0].receiver, 'test');
  assert.match(sent[0].message.content, /测试模式.*\n客户：江娱\n文件类型：报价单\n销售：杨巨成/);
  await deliver('urgent', 'test', '@盖章小能手 加急盖章');
  assert.equal(sent[1].receiver, 'test');
  assert.equal(sent[1].message.content, '加急盖章请直接联系李卓军');
  await deliver('mpc', 'test', '@盖章小能手 盖章 MPC12345 杨巨成');
  await t.waitFor(() => assert.equal(sent.length, 3));
  assert.ok(sent.every(item => item.receiver === 'test'));
  assert.equal(getSealRequest('mpc'), null);
  assert.match(sent[2].message.content, /请填写/);
  const queries = path.join(workspace, 'file-queries.txt');
  await deliver('with-file', 'test', original, {timetag:stamp, fileInfo:{name:'别的公司合同.doc'}});
  await deliver('previous-file', 'test', '', {msgType:171, fileInfo:{name:'江娱报价单.doc'}});
  await deliver('text-only', 'test', original.replace('@盖章小能手 ', ''), {timetag:stamp});
  await t.waitFor(() => assert.equal(sent.length, 5));
  assert.equal(fs.existsSync(queries), false);
  for (const id of ['with-file', 'text-only']) {
    assert.equal(getSealRequest(id).rows[0].overview, '江娱-报价单');
    assert.equal(getSealRequest(id).rows[0].sales, '杨巨成');
    assert.deepEqual(getSealRequest(id).files, []);
  }
  const both = original.replace('@盖章小能手 盖章', '盖章 12345678');
  await deliver('empty', '', both);
  await deliver('other', 'other', both);
  const aeFile = { fileInfo: { name: '【结算】#12345678 海外项目 10.11月.xlsx' } };
  await deliver('oa', 'oa', '@盖章小能手 盖章12345678', aeFile);
  await deliver('oa', 'oa', '@盖章小能手 盖章12345678', aeFile);
  await deliver('no-code', 'oa', original.replace('江娱', '江娱2026'), aeFile);
  await deliver('after-hours', 'oa', '@盖章小能手 盖章', { ...aeFile, msgType:171, timetag: Date.parse('2026-12-30T23:30:00+08:00') });
  await t.waitFor(() => assert.equal(sent.length, 10));
  assert.equal(getSealRequest('empty'), null);
  for (const id of ['other', 'oa', 'no-code', 'after-hours']) {
    assert.equal(getSealRequest(id).status, 'recorded');
    assert.equal(getSealRequest(id).groupId, id === 'other' ? 'other' : 'oa');
  }
  for (const id of ['oa','no-code','after-hours']) {
    const row = getSealRequest(id).rows[0];
    assert.equal(row.overview, aeFile.fileInfo.name);
    assert.equal(row.sales, undefined);
    assert.equal(row.project, '网易游戏');
  }
  assert.equal(getSealRequest('other').rows[0].project, undefined);
  assert.equal(getSealRequest('other').rows[0].sales, '杨巨成');
  assert.deepEqual(queuedSealTriggers().map(item => [item.id, item.codes]), [['oa', ['12345678']]]);
  assert.ok(readState().recentMessages.every(item => item.sessionId === 'oa'));
  assert.equal(sent.filter(item => item.receiver === 'other').length, 1);
  assert.equal(sent.filter(item => item.message.content === '稍等哦，当晚六点提交').length, 1);
  assert.equal(fs.existsSync(queries), false);
  const missing = '@盖章小能手 盖章 87654321';
  await deliver('oa-missing', 'oa', missing);
  await deliver('oa-missing', 'oa', missing);
  assert.equal(sent.length, 12);
  assert.ok(sent.slice(-2).some(item => item.message.content.includes('未识别到盖章文件')));
  assert.ok(sent.slice(-2).some(item => item.message.content.includes('六点提交')));
  assert.equal(queuedSealTriggers().length, 2);
  const { config } = await import('./config.mjs');
  config.sealTable.enabled = false;
  await deliver('disabled-other', 'other', both);
  await deliver('disabled-oa', 'oa', both);
  assert.equal(sent.length, 13);
  assert.equal(getSealRequest('disabled-oa'), null);
  assert.equal(getSealRequest('disabled-other'), null);
  assert.equal(queuedSealTriggers().at(-1).id, 'disabled-oa');
  config.sealTable.enabled = true;
  await t.test('OA polling rejects other groups and missing source IDs', async () => {
    const { searchRecentSealTriggers, isOaGroup } = await import('./messages.mjs');
    assert.equal(isOaGroup({sessionId:'other', raw:{session_id:'oa'}}), false);
    const triggers = await searchRecentSealTriggers();
    assert.deepEqual(triggers.map(item => item.id), ['poll-oa']);
    assert.ok(readState().recentMessages.every(item => item.sessionId === 'oa'));
  });
  await t.test('AE registration finds the inline filename only on the triggering message', async () => {
    const count = sent.length;
    const queued = queuedSealTriggers().length;
    await deliver('ae-inline', 'oa', '@盖章小能手 盖章', {
      timetag: stamp, fileInfos: [{fileId:'1'}, {fileId:'2'}, {fileId:'3'}],
    });
    await t.waitFor(() => assert.equal(sent.length, count+1), {timeout: 5000});
    const request = getSealRequest('ae-inline');
    assert.equal(request.files[0].source, 'indexed-message');
    assert.equal(request.rows[0].overview, '【结算】#366558 海外项目 2026年10&11月.xlsx');
    assert.equal(request.rows[0].sales, undefined);
    assert.deepEqual(request.rows.map(row => row.overview),
      ['【结算】#366558 海外项目 2026年10&11月.xlsx', '海外 2026.11 结算.pdf', '附件 3.docx']);
    assert.equal(request.rows[0].project, '网易游戏');
    assert.equal(queuedSealTriggers().length, queued);
  });
  await t.test('one AE command registers each attachment in order and queues the MPC once', async () => {
    const count = sent.length;
    const names = ['Z 合同.docx', 'A 对账函.pdf', 'Z 合同.docx'];
    const fileInfos = names.map((name, index) => ({name, fileId:String(index + 1)}));
    const extra = {fileInfo:fileInfos[0], fileInfos, attachments:fileInfos, fromName:'杨巨成'};
    for (let n = 0; n < 2; n++) await deliver('ae-many', 'oa', '@盖章小能手 盖章 456789', extra);
    await t.waitFor(() => assert.equal(sent.length, count + 2));
    const request = getSealRequest('ae-many');
    assert.deepEqual(request.rows.map(row => row.overview), names);
    assert.deepEqual(request.rows.map(row => row.sales), [undefined, undefined, undefined]);
    assert.ok(request.rows.every(row => row.project === '网易游戏'));
    assert.deepEqual(queuedSealTriggers().filter(entry => entry.id === 'ae-many').map(entry => entry.codes), [['456789']]);
    assert.ok(sent.slice(count).some(item => item.message.content.includes('共3条')));
  });
  const incomplete = original.split('客户：')[0].trim();
  for (const id of ['inline', 'multi']) {
    const count = sent.length;
    await deliver(id, 'test', incomplete, {timetag: stamp});
    await deliver(id, 'test', incomplete, {timetag: stamp});
    await t.waitFor(() => assert.equal(sent.length, count+1), {timeout: 5000});
    if (id === 'inline') {
      assert.equal(getSealRequest(id).files[0].name, '江娱报价单.doc');
      assert.equal(getSealRequest(id).rows[0].overview, '江娱-报价单');
      assert.equal(getSealRequest(id).rows[0].sales, '杨巨成');
    } else {
      assert.equal(getSealRequest(id), null);
      assert.match(sent.at(-1).message.content, /请填写客户.*文件类型/);
    }
  }
  const count = sent.length;
  for (const id of ['separate', 'manual']) {
    const text = incomplete + (id === 'manual' ? ' 江娱报价单.doc' : '');
    await deliver(id, 'test', text, {timetag: stamp});
    await deliver(id, 'test', text, {timetag: stamp});
  }
  await t.waitFor(() => assert.equal(sent.length, count+2), {timeout: 55000});
  for (const id of ['separate', 'manual']) assert.equal(getSealRequest(id), null);
  for (const entry of sent.slice(count)) assert.match(entry.message.content, /请填写客户.*文件类型/);
});
