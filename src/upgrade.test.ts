import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  acquireUpdateLock,
  autoUpdateDone,
  autoUpdateMessages,
  isDevInstall,
  npmCommandLine,
  npmSpawnSpec,
  planAutoUpdate,
  releaseUpdateLock,
  resetAutoUpdateMessages,
  resolveUpdateRegistry,
  startAutoUpdate,
  startNpm,
  tryAcquireUpdateLock,
} from './upgrade.js';
import { VERSION } from './version.js';

let configDir: string | undefined;
let lockDir: string | undefined;

function useTempConfig(raw: unknown): void {
  configDir = mkdtempSync(path.join(tmpdir(), 'transcode-autoupdate-test-'));
  process.env.TRANSCODE_CONFIG_PATH = path.join(configDir, 'config.json');
  writeFileSync(process.env.TRANSCODE_CONFIG_PATH, JSON.stringify({ autoUpdate: raw }));
}

function useTempLock(): string {
  lockDir = mkdtempSync(path.join(tmpdir(), 'transcode-lock-test-'));
  process.env.TRANSCODE_UPDATE_LOCK_PATH = path.join(lockDir, 'update.lock');
  return process.env.TRANSCODE_UPDATE_LOCK_PATH;
}

afterEach(() => {
  delete process.env.TRANSCODE_CONFIG_PATH;
  if (configDir) {
    rmSync(configDir, { recursive: true, force: true });
    configDir = undefined;
  }
  delete process.env.TRANSCODE_UPDATE_LOCK_PATH;
  if (lockDir) {
    rmSync(lockDir, { recursive: true, force: true });
    lockDir = undefined;
  }
});

describe('isDevInstall', () => {
  test('an entry under the npm root is a global install', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'transcode-root-test-'));
    try {
      mkdirSync(path.join(root, '@trans-ai'));
      const entry = path.join(root, '@trans-ai', 'trans-code.ts');
      writeFileSync(entry, '');
      expect(isDevInstall(entry, root)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('an entry outside the npm root (repo checkout / bun link) is a dev install', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'transcode-root-test-'));
    const outside = mkdtempSync(path.join(tmpdir(), 'transcode-dev-test-'));
    try {
      const entry = path.join(outside, 'trans-code.ts');
      writeFileSync(entry, '');
      expect(isDevInstall(entry, root)).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });
});

describe('npmSpawnSpec', () => {
  test('windows npm must go through npm.cmd with a shell', () => {
    // npm is a batch file on Windows and Node refuses to spawn .cmd
    // without a shell (CVE-2024-27980) — plain spawn('npm') is ENOENT.
    expect(npmSpawnSpec('win32')).toEqual({ command: 'npm.cmd', shell: true });
  });

  test('unix npm spawns directly, no shell wrapper', () => {
    expect(npmSpawnSpec('darwin')).toEqual({ command: 'npm', shell: false });
    expect(npmSpawnSpec('linux')).toEqual({ command: 'npm', shell: false });
  });
});

describe('npm through a shell', () => {
  test('the shell gets one command line, built from the arguments', () => {
    expect(
      npmCommandLine('npm.cmd', ['view', '@trans-ai/trans-code@latest', 'version', '--registry=https://registry.npmjs.org']),
    ).toBe('npm.cmd view @trans-ai/trans-code@latest version --registry=https://registry.npmjs.org');
  });

  test('nothing is started when an argument is not a bare word', () => {
    expect(startNpm(['i', '-g', '@trans-ai/trans-code@1.0.0 & calc'], ['ignore', 'pipe', 'pipe'], {
      command: 'npm.cmd',
      shell: true,
    })).toBeNull();
  });

  test('an argument the shell could take apart is refused, never escaped', () => {
    // Versions, tags, flags and URLs are bare words; everything here would
    // let the shell split, expand or chain the line.
    const hostile = [
      '1.0.0 & calc', '1.0.0 | more', '1.0.0; x', '1.0.0 beta', '1.0.0\tnext', '"1.0.0"', "1.0.0'",
      '$HOME', '`x`', '(x)', '^1.0.0', '%PATH%', 'a>b', 'a<b', 'a\nb', 'a\\b', '--flag=a b',
    ];
    for (const arg of hostile) {
      expect(npmCommandLine('npm.cmd', ['i', '-g', `@trans-ai/trans-code@${arg}`])).toBeNull();
    }
    // An empty argument is no word either. (Appended to the package name it
    // would read as a valid bare word, so it gets its own check.)
    expect(npmCommandLine('npm.cmd', ['i', '-g', ''])).toBeNull();
  });

  test('every argument npm is run with is a bare word, so the checks above refuse nothing in practice', () => {
    const registry = '--registry=https://registry.npmjs.org';
    for (const args of [
      ['root', '-g'],
      ['view', '@trans-ai/trans-code@latest', 'version', registry],
      ['i', '-g', '@trans-ai/trans-code@latest', registry],
      ['i', '-g', '@trans-ai/trans-code@0.12.13', registry],
      ['i', '-g', '@trans-ai/trans-code@1.0.0-beta.1', registry],
    ]) {
      expect(npmCommandLine('npm.cmd', args)).not.toBeNull();
    }
  });

  test(
    'running npm through a shell raises no deprecation on Node',
    async () => {
      // The warning is Node's (DEP0190: an args array with shell: true), and
      // the shipped CLI runs on Node — so build for Node and run it there,
      // on the path Windows takes but with the unix npm.
      const dir = mkdtempSync(path.join(tmpdir(), 'transcode-dep0190-test-'));
      try {
        const outfile = path.join(dir, 'upgrade.mjs');
        const built = await Bun.build({
          entrypoints: [path.join(import.meta.dir, 'upgrade.ts')],
          target: 'node',
          packages: 'bundle', // The temporary runner has no node_modules.
        });
        expect(built.success).toBe(true);
        expect(built.outputs).toHaveLength(1);
        // This Bun keeps the artifact in memory: write it out for Node to import.
        writeFileSync(outfile, await built.outputs[0]!.text());

        const runner = path.join(dir, 'runner.mjs');
        writeFileSync(
          runner,
          [
            `import { startNpm } from ${JSON.stringify(outfile)};`,
            "const child = startNpm(['--version'], ['ignore', 'pipe', 'pipe'], { command: 'npm', shell: true });",
            "if (!child) { console.error('REFUSED'); process.exit(3); }",
            "let out = '';",
            "child.stdout.on('data', (d) => { out += d; });",
            "child.on('error', (e) => { console.error(String(e)); process.exit(2); });",
            "child.on('close', (code) => { process.stdout.write(out); process.exit(code ?? 1); });",
            '',
          ].join('\n'),
        );

        const { spawnSync } = await import('node:child_process');
        // Strip bun-test-injected vars: a child `node <file>` need not see them.
        const cleanEnv: Record<string, string> = {};
        for (const [key, value] of Object.entries(process.env)) {
          if (value !== undefined && !key.startsWith('BUN_')) cleanEnv[key] = value;
        }
        const result = spawnSync('node', [runner], { timeout: 20_000, encoding: 'utf8', env: cleanEnv });
        if (result.error) throw new Error(`node could not be started: ${result.error.message}`);

        expect(result.stderr).not.toContain('DEP0190');
        expect(`status=${result.status}\n${result.stderr.slice(0, 300)}`).toBe('status=0\n');
        expect(result.stdout.trim()).toMatch(/^\d+\.\d+\.\d+/);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
    30_000,
  );
});

describe('auto-update messages / startAutoUpdate', () => {
  test('no messages before startAutoUpdate runs', () => {
    resetAutoUpdateMessages();
    expect(autoUpdateMessages()).toEqual([]);
  });

  test('a disabled config stays silent without touching npm or lastCheck', async () => {
    resetAutoUpdateMessages();
    useTempConfig(false);
    startAutoUpdate();
    await autoUpdateDone();
    expect(autoUpdateMessages()).toEqual([]);
    // lastCheck must not be written for a disabled updater.
    const saved = JSON.parse(
      await Bun.file(process.env.TRANSCODE_CONFIG_PATH!).text(),
    );
    expect(saved.autoUpdate).toBe(false);
  });
});

const HOUR = 3_600_000;
const NOW = 1_700_000_000_000;

function defaults(overrides: Partial<Parameters<typeof planAutoUpdate>[0]> = {}) {
  return {
    current: '0.4.0',
    latest: '0.5.0',
    target: 'latest',
    enabled: true,
    lastCheck: 0,
    now: NOW,
    ...overrides,
  };
}

describe('planAutoUpdate', () => {
  test('envSkip wins over everything, including disabled', () => {
    const plan = planAutoUpdate(defaults({ envSkip: true, enabled: false, lastCheck: NOW }));
    expect(plan).toEqual({ action: 'skip', reason: 'env-skip' });
  });

  test('disabled skips regardless of throttle state', () => {
    expect(planAutoUpdate(defaults({ enabled: false }))).toEqual({
      action: 'skip',
      reason: 'disabled',
    });
  });

  test('default: checks on every launch, even right after a check', () => {
    // 2026-12-01: four releases landed inside one 24h window and every launch
    // skipped the check by throttle. Default interval is now 0 (check per
    // launch); a throttle window is opt-in via TRANSCODE_UPDATE_INTERVAL_HOURS.
    expect(
      planAutoUpdate(defaults({ lastCheck: NOW })),
    ).toEqual({ action: 'install', spec: '@trans-ai/trans-code@0.5.0', from: '0.4.0', to: '0.5.0' });
  });

  test('throttled while the interval has not fully elapsed (even by 1ms)', () => {
    expect(
      planAutoUpdate(defaults({ lastCheck: NOW - 24 * HOUR + 1, intervalHours: 24 })),
    ).toEqual({ action: 'skip', reason: 'throttled' });
  });

  test('the boundary elapses exactly at now - lastCheck === interval', () => {
    const plan = planAutoUpdate(defaults({ lastCheck: NOW - 24 * HOUR, intervalHours: 24 }));
    expect(plan).toEqual({ action: 'install', spec: '@trans-ai/trans-code@0.5.0', from: '0.4.0', to: '0.5.0' });
  });

  test('intervalHours overrides the default 24h window', () => {
    expect(
      planAutoUpdate(defaults({ lastCheck: NOW - 2 * HOUR, intervalHours: 1 })),
    ).toEqual({ action: 'install', spec: '@trans-ai/trans-code@0.5.0', from: '0.4.0', to: '0.5.0' });
  });

  test('latest mode: unreachable registry skips silently (unknown-latest)', () => {
    expect(planAutoUpdate(defaults({ latest: null }))).toEqual({
      action: 'skip',
      reason: 'unknown-latest',
    });
  });

  test('latest mode: already current skips (up-to-date)', () => {
    expect(planAutoUpdate(defaults({ latest: '0.4.0' }))).toEqual({
      action: 'skip',
      reason: 'up-to-date',
    });
  });

  test('latest never downgrades when the registry lags behind', () => {
    expect(planAutoUpdate(defaults({ current: '0.48.2', latest: '0.48.1' }))).toEqual({ action: 'skip', reason: 'up-to-date' });
    expect(planAutoUpdate(defaults({ current: '0.48.9', latest: '0.48.10' })).action).toBe('install');
    expect(planAutoUpdate(defaults({ current: '0.48.2', latest: '0.48.2-rc.1' })).action).toBe('skip');
  });

  test('latest mode: newer version installs the full package spec', () => {
    expect(planAutoUpdate(defaults({ latest: '0.5.0' }))).toEqual({
      action: 'install',
      spec: '@trans-ai/trans-code@0.5.0',
      from: '0.4.0',
      to: '0.5.0',
    });
  });

  test('pinned mode: same version skips even when the registry moved on', () => {
    expect(planAutoUpdate(defaults({ target: '0.4.0', latest: '0.9.0' }))).toEqual({
      action: 'skip',
      reason: 'up-to-date',
    });
  });

  test('pinned mode: a different version installs the pin, downgrades included', () => {
    expect(planAutoUpdate(defaults({ target: '0.3.0', latest: '0.9.0' }))).toEqual({
      action: 'install',
      spec: '@trans-ai/trans-code@0.3.0',
      from: '0.4.0',
      to: '0.3.0',
    });
  });
});

describe('background update silence (spawned-runner E2E)', () => {
  /**
   * Spawns a runner that calls startAutoUpdate() against a fake npm whose
   * non-`root` calls fail on stderr after a 5s sleep (degraded network).
   * `holdMs` keeps the runner alive that long, simulating a REPL session.
   * Returns the child's exit status and captured stderr.
   */
  async function runAgainstSlowFailingNpm(holdMs: number) {
    const dir = mkdtempSync(path.join(tmpdir(), 'transcode-silence-test-'));
    try {
      const bin = path.join(dir, 'bin');
      mkdirSync(bin);
      writeFileSync(
        path.join(bin, 'npm'),
        [
          '#!/bin/sh',
          // A root that contains every path lets the dev-install guard pass.
          'if [ "$1" = "root" ]; then echo "/"; exit 0; fi',
          'sleep 5',
          'echo "npm error fake-network-boom" >&2',
          'exit 1',
        ].join('\n'),
      );
      const { chmodSync } = await import('node:fs');
      chmodSync(path.join(bin, 'npm'), 0o755);

      const configPath = path.join(dir, 'config.json');
      writeFileSync(configPath, JSON.stringify({ autoUpdate: { lastCheck: 0 } }));

      const runner = path.join(dir, 'runner.ts');
      writeFileSync(
        runner,
        `import { startAutoUpdate } from ${JSON.stringify(path.join(import.meta.dir, 'upgrade.ts'))};\n` +
          'startAutoUpdate();\n' +
          `setTimeout(() => {}, ${holdMs});\n`,
      );

      const { spawnSync } = await import('node:child_process');
      // Strip bun-test-injected vars: a child `bun <file>` with BUN_TEST_*
      // set misbehaves. Keep the ambient PATH/HOME only.
      const cleanEnv: Record<string, string> = {};
      for (const [key, value] of Object.entries(process.env)) {
        if (value !== undefined && !key.startsWith('BUN_')) cleanEnv[key] = value;
      }
      const result = spawnSync(process.execPath, [runner], {
        timeout: 9000,
        encoding: 'utf8',
        env: {
          ...cleanEnv,
          PATH: `${bin}:${process.env.PATH}`,
          TRANSCODE_CONFIG_PATH: configPath,
        },
      });
      return {
        status: result.status,
        signal: result.signal,
        stderr: result.stderr ?? '',
      };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  test(
    'quitting right after startup must not hang on a slow npm',
    async () => {
      const { status, signal, stderr } = await runAgainstSlowFailingNpm(0);
      expect(
        `status=${status} signal=${signal}\n${stderr.slice(0, 300)}`,
      ).toBe('status=0 signal=null\n');
    },
    15_000,
  );

  test(
    'npm failure text must never reach the terminal (silent failure)',
    async () => {
      // Stay alive past the fake npm's 5s sleep so the failure would land
      // if stderr were inherited.
      const { status, stderr } = await runAgainstSlowFailingNpm(6500);
      expect(status).toBe(0);
      expect(stderr).not.toContain('fake-network-boom');
    },
    15_000,
  );
});

describe('resolveUpdateRegistry', () => {
  const NEXUS = 'http://nexus.internal:8081/repository/npm-group';

  test('env wins over config; config applies when env unset; official when neither', () => {
    expect(resolveUpdateRegistry(NEXUS, 'http://cfg:1')).toEqual({
      ok: true,
      registry: NEXUS,
      origin: 'env',
    });
    expect(resolveUpdateRegistry(undefined, NEXUS)).toEqual({
      ok: true,
      registry: NEXUS,
      origin: 'config',
    });
    expect(resolveUpdateRegistry(undefined, undefined)).toEqual({
      ok: true,
      registry: 'https://registry.npmjs.org',
      origin: 'official',
    });
  });

  test('an empty or whitespace-only env var counts as unset and falls to config', () => {
    expect(resolveUpdateRegistry('', NEXUS)).toEqual({ ok: true, registry: NEXUS, origin: 'config' });
    expect(resolveUpdateRegistry('   ', NEXUS)).toEqual({ ok: true, registry: NEXUS, origin: 'config' });
  });

  test('an invalid env value fails loudly instead of falling back to config', () => {
    expect(resolveUpdateRegistry('bad value', NEXUS)).toEqual({
      ok: false,
      origin: 'env',
      value: 'bad value',
    });
  });

  test('an invalid config value with no env fails loudly', () => {
    expect(resolveUpdateRegistry(undefined, 'x?y=1&z')).toEqual({
      ok: false,
      origin: 'config',
      value: 'x?y=1&z',
    });
  });

  test('typical registry URLs pass the bare-word boundary', () => {
    expect(resolveUpdateRegistry('https://nexus.internal:8081/repository/npm-group', undefined)).toEqual({
      ok: true,
      registry: 'https://nexus.internal:8081/repository/npm-group',
      origin: 'env',
    });
    expect(resolveUpdateRegistry('http://127.0.0.1:1', undefined).ok).toBe(true);
  });
});

describe('update registry wiring (spawned-runner E2E)', () => {
  const NEXUS = 'http://nexus.internal:8081/repository/npm-group';

  /**
   * Drives startAutoUpdate()/runUpgrade() in a spawned runner against a
   * PATH-shimmed fake npm that logs its argv. The upgrade module closure
   * (upgrade/config/version — no local imports beyond these) is copied to
   * <root>/lib/ so the dev-install prefix check, the fake `npm root -g`,
   * and the fake install tree all stay inside the temp dir.
   */
  async function runRegistryScenario(opts: {
    mode: 'auto' | 'cli';
    registryConfig?: string;
    registryEnv?: string;
    viewVersion?: string;
    installVersion?: string;
  }) {
    const dir = mkdtempSync(path.join(tmpdir(), 'transcode-registry-test-'));
    try {
      const rootDir = path.join(dir, 'npm-root');
      const libDir = path.join(rootDir, 'lib');
      mkdirSync(libDir, { recursive: true });
      for (const file of ['upgrade.ts', 'config.ts', 'version.ts']) {
        writeFileSync(path.join(libDir, file), readFileSync(path.join(import.meta.dir, file), 'utf8'));
      }

      const argvLog = path.join(dir, 'argv.log');
      const viewVersion = opts.viewVersion ?? '0.0.0';
      const installVersion = opts.installVersion ?? '0.0.0';
      const pkgDir = path.join(rootDir, '@trans-ai', 'trans-code');
      const bin = path.join(dir, 'bin');
      mkdirSync(bin);
      writeFileSync(
        path.join(bin, 'npm'),
        [
          '#!/bin/sh',
          `echo "$@" >> ${JSON.stringify(argvLog)}`,
          'case "$1" in',
          `  root) echo ${JSON.stringify(rootDir)}; exit 0;;`,
          `  view) echo ${JSON.stringify(viewVersion)}; exit 0;;`,
          '  i)',
          `    mkdir -p ${JSON.stringify(path.join(pkgDir, 'dist'))}`,
          `    printf '{"version":"%s"}' ${JSON.stringify(installVersion)} > ${JSON.stringify(path.join(pkgDir, 'package.json'))}`,
          `    touch ${JSON.stringify(path.join(pkgDir, 'dist', 'cli.js'))}`,
          '    exit 0;;',
          'esac',
          'exit 1',
        ].join('\n'),
      );
      const { chmodSync } = await import('node:fs');
      chmodSync(path.join(bin, 'npm'), 0o755);

      const configPath = path.join(dir, 'config.json');
      const autoUpdate: Record<string, unknown> = { lastCheck: 0 };
      if (opts.registryConfig !== undefined) autoUpdate.registry = opts.registryConfig;
      writeFileSync(configPath, JSON.stringify({ autoUpdate }));

      const runner = path.join(libDir, 'runner.ts');
      writeFileSync(
        runner,
        opts.mode === 'auto'
          ? `import { startAutoUpdate, autoUpdateDone, autoUpdateMessages } from ${JSON.stringify(path.join(libDir, 'upgrade.ts'))};\n` +
              'import { readFileSync } from "node:fs";\n' +
              'startAutoUpdate();\n' +
              'await autoUpdateDone();\n' +
              'const cfg = JSON.parse(readFileSync(process.env.TRANSCODE_CONFIG_PATH!, "utf8"));\n' +
              'console.log("REPORT:" + JSON.stringify({ messages: autoUpdateMessages(), lastCheck: cfg.autoUpdate?.lastCheck ?? 0 }));\n'
          : `import { runUpgrade } from ${JSON.stringify(path.join(libDir, 'upgrade.ts'))};\n` +
              'await runUpgrade();\n' +
              'console.log("EXIT:" + (process.exitCode ?? 0));\n',
      );

      const { spawnSync } = await import('node:child_process');
      const cleanEnv: Record<string, string> = {};
      for (const [key, value] of Object.entries(process.env)) {
        if (value !== undefined && !key.startsWith('BUN_')) cleanEnv[key] = value;
      }
      const result = spawnSync(process.execPath, [runner], {
        timeout: 30_000,
        encoding: 'utf8',
        env: {
          ...cleanEnv,
          PATH: `${bin}:${process.env.PATH}`,
          TRANSCODE_CONFIG_PATH: configPath,
          TRANSCODE_UPDATE_LOCK_PATH: path.join(dir, 'update.lock'),
          ...(opts.registryEnv !== undefined ? { TRANSCODE_NPM_REGISTRY: opts.registryEnv } : {}),
        },
      });
      const argvLines = existsSync(argvLog) ? readFileSync(argvLog, 'utf8').trim().split('\n').filter(Boolean) : [];
      const reportLine = (result.stdout ?? '').split('\n').find(l => l.startsWith('REPORT:'));
      return {
        status: result.status,
        stderr: result.stderr ?? '',
        stdout: result.stdout ?? '',
        argvExists: existsSync(argvLog),
        argvLines,
        report: reportLine ? JSON.parse(reportLine.slice('REPORT:'.length)) : undefined,
      };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  test('a configured registry serves the version check (up-to-date)', async () => {
    const r = await runRegistryScenario({ mode: 'auto', registryConfig: NEXUS, viewVersion: VERSION });
    expect(r.status).toBe(0);
    const view = r.argvLines.find(l => l.startsWith('view '));
    expect(view).toContain(`--registry=${NEXUS}`);
    expect(r.argvLines.some(l => l.startsWith('i '))).toBe(false);
    expect(r.report.messages).toEqual([]);
    expect(r.report.lastCheck).toBeGreaterThan(0);
  }, 40_000);

  test('no registry configuration keeps the official registry (regression)', async () => {
    const r = await runRegistryScenario({ mode: 'auto', viewVersion: VERSION });
    expect(r.status).toBe(0);
    const view = r.argvLines.find(l => l.startsWith('view '));
    expect(view).toContain('--registry=https://registry.npmjs.org');
    expect(r.report.lastCheck).toBeGreaterThan(0);
  }, 40_000);

  test('an invalid config registry stops the background updater loudly with zero npm spawns', async () => {
    const r = await runRegistryScenario({ mode: 'auto', registryConfig: 'bad value', viewVersion: '9.9.9' });
    expect(r.status).toBe(0);
    expect(r.report.messages).toContain('⟳ 自动更新未执行：更新源配置无效（autoUpdate.registry: "bad value"）');
    expect(r.argvExists).toBe(false);
    expect(r.report.lastCheck).toBe(0);
  }, 40_000);

  test('runUpgrade refuses an invalid registry before any npm call', async () => {
    const r = await runRegistryScenario({ mode: 'cli', registryConfig: 'bad value' });
    expect(r.stderr).toContain('[transcode] invalid update registry (autoUpdate.registry): "bad value"');
    expect(r.stdout).toContain('EXIT:1');
    expect(r.argvExists).toBe(false);
  }, 40_000);

  test('a mirror serving a stale tarball fails the background update honestly', async () => {
    const r = await runRegistryScenario({
      mode: 'auto',
      registryConfig: NEXUS,
      viewVersion: '9.9.9',
      installVersion: '0.23.6',
    });
    expect(r.status).toBe(0);
    const messages = r.report.messages.join('\n');
    expect(messages).toContain('⟳ 自动更新 v9.9.9 未完成：更新源装到的是 v0.23.6（源可能未同步），下次启动会自动重试');
    expect(messages).not.toContain('已自动更新');
    expect(r.report.lastCheck).toBe(0);
    const installLines = r.argvLines.filter(l => l.startsWith('i '));
    expect(installLines).toHaveLength(1);
    expect(installLines[0]).toContain(`--registry=${NEXUS}`);
  }, 40_000);

  test('#70 env 覆盖 config:view argv 带 env 值且压过 config', async () => {
    const r = await runRegistryScenario({
      mode: 'auto',
      registryConfig: 'http://nexus.internal:8081/repository/npm-group',
      registryEnv: 'http://env-override:1',
      viewVersion: VERSION,
    });
    expect(r.status).toBe(0);
    const view = r.argvLines.find(l => l.startsWith('view '));
    expect(view).toContain('--registry=http://env-override:1');
    expect(view).not.toContain('nexus.internal');
  }, 40_000);

  test('#71 非法 env 的消息点名 TRANSCODE_NPM_REGISTRY', async () => {
    const r = await runRegistryScenario({ mode: 'auto', registryEnv: 'bad env value', viewVersion: '9.9.9' });
    expect(r.status).toBe(0);
    expect(r.report.messages).toContain('⟳ 自动更新未执行：更新源配置无效（TRANSCODE_NPM_REGISTRY: "bad env value"）');
    expect(r.argvExists).toBe(false);
  }, 40_000);

  test('#84 纯空白 registry 值在非法消息中带引号可见(冒号后不空无一物)', async () => {
    const r = await runRegistryScenario({ mode: 'auto', registryConfig: ' ', viewVersion: '9.9.9' });
    expect(r.status).toBe(0);
    expect(r.report.messages).toContain('⟳ 自动更新未执行：更新源配置无效（autoUpdate.registry: " "）');
    expect(r.argvExists).toBe(false);
    expect(r.report.lastCheck).toBe(0); // 与 #69 兄弟用例同钉:失败路径不落节流时间戳
  }, 40_000);

  test('a mirror serving a stale tarball fails runUpgrade with exit 1', async () => {
    const r = await runRegistryScenario({
      mode: 'cli',
      registryConfig: NEXUS,
      viewVersion: '9.9.9',
      installVersion: '0.23.6',
    });
    expect(r.stderr).toContain('[transcode] the update registry served v0.23.6, expected v9.9.9');
    expect(r.stdout).toContain('EXIT:1');
    expect(r.stdout).not.toContain('Upgraded to');
  }, 40_000);
});

describe('update lock', () => {
  test('busy while held, free after release', () => {
    useTempLock();
    expect(tryAcquireUpdateLock()).toBe(true);
    expect(existsSync(process.env.TRANSCODE_UPDATE_LOCK_PATH!)).toBe(true);
    // A second taker — same process or another — must see it busy.
    expect(tryAcquireUpdateLock()).toBe(false);
    releaseUpdateLock();
    expect(tryAcquireUpdateLock()).toBe(true);
    releaseUpdateLock();
  });

  test('a lock left by a dead process is broken and reacquired', () => {
    useTempLock();
    // pid 999999999 is not a live process on any CI host.
    writeFileSync(
      process.env.TRANSCODE_UPDATE_LOCK_PATH!,
      JSON.stringify({ pid: 999999999, startedAt: Date.now() }),
    );
    expect(tryAcquireUpdateLock()).toBe(true);
    releaseUpdateLock();
  });

  test('acquireUpdateLock times out while a live holder keeps the lock', async () => {
    useTempLock();
    // Our own pid is by definition alive, so it must never be stale-broken.
    writeFileSync(
      process.env.TRANSCODE_UPDATE_LOCK_PATH!,
      JSON.stringify({ pid: process.pid, startedAt: Date.now() }),
    );
    const started = Date.now();
    let waited = 0;
    await expect(
      acquireUpdateLock({ waitMs: 250, pollMs: 50, onWait: () => { waited += 1; } }),
    ).resolves.toBe(false);
    expect(Date.now() - started).toBeGreaterThanOrEqual(250);
    expect(waited).toBeGreaterThan(0);
  });

  test('acquireUpdateLock takes over once the holder releases', async () => {
    useTempLock();
    const lockPath = process.env.TRANSCODE_UPDATE_LOCK_PATH!;
    writeFileSync(lockPath, JSON.stringify({ pid: process.pid, startedAt: Date.now() }));
    // A "foreign" holder that releases 150ms in.
    const timer = setTimeout(() => rmSync(lockPath), 150);
    try {
      await expect(
        acquireUpdateLock({ waitMs: 5_000, pollMs: 50 }),
      ).resolves.toBe(true);
    } finally {
      clearTimeout(timer);
      releaseUpdateLock();
    }
  });
});

/**
 * Spawns a runner (bun) against a fake npm that logs every invocation to a
 * file. The runner script lives INSIDE the fake npm root, so the
 * dev-install guard passes and installs are attempted. TRANSCODE_CONFIG_PATH
 * and TRANSCODE_UPDATE_LOCK_PATH point into the temp dir, keeping the
 * child fully hermetic.
 */
async function spawnUpgradeRunner(opts: {
  npmLines: string[];
  runnerLines: string[];
}): Promise<{
  status: number | null;
  stdout: string;
  stderr: string;
  npmLog: string;
  configJson: string;
}> {
  const dir = mkdtempSync(path.join(tmpdir(), 'transcode-upgrade-e2e-'));
  try {
    const bin = path.join(dir, 'bin');
    mkdirSync(bin);
    const npmLog = path.join(dir, 'npm.log');
    writeFileSync(
      path.join(bin, 'npm'),
      ['#!/bin/sh', `echo "$*" >> ${JSON.stringify(npmLog)}`, ...opts.npmLines, 'exit 0'].join('\n'),
    );
    const { chmodSync } = await import('node:fs');
    chmodSync(path.join(bin, 'npm'), 0o755);

    // The runner must run code that LIVES under the fake npm root, or the
    // dev-install guard bails before installing. Bundle the module (its
    // graph is node builtins + config + version only) into the fake root.
    const fakeRoot = path.join(dir, 'fake-root');
    mkdirSync(fakeRoot);
    const configPath = path.join(dir, 'config.json');
    writeFileSync(configPath, JSON.stringify({ autoUpdate: { lastCheck: 0 } }));
    const { spawnSync } = await import('node:child_process');
    const build = spawnSync(process.execPath, [
      'build', path.join(import.meta.dir, 'upgrade.ts'),
      '--target=bun', '--outdir', path.join(fakeRoot, 'dist'),
    ], { encoding: 'utf8' });
    if (build.status !== 0) throw new Error(`bun build failed: ${build.stderr}`);

    const runner = path.join(fakeRoot, 'runner.ts');
    writeFileSync(
      runner,
      `import { startAutoUpdate, autoUpdateDone, autoUpdateMessages, runUpgrade } from './dist/upgrade.js';\n` +
        opts.runnerLines.join('\n') + '\n',
    );
    const cleanEnv: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (value !== undefined && !key.startsWith('BUN_')) cleanEnv[key] = value;
    }
    const result = spawnSync(process.execPath, [runner], {
      timeout: 20_000,
      encoding: 'utf8',
      env: {
        ...cleanEnv,
        PATH: `${bin}:${process.env.PATH}`,
        TRANSCODE_CONFIG_PATH: configPath,
        TRANSCODE_UPDATE_LOCK_PATH: path.join(dir, 'update.lock'),
        FAKE_ROOT: fakeRoot,
        NPM_LOG: npmLog,
      },
    });
    return {
      status: result.status,
      stdout: result.stdout ?? '',
      stderr: result.stderr ?? '',
      npmLog: existsSync(npmLog) ? readFileSync(npmLog, 'utf8') : '',
      // Read before the finally below deletes the temp dir.
      configJson: existsSync(configPath) ? readFileSync(configPath, 'utf8') : '',
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Fake npm behavior shared by the repair scenarios: the first `i -g` exits 0
 * having written nothing (the gutted-tree failure mode), the second writes a
 * healthy install. With broken=true it never writes. */
function repairNpmLines(broken: boolean): string[] {
  return [
    'if [ "$1" = "root" ]; then echo "$FAKE_ROOT"; fi',
    'if [ "$1" = "view" ]; then echo "99.0.0"; fi',
    'if [ "$1" = "i" ]; then',
    // `:` keeps the branch non-empty — a bare then/fi is a shell syntax
    // error that would kill the whole fake npm script.
    ...(broken
      ? [':']
      : [
          'if [ -f "$FAKE_ROOT/.done" ]; then',
          '  mkdir -p "$FAKE_ROOT/@trans-ai/trans-code/dist"',
          '  printf \'{"version":"99.0.0"}\' > "$FAKE_ROOT/@trans-ai/trans-code/package.json"',
          '  printf \'#!/usr/bin/env node\\n\' > "$FAKE_ROOT/@trans-ai/trans-code/dist/cli.js"',
          'else',
          '  touch "$FAKE_ROOT/.done"',
          'fi',
        ]),
    'fi',
  ];
}

describe('background auto-update serialization (spawned-runner E2E)', () => {
  test(
    'a held lock means no npm install is spawned and nothing is reported',
    async () => {
      const { status, stdout, npmLog } = await spawnUpgradeRunner({
        npmLines: [
          'if [ "$1" = "root" ]; then echo "$FAKE_ROOT"; fi',
          'if [ "$1" = "view" ]; then echo "99.0.0"; fi',
        ],
        runnerLines: [
          "import { writeFileSync } from 'node:fs';",
          // The REPL's background updater holds the lock: same pid = alive.
          "writeFileSync(process.env.TRANSCODE_UPDATE_LOCK_PATH!, JSON.stringify({ pid: process.pid, startedAt: Date.now() }));",
          'startAutoUpdate();',
          'await autoUpdateDone();',
          "console.log('MSG:' + JSON.stringify(autoUpdateMessages()));",
        ],
      });
      expect(status).toBe(0);
      // The check commands ran, but no install must ever be spawned.
      expect(npmLog).toContain('view @trans-ai/trans-code@latest version');
      expect(npmLog).not.toContain('i -g');
      expect(stdout).toContain('MSG:[]');
    },
    25_000,
  );

  test(
    'npm exit 0 with a gutted tree: one repair install, then a success message',
    async () => {
      const { status, stdout, npmLog } = await spawnUpgradeRunner({
        npmLines: repairNpmLines(false),
        runnerLines: [
          'startAutoUpdate();',
          'await autoUpdateDone();',
          "console.log('MSG:' + JSON.stringify(autoUpdateMessages()));",
        ],
      });
      expect(status).toBe(0);
      const installs = npmLog.split('\n').filter(line => line.includes('i -g'));
      expect(installs).toHaveLength(2);
      expect(stdout).toContain('后台更新');
      expect(stdout).toContain('已自动更新');
    },
    25_000,
  );

  test(
    'unverifiable after the repair attempt: silent for the background path',
    async () => {
      const { status, stdout, npmLog, configJson } = await spawnUpgradeRunner({
        npmLines: repairNpmLines(true),
        runnerLines: [
          'startAutoUpdate();',
          'await autoUpdateDone();',
          "console.log('MSG:' + JSON.stringify(autoUpdateMessages()));",
        ],
      });
      expect(status).toBe(0);
      const installs = npmLog.split('\n').filter(line => line.includes('i -g'));
      expect(installs).toHaveLength(2);
      // No "installed" claim — and the next startup retries (no lastCheck).
      expect(stdout).not.toContain('已自动更新');
      expect(JSON.parse(configJson).autoUpdate.lastCheck).toBe(0);
    },
    25_000,
  );
});

describe('interactive runUpgrade (spawned-runner E2E)', () => {
  test(
    'a gutted first install is repaired, and the honest version is reported',
    async () => {
      const { status, stdout, npmLog } = await spawnUpgradeRunner({
        npmLines: repairNpmLines(false),
        runnerLines: [
          'await runUpgrade();',
          "console.log('EXIT:' + (process.exitCode ?? 0));",
        ],
      });
      expect(status).toBe(0);
      const installs = npmLog.split('\n').filter(line => line.includes('i -g'));
      expect(installs).toHaveLength(2);
      expect(stdout).toContain('Upgraded to v99.0.0');
      expect(stdout).toContain('EXIT:0');
    },
    25_000,
  );

  test(
    'unverifiable after the repair attempt: exit 1 with a manual hint',
    async () => {
      const { status, stdout, stderr, npmLog } = await spawnUpgradeRunner({
        npmLines: repairNpmLines(true),
        runnerLines: [
          'await runUpgrade();',
          "console.log('EXIT:' + (process.exitCode ?? 0));",
        ],
      });
      expect(status).toBe(1);
      const installs = npmLog.split('\n').filter(line => line.includes('i -g'));
      expect(installs).toHaveLength(2);
      expect(stdout).toContain('EXIT:1');
      expect(stderr + stdout).toContain('npm i -g @trans-ai/trans-code');
    },
    25_000,
  );
});

describe('清账 #69/#70/#71', () => {
  test('#69 纯空白 config registry 响亮失败,不静默回落官方源', () => {
    expect(resolveUpdateRegistry(undefined, ' ')).toEqual({ ok: false, origin: 'config', value: ' ' });
    expect(resolveUpdateRegistry(undefined, ' \t ')).toEqual({ ok: false, origin: 'config', value: ' \t ' });
    // env 侧空白=未设置的原语义不变
    expect(resolveUpdateRegistry(' ', 'http://cfg:1')).toEqual({ ok: true, registry: 'http://cfg:1', origin: 'config' });
  });
});
