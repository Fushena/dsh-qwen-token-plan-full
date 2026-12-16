import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { handleCredentialRoute, validateApiKeyValue, MASKED_PLACEHOLDER } from '../lib/credential-route.js';
import applyPlugin from '../index.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function makeReq({ method = 'GET', url = '/qwen-token-plan-full/credentials', headers = {}, body } = {}) {
  const chunks = body === undefined ? [] : [Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))];
  const stream = Readable.from(chunks);
  stream.method = method;
  stream.url = url;
  stream.headers = headers;
  return stream;
}

function makeRes() {
  let status = 0;
  let headers = {};
  let raw = '';
  return {
    writeHead(s, h) { status = s; headers = h; },
    end(chunk = '') { raw += String(chunk); },
    get status() { return status; },
    get headers() { return headers; },
    get raw() { return raw; },
    json() { return JSON.parse(raw); },
  };
}

test('DSH 插件页简介已精简为纯功能描述，且 locale detail 文档与 package.json 一致', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const zh = JSON.parse(fs.readFileSync(path.join(ROOT, 'locale/zh.json'), 'utf8'));
  const en = JSON.parse(fs.readFileSync(path.join(ROOT, 'locale/en.json'), 'utf8'));

  assert.ok(pkg.files.includes('locale/*.md'), 'package.json files 应包含 locale/*.md');
  for (const [label, desc] of [['pkg', pkg.description], ['zh', zh.meta.description], ['en', en.meta.description]]) {
    assert.ok(typeof desc === 'string' && desc.trim().length > 0, `${label} description 不能为空`);
    assert.doesNotMatch(desc, /0\.2\.x|0\.3\.x|DSH\s*0\./i, `${label} description 不应夹带版本号噪音`);
    assert.ok(desc.length <= 200, `${label} description 应保持精简（当前 ${desc.length} 字符）`);
  }
  assert.equal(zh.meta.detail, 'locale/detail.zh.md');
  assert.equal(en.meta.detail, 'locale/detail.en.md');
  const zhDetail = fs.readFileSync(path.join(ROOT, zh.meta.detail), 'utf8').trim();
  const enDetail = fs.readFileSync(path.join(ROOT, en.meta.detail), 'utf8').trim();
  assert.ok(zhDetail.length > 0 && zhDetail.length < 600, '中文详情文档应精简只写核心功能');
  assert.ok(enDetail.length > 0 && enDetail.length < 800, '英文详情文档应精简只写核心功能');
});

test('validateApiKeyValue 严格拦截非法输入且错误文案绝不回显密钥', () => {
  const secret = 'sk-sp-super-secret-value-998877';
  assert.deepEqual(validateApiKeyValue(`  ${secret}  `), { ok: true, value: secret });
  for (const [input, code] of [
    ['', 'empty'],
    ['   ', 'empty'],
    ['"sk-sp-quoted"', 'wrapped_quotes'],
    ["'sk-sp-quoted'", 'wrapped_quotes'],
    ['Bearer sk-sp-token', 'bearer_prefix'],
    ['QWEN_TOKEN_PLAN_CN_API_KEY=sk-sp-token', 'env_assignment'],
    ['sk-sp-with space', 'illegal_characters'],
    ['sk-sp-中文密钥', 'illegal_characters'],
    ['a'.repeat(513), 'too_long'],
  ]) {
    const res = validateApiKeyValue(input);
    assert.equal(res.ok, false, `应拒绝 ${code}`);
    assert.equal(res.code, code);
    if (input.trim()) assert.ok(!res.error.includes(input.trim()), '错误消息不得回显用户输入');
  }
});

test('handleCredentialRoute 仅允许白名单凭据、禁止明文回传并正确调用 set/unset', async () => {
  const secretPrimary = 'sk-sp-live-qwen-secret-abcdef123456';
  const secretMcp = 'sk-bailian-payg-secret-xyz987654';
  const store = new Map();
  let resolveCalls = 0;
  const changed = [];
  const logs = [];
  const creds = {
    async describe(ref) {
      const k = String(ref);
      if (store.has(k)) {
        return { configured: true, source: 'file', writable: true, masked: 'sk-sp-live-••••3456' };
      }
      if (k === 'BAILIAN_PAYG_API_KEY') {
        return { configured: true, source: 'env', writable: true };
      }
      return { configured: false, writable: true };
    },
    async resolve() {
      resolveCalls += 1;
      throw new Error('describe 存在时不得调用 resolve');
    },
    async set(ref, value) { store.set(String(ref), value); },
    async unset(ref) { store.delete(String(ref)); },
  };
  const ctx = { get: (k) => (k === 'credentials' ? creds : undefined) };
  const entries = [
    { id: 'primary', ref: 'QWEN_TOKEN_PLAN_CN_API_KEY', required: true, kind: 'token-plan' },
    { id: 'bailian-mcp', ref: 'BAILIAN_PAYG_API_KEY', required: false, kind: 'bailian-mcp' },
  ];

  // 1) GET 初始状态：env 凭据返回固定掩码且 canClear=false，绝不调 resolve
  {
    const res = makeRes();
    await handleCredentialRoute({
      req: makeReq({ method: 'GET' }),
      res, url: new URL('http://localhost/qwen-token-plan-full/credentials'),
      ctx, entries, pluginName: 'test', logger: { warn: (m) => logs.push(m) },
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers['cache-control'], 'no-store');
    const body = res.json();
    assert.equal(body.items.length, 2);
    assert.equal(body.items[0].configured, false);
    assert.equal(body.items[0].masked, null);
    assert.equal(body.items[1].configured, true);
    assert.equal(body.items[1].source, 'env');
    assert.equal(body.items[1].canClear, false);
    assert.equal(body.items[1].masked, MASKED_PLACEHOLDER);
    assert.equal(resolveCalls, 0);
  }

  // 2) POST 非 JSON Content-Type → 415
  {
    const res = makeRes();
    await handleCredentialRoute({
      req: makeReq({ method: 'POST', headers: { 'content-type': 'text/plain' }, body: '{}' }),
      res, url: new URL('http://localhost/qwen-token-plan-full/credentials'),
      ctx, entries, pluginName: 'test',
    });
    assert.equal(res.status, 415);
  }

  // 3) POST 越权 ref（不在白名单）→ 400
  {
    const res = makeRes();
    await handleCredentialRoute({
      req: makeReq({ method: 'POST', headers: { 'content-type': 'application/json' }, body: { ref: 'OPENAI_API_KEY', value: secretPrimary } }),
      res, url: new URL('http://localhost/qwen-token-plan-full/credentials'),
      ctx, entries, pluginName: 'test',
    });
    assert.equal(res.status, 400);
    assert.equal(res.json().code, 'invalid_ref');
    assert.equal(store.size, 0);
  }

  // 4) POST 超大请求体 → 413
  {
    const res = makeRes();
    await handleCredentialRoute({
      req: makeReq({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ref: 'QWEN_TOKEN_PLAN_CN_API_KEY', value: 'x'.repeat(10_000) }) }),
      res, url: new URL('http://localhost/qwen-token-plan-full/credentials'),
      ctx, entries, pluginName: 'test',
    });
    assert.equal(res.status, 413);
  }

  // 5) POST 合法保存：写入 creds.set，响应仅含固定掩码、绝不含明文或首尾片段
  {
    const res = makeRes();
    await handleCredentialRoute({
      req: makeReq({ method: 'POST', headers: { 'content-type': 'application/json' }, body: { ref: 'QWEN_TOKEN_PLAN_CN_API_KEY', value: ` ${secretPrimary} ` } }),
      res, url: new URL('http://localhost/qwen-token-plan-full/credentials'),
      ctx, entries, pluginName: 'test',
      onChanged: (ref, op) => changed.push([ref, op]),
    });
    assert.equal(res.status, 200);
    assert.equal(store.get('QWEN_TOKEN_PLAN_CN_API_KEY'), secretPrimary);
    assert.ok(!res.raw.includes(secretPrimary), '响应绝不能包含完整明文密钥');
    assert.ok(!res.raw.includes('sk-sp-live'), '响应绝不能泄露密钥前缀明文');
    assert.ok(!res.raw.includes('3456'), '响应绝不能泄露密钥尾号明文');
    const body = res.json();
    assert.equal(body.item.configured, true);
    assert.equal(body.item.canClear, true);
    assert.equal(body.item.masked, MASKED_PLACEHOLDER);
    assert.deepEqual(changed, [['QWEN_TOKEN_PLAN_CN_API_KEY', 'set']]);
  }

  // 6) DELETE ?ref=... 清除保存的 Key
  {
    const res = makeRes();
    await handleCredentialRoute({
      req: makeReq({ method: 'DELETE', url: '/qwen-token-plan-full/credentials?ref=QWEN_TOKEN_PLAN_CN_API_KEY' }),
      res, url: new URL('http://localhost/qwen-token-plan-full/credentials?ref=QWEN_TOKEN_PLAN_CN_API_KEY'),
      ctx, entries, pluginName: 'test',
      onChanged: (ref, op) => changed.push([ref, op]),
    });
    assert.equal(res.status, 200);
    assert.equal(store.has('QWEN_TOKEN_PLAN_CN_API_KEY'), false);
    assert.equal(res.json().item.configured, false);
    assert.deepEqual(changed.at(-1), ['QWEN_TOKEN_PLAN_CN_API_KEY', 'unset']);
  }

  // 7) 底层保存抛错（哪怕异常文本回显密钥）→ 返回 500 且响应和日志绝不泄露密钥
  {
    const failingCreds = {
      describe: creds.describe,
      async set(_ref, v) { throw new Error(`boom: ${v}`); },
      async unset() {},
    };
    const res = makeRes();
    await handleCredentialRoute({
      req: makeReq({ method: 'POST', headers: { 'content-type': 'application/json' }, body: { ref: 'BAILIAN_PAYG_API_KEY', value: secretMcp } }),
      res, url: new URL('http://localhost/qwen-token-plan-full/credentials'),
      ctx: { get: (k) => (k === 'credentials' ? failingCreds : undefined) },
      entries, pluginName: 'test', logger: { warn: (m) => logs.push(m) },
    });
    assert.equal(res.status, 500);
    assert.ok(!res.raw.includes(secretMcp), '错误响应绝不能包含密钥');
    assert.ok(logs.every((m) => !String(m).includes(secretMcp)), '日志绝不能包含密钥');
  }

  // 8) 只读凭据服务 → 501
  {
    const roCreds = { describe: async () => ({ configured: false, writable: false }) };
    const res = makeRes();
    await handleCredentialRoute({
      req: makeReq({ method: 'POST', headers: { 'content-type': 'application/json' }, body: { ref: 'QWEN_TOKEN_PLAN_CN_API_KEY', value: secretPrimary } }),
      res, url: new URL('http://localhost/qwen-token-plan-full/credentials'),
      ctx: { get: (k) => (k === 'credentials' ? roCreds : undefined) },
      entries, pluginName: 'test',
    });
    assert.equal(res.status, 501);
  }
});

test('index.js 将 /credentials 置于同源守卫之后并支持写入/清除', async () => {
  const disposers = [];
  let routeHandler = null;
  const saved = new Map();
  const credentials = {
    async describe(ref) {
      const k = String(ref);
      return saved.has(k)
        ? { configured: true, source: 'file', writable: true, masked: 'sk-sp-••••1234' }
        : { configured: false, writable: true };
    },
    async resolve() { return undefined; },
    async set(ref, val) { saved.set(String(ref), val); },
    async unset(ref) { saved.delete(String(ref)); },
  };
  const webServer = {
    host: '127.0.0.1',
    protocol: 'http',
    register(spec) { routeHandler = spec.handler; return () => {}; },
  };
  const ctx = {
    fiber: { entry: { options: { id: 'qwen-test' } } },
    llm: {
      registerConfigurableProviders: () => {},
      registerAdapter: () => () => {},
      emitAdaptersUpdated: () => {},
    },
    credentials,
    get(key) {
      if (key === 'credentials') return credentials;
      if (key === 'webServer') return webServer;
      return undefined;
    },
    inject(deps, fn) {
      if (deps.includes('webServer')) fn(ctx);
      return () => {};
    },
    effect(fn) {
      const d = fn();
      if (typeof d === 'function') disposers.push(d);
      return () => {};
    },
    on() { return () => {}; },
    interval() { return () => {}; },
    logger: { info() {}, warn() {}, debug() {} },
  };

  applyPlugin(ctx, { mediaTools: false, catalogFeed: false, mcpEquity: 'off', endpoint: 'https://coding.dashscope.aliyuncs.com/v1/responses' });
  try {
    assert.ok(routeHandler, '应注册 webServer prefix 路由');
    // 跨站请求必须被守卫 403 拦截
    const evilRes = makeRes();
    await routeHandler(makeReq({
      method: 'POST',
      url: '/qwen-token-plan-full/credentials',
      headers: { host: '127.0.0.1:49419', origin: 'http://evil.example', 'sec-fetch-site': 'cross-site', 'content-type': 'application/json' },
      body: { ref: 'QWEN_TOKEN_PLAN_CN_API_KEY', value: 'sk-sp-evil-1234' },
    }), evilRes);
    assert.equal(evilRes.status, 403);
    assert.equal(saved.size, 0);

    // 同源合法写入
    const okRes = makeRes();
    await routeHandler(makeReq({
      method: 'POST',
      url: '/qwen-token-plan-full/credentials',
      headers: { host: '127.0.0.1:49419', origin: 'http://127.0.0.1:49419', 'sec-fetch-site': 'same-origin', 'content-type': 'application/json' },
      body: { ref: 'QWEN_TOKEN_PLAN_CN_API_KEY', value: 'sk-sp-real-token-9999' },
    }), okRes);
    assert.equal(okRes.status, 200);
    assert.equal(saved.get('QWEN_TOKEN_PLAN_CN_API_KEY'), 'sk-sp-real-token-9999');
    assert.ok(!okRes.raw.includes('sk-sp-real-token-9999'));
  } finally {
    for (const d of disposers) { try { d(); } catch {} }
  }
});

test('client.js 注册 plugins.bundle.config 配置窗口：输入时可见明文，保存后收起隔离且更换不回显旧值', async () => {
  const source = fs.readFileSync(path.join(ROOT, 'lib/client.js'), 'utf8');

  const noop = () => {};
  const hookStates = [];
  const hookRefs = [];
  let stateIdx = 0;
  let refIdx = 0;
  let effects = [];

  const stubReact = {
    createElement(type, props, ...children) {
      if (typeof type === 'function') return type({ ...(props ?? {}), children: children.flat(Infinity) });
      return { type, props: props ?? {}, children: children.flat(Infinity) };
    },
    Fragment: Symbol('Fragment'),
    useState(initial) {
      const i = stateIdx++;
      if (!(i in hookStates)) hookStates[i] = typeof initial === 'function' ? initial() : initial;
      return [hookStates[i], (v) => { hookStates[i] = typeof v === 'function' ? v(hookStates[i]) : v; }];
    },
    useEffect(fn) { effects.push(fn); },
    useCallback(fn) { return fn; },
    useRef(v) { const i = refIdx++; if (!(i in hookRefs)) hookRefs[i] = { current: v }; return hookRefs[i]; },
  };

  const fetchCalls = [];
  let serverItems = [
    { id: 'primary', ref: 'QWEN_TOKEN_PLAN_CN_API_KEY', kind: 'token-plan', required: true, configured: false, writable: true, canClear: false, source: null, masked: null },
    { id: 'bailian-mcp', ref: 'BAILIAN_PAYG_API_KEY', kind: 'bailian-mcp', required: false, configured: true, writable: true, canClear: true, source: 'file', masked: MASKED_PLACEHOLDER },
  ];
  const mockFetch = async (url, init = {}) => {
    fetchCalls.push({ url, init });
    if (init.method === 'POST') {
      const parsed = JSON.parse(init.body);
      serverItems = serverItems.map((it) => (it.ref === parsed.ref
        ? { ...it, configured: true, canClear: true, source: 'file', masked: MASKED_PLACEHOLDER }
        : it));
      return { ok: true, status: 200, json: async () => ({ ok: true, items: serverItems }) };
    }
    return { ok: true, status: 200, json: async () => ({ ok: true, items: serverItems }) };
  };

  let captured = null;
  const sandbox = {
    window: { __ModuleLoader__: { load: ({ factory }) => { captured = factory((n) => (n === 'react' ? stubReact : {})); } }, addEventListener: noop, removeEventListener: noop },
    document: { documentElement: { lang: 'zh-CN' }, createElement: () => ({ dataset: {}, textContent: '' }), head: { appendChild: noop }, querySelector: () => null },
    navigator: { language: 'zh-CN' },
    fetch: mockFetch,
    console, setTimeout, clearTimeout, setInterval: () => 0, clearInterval: noop, AbortSignal,
  };
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox, { filename: 'client.js' });

  const registrations = [];
  const slots = {
    inject: (_name, fn) => { fn(); return () => {}; },
    register: (spec, comp) => { registrations.push({ spec, comp }); return () => {}; },
  };
  captured.apply({ get: (k) => (k === 'slots' ? slots : undefined), effect: (fn) => fn(), logger: { warn: noop } });

  const cfgReg = registrations.find((r) => r.spec.name === 'plugins.bundle.config');
  assert.ok(cfgReg, '应注册 plugins.bundle.config 槽位');
  assert.equal(cfgReg.spec.key, 'dsh-qwen-token-plan-full', '槽位 key 必须与包名精确一致');
  assert.equal(registrations.at(-1).spec.name, 'conversation.input.right', '输入栏徽标注册仍应保留在最后');

  const renderConfig = () => {
    stateIdx = 0; refIdx = 0; effects = [];
    return cfgReg.comp({ view: 'page' });
  };
  const walk = (node, visit) => {
    if (!node || typeof node !== 'object') return;
    visit(node);
    for (const c of node.children ?? []) walk(c, visit);
  };

  // 首次挂载触发 GET /qwen-token-plan-full/credentials
  renderConfig();
  for (const fx of effects) fx();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(fetchCalls[0].url, '/qwen-token-plan-full/credentials');
  assert.equal(fetchCalls[0].init.method, 'GET');

  // 重新渲染后：未配置项为明文可核对输入框，已配置项为固定掩码隔离占位
  const tree = renderConfig();
  const inputs = [];
  const forms = [];
  const masks = [];
  walk(tree, (n) => {
    if (n.type === 'input') inputs.push(n);
    if (n.type === 'form') forms.push(n);
    if (n.props?.className === 'qtpf-cfg-mask') masks.push(n);
  });
  assert.equal(inputs.length, 1, '未配置项应渲染 1 个输入框');
  assert.equal(inputs[0].props.type, 'text', '输入粘贴时应展示明文便于核对');
  assert.equal(inputs[0].props.autoComplete, 'off');
  assert.equal(inputs[0].props['data-isolated-after-save'], 'true');
  assert.equal(masks.length, 1, '已配置项应渲染固定掩码隔离条');
  assert.equal(masks[0].children[0], MASKED_PLACEHOLDER);

  // 输入密钥并提交保存 → 调 POST，清空草稿，收起回到掩码隔离态
  inputs[0].props.onChange({ target: { value: 'sk-sp-ui-test-key-7788' } });
  const tree2 = renderConfig();
  let form2 = null;
  walk(tree2, (n) => { if (n.type === 'form') form2 = n; });
  await form2.props.onSubmit({ preventDefault: noop });
  assert.equal(fetchCalls.length, 2);
  assert.equal(fetchCalls[1].init.method, 'POST');
  assert.deepEqual(JSON.parse(fetchCalls[1].init.body), { ref: 'QWEN_TOKEN_PLAN_CN_API_KEY', value: 'sk-sp-ui-test-key-7788' });
  // 保存后草稿已清空，两个 Key 均收起为掩码隔离只读态
  const tree3 = renderConfig();
  const inputs3 = [];
  const masks3 = [];
  const replaceBtns = [];
  walk(tree3, (n) => {
    if (n.type === 'input') inputs3.push(n);
    if (n.props?.className === 'qtpf-cfg-mask') masks3.push(n);
    if (n.type === 'button' && n.children?.includes('更换 Key')) replaceBtns.push(n);
  });
  assert.equal(inputs3.length, 0, '保存成功后应收起输入框回到掩码隔离展示');
  assert.equal(masks3.length, 2);
  assert.ok(!JSON.stringify(tree3).includes('sk-sp-ui-test-key-7788'), '保存后渲染树绝不含明文密钥');

  // 点击「更换 Key」重新打开输入框时必须为空，绝不回显已保存的旧密钥
  assert.ok(replaceBtns.length >= 1);
  replaceBtns[0].props.onClick();
  const tree4 = renderConfig();
  const inputs4 = [];
  walk(tree4, (n) => { if (n.type === 'input') inputs4.push(n); });
  assert.equal(inputs4.length, 1);
  assert.equal(inputs4[0].props.value, '', '更换 Key 时输入框必须为空，不得回显旧密钥');
  assert.ok(!JSON.stringify(tree4).includes('sk-sp-ui-test-key-7788'));
});
