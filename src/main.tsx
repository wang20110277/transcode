import { render, Box, Text } from 'ink';
import { useState } from 'react';
import { contextSuffix, envModelLabel, modelLabel, preferredModelId } from './provider/provider.js';
import { type CommandContext } from './commands.js';
import REPL from './screens/REPL.js';
import { BANNER_TITLE, bannerLines } from './screens/banner.js';
import { createKeyedStdin } from './tui/keyed-stdin.js';
import { onAutoUpdateMessage } from './upgrade.js';
import { VERSION } from './version.js';
const DEFAULT_MODEL: string = preferredModelId() ?? 'opus';

/** Startup banner data; printed once as the first Static entry (styled). */
function bannerData(modelId: string, cwd: string, envLabel?: string) {
  return {
    logo: bannerLines(BANNER_TITLE),
    model: `${envLabel ?? modelLabel(modelId)}${contextSuffix(modelId)}`,
    dir: cwd,
  };
}

function App() {
  const [modelId, setModelId] = useState<string>(DEFAULT_MODEL);
  const cwd = process.cwd();

  const ctx: CommandContext = {
    modelId,
    setModelId,
  };

  return (
    <Box flexDirection="column">
      {/* A saved model choice (from the models flow) wins over the env label */}

      <REPL
        banner={bannerData(modelId, cwd, preferredModelId() ? undefined : envModelLabel())} ctx={ctx} onUpdateNotice={onAutoUpdateMessage} />
    </Box>
  );
}

// KeyedStdin splits burst keystrokes into individual keys — Ink (5 and 8)
// treats a whole chunk as a single keypress, so pasted/burst input breaks
// otherwise. Required on every runtime.
render(<App />, { stdin: createKeyedStdin() });
