import 'reflect-metadata';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { ConfigService } from '@nestjs/config';
import { ValidationPipe } from '@nestjs/common';
import { createModelRuntime, supportsExplicitGeminiContextCache } from '../dist/models/model-provider.js';
import { getModelPrice } from '../dist/chat/model-pricing.js';
import { CompleteChatDto } from '../dist/chat/dto/complete-chat.dto.js';
import { AgentStorage } from '../dist/agent/agent-storage.js';
import { PiSessionFactory } from '../dist/agent/pi-session.factory.js';

test('Gemini is accepted by request validation and requires its own key', async () => {
  const pipe = new ValidationPipe({ transform: true, whitelist: true });
  const dto = await pipe.transform({ message: '你好', provider: 'gemini' }, { type: 'body', metatype: CompleteChatDto });
  assert.equal(dto.provider, 'gemini');
  await assert.rejects(createModelRuntime(new ConfigService({ GEMINI_API_KEY: ' ' }), tmpdir(), 'gemini'), /GEMINI_API_KEY is not configured/);
  assert.equal(supportsExplicitGeminiContextCache('gemini-helium'), false);
  assert.equal(supportsExplicitGeminiContextCache('gemini-4-helium'), false);
  assert.equal(supportsExplicitGeminiContextCache('gemini-4-hydrogen'), false);
  assert.equal(supportsExplicitGeminiContextCache('gemini-3.8-flash'), true);
  assert.deepEqual(getModelPrice('gemini-helium'), { cacheHitInput: 0.075, cacheMissInput: 1.5, output: 7.5 });
});

for (const [modelId, thinkingLevel, searchEnabled] of [
  ['gemini-helium', 'MINIMAL', true],
  ['gemini-helium', 'MINIMAL', false],
  ['gemini-4-hydrogen', 'LOW', true],
  ['gemini-3.8-flash', 'LOW', true],
  ['gemini-3-flash-preview', 'MINIMAL', true],
]) {
test(`${modelId} native streaming executes tools with search=${searchEnabled}`, { timeout: 20000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'bio-gemini-'));
  const requests = [];
  const observations = [];
  const mock = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    requests.push({ url: req.url, headers: req.headers, body: JSON.parse(raw) });
    const parts = requests.length === 1
      ? [{ text: '我先看看你的文稿。' }, { functionCall: { name: 'load_skill', args: { name: 'document' } } }]
      : requests.length === 2 ? [{ functionCall: { name: 'read_document', args: {} } }]
      : [{ text: 'Gemini 已读取内容。' }];
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(`data: ${JSON.stringify({ candidates: [{ content: { role: 'model', parts }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 5, totalTokenCount: 17 } })}\n\n`);
  });
  let session;
  try {
    mock.listen(0, '127.0.0.1');
    await once(mock, 'listening');
    const config = new ConfigService({ GEMINI_MODEL: modelId, ...(!searchEnabled ? { GEMINI_GOOGLE_SEARCH_ENABLED: 'false' } : {}), GEMINI_API_KEY: 'gemini-local-test-key', GEMINI_BASE_URL: `http://127.0.0.1:${mock.address().port}/v1beta`, AGENT_DATA_DIR: root });
    const factory = new PiSessionFactory(config, new AgentStorage(config), {});
    session = await factory.create(randomUUID(), '请使用工具读取内容。', () => {}, undefined, undefined, undefined, undefined,
      (type, data) => observations.push({ type, data }));
    const streamed = [];
    session.subscribe(event => {
      if (event.type === 'message_update' && event.assistantMessageEvent.type === 'text_delta' && event.assistantMessageEvent.delta.trim()) streamed.push('speech');
      if (event.type === 'tool_execution_start') streamed.push('tool');
    });
    await session.prompt('请读取内容');
    const preamble = session.messages.find(message => message.role === 'assistant');
    assert.ok(preamble.content.some(part => part.type === 'text' && part.text === '我先看看你的文稿。'));
    assert.ok(preamble.content.some(part => part.type === 'toolCall' && part.name === 'load_skill'));
    assert.ok(streamed.indexOf('speech') < streamed.indexOf('tool'));
    assert.equal(requests.length, 3);
    assert.equal(observations.filter(e => e.type === 'model.request').length, 3);
    assert.equal(observations.filter(e => e.type === 'model.response').length, 3);
    assert.equal(observations.find(e => e.type === 'model.response').data.inputTokens, 12);
    assert.ok(!JSON.stringify(observations).includes('gemini-local-test-key'));
    assert.equal(requests[0].url, `/v1beta/models/${modelId}:streamGenerateContent?alt=sse`);
    assert.equal(requests[0].body.generationConfig.thinkingConfig.thinkingLevel, thinkingLevel);
    assert.equal(requests[0].body.generationConfig.thinkingConfig.thinkingBudget, undefined);
    assert.equal(requests[0].headers['x-goog-api-key'], 'gemini-local-test-key');
    assert.ok(requests[0].body.systemInstruction);
    assert.ok(!requests[0].body.tools[0].functionDeclarations.some(tool => tool.name === 'read_document'));
    assert.ok(requests[1].body.tools[0].functionDeclarations.some(tool => tool.name === 'read_document'));
    for (const request of requests) {
      assert.equal(request.body.tools.filter(tool => tool.googleSearch).length, searchEnabled ? 1 : 0);
      assert.equal(request.body.toolConfig?.includeServerSideToolInvocations, searchEnabled ? true : undefined);
    }
    assert.ok(requests[2].body.contents.some(content => content.parts.some(part => part.functionResponse?.name === 'read_document')));
    const reply = session.messages.at(-1);
    assert.equal(reply.role, 'assistant');
    assert.ok(reply.content.some(part => part.text === 'Gemini 已读取内容。'));
    assert.equal(reply.usage.totalTokens, 17);
  } finally {
    session?.dispose();
    mock.closeAllConnections();
    await new Promise(resolve => mock.close(resolve));
    await rm(root, { recursive: true, force: true });
  }
});
}
