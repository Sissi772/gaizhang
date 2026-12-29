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
});
