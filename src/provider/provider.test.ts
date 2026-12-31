import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  clearRegisteredApiKeys,
  createModel,
  getAvailableModels,
  lookupApiKey,
  channelConfiguredKey,
  registerApiKey,
  resolveModel,
  setCustomModel,
  vendorModelSpec,
  vendorModels,
  verifyModel,
  switchNote,
  deletedGatewayNote,
  modelLabel,
} from './provider.js';

let configDir: string;
beforeEach(() => {
  configDir = mkdtempSync(path.join(tmpdir(), 'transcode-provider-test-'));
  process.env.TRANSCODE_CONFIG_PATH = path.join(configDir, 'config.json');
  clearRegisteredApiKeys();
});
afterEach(() => {
  delete process.env.TRANSCODE_CONFIG_PATH;
  delete process.env.TRANSCODE_MODEL;
  rmSync(configDir, { recursive: true, force: true });
});

describe('GLM Coding Plan preset', () => {
  test('resolves the glmc registry id to the coding endpoint', () => {
    const resolved = resolveModel('glmc');
    expect(resolved.id).toBe('glmc');
    expect(resolved.baseUrl).toBe('https://open.bigmodel.cn/api/coding/paas/v4');
    expect(resolved.envKey).toBe('GLM_API_KEY');
  });

  test('the glmc:MODEL spec overrides the model name but keeps the coding endpoint', () => {
    const resolved = resolveModel('glmc:glm-4.5');
    expect(resolved.model).toBe('glm-4.5');
    expect(resolved.baseUrl).toBe('https://open.bigmodel.cn/api/coding/paas/v4');
  });

  test('createModel wires the coding base URL into the client config', () => {
    registerApiKey('glmc', 'test-key');
    const provider = createModel('glmc');
    expect(provider.config.baseUrl).toContain('/api/coding/');
    expect(provider.config.model).toBe('glm-5.3');
  });

  test('appears in the model list for /models', () => {
    const entry = getAvailableModels().find((model) => model.id === 'glmc');
    expect(entry?.name).toContain('Coding');
  });
});

describe('OpenAI key persistence', () => {
  test('the gpt picker and requests reuse the openai key after restart', () => {
    registerApiKey('openai', 'test-saved');
    clearRegisteredApiKeys();
    expect(channelConfiguredKey('gpt')).toBe('test-saved');
    expect(lookupApiKey('gpt')).toBe('test-saved');
    expect(lookupApiKey('openai:demo')).toBe('test-saved');
  });
});

describe('vendor model lists', () => {
  test('OpenAI is live-only; other built-ins have curated models', () => {
    expect(vendorModels('gpt')).toEqual([]);
    for (const model of getAvailableModels()) {
      if (model.id === 'custom' || model.id === 'gpt') continue;
      expect(vendorModels(model.id).length).toBeGreaterThan(0);
    }
  });

  test('glm lists the current model line', () => {
    const glm = vendorModels('glm');
    // The glm-5.x generation is what the endpoints actually serve now;
    // glm-4.6/4.5 live on as server-side aliases. glm-4-flash is retired.
    expect(glm).toContain('glm-5.3');
    expect(glm).toContain('glm-5.3-flash');
    expect(glm).toContain('glm-4.6');
    expect(glm).not.toContain('glm-4-flash');
  });

  test('glmc lists the current model line of the coding endpoint', () => {
    const glmc = vendorModels('glmc');
    expect(glmc).toContain('glm-5.3');
    expect(glmc).toContain('glm-5.3-flash');
    expect(glmc).toContain('glm-4.6');
  });

  test('registry defaults resolve to models the endpoints actually serve', () => {
    expect(resolveModel('glm').model).toBe('glm-5.3');
    expect(resolveModel('glmc').model).toBe('glm-5.3');
  });

  test('deepseek lists the current model line', () => {
    const deepseek = vendorModels('deepseek');
    expect(deepseek).toContain('deepseek-v4-pro');
    expect(deepseek).toContain('deepseek-flash');
  });

  test('deepseek 通道默认模型为现役 deepseek-v4-pro(deepseek-chat 已退役)', () => {
    expect(resolveModel('deepseek').model).toBe('deepseek-v4-pro');
    expect(vendorModelSpec('deepseek', 'deepseek-v4-pro')).toBe('deepseek:deepseek-v4-pro');
  });

  test('spec mapping routes registry ids to provider prefixes', () => {
    expect(vendorModelSpec('deepseek', 'deepseek-reasoner')).toBe('deepseek:deepseek-reasoner');
    expect(vendorModelSpec('gpt', 'gpt-4o-mini')).toBe('openai:gpt-4o-mini');
    expect(vendorModelSpec('glmc', 'glm-4.5')).toBe('glmc:glm-4.5');
  });
});

describe('key reuse', () => {
  test('a spec inherits the key registered for its vendor prefix', () => {
    registerApiKey('deepseek', 'vendor-key');
    expect(lookupApiKey('deepseek:deepseek-reasoner')).toBe('vendor-key');
  });

  test('glmc reuses the key saved for glm (same credential family)', () => {
    registerApiKey('glm', 'glm-key');
    expect(lookupApiKey('glmc')).toBe('glm-key');
    expect(lookupApiKey('glmc:glm-4.5')).toBe('glm-key');
  });

  test('channelConfiguredKey:store 与通道 env 直设算已配置;TRANSCODE_API_KEY 跨通道兜底不算;同 envKey 兄弟算', () => {
    clearRegisteredApiKeys();
    registerApiKey('deepseek', 'vendor-key');
    expect(channelConfiguredKey('deepseek')).toBe('vendor-key');
    expect(channelConfiguredKey('deepseek:deepseek-v4-pro')).toBe('vendor-key');
    // 跨通道兜底被排除:TRANSCODE_API_KEY 不让 glm 显得"有 key";存过的 deepseek 照常。
    // 对开发者 shell 封闭:GLM_API_KEY 在 shell 里存在时该项曾误报,先存后删再复原。
    process.env.TRANSCODE_API_KEY = 'blanket-key';
    const shellGlmKey = process.env.GLM_API_KEY;
    delete process.env.GLM_API_KEY;
    try {
      expect(channelConfiguredKey('glm')).toBeUndefined();
      expect(channelConfiguredKey('deepseek')).toBe('vendor-key');
    } finally {
      delete process.env.TRANSCODE_API_KEY;
      if (shellGlmKey !== undefined) process.env.GLM_API_KEY = shellGlmKey;
    }
    // 通道本名 env:GLM_API_KEY 让 glm 与 glmc(同 envKey 兄弟)都算
    process.env.GLM_API_KEY = 'glm-env-key';
    try {
      expect(channelConfiguredKey('glm')).toBe('glm-env-key');
      expect(channelConfiguredKey('glmc')).toBe('glm-env-key');
    } finally {
      delete process.env.GLM_API_KEY;
    }
    // custom 的 envKey 本就是 TRANSCODE_API_KEY——算本名不算兜底
    process.env.TRANSCODE_API_KEY = 'custom-key';
    try {
      expect(channelConfiguredKey('custom')).toBe('custom-key');
    } finally {
      delete process.env.TRANSCODE_API_KEY;
    }
    clearRegisteredApiKeys();
  });
});

describe('custom gateway', () => {
  test('persists and resolves base URL and model', () => {
    setCustomModel({ baseUrl: 'https://gw.example.com/v1', model: 'my-model' });

    const resolved = resolveModel('custom');
    expect(resolved.model).toBe('my-model');
    expect(resolved.baseUrl).toBe('https://gw.example.com/v1');
    expect(resolved.provider).toBe('openai');

    const overridden = resolveModel('custom:other-model');
    expect(overridden.model).toBe('other-model');
    expect(overridden.baseUrl).toBe('https://gw.example.com/v1');
  });

  test('#35b 已删除网关的 spec 落裸名兜底时,名字标注回退通道', () => {
    // '@' 形 spec 只由 customProfileName 生成;profile 删除后 resolveModel
    // 落进裸名兜底——路由照旧(id 原样出站),但名字必须说出走了哪条
    // 通道,不再无声冒充一个可解析的模型。
    const vars = ['OPENAI_API_KEY', 'OPENAI_BASE_URL', 'ANTHROPIC_BASE_URL', 'TRANSCODE_DEFAULT_PROVIDER'];
    const saved: Record<string, string | undefined> = {};
    for (const name of vars) {
      saved[name] = process.env[name];
      delete process.env[name];
    }
    try {
      const resolved = resolveModel('qwen@a.example');
      expect(resolved.id).toBe('qwen@a.example');
      expect(resolved.model).toBe('qwen@a.example'); // id 原样出站,不截断
      expect(resolved.name).toContain('qwen@a.example');
      expect(resolved.name).not.toBe('qwen@a.example'); // 有回退标注
      expect(resolved.name).toContain('回退');
      // 无 '@' 的裸名兜底不受影响(transonce/multica 直打模型名的特性)。
      expect(resolveModel('some-plain-model').name).toBe('some-plain-model');
    } finally {
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });

  test('appears in the model list', () => {
    expect(getAvailableModels().some((model) => model.id === 'custom')).toBe(true);
  });
});

describe('verifyModel', () => {
  test('fails fast with a readable message when no key is available', async () => {
    const result = await verifyModel('deepseek:deepseek-v4-pro', '');
    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/key/i);
  });
});

describe('switchNote', () => {
  test('plain switch line when the endpoint serves the picked name', () => {
    expect(switchNote('glmc/glm-5.3', 'glm-5.3', 'glm-5.3')).toBe('已切换到 glmc/glm-5.3');
    expect(switchNote('glmc/glm-5.3', 'glm-5.3', undefined)).toBe('已切换到 glmc/glm-5.3');
  });

  test('appends the effectively served model when it differs from the pick', () => {
    expect(switchNote('glmc/glm-4.6', 'glm-4.6', 'glm-5.3-flash')).toBe(
      '已切换到 glmc/glm-4.6（实际生效 glm-5.3-flash）',
    );
  });
});

describe('modelLabel', () => {
  test('a registry id reads as its name', () => {
    expect(modelLabel('deepseek')).toBe('DeepSeek');
  });

  test('a vendor:model spec is shown as is', () => {
    expect(modelLabel('glmc:glm-5.4')).toBe('glmc:glm-5.4');
  });

  test('a saved gateway is shown under its own name', () => {
    expect(modelLabel('alpha')).toBe('alpha');
  });
});

describe('deletedGatewayNote', () => {
  test('names the removed entry', () => {
    expect(deletedGatewayNote({ model: 'qwen', baseUrl: 'https://a.example/v1', roles: [] })).toBe(
      '已删除自定义模型 qwen（https://a.example/v1）',
    );
  });

  test('lists the roles the removal unassigned', () => {
    expect(deletedGatewayNote({ model: 'qwen', baseUrl: 'https://a.example/v1', roles: ['analysis', 'compact'] })).toBe(
      '已删除自定义模型 qwen（https://a.example/v1） · 已解除角色路由: analysis, compact',
    );
  });
});

describe('validateModelSpec', () => {
  test('合法拼法:注册表 id、前缀 spec、空白视为未提供', async () => {
    const { validateModelSpec } = await import('./provider.js');
    expect(validateModelSpec('glmc')).toBeNull();
    expect(validateModelSpec('glmc:glm-5.3-flash')).toBeNull();
    expect(validateModelSpec('opus')).not.toBeNull();
    expect(validateModelSpec('openai:gpt-4o')).toBeNull();
    expect(validateModelSpec('  ')).toBeNull();
  });

  test('非法拼法返回含 invalid model 的消息', async () => {
    const { validateModelSpec } = await import('./provider.js');
    expect(validateModelSpec('glmz:x')).toContain('invalid model');
    expect(validateModelSpec('nope')).toContain('invalid model');
  });

  test('用户 profile 名合法', async () => {
    const { writeFileSync } = await import('node:fs');
    writeFileSync(
      process.env.TRANSCODE_CONFIG_PATH!,
      JSON.stringify({ profiles: { mygw: { baseUrl: 'http://x', model: 'm' } } }),
    );
    const { validateModelSpec } = await import('./provider.js');
    expect(validateModelSpec('mygw')).toBeNull();
  });
});

describe('validateModelSpec 补充', () => {
  test('冒号后模型段为空 → 拒绝', async () => {
    const { validateModelSpec } = await import('./provider.js');
    expect(validateModelSpec('glmc:')).toContain('invalid model');
    expect(validateModelSpec('openai:   ')).toContain('invalid model');
  });

  test('与注册表同名的 profile 优先且通过校验(计划承诺的回归测试)', async () => {
    const { writeFileSync } = await import('node:fs');
    writeFileSync(
      process.env.TRANSCODE_CONFIG_PATH!,
      JSON.stringify({
        profiles: { glmc: { baseUrl: 'http://my-gw', model: 'my-model' } },
      }),
    );
    const { validateModelSpec, resolveModel } = await import('./provider.js');
    expect(validateModelSpec('glmc')).toBeNull();
    expect(resolveModel('glmc').model).toBe('my-model');
  });
});

describe('getSelectableModels(key 圈定)', () => {
  const PROVIDER_KEY_ENV = [
    'ANTHROPIC_API_KEY',
    'ANTHROPIC_AUTH_TOKEN',
    'OPENAI_API_KEY',
    'DEEPSEEK_API_KEY',
    'GLM_API_KEY',
    'MINIMAX_API_KEY',
    'KIMI_API_KEY',
    'TRANSCODE_API_KEY',
  ];
  const saved: Record<string, string | undefined> = {};
  const scrubEnv = () => {
    for (const name of PROVIDER_KEY_ENV) {
      saved[name] = process.env[name];
      delete process.env[name];
    }
  };
  const restoreEnv = () => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  };

  test('空配置无 key 无网关 → 空目录', async () => {
    scrubEnv();
    try {
      const { getSelectableModels } = await import('./provider.js');
      expect(getSelectableModels()).toEqual([]);
    } finally {
      restoreEnv();
    }
  });

  test('有 key 厂商才出现:glmc 有 key,deepseek/opus 不出现', async () => {
    const { writeFileSync } = await import('node:fs');
    writeFileSync(
      process.env.TRANSCODE_CONFIG_PATH!,
      JSON.stringify({ apiKeys: { glmc: 'test-key' } }),
    );
    scrubEnv();
    try {
      const { getSelectableModels } = await import('./provider.js');
      const ids = getSelectableModels().map((m) => m.modelId);
      expect(ids).toContain('glmc:glm-5.3-flash');
      expect(ids.some((id) => id.startsWith('deepseek:'))).toBe(false);
      expect(ids.some((id) => id.startsWith('anthropic:'))).toBe(false);
      expect(ids).not.toContain('glmc');
    } finally {
      restoreEnv();
    }
  });

  test('#27 custom 槽位只出网关一条,不产生厂商侧重复', async () => {
    const { writeFileSync } = await import('node:fs');
    writeFileSync(
      process.env.TRANSCODE_CONFIG_PATH!,
      JSON.stringify({
        custom: { baseUrl: 'http://legacy/v1', model: 'legacy-model' },
        profiles: {
          gw1: { baseUrl: 'http://a/v1', model: 'ma' },
          gw2: { baseUrl: 'http://b/v1', model: 'mb' },
        },
      }),
    );
    const { getSelectableModels } = await import('./provider.js');
    const ids = getSelectableModels().map((m) => m.modelId);
    expect(ids).toContain('custom');
    expect(ids).toContain('gw1');
    expect(ids).toContain('gw2');
    expect(ids).not.toContain('custom:legacy-model');
  });

  test('全量条目过校验与解析(含 gateway 条目)', async () => {
    const { writeFileSync } = await import('node:fs');
    writeFileSync(
      process.env.TRANSCODE_CONFIG_PATH!,
      JSON.stringify({
        apiKeys: { glmc: 'k', deepseek: 'k' },
        profiles: { gw1: { baseUrl: 'http://a/v1', model: 'ma' } },
      }),
    );
    const { getSelectableModels, validateModelSpec, resolveModel } = await import('./provider.js');
    const catalog = getSelectableModels();
    expect(catalog.length).toBeGreaterThan(0);
    for (const model of catalog) {
      expect(validateModelSpec(model.modelId)).toBeNull();
      expect(resolveModel(model.modelId).baseUrl).toBeTruthy();
    }
  });
});

describe('profile:MODEL spec 形态', () => {
  test('profile名:MODEL 路由到该网关;裸 profile 名语义不变', async () => {
    const { writeFileSync } = await import('node:fs');
    writeFileSync(
      process.env.TRANSCODE_CONFIG_PATH!,
      JSON.stringify({
        profiles: { gw1: { baseUrl: 'http://gw1/v1', model: 'mb' } },
      }),
    );
    const { resolveModel, validateModelSpec } = await import('./provider.js');
    const routed = resolveModel('gw1:model-a');
    expect(routed.model).toBe('model-a');
    expect(routed.baseUrl).toBe('http://gw1/v1');
    expect(resolveModel('gw1').model).toBe('mb');
    expect(validateModelSpec('gw1:anything')).toBeNull();
  });

  test('不完整 profile 作前缀不劫持厂商分支', async () => {
    const { writeFileSync } = await import('node:fs');
    writeFileSync(
      process.env.TRANSCODE_CONFIG_PATH!,
      JSON.stringify({
        profiles: { half: { baseUrl: 'http://half/v1' } }, // 缺 model
      }),
    );
    const { resolveModel, validateModelSpec } = await import('./provider.js');
    // half:x 不是 profile 路由(不完整),也不是厂商前缀 → 校验拒绝
    expect(validateModelSpec('half:x')).toContain('invalid model');
    expect(resolveModel('half:x').model).not.toBe('x');
  });
});

describe('fetchSelectableModelsLive', () => {
  const PROVIDER_KEY_ENV = [
    'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'OPENAI_API_KEY',
    'DEEPSEEK_API_KEY', 'GLM_API_KEY', 'MINIMAX_API_KEY', 'KIMI_API_KEY', 'TRANSCODE_API_KEY',
  ];
  const saved: Record<string, string | undefined> = {};
  const scrubEnv = () => {
    for (const name of PROVIDER_KEY_ENV) { saved[name] = process.env[name]; delete process.env[name]; }
  };
  const restoreEnv = () => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
  };

  test('网关线上多模型;厂商通道失败回退 curated;无 key 不现', async () => {
    const { writeFileSync } = await import('node:fs');
    writeFileSync(
      process.env.TRANSCODE_CONFIG_PATH!,
      JSON.stringify({
        apiKeys: { glmc: 'k' },
        profiles: { gw1: { baseUrl: 'http://gw1/v1', model: 'mb' } },
      }),
    );
    scrubEnv();
    try {
      const { fetchSelectableModelsLive } = await import('./provider.js');
      const live = await fetchSelectableModelsLive(async (baseUrl) =>
        baseUrl === 'http://gw1/v1' ? ['ma', 'mb', 'mc'] : [],
      );
      const ids = live.map((m) => m.modelId);
      expect(ids).toContain('gw1:ma');
      expect(ids).toContain('gw1:mc');
      expect(ids).toContain('glmc:glm-5.3-flash'); // glmc 通道线上空 → curated 回退
      expect(ids.some((id) => id.startsWith('deepseek:') || id.startsWith('anthropic:'))).toBe(false);
    } finally {
      restoreEnv();
    }
  });

  test('#35 根地址网关线上多模型(live 目录同探测:typed 空则 /v1 一次)', async () => {
    const { writeFileSync } = await import('node:fs');
    writeFileSync(
      process.env.TRANSCODE_CONFIG_PATH!,
      JSON.stringify({
        profiles: { rootgw: { baseUrl: 'http://rootgw', model: 'only' } },
      }),
    );
    scrubEnv();
    try {
      const { fetchSelectableModelsLive } = await import('./provider.js');
      const seen: string[] = [];
      const live = await fetchSelectableModelsLive(async (baseUrl) => {
        seen.push(baseUrl);
        return baseUrl === 'http://rootgw/v1' ? ['ra', 'rb'] : [];
      });
      const ids = live.map((m) => m.modelId);
      expect(ids).toContain('rootgw:ra');
      expect(ids).toContain('rootgw:rb');
      expect(ids).not.toContain('rootgw:only'); // 不再退化成单已配模型
      expect(seen).toContain('http://rootgw'); // typed 先试
      expect(seen).toContain('http://rootgw/v1'); // 空则 /v1 补一次
    } finally {
      restoreEnv();
    }
  });

  test('单通道 fetcher 抛错只回退该通道', async () => {
    const { writeFileSync } = await import('node:fs');
    writeFileSync(
      process.env.TRANSCODE_CONFIG_PATH!,
      JSON.stringify({
        apiKeys: { glmc: 'k', deepseek: 'k' },
        profiles: { bad: { baseUrl: 'http://bad/v1', model: 'fb' } },
      }),
    );
    scrubEnv();
    try {
      const { fetchSelectableModelsLive } = await import('./provider.js');
      const live = await fetchSelectableModelsLive(async (baseUrl) => {
        if (baseUrl === 'http://bad/v1') throw new Error('boom');
        if (baseUrl.includes('deepseek')) return ['deepseek-v4-pro'];
        return [];
      });
      const ids = live.map((m) => m.modelId);
      expect(ids).toContain('bad:fb'); // 抛错 → 回退已配模型
      expect(ids).toContain('deepseek:deepseek-v4-pro');
      expect(ids).toContain('glmc:glm-5.3'); // 空列表 → curated 回退
    } finally {
      restoreEnv();
    }
  });

  test('通道并行:两通道各 120ms,总时长 < 200ms', async () => {
    const { writeFileSync } = await import('node:fs');
    writeFileSync(
      process.env.TRANSCODE_CONFIG_PATH!,
      JSON.stringify({
        profiles: {
          g1: { baseUrl: 'http://g1/v1', model: 'm1' },
          g2: { baseUrl: 'http://g2/v1', model: 'm2' },
        },
      }),
    );
    scrubEnv();
    try {
      const { fetchSelectableModelsLive } = await import('./provider.js');
      const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));
      const started = Date.now();
      await fetchSelectableModelsLive(async () => {
        await delay(120);
        return ['x'];
      });
      expect(Date.now() - started).toBeLessThan(200);
    } finally {
      restoreEnv();
    }
  });
});

describe('目录通道显示名(中性标签)', () => {
  test('旧 opus 配置不再启用内置通道，默认使用 gpt', async () => {
    const { writeFileSync } = await import('node:fs');
    writeFileSync(
      process.env.TRANSCODE_CONFIG_PATH!,
      JSON.stringify({ model: 'opus', apiKeys: { opus: 'test-key' } }),
    );
    const { getSelectableModels } = await import('./provider.js');
    expect(getAvailableModels().map(m => m.id)).not.toContain('opus');
    expect(getAvailableModels()).toContainEqual({ id: 'gpt', name: 'OpenAI' });
    expect(resolveModel().id).toBe('gpt');
    expect(getSelectableModels().some(m => m.modelId.startsWith('anthropic:'))).toBe(false);
  });

  test('glmc 标签不受影响;线上路径同规则', async () => {
    const { writeFileSync } = await import('node:fs');
    writeFileSync(
      process.env.TRANSCODE_CONFIG_PATH!,
      JSON.stringify({ apiKeys: { glmc: 'k', gpt: 'k' } }),
    );
    const { getSelectableModels, fetchSelectableModelsLive } = await import('./provider.js');
    expect(
      getSelectableModels().find((m) => m.modelId === 'glmc:glm-5.3-flash')?.name,
    ).toBe('GLM Coding Plan glm-5.3-flash');
    const live = await fetchSelectableModelsLive(async () => ['gpt-4o']);
    expect(live.find(m => m.modelId === 'openai:gpt-4o')?.name).toBe('OpenAI gpt-4o');
  });
});

describe('模型上下文长度后缀(读 autoCompact.byModel 配置)', () => {
  test('设置过的模型按 spec 拼接后缀,没设置的不显示', async () => {
    const { writeFileSync } = await import('node:fs');
    writeFileSync(
      process.env.TRANSCODE_CONFIG_PATH!,
      JSON.stringify({
        autoCompact: { byModel: { 'glmc:glm-5.4': 1_000_000, opus: 200_000 } },
      }),
    );
    const { contextSuffix } = await import('./provider.js');
    expect(contextSuffix('glmc:glm-5.4')).toBe(' [1M]');
    expect(contextSuffix('opus')).toBe(' [200K]');
    // 没设置过的模型(哪怕表里曾有 glm-5.3)不再凭空显示
    expect(contextSuffix('glmc:glm-5.3')).toBe('');
  });

  test('0 表示该模型关闭压缩,不显示后缀;不同前缀是不同条目', async () => {
    const { writeFileSync } = await import('node:fs');
    writeFileSync(
      process.env.TRANSCODE_CONFIG_PATH!,
      JSON.stringify({
        autoCompact: { byModel: { 'glmc:glm-5.3': 0 } },
      }),
    );
    const { contextSuffix } = await import('./provider.js');
    expect(contextSuffix('glmc:glm-5.3')).toBe('');
    // glm: 前缀是另一条 spec,没有自己的条目
    expect(contextSuffix('glm:glm-5.3')).toBe('');
  });

  test('格式化:1.5M 档', async () => {
    const { writeFileSync } = await import('node:fs');
    writeFileSync(
      process.env.TRANSCODE_CONFIG_PATH!,
      JSON.stringify({ autoCompact: { byModel: { 'x:y': 1_500_000 } } }),
    );
    const { contextSuffix } = await import('./provider.js');
    expect(contextSuffix('x:y')).toBe(' [1.5M]');
  });

  test('#22 原型链键不当作配置条目', async () => {
    const { writeFileSync } = await import('node:fs');
    writeFileSync(
      process.env.TRANSCODE_CONFIG_PATH!,
      JSON.stringify({ autoCompact: { byModel: {} } }),
    );
    const { contextSuffix } = await import('./provider.js');
    expect(contextSuffix('toString')).toBe('');
    expect(contextSuffix('constructor')).toBe('');
  });
});

describe('Minor 清账 F/G 组', () => {
  test('#22 原型链名不算合法模型 id', async () => {
    const { validateModelSpec } = await import('./provider.js');
    for (const bad of ['toString', 'constructor', 'hasOwnProperty', '__proto__']) {
      expect(validateModelSpec(bad)).toContain('invalid model');
    }
  });

  test('#23 fable 别名与裸名大小写:校验与解析一致', async () => {
    const savedName = process.env.ANTHROPIC_DEFAULT_FABLE_MODEL_NAME;
    const savedModel = process.env.ANTHROPIC_DEFAULT_FABLE_MODEL;
    process.env.ANTHROPIC_DEFAULT_FABLE_MODEL_NAME = 'fable-test-model';
    delete process.env.ANTHROPIC_DEFAULT_FABLE_MODEL;
    const { validateModelSpec, resolveModel } = await import('./provider.js');
    try {
      expect(validateModelSpec('fable')).toBeNull();
      expect(resolveModel('fable').model).toBe('fable-test-model');
      expect(validateModelSpec('GLMC')).toBeNull();
      expect(resolveModel('GLMC').model).toBe(resolveModel('glmc').model);
    } finally {
      if (savedName === undefined) delete process.env.ANTHROPIC_DEFAULT_FABLE_MODEL_NAME;
      else process.env.ANTHROPIC_DEFAULT_FABLE_MODEL_NAME = savedName;
      if (savedModel !== undefined) process.env.ANTHROPIC_DEFAULT_FABLE_MODEL = savedModel;
    }
  });

  test('#24 不完整 profile 名过不了校验', async () => {
    const { writeFileSync } = await import('node:fs');
    writeFileSync(
      process.env.TRANSCODE_CONFIG_PATH!,
      JSON.stringify({ profiles: { half: { baseUrl: 'http://x/v1' } } }),
    );
    const { validateModelSpec } = await import('./provider.js');
    expect(validateModelSpec('half')).toContain('invalid model');
  });

  test('#32 含冒号的 profile 名不进目录(同步与线上)', async () => {
    const { writeFileSync } = await import('node:fs');
    writeFileSync(
      process.env.TRANSCODE_CONFIG_PATH!,
      JSON.stringify({
        apiKeys: { glmc: 'k' },
        profiles: { 'my:gw': { baseUrl: 'http://x/v1', model: 'ma' } },
      }),
    );
    const { getSelectableModels, fetchSelectableModelsLive } = await import('./provider.js');
    expect(getSelectableModels().some((m) => m.modelId.includes('my:gw'))).toBe(false);
    const live = await fetchSelectableModelsLive(async () => ['ma', 'mb']);
    expect(live.some((m) => m.modelId.includes('my:gw'))).toBe(false);
  });

  test('#33 线上目录按通道序,不按完成序', async () => {
    const { writeFileSync } = await import('node:fs');
    writeFileSync(
      process.env.TRANSCODE_CONFIG_PATH!,
      JSON.stringify({
        apiKeys: { glmc: 'k', deepseek: 'k' },
      }),
    );
    const { fetchSelectableModelsLive } = await import('./provider.js');
    const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const live = await fetchSelectableModelsLive(async (baseUrl) => {
      // deepseek(注册表序在前)慢回,glmc 秒回——输出仍须注册表通道序
      if (baseUrl.includes('deepseek')) await delay(60);
      return baseUrl.includes('bigmodel') ? ['glm-x'] : ['ds-x'];
    });
    const ids = live.map((m) => m.modelId);
    expect(ids.indexOf('deepseek:ds-x')).toBeLessThan(ids.indexOf('glmc:glm-x'));
  });

  test('#34 模型列表请求同时带 Bearer 与 x-api-key', async () => {
    const { authHeaders } = await import('./provider.js');
    const headers = authHeaders('sk-test');
    expect(headers.Authorization).toBe('Bearer sk-test');
    expect(headers['x-api-key']).toBe('sk-test');
    expect(authHeaders(undefined)).toEqual({});
  });
});

describe('清账轮审查修复', () => {
  test('#8b lookupApiKey 不读原型链', async () => {
    const { writeFileSync } = await import('node:fs');
    writeFileSync(
      process.env.TRANSCODE_CONFIG_PATH!,
      JSON.stringify({ apiKeys: { glmc: 'k' } }),
    );
    const names = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'OPENAI_API_KEY',
      'DEEPSEEK_API_KEY', 'GLM_API_KEY', 'MINIMAX_API_KEY', 'KIMI_API_KEY', 'TRANSCODE_API_KEY'];
    const saved: Record<string, string | undefined> = {};
    for (const n of names) { saved[n] = process.env[n]; delete process.env[n]; }
    try {
      const { lookupApiKey } = await import('./provider.js');
      expect(lookupApiKey('toString')).toBeUndefined();
      expect(lookupApiKey('hasOwnProperty')).toBeUndefined();
      expect(lookupApiKey('glmc')).toBe('k');
    } finally {
      for (const [n, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[n]; else process.env[n] = v;
      }
    }
  });
});
