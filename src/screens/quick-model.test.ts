import { expect, test } from 'bun:test';
import React from 'react';
import { render } from 'ink-testing-library';
import { writeFileSync, rmSync, readFileSync } from 'node:fs';
import REPL from './REPL.js';

test('Ctrl+X directly cycles configured models only, preserving draft even on rapid presses', async () => {
  const path = `/tmp/transcode-quick-${process.pid}.json`;
  const old = process.env.TRANSCODE_CONFIG_PATH;
  process.env.TRANSCODE_CONFIG_PATH = path;
  const profiles = {
    first: { baseUrl: 'http://localhost:1', model: 'alpha' },
    second: { baseUrl: 'http://localhost:2', model: 'beta' },
  };
  const apiKeys = { deepseek: 'test-only' };
  writeFileSync(path, JSON.stringify({ profiles, apiKeys }));
  function App() {
    const [modelId, setModelId] = React.useState('first');
    return React.createElement(REPL, {
      ctx: { modelId, setModelId },
      banner: { logo: 'LOGO', model: 'startup', dir: '/tmp' },
    });
  }
  const ui = render(React.createElement(App));
  const frame = () => (ui.lastFrame() ?? '').replace(/\x1b\[[0-9;]*m/g, '');
  const press = async (...keys: string[]) => {
    for (const key of keys) ui.stdin.write(key);
    await new Promise(resolve => setTimeout(resolve, 50));
  };
  try {
    await press();
    await press(...'/help', '\r');
    await press(...'draft', '\x18');
    const latestHeader = () => frame().split('LOGO').at(-1)!.split('Dir:')[0]!;
    expect(latestHeader()).toContain('Model: second');
    expect(frame().split('LOGO').at(-1)).toContain('/help');
    expect(frame()).toContain('model: second · (ctrl+x to cycle)');
    expect(frame()).not.toContain('搜索:');
    await press('\x18');
    expect(frame()).toContain('Model: deepseek:deepseek-v4-pro');
    await press('\x18');
    expect(frame()).toContain('Model: first');
    await press('\x18', '\x18', '\x18', '\x18');
    expect(frame()).toContain('model: second · (ctrl+x to cycle)');
    expect(latestHeader()).toContain('Model: second');
    expect(frame()).toContain('draft▎');
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ profiles, apiKeys, configuredModels: ['deepseek:deepseek-v4-pro'], model: 'second' });
    writeFileSync(path, JSON.stringify({ profiles: { second: profiles.second }, apiKeys, configuredModels: ['deepseek:deepseek-flash'], model: 'second' }));
    await press('\x18');
    expect(frame()).toContain('Model: deepseek:deepseek-flash');
    await press('\x18');
    expect(frame()).toContain('model: second · (ctrl+x to cycle)');
  } finally {
    ui.unmount();
    rmSync(path, { force: true });
    if (old === undefined) delete process.env.TRANSCODE_CONFIG_PATH;
    else process.env.TRANSCODE_CONFIG_PATH = old;
  }
});
