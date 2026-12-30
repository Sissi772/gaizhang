import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { test, after } from 'node:test';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ae-seal-request-'));
process.env.SEAL_REQUEST_STATE_PATH = path.join(tempDir, 'state.json');
process.env.SEAL_TABLE_ENABLED = 'true';
process.env.SEAL_TABLE_DRY_RUN = 'true';
process.env.SEAL_TABLE_SALES_OPTIONS = '杨巨成|魏琳昌|李卓军';
process.env.WORKSPACE = tempDir;
process.env.POPO_SEAL_GROUP_TID = 'test-group';

after(() => fs.rmSync(tempDir, { recursive: true, force: true }));
const { normalizeMessage, registrationCommand, registrationAttachments } = await import('./messages.mjs');
const { createSealRequest, lookupInlineFile, finalizeSealRequest, formatSealRequestFeedback, parseRequestText, restoreSealRequestSchedules } = await import('./sealRequest.mjs');
const { getSealRequest, updateSealRequest } = await import('./state.mjs');

function message(id, text, extra = {}) {
  return normalizeMessage({ id, text, session_id: 'test-group', from: 'sales-1', fromName: '李卓军',
    fileInfo: { name: '其他客户合同.doc' }, ...extra });
}

async function preview(anchor) {
  const request = createSealRequest(anchor);
  assert.ok(request.id, request.error);
  let event;
  await finalizeSealRequest(request.id, { onComplete: value => { event = value; } });
  return event;
}

const form = '@盖章小能手\n客户：江娱\n文件类型：报价单';

test('one card per complete form regardless of a rendered file line', async () => {
  const a = message('1', '@盖章小能手 盖章<br />销售：<a>杨巨成</a><br />客户：江娱<br />文件类型：报价单',
    {fileInfo: {name: '江娱报价单.doc'}});
  const b = message('2', '[富文本]', {notify: '@盖章小能手',
    content: '@盖章小能手\n销售：魏琳昌\n客户：无\n文件类型：对账单\n10.11月对账单 - 有道 .doc',
    fileInfo: {name: '10.11月对账单 - 有道 .doc'}});
  const [first, second] = await Promise.all([preview(a), preview(b)]);
  assert.deepEqual(first.result.payloadPreview, [{需求概述: '江娱-报价单', 销售: '杨巨成'}]);
  assert.deepEqual(second.result.payloadPreview, [{需求概述: '对账单', 销售: '魏琳昌'}]);
  assert.equal(second.rows[0].customer, '');
  assert.equal(second.rows[0].sourceMessageId, b.id);
  assert.equal(formatSealRequestFeedback(second), '该盖章需求已记录\n客户：\n文件类型：对账单\n销售：魏琳昌');
});

test('fields preserve spaces and custom types, including inline colon labels', async () => {
  const event = await preview(message('custom', '@盖章小能手 客户名称: NAILERCO&nbsp;INC，文件类型：自定义文件 A；销售: @杨巨成'));
  assert.deepEqual(event.result.payloadPreview, [{需求概述: 'NAILERCO INC-自定义文件 A', 销售: '杨巨成'}]);
});

test('use the sales name mentioned anywhere in the command before the sender', async () => {
  const event = await preview(message('text-sales', form + '\n销售：未知\n请交给魏琳昌'));
  assert.equal(event.rows[0].sales, '魏琳昌');
});

test('sender name fallback excludes file card, quote and text before @', async () => {
  const event = await preview(message('sender', '杨巨成 ' + form + '\n销售：未知\n魏琳昌.doc', {
    fileInfo: {name: '魏琳昌.doc'}, quoteInfo: {name: '杨巨成.doc'},
  }));
  assert.deepEqual(event.result.payloadPreview, [{需求概述: '江娱-报价单', 销售: '李卓军'}]);
});

test('no sales match leaves the column unset and reports the missing name', async () => {
  const event = await preview(message('unknown', form, {fromName: '其他同事'}));
  assert.deepEqual(event.result.payloadPreview, [{需求概述: '江娱-报价单'}]);
  assert.match(formatSealRequestFeedback(event), /销售：未识别销售名称/);
});

test('unresolved fields and repeated labels require clarification', () => {
  for (const text of ['帮我给江娱报价单盖章','客户：江娱', '客户：\n文件类型：报价单', '文件类型：报价单',
    '客户：无\n文件类型：', '客户：无\n文件类型：报价单\n客户名称：江娱']) {
    assert.ok(createSealRequest(message('bad', '@盖章小能手 ' + text, {fileInfo:null})).error);
    assert.equal(getSealRequest('bad'), null);
  }
  assert.ok(parseRequestText('江娱报价单.doc').error);
});

test('group registration needs a mention followed by the form or 盖章', () => {
  for (const text of ['盖章小能手 客户：江娱 文件类型：报价单', '客户：江娱 文件类型：报价单 @盖章小能手', '@盖章小能手 谢谢']) {
    assert.equal(registrationCommand(message('ignore', text)), null);
  }
});

test('quoted files and filename text cannot fill gaps', () => {
  const anchor = message('quoted', '@盖章小能手 盖章\n[文件]江娱报价单.doc', {fileInfo: null, quoteInfo: {fileName:'A.doc'}});
  assert.match(createSealRequest(anchor).error, /客户.*文件类型/);
});

test('mirror fields count once, two same-name files within one list count twice', () => {
  const one = {fileName:'A.pdf',fileId:'1'};
  assert.equal(registrationAttachments({fileInfo:one, files:[one], fileName:'A.pdf'}).length, 1);
  for (const files of [[one, {...one,fileId:'2'}],[{name:'A.pdf'},{name:'A.pdf'}]]) {
    assert.match(createSealRequest(message('multi', '@盖章小能手 盖章', {fileInfo:null,files})).error, /分条/);
  }
});

test('concurrent callbacks and replay produce only one preview', async () => {
  const anchor = message('retry', form);
  createSealRequest(anchor);
  const events = [];
  const finish = () => finalizeSealRequest(anchor.id, {onComplete: event => events.push(event)});
  await Promise.all([finish(), finish()]);
  assert.equal(createSealRequest(anchor).status, 'recorded');
  await finish();
  assert.equal(events.length, 1);
});

test('restart only resumes complete ready forms in the configured group', async t => {
  createSealRequest(message('restart', form));
  createSealRequest(message('uncertain', form));
  updateSealRequest('uncertain', {status: 'writing'});
  createSealRequest(message('elsewhere', form, {session_id: 'another-group'}));
  const notices = [];
  const warning = t.mock.method(console, 'warn', () => {});
  restoreSealRequestSchedules({groupId: 'test-group', onComplete: event => notices.push(event.request.id)});
  await t.waitFor(() => assert.deepEqual(notices, ['restart']));
  assert.equal(getSealRequest('uncertain').status, 'writing');
  assert.equal(getSealRequest('elsewhere').status, 'ready');
  assert.match(warning.mock.calls[0].arguments[0], /uncertain/);
});

test('complete form never accesses attachments, even on replay', async () => {
  const anchor = message('without-read', form + '\n销售：杨巨成');
  Object.defineProperty(anchor.raw, 'fileInfo', {get() { throw Error('unexpected attachment read'); }});
  const result = await preview(anchor);
  assert.equal(result.rows[0].overview, '江娱-报价单');
  assert.equal(result.rows[0].sales, '杨巨成');
  assert.equal(createSealRequest(anchor).status, 'recorded');
});

test('filename fills only missing fields, respecting explicit 无 and sender priority', async () => {
  const cases = [
    ['销售：杨巨成', '盖章NAILERCO INC 对账函.doc', 'NAILERCO INC-对账函'],
    ['客户：江娱', '其他客户-报价单.doc', '江娱-报价单'],
    ['客户：无', '江娱对账单.pdf', '对账单'],
    ['文件类型：结算单', '江娱报价单.doc', '江娱-结算单'],
    ['客户：\n文件类型：报价单', '江娱报价单.doc', '江娱-报价单'],
  ];
  for (const [id, [text, name, overview]] of cases.entries()) {
    const event = await preview(message('fallback-' + id, '@盖章小能手 盖章\n' + text, {fileInfo: {name}}));
    assert.equal(event.rows[0].overview, overview);
    assert.equal(event.rows[0].sales, id === 0 ? '杨巨成' : '李卓军');
    assert.equal(event.rows[0].originalFileName, name);
  }
  assert.match(parseRequestText('文件类型：报价单', '报价单.doc').error, /客户/);
  assert.match(parseRequestText('客户：江娱', '扫描件.pdf').error, /文件类型/);
});

test('empty labels: a late filename and transient search/context failures still yield one card', async () => {
  const body = '@盖章小能手      盖章\n销售：杨巨成\n客户：\n文件类型：';
  const anchor = message('delayed', body, {fileInfo: null, timetag: 1798500000000});
  const command = registrationCommand(anchor);
  assert.equal(createSealRequest(anchor, command).needsFileLookup, true);
  const hit = {session_id: anchor.sessionId, sessionType: 3, nfrom: anchor.sender,
    msg_id: anchor.id, t_msg: anchor.timetag, content: body.replace('盖章小能手','<HLT>盖章小能手</HLT>')};
  let searches = 0;
  let contexts = 0;
  const invoke = async tool => {
    if (tool === 'popo_message_search') {
      searches++;
      if (searches === 1) throw new Error('timeout');
      if (searches === 2) return {result_list: [{...hit, msg_id:'neighbour', content:hit.content+' 其他公司合同.doc'}]};
      if (searches === 3) return {result_list: [hit]};
      return {result_list: [{...hit, content:hit.content+' 江娱报价单.doc'}]};
    }
    assert.equal(tool, 'popo_message_context');
    if (++contexts === 1) throw new Error('context timeout');
    return {msgContext: [{sessionId: anchor.sessionId, contextInfo: [[
      {uuid: anchor.id, nfrom: anchor.sender, context: body},
    ]]}]};
  };
  const waits = [];
  const match = await lookupInlineFile(anchor, invoke, async ms => waits.push(ms));
  assert.equal(searches, 5);
  assert.equal(contexts, 2);
  assert.equal(waits.length, 4);
  assert.equal(match.file.name, '江娱报价单.doc');
  const request = createSealRequest(anchor, command, [match.file]);
  assert.equal(request.status, 'ready');
  const event = await preview(anchor);
  assert.deepEqual(event.result.payloadPreview, [{需求概述: '江娱-报价单', 销售: '杨巨成'}]);
});
