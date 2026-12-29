import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { test } from 'node:test';

test('registration group receives its preview, OA and unrelated groups remain isolated', async (t) => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'seal-group-'));
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
  Object.assign(process.env, {
    WORKSPACE: workspace, SEAL_REQUEST_STATE_PATH: path.join(workspace, 'state.json'),
    POPO_GROUP_TID: 'oa', POPO_SEAL_GROUP_TID: 'test', SEAL_TABLE_ENABLED: 'true',
    SEAL_TABLE_DRY_RUN: 'true', SEAL_TABLE_SALES_OPTIONS: '杨巨成',
    POPO_OPEN_ACCESS_TOKEN: 'offline', POPO_ROBOT_SEND_URL: 'https://offline.invalid/send',
  });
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
  const { getSealRequest } = await import('./state.mjs');
  async function deliver(uuid, sessionId, text, extra = {}) {
    const eventData = { uuid, sessionId, text, from: 'sender', ...extra };
    const req = Readable.from([Buffer.from(JSON.stringify({eventData}))]);
    req.method = 'POST';
    await receive(req, { writeHead() { return this; }, end() {} });
  }
  const caption = '@盖章小能手 销售：杨巨成 客户：江娱 文件类型：报价单';
  await deliver('other', 'other', caption);
  await deliver('oa', 'oa', caption);
  await deliver('test', 'test', caption, { fileInfo: {name: '江娱报价单.doc', fileId: 'abc'} });
  assert.equal(getSealRequest('other'), null);
  assert.equal(getSealRequest('oa'), null);
  assert.equal(getSealRequest('test').files[0].name, '江娱报价单.doc');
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
});
