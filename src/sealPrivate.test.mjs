import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { test } from 'node:test';

const alice = 'alice@example.com';
const bob = 'bob@example.com';
const wake = '盖章小能手';

test('private registration through the local bridge', async t => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'seal-private-'));
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
  Object.assign(process.env, {
    WORKSPACE: workspace, SEAL_REQUEST_STATE_PATH: path.join(workspace, 'state.json'),
    POPO_GROUP_TID: 'oa', POPO_SEAL_GROUP_TID: 'test', SEAL_TABLE_ENABLED: 'true',
    SEAL_TABLE_DRY_RUN: 'true', SEAL_TABLE_SALES_OPTIONS: '杨巨成|李卓军',
    POPO_PRIVATE_SEAL_ENABLED: 'true', POPO_OPEN_ACCESS_TOKEN: 'offline',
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
  const { readState } = await import('./state.mjs');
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
  const form = wake + '\n客户：江娱\n文件类型：报价单';
  const attachment = { fileInfo: { name: '无关合同.doc' } };
  await t.test('only a private wake word with a valid sender and enabled local bridge starts a request', async () => {
    for (const text of ['报价单盖章', '请联系盖章小能手', '@盖章小能手 盖章', '确认提交']) {
      await deliver(alice, text, text, attachment);
    }
    await deliver(alice, 'file', '盖章小能手报价单.doc', {msgType: 171});
    await deliver(alice, 'group', form, {sessionId: 'test', ...attachment}, 'group');
    await deliver('', 'empty', form, attachment);
    await deliver('8232468', 'tid', form, attachment);
    await deliver(alice, 'external', form, attachment, 'private', '192.0.2.1');
    config.privateSealEnabled = false;
    await deliver(alice, 'off', form, attachment);
    config.privateSealEnabled = true;
    assert.equal(requests().length, 0);
    assert.equal(sent.length, 0);
  });
  await t.test('old wake and short form give a single hint on replay', async () => {
    for (const old of ['盖章小助手', '盖章']) {
      for (let i = 0; i < 2; i++) await deliver(alice, old, form.replace(wake, old), attachment);
    }
    assert.equal(sent.length, 2);
    assert.ok(sent.every(item => item.message.content.includes(wake)));
    assert.equal(requests().length, 0);
  });
  await t.test('two people and a group use the same UUID without sharing files, sales or replies', async () => {
    const count = sent.length;
    await deliver(alice, 'shared', wake, {content: form + '<br/>销售：杨巨成', ...attachment, msgType:171});
    await deliver(bob, 'shared', form.replace('江娱','无'), {attachments: [{file_name:'有道.doc'}]});
    await deliver(alice, 'shared', '@'+form, {sessionId: 'test', fileInfos:[{fileId:'group'}]}, 'group');
    await t.waitFor(() => assert.equal(sent.length, count + 3));
    assert.equal(requests().length, 3);
    const replies = new Map(sent.slice(count).map(item => [item.receiver, item.message.content]));
    assert.match(replies.get(alice), /客户：江娱\n文件类型：报价单\n销售：杨巨成/);
    assert.match(replies.get(bob), /客户：\n文件类型：报价单\n销售：李卓军/);
    assert.match(replies.get('test'), /客户：江娱\n文件类型：报价单\n销售：李卓军/);
  });
  await t.test('text is sufficient in both channels, even with zero or multiple attachments', async () => {
    const count = sent.length;
    const before = requests().length;
    for (const channel of ['private','group']) {
      const extra = {sessionId:'test'};
      const text = (channel === 'group' ? '@' : '') + form + '\n销售：杨巨成';
      await deliver(bob,'before','',{...extra,...attachment}, channel);
      for (let i=0; i<2; i++) await deliver(bob,'text-only',text,extra,channel);
      await deliver(bob,'multi',text,{...extra,files:[{name:'A'},{name:'B'}]},channel);
    }
    await t.waitFor(() => assert.equal(sent.length, count + 4));
    assert.equal(requests().length, before + 4);
    for (const {message} of sent.slice(count)) assert.match(message.content, /客户：江娱\n文件类型：报价单\n销售：杨巨成/);
  });
  await t.test('missing private fields use the current filename or ask for missing text', async () => {
    const count = sent.length;
    await deliver(bob,'partial',wake+' 客户：江娱',{fileInfo:{name:'有道结算单.doc'}});
    await t.waitFor(() => assert.equal(sent.length, count + 1));
    assert.match(sent.at(-1).message.content, /客户：江娱\n文件类型：结算单/);
    await deliver(bob,'incomplete',wake+' 客户：江娱');
    assert.equal(sent.at(-1).message.content, '请填写文件类型。');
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
    assert.equal(requests().length, before);
    assert.equal(sent.length, count + cases.length);
  });
  await t.test('urgent keywords must occur in one text and work in new groups', async () => {
    const count = sent.length;
    await deliver(bob, 'word1', '请联系盖章小能手');
    await deliver(bob, 'word2', '加急', {quoteInfo: {text: '盖章小能手'}});
    await deliver(bob, 'word3', '[文件] 盖章小能手加急.doc', {msgType: 171});
    assert.equal(sent.length, count);
    await deliver(bob, 'word4', '盖章小能手 加急', {sessionId: 'other'}, 'group');
    assert.equal(sent.length, count + 1);
    assert.equal(sent.at(-1).receiver, 'other');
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
