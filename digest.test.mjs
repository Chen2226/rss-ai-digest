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

test('请求流式响应，并拼接分块的 Markdown 摘要', async t => {
  const fetch = mockStream(t, [
    ': keep-alive',
    'data: {"choices":[{"delta":{"role":"assistant"}}]}',
    'data: {"choices":[\r\ndata: {"delta":{"content":"```markdown\\n### 🤖 今日"}}]}',
    'data: {"choices":[{"delta":{"content":"简报\\n```"}}]}',
    'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}',
    'data: {"choices":[]}',
    'data: [DONE]',
  ], '\r\n');

  assert.equal(await generateAiDigest(config, []), '### 🤖 今日简报');
  const [, request] = fetch.mock.calls[0].arguments;
  assert.equal(JSON.parse(request.body).stream, true);
  assert.equal(request.headers.Accept, 'text/event-stream');
});

test('收到 stop 后可以处理正常关闭但省略 [DONE] 的接口', async t => {
  mockStream(t, [
    'data: {"choices":[{"delta":{"content":"简报"},"finish_reason":"stop"}]}',
  ], '\r');

  assert.equal(await generateAiDigest(config, []), '简报');
});

for (const [name, finalEvents, error] of [
  ['提前关闭', [], /未正常完成/],
  ['仅返回 [DONE]', ['data: [DONE]'], /未正常完成/],
  ['截断', ['data: {"choices":[{"finish_reason":"length"}]}'], /截断或过滤/],
  ['过滤', ['data: {"choices":[{"finish_reason":"content_filter"}]}'], /截断或过滤/],
  ['拒绝', ['data: {"choices":[{"delta":{"refusal":"拒绝"}}]}'], /拒绝生成摘要/],
  ['接口在流中报错', ['data: {"error":{"message":"服务异常"}}'], /流式响应出错/],
]) {
  test(`${name}时拒绝部分摘要`, async t => {
    mockStream(t, ['data: {"choices":[{"delta":{"content":"不完整"}}]}', ...finalEvents]);

    await assert.rejects(generateAiDigest(config, []), error);
  });
}

test('模型完成但没有正文时报错', async t => {
  mockStream(t, ['data: {"choices":[{"delta":{},"finish_reason":"stop"}]}', 'data: [DONE]']);

  await assert.rejects(generateAiDigest(config, []), /摘要为空/);
});

for (const status of [502, 503, 504]) {
  test(`HTTP ${status} 后等待并重试流式请求`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const fetch = mockStream(t, [
      'data: {"choices":[{"delta":{"content":"恢复成功"},"finish_reason":"stop"}]}',
      'data: [DONE]',
    ]);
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

test('连续 HTTP 504 最多请求三次并按 2 秒和 4 秒退避', async t => {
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

  await rejected;
  assert.equal(fetch.mock.callCount(), 3);
});

for (const status of [400, 401, 403]) {
  test(`HTTP ${status} 立即报错`, async t => {
    const fetch = t.mock.method(globalThis, 'fetch', async () => new Response('', { status }));

    await assert.rejects(generateAiDigest(config, []), new RegExp(`HTTP ${status}`));
    assert.equal(fetch.mock.callCount(), 1);
  });
}
