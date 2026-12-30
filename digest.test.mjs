import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { generateAiDigest } from './digest.mjs';

const config = {
  llmBaseUrl: 'https://llm.example.test/v1',
  llmApiKey: 'test-key',
  llmModel: 'test-model',
  lookbackHours: 24,
};

function mockStream(t, events, lineBreak = '\n') {
  const bytes = new TextEncoder().encode(
    [...events, ''].join(lineBreak.repeat(2)),
  );
  let offset = 0;
  const body = new ReadableStream({
    pull(controller) {
      // 每次只发送一个字节，覆盖事件边界和 UTF-8 字符被拆开的情况。
      if (offset === bytes.length) controller.close();
      else controller.enqueue(bytes.subarray(offset, ++offset));
    },
  });
  return t.mock.method(globalThis, 'fetch', async () => new Response(body, {
    headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
  }));
}

function completedEvent(text) {
  return `event: response.completed\ndata: ${JSON.stringify({
    type: 'response.completed',
    response: {
      id: 'resp_test',
      status: 'completed',
      output: [
        { type: 'reasoning', summary: [] },
        { type: 'message', status: 'completed', content: [{ type: 'output_text', text }] },
      ],
    },
  })}`;
}

test('请求 Responses 流式响应，并正确读取分块的 Markdown 摘要', async t => {
  const fetch = mockStream(t, [
    ': keep-alive',
    'event: response.created\r\ndata: {"type":"response.created",\r\ndata: "response":{"status":"in_progress"}}',
    'data: {"type":"response.output_text.delta","delta":"```markdown\\n### 🤖 今日"}',
    'data: {"type":"response.output_text.delta","delta":"简报\\n```"}',
    completedEvent('```markdown\n### 🤖 今日简报\n```'),
  ], '\r\n');

  assert.equal(await generateAiDigest(config, []), '### 🤖 今日简报');
  const [url, request] = fetch.mock.calls[0].arguments;
  assert.equal(url, `${config.llmBaseUrl}/responses`);
  const body = JSON.parse(request.body);
  assert.equal(body.stream, true);
  assert.equal(body.store, false);
  assert.equal(body.max_output_tokens, 16384);
  assert.match(body.instructions, /资深的技术主编/);
  assert.match(body.input, /0 篇文章列表/);
  assert.equal(body.messages, undefined);
  assert.equal(body.temperature, undefined);
  assert.equal(request.headers.Accept, 'text/event-stream');
});

test('从 completed 提取正文，支持 CR 分隔的 SSE', async t => {
  mockStream(t, [completedEvent('简报')], '\r');

  assert.equal(await generateAiDigest(config, []), '简报');
});

for (const [name, finalEvents, error] of [
  ['提前关闭', [], /未正常完成/],
  ['仅返回 [DONE]', ['data: [DONE]'], /未正常完成/],
  ['截断', ['data: {"type":"response.incomplete","response":{"status":"incomplete","incomplete_details":{"reason":"max_output_tokens"}}}'], /max_output_tokens/],
  ['过滤', ['data: {"type":"response.incomplete","response":{"status":"incomplete","incomplete_details":{"reason":"content_filter"}}}'], /content_filter/],
  ['模型失败', ['data: {"type":"response.failed","response":{"status":"failed","error":{"code":"server_error"}}}'], /server_error/],
  ['拒绝', ['data: {"type":"response.refusal.delta","delta":"拒绝"}'], /拒绝生成摘要/],
  ['接口在流中报错', ['data: {"type":"error","code":"server_error"}'], /流式响应出错/],
  ['completed 状态无效', ['data: {"type":"response.completed","response":{"status":"in_progress"}}'], /未正常完成/],
  ['completed 缺少 output', ['data: {"type":"response.completed","response":{"status":"completed"}}'], /格式无效/],
  ['最终结果拒绝', ['data: {"type":"response.completed","response":{"status":"completed","output":[{"type":"message","status":"completed","content":[{"type":"refusal","refusal":"拒绝"}]}]}}'], /拒绝生成摘要/],
  ['消息未完成', ['data: {"type":"response.completed","response":{"status":"completed","output":[{"type":"message","status":"incomplete","content":[]}]}}'], /未正常完成/],
]) {
  test(`${name}时拒绝部分摘要`, async t => {
    mockStream(t, ['data: {"type":"response.output_text.delta","delta":"不完整"}', ...finalEvents]);

    await assert.rejects(generateAiDigest(config, []), error);
  });
}

test('模型完成但没有正文时报错', async t => {
  mockStream(t, [completedEvent('')]);

  await assert.rejects(generateAiDigest(config, []), /摘要为空/);
});

test('额度耗尽时报告响应 ID、额度和推理用量', async t => {
  mockStream(t, [`data: ${JSON.stringify({
    type: 'response.incomplete',
    response: {
      id: 'resp_limit',
      status: 'incomplete',
      incomplete_details: { reason: 'max_output_tokens' },
      max_output_tokens: 16384,
      usage: { output_tokens: 16384, output_tokens_details: { reasoning_tokens: 16000 } },
    },
  })}`]);

  await assert.rejects(generateAiDigest(config, []), error => {
    assert.match(error.message, /resp_limit/);
    assert.match(error.message, /max_output_tokens/);
    assert.match(error.message, /16384/);
    assert.match(error.message, /"reasoning_tokens":16000/);
    return true;
  });
});

for (const status of [502, 503, 504]) {
  test(`HTTP ${status} 后等待并重试流式请求`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const fetch = mockStream(t, [completedEvent('恢复成功')]);
    let cancelled = false;
    fetch.mock.mockImplementationOnce(async () => new Response(new ReadableStream({
      cancel() { cancelled = true; },
    }), { status }));

    const pending = generateAiDigest(config, []);
    pending.catch(() => {});
    await setImmediate();
    assert.equal(fetch.mock.callCount(), 1);
    assert.equal(cancelled, true);
    t.mock.timers.tick(2000);

    assert.equal(await pending, '恢复成功');
    assert.equal(fetch.mock.callCount(), 2);
    const requests = fetch.mock.calls.map(call => call.arguments[1]);
    assert.equal(requests[0].body, requests[1].body);
    assert.notEqual(requests[0].signal, requests[1].signal);
  });
}

test('连续 HTTP 504 重试三次并按 2 秒、4 秒和 8 秒退避', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response('', { status: 504 }));
  const rejected = assert.rejects(generateAiDigest(config, []), /HTTP 504/);
  await setImmediate();
  assert.equal(fetch.mock.callCount(), 1);
  t.mock.timers.tick(2000);
  await setImmediate();
  assert.equal(fetch.mock.callCount(), 2);
  t.mock.timers.tick(3999);
  await setImmediate();
  assert.equal(fetch.mock.callCount(), 2);
  t.mock.timers.tick(1);
  await setImmediate();
  assert.equal(fetch.mock.callCount(), 3);
  t.mock.timers.tick(7999);
  await setImmediate();
  assert.equal(fetch.mock.callCount(), 3);
  t.mock.timers.tick(1);

  await rejected;
  assert.equal(fetch.mock.callCount(), 4);
});

test('网络请求失败后重试三次', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const fetch = t.mock.method(globalThis, 'fetch', async () => {
    throw new Error('网络不可用');
  });
  const rejected = assert.rejects(generateAiDigest(config, []), /网络不可用/);
  await setImmediate();
  assert.equal(fetch.mock.callCount(), 1);
  t.mock.timers.tick(2000);
  await setImmediate();
  assert.equal(fetch.mock.callCount(), 2);
  t.mock.timers.tick(4000);
  await setImmediate();
  assert.equal(fetch.mock.callCount(), 3);
  t.mock.timers.tick(8000);
  await rejected;
  assert.equal(fetch.mock.callCount(), 4);
});

for (const status of [400, 401, 403]) {
  test(`HTTP ${status} 立即报错`, async t => {
    const fetch = t.mock.method(globalThis, 'fetch', async () => new Response('', { status }));

    await assert.rejects(generateAiDigest(config, []), new RegExp(`HTTP ${status}`));
    assert.equal(fetch.mock.callCount(), 1);
  });
}
