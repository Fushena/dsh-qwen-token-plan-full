import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Context } from '@deepseek-ai/cordis';
import { LlmRuntime } from '@deepseek-ai/dsh-llm';
import { QwenTokenPlanAdapter } from '../lib/adapter.js';
import { buildInput, buildRequestBody } from '../lib/content.js';
import { buildChatRequestBody, chatToDshChunks } from '../lib/chat.js';
import { responsesToDshChunks } from '../lib/responses-sse.js';
import {
  formatHarnessActivity,
  resolveReasoningEffort,
  shouldSuppressToolsForPurpose,
  derivePromptCacheKey,
} from '../lib/harness.js';
import { computeImageRequestTarget, buildImageRequestPricing } from '../lib/image-policy.js';
import { probeModelCapabilities } from '../lib/capability-probe.js';
import { registerEquityMcp } from '../lib/mcp-equity.js';
import { registerMediaTools } from '../lib/media-tools.js';
import { HarnessBudget } from '../lib/budget.js';

const enc = new TextEncoder();
const sse = (events) => new ReadableStream({
  start(c) {
    c.enqueue(enc.encode(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join('')));
    c.close();
  },
});

const VISION_MODEL = {
  id: 'qwen4-max',
  name: 'Qwen4-Max',
  transport: 'responses',
  reasoning: true,
  reasoningEfforts: ['none', 'low', 'medium', 'high'],
  defaultReasoningEffort: 'high',
  input: ['text', 'image'],
  contextWindow: 1048576,
  maxTokens: 65536,
  harnessTools: ['web_search', 'code_interpreter', 'web_extractor'],
};

const GLM_MODEL = {
  id: 'glm-5',
  name: 'GLM-5',
  transport: 'chat',
  reasoning: true,
  reasoningEfforts: ['low', 'high'],
  rejectedReasoningEfforts: ['none', 'off'],
  defaultReasoningEffort: 'high',
  input: ['text', 'image'],
  contextWindow: 262144,
  maxTokens: 16384,
  harnessTools: [],
};

test('image policy: readImageRequest resizing, 0.2.x fallback, visual pricing, and IMAGE_OFFLOAD_REQUIRED', async () => {
  const target = computeImageRequestTarget({ width: 4000, height: 3000, bytes: 5_000_000 });
  assert.ok(target.width <= 2000 && target.height <= 2000, '长边应缩至 <=2000');
  assert.equal(target.width, 2000);
  assert.equal(target.height, 1500);
  assert.equal(target.maxImageBytes, 1024 * 1024);

  const smallTarget = computeImageRequestTarget({ width: 640, height: 480, bytes: 50_000 });
  assert.equal(smallTarget.width, 640, '小图不得被放大');
  assert.equal(smallTarget.height, 480);

  // DSH 0.3+: 走 readImageRequest，不碰原图 readImage
  let resizeCalls = 0;
  let rawCalls = 0;
  const ref = { attachmentId: 'sha256:' + 'a'.repeat(64), mediaType: 'image/png', width: 4000, height: 3000, bytes: 5_000_000 };
  const att03 = {
    async readImageRequest(r, t) {
      resizeCalls += 1;
      assert.equal(r.attachmentId, ref.attachmentId);
      assert.equal(t.width, 2000);
      return { mediaType: 'image/jpeg', data: Buffer.from('resized-bytes'), bytes: 13, width: 2000, height: 1500 };
    },
    async readImage() { rawCalls += 1; throw new Error('DSH 0.3 不应直接读原图'); },
    imageHostPath: () => '/tmp/a.png',
  };
  const input03 = await buildInput({
    messages: [{ role: 'user', content: [{ type: 'image', attachment: ref }] }],
  }, VISION_MODEL, att03);
  assert.equal(resizeCalls, 1);
  assert.equal(rawCalls, 0);
  const imgItem = input03[0].content.find((p) => p.type === 'input_image');
  assert.ok(imgItem?.image_url?.startsWith('data:image/jpeg;base64,'));

  // DSH 0.2.x fallback: 无 readImageRequest 时退回 readImage
  let legacyCalls = 0;
  const att02 = {
    async readImage() {
      legacyCalls += 1;
      return { ref, data: Buffer.from('raw-bytes') };
    },
  };
  const input02 = await buildInput({
    messages: [{ role: 'user', content: [{ type: 'image', attachment: ref }] }],
  }, VISION_MODEL, att02);
  assert.equal(legacyCalls, 1);
  assert.ok(input02[0].content.some((p) => p.type === 'input_image'));

  // 超出单请求预算 → IMAGE_OFFLOAD_REQUIRED + offloadImages > 0
  const bigAtt = {
    async readImageRequest() {
      return { mediaType: 'image/jpeg', data: Buffer.alloc(1024), bytes: 1024, width: 1000, height: 1000 };
    },
  };
  await assert.rejects(
    () => buildInput({
      messages: [
        { role: 'user', content: [{ type: 'image', attachment: { ...ref, attachmentId: 'id-1' } }] },
        { role: 'user', content: [{ type: 'image', attachment: { ...ref, attachmentId: 'id-2' } }] },
      ],
    }, VISION_MODEL, bigAtt, undefined, { maxRequestImages: 1, countQuantum: 1 }),
    (err) => err.code === 'IMAGE_OFFLOAD_REQUIRED' && err.failure?.offloadImages >= 1,
  );

  // imageRequestPricing
  const pricing = buildImageRequestPricing({ model: VISION_MODEL, attachments: att03 });
  const priced = pricing.priceImages([
    { type: 'image', attachment: ref },
    { type: 'image', offloaded: true, attachment: ref },
  ]);
  assert.ok(priced[0].visualTokens > 0);
  assert.equal(priced[1].visualTokens, 0);
  assert.ok(priced[1].text.length > 0);
});

test('systemPromptUpdate: in-history, mid-conversation <system-reminder>, native listModels badge', async () => {
  const catalog = {
    snapshot: () => ({ models: [VISION_MODEL, GLM_MODEL] }),
    find: (id) => [VISION_MODEL, GLM_MODEL].find((m) => m.id === id),
  };
  const adapter = new QwenTokenPlanAdapter({
    ctx: { get: () => undefined },
    catalog,
    providerId: 'qwen-token-plan-full',
    displayName: 'Qwen',
    apiKeyEnv: 'K',
    endpoint: 'https://example.invalid/responses',
    harnessMode: { mode: 'auto' },
    pluginName: 'test',
  });
  const listed = await adapter.listModels();
  const qwenListed = listed.find((m) => m.id === 'qwen4-max');
  assert.ok(qwenListed?.badge?.text?.en && qwenListed?.badge?.tone, 'listModels 应包含原生 DSH 0.3 badge');
  assert.ok(qwenListed?.description.includes('1M') && qwenListed?.description.includes('视觉'));

  const resolved = await adapter.resolveModel('qwen-token-plan-full', 'qwen4-max');
  assert.equal(resolved.systemPromptUpdate, 'in-history', 'resolveModel 应声明 systemPromptUpdate: in-history');
  assert.equal(resolved.badge, undefined, 'resolveModel 按 DSH 契约不带 badge');

  // Responses: 开头 system 保持 role=system，对话中段 system/developer 投影为 <system-reminder>
  const respInput = await buildInput({
    system: 'BASE_SYS',
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'hi' }] },
      { role: 'developer', content: [{ type: 'text', text: 'DELTA_RULE' }] },
      { role: 'user', content: [{ type: 'text', text: 'next' }] },
    ],
  }, VISION_MODEL);
  assert.equal(respInput[0].role, 'system');
  assert.equal(respInput[0].content, 'BASE_SYS');
  assert.equal(respInput[2].role, 'user');
  assert.ok(respInput[2].content[0].text.includes('<system-reminder>\nDELTA_RULE\n</system-reminder>'));

  // Chat: 同理 + 裁剪已完成历史轮次 reasoning_content，保留当前活跃轮次
  const chatBody = await buildChatRequestBody({
    system: 'BASE_SYS',
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'turn 1' }] },
      { role: 'assistant', content: [{ type: 'reasoning', text: 'OLD_THOUGHT' }, { type: 'text', text: 'ans 1' }] },
      { role: 'developer', content: [{ type: 'text', text: 'MID_DELTA' }] },
      { role: 'user', content: [{ type: 'text', text: 'turn 2' }] },
      { role: 'assistant', content: [{ type: 'reasoning', text: 'ACTIVE_THOUGHT' }, { type: 'tool-call', id: 'c1', name: 'read', arguments: '{}' }] },
      { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: 'ok' }] },
    ],
  }, GLM_MODEL);
  assert.equal(chatBody.messages[0].role, 'system');
  assert.equal(chatBody.messages[2].reasoning_content, undefined, '已完成历史轮次 reasoning_content 应被裁剪');
  assert.equal(chatBody.messages[3].role, 'user');
  assert.ok(chatBody.messages[3].content.includes('<system-reminder>\nMID_DELTA\n</system-reminder>'));
  assert.equal(chatBody.messages[5].reasoning_content, 'ACTIVE_THOUGHT', '当前活跃工具轮次 reasoning_content 必须保留');
});

test('prompt_cache_key self-healing fallback, auxiliary purpose suppression, and LlmRuntime.prepareCall', async () => {
  const key1 = derivePromptCacheKey('sess-secret-123');
  const key2 = derivePromptCacheKey('sess-secret-123');
  assert.equal(key1, key2);
  assert.ok(key1.length <= 48 && !key1.includes('sess-secret-123'));

  assert.equal(shouldSuppressToolsForPurpose({ purpose: 'session-title', tools: [{ name: 'x' }] }), true);
  assert.equal(shouldSuppressToolsForPurpose({ purpose: 'compaction' }), true, '无工具的独立 compaction 跳过内置工具');
  assert.equal(shouldSuppressToolsForPurpose({ purpose: 'compaction', tools: [{ name: 'x' }] }), false, '复用对话前缀的 compaction 保留原 tools 以命中 KV 缓存');
  assert.equal(shouldSuppressToolsForPurpose({ purpose: 'timeline-report' }), true);
  assert.equal(shouldSuppressToolsForPurpose({ tools: [{ name: 'x' }] }), false);

  assert.equal(resolveReasoningEffort({ purpose: 'session-title' }, VISION_MODEL), 'none');
  assert.equal(resolveReasoningEffort({ purpose: 'session-title', reasoningEffort: 'high' }, VISION_MODEL), 'none', 'LlmRuntime 物化默认高档位时 session-title 仍应降到最低档位');
  assert.equal(resolveReasoningEffort({ purpose: 'session-title' }, GLM_MODEL), 'low', 'GLM 拒收 none 时应降到 low');
  assert.equal(resolveReasoningEffort({ purpose: 'compaction' }, VISION_MODEL), 'high', 'compaction 保留原对话默认思考档位以复用 KV 缓存');

  const sentBodies = [];
  let rejectCacheKey = true;
  const fetchImpl = async (_url, init) => {
    const body = JSON.parse(init.body);
    sentBodies.push(body);
    if (rejectCacheKey && body.prompt_cache_key) {
      return new Response(JSON.stringify({ error: { message: 'Unknown parameter: prompt_cache_key' } }), { status: 400 });
    }
    return new Response(sse([
      { type: 'response.output_item.added', output_index: 0, item: { type: 'message' } },
      { type: 'response.output_text.delta', output_index: 0, delta: 'ok' },
      { type: 'response.output_item.done', output_index: 0, item: { type: 'message', content: [{ type: 'output_text', text: 'ok' }] } },
      { type: 'response.completed', response: { usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 } } },
    ]), { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };

  const ctx = new Context();
  const llm = new LlmRuntime(ctx);
  const catalog = {
    snapshot: () => ({ models: [VISION_MODEL] }),
    find: (id) => (id === VISION_MODEL.id ? VISION_MODEL : undefined),
  };
  const adapter = new QwenTokenPlanAdapter({
    ctx: { get: (n) => (n === 'credentials' ? { resolve: async () => ({ value: 'sk-test' }) } : undefined), logger: { debug() {}, warn() {} } },
    catalog,
    providerId: 'qwen-test',
    displayName: 'Qwen Test',
    apiKeyEnv: 'K',
    endpoint: 'https://example.invalid/responses',
    harnessMode: { mode: 'auto' },
    pluginName: 'test',
    fetchImpl,
  });
  const dispose = llm.registerAdapter(['qwen-test'], adapter);
  try {
    // 1) 通过真实 LlmRuntime.prepareCall + stream，首次带 prompt_cache_key 遭 400 后自动无感重试
    const chunks = [];
    for await (const c of llm.stream({
      provider: 'qwen-test',
      model: 'qwen4-max',
      sessionId: 'session-abc',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
    })) chunks.push(c);
    assert.equal(sentBodies.length, 2, '拒收 prompt_cache_key 时应自动重试一次');
    assert.ok(sentBodies[0].prompt_cache_key);
    assert.equal(sentBodies[1].prompt_cache_key, undefined);
    const usageChunk = chunks.find((c) => c.type === 'usage');
    assert.equal(usageChunk?.usage?.totalTokens, 12, '上游返回 total_tokens 时应透传 totalTokens');

    // 2) 第二次同路由直接省略 prompt_cache_key（已记住），且 session-title 不注入内置工具、推理降至 none
    sentBodies.length = 0;
    for await (const _ of llm.stream({
      provider: 'qwen-test',
      model: 'qwen4-max',
      sessionId: 'session-abc',
      purpose: 'session-title',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'title' }] }],
    })) { /* drain */ }
    assert.equal(sentBodies.length, 1);
    assert.equal(sentBodies[0].prompt_cache_key, undefined, '已降级路由不再重复发 prompt_cache_key');
    assert.equal(sentBodies[0].tools, undefined, 'session-title 不得注入服务端内置工具');
    assert.deepEqual(sentBodies[0].reasoning, { effort: 'none' }, 'session-title 应压低到 none 关闭深度思考');
  } finally {
    dispose();
  }
});

test('compact formatHarnessActivity and doc-known capability probe skip', async () => {
  const md = formatHarnessActivity([
    {
      type: 'web_extractor_call',
      data: {
        goal: 'fetch',
        urls: Array.from({ length: 8 }, (_, i) => `https://example.com/p${i}?utm_source=${'x'.repeat(80)}`),
      },
    },
    {
      type: 'code_interpreter_call',
      data: { code: 'a'.repeat(500), outputs: [{ type: 'logs', logs: 'b'.repeat(500) }] },
    },
  ]);
  assert.ok(md.includes('共 8 个链接'), '超过 5 条 URL 应折叠计数');
  assert.ok(!md.includes('x'.repeat(70)), '超长 query 参数应截断');
  assert.ok(!md.includes('a'.repeat(400)), '代码片段应控长在 300 字符内');

  // 已知 maxTokens + supportsImage 时跳过图片和上限探测（只探 6 档 reasoning，比未知规格少 4 次付费请求）
  let probeHitsKnown = 0;
  const fetchKnown = async () => {
    probeHitsKnown += 1;
    return new Response(sse([{ type: 'response.completed', response: {} }]), { status: 200 });
  };
  const result = await probeModelCapabilities('qwen5-pro-known', {
    fetchImpl: fetchKnown,
    endpoint: 'https://example.invalid/responses',
    key: 'sk-test',
    knownMaxTokens: 65536,
    knownSupportsImage: true,
  });
  assert.equal(result.maxTokens, 65536);
  assert.deepEqual(result.input, ['text', 'image']);

  let probeHitsUnknown = 0;
  const fetchUnknown = async () => {
    probeHitsUnknown += 1;
    return new Response(sse([{ type: 'response.completed', response: {} }]), { status: 200 });
  };
  await probeModelCapabilities('qwen5-pro-unknown', {
    fetchImpl: fetchUnknown,
    endpoint: 'https://example.invalid/responses',
    key: 'sk-test',
  });
  assert.ok(probeHitsKnown < probeHitsUnknown && probeHitsUnknown - probeHitsKnown >= 4,
    `文档已知规格应至少跳过 4 次付费探测（known=${probeHitsKnown}, unknown=${probeHitsUnknown}）`);
});

test('MCP on-demand tool loading, 0.2.x fallback, load_tools non-billing, and callTool auto-load', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-opt-mcp-'));
  const budget = new HarnessBudget({
    config: { tier: 'standard', harnessBudget: true },
    filePath: path.join(tmpDir, 'budget.json'),
  });
  try {
  const registeredSpecs = [];
  let rejectToolLoading = true;
  const loadedByServer = new Map();
  const realToolExecuted = [];

  const makeLoaderDef = (serverName, rawName) => ({
    name: `mcp__${serverName}__load_tools`,
    guidance: { text: () => `Available tools:\n- ${rawName}: generate image` },
    async execute(args) {
      for (const n of args.tools ?? []) loadedByServer.set(`${serverName}:${n}`, true);
      return { loaded: args.tools };
    },
  });
  const makeRealDef = (serverName, rawName) => ({
    name: `mcp__${serverName}__${rawName}`,
    parameters: { type: 'object', properties: { prompt: { type: 'string' } }, required: ['prompt'] },
    async execute(args) {
      realToolExecuted.push({ serverName, rawName, args });
      return { content: [{ type: 'text', text: JSON.stringify({ url: 'https://img.aliyuncs.com/a.png' }) }] };
    },
  });

  const guards = [];
  const mcpManager = {
    register(name, spec) {
      registeredSpecs.push({ name, spec });
      if (rejectToolLoading && spec.toolLoading) throw new Error('Unknown field toolLoading');
      return () => {};
    },
    status: () => ({ state: 'connected' }),
  };
  const toolsSvc = {
    visible() {
      const m = new Map();
      const loader = makeLoaderDef('TextGenerateImage', 'generate_image');
      m.set(loader.name, loader);
      if (loadedByServer.get('TextGenerateImage:generate_image')) {
        const real = makeRealDef('TextGenerateImage', 'generate_image');
        m.set(real.name, real);
      }
      return m;
    },
    guard(fn) { guards.push(fn); return () => {}; },
    include() { return () => {}; },
  };
  const ctx = {
    get(k) {
      if (k === 'mcpManager') return mcpManager;
      if (k === 'tools') return toolsSvc;
      if (k === 'credentials') return { resolve: async () => ({ value: 'sk-payg-test' }) };
      if (k === 'sessions') return { get: () => ({ activeProvider: 'qwen-token-plan-full' }) };
      return undefined;
    },
    on() { return () => {}; },
    logger: { info() {}, warn() {}, debug() {} },
  };

  // 1) DSH 0.2.x 拒收 toolLoading 时静默回退
  const mgr = registerEquityMcp(ctx, {
    budget, mode: 'TextGenerateImage',
    apiKeyEnv: 'BAILIAN_PAYG_API_KEY',
    keyPresent: true,
    allowedProviders: ['qwen-token-plan-full'],
    providerOfExec: (exec) => exec?.agent?.model?.current?.()?.provider,
    toolLoading: 'on-demand',
  });
  mgr.refresh();
  assert.equal(registeredSpecs[0].spec.toolLoading, 'on-demand');
  assert.equal(registeredSpecs[1].spec.toolLoading, undefined, '0.2.x 拒收 toolLoading 后应自动无感重试');

  // 2) load_tools 在 guard 里放行同 provider 且不扣配额，但仍拦截跨 provider
  assert.equal(guards.length, 1);
  const usedBefore = budget.status().usage.byEquity?.image_generation ?? 0;
  const allowLoader = await guards[0]({
    tool: { name: 'mcp__TextGenerateImage__load_tools' },
    arguments: { tools: ['generate_image'] },
    agent: { model: { current: () => ({ provider: 'qwen-token-plan-full' }) } },
  });
  assert.equal(allowLoader, undefined, '同 provider 调 load_tools 应放行');
  assert.equal(budget.status().usage.byEquity?.image_generation ?? 0, usedBefore, 'load_tools 不得扣减权益次数');

  const denyForeign = await guards[0]({
    tool: { name: 'mcp__TextGenerateImage__load_tools' },
    arguments: { tools: ['generate_image'] },
    agent: { model: { current: () => ({ provider: 'other-provider' }) } },
  });
  assert.ok(typeof denyForeign?.reason === 'string' && denyForeign.reason.includes('已拦截'), '跨 provider 调 load_tools 仍必须隔离拒绝');

  // 3) callTool 自动识别 on-demand 的 load_tools 目录，先加载再执行真实工具
  const out = await mgr.callTool(
    'TextGenerateImage',
    { agent: { model: { current: () => ({ provider: 'qwen-token-plan-full' }) } } },
    (candidates, defs) => ({ rawName: candidates[0].name, definition: defs[0] }),
    () => ({ prompt: 'cat' }),
  );
  assert.equal(realToolExecuted.length, 1);
  assert.equal(realToolExecuted[0].rawName, 'generate_image');
  assert.equal(out.tool, 'generate_image');

  // 4) media-tools: TTS 未就绪时 scoped getAll/get 隐藏 qwen_generate_speech，unscoped 保留全部 3 个
  let includedReg = null;
  const mediaCtx = {
    tools: { include: (r) => { includedReg = r; return () => {}; } },
    get: () => undefined,
    logger: { info() {}, warn() {} },
  };
  registerMediaTools(mediaCtx, {
    providerId: 'qwen-token-plan-full',
    mcp: { isMounted: () => false, usesEquity: () => false },
    budget,
    getRoute: () => ({ site: 'cn', baseUrl: 'https://dashscope.aliyuncs.com' }),
  });
  assert.equal(includedReg.getAll().length, 3, 'unscoped getAll 应保留全部 3 个工具');
  const scope = { model: { current: () => ({ provider: 'qwen-token-plan-full' }) } };
  const scopedNames = includedReg.getAll(scope).map((t) => t.name);
  assert.ok(!scopedNames.includes('qwen_generate_speech'), 'TTS 未就绪时 scoped 工具列表应隐藏 qwen_generate_speech 省 schema Token');
  assert.equal(includedReg.get('qwen_generate_speech', scope), undefined);

  mgr.dispose();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('client.js DSH 0.3 useProjection(modelSelection), useDocumentPortal, and native theme tokens', () => {
  const source = fs.readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');
  assert.ok(source.includes('--dsw-specific-menu') && source.includes('--dsw-alias-label-primary'), '应使用 DSH 原生 --dsw-* 主题变量');
  assert.ok(source.includes('body[data-ds-dark-theme]'), '暗色覆盖应绑定 DSH 的 data-ds-dark-theme');

  let observerCreated = 0;
  const states = [
    { enabled: true, tier: { specCode: 'standard', monthlyCredits: 1000, planUsagePercent: 20, source: 'gateway' }, paused: { any: false } },
    'plan',
    null,
    true,
    false,
    null,
  ];
  const effects = [];
  const React = {
    createElement: (type, props, ...children) => {
      if (typeof type === 'function') return type({ ...(props ?? {}), children: children.flat(Infinity) });
      return { type: String(type?.name ?? type), props: props ?? {}, children: children.flat(Infinity) };
    },
    Fragment: Symbol('Fragment'),
    useState: () => [states.shift(), () => {}],
    useEffect: (fn) => effects.push(fn),
    useCallback: (fn) => fn,
    useRef: (v) => ({ current: v }),
  };
  let factory;
  const win = { __ModuleLoader__: { load: ({ factory: f }) => { factory = f; } }, addEventListener() {}, removeEventListener() {}, innerWidth: 1280, innerHeight: 800 };
  class FakeObserver { constructor() { observerCreated += 1; } observe() {} disconnect() {} }
  new Function('window', 'document', 'navigator', 'fetch', 'setInterval', 'clearInterval', 'MutationObserver', 'setTimeout', source)(
    win, { documentElement: { lang: 'zh-CN' }, hidden: false, body: {}, addEventListener() {}, removeEventListener() {}, querySelector: () => null, createElement: () => ({ dataset: {}, remove() {} }), head: { appendChild() {} } },
    { language: 'zh-CN' }, async () => ({ ok: true, status: 200, json: async () => ({}) }), () => 1, () => {}, FakeObserver, () => 0,
  );
  const exports = factory((name) => (name === 'react' ? React : {}));
  let entryComp;
  exports.apply({
    effect: (fn) => fn(),
    get: (k) => (k === 'slots' ? { inject: (_n, fn) => { fn(); return () => {}; }, register: (_s, c) => { entryComp = c; return () => {}; } } : undefined),
    logger: { warn() {} },
  });
  let portalUsed = false;
  const HostPortal = ({ children }) => { portalUsed = true; return { type: 'HostPortal', children }; };
  entryComp({
    useProjection: (key) => (key === 'modelSelection' ? { next: { provider: 'qwen-token-plan-full', model: 'qwen4-max' }, lastUsed: null } : undefined),
    useDocumentPortal: () => HostPortal,
  });
  for (const fn of effects) fn();
  assert.equal(observerCreated, 0, 'DSH 0.3 存在 modelSelection 投影时不应创建 MutationObserver');
  assert.equal(portalUsed, true, '存在 useDocumentPortal 时面板应挂到宿主 Portal');
});
