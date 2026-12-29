import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { test } from 'node:test';

const alice = 'alice@example.com';
const bob = 'bob@example.com';
const wake = '盖章小助手';

test('private registration through the local bridge', async t => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'seal-private-'));
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
  Object.assign(process.env, {
    WORKSPACE: workspace, SEAL_REQUEST_STATE_PATH: path.join(workspace, 'state.json'),
    POPO_GROUP_TID: 'oa', POPO_SEAL_GROUP_TID: 'test', SEAL_TABLE_ENABLED: 'true',
    SEAL_TABLE_DRY_RUN: 'true', SEAL_TABLE_SALES_OPTIONS: '杨巨成|李卓军', SEAL_REQUEST_TIMEOUT_MS: '120000',
    POPO_PRIVATE_SEAL_ENABLED: 'true', SEAL_FILE_LOOKUP: 'true', POPO_OPEN_ACCESS_TOKEN: 'offline',
    POPO_ROBOT_SEND_URL: 'https://offline.invalid/send',
  });
  const sent = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, 'https://offline.invalid/send');
    sent.push(JSON.parse(options.body));
    return Response.json({errcode: 0});
  });
  let receive;
  t.mock.method(http, 'createServer', handler => {
    receive = handler;
    return { listen() {} };
  });
  const timers = [];
  const realTimeout = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => {
    if (ms < 110000) return realTimeout(fn, ms, ...args);
    timers.push(fn);
    return {unref() { timers.pop(); }};
  });
  const { readState, updateSealRequest } = await import('./state.mjs');
  const { config } = await import('./config.mjs');
  await import('./webhook.mjs');
  async function deliver(from, uuid, text, extra = {}, channel = 'private', address = '127.0.0.1') {
    const eventData = { uuid, sessionId: 'oa', from, fromName: '李卓军', text, ...extra };
    const req = Readable.from([Buffer.from(JSON.stringify({ channel, eventData }))]);
    req.method = 'POST';
    req.socket = {remoteAddress: address};
    await receive(req, { writeHead() { return this; }, end() {} });
  }
  const requests = () => readState().sealRequests;
  async function expire() {
    for (const req of requests().filter(r => r.status === 'waiting_files')) {
      updateSealRequest(req.id, {deadlineAt: Date.now() - 1});
    }
    for (const fn of timers.splice(0)) await fn();
  }
  await t.test('only a private wake word with a valid sender and enabled local bridge starts a request', async () => {
    for (const text of ['报价单盖章', '请联系盖章小助手', '@盖章小助手 盖章', '盖章小能手', '确认提交']) {
      await deliver(alice, text, text);
    }
    await deliver(alice, 'file', '盖章小助手报价单.doc', {msgType: 171});
    await deliver(alice, 'group', wake, {sessionId: 'test'}, 'group');
    await deliver('', 'empty', wake);
    await deliver('8232468', 'tid', wake);
    await deliver(alice, 'external', wake, {}, 'private', '192.0.2.1');
    config.privateSealEnabled = false;
    await deliver(alice, 'off', wake);
    config.privateSealEnabled = true;
    assert.equal(requests().length, 0);
    assert.equal(sent.length, 0);
  });
  await t.test('two people and a group use the same UUID without sharing files, sales or replies', async () => {
    await deliver(alice, 'shared', wake);
    await deliver(bob, 'shared', wake + ' 帮我给杨巨成的zendure报价单盖章');
    await deliver(alice, 'shared', '@盖章小助手 盖章', {sessionId: 'test'}, 'group');
    await deliver(bob, 'b', '其他合同.pdf', {msgType: 171});
    await deliver(alice, 'a', '[文件] 江娱报价单.doc', {msgType: 171});
    await deliver(alice, 'g', '群聊合同.pdf', {sessionId: 'test', msgType: 171}, 'group');
    await deliver(alice, 'a', '[文件] 江娱报价单.doc', {msgType: 171});
    assert.equal(requests().length, 3);
    assert.deepEqual(requests().map(r => r.files.map(f => f.name)), [['江娱报价单.doc'], ['其他合同.pdf'], ['群聊合同.pdf']]);
    await expire();
    assert.deepEqual(sent.map(x => x.receiver), [alice, bob, 'test']);
    assert.match(sent[0].message.content, /客户：江娱\n文件类型：报价单\n销售：李卓军/);
    assert.match(sent[1].message.content, /客户：zendure\n文件类型：报价单\n销售：杨巨成/);
    assert.equal(readState().queuedSealTriggers.length, 0);
  });
  await t.test('urgent private command replies once and creates no row', async () => {
    for (let n = 0; n < 2; n++) await deliver(bob, 'urgent', wake + ' 加急');
    assert.equal(sent.length, 4);
    assert.equal(sent.at(-1).receiver, bob);
    assert.equal(sent.at(-1).message.content, '加急盖章请直接联系李卓军');
    assert.equal(requests().length, 3);
  });
  await t.test('private multi-file requests keep each filename and require the original chat for confirmation', async () => {
    const name = '江娱报价单.doc';
    await deliver(alice, 'duplicates', wake + '：其他合同', { files: [{name, fileId: '1'}, {name, fileId: '2'}] });
    await expire();
    assert.equal(sent.at(-1).message.content, '请判断是否重复提交');
    await deliver(bob, 'no', '否');
    await deliver(alice, 'group-no', '否', {sessionId: 'test'}, 'group');
    assert.equal(requests().at(-1).status, 'waiting_duplicate_confirmation');
    await deliver(alice, 'no', '否');
    await t.waitFor(() => assert.equal(sent.length, 6));
    assert.equal(sent.at(-1).receiver, alice);
    assert.deepEqual(requests().at(-1).rows.map(r => r.overview), [name, name]);
  });
  await t.test('restart restores private timers, missing file reminder is sent once even after replay', async () => {
    await deliver(bob, 'missing', wake + ' 帮我给杨巨成的报价单盖章');
    timers.length = 0;
    config.sealGroupTids = [];
    await import('./webhook.mjs?restart');
    assert.equal(timers.length, 1);
    await expire();
    await deliver(bob, 'missing', wake);
    await expire();
    assert.equal(sent.length, 8);
    assert.equal(sent.at(-2).message.content, '请上传盖章文件');
    assert.match(sent.at(-1).message.content, /客户：未识别客户\n文件类型：报价单/);
    assert.ok(sent.slice(-2).every(item => item.receiver === bob));
    assert.ok(!fs.readFileSync(path.join(workspace, 'work', 'ae-webhook.log'), 'utf8').includes('zendure'));
  });
  await t.test('out-of-order delivery recovers only files sent after the private command by its sender', async () => {
    const now = Date.now();
    await deliver(alice, 'before', '旧合同.doc', {msgType: 171, timetag: now - 1000});
    await deliver(bob, 'other', '其他合同.doc', {msgType: 171, timetag: now + 10});
    await deliver(alice, 'after', '江娱报价单.doc', {msgType: 171, timetag: now + 20});
    await deliver(alice, 'delayed', wake, {timetag: now});
    await expire();
    assert.deepEqual(requests().at(-1).files.map(f => f.name), ['江娱报价单.doc']);
    assert.match(sent.at(-1).message.content, /客户：江娱/);
  });
  await t.test('private previous attachment supplies customer and type with no upload reminder', async () => {
    const count = sent.length;
    await deliver(alice, 'older-doc', '其他合同.doc', {msgType: 171});
    await deliver(alice, 'near-doc', '[文件] 盖章NAILERCO INC 对账函.doc', {msgType: 171});
    await deliver(bob, 'other-chat', '普通聊天');
    await deliver(alice, 'prior', wake);
    await expire();
    assert.equal(sent.length, count + 1);
    assert.equal(sent.at(-1).receiver, alice);
    assert.deepEqual(requests().at(-1).rows.map(row => row.overview), ['NAILERCO INC-对账函']);
    assert.match(sent.at(-1).message.content, /客户：NAILERCO INC\n文件类型：对账函/);
    await deliver(alice, 'no-reuse', wake);
    await expire();
    assert.equal(requests().at(-1).files.length, 0);
  });
  await t.test('a chat marker breaks adjacency, and an attachment on the command takes priority', async () => {
    await deliver(alice, 'old-doc', '旧合同.doc', {msgType: 171});
    await deliver(alice, 'marker', '');
    await deliver(alice, 'after-chat', wake);
    await expire();
    assert.equal(requests().at(-1).files.length, 0);
    await deliver(alice, 'stale', '旧合同.doc', {msgType: 171});
    await deliver(alice, 'direct', wake, {fileInfo: {name: '江娱报价单.doc'}});
    await expire();
    assert.deepEqual(requests().at(-1).rows.map(row => row.overview), ['江娱-报价单']);
  });
  await t.test('group checks the previous message across all participants and keeps the sales name', async () => {
    config.sealGroupTids = ['test'];
    process.env.SEAL_FILE_LOOKUP = 'false';
    const file = {sessionId: 'test', fileInfo: {name: '江娱报价单.doc'}};
    const trigger = '@盖章小助手 帮我给杨巨成的报价单盖章';
    await deliver(alice, 'group-doc', '', file, 'group');
    await deliver(alice, 'group-prior', trigger, {sessionId: 'test'}, 'group');
    await expire();
    assert.equal(sent.at(-1).receiver, 'test');
    assert.match(sent.at(-1).message.content, /客户：江娱\n文件类型：报价单\n销售：杨巨成/);
    await deliver(alice, 'group-doc2', '', file, 'group');
    await deliver(bob, 'chat', '谢谢', {sessionId: 'test'}, 'group');
    await deliver(alice, 'after-other', trigger, {sessionId: 'test'}, 'group');
    await expire();
    assert.equal(requests().at(-1).files.length, 0);
    await deliver(bob, 'group-doc3', '', file, 'group');
    await deliver(alice, 'other-file', trigger, {sessionId: 'test'}, 'group');
    await expire();
    assert.equal(requests().at(-1).files.length, 0);
  });
  const form = '销售：<a>杨巨成</a><br />客户：江娱<br />文件类型：报价单';
  const attachment = {fileInfo: {name: '江娱报价单.doc'}};
  await t.test('short private form gives one prompt on replay without creating a request', async () => {
    const before = requests().length;
    const replies = sent.length;
    for (let i = 0; i < 2; i++) await deliver(alice, 'short', `盖章<br />${form}`, attachment);
    await expire();
    assert.equal(requests().length, before);
    assert.equal(sent.length, replies + 1);
    assert.equal(sent.at(-1).receiver, alice);
    assert.match(sent.at(-1).message.content, /首行改为“盖章小助手”/);
  });
  await t.test('private mixed attachment with a form in the body uses the labelled sales and customer', async () => {
    await deliver(alice, 'private-form', '[文件]', {
      ...attachment, msgType: 171, content: `<div>${wake}<br />${form}</div>`,
    });
    await expire();
    assert.equal(sent.at(-1).receiver, alice);
    assert.equal(requests().at(-1).rows[0].overview, '江娱-报价单');
    assert.match(sent.at(-1).message.content, /预览.*\n客户：江娱\n文件类型：报价单\n销售：杨巨成$/);
  });
  await t.test('group rich text preserves labels even without a reliable file name', async () => {
    await deliver(alice, 'group-form', '', {
      sessionId: 'test', notify: `@盖章小能手 盖章<br />${form}`,
      fileInfo: {name: '其他合同.doc'},
    }, 'group');
    await expire();
    assert.equal(sent.at(-1).receiver, 'test');
    assert.equal(requests().at(-1).rows[0].overview, '江娱-报价单');
    assert.match(sent.at(-1).message.content, /预览.*\n客户：江娱\n文件类型：报价单\n销售：杨巨成$/);
  });
  await t.test('a partial form preserves the stated customer and gets the type from the file', async () => {
    await deliver(alice, 'partial-form', `${wake}\r\n销售: @杨巨成\r\n客户名称: NAILERCO&nbsp;INC\r\n文件类型：`, attachment);
    await expire();
    assert.equal(requests().at(-1).rows[0].overview, 'NAILERCO INC-报价单');
    assert.equal(requests().at(-1).rows[0].sales, '杨巨成');
  });
  await t.test('urgent keywords in the same message reply once without a registration or reminder', async () => {
    const before = requests().length;
    const count = sent.length;
    const cases = [
      ['private', '麻烦盖章小能手帮忙加急'],
      ['private', '加急<br /><span>盖章小能手</span>'],
      ['group', '@盖章小能手 加急'],
      ['group', '这笔加急，麻烦盖章小能手处理'],
      ['group', '加急 @盖章小能手 盖章'],
    ];
    for (const [index, [channel, text]] of cases.entries()) {
      for (let n = 0; n < 2; n++) {
        await deliver(alice, `urgent-both-${index}`, text, {sessionId: 'test'}, channel);
      }
      assert.equal(sent.length, count + index + 1);
      assert.equal(sent.at(-1).receiver, channel === 'private' ? alice : 'test');
      assert.equal(sent.at(-1).message.content, '加急盖章请直接联系李卓军');
    }
    await expire();
    assert.equal(requests().length, before);
    assert.equal(sent.length, count + cases.length);
  });
  await t.test('separate messages, quotes, file names and unrelated groups do not combine keywords', async () => {
    const count = sent.length;
    await deliver(bob, 'word1', '盖章小能手');
    await deliver(bob, 'word2', '加急', {quoteInfo: {text: '盖章小能手'}});
    await deliver(bob, 'word3', '[文件] 盖章小能手加急.doc', {msgType: 171});
    await deliver(bob, 'word4', '盖章小能手 加急', {sessionId: 'other'}, 'group');
    await expire();
    assert.equal(sent.length, count);
  });
  await t.test('OA group can receive a keyword reply without an MPC number', async () => {
    const count = sent.length;
    await deliver(alice, 'oa-urgent', '@盖章小能手 加急', {sessionId: 'oa'}, 'group');
    assert.equal(sent.length, count + 1);
    assert.equal(sent.at(-1).receiver, 'oa');
    assert.equal(sent.at(-1).message.content, '加急盖章请直接联系李卓军');
    assert.equal(readState().queuedSealTriggers.length, 0);
  });
});
