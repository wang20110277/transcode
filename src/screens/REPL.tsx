import { Box, Static, Text, useInput, useApp, useStdin, useStdout } from 'ink';
import { useState, useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import path from 'node:path';
import {
  executeCommand,
  findCommand,
  getCommands,
  resolveCustomCommand,
  resolveSkillCommand,
  type CommandContext,
} from '../commands.js';
import { expandSkill } from '../skills/skills.js';
import { removeSkillDir, syncCompatSkills } from '../skills/skills.js';
import { TurnSnapshot, applyUndo } from '../snapshots/engine.js';
import { gcSnapshots, latestTurnNo } from '../snapshots/store.js';
import {
  canDeleteSkill,
  detailLines,
  SKILLS_PAGE_SIZE,
} from './skills-picker.js';
// Paged navigation (moved to list-window — shared with the /cd, @ popups).
import {
  flipPage,
  moveCursor,
  pageSlice,
  PICKER_PAGE_SIZE,
  type PickerState,
} from './list-window.js';
import {
  backspaceAtCursor,
  deleteForwardAtCursor,
  insertAtCursor,
  killToEnd,
  killToStart,
  killWordBack,
  queuePreview,
  shiftCursor,
  type InputSnapshot,
} from './input-edit.js';
import { applyPaste, expandPasteTokens, truncateEchoDisplay } from './paste-token.js';
import {
  getAvailableModels,
  configuredModelIds,
  createModel,
  getRouting,
  setPreferredModel,
  registerApiKey,
  lookupApiKey,
  channelConfiguredKey,
  endpointUrl,
  saveCustomProfile,
  listEndpointModels,
  resolveGatewayBaseUrl,
  resolveModel,
  isCustomModelSpec,
  listCustomGateways,
  customProfileName,
  modelLabel,
  contextSuffix,
  vendorModelSpec,
  vendorModels,
  verifyModel,
  switchNote,
  deleteCustomGateway,
  deletedGatewayNote,
  type CustomGatewayEntry,
  type ModelId,
} from '../provider/provider.js';
import { CONTEXT_BUDGET_CHOICES, loadConfig, normalizeAutoCompact, normalizeNotifications, resolveExploreStallThreshold, writeContextTokens } from '../config.js';
import { notifyBgExit, notifyPermissionWait, notifyTurnEnd, runStopKind } from '../notify.js';
import { speakPermissionWait, speakTurnDone, speakTurnError } from '../speech.js';
import {
  checkWebSearch,
  normalizeWebSearchConfig,
  saveWebSearchConfig,
  webSearchConfigWarning,
  type WebSearchConfig,
} from '../provider/web-search.js';
import { VERSION } from '../version.js';
import { runAgentLoop, type PermissionRequest } from '../agent/loop.js';
import { lastCwdPath } from '../agent/memory.js';
import { withPlanMode } from '../agent/system-prompt.js';
import { AGENT_TOOL_NAMES, AGENT_TOOLS, createToolSession } from '../agent/tools/index.js';
import { createReplBgExitHandler } from '../agent/tools/monitor.js';
import { getPermissionMode, nextPermissionMode, setPermissionMode, subscribePermissionMode, type PermissionMode } from '../agent/permission.js';
import { getRemoteManager } from '../remote/manager.js';
import { listRemotes } from '../remote/config.js';
import { keyPathMenu, loadKeyNames, remoteCompletion } from './remote-completion.js';
import { loadMcpSources, mergeMcpSources } from '../mcp/config.js';
import { McpManager, setMcpManager } from '../mcp/manager.js';
import { invalidRulesWarning, loadPermissionRules, rememberAlways } from '../agent/permission-rules.js';
import {
  buildSessionRecord,
  generateTitle,
  generateTurnSummary,
  listSessions,
  newSessionId,
  saveSession,
  searchSessions,
  type SessionRecord,
} from '../sessions/store.js';
import { foldRecord, permissionObject, usageTotals, writeStatsFile, type SessionEvent } from '../sessions/stats.js';
import { listProjectSessions, resolveResumeTarget, seedTodosFromMessages, splitResumeArgs } from '../sessions/resume.js';
import { DEFAULT_KEEP_TURNS, compressSession, estimateTokens, parseKeepCount, resolveContextTokens, shouldAutoCompact, transcriptEntries, splitTurns } from '../sessions/compact.js';
import { walkFiles } from '../agent/tools/fs-utils.js';
import { applyCompletion, filterFiles, mentionQuery } from './file-completion.js';
import { applyDirCompletion, cdArgQuery, filterDirNames, loadRemoteSubdirs, loadSubdirs } from './dir-completion.js';
import { applyModeCompletion, filterModeNames, modeArgQuery } from './mode-completion.js';
import {
  applySlashCompletion,
  filterSlashCommands,
  type SlashCommand,
  slashQuery,
} from './slash-completion.js';
import { resolveSubmitInput } from './submit.js';
import { splitCommandArgs } from './arg-split.js';
import { submitSearchApiKey } from './search-setup.js';
import {
  reduceQueue,
  shouldResumeQueue,
  slashCountedForRequeue,
  type QueueAction,
  type QueueItem,
} from './input-queue.js';
import { createStreamThrottler } from './stream-throttle.js';
import { historyRule } from './history-rule.js';
import { listWindow } from './list-window.js';
import { fuzzyFilter } from './fuzzy-filter.js';
import { BRAND_GREEN } from './banner.js';
import { quietLibraryNoise } from '../provider/library-noise.js';
import { renderDiff } from './diff-render.js';
import { formatElapsed } from './elapsed.js';
import { createTurnStats, recordCall, renderCollapsed, shouldCollapse, summaryLine, tokenLine } from './turn-summary.js';
import { sliceLiveTail } from './live-view.js';
import { resizeNeedsRepaint } from './resize-repaint.js';
import { renderToolTail, textTailBudget } from './tool-tail.js';
import { todoPanelView } from './todo-panel.js';
import { clearScreen } from './clear-screen.js';
import { expansionTitle, latestFoldedIndex, NOTHING_FOLDED, stepFoldedIndex, windowedDetail } from './expansion.js';
import { buildSystemPrompt, INIT_PROMPT, loadProjectContext } from '../agent/system-prompt.js';
import { HumanMessage, SystemMessage, type BaseMessage } from '@langchain/core/messages';

// Tool title lines (`⚙ patch: … ✓`) ride inside plain-string transcript
// output, so emphasis is raw SGR. 22 (not 0) so a bold title never resets
// surrounding color state; the line never contains \n so tail slicing
// (whole lines only) can't split the pair.
const BOLD = '\x1b[1m';
const UNBOLD = '\x1b[22m';

interface BannerData {
  logo: string;
  model: string;
  dir: string;
  /** Remote session line (V1.5): shown when a remote session is active —
   * re-printed banners (model switch, /cd) carry the CURRENT remote state. */
  remote?: string;
}

interface HistoryEntry {
  input: string;
  /**
   * Landed-echo form of `input` (0.23.1): the display text with its paste
   * tokens expanded — the record shows what was sent. `input` keeps the
   * token/command-line form for up-arrow recall. Equal forms omit this.
   */
  inputEcho?: string;
  output: string;
  /** Tool-log detail hidden behind the collapse summary (ctrl+o reveals). */
  hiddenLines?: string[];
  /**
   * Header block printed with the entry, under its text: the startup banner
   * (first entry) and the entry that lands a model switch.
   */
  banner?: BannerData;
  /** Display-only status, never part of the input or model conversation. */
  notice?: string;
  /**
   * Round-tail efficiency line (Σ in … tokens · … tok/s · 耗时 … · 完成 …)
   * of the PREVIOUS round, landed into the static history when the next turn
   * starts (0.41.0): the live-region copy stays pinned above the input, so
   * the transcript keeps every round's usage without ever showing two copies.
   * Rendered dimmed with no input gutter; absent on entries without one.
   */
  tokenLine?: string;
}

/** Key-input phases echo asterisks, never the typed secret (#4). */
export function inputEcho(phase: PromptPhase, input: string): string {
  const secret =
    phase === 'model_apikey' ||
    phase === 'vendor_apikey' ||
    phase === 'search_apikey' ||
    phase === 'model_check'; // the key is retyped here while the probe runs
  return secret ? '*'.repeat(input.length) : input;
}

/**
 * The input echo with the cursor rendered inside the text: the character
 * under the cursor is inverted; at the end of the line the tail glyph shows.
 * Masked phases echo '*' 1:1, so the cursor column maps straight through.
 */
function InputEchoWithCursor({ phase, input, cursor }: {
  phase: PromptPhase;
  input: string;
  cursor: number;
}) {
  const echo = inputEcho(phase, input);
  if (cursor >= echo.length) {
    return (
      <>
        <Text>{echo}</Text>
        <Text color="gray">▎</Text>
      </>
    );
  }
  return (
    <>
      <Text>{echo.slice(0, cursor)}</Text>
      <Text inverse>{echo[cursor]}</Text>
      <Text>{echo.slice(cursor + 1)}</Text>
    </>
  );
}

type PromptPhase =
  | 'idle'
  | 'model_select'
  | 'custom_list'
  | 'model_pick'
  | 'model_name'
  | 'custom_baseurl'
  | 'vendor_apikey'
  | 'model_apikey'
  | 'model_check'
  | 'permission'
  | 'session_select'
  | 'skills_select'
  | 'skills_detail'
  | 'search_provider'
  | 'search_apikey'
  | 'search_check'
  | 'model_context'
  | 'model_context_custom';

/** Providers offered by the /search setup flow (mirrors normalizeWebSearchConfig). */
const SEARCH_PROVIDERS: WebSearchConfig['provider'][] = ['tavily', 'brave'];

/**
 * Phases whose keys reach the shared insert branch at the end of the key
 * handler (plain characters land in the input buffer). Every other phase —
 * the pickers (model_select, custom_list, skills_select, skills_detail,
 * session_select, model_context, search_provider) and permission — ends its
 * branch with an unconditional return and swallows plain keys. Paste must
 * honor the SAME contract: it inserts in these phases and is dropped in the
 * rest. model_pick is the one picker that falls through (typed characters
 * filter its search list).
 */
export const PASTE_INSERT_PHASES: ReadonlySet<PromptPhase> = new Set([
  'idle',
  'model_pick',
  'model_name',
  'custom_baseurl',
  'vendor_apikey',
  'model_apikey',
  'model_check',
  'search_apikey',
  'search_check',
  'model_context_custom',
]);

/**
 * Mode indicator (bottom-left, under the input box): color of the mode name —
 * green prompts before mutating tools, red prompts for nothing, blue denies them.
 */
const MODE_COLOR: Record<PermissionMode, string> = { ask: 'green', plan: 'magenta', auto: 'red' };

interface REPLProps {
  ctx: CommandContext;
  /** Startup banner data; printed once as the first Static entry. */
  banner?: BannerData;
  /** Background auto-update outcome; a non-null message shows as a banner. */
  onUpdateNotice?: (cb: (message: string) => void) => () => void;
}

export default function REPL({ ctx, banner, onUpdateNotice }: REPLProps) {
  const { exit } = useApp();
  const { stdout } = useStdout();
  const [input, setInput] = useState('');
  // Pinned todo panel: todos live on the tool session (a ref target), so a
  // counter bumped on every todo_write landing is what re-renders the panel.
  const [todoSeq, setTodoSeq] = useState(0);
  // Round-tail efficiency line (Σ in … tokens · 耗时 … · 完成 …): rendered in
  // the live region UNDER the todo panel (任务 above 效率统计), not baked into
  // the static history — the latest round's usage stays visible above the
  // input without scrolling. When the NEXT turn starts, the ref-mirrored line
  // lands into the static history (dimmed, no gutter) instead of being
  // dropped — the transcript keeps every round's usage (0.41.0).
  const [lastTokenLine, setLastTokenLine] = useState<string | null>(null);
  const lastTokenLineRef = useRef<string | null>(null);
  const setTokenLine = useCallback((line: string | null) => {
    lastTokenLineRef.current = line;
    setLastTokenLine(line);
  }, []);
  // Multiple keystrokes can be handled in one React batch before a
  // re-render; closures over `input` would see stale values (e.g. the
  // Enter after a fast paste would submit without the last characters).
  // The ref is the source of truth; the state mirrors it for rendering.
  const inputRef = useRef('');
  // Cursor column into `input` (0..input.length), mirrored the same way.
  // Edits go through the input-edit helpers so text and cursor move as a
  // pair and can never drift apart.
  const [inputCursor, setInputCursor] = useState(0);
  const inputCursorRef = useRef(0);
  // Paste tokenization: id→全文内容表(ref 足矣——无渲染依赖,零重画)。
  // 表存活整个进程:上箭头回溯出的 token 重新提交要能再展开;计数器
  // 不复用,误展开窗口(跨对话)如实记入 spec 盲区。
  const pasteIdRef = useRef(1);
  const pasteContentsRef = useRef(new Map<number, string>());
  // Ctrl+z restores these; only DESTRUCTIVE edits push (deletions and
  // kills — undoing plain typing is noise), submission clears the stack.
  const undoStackRef = useRef<InputSnapshot[]>([]);
  const pushUndoSnapshot = useCallback(() => {
    undoStackRef.current.push({ text: inputRef.current, cursor: inputCursorRef.current });
    if (undoStackRef.current.length > 50) undoStackRef.current.shift();
  }, []);
  const commitInput = useCallback((next: string, cursor = next.length) => {
    inputRef.current = next;
    setInput(next);
    inputCursorRef.current = cursor;
    setInputCursor(cursor);
  }, []);
  // Single commit for history + live stream: the legacy reconciler paints
  // per commit, so landing a turn and clearing the live region in two
  // commits flashes one duplicated tail frame (spec ruling #6).
  interface ChatView {
    history: HistoryEntry[];
    /**
     * Changes exactly when the history is replaced wholesale (/clear). It is
     * the key of <Static>, which then mounts afresh and prints its items
     * again — so it has to change in the same update as the history.
     */
    generation: number;
    liveOutput: string;
    /** Input echo shown at the top of the live region while a turn runs. */
    turnInput: string;
  }
  // The banner for the model in use right now. /clear prints it again, so it
  // must be read from the current prop, never from a copy kept at mount: the
  // model may have been switched since. The dir line follows /cd: the prop
  // carries the startup directory and the App never re-renders on a chdir,
  // so the REPL keeps the current workspace directory itself.
  const [workspaceDir, setWorkspaceDir] = useState(() => banner?.dir ?? process.cwd());
  // Exit receipt for /cd: a child process cannot move the parent shell's
  // cwd, so the REPL records where the session ended up for an optional
  // shell wrapper (README). Written only when the session actually moved —
  // ordinary exits leave no file churn.
  const [startupDir] = useState(() => process.cwd());
  useEffect(() => {
    return () => {
      const finalDir = process.cwd();
      if (finalDir === startupDir) return;
      try {
        mkdirSync(path.dirname(lastCwdPath()), { recursive: true });
        writeFileSync(lastCwdPath(), `${finalDir}\n`);
      } catch {
        // Best effort: exiting must never fail on a read-only HOME.
      }
    };
  }, [startupDir]);
  // Remote sessions live in the remote/manager.ts module store: subscribing
  // keeps the remote indicator current for every path (/remote connect,
  // disconnect, switch, /cd). Also pick up shell cwd changes after a tool turn.
  const remoteManager = getRemoteManager();
  // Ink unmounts on exit, but live SSH sockets would keep Node running.
  useEffect(() => () => remoteManager.disconnectAll(), [remoteManager]);
  const remoteVersion = useSyncExternalStore(remoteManager.subscribe, remoteManager.getVersion);
  const remoteStatus = remoteManager.status();
  const bannerEntry = banner
    ? {
        input: '',
        output: '',
        banner: {
          ...banner,
          dir: workspaceDir,
          // The CURRENT remote state rides every (re)printed banner: a banner
          // printed while a remote session is active must say so.
          ...(remoteStatus.active && remoteStatus.id
            ? { remote: `${remoteStatus.id} (${remoteStatus.label} · ${remoteStatus.cwd})` }
            : {}),
        },
      }
    : null;
  const [chat, setChat] = useState<ChatView>(() => ({
    // Banner prints once as the first static item (spec ruling #3).
    history: bannerEntry ? [bannerEntry] : [],
    generation: 0,
    liveOutput: '',
    turnInput: '',
  }));
  const liveOutputRef = useRef('');
  const turnDisplayRef = useRef('');
  // Landed-echo form of the running turn (paste tokens expanded); set in
  // runChat alongside turnDisplayRef, consumed by the landing commit.
  const turnEchoRef = useRef('');
  const [historyIndex, setHistoryIndex] = useState(-1);
  const [savedInput, setSavedInput] = useState('');
  // Never put SSH secrets into the chat editor, paste tokens or history.
  const sshEntry = useRef<{ value: string; resolve: (value: string | null) => void } | null>(null);
  const [sshLabel, setSshLabel] = useState('');
  const [sshLength, setSshLength] = useState(0);
  const appendSsh = useCallback((text: string) => {
    const entry = sshEntry.current;
    if (!entry) return;
    entry.value += text.replace(/[\r\n]/g, '');
    setSshLength(Array.from(entry.value).length);
  }, []);
  const [phase, setPhaseState] = useState<PromptPhase>('idle');
  // Synchronous mirror: queued-command chaining must read the CURRENT
  // phase right after a command opened a picker — React state alone lags
  // a render, and chaining into a picker would submit into it.
  const phaseRef = useRef<PromptPhase>('idle');
  const setPhase = useCallback((next: PromptPhase) => {
    phaseRef.current = next;
    setPhaseState(next);
  }, []);
  // Live tool activity while generating; collapsed into a summary at turn end.
  const [liveTool, setLiveTool] = useState<{
    name: string;
    title: string;
    index: number;
    ok: number;
    fail: number;
  } | null>(null);
  // Mirror for the onEvent closure (state reads there would be stale — the
  // same closure trap as the shadow-note deps, deferred Minor #39).
  const liveToolRef = useRef<{
    name: string;
    title: string;
    index: number;
    ok: number;
    fail: number;
  } | null>(null);

  type LiveToolState = {
    name: string;
    title: string;
    index: number;
    ok: number;
    fail: number;
  } | null;
  const updateLiveTool = (value: LiveToolState | ((prev: LiveToolState) => LiveToolState)) => {
    const next = typeof value === 'function' ? value(liveToolRef.current) : value;
    liveToolRef.current = next;
    setLiveTool(next);
  };
  // Live bash output tail under the active tool row (UI mirror only).
  const [liveToolTail, setLiveToolTail] = useState('');
  const [pendingModel, setPendingModel] = useState<ModelId | null>(null);
  const pendingModelRef = useRef<ModelId | null>(null);
  const setVendor = (id: ModelId | null) => {
    pendingModelRef.current = id;
    setPendingModel(id);
  };
  const [modelCursor, setModelCursor] = useState(0);
  // Repeated Ctrl+X events can arrive before React repaints.
  const activeModel = useRef(ctx.modelId);
  // /models "custom" vendor: the saved custom gateways (each with its
  // address) followed by "+ 新建自定义模型…".
  const [customEntries, setCustomEntries] = useState<CustomGatewayEntry[]>([]);
  const [customCursor, setCustomCursor] = useState(0);
  // The saved entry waiting for the delete confirmation (y confirms).
  const [deleteTarget, setDeleteTarget] = useState<CustomGatewayEntry | null>(null);
  // Why the entry under the cursor cannot be deleted, shown under the list.
  const [customNotice, setCustomNotice] = useState<string | null>(null);
  // vendor_apikey: why the key phase came back (a saved key failed live
  // verification); cleared on the next vendor pick.
  const [vendorApiKeyNotice, setVendorApiKeyNotice] = useState<string | null>(null);
  // /models budget step: cursor over CONTEXT_BUDGET_CHOICES; the verified
  // switch args wait here while the user picks a context budget.
  const [modelContextCursor, setModelContextCursor] = useState(0);
  const pendingSwitchRef = useRef<{
    spec: string;
    /** Id the switch ends on (the new gateway's own name when it creates one). */
    target: string;
    displayName: string;
    apiKey: string;
    message: string;
    served?: string;
    /** A custom gateway set up in this flow: saved as its own entry once the switch applies. */
    newCustom?: { baseUrl: string; model: string };
  } | null>(null);

  // /search setup flow: cursor over SEARCH_PROVIDERS, ref carries the pick.
  const [searchCursor, setSearchCursor] = useState(0);
  const searchProviderRef = useRef<WebSearchConfig['provider']>('tavily');
  // Generation guard: bumping invalidates an in-flight connectivity check,
  // so a cancelled /search never writes config or yanks the phase back.
  const searchRunIdRef = useRef(0);
  // session_select picker: cursor over the project-scoped session snapshot.
  const [sessionCursor, setSessionCursor] = useState(0);
  // Model selection flow: vendor → model → key (reused if saved) → check.
  const [pickOptions, setPickOptions] = useState<string[]>([]);
  const [pickCursor, setPickCursor] = useState(0);
  const [pickLive, setPickLive] = useState(false);
  const [pickLoading, setPickLoading] = useState(false);
  const vendorModelCache = useRef(new Map<string, string[]>());
  // Generation counter for the saved-key verification gate: each vendor
  // pick's in-flight fetch carries one; a NEWER pick supersedes it (Esc +
  // re-entry included, same vendor or not), so its late result cannot drag
  // the flow back into the key phase.
  const vendorVerifyGenRef = useRef(0);
  const [pendingSpec, setPendingSpec] = useState<string | null>(null);
  const [pendingDisplayName, setPendingDisplayName] = useState('');
  const [keyHint, setKeyHint] = useState<string | null>(null);
  const [customBaseDraft, setCustomBaseDraft] = useState('');
  const [customKeyDraft, setCustomKeyDraft] = useState('');
  // Key typed at the vendor step (first-time setup) before any model pick.
  const [vendorKeyDraft, setVendorKeyDraft] = useState<string | null>(null);

  const models = getAvailableModels();
  // Bun's scheduler can drop the render flush for updates issued from the
  // stdin event path (updates from timers always flush). Nudge a re-render
  // on a timer so submitted commands are guaranteed to paint.
  const [flushTick, setFlushTick] = useState(0);
  const dragFlush = useCallback(() => {
    setTimeout(() => setFlushTick(t => t + 1), 0);
  }, []);

  // Permission mode lives in the agent/permission.ts module store: subscribing
  // keeps the mode indicator current for every switch path (Shift+Tab, /mode).
  const permMode = useSyncExternalStore(subscribePermissionMode, getPermissionMode);
  // Context-budget gauge next to the mode indicator: share of the resolved
  // token budget the current transcript occupies (null = budget off/unknown).
  const [ctxPct, setCtxPct] = useState<number | null>(null);
  // Refresh the gauge from the current transcript: called at round end and
  // on resume; /new resets to null (gauge returns after the first round).
  const refreshCtxGauge = useCallback(() => {
    const budget = resolveContextTokens(ctx.modelId);
    setCtxPct(
      budget.enabled && budget.tokens > 0
        ? Math.min(100, Math.round((estimateTokens(messagesRef.current) / budget.tokens) * 100))
        : null,
    );
  }, [ctx.modelId]);

  useEffect(() => {
    if (messagesRef.current.length) refreshCtxGauge();
  }, [refreshCtxGauge]);

  const addHistory = useCallback((entry: HistoryEntry) => {
    setChat(prev => ({ ...prev, history: [...prev.history, entry] }));
  }, []);

  /** Turn-time streaming target: the live region (never mutates history). */
  const appendLive = useCallback((chunk: string) => {
    liveOutputRef.current += chunk;
    setChat(prev => ({ ...prev, liveOutput: prev.liveOutput + chunk }));
  }, []);

  // Busy-input queue: prompts typed while the agent works. Natural turn end
  // auto-continues the head; cancel/error freezes (manual Enter resumes);
  // Esc at idle clears. Ref mirror avoids stale closures in runChat's finally.
  const [inputQueue, setInputQueue] = useState<QueueItem[]>([]);
  const inputQueueRef = useRef<QueueItem[]>([]);
  const applyQueue = useCallback((action: QueueAction) => {
    const next = reduceQueue(inputQueueRef.current, action);
    inputQueueRef.current = next.queue;
    setInputQueue(next.queue);
    return next;
  }, []);
  const handleSubmitRef = useRef<
    (raw: string, fromQueue?: boolean, slashCounted?: boolean) => Promise<void>
  >(async () => {});

  // ---- chat state ----
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const pendingRemoteCd = useRef<string | null>(null);
  // Terminal resize: stock Ink repaints incrementally — it erases by the
  // PREVIOUS frame's row count while the terminal already reflowed those
  // rows, so the erase misaligns and stale busy-echo rows survive above
  // the live block (2026-12-09 resize residue). Reference-renderer
  // defense: on width change or height shrink (see resize-repaint.ts) do
  // ONE full repaint, debounced past the drag — clear the visible screen
  // (never ESC[3J: the scrollback IS the transcript) and remount <Static>
  // through the generation key so the whole history flushes afresh.
  const viewportRef = useRef<{ columns: number; rows: number } | null>(null);
  useEffect(() => {
    if (!stdout) return;
    const readViewport = () => ({
      columns: stdout.columns ?? 80,
      rows: stdout.rows ?? 24,
    });
    viewportRef.current = readViewport();
    // Latch, not endpoint comparison: a drag round trip can leave the
    // viewport back at its starting size by the time the debounce fires,
    // yet Ink already painted misaligned narrow frames in between. Any
    // intermediate viewport that would need a repaint latches the flag.
    let dirty = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onResize = () => {
      if (!stdout.isTTY) return; // piped/CI output has no screen to repaint
      const prev = viewportRef.current ?? readViewport();
      if (resizeNeedsRepaint(prev, readViewport())) dirty = true;
      if (timer !== undefined) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = undefined;
        if (!dirty) return;
        dirty = false;
        viewportRef.current = readViewport();
        stdout.write('\x1b[2J\x1b[H');
        setChat(p => ({ ...p, generation: p.generation + 1 }));
      }, 200);
    };
    stdout.on('resize', onResize);
    return () => {
      stdout.off('resize', onResize);
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [stdout]);
  // Heartbeat for the generating line: one number ticking at 1Hz — the
  // silent stretches (model TTFB, between tool rounds) become visibly
  // alive without a spinner or extra repaint amplification.
  const [busyElapsed, setBusyElapsed] = useState(0);
  useEffect(() => {
    if (!busy) return;
    const started = Date.now();
    const timer = setInterval(
      () => setBusyElapsed(Math.floor((Date.now() - started) / 1000)),
      1000,
    );
    // Reset on tear-down (#79): the number zeroes at turn END, so the next
    // turn's first frame never flashes the previous turn's seconds.
    return () => {
      clearInterval(timer);
      setBusyElapsed(0);
    };
  }, [busy]);
  /** Monotonic per-conversation turn counter (/undo snapshot addressing;
   *  /resume continues from the session's highest on-disk turn). */
  const turnNoRef = useRef(0);
  const abortRef = useRef<AbortController | undefined>(undefined);
  const messagesRef = useRef<BaseMessage[]>([]);
  // Observability events of this session (usage/toolCall/permission/slash/
  // roundEnd/compaction): threaded into every persisted record so /resume
  // continues the same log, and folded into a stats file at exit.
  const eventsRef = useRef<SessionEvent[]>([]);
  // One tool session per process: bash cwd and read-file state persist
  // across prompts, like the ACP session.
  const toolSessionRef = useRef(createToolSession(process.cwd()));
  // Defer display while busy: wait/bash_output/cancel may consume the notice
  // before this turn ends. Never route an exit through the prompt queue.
  const showBgNotice = useCallback((notice: string) => {
    addHistory({ input: '', output: '', notice });
  }, [addHistory]);
  const installBgExitHandler = () => {
    toolSessionRef.current.onBgExit = createReplBgExitHandler({
      session: toolSessionRef.current,
      currentSession: () => toolSessionRef.current,
      pushEvent: (event) => eventsRef.current.push(event),
      bell: (message) => {
        notifyBgExit(message, normalizeNotifications(loadConfig().notifications));
      },
      busy: () => busyRef.current,
      notice: showBgNotice,
    });
  };
  installBgExitHandler();
  // MCP servers: connected in the background at startup; their tools ride
  // into every prompt via the session tool list (never the global registry).
  const mcpRef = useRef<McpManager | undefined>(undefined);
  // Conversation persistence: lazily created record + model-generated title.
  const conversationRef = useRef<
    { id: string; createdAt: number; titled: boolean; originCwd?: string } | null
  >(null);
  const conversationTitleRef = useRef('');
  // Compaction digest of turns older than the kept window (from resume//compact).
  const summaryRef = useRef<string | null>(null);
  // Auto-compact breaker state: consecutive failures + warned-once flag.
  const autoCompactFailuresRef = useRef(0);
  const autoCompactWarnedRef = useRef(false);

  /**
   * Exit-time stats dump: fold the accumulated events into
   * TRANSCODE_STATS_DIR/<project>/<id>.json. The session record is saved
   * first so the final events (e.g. the /exit dispatch itself) also survive
   * on disk for a later /resume; both writes are best-effort — exiting must
   * never fail because a stats write did.
   */
  const flushSessionStats = (coverage?: 'partial'): void => {
    const conversation = conversationRef.current;
    if (!conversation || eventsRef.current.length === 0) return;
    // #83: stats 归属钉在出生项目——跨项目 /resume 后再退出,统计仍写
    // 回出生目录,同一会话不会在两个项目报表里各算一份。会话记录本身
    // (saveSession)继续随当前目录走,那是跨项目恢复可见的机制。
    const statsCwd = conversation.originCwd ?? process.cwd();
    try {
      const record = buildSessionRecord({
        id: conversation.id,
        title: conversationTitleRef.current,
        createdAt: conversation.createdAt,
        cwd: process.cwd(),
        model: ctx.modelId,
        messages: messagesRef.current,
        summary: summaryRef.current,
        events: eventsRef.current,
        originCwd: statsCwd,
      });
      saveSession(record);
      writeStatsFile(
        { ...foldRecord(record), cwd: statsCwd, ...(coverage ? { coverage } : {}) },
        statsCwd,
      );
    } catch (error) {
      process.stderr.write(
        `[transcode] stats write failed: ${error instanceof Error ? error.message : String(error)}\n`,
      );
    }
  };

  const lastSessionsRef = useRef<string[]>([]);
  // Snapshot for the /resume arrow-key picker (set together with the phase).
  const sessionPickerRef = useRef<SessionRecord[]>([]);
  // /skills picker: discovered snapshot + navigation + detail/delete state.
  const skillsListRef = useRef<import('../skills/skills.js').SkillEntry[]>([]);
  const [skillsPicker, setSkillsPicker] = useState<PickerState>({ cursor: 0, page: 0 });
  const [skillsDetail, setSkillsDetail] = useState(0);
  const [skillsDeleteArmed, setSkillsDeleteArmed] = useState(false);
  // Ref writes alone never repaint; every list mutation bumps this.
  const [skillsVersion, setSkillsVersion] = useState(0);
  const skillsPageSize = Math.max(3, Math.min(SKILLS_PAGE_SIZE, (stdout?.rows ?? 24) - 8));
  const refreshSkillsList = useCallback(async () => {
    const { discoverSkills } = await import('../skills/skills.js');
    skillsListRef.current = await discoverSkills(process.cwd());
    const total = skillsListRef.current.length;
    setSkillsVersion(v => v + 1);
    setSkillsPicker(p => ({
      cursor: Math.min(p.cursor, Math.max(0, total - 1)),
      page: Math.min(p.page, Math.max(0, Math.ceil(total / skillsPageSize) - 1)),
    }));
  }, [skillsPageSize]);
  /** Load a record into the live conversation; shared by /resume arg and picker paths. */
  const applyResume = useCallback(
    (record: SessionRecord, _inputLine: string) => {
      conversationRef.current = {
        id: record.id,
        createdAt: record.createdAt,
        titled: true,
        // #83:出生项目随记录走;老记录无此字段则钉在其(可能已迁移的)cwd。
        originCwd: record.originCwd ?? record.cwd,
      };
      conversationTitleRef.current = record.title;
      summaryRef.current = record.summary ?? null;
      messagesRef.current = record.messages;
      // The resumed session's event log continues where the record left it
      // (pre-stats records carry none; rounds before them count as partial).
      eventsRef.current = record.events ?? [];
      toolSessionRef.current = createToolSession(process.cwd());
      // Rebuild the live todo panel's state from the replayed history: the
      // record's LAST todo_write call is the list the session left off on.
      toolSessionRef.current.todos = seedTodosFromMessages(record.messages);
      setTodoSeq(s => s + 1);
      // The resumed transcript re-derives its own state; the previous turn's
      // efficiency line (if any) does not carry over to a fresh resume.
      setTokenLine(null);
      // A fresh session carries no bg-exit handler — re-install (the old
      // session's stale timers self-drop via the currentSession guard).
      installBgExitHandler();
      // The /undo stack reconnects to the resumed session's on-disk turns.
      turnNoRef.current = latestTurnNo(record.id);
      // The resumed transcript's gauge shows immediately, not after the
      // first resumed round (a long session can already be near budget).
      refreshCtxGauge();
      // The confirmation line now lands WITH the streamed digest in
      // resumeWith (live region hosts the digest while compacting).
    },
    [refreshCtxGauge],
  );

  // @-mention file completion: lazy file list, active query, dismissed flag.
  const [fileList, setFileList] = useState<string[] | null>(null);
  // Cursor + page (list-window pagination): candidates no longer cap at one
  // page — flip through with ←/→ (and ↓ past a page's end crosses to the
  // next page's head, so a single axis reaches the whole list).
  const [mentionPicker, setMentionPicker] = useState<PickerState>({ cursor: 0, page: 0 });
  const [mentionDismissed, setMentionDismissed] = useState(false);
  const cdArg = phase === 'idle' && !busy ? cdArgQuery(input, remoteStatus.active) : null;
  const remoteInput = phase === 'idle' && !busy && !sshLabel && /^\/remote[ \t]/.test(input);
  const mention = phase === 'idle' && !busy && !cdArg && !remoteInput ? mentionQuery(input) : null;
  const mentionActive = mention !== null && !mentionDismissed;

  useEffect(() => {
    if (mention === null) setMentionDismissed(false);
  }, [mention]);
  useEffect(() => {
    setMentionPicker({ cursor: 0, page: 0 });
  }, [mention]);
  // Snapshot retention (spec ruling): age + depth GC at startup, best-effort.
  useEffect(() => {
    void gcSnapshots().catch(() => {});
  }, []);
  // Load the workspace file list on first use; refresh on next open after a
  // prompt so files the agent created/removed show up.
  useEffect(() => {
    if (!mentionActive || fileList) return;
    let cancelled = false;
    walkFiles(process.cwd())
      .then((files) => {
        if (cancelled) return;
        setFileList(
          files.map((file) => path.relative(process.cwd(), file).replace(/\\/g, '/')).sort(),
        );
      })
      .catch(() => setFileList([]));
    return () => {
      cancelled = true;
    };
  }, [mentionActive, fileList]);

  // Pinned live todo panel view (null = hidden). todoSeq bumps on every
  // todo_write landing, on /resume seeding, and on the turn-start clear of
  // a finished list — the re-render triggers for a ref-held list.
  const todoPanel = useMemo(
    () => todoPanelView(toolSessionRef.current.todos, stdout?.columns ?? 80),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [todoSeq, stdout?.columns],
  );

  const mentionCandidates = useMemo(
    () => (mentionActive && fileList ? filterFiles(fileList, mention ?? '') : []),
    [mentionActive, fileList, mention],
  );

  // Hint line: page info only while more than one page exists — a single
  // page keeps the pre-paging text exactly (no visual churn for short lists).
  const mentionPages = Math.max(1, Math.ceil(mentionCandidates.length / PICKER_PAGE_SIZE));
  const mentionHint =
    mentionPages > 1
      ? `↑↓ navigate · ←→ page (${mentionPicker.page + 1}/${mentionPages}) · tab/enter insert · esc close`
      : '↑↓ navigate · tab/enter insert · esc close';

  // /cd directory completion (mirrors the @-mention popup): the query comes
  // from the input line, candidates load one readdir level below the typed
  // prefix (re-queried when the prefix changes — the fragment filters live).
  // Same pagination as the @-mention popup: no cap, flip with ←/→.
  const [dirPicker, setDirPicker] = useState<PickerState>({ cursor: 0, page: 0 });
  const [dirDismissed, setDirDismissed] = useState(false);
  const cdDirPrefix = cdArg?.dirPrefix ?? null;
  const dirBase = remoteStatus.cwd ?? workspaceDir;
  // A prefix alone is not a cache key: two sessions may both be in /opt.
  const dirQuery = useMemo(() => cdDirPrefix === null ? null : {
    prefix: cdDirPrefix, base: dirBase, version: remoteVersion, connection: remoteManager.current,
  }, [cdDirPrefix, dirBase, remoteVersion, remoteManager]);
  const [dirList, setDirList] = useState<{ query: typeof dirQuery; names: string[] } | null>(null);
  const pendingDirTab = useRef<{ line: string; frag: string } | null>(null);
  const dirCandidates = cdArg && dirList?.query === dirQuery ? filterDirNames(dirList.names, cdArg.frag) : [];
  const dirActive = cdArg !== null && !dirDismissed && dirCandidates.length > 0;
  const dirPages = Math.max(1, Math.ceil(dirCandidates.length / PICKER_PAGE_SIZE));
  // A remote listing can arrive between Tab and Enter. Don't accidentally
  // descend into the first child of an already complete path (including /).
  const dirEnterSubmits = remoteStatus.active && dirPicker.cursor === 0 && cdArg && (
    ['', '.', '..', '~'].includes(cdArg.frag) || dirCandidates.includes(`${cdArg.frag}/`)
  );
  const dirHint = '↑↓ navigate · ' + (dirPages > 1 ? `←→ page (${dirPicker.page + 1}/${dirPages}) · ` : '') +
    (dirEnterSubmits ? 'tab complete · enter submit' : 'tab/enter complete') + ' · esc close';

  useEffect(() => {
    if (cdArg === null) setDirDismissed(false);
  }, [cdArg === null]);
  useEffect(() => {
    setDirPicker(prev => prev.cursor === 0 && prev.page === 0 ? prev : { cursor: 0, page: 0 });
  }, [dirQuery, cdArg?.frag]);
  useEffect(() => {
    if (!dirQuery) {
      setDirList(null);
      return;
    }
    let cancelled = false;
    const { prefix, connection, version } = dirQuery;
    void (async () => {
      const names = connection ? await loadRemoteSubdirs(prefix, connection) : await loadSubdirs(prefix, process.cwd());
      if (cancelled || remoteManager.getVersion() !== version) return;
      setDirList({ query: dirQuery, names });
      // Honor Tab pressed while waiting for SFTP, but never edit a later line.
      const pending = pendingDirTab.current;
      pendingDirTab.current = null;
      if (pending && inputRef.current === pending.line) {
        const picked = filterDirNames(names, pending.frag)[0];
        if (picked) commitInput(applyDirCompletion(pending.line, pending.frag, picked));
      }
    })();
    return () => {
      cancelled = true;
      pendingDirTab.current = null;
    };
  }, [dirQuery, remoteManager, commitInput]);

  // /mode argument completion (mirrors the /cd popup, minus the loading): the
  // four modes are a constant, so candidates derive synchronously — just the
  // fragment filtering live. permMode (the subscribed store) marks the current
  // mode, so the popup doubles as a "where am I" readout.
  const [modeCursor, setModeCursor] = useState(0);
  const [modeDismissed, setModeDismissed] = useState(false);
  const modeArg = phase === 'idle' && !busy ? modeArgQuery(input) : null;
  const modeCandidates = modeArg ? filterModeNames(permMode, modeArg.frag) : [];
  const modeActive = modeArg !== null && !modeDismissed && modeCandidates.length > 0;

  useEffect(() => {
    if (modeArg === null) setModeDismissed(false);
  }, [modeArg === null]);
  useEffect(() => {
    setModeCursor(0);
  }, [modeArg?.frag]);

  // Slash-command popup (mirrors the @-mention popup): candidates for the
  // current input, a cursor, and a dismissed flag reset when the query changes.
  // Cursor + page (list-window pagination — the third popup on the shared
  // viewport, after @ and /cd): commands+skills can run dozens of rows, so
  // the list pages instead of rendering whole.
  const [slashPicker, setSlashPicker] = useState<PickerState>({ cursor: 0, page: 0 });
  const [slashDismissed, setSlashDismissed] = useState(false);
  // ctrl+o panel: the folded turn whose detail is shown above the input
  // box, NOTHING_FOLDED while it says there is none, null while it is closed.
  const [expansion, setExpansion] = useState<number | null>(null);
  // The panel shows finished turns; while the agent works, its own tool
  // calls are on show.
  useEffect(() => {
    if (busy) setExpansion(null);
  }, [busy]);
  const slashPrefix = phase === 'idle' && !busy ? slashQuery(input) : null;
  // Skills are NOT popup candidates (dozens of them drowned the commands —
  // the list is /skills' job); they are still discovered per session so the
  // dispatch path can flag a builtin shadowed by a same-named skill, and a
  // typed /skill-name still resolves on submit.
  const [skillCmds, setSkillCmds] = useState<SlashCommand[]>([]);
  // Custom commands join the popup (argument-hint as the description line;
  // discovered per popup open; no compat hub sync — commands have no install
  // story).
  const [customCmds, setCustomCmds] = useState<SlashCommand[]>([]);
  // Refresh on every popup OPEN (null → non-null transition), not just at
  // mount: skills/custom commands installed or deleted mid-session must
  // appear (custom) or be flagged (shadow notice) with fresh data here.
  // The trailing closure guard keeps a stale async write from clobbering.
  // Compat hub sync at mount: ~/.claude//.codex skills become symlinks
  // in ~/.agents/skills (originals untouched; deletes remove only links).
  useEffect(() => {
    void (async () => {
      const { syncCompatSkills } = await import('../skills/skills.js');
      await syncCompatSkills(process.cwd()).catch(() => {});
    })();
  }, []);
  const prevSlashPrefix = useRef<string | null>(null);
  useEffect(() => {
    const opened = prevSlashPrefix.current === null && slashPrefix !== null;
    prevSlashPrefix.current = slashPrefix;
    if (!opened) return;
    let cancelled = false;
    void (async () => {
      const { discoverSkills } = await import('../skills/skills.js');
      const { discoverCustomCommands } = await import('../custom/commands.js');
      try {
        const [entries, commands] = await Promise.all([
          discoverSkills(process.cwd()),
          discoverCustomCommands(process.cwd()),
        ]);
        if (cancelled) return;
        setSkillCmds(
          entries
            .filter((entry) => entry.userInvocable && !entry.shadowedBy)
            .map((entry) => ({
              name: entry.name,
              // Skills left the popup candidates (0.34.0): this list now
              // feeds only the same-name shadow notice and /name direct
              // dispatch — no row ever renders from it. The description
              // stays sliced for shape parity with customCmds below.
              description: (entry.argumentHint ?? entry.description).slice(0, 60),
            })),
        );
        setCustomCmds(
          commands
            .filter((entry) => !entry.shadowedBy)
            .map((entry) => ({
              name: entry.name,
              description: (entry.argumentHint ?? entry.description).slice(0, 60),
            })),
        );
      } catch {
        // completion is best-effort; /name still resolves on submit
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [slashPrefix]);

  // Read saved ids once per command, not on each keystroke. The live session
  // list (primary first) is independent of saved configurations.
  const savedRemotes = useMemo(() => remoteInput ? listRemotes() : [], [remoteInput]);
  const remoteArgs = useMemo(() => remoteInput && inputCursor === input.length
    ? remoteCompletion(input, savedRemotes, remoteManager.sessionIds)
    : null, [remoteInput, inputCursor, input, savedRemotes, remoteManager, remoteVersion]);
  // Private keys are always local. Read once per parent, then filter as the basename changes.
  const keyQuery = remoteArgs?.keyQuery;
  const keyDir = keyQuery?.dirPrefix;
  const [keyList, setKeyList] = useState<{ dir: string; names: string[] } | null>(null);
  const pendingKeyTab = useRef<string | null>(null);
  useEffect(() => {
    if (keyDir === undefined) {
      setKeyList(null);
      return;
    }
    let cancelled = false;
    void loadKeyNames(keyDir).then(names => {
      if (!cancelled) setKeyList({ dir: keyDir, names });
    });
    return () => { cancelled = true; };
  }, [keyDir]);
  const remoteMenu = useMemo(() => keyQuery && keyList?.dir === keyQuery.dirPrefix
    ? keyPathMenu(keyQuery, keyList.names) : remoteArgs, [remoteArgs, keyQuery, keyList]);
  useEffect(() => {
    // Tab can arrive before readdir finishes. Never apply it to a later draft.
    const pending = pendingKeyTab.current;
    if (pending === null || (pending === input && remoteMenu?.keyQuery && !slashDismissed)) return;
    pendingKeyTab.current = null;
    if (pending !== input || inputRef.current !== pending || slashDismissed || !keyQuery) return;
    const line = remoteMenu?.tabLine ?? remoteMenu?.candidates[0]?.line;
    if (line) commitInput(line);
  }, [input, keyQuery, remoteMenu, slashDismissed, commitInput]);
  const slashCandidates = useMemo(() => {
    if (slashPrefix === null || slashDismissed) return [];
    return remoteMenu?.candidates ?? filterSlashCommands(input, [...getCommands(), ...customCmds]);
  }, [slashPrefix, slashDismissed, remoteMenu, input, customCmds]);
  useEffect(() => {
    setSlashPicker({ cursor: 0, page: 0 });
    if (slashPrefix === null || remoteInput) setSlashDismissed(false);
  }, [slashPrefix, remoteInput]);

  // Hint line mirrors the @/cd popups: page info only while more than one
  // page exists — a single page keeps the pre-paging text exactly.
  const slashPages = Math.max(1, Math.ceil(slashCandidates.length / PICKER_PAGE_SIZE));
  const slashHint =
    slashPages > 1
      ? `↑↓ navigate · ←→ page (${slashPicker.page + 1}/${slashPages}) · tab/enter complete · esc close`
      : '↑↓ navigate · tab/enter complete · esc close';

  // Model picker search: what is typed in the picker narrows the list
  // (gateways list 300+ models).
  const pickMatches = useMemo(
    () => fuzzyFilter(pickOptions, input, name => name),
    [pickOptions, input],
  );

  // Background auto-update outcome: surface as a history banner once settled.
  useEffect(() => {
    if (!onUpdateNotice) return;
    const off = onUpdateNotice(message => {
      addHistory({ input: '', output: message });
      dragFlush();
    });
    return off;
  }, [onUpdateNotice, addHistory, dragFlush]);
  // Web search misconfiguration: one line on startup; a simply-absent
  // section stays silent (never nags unconfigured users).
  useEffect(() => {
    const warning = webSearchConfigWarning(loadConfig().webSearch);
    if (warning) {
      addHistory({ input: '', output: warning });
      dragFlush();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // Miswritten permission rules are ignored; say so once on startup.
  useEffect(() => {
    const warning = invalidRulesWarning(loadPermissionRules(AGENT_TOOL_NAMES));
    if (warning) {
      addHistory({ input: '', output: warning });
      dragFlush();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // MCP servers connect in the background; tools join the table once ready.
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const { user, project, problems } = await loadMcpSources(process.cwd());
        const merged = mergeMcpSources(user, project, []);
        if (merged.length === 0) {
          if (problems.length > 0) {
            addHistory({ input: '', output: `⚠ MCP:\n${problems.map((item) => `  ${item}`).join('\n')}` });
            dragFlush();
          }
          return;
        }
        const manager = await McpManager.connect(merged);
        if (cancelled) {
          await manager.close();
          return;
        }
        mcpRef.current = manager;
        setMcpManager(manager);
        const notices = [...problems, ...manager.problems()];
        if (notices.length > 0) {
          addHistory({ input: '', output: `⚠ MCP:\n${notices.map((item) => `  ${item}`).join('\n')}` });
          dragFlush();
        }
      } catch (error) {
        addHistory({ input: '', output: `⚠ MCP 初始化失败:${(error as Error).message}` });
        dragFlush();
      }
    })();
    return () => {
      cancelled = true;
      void mcpRef.current?.close();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // The terminal is ours while the REPL is mounted. Ink has taken
  // console.* over by the time this effect runs; wrap what is in place so
  // LangChain's per-chunk merge warnings cannot flood the screen.
  useEffect(() => quietLibraryNoise(), []);
  const pendingPermissionRef = useRef<{
    request: PermissionRequest;
    resolve: (allow: boolean) => void;
  } | null>(null);

  const setBusyBoth = useCallback((v: boolean) => {
    busyRef.current = v;
    setBusy(v);
    if (!v) {
      const notices = toolSessionRef.current.pendingMonitorNotices;
      for (const notice of notices.values()) showBgNotice(notice);
      notices.clear();
    }
  }, [showBgNotice]);

  /** Shared resume flow: auto-compact over-long sessions, then load + render. */
  const resumeWith = async (record: SessionRecord, inputLine: string, keepTurns = DEFAULT_KEEP_TURNS) => {
    // #78:与 /new 同律——/resume 是导航动作,不属于被切走会话的使用,
    // partial flush 前先 drop 掉派发时记的 slash 事件(下方 eventsRef
    // 清空后,恢复进来的会话日志同样不含它:两边都不记)。
    const last = eventsRef.current[eventsRef.current.length - 1];
    if (last?.type === 'slash' && last.name === 'resume') eventsRef.current.pop();
    // Switching away ends the active conversation's accounting: flush its
    // stats (marked partial — the session may continue elsewhere later)
    // before the refs swap, exactly like /new and exit.
    flushSessionStats('partial');
    eventsRef.current = [];
    const { turns } = splitTurns(record.messages);
    applyResume(record, inputLine);
    const confirm = `已恢复「${record.title}」（${record.messages.length} 条消息，${record.model}），继续对话。`;
    let oldTurns = 0;
    if (turns.length > keepTurns && process.env.TRANSCODE_MOCK !== '1') {
      setBusyBoth(true);
      try {
        const outcome = await runCompaction(record, keepTurns);
        if (outcome.compressed) {
          oldTurns = turns.length - keepTurns;
          summaryRef.current = outcome.record.summary ?? null;
          messagesRef.current = outcome.record.messages;
          saveSession(outcome.record);
          eventsRef.current.push({ type: 'compaction', ts: Date.now() });
          // Manual success heals the auto-compact breaker too.
          autoCompactFailuresRef.current = 0;
          autoCompactWarnedRef.current = false;
          landLive({ input: inputLine, prefix: confirm });
        } else {
          // Failure: partial digest + warning merged as ONE entry (ruling #5).
          landLive({
            input: inputLine,
            prefix: confirm,
            suffix: `\n⚠ 提炼失败(${outcome.error ?? '未知'}),已恢复完整对话。`,
          });
        }
      } catch {
        landLive({
          input: inputLine,
          prefix: confirm,
          suffix: '\n⚠ 提炼失败,已恢复完整对话。',
        });
      } finally {
        setBusyBoth(false);
      }
    } else {
      addHistory({ input: inputLine, output: confirm });
    }
    // Restore in the original conversation form: each message becomes a
    // history entry (rule-framed questions, full-length replies).
    for (const entry of transcriptEntries(summaryRef.current, messagesRef.current, oldTurns || undefined)) {
      addHistory(entry);
    }
    dragFlush();
  };

  /**
   * Frame-level coalescing for streaming output. Stock Ink re-renders
   * synchronously per setState, so per-delta appends rewrite the whole
   * history frame dozens of times per second — that is the flicker.
   * Everything within a turn flows through here and is flushed at turn
   * end (order preserved; ≤32ms latency, invisible).
   */
  const streamAppendRef = useRef<ReturnType<typeof createStreamThrottler> | null>(null);
  if (streamAppendRef.current === null) {
    streamAppendRef.current = createStreamThrottler(appendLive, 32);
  }
  const streamAppend = (chunk: string): void => {
    streamAppendRef.current?.push(chunk);
  };

  /** Show the input echo at the top of the live region while a turn runs. */
  const beginTurnLive = useCallback((display: string) => {
    turnDisplayRef.current = display;
    setChat(prev => ({ ...prev, turnInput: display }));
  }, []);

  /**
   * Land the streamed live output as one static history entry and clear the
   * live region in a single commit. Flushes the throttler first and builds
   * output = prefix + live + suffix AFTER the flush — never pre-capture the
   * live text at the call site (the tail may sit in the throttler). Ruling #6.
   */
  const landLive = useCallback(
    (entry: {
      input: string;
      /** Landed-echo form; stored only when it differs from `input`. */
      inputEcho?: string;
      prefix?: string;
      suffix?: string;
      hiddenLines?: string[];
    }) => {
      streamAppendRef.current?.flush();
      const output = `${entry.prefix ?? ''}${liveOutputRef.current}${entry.suffix ?? ''}`;
      // TRANSCODE_DEBUG_FRAME=1: the tail-window budget is the one seam no
      // unit test can see (it depends on the real terminal's rows).
      if (process.env.TRANSCODE_DEBUG_FRAME) {
        process.stderr.write(
          `[frame] outputChars=${output.length} rows=${stdout?.rows ?? '?'}\n`,
        );
      }
      liveOutputRef.current = '';
      const inputEcho =
        entry.inputEcho && entry.inputEcho !== entry.input ? entry.inputEcho : undefined;
      setChat(prev => ({
        ...prev,
        history: [...prev.history, {
          input: entry.input,
          inputEcho,
          output,
          hiddenLines: entry.hiddenLines,
        }],
        liveOutput: '',
        turnInput: '',
      }));
    },
    [],
  );

  /**
   * One shared compaction run for /resume and /compact: fast-model routing
   * (routing.compact → fallback current model) with the digest streamed
   * live into the chat area.
   */
  const runCompaction = async (
    record: SessionRecord,
    keepTurns: number,
  ): Promise<{ compressed: boolean; record: SessionRecord; error?: string }> => {
    streamAppend('\n正在提炼前情提要…\n');
    try {
      const compactModelSpec = getRouting().compact ?? ctx.modelId;
      const outcome = await compressSession(
        record,
        createModel(compactModelSpec).model,
        keepTurns,
        (delta) => streamAppend(delta),
      );
      // Distillation is an aux model call — its tokens count, folded by the
      // next flush.
      if (outcome.usage) {
        eventsRef.current.push({
          type: 'usage',
          model: compactModelSpec,
          ...(outcome.usage.input !== undefined ? { inputTokens: outcome.usage.input } : {}),
          ...(outcome.usage.output !== undefined ? { outputTokens: outcome.usage.output } : {}),
          ts: Date.now(),
        });
      }
      streamAppend('\n\n');
      return outcome;
    } catch (error) {
      streamAppend('\n\n');
      return {
        compressed: false,
        record,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  };

  const askInTerminal = useCallback(
    (request: PermissionRequest, signal: AbortSignal): Promise<boolean> => {
      const mode = getPermissionMode();
      if (mode === 'plan' || signal.aborted) return Promise.resolve(false);
      return new Promise<boolean>(resolve => {
        const settle = (allow: boolean) => {
          signal.removeEventListener('abort', onAbort);
          pendingPermissionRef.current = null;
          setPhase('idle');
          resolve(allow);
        };
        const onAbort = () => {
          // Esc while the question is up aborts the turn — that refusal is a
          // permission decision too (n/Esc → denied).
          eventsRef.current.push({
            type: 'permission',
            name: request.name,
            decision: 'denied',
            ...permissionObject(request.name, request.input),
            ts: Date.now(),
          });
          settle(false);
        };
        signal.addEventListener('abort', onAbort);
        pendingPermissionRef.current = { request, resolve: settle };
        // The question is now actually up (plan returned above
        // without waiting): ring immediately, exempt from the turn-end
        // threshold — "we need you" is not "we finished". Voice follows the
        // same gates as the bell (enabled + voice channel on).
        const permissionNotifications = normalizeNotifications(loadConfig().notifications);
        // Full arguments belong in the terminal, not in desktop or spoken notifications.
        const notice = request.danger ? `危险操作：${request.danger}` : request.title;
        notifyPermissionWait(notice, permissionNotifications);
        speakPermissionWait(notice, permissionNotifications);
        setPhase('permission');
      });
    },
    [],
  );

  // Auto-compact (proactive): threshold check before each
  // turn, same runCompaction as /compact and resume. Circuit breaker stops
  // after 3 consecutive failures; auto failures warn once per session.
  const autoCompactIfNeeded = async (): Promise<void> => {
    if (!conversationRef.current) return;
    if (process.env.TRANSCODE_MOCK === '1') return;
    if (autoCompactFailuresRef.current >= 3) return;
    const budget = resolveContextTokens(ctx.modelId);
    if (!budget.enabled || budget.tokens <= 0) return;
    if (!shouldAutoCompact(messagesRef.current, { contextTokens: budget.tokens })) return;
    const cfg = normalizeAutoCompact(loadConfig().autoCompact);
    try {
      // Digest streams into the live region; it lands as its own entry here
      // (before the turn's echo) and never mixes into the turn entry.
      const record = buildSessionRecord({
        id: conversationRef.current.id,
        title: conversationTitleRef.current,
        createdAt: conversationRef.current.createdAt,
        cwd: process.cwd(),
        model: ctx.modelId,
        messages: messagesRef.current,
        summary: summaryRef.current,
        events: eventsRef.current,
        originCwd: conversationRef.current.originCwd,
      });
      const outcome = await runCompaction(record, cfg.keepTurns);
      if (!outcome.compressed) {
        // Without an error it is a no-op (≤ keepTurns turns — e.g. one giant
        // turn over threshold): nothing compressible, skip without touching
        // the breaker. The streamed banner still lands as a stub entry.
        if (outcome.error) throw new Error(outcome.error);
        landLive({ input: '' });
        return;
      }
      summaryRef.current = outcome.record.summary ?? null;
      messagesRef.current = outcome.record.messages;
      saveSession(outcome.record);
      eventsRef.current.push({ type: 'compaction', ts: Date.now() });
      autoCompactFailuresRef.current = 0;
      autoCompactWarnedRef.current = false;
      landLive({ input: '' });
      for (const entry of transcriptEntries(summaryRef.current, messagesRef.current)) {
        addHistory(entry);
      }
    } catch (error) {
      autoCompactFailuresRef.current += 1;
      const reason = error instanceof Error ? error.message : String(error);
      if (autoCompactFailuresRef.current >= 3) {
        landLive({
          input: '',
          suffix: `\n⚠ 自动压缩已暂停(连续 3 次失败,最后原因:${reason})。可 /compact 手动压缩或检查 routing.compact 配置。`,
        });
      } else if (!autoCompactWarnedRef.current) {
        autoCompactWarnedRef.current = true;
        landLive({ input: '', suffix: `\n⚠ 自动压缩失败(${reason}),本轮继续。` });
      } else {
        landLive({ input: '' });
      }
    }
  };

  const runChat = useCallback(
    async (text: string, display?: string) => {
      // Concurrency guard (#9): the queue continuation and a user Enter can
      // both reach here across an await boundary; this is the single choke
      // point, so re-queue instead of running a second concurrent turn.
      if (busyRef.current) {
        // Queue the DISPLAY form: pasted turns hold only their token, and
        // a queued /skill re-enters handleSubmit as "/name args" to be
        // re-resolved fresh (not its expanded 16k body). A slash-form
        // display was already recorded at handleSubmit entry — mark it so
        // the replay does not count the dispatch twice (#61).
        const queuedForm = display ?? text;
        applyQueue({
          type: 'enqueue',
          text: queuedForm,
          slashCounted: slashCountedForRequeue(queuedForm),
        });
        return;
      }
      // Paste tokens expand HERE — the one place a submit's text actually
      // goes to the model. Expansion at handleSubmit entry would leave a
      // busy-queued token form with nothing to expand into when the queue
      // shifts (queue-shifted turns re-expand here). The map is NOT pruned
      // on submit: it lives for the whole session, so an up-arrow-recalled
      // token can be re-submitted and expand again.
      const pasteContents = pasteContentsRef.current;
      const pasteExpansion = expandPasteTokens(text, pasteContents);
      // Landed-echo form: the display text with its tokens expanded against
      // the same map — the landed record shows what was sent, while the busy
      // echo above stays compact (live-region tail budget).
      const echoText = expandPasteTokens(display ?? text, pasteContents).text;
      turnEchoRef.current = echoText;
      const modelText = pasteExpansion.text;
      setBusyBoth(true);
      // Wall clock for the round-tail 耗时 on the token line — one source of
      // truth with the live heartbeat above (floor at render, same as the tick).
      const turnStartedAt = Date.now();
      const controller = new AbortController();
      abortRef.current = controller;
      // Set BEFORE the try (#5 follow-up): a pre-turn throw must land under
      // THIS turn's echo, not the previous turn's stale display ref.
      // `input` keeps the SUBMITTED form (paste tokens intact) — up-arrow
      // recall re-expands it against the session-lifetime content map (#63);
      // `inputEcho` carries the expanded form separately.
      turnDisplayRef.current = display ?? text;

      let endedNaturally = false;
      let turnHiddenLines: string[] | undefined;
      let snapshot: TurnSnapshot | undefined;
      // The loop RETURNS failure stop reasons (stream_error and family)
      // instead of throwing them — captured here so the finally-side bell
      // can tell a failed-but-returned turn from a clean end_turn.
      let turnStopReason: string | undefined;
      // Same finally-visibility reason as above: the voice summary in the
      // finally needs the turn's assistant text and provider (undefined in
      // TRANSCODE_MOCK mode — the summary is skipped there).
      let turnAssistantText = '';
      let turnProvider: ReturnType<typeof createModel> | undefined;
      try {
        // Mint the conversation BEFORE the loop runs: this turn's snapshot
        // is addressed by sessionId/<turnNo> (mint-at-submit ruling).
        if (!conversationRef.current) {
          eventsRef.current = [];
          conversationRef.current = {
            id: newSessionId(),
            createdAt: Date.now(),
            titled: false,
            originCwd: process.cwd(), // #83:会话生于哪个项目,统计就归属哪个项目
          };
          // Echo form (paste tokens expanded), never the model text — a
          // /skill turn's model text is a 16k body (I4); a pasted turn's
          // token string carries no information as a title (0.23.1).
          conversationTitleRef.current = echoText.replace(/\s+/g, ' ').trim().slice(0, 24) || '新对话';
        }
        snapshot = new TurnSnapshot({
          sessionId: conversationRef.current.id,
          turnNo: ++turnNoRef.current,
          root: process.cwd(),
        });
        // Inside the try (#10): a throw in the pre-turn段 (auto-compaction,
        // live-region setup) must still clear busy in the finally below.
        await autoCompactIfNeeded();
        // No host entry: the input echo lives in the live region and the whole
        // turn lands in <Static> as one immutable entry when it ends. Pass the
        // SUBMITTED form (turnDisplayRef, paste tokens intact) — NOT echoText:
        // the live echo stays compact, and the landed entry's `input` keeps the
        // token form up-arrow recall needs (#63).
        beginTurnLive(turnDisplayRef.current);
        // Fixed for the turn: the mode may be switched while the agent runs.
        const planMode = getPermissionMode() === 'plan';

        const provider =
          process.env.TRANSCODE_MOCK === '1'
            ? undefined
            : createModel(ctx.modelId);
        turnProvider = provider;

        const projectContext = await loadProjectContext(process.cwd());
        const basePrompt = buildSystemPrompt(
          projectContext,
          provider ? { modelName: provider.config.name } : undefined,
        );
        // The loop keeps whatever system message leads the history, so the
        // turn's variant (plan mode appends its instruction) must be the one
        // placed here. It is rebuilt every turn, so it follows mode switches.
        const systemPrompt = planMode ? withPlanMode(basePrompt) : basePrompt;
        if (messagesRef.current[0]?.getType() === 'system') {
          messagesRef.current[0] = new SystemMessage(systemPrompt);
        } else {
          messagesRef.current.unshift(new SystemMessage(systemPrompt));
        }
        messagesRef.current.push(new HumanMessage(modelText));

        let lastWasTool = false;
        const stats = createTurnStats();
        const titlesById = new Map<string, string>();
        const bufferedLines: string[] = [];
        let pendingCalls = 0;
        // The digest rides in as a transient system message after the leading
        // system prompt — passed as a copy and stripped from the result so it
        // never lands in messagesRef or the persisted session.
        let loopMessages = messagesRef.current;
        if (summaryRef.current) {
          const copy = [...messagesRef.current];
          let insertAt = 0;
          while (insertAt < copy.length && copy[insertAt]!.getType() === 'system') insertAt++;
          copy.splice(insertAt, 0, new SystemMessage(`【前情提要】\n${summaryRef.current}`));
          loopMessages = copy;
        }
        const turnBudget = resolveContextTokens(ctx.modelId);
        const exploreStallThreshold = resolveExploreStallThreshold();
        // A finished checklist has told its story by the next turn: drop it
        // so the panel hides and the next task starts from a clean list.
        const prevTodos = toolSessionRef.current.todos;
        if (prevTodos.length > 0 && prevTodos.every((item) => item.status === 'completed')) {
          toolSessionRef.current.todos = [];
          setTodoSeq(s => s + 1);
        }
        // A new turn supersedes the previous round's efficiency line in the
        // live region — but the line lands into the static history first
        // (dimmed, no gutter) so the transcript keeps every round's usage
        // (0.41.0). Empty line (no usage events) lands nothing.
        const prevTokenLine = lastTokenLineRef.current;
        if (prevTokenLine) {
          addHistory({ input: '', output: '', tokenLine: prevTokenLine });
        }
        setTokenLine(null);
        const result = await runAgentLoop({
          model: provider?.model,
          modelSpec: ctx.modelId,
          cwd: process.cwd(),
          messages: loopMessages,
          systemPrompt,
          tools: [...AGENT_TOOLS, ...(mcpRef.current?.tools() ?? [])],
          planMode,
          permissionMode: getPermissionMode(),
          ...(turnBudget.enabled && turnBudget.tokens > 0
            ? { contextTokens: turnBudget.tokens }
            : {}),
          exploreStallThreshold,
          signal: controller.signal,
          toolSession: toolSessionRef.current,
          snapshot,
          onEvent: event => {
            if (event.type === 'text') {
              streamAppend(lastWasTool ? `\n${event.text}` : event.text);
              turnAssistantText += event.text;
              lastWasTool = false;
            } else if (event.type === 'max_turns_reached') {
              streamAppend(
                `\n⚠ 已达轮次上限（${event.maxTurns}），任务未完成。输入"继续"接着做，或调大 TRANSCODE_MAX_TURNS。`,
              );
              lastWasTool = true;
            } else if (event.type === 'tool_call') {
              titlesById.set(event.toolCallId, event.title);
              pendingCalls++;
              setLiveToolTail('');
              updateLiveTool({ name: event.name, title: event.title, index: pendingCalls, ok: stats.ok, fail: stats.fail });
              lastWasTool = true;
            } else if (event.type === 'tool_progress') {
              // UI mirror of the running bash command's output; guarded so a
              // stray event never paints under the wrong tool's row.
              if (pendingCalls > 0 && liveToolRef.current?.name === event.name) {
                setLiveToolTail(event.tail);
              }
            } else if (event.type === 'tool_result') {
              setLiveToolTail('');
              const title = titlesById.get(event.toolCallId) ?? event.name;
              const marker = event.skippedPermission
                ? ' ✓ (read-only)'
                : event.allowedBy
                  ? ` ✓ (allowed: ${event.allowedBy})`
                  : event.ok
                    ? ' ✓'
                    : ' ✗';
              recordCall(stats, event.name, event.ok);
              updateLiveTool(prev =>
                prev ? { ...prev, ok: stats.ok, fail: stats.fail } : prev,
              );
              if (event.diff) {
                // Edits and writes stay visible immediately — rare and important.
                streamAppend(`\n${BOLD}⚙ ${title} ${marker}${UNBOLD}\n${renderDiff(event.diff)}`);
              } else if (event.name === 'dispatch_agent') {
                // Sub-agent reports: show immediately.
                streamAppend(`\n${event.output}`);
              } else if (event.name === 'todo_write') {
                // The live panel above the input carries the list state; the
                // transcript keeps only the generic one-line event row.
                bufferedLines.push(`\n${BOLD}⚙ ${title} ${marker}${UNBOLD}`);
                setTodoSeq(s => s + 1);
              } else {
                bufferedLines.push(`\n${BOLD}⚙ ${title} ${marker}${UNBOLD}`);
              }
              lastWasTool = true;
            }
          },
          requestPermission: request => askInTerminal(request, controller.signal),
        });
        turnStopReason = result.stopReason;

        // A finished plan is only useful once the session can act again: in
        // plan mode the next shift+tab lands on auto, /mode ask keeps prompts.
        if (planMode && turnAssistantText.includes('PLAN READY')) {
          streamAppend('\n（方案已就绪：shift+tab 切到 auto 或输入 /mode ask，然后回复“执行”）');
        }

        // Collapse long turns into one summary line; short turns stay expanded.
        // Collapsed detail is kept (hiddenLines) so ctrl+o can reveal it.
        if (shouldCollapse(stats)) {
          const line = summaryLine(stats);
          if (line) streamAppend(`\n${renderCollapsed(line, bufferedLines)}`);
          turnHiddenLines = bufferedLines;
        } else {
          for (const line of bufferedLines) streamAppend(line);
        }

        messagesRef.current = result.messages.filter(
          (message) =>
            !(
              message.getType() === 'system' &&
              typeof message.content === 'string' &&
              message.content.startsWith('【前情提要】')
            ),
        );

        // Persist the conversation for /sessions and /resume. The new-
        // conversation mint lives at turn start (snapshot addressing); only
        // the event join remains here.
        eventsRef.current.push(...result.events);

        // Round-tail token line: sum the round's usage events. Calls where the
        // gateway supplied no numbers count as unknown (honest-missing Σ ?).
        const { input: inSum, output: outSum, unknownCalls: unknown, streamMs } = usageTotals(result.events);
        const usageCount = result.events.filter((e) => e.type === 'usage').length;
        const turnEndedAt = Date.now();
        const line = tokenLine(
          inSum,
          outSum,
          unknown,
          usageCount,
          Math.floor((turnEndedAt - turnStartedAt) / 1000),
          turnEndedAt,
          streamMs,
        );
        // Efficiency line lives in the live region under the todo panel, not
        // in the static history (任务 above 效率统计): set it as state here.
        // The ref mirror lets the NEXT turn's start land it into history.
        setTokenLine(line || null);
        const conversation = conversationRef.current;
        const persist = () =>
          saveSession(
            buildSessionRecord({
              id: conversation.id,
              title: conversationTitleRef.current,
              createdAt: conversation.createdAt,
              cwd: process.cwd(),
              model: ctx.modelId,
              messages: messagesRef.current,
              summary: summaryRef.current,
              originCwd: conversation.originCwd,
              events: eventsRef.current,
            }),
          );
        persist();
        // Context gauge for the mode line: transcript size vs the resolved
        // budget (capped at 100; null when the budget is disabled/zero).
        refreshCtxGauge();
        if (!conversation.titled && provider) {
          conversation.titled = true;
          // Echo form (paste tokens expanded): the title model reads the
          // content head, and generateTitle's internal failure fallback
          // derives from the same string — never the token form.
          const firstUserText = echoText;
          void (async () => {
            try {
              const { title, usage } = await generateTitle(
                provider.model,
                firstUserText,
                turnAssistantText,
              );
              conversationTitleRef.current = title;
              // Title generation is an aux model call — best-effort
              // accounting, folded by the next flush.
              if (usage) {
                eventsRef.current.push({
                  type: 'usage',
                  model: ctx.modelId,
                  ...(usage.input !== undefined ? { inputTokens: usage.input } : {}),
                  ...(usage.output !== undefined ? { outputTokens: usage.output } : {}),
                  ts: Date.now(),
                });
              }
            } catch {
              // keep the derived fallback title
            }
            persist();
          })();
        }
        if (controller.signal.aborted) {
          streamAppend('\n(cancelled)');
        } else {
          endedNaturally = true;
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        streamAppend(`\n⚠ ${message}`);
        if (/api.?key/i.test(message)) {
          streamAppend(`\n(run "models" to switch model + set key, or export its env var)`);
        }
      } finally {
        // Seal even on cancel/error: a partially-applied turn stays undoable.
        await snapshot?.seal().catch(() => {});
        // Land the whole turn as one immutable static entry and clear the
        // live region in a single commit, then let the queue continue.
        landLive({
          input: turnDisplayRef.current,
          inputEcho: turnEchoRef.current,
          hiddenLines: turnHiddenLines,
        });
        setBusyBoth(false);
        abortRef.current = undefined;
        updateLiveTool(null);
        setLiveToolTail('');
        // The agent may have created/removed files; rebuild @-completion list.
        setFileList(null);
        dragFlush();
        // Turn-end bell: abort = the human cancelled (they are watching, no
        // ring); a thrown error or a failure stopReason rings as 出错; a
        // clean end_turn rings as 完成 — both gated by the notifications
        // threshold so turns the human watched stay silent.
        const bellKind = controller.signal.aborted
          ? 'skip'
          : endedNaturally
            ? runStopKind(turnStopReason ?? 'end_turn')
            : 'error';
        if (bellKind !== 'skip') {
          const notifications = normalizeNotifications(loadConfig().notifications);
          const rang = notifyTurnEnd(
            bellKind,
            Math.floor((Date.now() - turnStartedAt) / 1000),
            notifications,
          );
          // Voice rides the bell: it only sounds when the bell rang (same
          // enabled + minSeconds gates). The done-summary is an aux model
          // call (generateTitle pattern): best-effort, its usage folded by
          // the next flush; skipped in TRANSCODE_MOCK (no provider).
          if (rang && notifications.voice.enabled) {
            if (bellKind === 'error') {
              speakTurnError(notifications);
            } else if (turnProvider) {
              void (async () => {
                const { summary, usage } = await generateTurnSummary(
                  turnProvider.model,
                  text,
                  turnAssistantText,
                );
                speakTurnDone(summary, notifications);
                if (usage) {
                  eventsRef.current.push({
                    type: 'usage',
                    model: ctx.modelId,
                    ...(usage.input !== undefined ? { inputTokens: usage.input } : {}),
                    ...(usage.output !== undefined ? { outputTokens: usage.output } : {}),
                    ts: Date.now(),
                  });
                }
              })();
            }
          }
        }
        // Queue continuation: only a naturally-ended turn auto-submits the
        // next queued prompt; cancel and error freeze it (Enter resumes).
        const queued = applyQueue(endedNaturally ? { type: 'turnEnded' } : { type: 'frozen' });
        if (endedNaturally && queued.submit) {
          void handleSubmitRef.current(queued.submit.text, true, queued.submit.slashCounted);
        }
      }
    },
    [ctx.modelId, addHistory, askInTerminal, setBusyBoth, dragFlush, applyQueue, beginTurnLive, landLive],
  );

  const enterModelSelect = useCallback(() => {
    // Start on the current model; a saved custom gateway counts as "custom".
    const currentIdx = models.findIndex(
      m => m.id === ctx.modelId || (m.id === 'custom' && isCustomModelSpec(ctx.modelId)),
    );
    setModelCursor(currentIdx >= 0 ? currentIdx : 0);
    setPhase('model_select');
  }, [ctx.modelId, models]);

  const maskKey = (key: string): string =>
    key.length <= 8 ? '…****' : `${key.slice(0, 3)}…${key.slice(-4)}`;

  const beginKeyStep = useCallback(
    (spec: string, displayName: string) => {
      const saved = lookupApiKey(spec);
      setPendingSpec(spec);
      setPendingDisplayName(displayName);
      setKeyHint(saved ? maskKey(saved) : null);
      setPhase('model_apikey');
      commitInput('');
    },
    [commitInput],
  );

  const applyModelSwitch = useCallback(
    (
      spec: string,
      displayName: string,
      apiKey: string,
      checkMessage: string,
      served?: string,
      /** A custom gateway set up in this flow: saved as its own entry, then switched to. */
      newCustom?: { baseUrl: string; model: string },
    ) => {
      let target = spec;
      let label = displayName;
      try {
        if (newCustom) {
          target = saveCustomProfile(newCustom);
          label = target;
        }
        registerApiKey(target.split(':')[0]!, apiKey);
        setPreferredModel(target);
      } catch (error) {
        // Corrupt config refuses to save — surface it instead of crashing
        // the key handler (process exit); the in-memory switch still applies.
        addHistory({
          input: '••••••••',
          output: `⚠ 未持久化模型设置:${error instanceof Error ? error.message : String(error)}`,
        });
      }
      activeModel.current = target;
      ctx.setModelId(target);
      // What was actually requested (a custom entry's name may be a
      // sanitised form of its model id): the note is only for a gateway
      // that really maps the name onto another model.
      const pickedModel = resolveModel(target).model || target.split(':').pop() || label;
      addHistory({
        input: '••••••••',
        output: `${checkMessage} — ${switchNote(label, pickedModel, served)}`,
        // A printed header cannot change in place (Static prints each entry
        // once), so the switch prints it again for the model now in use.
        banner: banner ? { ...banner, model: `${modelLabel(target)}${contextSuffix(target)}` } : undefined,
      });
      setPendingSpec(null);
      setPendingDisplayName('');
      setKeyHint(null);
      setCustomBaseDraft('');
      setCustomKeyDraft('');
      setVendorKeyDraft(null);
      setVendor(null);
      setPhase('idle');
      dragFlush();
    },
    [ctx, addHistory, dragFlush, banner],
  );

  /**
   * Verify a selection and apply it, or surface the error and re-prompt.
   * `staged` is a custom gateway still being set up: it is checked against
   * the typed address and only saved (as its own entry) once it passes.
   */
  const finalizeSelection = useCallback(
    async (
      spec: string,
      displayName: string,
      apiKey: string,
      staged?: { baseUrl: string; model: string },
    ) => {
      if (process.env.TRANSCODE_SKIP_MODEL_CHECK === '1') {
        applyModelSwitch(spec, displayName, apiKey, '已跳过连通性测试', undefined, staged);
        return;
      }
      setPhase('model_check');
      const result = await verifyModel(spec, apiKey, staged);
      if (result.ok) {
        // Budget picker sits between verification and applying the switch.
        const newCustom = staged
          ? { baseUrl: result.baseUrl ?? staged.baseUrl, model: staged.model }
          : undefined;
        pendingSwitchRef.current = {
          spec,
          // The budget picked next is recorded under the id the switch ends
          // on: a new custom gateway's own name, not the staging spec.
          target: newCustom ? customProfileName(newCustom.model, newCustom.baseUrl) : spec,
          displayName,
          apiKey,
          message: `✓ ${result.message}`,
          served: result.served,
          newCustom,
        };
        setModelContextCursor(0);
        setPhase('model_context');
        commitInput('');
        return;
      }
      addHistory({
        input: '••••••••',
        output: `✗ 连通失败：${result.message}\n请重新输入 key（Esc 返回模型列表）`,
      });
      // The re-key prompt reads pendingSpec/pendingDisplayName — restore
      // them for flows that reach finalizeSelection without beginKeyStep
      // (vendor key-first/keyless picks), or the prompt crashes on null.
      setPendingSpec(spec);
      setPendingDisplayName(displayName);
      setPhase('model_apikey');
      commitInput('');
      dragFlush();
    },
    [applyModelSwitch, addHistory, commitInput, dragFlush],
  );

  // /search key step: orchestration lives in search-setup.ts (tested there).
  const handleSearchApiKey = useCallback(
    async (value: string) => {
      const runId = ++searchRunIdRef.current;
      const provider = searchProviderRef.current;
      setPhase('search_check');
      await submitSearchApiKey(value, provider, {
        savedConfig: () => normalizeWebSearchConfig(loadConfig().webSearch),
        check: (cfg) => checkWebSearch(cfg),
        save: saveWebSearchConfig,
        notify: (output) => addHistory({ input: '••••••••', output }),
        onOutcome: (phase) => setPhase(phase),
        isStale: () => searchRunIdRef.current !== runId,
      });
      dragFlush();
    },
    [addHistory, dragFlush],
  );

  const handleApiKey = useCallback(
    async (value: string) => {
      // Key-first vendor setup: the key unlocks the live model list before
      // any model is picked (first-time use — no saved key yet). An empty
      // answer is allowed: keyless local setups fall back to the static
      // vendor list (the live fetch just fails without auth).
      if (phase === 'vendor_apikey') {
        const apiKey = value.trim();
        const vendor = pendingModel!;
        const generation = ++vendorVerifyGenRef.current;
        setVendorKeyDraft(apiKey);
        setPhase('model_pick');
        setPickOptions(vendorModels(vendor));
        setPickCursor(0);
        setPickLive(false);
        setPickLoading(true);
        commitInput('');
        const live = await listEndpointModels(vendor, { apiKey });
        if (pendingModelRef.current === vendor && vendorVerifyGenRef.current === generation) {
          if (live.length > 0) {
            setPickOptions(live);
            setPickCursor(0);
            setPickLive(true);
          } else if (vendor === 'gpt' && phaseRef.current === 'model_pick') {
            setVendorApiKeyNotice('无法获取 OpenAI 模型列表，请检查代理、网络或 API Key');
            setPhase('vendor_apikey');
            commitInput('');
          }
          setPickLoading(false);
        }
        dragFlush();
        return;
      }

      // Custom-gateway setup: collect the key, then pick the model from the
      // gateway's live list instead of asking for a blind model name. An
      // empty answer is fine — local no-auth gateways list models keyless.
      if (pendingSpec === null && pendingModel === null && customBaseDraft) {
        const apiKey = value.trim() || lookupApiKey('custom') || '';
        // The address may be typed as the bare gateway root (the
        // ANTHROPIC_BASE_URL convention): resolve the path the gateway serves
        // and keep it — it is what gets saved for this gateway.
        const effective = await resolveGatewayBaseUrl(customBaseDraft, apiKey);
        setCustomBaseDraft(effective);
        setCustomKeyDraft(apiKey);
        setPickOptions([]);
        setPickCursor(0);
        setPickLive(false);
        setPhase('model_pick');
        commitInput('');
        setPickLoading(true);
        const live = await listEndpointModels('', { baseUrl: effective, apiKey });
        setPickOptions(live);
        setPickLive(live.length > 0);
        setPickLoading(false);
        dragFlush();
        return;
      }

      const spec = pendingSpec!;
      const savedKey = lookupApiKey(spec);
      // Empty answer + no saved key = keyless (local deployment): proceed
      // with an empty key rather than blocking the prompt.
      const apiKey = value.trim() || savedKey || '';

      await finalizeSelection(spec, pendingDisplayName, apiKey);
    },
    [
      phase,
      pendingSpec,
      pendingModel,
      pendingDisplayName,
      customBaseDraft,
      addHistory,
      finalizeSelection,
     commitInput,
      dragFlush,
    ],
  );

  /** Forgets the conversation in progress: what the model is handed next starts empty. */
  const startNewConversation = useCallback(() => {
    conversationRef.current = null;
    conversationTitleRef.current = '';
    summaryRef.current = null;
    messagesRef.current = [];
    toolSessionRef.current = createToolSession(process.cwd());
    // Fresh session carries no todos: bump so the panel memo drops the old
    // conversation's list instead of rendering a stale view (review I-1).
    setTodoSeq(s => s + 1);
    // The previous round's efficiency line is gone with the conversation too.
    setTokenLine(null);
    // Fresh session: re-install the bg-exit handler (stale old-session
    // timers self-drop via the currentSession guard).
    installBgExitHandler();
    turnNoRef.current = 0; // new session id → snapshot numbering restarts
  }, []);

  /** Queued-command chain (#9 + review): fires the next queued prompt, but
   *  only for a submission that CAME from the queue AND only when the
   *  command left the prompt idle — pickers consume the next input. */
  const maybeContinueQueue = (fromQueue: boolean) => {
    if (!fromQueue || phaseRef.current !== 'idle') return;
    const next = applyQueue({ type: 'submitNext' });
    if (next.submit) {
      void handleSubmitRef.current(next.submit.text, true, next.submit.slashCounted);
    }
  };

  const handleSubmit = useCallback(async (raw: string, fromQueue = false, slashCounted = false) => {
    // Bare Enter is a no-op except at the apikey prompt, where it means
    // "reuse the saved key" (the prompt's 回车沿用 hint).
    const trimmed = resolveSubmitInput(phase, raw);
    if (trimmed === null) return;

    if (phase === 'vendor_apikey' || phase === 'model_apikey' || phase === 'model_check') {
      // This submit never reaches runChat, so paste tokens expand here:
      // a pasted blob's full text is what the key handler gets (degenerate
      // case — thresholds make it unreachable with real keys). No prune:
      // the content map lives for the whole session.
      const keyExpansion = expandPasteTokens(trimmed, pasteContentsRef.current);
      await handleApiKey(keyExpansion.text);
      commitInput('');
      return;
    }

    if (phase === 'model_context_custom') {
      const tokens = Number(trimmed);
      if (!Number.isFinite(tokens) || tokens <= 0 || !Number.isInteger(tokens)) {
        addHistory({ input: trimmed, output: '请输入正整数 token 数(例如 1000000),或 Esc 取消。' });
        return;
      }
      const pending = pendingSwitchRef.current!;
      pendingSwitchRef.current = null;
      try {
        writeContextTokens(pending.target, tokens);
      } catch (error) {
        addHistory({
          input: trimmed,
          output: `⚠ 未持久化上下文预算:${error instanceof Error ? error.message : String(error)}`,
        });
      }
      setPhase('idle');
      applyModelSwitch(pending.spec, pending.displayName, pending.apiKey, pending.message, pending.served, pending.newCustom);
      commitInput('');
      return;
    }

    if (phase === 'search_apikey') {
      await handleSearchApiKey(trimmed);
      commitInput('');
      return;
    }

    if (phase === 'search_check') {
      // #7: previously a silent swallow — the typed text hung in the box
      // while Enter did nothing. Clear it with a notice instead.
      if (trimmed) {
        addHistory({ input: trimmed, output: '搜索配置校验中,请稍候…' });
        commitInput('');
      }
      return;
    }

    if (phase === 'custom_baseurl') {
      if (!/^https?:\/\//.test(trimmed)) {
        addHistory({ input: trimmed, output: '地址需以 http:// 或 https:// 开头。' });
        return;
      }
      setCustomBaseDraft(trimmed);
      setKeyHint(lookupApiKey('custom') ? maskKey(lookupApiKey('custom')!) : null);
      setPendingSpec(null);
      setPhase('model_apikey');
      commitInput('');
      return;
    }

    if (phase === 'model_name') {
      if (!trimmed) return;
      if (pendingModel === null) {
        // Custom gateway, free-text model name (live list was empty/unreachable).
        await finalizeSelection('custom', `custom/${trimmed}`, customKeyDraft, {
          baseUrl: customBaseDraft,
          model: trimmed,
        });
      } else {
        beginKeyStep(vendorModelSpec(pendingModel, trimmed), `${pendingModel}/${trimmed}`);
      }
      commitInput('');
      return;
    }

    const stripped = trimmed.startsWith('/') ? trimmed.slice(1) : trimmed;
    // Quote-aware (#36): '/skills install "/path/with space"' must arrive
    // as one path argument, not two broken halves.
    const parts = splitCommandArgs(stripped);
    const cmdName = parts[0] ?? ''; // 裸 '/' 拆出空数组:stats 事件名与未知命令文案不落 undefined
    const args = parts.slice(1);

    // A slash dispatch is a user-invoked command: record it up front, before
    // any branch runs — the early-return builtins below (/models, /new,
    // /sessions, /compact …) never reach the findCommand chain further down.
    // The exit flush folds it into the stats file. A busy-guard re-queued
    // dispatch (slashCounted) was recorded at its original submit — the
    // replay must not count it twice (#61).
    if (trimmed.startsWith('/') && !slashCounted) {
      eventsRef.current.push({ type: 'slash', name: cmdName, ts: Date.now() });
    }

    if (cmdName === 'models') {
      addHistory({ input: trimmed, output: 'Select a model (↑↓ to navigate, Enter to select):' });
      enterModelSelect();
      commitInput('');
      dragFlush();
      return;
    }

    if (cmdName === 'search') {
      addHistory({ input: trimmed, output: 'Select a search provider (↑↓ to navigate, Enter to select):' });
      setSearchCursor(0);
      setPhase('search_provider');
      commitInput('');
      dragFlush();
      return;
    }

    if (cmdName === 'new') {
      // The outgoing conversation's stats land on disk before its events
      // are discarded (startNewConversation drops the conversation ref).
      // The /new slash event recorded above belongs to the conversation
      // STARTED here, not the one being flushed — drop it before flushing
      // (and the clear below reopens the log empty, /new included).
      const last = eventsRef.current[eventsRef.current.length - 1];
      if (last?.type === 'slash' && last.name === 'new') eventsRef.current.pop();
      flushSessionStats();
      eventsRef.current = [];
      startNewConversation();
      setCtxPct(null);
      addHistory({ input: trimmed, output: '已开始新对话。' });
      maybeContinueQueue(fromQueue);
      commitInput('');
      setHistoryIndex(-1);
      setSavedInput('');
      dragFlush();
      return;
    }

    if (cmdName === 'undo') {
      const conversation = conversationRef.current;
      if (busyRef.current) {
        addHistory({ input: trimmed, output: '轮进行中,等本轮结束后再 /undo。' });
      } else if (!conversation) {
        addHistory({ input: trimmed, output: '无可撤销:本会话还没有轮次。' });
      } else {
        try {
          const report = await applyUndo(conversation.id, process.cwd(), {
            overwriteDiverged: args[0] === 'confirm',
          });
          if (report.turnNo === null) {
            addHistory({ input: trimmed, output: '无可撤销:没有可回退的轮次。' });
          } else if (!report.applied) {
            addHistory({
              input: trimmed,
              output: [
                `第 ${report.turnNo} 轮结束后以下文件被改动过,恢复会覆盖它们:`,
                ...report.diverged.map(rel => `  · ${rel}`),
                '确认覆盖请输入 /undo confirm',
              ].join('\n'),
            });
          } else {
            const parts = [
              `已回退第 ${report.turnNo} 轮:恢复 ${report.restored.length + report.gitRestored.length}、删除 ${report.deleted.length}`,
            ];
            if (report.restored.length) parts.push(`恢复:${report.restored.join('、')}`);
            if (report.gitRestored.length) parts.push(`自 git HEAD 恢复:${report.gitRestored.join('、')}`);
            if (report.deleted.length) parts.push(`删除新建:${report.deleted.join('、')}`);
            if (report.uncovered.length) parts.push(`未覆盖(不可恢复):${report.uncovered.join('、')}`);
            if (report.toolsSeen.bash || report.toolsSeen.mcp.length > 0) {
              parts.push('⚠ 本轮含 bash/MCP 调用,gitignored 文件的改动不在保证范围');
            }
            addHistory({ input: trimmed, output: parts.join('\n') });
            // Model-visible receipt: the transcript still claims edits that no
            // longer exist on disk — announce the rollback so it re-reads.
            messagesRef.current.push(
              new HumanMessage(
                `[系统通告] /undo 已回滚第 ${report.turnNo} 轮的文件改动(恢复 ${report.restored.length + report.gitRestored.length}、删除 ${report.deleted.length});后续请基于当前磁盘状态作答。`,
              ),
            );
            for (const rel of [...report.restored, ...report.deleted, ...report.gitRestored]) {
              toolSessionRef.current.readFileState.delete(path.resolve(report.root, rel));
            }
          }
        } catch (error) {
          // Filesystem failures (snapshot file gone, path became a directory,
          // EACCES…) must never take the REPL down (Review Focus #4).
          const message = error instanceof Error ? error.message : String(error);
          addHistory({ input: trimmed, output: `撤销失败:${message}(快照栈未消费,可重试)` });
        }
      }
      maybeContinueQueue(fromQueue);
      commitInput('');
      setHistoryIndex(-1);
      setSavedInput('');
      dragFlush();
      return;
    }

    if (cmdName === 'cd') {
      const remote = remoteManager.current;
      // Clear before any network wait so the next draft survives a slow cd.
      commitInput('');
      setHistoryIndex(-1);
      setSavedInput('');
      let continueQueue = fromQueue;
      if (busyRef.current) {
        // Queued input replays after the turn; this guards a direct path.
        addHistory({ input: trimmed, output: '轮进行中,等本轮结束后再 /cd。' });
      } else if (remote) {
        const from = remote.workingDirectory ?? '.';
        if (!args.length) {
          addHistory({ input: trimmed, output: `[${remote.id}] 当前远程工作目录: ${from}` });
        } else {
          // A following turn must wait for the new cwd; on failure leave it
          // queued rather than running it in the wrong directory.
          continueQueue = fromQueue || inputQueueRef.current.length === 0;
          const controller = new AbortController();
          abortRef.current = controller;
          pendingRemoteCd.current = remote.id;
          setBusyBoth(true);
          try {
            const dir = await remoteManager.changeDirectory(args.join(' '), controller.signal);
            addHistory({ input: trimmed, output: `[${remote.id}] 已切换远程工作目录: ${from} → ${dir}` });
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            addHistory({ input: trimmed, output: `[${remote.id}] 切换远程目录失败: ${message}` });
            continueQueue = false;
          } finally {
            pendingRemoteCd.current = null;
            abortRef.current = undefined;
            setBusyBoth(false);
          }
        }
      } else if (args.length === 0) {
        addHistory({ input: trimmed, output: `当前工作目录:${process.cwd()}` });
      } else {
        const raw = args.join(' ');
        const expanded = raw.startsWith('~') ? path.join(homedir(), raw.slice(1)) : raw;
        const resolved = path.resolve(expanded);
        if (!existsSync(resolved) || !statSync(resolved).isDirectory()) {
          addHistory({ input: trimmed, output: `目录不存在:${resolved}` });
        } else {
          const from = process.cwd();
          const canonical = realpathSync(resolved);
          process.chdir(canonical);
          // The turn's tools move with the new root: bash spawn cwd, the
          // file tools' path base and their deleted-cwd recovery fallback.
          // Nothing else caches the old directory — the system prompt,
          // snapshot root and loop cwd are rebuilt from process.cwd() every
          // turn, and stats stay bucketed to the conversation's originCwd.
          toolSessionRef.current.cwd = canonical;
          toolSessionRef.current.rootCwd = canonical;
          setWorkspaceDir(canonical);
          // A printed header cannot change in place (Static prints each
          // entry once), so the switch prints it again for the new dir —
          // the model-switch landing uses the same trick.
          addHistory({
            input: trimmed,
            output: `已切换工作目录:${from} → ${canonical}`,
            banner: banner ? { ...banner, dir: canonical } : undefined,
          });
          // Model-visible receipt: the transcript still reads like the old
          // workspace; announce the move so relative paths rebase.
          messagesRef.current.push(
            new HumanMessage(
              `[系统通告] 用户已将工作目录从 ${from} 切换到 ${canonical};` +
                '后续相对路径(read/write/edit/glob/grep/bash)一律基于新目录,此前的分析结论继续有效。',
            ),
          );
        }
      }
      maybeContinueQueue(continueQueue);
      dragFlush();
      return;
    }

    if (cmdName === 'skills' && args.length === 0) {
      // Interactive picker; /skills install … keeps the text flow.
      const { discoverSkills } = await import('../skills/skills.js');
      await syncCompatSkills(process.cwd()).catch(() => {});
      skillsListRef.current = await discoverSkills(process.cwd());
      setSkillsPicker({ cursor: 0, page: 0 });
      setSkillsDeleteArmed(false);
      setSkillsVersion(v => v + 1);
      setPhase('skills_select');
      addHistory({ input: '/skills', output: '技能选择器:↑↓ 选择 · ←→ 翻页 · Enter 详情 · d 删除 · Esc 退出' });
      dragFlush();
      commitInput('');
      return;
    }

    if (cmdName === 'sessions') {
      const keyword = args.join(' ');
      const found = keyword.trim() ? searchSessions(keyword) : listSessions();
      lastSessionsRef.current = found.map((session) => session.id);
      const lines = found
        .slice(0, 20)
        .map(
          (session, index) =>
            `${index + 1}. ${session.title} · ${new Date(session.updatedAt).toLocaleString()} · ` +
            `${session.model} · ${session.messages.length} 条`,
        );
      addHistory({
        input: trimmed,
        output: found.length
          ? `${keyword.trim() ? `匹配“${keyword}”` : ''}${found.length} 个对话：\n${lines.join('\n')}\n/resume <序号|id|标题片段> 恢复`
          : keyword.trim()
            ? `没有匹配“${keyword}”的对话。`
            : '暂无历史对话。',
      });
      commitInput('');
      setHistoryIndex(-1);
      setSavedInput('');
      dragFlush();
      return;
    }

    if (cmdName === 'resume') {
      const { target, keepRaw } = splitResumeArgs(args);
      const { keep, error } = parseKeepCount(keepRaw);
      if (error) addHistory({ input: '', output: `⚠ ${error}` });
      if (!target) {
        // One-step resume: arrow-key picker over this project's sessions.
        const projectSessions = (await listProjectSessions(process.cwd())).slice(0, 20);
        if (projectSessions.length === 0) {
          addHistory({ input: trimmed, output: '当前项目暂无历史对话。' });
        } else {
          sessionPickerRef.current = projectSessions;
          lastSessionsRef.current = projectSessions.map((session) => session.id);
          setSessionCursor(0);
          setPhase('session_select');
        }
      } else {
        const record = resolveResumeTarget(target, lastSessionsRef.current, listSessions());
        if (!record) {
          addHistory({ input: trimmed, output: `未找到对话“${target}”。先 /sessions 查看列表。` });
        } else {
          await resumeWith(record, trimmed, keep);
          maybeContinueQueue(fromQueue);
        }
      }
      commitInput('');
      setHistoryIndex(-1);
      setSavedInput('');
      dragFlush();
      return;
    }

    if (cmdName === 'compact') {
      const finishCompact = () => {
        commitInput('');
        setHistoryIndex(-1);
        setSavedInput('');
        dragFlush();
      };
      // No args: show the effective context-budget config instead of running.
      // (Before the conversation guard — viewing config needs no session.)
      if (args.length === 0 || !args[0]?.trim()) {
        const budget = resolveContextTokens(ctx.modelId);
        const sourceLabel =
          budget.source === 'byModel' ? '按模型(byModel)' :
          budget.source === 'env' ? '环境变量' :
          budget.source === 'global' ? '全局配置' : '默认';
        const approxChars = budget.tokens * 4; // 英文口径;中文约 ×1.5
        addHistory({
          input: trimmed,
          output:
            `上下文预算 — 模型 ${ctx.modelId}\n` +
            `生效: ${budget.tokens.toLocaleString()} tokens(约 ${approxChars.toLocaleString()} 字符)· 来源:${sourceLabel}\n` +
            `自动压缩:${budget.enabled ? '开' : '关'} · keepTurns:${normalizeAutoCompact(loadConfig().autoCompact).keepTurns}\n` +
            `配置:autoCompact.byModel / contextTokens(~/.transcode.json),/models 流程可交互设置`,
        });
        finishCompact();
        return;
      }
      if (!conversationRef.current) {
        addHistory({ input: trimmed, output: '当前没有进行中的会话,先聊几句或 /resume 恢复一个。' });
        finishCompact();
        return;
      }
      const { keep, error } = parseKeepCount(args[0]);
      const keepN = keep ?? DEFAULT_KEEP_TURNS;
      if (error) addHistory({ input: '', output: `⚠ ${error}` });
      const { turns } = splitTurns(messagesRef.current);
      if (turns.length <= keepN) {
        addHistory({ input: trimmed, output: `无需压缩:当前 ${turns.length} 轮 ≤ ${keepN}。` });
        finishCompact();
        return;
      }
      setBusyBoth(true);
      try {
        const record: SessionRecord = buildSessionRecord({
          id: conversationRef.current.id,
          title: conversationTitleRef.current,
          createdAt: conversationRef.current.createdAt,
          cwd: process.cwd(),
          model: ctx.modelId,
          messages: messagesRef.current,
          summary: summaryRef.current,
          events: eventsRef.current,
          originCwd: conversationRef.current.originCwd,
        });
        const outcome = process.env.TRANSCODE_MOCK === '1'
          ? { compressed: false as const, record, error: 'mock 模式无模型' }
          : await runCompaction(record, keepN);
        if (outcome.compressed) {
          summaryRef.current = outcome.record.summary ?? null;
          messagesRef.current = outcome.record.messages;
          saveSession(outcome.record);
          eventsRef.current.push({ type: 'compaction', ts: Date.now() });
          // Manual success heals the auto-compact breaker too.
          autoCompactFailuresRef.current = 0;
          autoCompactWarnedRef.current = false;
          landLive({
            input: trimmed,
            suffix: `已压缩:旧 ${turns.length - keepN} 轮提炼为前情提要,保留最近 ${keepN} 轮。`,
          });
          for (const entry of transcriptEntries(summaryRef.current, messagesRef.current)) {
            addHistory(entry);
          }
        } else {
          landLive({
            input: trimmed,
            suffix: `\n⚠ 压缩失败(${outcome.error ?? '未知'}),会话保持原样。`,
          });
        }
      } catch {
        landLive({ input: trimmed, suffix: '\n⚠ 压缩失败,会话保持原样。' });
      } finally {
        setBusyBoth(false);
      }
      finishCompact();
      maybeContinueQueue(fromQueue);
      return;
    }

    if (cmdName === 'init') {
      commitInput('');
      setHistoryIndex(-1);
      setSavedInput('');
      await runChat(INIT_PROMPT, trimmed);
      return;
    }

    const cmd = findCommand(cmdName);

    if (!cmd) {
      // Not a builtin: a custom command direct call expands its template and
      // runs as one agent turn. Commands outrank skills on a name clash
      // (builtin > command > skill).
      const custom = await resolveCustomCommand(process.cwd(), cmdName);
      if (custom) {
        commitInput('');
        setHistoryIndex(-1);
        setSavedInput('');
        const { expandCustomCommand } = await import('../custom/commands.js');
        try {
          await runChat(
            expandCustomCommand(custom, args.length > 0 ? args : undefined), // #36:数组贯通,$1..$9 保成组边界
            trimmed,
          );
        } catch (error) {
          // #42: the command file vanished between discovery and expansion —
          // expandCustomCommand names it; land it visibly instead of an
          // unhandled rejection the user never sees.
          addHistory({ input: trimmed, output: `⚠ ${(error as Error).message}` });
          return;
        }
        return;
      }
      // A user-invocable skill direct call runs the SAME expansion as the
      // skill tool, as one agent turn (/name → body).
      const skill = await resolveSkillCommand(process.cwd(), cmdName);
      if (skill) {
        commitInput('');
        setHistoryIndex(-1);
        setSavedInput('');
        // Register as loaded: the model must not re-invoke the skill tool
        // for a body already in context as this turn's input (I3).
        toolSessionRef.current.loadedSkills.add(skill.name);
        try {
          const expanded = expandSkill(skill, args.length > 0 ? args : undefined); // #36:数组贯通
          await runChat(expanded, trimmed);
        } catch (error) {
          // #42: the SKILL.md vanished between discovery and expansion —
          // expandSkill names it; land it visibly (the skill tool's path
          // wraps the same throw into ok:false for the model).
          addHistory({ input: trimmed, output: `⚠ ${(error as Error).message}` });
        }
        return;
      }
    }

    if (cmd) {
      // Same-named custom command or skill exists but the builtin wins —
      // say so once (M4).
      if (customCmds.some((candidate) => candidate.name === cmdName)) {
        addHistory({ input: '', output: `(同名命令 /${cmdName} 被内置命令遮蔽,重命名命令文件可直调)` });
      }
      if (skillCmds.some((candidate) => candidate.name === cmdName)) {
        addHistory({ input: '', output: `(同名技能 /${cmdName} 被内置命令遮蔽,重命名技能目录可直调)` });
      }
      const result = await executeCommand(cmd, args, {
        ...ctx,
        promptSshPassword: label => new Promise(resolve => {
          commitInput('');
          sshEntry.current = { value: '', resolve };
          setSshLength(0);
          setSshLabel(label);
          dragFlush();
        }),
      });

      if (result.exit) {
        flushSessionStats();
        exit();
        return;
      }

      if (cmdName === 'clear') {
        // A clean screen with the banner back at the top. Only the screen is
        // cleared: the conversation itself goes on (that is /new's job).
        // The screen is scrolled into the terminal's scrollback first, so the
        // earlier turns can still be read by scrolling up.
        setExpansion(null);
        // Written before the repaint below, so the cursor is at the top of
        // an empty screen when Ink prints into it.
        stdout?.write(clearScreen(stdout?.rows ?? 24));
        // Printed history is append-only: nothing in it can be taken back.
        // /clear replaces it and mounts <Static> afresh in the SAME update,
        // so the fresh mount prints the banner again, from the top. In a
        // render of its own, the new mount would first print the old transcript.
        setChat(prev => ({
          ...prev,
          generation: prev.generation + 1,
          history: bannerEntry ? [bannerEntry] : [],
        }));
        // The screen cleared, so the round-tail line goes with the scrolled
        // transcript (it is re-set at the next turn's end anyway).
        setTokenLine(null);
      } else if (result.output) {
        addHistory({ input: trimmed, output: result.output });
      }
    } else if (trimmed.startsWith('/')) {
      // Explicit slash prefix means the user intended a command.
      addHistory({ input: trimmed, output: `Unknown command: ${cmdName}. Type "help" for available commands.` });
    } else {
      // Free text — converse with the current model.
      commitInput('');
      setHistoryIndex(-1);
      setSavedInput('');
      await runChat(trimmed);
      return;
    }
    maybeContinueQueue(fromQueue);
    dragFlush();
    dragFlush();

    commitInput('');
    setHistoryIndex(-1);
    setSavedInput('');
  // customCmds/skillCmds (#39): the shadow note reads them live. Today the
  // per-render bannerEntry identity churn re-creates this callback anyway,
  // which masked the missing deps — declare them so the freshness is
  // intentional, not accidental.
  }, [exit, ctx, phase, handleApiKey, addHistory, enterModelSelect, commitInput, dragFlush, runChat, startNewConversation, bannerEntry, customCmds, skillCmds, remoteManager, setBusyBoth]);
  // Late-bound so runChat's finally can auto-continue queued prompts.
  // Written during RENDER, not in an effect: the finally may fire in the
  // same commit's aftermath, and an effect-run assignment would leave a
  // stale no-op handler for that window (a queued prompt would vanish).
  handleSubmitRef.current = handleSubmit;

  // Ink binds the key handler in an effect, which React runs only after the
  // frame is drawn — and late, when the machine is busy. A key that arrives
  // in between (a fast hand, a paste) reached the handler of the state
  // BEFORE a prompt or picker appeared, and was taken as plain input. So the
  // listener Ink binds never changes: it calls the newest handler, which is
  // stored as the component renders and is therefore in step with the frame.
  type KeyHandler = Parameters<typeof useInput>[0];
  const keyHandlerRef = useRef<KeyHandler>(() => {});
  keyHandlerRef.current = async (ch, key) => {
    const entry = sshEntry.current;
    if (entry) {
      const cancel = key.escape || (key.ctrl && ch === 'c');
      if (cancel || key.return) {
        if (!cancel && !entry.value) return;
        sshEntry.current = null;
        setSshLabel('');
        setSshLength(0);
        entry.resolve(cancel ? null : entry.value);
      } else if (key.backspace || key.delete) {
        entry.value = Array.from(entry.value).slice(0, -1).join('');
        setSshLength(Array.from(entry.value).length);
      } else if (!key.ctrl && !key.meta && !key.tab) {
        appendSsh(ch);
      }
      dragFlush();
      return;
    }
    if (process.env.TRANSCODE_DEBUG_KEYS === '1') {
      // eslint-disable-next-line no-console
      console.error(`CB ${JSON.stringify(ch)} ret=${key.return} esc=${key.escape}`);
    }
    if (key.ctrl && ch.toLowerCase() === 'x') {
      if (phaseRef.current !== 'idle' || busyRef.current) return;
      const ids = configuredModelIds();
      if (!ids.length) return;
      const target = ids[(ids.indexOf(activeModel.current) + 1) % ids.length]!;
      if (target === activeModel.current) return;
      try {
        setPreferredModel(target);
      } catch (error) {
        addHistory({ input: '', output: `⚠ 未持久化模型设置:${String(error)}` });
      }
      activeModel.current = target;
      ctx.setModelId(target);
      // Ink cannot patch a printed Static row. Repaint the latest banner
      // with its existing directory, leaving earlier session headers intact.
      if (banner) {
        const model = `${modelLabel(target)}${contextSuffix(target)}`;
        if (stdout?.isTTY) stdout.write('\x1b[2J\x1b[H');
        setChat(prev => {
          let index = prev.history.length - 1;
          while (index >= 0 && !prev.history[index]?.banner) index--;
          if (index < 0) return prev;
          const history = prev.history.slice();
          const entry = history[index]!;
          history[index] = { ...entry, banner: { ...entry.banner!, model } };
          return { ...prev, history, generation: prev.generation + 1 };
        });
      }
      dragFlush();
      return;
    }
    // ctrl+o toggles the panel with the detail of folded turns (expansion.ts).
    // Printed entries never change, so the detail is shown in the live region
    // instead of being printed under its turn. While the agent works, its
    // own tool calls are on show and the key does nothing.
    if (key.ctrl && (ch === 'o' || ch === 'O')) {
      if (!busyRef.current) {
        setExpansion(current => (current === null ? latestFoldedIndex(chat.history) : null));
        dragFlush();
      }
      return;
    }
    // "Nothing is folded" goes away on the next key, which keeps its meaning.
    if (expansionIndex === NOTHING_FOLDED) {
      setExpansion(null);
      dragFlush();
    }
    // Esc closes the panel first; only with it closed does Esc mean the rest.
    // Skills picker Esc returns ONE level (detail → list → idle); the
    // generic non-idle Esc cascade below would skip straight to idle.
    if (key.escape && (phase === 'skills_select' || phase === 'skills_detail')) {
      setPhase(phase === 'skills_detail' ? 'skills_select' : 'idle');
      if (phase === 'skills_select') setSkillsDeleteArmed(false);
      return;
    }
    if (key.escape && expansionIndex !== null) {
      setExpansion(null);
      dragFlush();
      return;
    }
    // Detail panel open: the arrows move between folded turns, not through
    // the input history — unless a file mention popup is open on top.
    if (
      expansionIndex !== null &&
      expansionIndex >= 0 &&
      (key.upArrow || key.downArrow) &&
      !(mentionActive && mentionCandidates.length > 0) &&
      !dirActive && slashCandidates.length === 0
    ) {
      const next = stepFoldedIndex(chat.history, expansionIndex, key.upArrow ? -1 : 1);
      if (next !== expansionIndex) {
        setExpansion(next);
        dragFlush();
      }
      return;
    }
    // @-mention popup: Esc dismisses it instead of exiting the app.
    if (key.escape && mentionActive && mentionCandidates.length > 0) {
      setMentionDismissed(true);
      return;
    }
    // /cd directory popup: same — Esc dismisses instead of exiting.
    if (key.escape && (dirActive || pendingDirTab.current)) {
      pendingDirTab.current = null;
      setDirDismissed(true);
      return;
    }
    // /mode argument popup: same — Esc dismisses instead of exiting.
    if (key.escape && modeActive) {
      setModeDismissed(true);
      return;
    }
    // Slash-command popup: same — Esc dismisses instead of exiting.
    if (key.escape && (slashCandidates.length > 0 || (!slashDismissed && remoteMenu?.hint))) {
      setSlashDismissed(true);
      return;
    }
    // Model picker: Esc clears the search before it leaves the picker.
    if (key.escape && phase === 'model_pick' && input) {
      commitInput('');
      setPickCursor(0);
      return;
    }
    if (key.escape) {
      // Budget menu / custom input: Esc = SKIP (keep current budget) and
      // still apply the verified model switch — the generic phase cancel
      // below must never discard a completed model selection.
      if (
        (phase === 'model_context' || phase === 'model_context_custom') &&
        pendingSwitchRef.current
      ) {
        const pending = pendingSwitchRef.current;
        pendingSwitchRef.current = null;
        setPhase('idle');
        commitInput('');
        applyModelSwitch(pending.spec, pending.displayName, pending.apiKey, pending.message, pending.served, pending.newCustom);
        return;
      }
      // While generating, Esc cancels instead of exiting.
      if (busyRef.current) {
        // Busy covers both a live agent turn (abort it) and async
        // compaction (no controller yet — Esc must not quit the app).
        abortRef.current?.abort();
        return;
      }
      // The custom gateway list is a sub-menu of the vendor list: back one level.
      if (phase === 'custom_list') {
        // A pending delete question is dismissed first; the next Esc goes back.
        if (deleteTarget !== null) setDeleteTarget(null);
        else setPhase('model_select');
        return;
      }
      if (phase !== 'idle') {
        // Invalidate any in-flight /search connectivity check: its late
        // result must not write config or pull the user back into the flow.
        searchRunIdRef.current++;
        setPhase('idle');
        setVendor(null);
        commitInput('');
        addHistory({ input: '', output: 'Cancelled.' });
        return;
      }
      if (inputQueueRef.current.length > 0) {
        applyQueue({ type: 'clear' });
        addHistory({ input: '', output: '(队列已清空)' });
        return;
      }
      flushSessionStats();
      exit();
      return;
    }

    if (phase === 'permission') {
      if (ch === 'y' || ch === 'Y' || (key.return && !pendingPermissionRef.current?.request.danger)) {
        const pending = pendingPermissionRef.current;
        if (pending) {
          eventsRef.current.push({
            type: 'permission',
            name: pending.request.name,
            decision: 'allowed',
            ...permissionObject(pending.request.name, pending.request.input),
            ts: Date.now(),
          });
          pending.resolve(true);
        }
        return;
      }
      if (ch === 'a' || ch === 'A') {
        // Offered only when the mode caused the question: a remembered rule
        // ranks below a configured `ask` rule, so "always" would do nothing there.
        const pending = pendingPermissionRef.current;
        if (pending?.request.alwaysRule && !pending.request.danger) {
          rememberAlways({ name: pending.request.name, input: pending.request.input }, process.cwd(), 'allow');
          eventsRef.current.push({
            type: 'permission',
            name: pending.request.name,
            decision: 'alwaysAllowed',
            ...permissionObject(pending.request.name, pending.request.input),
            ts: Date.now(),
          });
          pending.resolve(true);
        }
        return;
      }
      if (ch === 'n' || ch === 'N') {
        const pending = pendingPermissionRef.current;
        if (pending) {
          eventsRef.current.push({
            type: 'permission',
            name: pending.request.name,
            decision: 'denied',
            ...permissionObject(pending.request.name, pending.request.input),
            ts: Date.now(),
          });
          pending.resolve(false);
        }
        return;
      }
      return;
    }

    if (phase === 'model_context') {
      if (key.upArrow) {
        setModelContextCursor((c) => (c - 1 + CONTEXT_BUDGET_CHOICES.length) % CONTEXT_BUDGET_CHOICES.length);
        return;
      }
      if (key.downArrow) {
        setModelContextCursor((c) => (c + 1) % CONTEXT_BUDGET_CHOICES.length);
        return;
      }
      if (key.escape) {
        const pending = pendingSwitchRef.current;
        pendingSwitchRef.current = null;
        setPhase('idle');
        if (pending) applyModelSwitch(pending.spec, pending.displayName, pending.apiKey, pending.message, pending.served, pending.newCustom);
        return;
      }
      if (key.return) {
        const choice = CONTEXT_BUDGET_CHOICES[modelContextCursor]!;
        const pending = pendingSwitchRef.current!;
        if (choice.custom) {
          setPhase('model_context_custom');
          commitInput('');
          return;
        }
        pendingSwitchRef.current = null;
        writeContextTokens(pending.target, choice.tokens);
        setPhase('idle');
        commitInput('');
        applyModelSwitch(pending.spec, pending.displayName, pending.apiKey, pending.message, pending.served, pending.newCustom);
        return;
      }
      return;
    }

    if (phase === 'search_provider') {
      if (key.upArrow) {
        setSearchCursor((c) => (c - 1 + SEARCH_PROVIDERS.length) % SEARCH_PROVIDERS.length);
        return;
      }
      if (key.downArrow) {
        setSearchCursor((c) => (c + 1) % SEARCH_PROVIDERS.length);
        return;
      }
      if (key.return) {
        const provider = SEARCH_PROVIDERS[searchCursor];
        searchProviderRef.current = provider;
        const saved = normalizeWebSearchConfig(loadConfig().webSearch);
        const hint = saved?.provider === provider ? '(Enter 沿用已存 key)' : '';
        addHistory({ input: '', output: `搜索商:${provider}。输入 API key ${hint}:` });
        setPhase('search_apikey');
        commitInput('');
        return;
      }
      return;
    }

    if (phase === 'model_select') {
      if (key.return) {
        const selected = models[modelCursor];
        if (selected.id === 'custom') {
          // Never straight to the key prompt: the saved gateways are listed
          // with their addresses, and a new one can be added next to them.
          setVendor(null);
          setCustomEntries(listCustomGateways());
          setCustomCursor(0);
          setCustomNotice(null);
          setPhase('custom_list');
          return;
        }
        setVendor(selected.id);
        setPickCursor(0);
        setPickLive(false);
        // null = not answered yet (an empty string would read as "answered
        // keyless" and skip the key prompt for saved-key vendors).
        setVendorKeyDraft(null);
        setVendorApiKeyNotice(null);
        const saved = channelConfiguredKey(selected.id);
        // Key-first, verified-first: keyless vendors ask for the key up
        // front (that fetch would 401 anyway); vendors with a saved key
        // VERIFY the key before any model shows — the list stays EMPTY
        // until the live result lands (curated would pad with stale models
        // and hide newly added ones), then picking switches directly.
        if (saved === undefined) {
          setPhase('vendor_apikey');
          commitInput('');
          return;
        }
        if (endpointUrl(selected.id) === undefined) {
          // Direct-connect vendor without a discovery endpoint:
          // resolveModel 产不出端点,验证无从谈起——空 ≠ 坏 key。走既有
          // 路径:curated 列表 + 选完 beginKeyStep 的回车沿用(model_check
          // 提交时经客户端默认端点验证)。
          setPickOptions(vendorModels(selected.id));
          setPhase('model_pick');
          commitInput('');
          return;
        }
        setPickOptions([]);
        setPhase('model_pick');
        commitInput('');
        const vendor = selected.id;
        // Only a VERIFIED (non-empty live) list is cached; an empty result
        // re-verifies on the next entry (a bad key must not stick around).
        const cached = vendor === 'gpt' ? undefined : vendorModelCache.current.get(vendor);
        if (cached && cached.length > 0) {
          setPickOptions(cached);
          setPickLive(true);
          setVendorKeyDraft(saved);
          return;
        }
        setPickLoading(true);
        const generation = ++vendorVerifyGenRef.current;
        void listEndpointModels(vendor, { apiKey: saved })
          .then((live) => {
            // 陈旧守卫两半:更新的厂商选择已换代(generation——Esc 后重进同
            // 厂商也是新代);或流程已推进过 model_pick(键入了自定义模型名、
            // 答过了 key 提示)——谁都不许被迟到的结果拽回 key 相位。
            if (vendorVerifyGenRef.current !== generation) return;
            if (phaseRef.current !== 'model_pick') return;
            if (live.length > 0) {
              if (vendor !== 'gpt') vendorModelCache.current.set(vendor, live);
              setPickOptions(live);
              setPickCursor(0);
              setPickLive(true);
              // Key already live-verified: picking switches directly — the
              // submit branch's vendorKeyDraft path skips the re-ask.
              setVendorKeyDraft(saved);
            } else {
              // Verification failed (401/timeout — typically a stale saved
              // key): back to the key phase, key first again.
              setVendorApiKeyNotice(vendor === 'gpt'
                ? '无法获取 OpenAI 模型列表，请检查代理、网络或 API Key'
                : '已存 key 验证失败，请重新输入（留空则以无 key 模式继续）');
              setPhase('vendor_apikey');
              commitInput('');
            }
          })
          .finally(() => {
            // 只有当前代的 fetch 拥有 loading 旗——陈旧 finally 不许抹掉
            // 新一代 pick 的 spinner(Minor 7 同处收口)。
            if (vendorVerifyGenRef.current === generation) setPickLoading(false);
          });
        return;
      }
      if (key.upArrow) {
        setModelCursor(prev => (prev - 1 + models.length) % models.length);
        return;
      }
      if (key.downArrow) {
        setModelCursor(prev => (prev + 1) % models.length);
        return;
      }
      return;
    }

    if (phase === 'custom_list') {
      const rows = customEntries.length + 1; // + "新建自定义模型…"
      if (deleteTarget !== null) {
        if (ch === 'y' || ch === 'Y') {
          const target = deleteTarget;
          setDeleteTarget(null);
          const removed = deleteCustomGateway(target.spec);
          if (removed) {
            addHistory({ input: '', output: deletedGatewayNote(removed) });
            setCustomEntries(listCustomGateways());
            dragFlush();
          }
        } else {
          setDeleteTarget(null); // any other key only dismisses the question
        }
        return;
      }
      // Plain d only: ctrl+d (the usual exit key) must not ask to delete.
      if (ch === 'd' && !key.ctrl && !key.meta) {
        const entry = customEntries[customCursor];
        if (entry) {
          // Deleting the model the session runs on would swap it mid-conversation.
          // The legacy slot also backs every "custom:MODEL" spec.
          const inUse =
            ctx.modelId === entry.spec || (entry.spec === 'custom' && ctx.modelId.startsWith('custom:'));
          if (inUse) {
            setCustomNotice(`${entry.model} 正在使用中，不能删除，请先切换到其它模型`);
          } else {
            setDeleteTarget(entry);
          }
        }
        return;
      }
      if (key.return) {
        const entry = customEntries[customCursor];
        if (entry) {
          // Saved gateway: its key prompt (Enter reuses the saved key), as before.
          beginKeyStep(entry.spec, entry.spec === 'custom' ? `custom/${entry.model}` : entry.spec);
        } else {
          setPhase('custom_baseurl');
          commitInput('');
        }
        return;
      }
      if (key.upArrow || key.downArrow) {
        setCustomCursor(prev => (prev + (key.upArrow ? -1 : 1) + rows) % rows);
        setCustomNotice(null); // the hint was about the entry just left
        return;
      }
      return;
    }

    if (phase === 'skills_detail') {
      if (key.return) {
        setPhase('skills_select');
        return;
      }
      return;
    }

    if (phase === 'skills_select') {
      const entries = skillsListRef.current;
      if (entries.length === 0) {
        setPhase('idle');
        return;
      }
      if (skillsDeleteArmed) {
        const entry = entries[skillsPicker.cursor];
        if ((key.return || ch === 'y' || ch === 'Y') && entry && canDeleteSkill(entry)) {
          const target = entry.baseDir;
          try {
            const how = await removeSkillDir(target);
            void refreshSkillsList();
            addHistory({
              input: '/skills',
              output:
                how === 'link'
                  ? `已移除软链接 ${entry.name} → ${target}(原技能保留)`
                  : `已删除技能 ${entry.name}(${target})`,
            });
          } catch (error) {
            addHistory({
              input: '/skills',
              output: `删除失败:${error instanceof Error ? error.message : String(error)}`,
            });
          }
          setSkillsDeleteArmed(false);
          setSkillsPicker({ cursor: 0, page: 0 });
          const remaining = entries.filter((item) => item.baseDir !== target);
          if (remaining.length === 0) {
            setPhase('idle');
            return;
          }
          skillsListRef.current = remaining;
        } else {
          setSkillsDeleteArmed(false);
        }
        commitInput('');
        return;
      }
      if (key.return) {
        setSkillsDetail(skillsPicker.cursor);
        setPhase('skills_detail');
        return;
      }
      if (key.upArrow) {
        setSkillsPicker(prev => moveCursor(prev, -1, entries.length, skillsPageSize));
        return;
      }
      if (key.downArrow) {
        setSkillsPicker(prev => moveCursor(prev, 1, entries.length, skillsPageSize));
        return;
      }
      if (key.leftArrow) {
        setSkillsPicker(prev => flipPage(prev, -1, entries.length, skillsPageSize));
        return;
      }
      if (key.rightArrow) {
        setSkillsPicker(prev => flipPage(prev, 1, entries.length, skillsPageSize));
        return;
      }
      // The typed character arrives as `ch`; the `input` STATE has not
      // caught up on the first keypress — reading it here made d/y dead.
      if ((ch === 'd' || ch === 'D') && !key.ctrl && !key.meta) {
        const entry = entries[skillsPicker.cursor];
        if (entry && !canDeleteSkill(entry)) {
          addHistory({ input: '/skills', output: `${entry.name}(${entry.source})不可删除:捆绑资产或非胜出条目` });
        } else {
          setSkillsDeleteArmed(true);
        }
        commitInput('');
        return;
      }
      return;
    }

    if (phase === 'session_select') {
      const picker = sessionPickerRef.current;
      if (picker.length === 0) return;
      if (key.return) {
        const record = picker[sessionCursor];
        if (record) {
          setPhase('idle');
          void resumeWith(record, '/resume');
        }
        return;
      }
      if (key.upArrow) {
        setSessionCursor(prev => (prev - 1 + picker.length) % picker.length);
        return;
      }
      if (key.downArrow) {
        setSessionCursor(prev => (prev + 1) % picker.length);
        return;
      }
      return;
    }

    if (phase === 'model_pick') {
      const total = pickMatches.length + 1; // matches of the search + "自定义模型名…"
      const pickRow = Math.min(pickCursor, pickMatches.length); // the list may have shrunk under the cursor
      if (key.return) {
        if (pickRow >= pickMatches.length) {
          // "自定义模型名…": what was typed carries over as the name draft.
          setPhase('model_name');
          return;
        }
        const modelName = pickMatches[pickRow]!;
        if (pendingModel === null && customBaseDraft) {
          // Custom gateway: model chosen from the live list.
          void finalizeSelection('custom', `custom/${modelName}`, customKeyDraft, {
            baseUrl: customBaseDraft,
            model: modelName,
          });
        } else if (vendorKeyDraft !== null) {
          // Key-first flow: the key was just answered (possibly empty —
          // keyless local setups) — verify without re-asking for it
          // (applyModelSwitch persists it on success).
          void finalizeSelection(
            vendorModelSpec(pendingModel!, modelName),
            `${pendingModel}/${modelName}`,
            vendorKeyDraft,
          );
        } else {
          beginKeyStep(vendorModelSpec(pendingModel!, modelName), `${pendingModel}/${modelName}`);
        }
        commitInput('');
        return;
      }
      if (key.upArrow) {
        setPickCursor((pickRow - 1 + total) % total);
        return;
      }
      if (key.downArrow) {
        setPickCursor((pickRow + 1) % total);
        return;
      }
      // Anything else (search characters, Backspace) falls through to the
      // shared input handling below: what is typed filters this list.
    }

    // Shift+Tab cycles permission modes (auto → ask → plan). Runs FIRST:
    // ink reports shift+tab as a bare {tab} key (raw input '[Z'), so every
    // later tab branch (popup completion, slash completion) would misfire.
    if (key.tab && (ch === '[Z' || key.shift) && phase === 'idle') {
      const next = nextPermissionMode(getPermissionMode());
      // Silent: the mode indicator (subscribed to the permission store) is
      // the only feedback. Nothing lands in history here, so nudge the
      // paint on a timer the same way command submission does.
      setPermissionMode(next);
      dragFlush();
      return;
    }

    // @-mention popup navigation and completion (takes precedence over
    // history navigation, tab completion and submission). ↑↓ cross pages;
    // ←/→ flip pages (list-window pagination — candidates no longer cap
    // at the first page).
    if (phase === 'idle' && mentionActive && mentionCandidates.length > 0) {
      if (key.upArrow) {
        setMentionPicker(prev => moveCursor(prev, -1, mentionCandidates.length, PICKER_PAGE_SIZE));
        return;
      }
      if (key.downArrow) {
        setMentionPicker(prev => moveCursor(prev, 1, mentionCandidates.length, PICKER_PAGE_SIZE));
        return;
      }
      if (key.leftArrow) {
        setMentionPicker(prev => flipPage(prev, -1, mentionCandidates.length, PICKER_PAGE_SIZE));
        return;
      }
      if (key.rightArrow) {
        setMentionPicker(prev => flipPage(prev, 1, mentionCandidates.length, PICKER_PAGE_SIZE));
        return;
      }
      if (key.tab || key.return) {
        commitInput(applyCompletion(inputRef.current, mentionCandidates[mentionPicker.cursor]!));
        return;
      }
    }

    // /cd directory popup: ↑↓ navigate (cross-page), ←/→ flip pages,
    // Tab/Enter complete (takes precedence over history navigation and
    // submission).
    if (key.tab && cdArg && dirQuery?.connection && !dirDismissed && dirList?.query !== dirQuery) {
      pendingDirTab.current = { line: input, frag: cdArg.frag };
      return;
    }
    if (phase === 'idle' && dirActive) {
      if (key.upArrow) {
        setDirPicker(prev => moveCursor(prev, -1, dirCandidates.length, PICKER_PAGE_SIZE));
        return;
      }
      if (key.downArrow) {
        setDirPicker(prev => moveCursor(prev, 1, dirCandidates.length, PICKER_PAGE_SIZE));
        return;
      }
      if (key.leftArrow) {
        setDirPicker(prev => flipPage(prev, -1, dirCandidates.length, PICKER_PAGE_SIZE));
        return;
      }
      if (key.rightArrow) {
        setDirPicker(prev => flipPage(prev, 1, dirCandidates.length, PICKER_PAGE_SIZE));
        return;
      }
      if (key.tab || (key.return && !dirEnterSubmits)) {
        const picked = dirCandidates[dirPicker.cursor];
        if (picked) commitInput(applyDirCompletion(inputRef.current, cdArg?.frag ?? '', picked));
        return;
      }
    }

    // /mode argument popup: ↑↓ navigate, Tab/Enter complete (takes precedence
    // over history navigation and submission). Completing to a lone exact
    // match collapses the popup, so the NEXT Enter submits — two presses to
    // pick, same as the /cd popup.
    if (phase === 'idle' && modeActive) {
      if (key.upArrow) {
        setModeCursor(prev => (prev - 1 + modeCandidates.length) % modeCandidates.length);
        return;
      }
      if (key.downArrow) {
        setModeCursor(prev => (prev + 1) % modeCandidates.length);
        return;
      }
      if (key.tab || key.return) {
        commitInput(applyModeCompletion(inputRef.current, modeArg?.frag ?? '', modeCandidates[modeCursor]!.name));
        return;
      }
    }

    // Slash-command popup: ↑↓ navigate (cross-page), ←/→ flip pages, Tab/Enter
    // complete (takes precedence over history navigation and submission).
    // Same list-window pagination as the @ and /cd popups. The state updates
    // run inside setTimeout(0): probes on THIS popup showed Bun dropping the
    // stdin-path update whole (the updater eager-ran with the old prev and
    // the result never landed — dragFlush's timer nudge cannot recover an
    // update that was never enqueued), while timer-path updates flush
    // reliably (see dragFlush above). The @, /cd and /mode popups above share
    // this stdin event path yet stay synchronous: they passed real-Windows
    // verification (0.32.0) and no drop has reproduced there — unifying them
    // onto the timer path is deferred to a dedicated round (backlog #105),
    // not done piecemeal against verified behavior.
    const deferPicker = (update: (prev: PickerState) => PickerState): void => {
      setTimeout(() => setSlashPicker(update), 0);
    };
    if (key.tab && !slashDismissed && inputRef.current === input) {
      if (remoteMenu?.keyQuery) {
        pendingKeyTab.current = input;
        return;
      }
      if (remoteMenu?.tabLine) {
        commitInput(remoteMenu.tabLine);
        return;
      }
    }
    if (phase === 'idle' && slashCandidates.length > 0) {
      if (key.upArrow) {
        deferPicker(prev => moveCursor(prev, -1, slashCandidates.length, PICKER_PAGE_SIZE));
        return;
      }
      if (key.downArrow) {
        deferPicker(prev => moveCursor(prev, 1, slashCandidates.length, PICKER_PAGE_SIZE));
        return;
      }
      if (key.leftArrow) {
        deferPicker(prev => flipPage(prev, -1, slashCandidates.length, PICKER_PAGE_SIZE));
        return;
      }
      if (key.rightArrow) {
        deferPicker(prev => flipPage(prev, 1, slashCandidates.length, PICKER_PAGE_SIZE));
        return;
      }
      if (key.tab || key.return) {
        // Sub-ms race: a deferred nav timer can land after the per-keystroke
        // picker reset, leaving cursor past a since-shrunken candidate list.
        // Guard instead of crash — the next navigation key re-heals the
        // cursor (moveCursor wraps out-of-range cursors back into range).
        const picked = slashCandidates[slashPicker.cursor];
        if (!picked) return;
        const line = remoteMenu?.candidates[slashPicker.cursor]?.line ?? applySlashCompletion(input, picked.name);
        setTimeout(() => {
          if (inputRef.current === input && !sshEntry.current) commitInput(line);
        }, 0);
        return;
      }
    }

    if (key.return) {
      // Submitting (or queueing) ends the line's edit history — a later
      // ctrl+z must not resurrect text from before the send.
      undoStackRef.current = [];
      if (busyRef.current) {
        // Still generating: queue the prompt; it submits when the turn ends
        // naturally (cancel/error freeze it — idle empty-Enter resumes).
        const trimmed = inputRef.current.trim();
        if (trimmed) {
          applyQueue({ type: 'enqueue', text: trimmed });
          commitInput('');
        }
        return;
      }
      if (shouldResumeQueue(phase, inputRef.current, inputQueueRef.current.length)) {
        const next = applyQueue({ type: 'submitNext' });
        if (next.submit) void handleSubmit(next.submit.text, true, next.submit.slashCounted);
        return;
      }
      handleSubmit(inputRef.current);
      return;
    }

    // ←/→ move the cursor inside the line (pickers that use them handle
    // their own arrows earlier and never reach this branch).
    if (key.leftArrow || key.rightArrow) {
      inputCursorRef.current = shiftCursor(
        inputRef.current,
        inputCursorRef.current,
        key.leftArrow ? -1 : 1,
      );
      setInputCursor(inputCursorRef.current);
      return;
    }

    if (key.backspace || key.delete) {
      // Backspace deletes before the cursor; forward delete deletes under
      // it. keyed-stdin normalizes the Mac delete key (\x7f) to \b — Ink
      // alone cannot tell it from fn+delete (both parse as 'delete').
      const edit = key.backspace
        ? backspaceAtCursor(inputRef.current, inputCursorRef.current)
        : deleteForwardAtCursor(inputRef.current, inputCursorRef.current);
      if (edit.text !== inputRef.current || edit.cursor !== inputCursorRef.current) {
        if (edit.text !== inputRef.current) pushUndoSnapshot();
        commitInput(edit.text, edit.cursor);
      }
      return;
    }

    // Readline-style kill & undo. Ctrl+z is inert in raw mode (the
    // terminal never sees SIGTSTP), so the input box owns it.
    if (key.ctrl && (ch === 'u' || ch === 'U' || ch === 'k' || ch === 'K' || ch === 'w' || ch === 'W' || ch === 'z' || ch === 'Z')) {
      if (ch === 'z' || ch === 'Z') {
        const snap = undoStackRef.current.pop();
        if (snap) commitInput(snap.text, snap.cursor);
        return;
      }
      const edit = ch === 'u' || ch === 'U'
        ? killToStart(inputRef.current, inputCursorRef.current)
        : ch === 'k' || ch === 'K'
          ? killToEnd(inputRef.current, inputCursorRef.current)
          : killWordBack(inputRef.current, inputCursorRef.current);
      if (edit.text !== inputRef.current) {
        pushUndoSnapshot();
        commitInput(edit.text, edit.cursor);
      }
      return;
    }

    if (key.tab && phase === 'idle' && inputRef.current.startsWith('/')) {
      const prefix = inputRef.current.slice(1).toLowerCase();
      const matches = getCommands().filter(c => c.name.startsWith(prefix));
      if (matches.length === 1) {
        commitInput(`/${matches[0].name} `);
      }
      return;
    }

    if (phase === 'idle' && key.upArrow) {
      const inputs = chat.history.map(h => h.input).filter(Boolean);
      if (inputs.length === 0) return;

      if (historyIndex === -1) {
        setSavedInput(inputRef.current);
      }

      const newIndex = historyIndex === -1
        ? inputs.length - 1
        : Math.max(0, historyIndex - 1);

      setHistoryIndex(newIndex);
      commitInput(inputs[newIndex]);
      return;
    }

    if (phase === 'idle' && key.downArrow) {
      if (historyIndex === -1) return;

      const inputs = chat.history.map(h => h.input).filter(Boolean);
      const newIndex = historyIndex + 1;

      if (newIndex >= inputs.length) {
        setHistoryIndex(-1);
        commitInput(savedInput);
      } else {
        setHistoryIndex(newIndex);
        commitInput(inputs[newIndex]);
      }
      return;
    }

    if (ch && !key.ctrl && !key.meta) {
      const edit = insertAtCursor(inputRef.current, inputCursorRef.current, ch);
      commitInput(edit.text, edit.cursor);
    }
  };
  const forwardKey = useCallback<KeyHandler>((ch, key) => keyHandlerRef.current(ch, key), []);
  useInput(forwardKey, {});

  // Bracketed paste: keyed-stdin wraps terminals that speak DECSET 2004
  // emit the payload as 'paste' events — newlines are data, never Enter —
  // so a pasted multi-line message inserts into the input buffer whole, and
  // ONE Enter later submits (or queues, while busy) it as ONE message
  // instead of one conversation turn per line. A paste larger than one
  // chunk arrives as SEVERAL sequential fragments (see chunk-parser.ts
  // #56): each inserts in arrival order, concatenated they are the payload.
  // Terminals without paste markers (Windows conhost) emit the same event
  // via ChunkParser's bare-paste heuristic; typing is unaffected. A paste
  // over the paste-token threshold inserts only a
  // compact token; the full text goes to the content map and is expanded at
  // submit (see paste-token.ts).
  const { stdin } = useStdin();
  useEffect(() => {
    const emitter = stdin as
      | {
          on(name: 'paste', cb: (text: string) => void): unknown;
          off?(name: 'paste', cb: (text: string) => void): unknown;
        }
      | undefined;
    if (!emitter || typeof emitter.on !== 'function') return;
    const onPaste = (text: string) => {
      if (sshEntry.current) {
        appendSsh(text);
        dragFlush();
        return;
      }
      // Paste inserts ONLY where typing inserts: pickers and the permission
      // prompt swallow plain keys (their branches end in unconditional
      // returns), so paste must be dropped there too, not written into a
      // hidden buffer. Paste NEVER submits, enqueues, or answers a
      // permission prompt — that is by design, keep it.
      if (!PASTE_INSERT_PHASES.has(phaseRef.current)) return;
      const applied = applyPaste(text, inputRef.current, inputCursorRef.current, pasteIdRef.current);
      if (applied.stored) {
        pasteContentsRef.current.set(applied.stored.id, applied.stored.content);
        pasteIdRef.current++;
      }
      commitInput(applied.text, applied.cursor);
      // Same Bun flush nudge as the keystroke path: stdin-event updates
      // can otherwise miss the render flush.
      dragFlush();
    };
    emitter.on('paste', onPaste);
    return () => {
      emitter.off?.('paste', onPaste);
    };
  }, [stdin, commitInput, dragFlush, appendSsh]);

  // Live-region tail window: keep the interactive frame shorter than the
  // terminal or Ink falls back to clearing + repainting everything.
  // Wrapped-row budget (review finding: Ink counts folded screen rows, so
  // logical-line budgets blow on long CJK/diff lines): rows-15 with wide
  // chars measured at 2 columns, columns-2 for paddingX. The 15 counts the
  // fixed rows around the tail (turn echo, the three-line permission
  // question, input box + mode indicator, …).
  const liveTail = sliceLiveTail(
    chat.liveOutput,
    textTailBudget(stdout?.rows ?? 24, busy && phase === 'idle' && !!liveToolTail),
    (stdout?.columns ?? 80) - 2,
  );
  const toolTailView = renderToolTail(liveToolTail, stdout?.columns ?? 80);

  // Model picker: gateways list 300+ models. Draw a window around the cursor
  // so the highlighted row is always on screen and the frame fits the
  // terminal (rows - 12 leaves room for the header, the search line, the two
  // "… 还有 N 项" lines, the list note, the hint and the input box). The
  // list may have shrunk under the cursor while a search was typed.
  const pickRow = Math.min(pickCursor, pickMatches.length);
  const pickView = listWindow(pickMatches.length + 1, pickRow, Math.max(5, (stdout?.rows ?? 24) - 12));

  const promptLabel = phase === 'model_select'
    ? 'vendor> '
    : phase === 'model_pick'
      ? 'model> '
      : phase === 'model_name'
        ? pendingModel === null ? '自定义模型名> ' : '自定义模型名> '
        : phase === 'custom_baseurl'
          ? 'baseurl> '
          : phase === 'model_apikey'
            ? keyHint ? `apikey (回车沿用 ${keyHint})> ` : 'apikey (可留空)> '
            : phase === 'vendor_apikey'
              ? 'apikey (可留空)> '
            : phase === 'model_context_custom'
              ? 'context tokens> '
            : phase === 'search_apikey'
              ? 'search apikey> '
            : phase === 'permission'
              ? 'allow?> '
              : remoteStatus.active
                ? `${remoteStatus.id}> `
                : '> ';

  // ctrl+o panel. An index counts only while it still points at a folded
  // entry, so a history that was replaced underneath it leaves it closed.
  const expansionIndex =
    expansion === NOTHING_FOLDED
      ? NOTHING_FOLDED
      : expansion !== null && (chat.history[expansion]?.hiddenLines?.length ?? 0) > 0
        ? expansion
        : null;
  const expansionView =
    expansionIndex !== null && expansionIndex >= 0
      ? {
          title: expansionTitle(chat.history, expansionIndex),
          // Windowed like the live tail: the panel shares the frame with the
          // input box (6 rows) and its own "… +N lines" line.
          detail: windowedDetail(
            chat.history[expansionIndex]!.hiddenLines!,
            (stdout?.rows ?? 24) - 8,
            (stdout?.columns ?? 80) - 4,
          ),
        }
      : undefined;

  return (
    <Box flexDirection="column" paddingX={1}>
      <Static key={chat.generation} items={chat.history}>
        {(entry, i) => (
          <Box key={i} flexDirection="column">
            {entry.input && (
              <Box flexDirection="column">
                <Text color="gray" dimColor>{historyRule(stdout?.columns ?? 80)}</Text>
                <Box>
                  <Text color="green" bold>&gt; </Text>
                  <Text color={BRAND_GREEN} bold>{truncateEchoDisplay(entry.inputEcho ?? entry.input)}</Text>
                </Box>
                <Text color="gray" dimColor>{historyRule(stdout?.columns ?? 80)}</Text>
              </Box>
            )}
            {(entry.notice || entry.tokenLine) && (
              <Box marginLeft={2}>
                <Text color="gray" dimColor>{entry.notice ?? entry.tokenLine}</Text>
              </Box>
            )}
            {entry.output && (
              <Box marginLeft={2}>
                <Text>{entry.output}</Text>
              </Box>
            )}
            {entry.banner ? (
              <Box flexDirection="column" marginBottom={1}>
                <Text color={BRAND_GREEN} bold>{entry.banner.logo}</Text>
                <Box marginTop={1}>
                  <Text color="green" bold>Trans Code</Text>
                  <Text> v{VERSION}</Text>
                </Box>
                <Box>
                  <Text color="yellow">Model: </Text>
                  <Text>{entry.banner.model}</Text>
                </Box>
                <Box>
                  <Text color="yellow">Dir: </Text>
                  <Text>{entry.banner.dir}</Text>
                </Box>
                {entry.banner.remote && (
                  <Box>
                    <Text color={remoteStatus.environment === 'production' ? 'red' : 'green'} bold>
                      Remote: ⚠ {entry.banner.remote}
                    </Text>
                  </Box>
                )}
                <Box marginTop={1}>
                  <Text dimColor>Type "help" for available commands, "exit" to quit.</Text>
                </Box>
              </Box>
            ) : null}
          </Box>
        )}
      </Static>

      {busy && chat.turnInput && (
        <Box flexDirection="column">
          <Text color="gray" dimColor>{historyRule(stdout?.columns ?? 80)}</Text>
          <Box>
            <Text color="green" bold>&gt; </Text>
            <Text color={BRAND_GREEN} bold>{chat.turnInput}</Text>
          </Box>
          <Text color="gray" dimColor>{historyRule(stdout?.columns ?? 80)}</Text>
        </Box>
      )}
      {liveTail.hidden > 0 && (
        <Box marginLeft={2}>
          <Text color="gray" dimColor>… +{liveTail.hidden} lines</Text>
        </Box>
      )}
      {liveTail.visible && (
        <Box marginLeft={2}>
          <Text>{liveTail.visible}</Text>
        </Box>
      )}

      {expansionIndex === NOTHING_FOLDED && (
        <Box marginLeft={2} flexDirection="column">
          <Text color="yellow">没有折叠的回合。</Text>
          <Text color="gray" dimColor>任意键关闭</Text>
        </Box>
      )}
      {expansionView && (
        <Box marginLeft={2} flexDirection="column">
          <Text color="cyan" bold>{expansionView.title}</Text>
          <Text color="gray" dimColor>ctrl+o 收起 · ↑↓ 切换回合</Text>
          {expansionView.detail.hidden > 0 && (
            <Text color="gray" dimColor>… +{expansionView.detail.hidden} lines</Text>
          )}
          {expansionView.detail.visible && <Text>{expansionView.detail.visible}</Text>}
        </Box>
      )}

      {phase === 'permission' && pendingPermissionRef.current && (
        <Box marginLeft={2} flexDirection="column">
          <Text color={pendingPermissionRef.current.request.danger ? 'red' : 'yellow'}>
            ⚙ {pendingPermissionRef.current.request.title} ({pendingPermissionRef.current.request.kind}) — allow?
          </Text>
          <Text color="yellow">  y  允许这一次{pendingPermissionRef.current.request.danger ? '（回车不批准）' : ''}</Text>
          {!pendingPermissionRef.current.request.danger && pendingPermissionRef.current.request.alwaysRule && (
            <Text color="yellow">  a  本会话总是允许  {pendingPermissionRef.current.request.alwaysRule}</Text>
          )}
          <Text color="yellow">  n  拒绝</Text>
        </Box>
      )}

      {busy && phase === 'idle' && (
        <Box marginLeft={2} flexDirection="column">
          <Text dimColor>… {pendingRemoteCd.current ? `正在切换 ${pendingRemoteCd.current} 的工作目录` : 'generating'} {formatElapsed(busyElapsed)} (Esc to cancel)</Text>
          {liveTool && (
            <Text dimColor>
              ⚙{' '}
              {liveTool.title.length > 64 ? `${liveTool.title.slice(0, 64)}…` : liveTool.title}
              {' '}· call {liveTool.index} · {liveTool.ok}✓ {liveTool.fail}✗
            </Text>
          )}
          {busy && liveToolTail && toolTailView.visible && (
            <Box flexDirection="column">
              {toolTailView.header && <Text color="gray" dimColor>{toolTailView.header}</Text>}
              {toolTailView.visible.split('\n').map((line, i) => (
                <Text key={i} dimColor>{`│ ${line}`}</Text>
              ))}
            </Box>
          )}
        </Box>
      )}

      {phase === 'model_select' && (
        <Box flexDirection="column" marginLeft={2}>
          {models.map((m, i) => (
            <Box key={m.id}>
              <Text color={i === modelCursor ? 'cyan' : undefined}>
                {i === modelCursor ? '❯ ' : '  '}
                {m.id.padEnd(10)} {m.name}
              </Text>
              {(m.id === ctx.modelId || (m.id === 'custom' && isCustomModelSpec(ctx.modelId))) && (
                <Text color="yellow"> (current)</Text>
              )}
            </Box>
          ))}
          <Text color="gray" dimColor>↑↓ 选择厂商 · Enter 进入模型列表</Text>
        </Box>
      )}

      {phase === 'custom_list' && (
        <Box flexDirection="column" marginLeft={2}>
          <Text color="gray" dimColor>自定义模型 (↑↓ 选择 · Enter 使用 · d 删除 · Esc 返回)</Text>
          {customEntries.map((entry, i) => (
            <Box key={entry.spec}>
              <Text color={i === customCursor ? 'cyan' : undefined}>
                {i === customCursor ? '❯ ' : '  '}{entry.model}
              </Text>
              <Text color="gray" dimColor>  {entry.baseUrl}</Text>
            </Box>
          ))}
          <Text color={customCursor === customEntries.length ? 'cyan' : 'green'}>
            {customCursor === customEntries.length ? '❯ ' : '  '}+ 新建自定义模型…
          </Text>
          {deleteTarget && (
            <Text color="yellow">删除 {deleteTarget.model}（{deleteTarget.baseUrl}）？y 确认 · 其它键取消</Text>
          )}
          {customNotice && <Text color="yellow">{customNotice}</Text>}
        </Box>
      )}

      {phase === 'vendor_apikey' && vendorApiKeyNotice && (
        <Box marginLeft={2}>
          <Text color="yellow">{vendorApiKeyNotice}</Text>
        </Box>
      )}

      {phase === 'model_context' && (
        <Box flexDirection="column" marginLeft={2}>
          <Text color="gray" dimColor>上下文预算(↑↓ 选择 · Enter 确认 · Esc 跳过)</Text>
          {CONTEXT_BUDGET_CHOICES.map((choice, i) => (
            <Box key={choice.label}>
              <Text color={i === modelContextCursor ? 'cyan' : undefined}>
                {i === modelContextCursor ? '❯ ' : '  '}{choice.label}
              </Text>
            </Box>
          ))}
        </Box>
      )}

      {phase === 'search_provider' && (
        <Box flexDirection="column" marginLeft={2}>
          {SEARCH_PROVIDERS.map((p, i) => (
            <Box key={p}>
              <Text color={i === searchCursor ? 'cyan' : undefined}>
                {i === searchCursor ? '❯ ' : '  '}{p}
              </Text>
            </Box>
          ))}
          <Text color="gray" dimColor>↑↓ 选择搜索商 · Enter 下一步 · Esc 取消</Text>
        </Box>
      )}

      {phase === 'skills_select' && skillsListRef.current.length > 0 && (
        <Box flexDirection="column" marginLeft={2}>
          <Text color="gray" dimColor>
            技能(↑↓ 选择 · ←→ 翻页 · Enter 详情 · d 删除 · Esc 退出)第 {skillsPicker.page + 1}/
            {Math.max(1, Math.ceil(skillsListRef.current.length / skillsPageSize))} 页
          </Text>
          {pageSlice(skillsListRef.current, skillsPicker, skillsPageSize).map(({ item, index }) => (
            <Box key={item.baseDir}>
              <Text color={index === skillsPicker.cursor ? 'cyan' : undefined}>
                {index === skillsPicker.cursor ? '❯ ' : '  '}
                {item.name} ({item.source}{item.shadowedBy ? `→被 ${item.shadowedBy} 来源遮蔽` : ''}){'  '}
                {item.description.slice(0, 60)}
              </Text>
            </Box>
          ))}
          {skillsDeleteArmed && (
            <Text color="red">确认删除 {skillsListRef.current[skillsPicker.cursor]?.name}?(y/Enter 确认,其他键取消 — 目录可能被其他 agent 共享)</Text>
          )}
        </Box>
      )}

      {phase === 'skills_select' && skillsListRef.current.length === 0 && (
        <Box marginLeft={2}>
          <Text color="gray" dimColor>{'暂无技能。/skills install <目录 | git URL> [--project] 安装(任意键退出)'}</Text>
        </Box>
      )}

      {phase === 'skills_detail' && (() => {
        const entry = skillsListRef.current[skillsDetail];
        if (!entry) return null;
        let preview: string[] = [];
        try {
          preview = readFileSync(join(entry.baseDir, 'SKILL.md'), 'utf8').split('\n').slice(0, 20);
        } catch {}
        return (
          <Box flexDirection="column" marginLeft={2}>
            {detailLines(entry, preview).map((line, i) => (
              <Text key={i} color={i === 0 ? 'cyan' : undefined}>{line}</Text>
            ))}
            <Text color="gray" dimColor>(Esc 返回列表)</Text>
          </Box>
        );
      })()}

      {phase === 'session_select' && (
        <Box flexDirection="column" marginLeft={2}>
          <Text color="gray" dimColor>恢复对话 (↑↓ 选择 · Enter 恢复 · Esc 取消)</Text>
          {sessionPickerRef.current.map((session, i) => (
            <Box key={session.id}>
              <Text color={i === sessionCursor ? 'cyan' : undefined}>
                {i === sessionCursor ? '❯ ' : '  '}
                {i + 1}. {session.title} · {new Date(session.updatedAt).toLocaleString()} ·{' '}
                {session.model} · {session.messages.length} 条
              </Text>
            </Box>
          ))}
        </Box>
      )}

      {phase === 'model_pick' && (
        <Box flexDirection="column" marginLeft={2}>
          {pendingModel === null && customBaseDraft && (
            <Text color="gray" dimColor>自定义网关 {customBaseDraft} 的模型：</Text>
          )}
          {input && (
            <Text color="gray" dimColor>
              {pickMatches.length > 0
                ? `搜索「${input}」：${pickMatches.length} / ${pickOptions.length} 个模型`
                : `搜索「${input}」：没有匹配的模型 — 回车将输入内容作为模型名`}
            </Text>
          )}
          {pickView.before > 0 && (
            <Text color="gray" dimColor>… 还有 {pickView.before} 项（↑ 向上）</Text>
          )}
          {pickMatches.slice(pickView.start, pickView.end).map((name, offset) => {
            const i = pickView.start + offset;
            return (
              <Box key={name}>
                <Text color={i === pickRow ? 'cyan' : undefined}>
                  {i === pickRow ? '❯ ' : '  '}
                  {name}
                </Text>
              </Box>
            );
          })}
          {pickView.end > pickMatches.length && (
            <Box>
              <Text color={pickRow === pickMatches.length ? 'cyan' : 'gray'}>
                {pickRow === pickMatches.length ? '❯ ' : '  '}
                自定义模型名…
              </Text>
            </Box>
          )}
          {pickView.after > 0 && (
            <Text color="gray" dimColor>… 还有 {pickView.after} 项（↓ 向下）</Text>
          )}
          {pickLoading && <Text color="gray" dimColor>… 正在从网关获取实时模型列表</Text>}
          {!pickLoading && pickLive && <Text color="gray" dimColor>（网关实时列表）</Text>}
          {!pickLoading && !pickLive && (
            <Text color="gray" dimColor>（本地列表 · 保存 key 后显示线上实时列表）</Text>
          )}
          <Text color="gray" dimColor>↑↓ 选择模型 · Enter 确认 · 直接输入可筛选</Text>
        </Box>
      )}

      {phase === 'model_check' && (
        <Box marginLeft={2}>
          <Text dimColor>… 测试连通性（{pendingDisplayName}）</Text>
        </Box>
      )}

      {phase !== 'model_select' && phase !== 'session_select' && phase !== 'custom_list' && (
        <Box flexDirection="column">
          {inputQueue.length > 0 && (
            <Box flexDirection="column" marginLeft={2}>
              {inputQueue.map((item, i) => (
                <Text key={i} color="gray" dimColor>⏎ {queuePreview(item.text)}</Text>
              ))}
              {!busy && phase === 'idle' && (
                <Text color="gray" dimColor>(queued {inputQueue.length} — Enter 续发,Esc 清空)</Text>
              )}
            </Box>
          )}
          {todoPanel && (
            <Box marginLeft={2} flexDirection="column">
              {todoPanel.lines.map((line, i) => (
                <Text
                  key={i}
                  color={todoPanel.allDone ? 'green' : i === todoPanel.activeLine ? 'cyan' : undefined}
                  bold={i === todoPanel.activeLine}
                  dimColor={i !== todoPanel.activeLine && !todoPanel.allDone}
                >
                  {line}
                </Text>
              ))}
            </Box>
          )}
          {lastTokenLine && (
            // Same 2-column indent as the todo panel above and the landed
            // history copy below — a bare Text here sits flush-left and the
            // line visibly jumps left vs. its landed sibling (0.41.0 follow-up).
            <Box marginLeft={2}>
              <Text color="gray" dimColor>{lastTokenLine}</Text>
            </Box>
          )}
          <Text color="gray" dimColor>{historyRule(stdout?.columns ?? 80)}</Text>
          {sshLabel ? (
            <Text color="yellow">SSH 密码 {sshLabel}（Enter 连接 · Esc 取消）: {'*'.repeat(sshLength)}▌</Text>
          ) : <Box>
            <Text
              color={phase === 'idle' ? (remoteStatus.active ? (remoteStatus.environment === 'production' ? 'red' : 'green') : 'green') : 'yellow'}
              bold={remoteStatus.active}
            >
              {promptLabel}
            </Text>
            <InputEchoWithCursor phase={phase} input={input} cursor={inputCursor} />
          </Box>}
          <Text color="gray" dimColor>{historyRule(stdout?.columns ?? 80)}</Text>
          {/* Mode indicator: its own line, bottom-left of the input box. */}
          <Text>
            <Text color="gray" dimColor>mode: </Text>
            <Text color={MODE_COLOR[permMode]} bold>{permMode}</Text>
            <Text color="gray" dimColor> · (shift+tab to cycle) · model: </Text>
            <Text color="cyan" bold>{ctx.modelId}</Text>
            <Text color="gray" dimColor> · (ctrl+x to cycle) · esc to cancel</Text>
            {ctxPct !== null && (
              <>
                <Text color="gray" dimColor> · ctx </Text>
                <Text color={ctxPct >= 85 ? 'yellow' : undefined} dimColor={ctxPct < 85}>{ctxPct}%</Text>
              </>
            )}
          </Text>
          {/* Remote indicator: only when a remote session is active. Production
              environments get the loud warning color — operating the wrong
              server is the mistake this line exists to prevent. */}
          {remoteStatus.active && (
            <Text>
              <Text color="gray" dimColor>remote: </Text>
              <Text
                color={remoteStatus.environment === 'production' ? 'red' : 'green'}
                bold
              >
                {remoteStatus.environment === 'production' ? '⚠ ' : '● '}
                {remoteStatus.id}
              </Text>
              <Text color="gray" dimColor>
                {' '}({remoteStatus.label} · {remoteStatus.cwd})
              </Text>
              {remoteStatus.ids && remoteStatus.ids.length > 1 && (
                <>
                  <Text color="gray" dimColor> · others: </Text>
                  <Text color="gray">{remoteStatus.ids.filter(id => id !== remoteStatus.id).join(', ')}</Text>
                </>
              )}
              <Text color="gray" dimColor> · /remote disconnect to exit</Text>
            </Text>
          )}
        </Box>
      )}

      {remoteMenu?.hint && !slashDismissed && (
        <Box marginLeft={2}><Text color="gray" dimColor>{remoteMenu.hint}</Text></Box>
      )}
      {phase === 'idle' && slashCandidates.length > 0 && (
        <Box flexDirection="column" marginLeft={2}>
          {pageSlice(slashCandidates, slashPicker, PICKER_PAGE_SIZE).map(({ item, index }) => (
            // Keyed by name#position, not bare name (#65): a custom command
            // shadowing a builtin puts TWO rows of the same name in the
            // list — bare-name keys collide (React duplicate-key warning
            // + a latent list-diffing hazard). Position is the real identity
            // here: slashPicker.cursor indexes this same array.
            <Box key={`${item.name}#${index}`}>
              <Text color={index === slashPicker.cursor ? 'cyan' : 'gray'}>
                {index === slashPicker.cursor ? '❯ ' : '  '}
                {remoteMenu ? '' : '/'}{item.name.padEnd(remoteMenu ? 14 : 10)} {item.description}
              </Text>
            </Box>
          ))}
          <Text color="gray" dimColor>{slashHint}</Text>
        </Box>
      )}

      {phase === 'idle' && !busy && mentionActive && (
        <Box flexDirection="column" marginLeft={2}>
          {fileList === null ? (
            <Text color="gray" dimColor>… loading files</Text>
          ) : mentionCandidates.length === 0 ? (
            <Text color="gray" dimColor>no files match “{mention}”</Text>
          ) : (
            <>
              {pageSlice(mentionCandidates, mentionPicker, PICKER_PAGE_SIZE).map(({ item, index }) => (
                <Box key={item}>
                  <Text color={index === mentionPicker.cursor ? 'cyan' : 'gray'}>
                    {index === mentionPicker.cursor ? '❯ ' : '  '}
                    {item}
                  </Text>
                </Box>
              ))}
              <Text color="gray" dimColor>{mentionHint}</Text>
            </>
          )}
        </Box>
      )}

      {phase === 'idle' && !busy && dirActive && (
        <Box flexDirection="column" marginLeft={2}>
          {pageSlice(dirCandidates, dirPicker, PICKER_PAGE_SIZE).map(({ item, index }) => (
            <Box key={item}>
              <Text color={index === dirPicker.cursor ? 'cyan' : 'gray'}>
                {index === dirPicker.cursor ? '❯ ' : '  '}
                {item}
              </Text>
            </Box>
          ))}
          <Text color="gray" dimColor>{dirHint}</Text>
        </Box>
      )}

      {phase === 'idle' && !busy && modeActive && (
        <Box flexDirection="column" marginLeft={2}>
          {modeCandidates.map((cand, i) => (
            <Box key={cand.name}>
              <Text color={i === modeCursor ? 'cyan' : 'gray'}>
                {i === modeCursor ? '❯ ' : '  '}
                {cand.name.padEnd(10)} {cand.hint}{cand.current ? ' (current)' : ''}
              </Text>
            </Box>
          ))}
          <Text color="gray" dimColor>↑↓ navigate · tab/enter complete · esc close</Text>
        </Box>
      )}
    </Box>
  );
}
