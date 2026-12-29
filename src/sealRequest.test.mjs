import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { test, after } from 'node:test';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ae-seal-request-'));
process.env.SEAL_REQUEST_STATE_PATH = path.join(tempDir, 'state.json');
process.env.SEAL_TABLE_ENABLED = 'true';
process.env.SEAL_TABLE_DRY_RUN = 'true';
process.env.SEAL_TABLE_SALES_OPTIONS = '杨巨成|李卓军';
process.env.SEAL_REQUEST_TIMEOUT_MS = '120000';

const { normalizeMessage, isSealMention, isUrgentSealRequest } = await import('./messages.mjs');
const {
  attachFileToSealRequest,
  createSealRequest,
  finalizeSealRequest,
  confirmSealRequestNotDuplicate,
  formatMissingFileFeedback,
  formatSealRequestFeedback,
  isDuplicateNegativeReply,
  parseFileName,
  parseRequestText,
} = await import('./sealRequest.mjs');

function message(id, text, extra = {}) {
  const raw = { id, text, session_id: 'test-group', from: 'sales-1', fromName: '杨巨成', ...extra };
  return normalizeMessage(raw);
}

async function finalize(id) {
  const events = [];
  await finalizeSealRequest(id, { force: true, onComplete: (event) => events.push(event) });
  return events;
}

test('only a bot mention containing seal triggers the registration route', () => {
  assert.equal(isSealMention({ text: '帮我给zendure报价单盖章' }), false);
  assert.equal(isSealMention({ text: '@盖章小助手 帮我给zendure报价单盖章' }), true);
  assert.equal(isUrgentSealRequest({ text: '@盖章小助手 帮我给zendure报价单盖章 加急' }), true);
  assert.deepEqual(parseRequestText('帮我给杨巨成的zendure报价单盖章'), {
    raw: '帮我给杨巨成的zendure报价单盖章',
    customer: 'zendure',
    fileType: '报价单',
    reliable: true,
    unknownSalesCandidate: '杨巨成',
  });
});

test('single request uses command text first and resolves the initiator as sales', async () => {
  const request = createSealRequest(message('single', '@盖章小助手 帮我给zendure报价单盖章'));
  const events = await finalize(request.id);
  assert.equal(events[0].type, 'recorded');
  assert.equal(events[0].rows.length, 1);
  assert.deepEqual(events[0].rows[0], {
    overview: 'zendure-报价单',
    customer: 'zendure',
    fileType: '报价单',
    sales: '杨巨成',
    originalFileName: '',
    sourceMessageId: '',
  });
  assert.match(formatSealRequestFeedback({ rows: events[0].rows, dryRun: true }), /销售：杨巨成/);
});

test('a single file name is used when the command cannot identify the request', async () => {
  const request = createSealRequest(message('file-name', '@盖章小助手 盖章', {
    files: [{ name: '盖章NAILERCO INC 对账函.doc', fileId: 'file-1' }],
  }));
  const events = await finalize(request.id);
  assert.equal(events[0].rows[0].customer, 'NAILERCO INC');
  assert.equal(events[0].rows[0].fileType, '对账函');
  assert.equal(events[0].rows[0].overview, 'NAILERCO INC-对账函');
  assert.equal(events[0].rows[0].originalFileName, '盖章NAILERCO INC 对账函.doc');
});

test('multiple files create one row per file and preserve each original file name', async () => {
  const request = createSealRequest(message('multiple', '@盖章小助手 帮我给zendure报价单盖章', {
    files: [
      { name: '盖章NAILERCO INC 对账函.doc', fileId: 'file-1' },
      { name: '盖章ZENDURE 报价单.pdf', fileId: 'file-2' },
    ],
  }));
  const events = await finalize(request.id);
  assert.equal(events[0].rows.length, 2);
  assert.deepEqual(events[0].rows.map((row) => row.overview), [
    '盖章NAILERCO INC 对账函.doc',
    '盖章ZENDURE 报价单.pdf',
  ]);
});

test('duplicate file and customer names pause for confirmation, then negative confirmation records rows', async () => {
  const request = createSealRequest(message('duplicate', '@盖章小助手 盖章', {
    files: [
      { name: '盖章NAILERCO INC 对账函.doc', fileId: 'file-1' },
      { name: '盖章NAILERCO INC 对账函.doc', fileId: 'file-2' },
    ],
  }));
  const duplicateEvents = await finalize(request.id);
  assert.equal(duplicateEvents[0].type, 'duplicate');
  assert.equal(isDuplicateNegativeReply({ text: '否', raw: { text: '否' } }), true);
  const confirmedEvents = [];
  await confirmSealRequestNotDuplicate(request.id, (event) => confirmedEvents.push(event));
  assert.equal(confirmedEvents[0].type, 'recorded');
  assert.equal(confirmedEvents[0].rows.length, 2);
});

test('missing file still produces a registration row and a single missing-file notice', async () => {
  const request = createSealRequest(message('missing', '@盖章小助手 帮我给zendure报价单盖章'));
  const events = await finalize(request.id);
  assert.equal(events[0].type, 'recorded');
  assert.equal(events[0].request.files.length, 0);
  assert.equal(formatMissingFileFeedback(), '请上传盖章文件');
});

test('unrecognized explicit name falls back to the initiator sales option', async () => {
  const request = createSealRequest(message('sales-fallback', '@盖章小助手 帮我给王小明的zendure报价单盖章'));
  const events = await finalize(request.id);
  assert.equal(events[0].rows[0].sales, '杨巨成');
});

test('a file sent after the command is attached to the active request', async () => {
  const request = createSealRequest(message('late-file', '@盖章小助手 帮我给zendure报价单盖章'));
  attachFileToSealRequest(message('late-file-attachment', '盖章NAILERCO INC 对账函.doc', {
    files: [{ name: '盖章NAILERCO INC 对账函.doc', fileId: 'late-file-1' }],
  }));
  const events = await finalize(request.id);
  assert.equal(events[0].rows[0].overview, 'zendure-报价单');
  assert.equal(events[0].request.files.length, 1);
});
test('file name parser keeps the original extension separately', () => {
  const parsed = parseFileName('盖章NAILERCO INC 对账函.doc');
  assert.equal(parsed.original, '盖章NAILERCO INC 对账函.doc');
  assert.equal(parsed.customer, 'NAILERCO INC');
  assert.equal(parsed.fileType, '对账函');
});

after(() => fs.rmSync(tempDir, { recursive: true, force: true }));



test('document type alone does not become a customer', async () => {
  const request = createSealRequest(message('type-only', '@盖章小能手 帮我给杨巨成的报价单盖章'));
  const [event] = await finalize(request.id);
  assert.equal(event.rows[0].overview, '未识别客户-报价单');
});

test('type 171 with name in context attaches to its sender', async () => {
  const request = createSealRequest(message('doc', '@盖章小能手 帮我给杨巨成的报价单盖章'));
  attachFileToSealRequest(message('doc-file', '', { msgType: 171, context: '江娱报价单.doc' }));
  const [event] = await finalize(request.id);
  assert.equal(event.rows[0].overview, '江娱-报价单');
  assert.equal(event.rows[0].sales, '杨巨成');
  assert.equal(event.request.files.length, 1);
});

test('a filename in plain text can supply the customer without claiming upload', async () => {
  const request = createSealRequest(message('name-hint', '@盖章小能手 帮我给杨巨成的报价单盖章 江娱报价单.doc'));
  const [event] = await finalize(request.id);
  assert.equal(event.rows[0].overview, '江娱-报价单');
  assert.equal(event.request.files.length, 0);
});

test('recovery isolates sender, session, time window and consecutive requests', async () => {
  const { collectRecoveredFiles } = await import('./sealRequest.mjs');
  const request = { triggerTime: 1000, groupId: 'test', sender: 'sales-1' };
  const file = { session_id: 'test', nfrom: 'sales-1', t_msg: 2000, msg_type: 171, content: '江娱报价单.doc', msg_id: 'ok' };
  const files = collectRecoveredFiles(request, [
    file, file, { ...file, msg_id: 'other', nfrom: 'sales-2' }, { ...file, msg_id: 'group', session_id: 'other' },
    { ...file, msg_id: 'old', t_msg: 999 }, { ...file, msg_id: 'later', t_msg: 5000 },
    { ...file, msg_id: 'command', t_msg: 3000, msg_type: 1, content: '@盖章小能手 盖章' },
    { ...file, msg_id: 'next', t_msg: 4000 },
  ], 4500);
  assert.deepEqual(files.map(item => item.messageId), ['ok']);
});

test('group history fallback selects only an adjacent real upload by the requester', async () => {
  const { previousGroupFiles } = await import('./sealRequest.mjs');
  const request = { id: 'anchor', triggerTime: 200000, groupId: 'test', sender: 'sales-1' };
  const file = { session_id: 'test', nfrom: 'sales-1', t_msg: 199000, msg_type: 171, content: '江娱报价单.doc', msg_id: 'doc' };
  const text = { ...file, msg_type: 1, t_msg: 199500, msg_id: 'text' };
  assert.equal(previousGroupFiles(request, [text, file]).length, 0);
  assert.equal(previousGroupFiles(request, [file, {...text, nfrom: 'sales-2'}]).length, 0);
  assert.equal(previousGroupFiles(request, [{...file, nfrom: 'sales-2'}]).length, 0);
  assert.equal(previousGroupFiles(request, [{...file, t_msg: 1}]).length, 0);
  assert.equal(previousGroupFiles(request, [file, {...text, session_id: 'other'}])[0].name, '江娱报价单.doc');
});
