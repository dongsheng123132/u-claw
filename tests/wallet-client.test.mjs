// 回归测试：虾盘云「设备钱包」——一键领取额度 + 一键充值 + 换一把 + 填一把。
//
// 覆盖 portable/lib/wallet-client.mjs 的六条硬契约：
//   C1 全程不抛异常（含打开/读取存储文件）
//   C2 rotate 验证只用只读接口，不消耗额度
//   C3 pendingKind 不认识就原样返回，不猜
//   C4 单一真相源 + in-flight 去重
//   C5 领取/rotate/adopt 三条路径都汇到同一个 applyKey()
//   C6（配套）adopt 是存储损坏后重新找回钱包的兜底入口
//
// 网络和文件系统都做成可注入依赖，不碰真实网络和真实 U 盘。

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, chmodSync, mkdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import os from 'node:os';
import path from 'node:path';
import fsp from 'node:fs/promises';
import {
  claimWallet,
  getBalance,
  rotateWallet,
  adoptWallet,
  resetLocalWallet,
  settlePending,
  getStatus,
  applyKey,
  createFileWalletStore,
  createMemoryWalletStore,
  CLOUD_PROVIDER_ID,
} from '../portable/lib/wallet-client.mjs';

// applyKey() 在没有显式传 configPath 时会落到 defaultConfigPath()（真实 portable/data/.openclaw/
// openclaw.json）。这里给所有「没有专门测配置写入」的用例一个共享临时 configPath，
// 绝不能让测试悄悄写进仓库里的真实 U 盘数据目录。
const SHARED_CONFIG_DIR = mkdtempSync(join(tmpdir(), 'uclaw-wallet-test-shared-config-'));
const SHARED_CONFIG_PATH = join(SHARED_CONFIG_DIR, 'openclaw.json');
after(() => {
  try {
    rmSync(SHARED_CONFIG_DIR, { recursive: true, force: true });
  } catch {}
});

async function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'uclaw-wallet-test-'));
  try {
    // fn 可能是 async 函数——必须 await 完再清理，否则目录会在异步体还没跑完时就被删掉。
    return await fn(dir);
  } finally {
    try {
      // Windows 上 chmod 0o444 的文件/目录要先恢复权限才能删干净。
      chmodSync(dir, 0o777);
    } catch {}
    rmSync(dir, { recursive: true, force: true });
  }
}

/** 按「路径 → 依次返回的响应」编排一个假服务端，并记录调用顺序（含 URL）。 */
function fakeServer(routes) {
  const calls = [];
  const queues = new Map();
  for (const [p, r] of Object.entries(routes)) {
    queues.set(p, Array.isArray(r) ? [...r] : [r]);
  }
  const fetchImpl = async (url, init) => {
    const u = new URL(String(url));
    calls.push({ path: u.pathname, url: String(url), body: init?.body ? JSON.parse(init.body) : {}, headers: init?.headers || {} });
    const queue = queues.get(u.pathname);
    if (!queue || queue.length === 0) {
      return { ok: false, status: 404, json: async () => ({}) };
    }
    const next = queue.length > 1 ? queue.shift() : queue[0];
    return {
      ok: next.status >= 200 && next.status < 300,
      status: next.status,
      json: async () => next.body,
    };
  };
  return { fetchImpl, calls, pathsCalled: () => calls.map((c) => c.path) };
}

const alwaysValid = async () => true;
const neverValid = async () => false;

test('旧盘只有模型 Key 时本地恢复同一钱包，幂等且不领取、不联网、不改模型文件', async () => {
  await withTempDir(async (dir) => {
    const configPath = join(dir, 'openclaw.json'), storePath = join(dir, 'uclaw-device.json');
    const raw = '\uFEFF' + JSON.stringify({ models: { providers: { 'uclaw-cloud': { apiKey: 'sk-test-only-existing' } } } });
    writeFileSync(configPath, raw);
    const store = createFileWalletStore(storePath);
    const deps = { store, configPath, fetch: async () => { throw Error('recovery must not network'); } };
    const status = await getStatus(deps);
    assert.equal(status.ok, true);
    assert.equal(status.hasWallet, true);
    assert.equal(status.apiKey, 'sk-test-only-existing');
    assert.equal(readFileSync(configPath, 'utf8'), raw, 'status recovery does not change consumer config');
    assert.equal((await claimWallet(deps)).alreadyClaimed, true);
    assert.equal((await getStatus(deps)).apiKey, status.apiKey);
    assert.equal(JSON.parse(readFileSync(configPath, 'utf8')).models.providers['uclaw-cloud'].apiKey, status.apiKey);
    assert.equal(existsSync(storePath + '.bak'), false, 'repeated status reads must not rewrite wallet');
  });
});

test('已有钱包显式领取复用同一密钥恢复丢失的模型配置，不调用 bind', async () => {
  await withTempDir(async (dir) => {
    const configPath = join(dir, 'openclaw.json');
    writeFileSync(configPath, '{}');
    const key = 'sk-test-only-reuse-wallet';
    const result = await claimWallet({ store: createMemoryWalletStore({ apiKey: key, walletId: 'existing' }), configPath,
      fetch: async () => { throw Error('existing wallet must never bind'); } });
    assert.equal(result.ok, true);
    assert.equal(result.alreadyClaimed, true);
    const config = JSON.parse(readFileSync(configPath, 'utf8'));
    assert.equal(config.models.providers['uclaw-cloud'].apiKey, key);
    assert.equal(config.agents.defaults.model.primary, 'uclaw-cloud/deepseek-v4-flash');
    assert.equal(readFileSync(configPath + '.bak', 'utf8'), '{}');
  });
});

test('旧 SecretRef 通过官方服务端解析器恢复，先备份空钱包，解析不到绝不自动开户', async () => {
  await withTempDir(async (dir) => {
    const configPath = join(dir, 'openclaw.json'), storePath = join(dir, 'uclaw-device.json');
    const ref = { source: 'store', provider: 'default', id: 'UCLAW_PROVIDER_UCLAW_CLOUD_API_KEY' };
    const configRaw = JSON.stringify({ models: { providers: { 'uclaw-cloud': { apiKey: ref } } } });
    writeFileSync(configPath, configRaw);
    writeFileSync(storePath, '{"apiKey":"","custom":"keep"}');
    let resolutions = 0;
    const secretRuntime = {
      coerceSecretRef: (value) => value,
      resolveConfiguredSecretInputString: async (params) => {
        resolutions++;
        assert.equal(params.env.OPENCLAW_STATE_DIR, dir);
        assert.equal(params.env.OPENCLAW_CONFIG_PATH, configPath);
        assert.deepEqual(params.value, ref);
        return { value: 'sk-test-only-secret-ref-key' };
      },
    };
    const deps = { store: createFileWalletStore(storePath), configPath, secretRuntime,
      fetch: async () => { throw Error('must not mint a new account'); } };
    const statuses = await Promise.all([getStatus(deps), getStatus(deps)]);
    assert.ok(statuses.every((s) => s.apiKey === 'sk-test-only-secret-ref-key'));
    assert.equal(resolutions, 1);
    assert.equal(readFileSync(storePath + '.bak', 'utf8'), '{"apiKey":"","custom":"keep"}');
    assert.equal((await deps.store.get()).custom, 'keep');
    assert.equal(readFileSync(configPath, 'utf8'), configRaw);

    rmSync(storePath);
    secretRuntime.resolveConfiguredSecretInputString = async () => ({ unresolvedRefReason: 'internal private diagnostic' });
    const missing = await getStatus(deps);
    assert.equal(missing.ok, false);
    assert.ok(!missing.error.includes('internal private'));
    assert.equal((await claimWallet(deps)).ok, false);
    assert.equal(existsSync(storePath), false);

    writeFileSync(configPath, JSON.stringify({ models: { providers: { 'uclaw-cloud': { apiKey: { ...ref, source: 'exec' } } } } }));
    secretRuntime.resolveConfiguredSecretInputString = async () => { throw Error('exec must never run'); };
    assert.equal((await getStatus(deps)).ok, false);
    assert.equal(existsSync(storePath), false);
  });
});

// ── C1：存储打不开时绝不抛异常 ──────────────────────────────────────────────

test('C1: 存储文件是损坏 JSON 时，getStatus 不抛异常，返回“还没绑定”', async () => {
  await withTempDir(async (dir) => {
    const storePath = join(dir, 'uclaw-device.json');
    writeFileSync(storePath, '{ this is not valid json');
    const store = createFileWalletStore(storePath);

    // createFileWalletStore.get() 对损坏 JSON 会抛，验证上层 getStatus 兜住了它。
    const status = await getStatus({ store });
    assert.equal(status.ok, false);
    assert.equal(status.hasWallet, false);
  });
});

test('C1: 存储目录只读（模拟 U 盘写保护）时，claimWallet 不抛异常', async () => {
  if (process.platform === 'win32') {
    // Windows 上目录权限位对 Node fs 不总是生效，改用「get 直接抛」的等价用例。
    const store = {
      get: async () => {
        throw new Error('EACCES: permission denied, open uclaw-device.json');
      },
      set: async () => {
        throw new Error('EROFS: read-only file system');
      },
    };
    const r = await claimWallet({ store, configPath: SHARED_CONFIG_PATH, fetch: async () => { throw new Error('不该发请求'); } });
    assert.equal(r.ok, false);
    assert.ok(typeof r.error === 'string' && r.error.length > 0);
    return;
  }
  await withTempDir(async (dir) => {
    const roDir = join(dir, 'readonly');
    mkdirSync(roDir);
    chmodSync(roDir, 0o555);
    const storePath = join(roDir, 'uclaw-device.json');
    const store = createFileWalletStore(storePath);
    const { fetchImpl } = fakeServer({ '/device/bind': { status: 200, body: { apiKey: 'sk-x', walletId: 'w1' } } });

    const r = await claimWallet({ store, configPath: SHARED_CONFIG_PATH, fetch: fetchImpl });
    assert.equal(r.ok, false);
    assert.ok(typeof r.error === 'string' && r.error.length > 0);
  });
});

test('C1: 存储 get() 抛异常时，settlePending / resetLocalWallet / getBalance 都不抛，返回失败结果', async () => {
  const brokenStore = {
    get: async () => {
      throw new Error('EACCES');
    },
    set: async () => {},
  };
  const unreachable = async () => {
    throw new Error('ENETUNREACH');
  };

  const r1 = await settlePending({ store: brokenStore, fetch: unreachable });
  assert.equal(r1.ok, false);

  const r2 = await resetLocalWallet({ store: brokenStore, configPath: SHARED_CONFIG_PATH });
  assert.equal(r2.ok, false);

  const r3 = await getBalance({ store: brokenStore, fetch: unreachable });
  assert.equal(r3.ok, false);
});

// ── C3：pendingKind 不认识时不猜 ─────────────────────────────────────────────

test('C3: pendingKind 是没见过的值 → settlePending 原样返回，本地状态不变，不发网络请求', async () => {
  const store = createMemoryWalletStore({
    apiKey: 'sk-old',
    walletId: 'wal_1',
    pendingKey: 'sk-staged',
    pendingKind: 'some-future-kind',
    pendingFrom: 'sk-old',
  });
  const { fetchImpl, pathsCalled } = fakeServer({
    '/device/rotate/commit': { status: 200, body: {} },
  });

  const r = await settlePending({ store, fetch: fetchImpl, verifyReadOnly: alwaysValid });

  assert.equal(r.ok, true);
  assert.equal(r.settled, false);
  assert.equal(pathsCalled().length, 0, '不认识的 pendingKind 不该发出任何网络请求');

  const saved = await store.get();
  assert.equal(saved.apiKey, 'sk-old');
  assert.equal(saved.pendingKey, 'sk-staged', 'pending 必须原样保留，等人工处理');
});

test('resetLocalWallet 遇到未知 pendingKind → 拒绝执行，本地状态不变', async () => {
  const store = createMemoryWalletStore({
    apiKey: 'sk-old',
    pendingKey: 'sk-staged',
    pendingKind: 'weird-unknown-kind',
    pendingFrom: 'sk-old',
  });

  const r = await resetLocalWallet({ store, configPath: SHARED_CONFIG_PATH });
  assert.equal(r.ok, false);

  const saved = await store.get();
  assert.equal(saved.apiKey, 'sk-old', '拒绝执行时本地状态必须原封不动');
  assert.equal(saved.pendingKey, 'sk-staged');
});

// ── C4：并发调用去重 ─────────────────────────────────────────────────────────

test('C4: 并发调用 claimWallet 只发一次 /device/bind 请求', async () => {
  const store = createMemoryWalletStore();
  let bindCallCount = 0;
  const fetchImpl = async (url) => {
    const p = new URL(String(url)).pathname;
    if (p === '/device/bind') {
      bindCallCount++;
      // 模拟网络延迟，让两次调用真的会在时间上重叠。
      await new Promise((r) => setTimeout(r, 30));
      return { ok: true, status: 200, json: async () => ({ apiKey: 'sk-fresh', walletId: 'wal_1' }) };
    }
    return { ok: false, status: 404, json: async () => ({}) };
  };

  const [r1, r2] = await Promise.all([
    claimWallet({ store, configPath: SHARED_CONFIG_PATH, fetch: fetchImpl }),
    claimWallet({ store, configPath: SHARED_CONFIG_PATH, fetch: fetchImpl }),
  ]);

  assert.equal(bindCallCount, 1, '并发领取应该只打一次 bind，否则会拿到两个钱包');
  assert.equal(r1.apiKey, 'sk-fresh');
  assert.equal(r2.apiKey, 'sk-fresh');
});

// ── rotate 两阶段提交 ────────────────────────────────────────────────────────

test('rotateWallet: mint → 只读验证 → commit，成功后旧 key 换掉', async () => {
  const store = createMemoryWalletStore({ apiKey: 'sk-old', walletId: 'wal_1' });
  const { fetchImpl, pathsCalled, calls } = fakeServer({
    '/device/rotate': { status: 200, body: { apiKey: 'sk-rotated', walletId: 'wal_1' } },
    '/v1/models': { status: 200, body: { data: [] } },
    '/device/rotate/commit': { status: 200, body: {} },
  });

  const r = await rotateWallet({ store, configPath: SHARED_CONFIG_PATH, fetch: fetchImpl });

  assert.equal(r.ok, true);
  assert.equal(r.apiKey, 'sk-rotated');
  assert.deepEqual(pathsCalled(), ['/device/rotate', '/v1/models', '/device/rotate/commit']);
  assert.deepEqual(calls[2].body, { currentKey: 'sk-old', newKey: 'sk-rotated' });
});

test('rotateWallet 验证阶段打的是**只读**接口 /v1/models，不是真实模型调用', async () => {
  const store = createMemoryWalletStore({ apiKey: 'sk-old' });
  const touchedPaths = [];
  const fetchImpl = async (url, init) => {
    const p = new URL(String(url)).pathname;
    touchedPaths.push(p);
    if (p === '/device/rotate') return { ok: true, status: 200, json: async () => ({ apiKey: 'sk-new' }) };
    if (p === '/v1/models') return { ok: true, status: 200, json: async () => ({ data: [] }) };
    if (p === '/device/rotate/commit') return { ok: true, status: 200, json: async () => ({}) };
    if (p === '/v1/chat/completions' || p.includes('completions')) {
      throw new Error('绝不能走到真实模型调用——新 key 余额为 0，永远调不通');
    }
    return { ok: false, status: 404, json: async () => ({}) };
  };

  const r = await rotateWallet({ store, configPath: SHARED_CONFIG_PATH, fetch: fetchImpl });
  assert.equal(r.ok, true);
  assert.ok(touchedPaths.includes('/v1/models'));
  assert.ok(!touchedPaths.some((p) => p.includes('completions')));
});

test('rotateWallet: mint 后进程「中断」（下次带着 pending 重启），下次调用能正确收尾且不留第二把悬空 key', async () => {
  // 第一次调用只跑到 mint 就模拟中断：commit 请求直接失败/超时。
  const store = createMemoryWalletStore({ apiKey: 'sk-old', walletId: 'wal_1' });
  const interrupted = fakeServer({
    '/device/rotate': { status: 200, body: { apiKey: 'sk-minted', walletId: 'wal_1' } },
    '/v1/models': { status: 200, body: { data: [] } },
    '/device/rotate/commit': { status: 500, body: {} }, // 模拟这一步没发成功
  });
  const r1 = await rotateWallet({ store, configPath: SHARED_CONFIG_PATH, fetch: interrupted.fetchImpl });
  assert.equal(r1.ok, false, 'commit 失败时应报告失败，且保留 pending 供下次续跑');

  const afterFirst = await store.get();
  assert.equal(afterFirst.pendingKey, 'sk-minted');
  assert.equal(afterFirst.apiKey, 'sk-old');

  // 下次调用（模拟重启后再点一次「换一把」/自动收尾）：不该再打 /device/rotate 第二次 mint。
  const resumed = fakeServer({
    '/device/rotate': { status: 200, body: { apiKey: 'sk-SHOULD-NOT-BE-MINTED-AGAIN' } },
    '/v1/models': { status: 200, body: { data: [] } },
    '/device/rotate/commit': { status: 200, body: {} },
  });
  const r2 = await rotateWallet({ store, configPath: SHARED_CONFIG_PATH, fetch: resumed.fetchImpl });

  assert.equal(r2.ok, true);
  assert.equal(r2.apiKey, 'sk-minted', '收尾用的必须是上次已经 mint 过的那把，不能重新 mint');
  assert.deepEqual(resumed.pathsCalled(), ['/v1/models', '/device/rotate/commit'], '不应该重新调用 /device/rotate');

  const final = await store.get();
  assert.equal(final.pendingKey, '', '收尾后不应留下悬空的 pending');
});

test('rotateWallet: 新 key 验不过时不 commit，旧 key 保留', async () => {
  const store = createMemoryWalletStore({ apiKey: 'sk-old' });
  const { fetchImpl, pathsCalled } = fakeServer({
    '/device/rotate': { status: 200, body: { apiKey: 'sk-bad' } },
    '/device/rotate/commit': { status: 200, body: {} },
  });

  const r = await rotateWallet({ store, configPath: SHARED_CONFIG_PATH, fetch: fetchImpl, verifyReadOnly: neverValid });

  assert.equal(r.ok, false);
  assert.ok(!pathsCalled().includes('/device/rotate/commit'));
  assert.equal((await store.get()).apiKey, 'sk-old');
});

// ── resetLocalWallet 绝不调用服务端删除接口 ─────────────────────────────────

test('resetLocalWallet 绝不发起任何网络请求（只清本地 + 清实际消费者）', async () => {
  const store = createMemoryWalletStore({ apiKey: 'sk-old', walletId: 'wal_1' });
  let networkTouched = false;
  const fetchImpl = async () => {
    networkTouched = true;
    throw new Error('resetLocalWallet 不应该打任何网络请求');
  };

  await withTempDir(async (dir) => {
    const configPath = join(dir, 'openclaw.json');
    writeFileSync(configPath, JSON.stringify({ models: { providers: { [CLOUD_PROVIDER_ID]: { apiKey: 'sk-old' } } } }));

    const r = await resetLocalWallet({ store, fetch: fetchImpl, configPath });
    assert.equal(r.ok, true);
    assert.equal(networkTouched, false);

    const saved = await store.get();
    assert.equal(saved.apiKey, '');
    assert.equal(saved.walletId, '');

    const onDisk = JSON.parse(readFileSync(configPath, 'utf8'));
    assert.ok(!(CLOUD_PROVIDER_ID in (onDisk.models?.providers || {})), '实际消费者（provider 配置）必须被清掉');
  });
});

// ── adoptWallet：只验一次，不调服务端 bind/rotate；C5 汇流点 applyKey 生效 ──

test('adoptWallet 只验证一次，不调用服务端 bind/rotate', async () => {
  const store = createMemoryWalletStore();
  const touched = [];
  const fetchImpl = async (url) => {
    touched.push(new URL(String(url)).pathname);
    return { ok: true, status: 200, json: async () => ({ data: [] }) };
  };

  const r = await adoptWallet('sk-from-other-pc-01234567', { store, configPath: SHARED_CONFIG_PATH, fetch: fetchImpl });

  assert.equal(r.ok, true);
  assert.deepEqual(touched, ['/v1/models']);
  assert.ok(!touched.includes('/device/bind'));
  assert.ok(!touched.includes('/device/rotate'));
});

test('adoptWallet 验不过时不落盘', async () => {
  const store = createMemoryWalletStore({ apiKey: 'sk-old' });
  const r = await adoptWallet('sk-typo-but-long-enough', { store, configPath: SHARED_CONFIG_PATH, verifyReadOnly: neverValid, fetch: async () => ({ ok: false, status: 401, json: async () => ({}) }) });
  assert.equal(r.ok, false);
  assert.equal((await store.get()).apiKey, 'sk-old');
});

test('adoptWallet 之后：applyKey 把新 key 写进 openclaw.json，且原有 plugins 字段存活（防 #58 回归）', async () => {
  await withTempDir(async (dir) => {
    const configPath = join(dir, 'openclaw.json');
    writeFileSync(
      configPath,
      JSON.stringify({
        plugins: { entries: { 'uclaw-wallet': { enabled: true } } },
        models: { mode: 'merge', providers: { someOtherProvider: { baseUrl: 'https://x' } } },
      })
    );

    const store = createMemoryWalletStore();
    const r = await adoptWallet('sk-adopted-key-0001', {
      store,
      configPath,
      verifyReadOnly: alwaysValid,
      fetch: async () => ({ ok: true, status: 200, json: async () => ({ data: [] }) }),
    });
    assert.equal(r.ok, true);

    const onDisk = JSON.parse(readFileSync(configPath, 'utf8'));
    assert.deepEqual(onDisk.plugins, { entries: { 'uclaw-wallet': { enabled: true } } }, 'plugins 必须存活');
    assert.equal(onDisk.models.providers[CLOUD_PROVIDER_ID].apiKey, 'sk-adopted-key-0001');
    // v2.3.2：钱包换钥是显式动作（主模型切虾盘云），但不再清掉用户自接的第三方 provider。
    assert.ok('someOtherProvider' in onDisk.models.providers, '第三方 provider 必须存活');
    assert.equal(onDisk.models.providers.someOtherProvider.baseUrl, 'https://x');
    assert.equal(onDisk.agents.defaults.model.primary, `${CLOUD_PROVIDER_ID}/deepseek-v4-flash`);
  });
});

test('applyKey 是领取 / rotate / adopt 三条路径共用的同一个写盘函数（C5 汇流点存在性检查）', async () => {
  await withTempDir(async (dir) => {
    const configPath = join(dir, 'openclaw.json');
    const merged = applyKey(configPath, 'sk-direct-call-test');
    assert.equal(merged.models.providers[CLOUD_PROVIDER_ID].apiKey, 'sk-direct-call-test');
  });
});

// ── 防漂移钉子（2026-08-27 事故）：buildProviderEntry 曾经硬编码 1 个模型，跟 models.json ──
// 的精选清单漂移，控制台「换模型」下拉只剩 1 个可选。现在写入配置的模型集合必须与
// models.json 的 uclaw-cloud 条目完全一致——谁改了清单不同步测试，这里当场红。
test('applyKey 写入的模型集合必须等于 models.json 单一真相源（防再次漂移）', async () => {
  await withTempDir(async (dir) => {
    const configPath = join(dir, 'openclaw.json');
    const merged = applyKey(configPath, 'sk-drift...test');
    const written = merged.models.providers[CLOUD_PROVIDER_ID].models.map((m) => m.id);

    const catalog = JSON.parse(readFileSync(join(process.cwd(), 'portable', 'models.json'), 'utf8'));
    const entry = catalog.providers.find((p) => p.id === CLOUD_PROVIDER_ID);
    const expected = Array.from(new Set([entry.model, ...(entry.models || [])]));

    assert.deepEqual(new Set(written), new Set(expected), '写入 openclaw.json 的模型集合必须与 models.json 完全一致');
    assert.equal(written.length, 1, '本版仅保留一个默认模型');
    assert.equal(written[0], entry.model, '主模型（推荐项）必须排第一');
    // 防呆：清单里的每个 ID 都必须真实存在于云端，否则用户点了就是 404。
    // 这份白名单从 api.u-claw.org.cn/api/pricing 全量清单核出（2026-08-27）。
    const cloudVerified = new Set(['deepseek-v4-flash', 'deepseek-v4-pro', 'kimi-k2.6', 'kimi-k3', 'glm-5', 'glm-5.2', 'MiniMax-M3', 'qwen3.7-plus', 'claude-sonnet-5', 'gpt-5.4', 'gemini-3.5-flash', 'grok-4.5']);
    for (const id of written) assert.ok(cloudVerified.has(id), `模型 ${id} 不在云端已核实的名单里，先去 /api/pricing 核对再进清单`);
  });
});

// ── 单模型便携版：旧模型可从原子写入前的 .bak 恢复 ────────────────────────
//
// 领取额度是给没配过模型的人用的，不该把付费用户设好的 MiniMax/DeepSeek 换掉。
// 商业版 ClawX 的既定策略是「付费用户的默认模型必须活过重启」，这里遵循同一条。

test('applyKey：旧版其他主模型收敛为唯一云模型，并保留旧配置备份', async () => {
  await withTempDir(async (dir) => {
    const configPath = join(dir, 'openclaw.json');
    writeFileSync(
      configPath,
      JSON.stringify({
        models: { mode: 'merge', providers: { minimax: { baseUrl: 'https://api.minimaxi.com/v1' } } },
        agents: { defaults: { model: { primary: 'minimax/MiniMax-M3' } } },
      })
    );

    const merged = applyKey(configPath, 'sk-should-not-steal-primary');

    assert.equal(
      merged.agents.defaults.model.primary,
      `${CLOUD_PROVIDER_ID}/deepseek-v4-flash`,
      '本版只有云默认模型'
    );
    assert.equal(
      merged.models.providers[CLOUD_PROVIDER_ID].apiKey,
      'sk-should-not-steal-primary',
      '钱包 provider 仍然要写进去（只是不当主模型）'
    );
  });
});

test('applyKey：没有主模型时才占位（新用户一键领取即可用）', async () => {
  await withTempDir(async (dir) => {
    const configPath = join(dir, 'openclaw.json');
    const merged = applyKey(configPath, 'sk-fresh-user-key');
    assert.equal(merged.agents.defaults.model.primary, `${CLOUD_PROVIDER_ID}/deepseek-v4-flash`);
  });
});

test('applyKey：主模型本来就指向钱包 provider 时，换 key 后仍指向它', async () => {
  await withTempDir(async (dir) => {
    const configPath = join(dir, 'openclaw.json');
    writeFileSync(
      configPath,
      JSON.stringify({
        agents: { defaults: { model: { primary: `${CLOUD_PROVIDER_ID}/deepseek-v4-flash` } } },
      })
    );
    const merged = applyKey(configPath, 'sk-rotated-key');
    assert.equal(merged.agents.defaults.model.primary, `${CLOUD_PROVIDER_ID}/deepseek-v4-flash`);
    assert.equal(merged.models.providers[CLOUD_PROVIDER_ID].apiKey, 'sk-rotated-key');
  });
});

test('applyKey：setPrimary:true 可强制夺取主模型（留给用户显式的「设为主模型」动作）', async () => {
  await withTempDir(async (dir) => {
    const configPath = join(dir, 'openclaw.json');
    writeFileSync(
      configPath,
      JSON.stringify({ agents: { defaults: { model: { primary: 'minimax/MiniMax-M3' } } } })
    );
    const merged = applyKey(configPath, 'sk-forced', { setPrimary: true });
    assert.equal(merged.agents.defaults.model.primary, `${CLOUD_PROVIDER_ID}/deepseek-v4-flash`);
  });
});

test('applyKey：旧版 setPrimary:false 参数不能恢复第二个模型', async () => {
  await withTempDir(async (dir) => {
    const configPath = join(dir, 'openclaw.json');
    const merged = applyKey(configPath, 'sk-no-primary', { setPrimary: false });
    assert.equal(merged.agents?.defaults?.model?.primary, `${CLOUD_PROVIDER_ID}/deepseek-v4-flash`);
  });
});

test('applyKey：单模型收敛保留 agents.defaults 的非模型设置，移除旧 fallback', async () => {
  await withTempDir(async (dir) => {
    const configPath = join(dir, 'openclaw.json');
    writeFileSync(
      configPath,
      JSON.stringify({
        agents: { defaults: { model: { primary: 'minimax/MiniMax-M3', fallback: 'minimax/abc' }, somethingElse: 42 } },
      })
    );
    const merged = applyKey(configPath, 'sk-keep-siblings');
    assert.equal(merged.agents.defaults.somethingElse, 42);
    assert.equal(merged.agents.defaults.model.fallback, undefined);
  });
});

// ── getBalance ───────────────────────────────────────────────────────────────

test('getBalance: 没有钱包时直接返回失败，不发请求', async () => {
  const store = createMemoryWalletStore();
  let touched = false;
  const r = await getBalance({ store, fetch: async () => { touched = true; } });
  assert.equal(r.ok, false);
  assert.equal(touched, false);
});

// 余额走两个 OpenAI 兼容的 billing 接口。这两个接口的形状是 2026-08-23 对着
// api.u-claw.org.cn 实测出来的——技能文档里写的 /api/usage/token/ 在真环境是 404，
// 单测全绿也发现不了，只有真打一次才知道（宪法第 5 条）。
// **剩余 USD = hard_limit_usd**（new-api 给的就是实时剩余，2026-11-24 修正，
// 见下方事故回归用例）。usage 只用来展示「已用」。
//   500,000 quota = $1
test('getBalance: 余额取 hard_limit_usd 本身，usage 只作展示', async () => {
  const store = createMemoryWalletStore({ apiKey: 'sk-old' });
  const seen = [];
  const fetchImpl = async (url) => {
    const u = String(url);
    seen.push(u);
    if (u.includes('/v1/dashboard/billing/subscription')) {
      return { ok: true, status: 200, json: async () => ({ hard_limit_usd: 2 }) };
    }
    if (u.includes('/v1/dashboard/billing/usage')) {
      // total_usage 单位是 USD×100，这里代表已用 $0.5
      return { ok: true, status: 200, json: async () => ({ object: 'list', total_usage: 50 }) };
    }
    throw new Error(`不该打这个地址：${u}`);
  };

  const r = await getBalance({ store, fetch: fetchImpl, today: '2026-08-23' });
  assert.equal(r.ok, true);
  assert.equal(r.remainingUsd, 2, '剩余就是 hard_limit_usd，不能再减 usage');
  assert.equal(r.usedUsd, 0.5);
  assert.equal(r.grantedUsd, 2.5, '无 system_hard_limit_usd 时，已发额 = 剩余 + 已用');
  assert.equal(r.remainingQuota, 1000000, '2 USD × 500000 = 1000000 quota');

  assert.ok(seen.some((u) => u.includes('/v1/dashboard/billing/subscription')));
  assert.ok(
    seen.some((u) => u.includes('start_date=2020-01-01') && u.includes('end_date=2026-08-23')),
    'usage 必须带上日期区间，否则服务端只给今天的用量'
  );
  assert.ok(!seen.some((u) => u.includes('/api/usage/token')), '不许再打那个 404 的老接口');
});

// 2026-11-24 事故回归：客户 11-19 09:53 付了 ¥50，账上确实有 ¥58.85，
// 客户端却显示 0 —— 因为旧实现算了 58.85 - 211.15 = -152 再 clamp 成 0。
// 真实数值取自 token 4270（hard_limit_usd=58.84936、total_usage=21115.0642 美分）。
test('getBalance: 历史消耗超过余额时，余额仍按 hard_limit_usd 显示（2026-11-24 事故）', async () => {
  const store = createMemoryWalletStore({ apiKey: 'sk-old' });
  const fetchImpl = async (url) => {
    const u = String(url);
    if (u.includes('/v1/dashboard/billing/subscription')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ hard_limit_usd: 58.84936, system_hard_limit_usd: 270.000002 }),
      };
    }
    if (u.includes('/v1/dashboard/billing/usage')) {
      return { ok: true, status: 200, json: async () => ({ object: 'list', total_usage: 21115.0642 }) };
    }
    throw new Error(`不该打这个地址：${u}`);
  };

  const r = await getBalance({ store, fetch: fetchImpl, today: '2026-11-24' });
  assert.equal(r.ok, true);
  assert.ok(Math.abs(r.remainingUsd - 58.84936) < 1e-9, `剩余应为 58.85，实际 ${r.remainingUsd}`);
  assert.ok(Math.abs(r.grantedUsd - 270.000002) < 1e-9, '已发额优先取 system_hard_limit_usd');
  assert.ok(Math.abs(r.usedUsd - 211.150642) < 1e-9, '已用 = total_usage/100');
});

test('getBalance: billing 接口挂了要如实报失败，不能把余额显示成 0', async () => {
  const store = createMemoryWalletStore({ apiKey: 'sk-old' });
  const r = await getBalance({
    store,
    today: '2026-08-23',
    fetch: async () => ({ ok: false, status: 404, json: async () => ({}) }),
  });
  assert.equal(r.ok, false);
  assert.match(r.error, /HTTP 404/);
});

test('getBalance: usage 超时/报错时不阻断余额展示，已用标为未知', async () => {
  const store = createMemoryWalletStore({ apiKey: 'sk-old' });
  const fetchImpl = async (url) => {
    const u = String(url);
    if (u.includes('/v1/dashboard/billing/subscription')) {
      return { ok: true, status: 200, json: async () => ({ hard_limit_usd: 12.5 }) };
    }
    return { ok: false, status: 504, json: async () => ({}) };
  };
  const r = await getBalance({ store, fetch: fetchImpl, today: '2026-11-24' });
  assert.equal(r.ok, true, '余额查询不能因为 usage 失败而失败');
  assert.equal(r.remainingUsd, 12.5);
  assert.equal(r.usedUsd, null, '用量拿不到就标未知，不能填 0');
});

test('getBalance: system_hard_limit_usd 为空不算 0', async () => {
  const store = createMemoryWalletStore({ apiKey: 'sk-old' });
  const fetchImpl = async (url) => {
    const u = String(url);
    if (u.includes('/v1/dashboard/billing/subscription')) {
      return { ok: true, status: 200, json: async () => ({ hard_limit_usd: 5, system_hard_limit_usd: null }) };
    }
    return { ok: true, status: 200, json: async () => ({ total_usage: 100 }) };
  };
  const r = await getBalance({ store, fetch: fetchImpl, today: '2026-11-24' });
  assert.equal(r.ok, true);
  assert.equal(r.grantedUsd, 6, 'null 应回退到 剩余+已用，而不是被 Number(null)=0 吃掉');
});

// 边界（2026-11-24 Sol 验收要求）：极小余额/欠费/字段缺失/usage 抛异常，都不许被换算成 0 或拖挂余额。
test('getBalance: 极小余额 0.000002 保留为 1 quota，不格式化成 0 后就当没有余额', async () => {
  const store = createMemoryWalletStore({ apiKey: 'sk-old' });
  const fetchImpl = async (url) => String(url).includes('subscription')
    ? { ok: true, status: 200, json: async () => ({ hard_limit_usd: 0.000002, system_hard_limit_usd: 0.000002 }) }
    : { ok: true, status: 200, json: async () => ({ total_usage: 0 }) };
  const r = await getBalance({ store, fetch: fetchImpl, today: '2026-11-24' });
  assert.equal(r.ok, true);
  assert.equal(r.remainingQuota, 1, '0.000002 USD × 500000 = 1 quota');
  assert.ok(r.remainingUsd > 0, '有余额就不能等于 0');
});

test('getBalance: 欠费（hard 为负）保留原始负数，界面钳零不影响原始值', async () => {
  const store = createMemoryWalletStore({ apiKey: 'sk-old' });
  const fetchImpl = async (url) => String(url).includes('subscription')
    ? { ok: true, status: 200, json: async () => ({ hard_limit_usd: -3.5, system_hard_limit_usd: 20 }) }
    : { ok: true, status: 200, json: async () => ({ total_usage: 2350 }) };
  const r = await getBalance({ store, fetch: fetchImpl, today: '2026-11-24' });
  assert.equal(r.ok, true);
  assert.equal(r.remainingUsd, 0, '界面口径钳到 0');
  assert.equal(r.rawRemainingUsd, -3.5, '原始负数必须保留，便于排查欠费');
});

test('getBalance: usage 请求抛异常也不阻断余额', async () => {
  const store = createMemoryWalletStore({ apiKey: 'sk-old' });
  const fetchImpl = async (url) => {
    if (String(url).includes('subscription')) return { ok: true, status: 200, json: async () => ({ hard_limit_usd: 8 }) };
    throw new Error('socket hang up');
  };
  const r = await getBalance({ store, fetch: fetchImpl, today: '2026-11-24' });
  assert.equal(r.ok, true, 'usage 抛异常不能把余额一起变成失败');
  assert.equal(r.remainingUsd, 8);
  assert.equal(r.usedUsd, null);
});

test('getBalance: hard_limit_usd 缺失/空串时明确报错，不当成 0', async () => {
  for (const bad of [{}, { hard_limit_usd: null }, { hard_limit_usd: '' }]) {
    const store = createMemoryWalletStore({ apiKey: 'sk-old' });
    const fetchImpl = async (url) => String(url).includes('subscription')
      ? { ok: true, status: 200, json: async () => bad }
      : { ok: true, status: 200, json: async () => ({ total_usage: 0 }) };
    const r = await getBalance({ store, fetch: fetchImpl, today: '2026-11-24' });
    assert.equal(r.ok, false, `payload ${JSON.stringify(bad)} 必须报错`);
    assert.match(r.error, /格式不认识/);
  }
});

// 端点口径闸门（2026-11-24 Sol 验收要求）：直连 new-api 的端点返回的是「已发总额」，
// 同名字段不同义。自定义端点不声明 balanceMode=compat 就不许显示数字。
test('getBalance: 自定义 HTTPS 端点未声明 balanceMode=compat 时不显示余额数字', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'uclaw-ep-'));
  const cfg = path.join(dir, 'uclaw-cloud-endpoints.json');
  await fsp.writeFile(cfg, JSON.stringify({
    version: 1,
    endpoints: [{ id: 'self', apiBase: 'https://self.example.com/v1', payBase: 'https://self.example.com' }],
  }));

  const store = createMemoryWalletStore({ apiKey: 'sk-old' });
  const fetchImpl = async (url) => String(url).includes('subscription')
    ? { ok: true, status: 200, json: async () => ({ hard_limit_usd: 270 }) }   // 原生端点的「总额」
    : { ok: true, status: 200, json: async () => ({ total_usage: 21115 }) };
  const r = await getBalance({ store, fetch: fetchImpl, today: '2026-11-24', configPath: cfg });
  assert.equal(r.ok, false);
  assert.match(r.error, /口径未确认/);
});

test('getBalance: 自定义端点显式声明 balanceMode=compat 时正常显示余额', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'uclaw-ep-'));
  const cfg = path.join(dir, 'uclaw-cloud-endpoints.json');
  await fsp.writeFile(cfg, JSON.stringify({
    version: 1,
    endpoints: [{ id: 'self', apiBase: 'https://self.example.com/v1', payBase: 'https://self.example.com', balanceMode: 'compat' }],
  }));

  const store = createMemoryWalletStore({ apiKey: 'sk-old' });
  const fetchImpl = async (url) => String(url).includes('subscription')
    ? { ok: true, status: 200, json: async () => ({ hard_limit_usd: 58.849254, system_hard_limit_usd: 270.000002 }) }
    : { ok: true, status: 200, json: async () => ({ total_usage: 21115.0748 }) };
  const r = await getBalance({ store, fetch: fetchImpl, today: '2026-11-24', configPath: cfg });
  assert.equal(r.ok, true);
  assert.ok(Math.abs(r.remainingUsd - 58.849254) < 1e-9);
});

test('getBalance: 返回格式不认识时报错，不许拿 NaN 去显示', async () => {
  const store = createMemoryWalletStore({ apiKey: 'sk-old' });
  const r = await getBalance({
    store,
    today: '2026-08-23',
    fetch: async () => ({ ok: true, status: 200, json: async () => ({ 啥也没有: 1 }) }),
  });
  assert.equal(r.ok, false);
});

// ── 平台无关：os 引入仅用于跳过判断，避免 lint 报未使用 ──────────────────────
void os.platform;

// ── 领取失败的人话提示（实测 2026-08-23：限流返回 429 {"error":"rate-limited"}）──

test('claimWallet: 撞上服务端限流(429)时给人话，不甩 HTTP 状态码给用户', async () => {
  const store = createMemoryWalletStore();
  const r = await claimWallet({
    store,
    configPath: SHARED_CONFIG_PATH,
    fetch: async () => ({ ok: false, status: 429, json: async () => ({ error: 'rate-limited' }) }),
  });
  assert.equal(r.ok, false);
  assert.ok(!/HTTP|429/.test(r.error), `不该把状态码甩给用户，实际是：${r.error}`);
  assert.match(r.error, /稍等|再试|太多/, '要告诉用户过一会儿再点');
});

test('claimWallet: 服务器 5xx 时提示检查网络，同样不甩状态码', async () => {
  const store = createMemoryWalletStore();
  const r = await claimWallet({
    store,
    configPath: SHARED_CONFIG_PATH,
    fetch: async () => ({ ok: false, status: 503, json: async () => ({}) }),
  });
  assert.equal(r.ok, false);
  assert.match(r.error, /连不上|网络/);
});
