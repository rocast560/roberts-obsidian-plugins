'use strict';

/*
 * RobTerminal v2 - a real terminal inside Obsidian.
 *
 * Rendering is xterm.js (vendored UMD, no CDN). The shell runs on a genuine
 * Windows ConPTY via node-pty, so PSReadLine, psmux, Claude Code, vim and
 * anything else that expects a terminal simply work.
 *
 * Architecture
 * ------------
 * node-pty is a native module. Loading it inside Obsidian would bind it to
 * Obsidian's Electron ABI and break on Obsidian updates, so it lives in a
 * separate host process (ptyhost.js) running under the system Node, talking
 * to us over a named pipe with a per-session token.
 *
 * That pipe is also why an elevated terminal can live in a pane: an elevated
 * process cannot inherit our stdio, but it can connect back to a pipe we
 * created. One UAC prompt, then a real admin shell in the workspace.
 */

const {
  Plugin,
  ItemView,
  Notice,
  PluginSettingTab,
  Setting,
  FileSystemAdapter,
  TFolder,
  Platform,
  setIcon,
  Menu,
  Scope,
  loadPrism,
  loadMathJax,
  renderMath,
  finishRenderMath,
} = require('obsidian');

const { spawn } = require('child_process');
const net = require('net');
const crypto = require('crypto');
const nodePath = require('path');
const fs = require('fs');
const { StringDecoder } = require('string_decoder');

const VIEW_TYPE_ROBTERM = 'rob-terminal-view';

const T_DATA = 0;
const T_CTL = 1;

/* ------------------------------------------------------------------ *
 * Settings
 * ------------------------------------------------------------------ */

const DEFAULT_SETTINGS = {
  defaultProfile: '',
  nodePath: '',
  splitDirection: 'horizontal',
  reuseExistingPane: false,
  fontSize: 13,
  fontFamily: '',
  scrollback: 5000,
  cursorStyle: 'block',
  cursorBlink: true,
  useWebgl: true,
  showRibbonIcon: true,
  confirmCloseWhileRunning: false,
  psmuxPrefix: 'ctrl+b',

  // AI chat
  claudePath: '',
  codexPath: '',
  claudePermission: 'auto',
  claudeModel: '',
  codexSandbox: '',
  codexModel: '',
  chatInputHistory: [],
  // Size of the side column (scratch note / side question), in % of the chat.
  chatSideWidth: 40,
  chatSideHeight: 46,

  // Voice input (speech-to-text server speaking the jarvis-voice stt protocol)
  sttPython: '',
  sttScript: '',
  voiceAutoSend: false,
};

/** How long a pressed psmux prefix keeps the next key routed to the shell. */
const PREFIX_WINDOW_MS = 2000;

/**
 * Default chords for this plugin's commands. Shared by registerCommands and
 * by the focus scope, which re-registers them while a terminal owns the
 * keyboard (see claimKeyboard).
 */
const DEFAULT_COMMAND_HOTKEYS = {
  'terminal-here': [{ modifiers: ['Mod', 'Alt'], key: '`' }],
  'terminal-vault-root': [{ modifiers: ['Mod', 'Alt', 'Shift'], key: '`' }],
  'terminal-admin': [{ modifiers: ['Mod', 'Alt'], key: 'A' }],
  'terminal-focus': [{ modifiers: ['Mod', 'Alt'], key: 'T' }],
  'external-here': [{ modifiers: ['Mod', 'Alt'], key: 'E' }],
  'restart-session': [{ modifiers: ['Mod', 'Alt'], key: 'R' }],
};

const MODIFIER_KEYS = new Set(['Control', 'Shift', 'Alt', 'Meta', 'AltGraph', 'CapsLock']);

/* ------------------------------------------------------------------ *
 * Small helpers
 * ------------------------------------------------------------------ */

function psQuote(value) {
  return "'" + String(value).replace(/'/g, "''") + "'";
}

function encodePs(script) {
  return Buffer.from(script, 'utf16le').toString('base64');
}

/** Finds an executable on PATH, plus any extra directories given. */
function which(exe, extraDirs) {
  const dirs = String(process.env.PATH || '').split(nodePath.delimiter);
  if (extraDirs) dirs.unshift.apply(dirs, extraDirs);
  for (const dir of dirs) {
    if (!dir) continue;
    const full = nodePath.join(dir, exe);
    try {
      if (fs.existsSync(full)) return full;
    } catch (_) { /* unreadable entry */ }
  }
  return null;
}

function exists(p) {
  try {
    return !!p && fs.existsSync(p);
  } catch (_) {
    return false;
  }
}

/** "ctrl+b" / "ctrl+space" / "ctrl+shift+a" -> {ctrl, alt, shift, key}. */
function parseKeyChord(spec) {
  if (!spec) return null;
  const chord = { ctrl: false, alt: false, shift: false, key: '' };
  for (const part of String(spec).toLowerCase().split('+')) {
    const p = part.trim();
    if (p === 'ctrl' || p === 'control') chord.ctrl = true;
    else if (p === 'alt') chord.alt = true;
    else if (p === 'shift') chord.shift = true;
    else if (p === 'space') chord.key = ' ';
    else if (p) chord.key = p;
  }
  return chord.key ? chord : null;
}

function matchesChord(evt, chord) {
  return evt.key.toLowerCase() === chord.key &&
    evt.ctrlKey === chord.ctrl &&
    evt.altKey === chord.alt &&
    evt.shiftKey === chord.shift &&
    !evt.metaKey;
}

/* ------------------------------------------------------------------ *
 * Runtime + shell discovery
 * ------------------------------------------------------------------ */

let cachedNode = null;

/**
 * The host needs a Node runtime. System Node is preferred because node-pty's
 * prebuilt binary was compiled for it. Obsidian's own Electron is the
 * fallback via ELECTRON_RUN_AS_NODE, which works only because node-pty is an
 * N-API module and therefore ABI-stable across runtimes.
 */
function discoverNode(override) {
  if (override && exists(override)) return { path: override, electron: false };
  if (cachedNode) return cachedNode;

  const extra = [];
  if (process.env.ProgramFiles) extra.push(nodePath.join(process.env.ProgramFiles, 'nodejs'));
  if (process.env.APPDATA) extra.push(nodePath.join(process.env.APPDATA, 'npm'));
  if (process.env.NVM_SYMLINK) extra.push(process.env.NVM_SYMLINK);

  const found = which('node.exe', extra);
  cachedNode = found
    ? { path: found, electron: false }
    : { path: process.execPath, electron: true };
  return cachedNode;
}

function windowsPowerShell() {
  const root = process.env.SystemRoot || 'C:\\Windows';
  return nodePath.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

/** Shell profiles, detected once per session. */
function detectProfiles() {
  const out = [];
  const pf = process.env.ProgramFiles;
  const local = process.env.LOCALAPPDATA;

  const pwsh = which('pwsh.exe', [
    pf ? nodePath.join(pf, 'PowerShell', '7') : null,
    local ? nodePath.join(local, 'Microsoft', 'WindowsApps') : null,
  ].filter(Boolean));
  if (pwsh) out.push({ id: 'pwsh', name: 'PowerShell 7', file: pwsh, args: ['-NoLogo'], icon: 'terminal' });

  const ps5 = windowsPowerShell();
  if (exists(ps5)) {
    out.push({ id: 'powershell', name: 'Windows PowerShell', file: ps5, args: ['-NoLogo'], icon: 'terminal' });
  }

  const psmux = which('psmux.exe');
  if (psmux) out.push({ id: 'psmux', name: 'psmux', file: psmux, args: [], icon: 'layout-grid' });

  const cmd = nodePath.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe');
  if (exists(cmd)) out.push({ id: 'cmd', name: 'Command Prompt', file: cmd, args: [], icon: 'square-terminal' });

  const gitBash = [
    pf ? nodePath.join(pf, 'Git', 'bin', 'bash.exe') : null,
    local ? nodePath.join(local, 'Programs', 'Git', 'bin', 'bash.exe') : null,
  ].find(exists);
  if (gitBash) out.push({ id: 'gitbash', name: 'Git Bash', file: gitBash, args: ['--login', '-i'], icon: 'git-branch' });

  const wsl = which('wsl.exe');
  if (wsl) out.push({ id: 'wsl', name: 'WSL', file: wsl, args: [], icon: 'square-terminal' });

  return out;
}

/* ------------------------------------------------------------------ *
 * Vendored xterm.js
 * ------------------------------------------------------------------ */

let XTERM = null;

function readVendor(pluginDir, file) {
  return fs.readFileSync(nodePath.join(pluginDir, 'vendor', file), 'utf8');
}

// The vendored bundles are UMD. Handing them a module/exports pair makes
// them take the CommonJS branch and hand the export straight back.
function runUmd(code, name) {
  const mod = { exports: {} };
  const fn = new Function(
    'module', 'exports', 'define', 'require',
    code + '\n//# sourceURL=robterm-vendor/' + name,
  );
  fn.call(window, mod, mod.exports, undefined, undefined);
  return mod.exports;
}

function loadXterm(pluginDir) {
  if (XTERM) return XTERM;

  const read = (file) => readVendor(pluginDir, file);
  const umd = runUmd;

  XTERM = {
    Terminal: umd(read('xterm.js'), 'xterm.js').Terminal,
    FitAddon: umd(read('addon-fit.js'), 'addon-fit.js').FitAddon,
    WebglAddon: umd(read('addon-webgl.js'), 'addon-webgl.js').WebglAddon,
    Unicode11Addon: umd(read('addon-unicode11.js'), 'addon-unicode11.js').Unicode11Addon,
    SearchAddon: umd(read('addon-search.js'), 'addon-search.js').SearchAddon,
    css: read('xterm.css'),
  };
  return XTERM;
}

function injectXtermCss(css) {
  if (document.getElementById('robterm-xterm-css')) return;
  const style = document.createElement('style');
  style.id = 'robterm-xterm-css';
  style.textContent = css;
  document.head.appendChild(style);
}

/** Reads the current Obsidian theme so the terminal matches the app. */
function obsidianTheme() {
  const cs = getComputedStyle(document.body);
  const v = (name, fallback) => {
    const raw = cs.getPropertyValue(name).trim();
    return raw || fallback;
  };
  return {
    background: v('--background-primary', '#1e1e1e'),
    foreground: v('--text-normal', '#dcdcdc'),
    cursor: v('--text-normal', '#dcdcdc'),
    cursorAccent: v('--background-primary', '#1e1e1e'),
    selectionBackground: v('--text-selection', 'rgba(80,130,200,.35)'),
    black: '#1e1e1e',
    red: '#cd3131',
    green: '#0dbc79',
    yellow: '#e5e510',
    blue: '#2472c8',
    magenta: '#bc3fbc',
    cyan: '#11a8cd',
    white: '#cccccc',
    brightBlack: '#767676',
    brightRed: '#f14c4c',
    brightGreen: '#23d18b',
    brightYellow: '#f5f543',
    brightBlue: '#3b8eea',
    brightMagenta: '#d670d6',
    brightCyan: '#29b8db',
    brightWhite: '#f2f2f2',
  };
}

/* ------------------------------------------------------------------ *
 * PTY bridge
 * ------------------------------------------------------------------ */

function frame(type, payload) {
  const head = Buffer.allocUnsafe(5);
  head.writeUInt8(type, 0);
  head.writeUInt32BE(payload.length, 1);
  return Buffer.concat([head, payload]);
}

/**
 * Owns one PTY host process and the named pipe to it.
 *
 * @param {object} opts
 * @param {string}  opts.pluginDir
 * @param {object}  opts.node        {path, electron}
 * @param {boolean} opts.elevated    launch the host through UAC
 * @param {(buf:Buffer)=>void}  opts.onData
 * @param {(msg:object)=>void}  opts.onControl
 * @param {(msg:string)=>void}  opts.onFailure
 */
class PtyBridge {
  constructor(opts) {
    this.opts = opts;
    this.server = null;
    this.socket = null;
    this.buf = Buffer.alloc(0);
    this.pending = [];
    this.connected = false;
    this.disposed = false;
    this.hostProcess = null;
    this.timer = 0;
  }

  start(spec) {
    this.spec = spec;
    const id = crypto.randomBytes(16).toString('hex');
    this.pipeName = '\\\\.\\pipe\\robterm-' + id;
    this.token = crypto.randomBytes(24).toString('hex');

    this.server = net.createServer((socket) => this.onConnection(socket));
    this.server.on('error', (err) => this.fail('pipe error: ' + err.message));
    this.server.listen(this.pipeName, () => this.launchHost());

    // UAC needs time for a human; a plain launch should be near-instant.
    const budget = this.opts.elevated ? 60000 : 15000;
    this.timer = window.setTimeout(() => {
      if (!this.connected) {
        this.fail(this.opts.elevated
          ? 'the elevated helper never connected (UAC declined?)'
          : 'the terminal host never connected');
      }
    }, budget);
  }

  hostScript() {
    return nodePath.join(this.opts.pluginDir, 'ptyhost.js');
  }

  launchHost() {
    const node = this.opts.node;
    const args = [this.hostScript(), this.pipeName, this.token];

    if (this.opts.elevated) {
      // Start-Process joins an -ArgumentList array with plain spaces, so pass
      // one pre-quoted string instead or any path with a space breaks.
      const argLine = args.map((a) => '"' + a + '"').join(' ');
      let launcher =
        `Start-Process -FilePath ${psQuote(node.path)} -Verb RunAs -WindowStyle Hidden ` +
        `-ArgumentList ${psQuote(argLine)}`;
      if (node.electron) {
        launcher = "$env:ELECTRON_RUN_AS_NODE='1'; " + launcher;
      }
      try {
        const child = spawn(
          windowsPowerShell(),
          ['-NoLogo', '-NoProfile', '-WindowStyle', 'Hidden', '-EncodedCommand', encodePs(launcher)],
          { detached: true, stdio: 'ignore', windowsHide: true },
        );
        child.unref();
      } catch (err) {
        this.fail('could not request elevation: ' + err.message);
      }
      return;
    }

    const env = Object.assign({}, process.env);
    if (node.electron) env.ELECTRON_RUN_AS_NODE = '1';
    else delete env.ELECTRON_RUN_AS_NODE;

    try {
      this.hostProcess = spawn(node.path, args, {
        env,
        windowsHide: true,
        stdio: ['ignore', 'ignore', 'pipe'],
      });
      let stderr = '';
      this.hostProcess.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
      this.hostProcess.on('error', (err) => this.fail('could not start host: ' + err.message));
      this.hostProcess.on('exit', (code) => {
        if (!this.connected && !this.disposed) {
          this.fail('host exited (' + code + ') ' + stderr.trim());
        }
      });
    } catch (err) {
      this.fail('could not start host: ' + err.message);
    }
  }

  onConnection(socket) {
    if (this.connected) {
      socket.destroy();
      return;
    }
    this.socket = socket;
    socket.on('data', (chunk) => this.onChunk(chunk));
    socket.on('error', () => { /* surfaced through close */ });
    socket.on('close', () => {
      if (!this.disposed) this.opts.onControl({ t: 'disconnected' });
    });
    // One client only; stop listening so nothing else can attach.
    try { this.server.close(); } catch (_) { /* already closing */ }
  }

  onChunk(chunk) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    for (;;) {
      if (this.buf.length < 5) return;
      const len = this.buf.readUInt32BE(1);
      if (this.buf.length < 5 + len) return;
      const type = this.buf.readUInt8(0);
      const payload = this.buf.subarray(5, 5 + len);
      this.buf = this.buf.subarray(5 + len);

      if (type === T_DATA) {
        this.opts.onData(payload);
        continue;
      }
      let msg;
      try { msg = JSON.parse(payload.toString('utf8')); } catch (_) { continue; }
      this.handleControl(msg);
    }
  }

  handleControl(msg) {
    if (msg.t === 'hello') {
      if (msg.token !== this.token) {
        this.fail('rejected a host with a bad token');
        return;
      }
      this.connected = true;
      window.clearTimeout(this.timer);
      this.sendControl(Object.assign({ t: 'spawn' }, this.spec));
      for (const buf of this.pending) this.sendData(buf);
      this.pending.length = 0;
    }
    this.opts.onControl(msg);
  }

  sendControl(obj) {
    if (!this.socket || this.socket.destroyed) return;
    this.socket.write(frame(T_CTL, Buffer.from(JSON.stringify(obj), 'utf8')));
  }

  sendData(buf) {
    if (!this.connected || !this.socket || this.socket.destroyed) {
      if (this.pending.length < 256) this.pending.push(buf);
      return;
    }
    this.socket.write(frame(T_DATA, buf));
  }

  write(text) {
    this.sendData(Buffer.from(text, 'utf8'));
  }

  /** xterm emits raw bytes as a latin1 string for mouse and paste sequences. */
  writeBinary(text) {
    const buf = Buffer.allocUnsafe(text.length);
    for (let i = 0; i < text.length; i++) buf[i] = text.charCodeAt(i) & 0xff;
    this.sendData(buf);
  }

  resize(cols, rows) {
    if (this.connected) this.sendControl({ t: 'resize', cols, rows });
  }

  clearPty() {
    if (this.connected) this.sendControl({ t: 'clear' });
  }

  fail(message) {
    if (this.disposed) return;
    this.opts.onFailure(message);
    this.dispose();
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    window.clearTimeout(this.timer);
    try { this.sendControl({ t: 'kill' }); } catch (_) { /* gone */ }
    try { if (this.socket) this.socket.end(); } catch (_) { /* gone */ }
    try { if (this.server) this.server.close(); } catch (_) { /* gone */ }
    // The host kills its own PTY when the pipe closes; this is only a
    // backstop for a host that never got that far.
    const proc = this.hostProcess;
    if (proc) {
      window.setTimeout(() => {
        try { proc.kill(); } catch (_) { /* already exited */ }
      }, 800);
    }
  }
}

/* ------------------------------------------------------------------ *
 * External windows
 * ------------------------------------------------------------------ */

function launchExternal(cwd, profile) {
  const local = process.env.LOCALAPPDATA;
  const wt = local ? nodePath.join(local, 'Microsoft', 'WindowsApps', 'wt.exe') : null;
  const fallback = () => {
    const child = spawn(profile.file, profile.args, {
      cwd, detached: true, stdio: 'ignore', windowsHide: false,
    });
    child.on('error', (err) => new Notice('RobTerminal: ' + err.message));
    child.unref();
  };
  try {
    if (!exists(wt)) {
      fallback();
      return;
    }
    const child = spawn(wt, ['-d', cwd, profile.file].concat(profile.args), {
      detached: true, stdio: 'ignore', windowsHide: false,
    });
    child.on('error', fallback);
    child.unref();
  } catch (err) {
    new Notice('RobTerminal: could not open external terminal - ' + err.message);
  }
}

function revealInExplorer(target) {
  try {
    const child = spawn('explorer.exe', [target], { detached: true, stdio: 'ignore', windowsHide: false });
    child.unref();
  } catch (err) {
    new Notice('RobTerminal: could not open Explorer - ' + err.message);
  }
}

/* ------------------------------------------------------------------ *
 * AI chat: Claude Code and Codex, driven headless, rendered as Markdown
 *
 * Each turn runs the real CLI once in print/exec mode with JSON event
 * output and the prompt on stdin, then resumes the same session on the next
 * turn (`claude -p --resume <id>`, `codex exec resume <id>`). So the chat is
 * the genuine agent with its tools, hooks and config - only the rendering
 * is ours: Obsidian's own Markdown renderer, so it follows the theme.
 * ------------------------------------------------------------------ */

const AGENTS = {
  claude: { id: 'claude', name: 'Claude', icon: 'sparkles' },
  codex: { id: 'codex', name: 'Codex', icon: 'bot' },
};

const CLAUDE_PERMISSIONS = [
  ['auto', 'Auto', 'A classifier approves safe tool calls'],
  ['acceptEdits', 'Accept edits', 'File edits allowed; other tools that need approval are denied'],
  ['plan', 'Plan', 'Read-only planning, no changes'],
  ['manual', 'Manual', 'Anything that would need approval is denied'],
  ['bypassPermissions', 'Bypass', 'Every tool call allowed without checks'],
];

const CLAUDE_MODELS = [
  ['', 'Default'],
  ['fable', 'Fable'],
  ['opus', 'Opus'],
  ['sonnet', 'Sonnet'],
  ['haiku', 'Haiku'],
];

const CODEX_SANDBOXES = [
  ['', 'Config', 'Whatever ~/.codex/config.toml says'],
  ['read-only', 'Read-only', 'Commands may read but not write'],
  ['workspace-write', 'Workspace', 'Writes allowed inside the working directory'],
  ['danger-full-access', 'Full access', 'No sandbox at all'],
];

const ANSI_RE = /\x1b\[[0-?]*[ -\/]*[@-~]|\x1b\][^\x07\x1b]*(\x07|\x1b\\)|\x1b[@-Z\\-_]/g;

function stripAnsi(s) {
  return String(s == null ? '' : s).replace(ANSI_RE, '');
}

function clip(s, max) {
  s = String(s == null ? '' : s);
  return s.length > max ? s.slice(0, max) + '\n… (' + (s.length - max) + ' more characters)' : s;
}

function newId() {
  return Date.now().toString(36) + '-' + crypto.randomBytes(4).toString('hex');
}

function findAgentExe(id, override) {
  if (override && exists(override)) return override;
  const home = process.env.USERPROFILE || '';
  const local = process.env.LOCALAPPDATA || '';
  const roaming = process.env.APPDATA || '';
  const extra = id === 'claude'
    ? [nodePath.join(home, '.local', 'bin'), nodePath.join(roaming, 'npm')]
    : [nodePath.join(local, 'Programs', 'OpenAI', 'Codex', 'bin'), nodePath.join(roaming, 'npm')];
  return which(id + '.exe', extra) || which(id + '.cmd', extra);
}

/** Kills a process and everything it started (agent shells, builds, ...). */
function killTree(pid) {
  if (!pid) return;
  try {
    const child = spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    child.on('error', () => { /* already gone */ });
  } catch (_) { /* already gone */ }
}

function relTime(ts) {
  const s = Math.round((Date.now() - ts) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return Math.round(s / 60) + 'm ago';
  if (s < 86400) return Math.round(s / 3600) + 'h ago';
  return Math.round(s / 86400) + 'd ago';
}

function shortPath(p) {
  const parts = String(p || '').split(/[\\/]/).filter(Boolean);
  return parts.length > 2 ? '…\\' + parts.slice(-2).join('\\') : String(p || '');
}

/* ---------------- one CLI turn ---------------- */

/**
 * Runs one agent turn: spawns the CLI, writes the prompt to stdin, and
 * reports each JSON line from stdout. The prompt goes over stdin so no
 * Windows argument quoting ever touches it.
 */
class AgentRun {
  constructor(o) {
    this.o = o;
    this.proc = null;
    this.stopped = false;
    this.done = false;
    this.stderr = '';
    this.lineBuf = '';
    this.decoder = new StringDecoder('utf8');
  }

  start() {
    const { exe, args, cwd, prompt } = this.o;
    const env = Object.assign({}, process.env);
    // Obsidian may itself have been launched from a Claude Code or psmux
    // session; none of those markers apply to a fresh agent run.
    for (const k of ['CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'ELECTRON_RUN_AS_NODE',
      'PSMUX_SESSION', 'PSMUX_TARGET_SESSION', 'PSMUX_PANE', 'TMUX', 'TMUX_PANE']) {
      delete env[k];
    }
    env.NO_COLOR = '1';
    const isScript = /\.(cmd|bat)$/i.test(exe);
    try {
      this.proc = spawn(exe, args, {
        cwd: exists(cwd) ? cwd : undefined,
        env,
        windowsHide: true,
        shell: isScript,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (err) {
      this.finish(-1, err.message);
      return;
    }
    this.proc.on('error', (err) => this.finish(-1, err.message));
    this.proc.stdout.on('data', (d) => this.onStdout(this.decoder.write(d)));
    this.proc.stderr.on('data', (d) => {
      if (this.stderr.length < 40000) this.stderr += d.toString('utf8');
    });
    this.proc.on('close', (code) => {
      this.onStdout(this.decoder.end() + '\n');
      this.finish(code, this.stderr);
    });
    this.proc.stdin.on('error', () => { /* process exited before reading */ });
    this.proc.stdin.end(prompt, 'utf8');
  }

  onStdout(text) {
    this.lineBuf += text;
    let nl;
    while ((nl = this.lineBuf.indexOf('\n')) >= 0) {
      const line = this.lineBuf.slice(0, nl).trim();
      this.lineBuf = this.lineBuf.slice(nl + 1);
      if (!line || line[0] !== '{') continue;
      let ev;
      try { ev = JSON.parse(line); } catch (_) { continue; }
      try { this.o.onEvent(ev); } catch (err) { console.error('RobTerminal chat event', err); }
    }
  }

  finish(code, stderr) {
    if (this.done) return;
    this.done = true;
    this.o.onExit(code, stderr, this.stopped);
  }

  stop() {
    this.stopped = true;
    if (this.proc && this.proc.pid) killTree(this.proc.pid);
  }
}

/* ---------------- events -> message parts ---------------- */

/**
 * Turns the two CLIs' event streams into one neutral list of parts:
 *   {kind:'text', text}                      Markdown answer text
 *   {kind:'thinking', text}                  reasoning summary
 *   {kind:'tool', id, name, input, output, status:'running'|'done'|'error'}
 *   {kind:'todo', items:[{text, done}]}
 *   {kind:'error', text}
 * No DOM in here; the panel renders whatever this produces.
 */
class TurnBuilder {
  constructor(turn, cb) {
    this.turn = turn;
    this.cb = cb;
    this.byId = new Map();
    this.blocks = new Map();
    this.streamed = new Set();
    this.curMsg = '';
  }

  addPart(part) {
    this.turn.parts.push(part);
    this.cb.onChange(part, true);
    return part;
  }

  changed(part) {
    if (part) this.cb.onChange(part, false);
  }

  toolPart(id, name, input) {
    let p = id ? this.byId.get(id) : null;
    if (p) return p;
    p = this.addPart({ kind: 'tool', id: id || newId(), name, input: input || {}, output: '', status: 'running' });
    if (id) this.byId.set(id, p);
    return p;
  }

  /* ---- Claude Code: --output-format stream-json --include-partial-messages ---- */

  claude(ev) {
    if (ev.session_id) this.cb.onSession(ev.session_id);
    if (ev.parent_tool_use_id) return; // subagent chatter stays inside its tool card
    switch (ev.type) {
      case 'system':
        if (ev.subtype === 'init' && ev.model) this.turn.model = ev.model;
        return;
      case 'stream_event':
        this.claudeStream(ev.event || {}, ev);
        return;
      case 'assistant':
        this.claudeAssistant(ev.message || {});
        return;
      case 'user':
        this.claudeUser(ev.message || {});
        return;
      case 'result':
        this.claudeResult(ev);
        return;
      default:
    }
  }

  claudeStream(e, ev) {
    if (e.type === 'message_start') {
      this.curMsg = (e.message && e.message.id) || ev.api_message_id || this.curMsg;
      return;
    }
    const mid = ev.api_message_id || this.curMsg;
    const key = mid + ':' + e.index;
    if (e.type === 'content_block_start') {
      const b = e.content_block || {};
      if (b.type === 'text') {
        const p = this.addPart({ kind: 'text', text: b.text || '' });
        this.blocks.set(key, p);
        this.streamed.add(mid);
      } else if (b.type === 'tool_use' || b.type === 'server_tool_use') {
        const p = this.toolPart(b.id, b.name, null);
        p._json = '';
        this.blocks.set(key, p);
      }
      return;
    }
    if (e.type === 'content_block_delta') {
      const p = this.blocks.get(key);
      const d = e.delta || {};
      if (!p) return;
      if (d.type === 'text_delta' && p.kind === 'text') {
        p.text += d.text || '';
        this.changed(p);
      } else if (d.type === 'input_json_delta' && p.kind === 'tool') {
        p._json = (p._json || '') + (d.partial_json || '');
      }
      return;
    }
    if (e.type === 'content_block_stop') {
      const p = this.blocks.get(key);
      if (p && p.kind === 'tool' && p._json) {
        try { p.input = JSON.parse(p._json); } catch (_) { /* full input arrives with the assistant event */ }
        this.changed(p);
      }
    }
  }

  claudeAssistant(msg) {
    for (const b of msg.content || []) {
      if (b.type === 'text') {
        // Already streamed through deltas; only a non-streaming CLI needs this.
        if (!this.streamed.has(msg.id) && b.text) this.addPart({ kind: 'text', text: b.text });
      } else if (b.type === 'tool_use' || b.type === 'server_tool_use') {
        const p = this.toolPart(b.id, b.name, b.input);
        p.input = b.input || p.input;
        this.changed(p);
      }
    }
  }

  claudeUser(msg) {
    if (!Array.isArray(msg.content)) return;
    for (const b of msg.content) {
      if (b.type !== 'tool_result') continue;
      const p = this.byId.get(b.tool_use_id);
      if (!p) continue;
      p.output = clip(flattenToolContent(b.content), 30000);
      p.status = b.is_error ? 'error' : 'done';
      this.changed(p);
    }
  }

  claudeResult(ev) {
    this.turn.meta = {
      ms: ev.duration_ms,
      cost: ev.total_cost_usd,
      turns: ev.num_turns,
    };
    const failed = ev.is_error || (ev.subtype && ev.subtype !== 'success');
    const hasText = this.turn.parts.some((p) => p.kind === 'text' && p.text.trim());
    if (failed) {
      const why = ev.result || (Array.isArray(ev.errors) ? ev.errors.join('\n') : '') || ev.subtype || 'the turn failed';
      this.addPart({ kind: 'error', text: String(why) });
    } else if (!hasText && ev.result) {
      this.addPart({ kind: 'text', text: String(ev.result) });
    }
  }

  /* ---- Codex: codex exec --json ---- */

  codex(ev) {
    switch (ev.type) {
      case 'thread.started':
        if (ev.thread_id) this.cb.onSession(ev.thread_id);
        return;
      case 'item.started':
      case 'item.updated':
      case 'item.completed':
        if (ev.item) this.codexItem(ev.item, ev.type === 'item.completed');
        return;
      case 'turn.completed':
        this.turn.meta = Object.assign({}, this.turn.meta, { usage: ev.usage });
        return;
      case 'turn.failed':
        this.addPart({ kind: 'error', text: (ev.error && ev.error.message) || 'the turn failed' });
        return;
      case 'error':
        this.addPart({ kind: 'error', text: ev.message || 'error' });
        return;
      default:
    }
  }

  codexItem(it, completed) {
    let p = this.byId.get(it.id);
    const remember = (part) => { this.byId.set(it.id, part); return part; };
    switch (it.type) {
      case 'agent_message':
        if (!p) p = remember(this.addPart({ kind: 'text', text: '' }));
        p.text = it.text || '';
        break;
      case 'reasoning':
        if (!it.text) return;
        if (!p) p = remember(this.addPart({ kind: 'thinking', text: '' }));
        p.text = it.text;
        break;
      case 'command_execution':
        p = this.toolPart(it.id, 'Shell', { command: it.command });
        p.output = clip(stripAnsi(it.aggregated_output || ''), 30000);
        if (completed || it.status === 'completed' || it.status === 'failed' || it.status === 'declined') {
          p.exitCode = it.exit_code;
          p.status = it.exit_code === 0 && it.status !== 'failed' && it.status !== 'declined' ? 'done' : 'error';
        }
        break;
      case 'file_change':
        p = this.toolPart(it.id, 'Edit files', { changes: it.changes || [] });
        p.input = { changes: it.changes || [] };
        if (completed) p.status = it.status === 'failed' ? 'error' : 'done';
        break;
      case 'mcp_tool_call': {
        p = this.toolPart(it.id, (it.server ? it.server + '.' : '') + (it.tool || 'tool'), it.arguments || {});
        if (it.result) p.output = clip(flattenToolContent(it.result.content || it.result), 30000);
        if (it.error) p.output = String(it.error.message || it.error);
        if (completed || it.status === 'completed' || it.status === 'failed') {
          p.status = it.status === 'failed' || it.error ? 'error' : 'done';
        }
        break;
      }
      case 'web_search':
        p = this.toolPart(it.id, 'Web search', { query: it.query });
        if (completed) p.status = 'done';
        break;
      case 'todo_list':
        if (!p) p = remember(this.addPart({ kind: 'todo', items: [] }));
        p.items = (it.items || []).map((t) => ({ text: t.text, done: !!t.completed }));
        break;
      case 'error':
        if (!p) p = remember(this.addPart({ kind: 'error', text: it.message || 'error' }));
        break;
      default:
        p = this.toolPart(it.id, it.type || 'item', it);
        if (completed) p.status = 'done';
    }
    this.changed(p);
  }

  /* ---- end of turn ---- */

  finish(code, stderr, stopped) {
    for (const p of this.turn.parts) {
      if (p.kind === 'tool' && p.status === 'running') {
        p.status = stopped ? 'error' : 'done';
        this.changed(p);
      }
    }
    if (stopped) {
      this.turn.status = 'stopped';
      return;
    }
    const hasError = this.turn.parts.some((p) => p.kind === 'error');
    if (code !== 0 && !hasError) {
      const tail = stripAnsi(stderr || '').trim().split(/\r?\n/).slice(-25).join('\n');
      this.addPart({ kind: 'error', text: (tail || 'the CLI exited with code ' + code) });
    }
    if (!this.turn.parts.length) this.addPart({ kind: 'error', text: 'No output from the CLI.' });
    this.turn.status = this.turn.parts.some((p) => p.kind === 'error') ? 'error' : 'done';
  }
}

function flattenToolContent(content) {
  if (content == null) return '';
  if (typeof content === 'string') return stripAnsi(content);
  if (Array.isArray(content)) {
    return content.map((c) => {
      if (typeof c === 'string') return c;
      if (c && c.type === 'text') return c.text || '';
      if (c && c.type === 'image') return '[image]';
      return JSON.stringify(c);
    }).join('\n');
  }
  if (typeof content === 'object' && typeof content.text === 'string') return content.text;
  try { return JSON.stringify(content, null, 2); } catch (_) { return String(content); }
}

/** One-line summary for a tool card. */
function toolSummary(name, input) {
  const i = input || {};
  const base = (p) => nodePath.basename(String(p || ''));
  if (i.command) return String(i.command).split('\n')[0];
  if (i.file_path) return base(i.file_path);
  if (i.notebook_path) return base(i.notebook_path);
  if (i.pattern) return String(i.pattern);
  if (i.url) return String(i.url);
  if (i.query) return String(i.query);
  if (i.description) return String(i.description);
  if (Array.isArray(i.todos)) return i.todos.length + ' todos';
  if (Array.isArray(i.changes)) {
    return i.changes.map((c) => (c.kind ? c.kind + ' ' : '') + base(c.path)).join(', ');
  }
  for (const v of Object.values(i)) if (typeof v === 'string' && v) return v.split('\n')[0];
  return '';
}

function fence(text, lang) {
  const t = String(text == null ? '' : text);
  let ticks = '```';
  while (t.includes(ticks)) ticks += '`';
  return ticks + (lang || '') + '\n' + t + '\n' + ticks;
}

function langFor(file) {
  const ext = nodePath.extname(String(file || '')).slice(1).toLowerCase();
  const map = { js: 'javascript', mjs: 'javascript', cjs: 'javascript', ts: 'typescript', py: 'python',
    ps1: 'powershell', psm1: 'powershell', sh: 'bash', md: 'markdown', yml: 'yaml', rs: 'rust',
    cs: 'csharp', kt: 'kotlin', rb: 'ruby', h: 'c', hpp: 'cpp', cc: 'cpp', typ: 'typst' };
  return map[ext] || ext;
}

/** Markdown for an expanded tool card: what was asked, then what came back. */
function toolBodyMarkdown(part) {
  const i = part.input || {};
  const out = [];
  const name = String(part.name || '');
  if (i.command) {
    out.push(fence(i.command, /bash/i.test(name) ? 'bash' : 'powershell'));
  } else if (i.old_string !== undefined && i.new_string !== undefined) {
    const minus = String(i.old_string).split('\n').map((l) => '- ' + l).join('\n');
    const plus = String(i.new_string).split('\n').map((l) => '+ ' + l).join('\n');
    out.push('`' + (i.file_path || '') + '`', fence(minus + '\n' + plus, 'diff'));
  } else if (Array.isArray(i.edits) && i.file_path) {
    out.push('`' + i.file_path + '`');
    for (const e of i.edits) {
      out.push(fence(String(e.old_string || '').split('\n').map((l) => '- ' + l).join('\n') + '\n' +
        String(e.new_string || '').split('\n').map((l) => '+ ' + l).join('\n'), 'diff'));
    }
  } else if (i.content !== undefined && i.file_path) {
    out.push('`' + i.file_path + '`', fence(clip(i.content, 20000), langFor(i.file_path)));
  } else if (Array.isArray(i.todos)) {
    out.push(i.todos.map((t) => '- [' + (t.status === 'completed' ? 'x' : ' ') + '] ' +
      (t.status === 'in_progress' ? '**' + t.content + '**' : t.content)).join('\n'));
  } else if (Array.isArray(i.changes)) {
    out.push(i.changes.map((c) => '- ' + (c.kind || 'change') + ' `' + c.path + '`').join('\n'));
  } else if (Object.keys(i).length) {
    out.push(fence(JSON.stringify(i, null, 2), 'json'));
  }
  if (part.output) {
    const label = part.exitCode !== undefined && part.exitCode !== null ? 'Output (exit ' + part.exitCode + ')' : 'Output';
    out.push('**' + label + '**', fence(part.output, ''));
  }
  return out.join('\n\n');
}

/* ---------------- chat Markdown ---------------- *
 * Chat answers do not go through Obsidian's renderer: that one applies the vault
 * theme and every plugin's post-processors (Code Styler and so on), so answers
 * looked like notes. They are rendered here with marked (vendored) into plain
 * HTML, and styles.css gives them one fixed, chat-app look. Raw HTML in an
 * answer is shown as text, and only safe link schemes become links.
 */

let MARKED = null;

const escHtml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;').replace(/'/g, '&#39;');

const PRISM_ALIAS = {
  sh: 'bash', shell: 'bash', zsh: 'bash', console: 'bash',
  ps: 'powershell', ps1: 'powershell', pwsh: 'powershell',
  py: 'python', js: 'javascript', ts: 'typescript', yml: 'yaml',
  html: 'markup', xml: 'markup', svg: 'markup', 'c++': 'cpp', cs: 'csharp', 'c#': 'csharp',
  rs: 'rust', md: 'markdown', vhd: 'vhdl', asm: 'nasm',
};

function highlightCode(text, lang) {
  const Prism = window.Prism;
  const id = PRISM_ALIAS[lang] || lang;
  if (!Prism || !id || !Prism.languages || !Prism.languages[id]) return escHtml(text);
  try {
    return Prism.highlight(text, Prism.languages[id], id);
  } catch (_) {
    return escHtml(text);
  }
}

function mathHtml(tex, display) {
  const tag = display ? 'div' : 'span';
  return '<' + tag + ' class="robchat-math" data-display="' + (display ? 1 : 0) + '" data-tex="' +
    escHtml(tex.trim()) + '"></' + tag + '>';
}

const MD_EXTENSIONS = [
  {
    name: 'mathBlock',
    level: 'block',
    start(src) { const m = /\$\$|\\\[/.exec(src); return m ? m.index : undefined; },
    tokenizer(src) {
      const m = /^\$\$([\s\S]+?)\$\$[ \t]*(?:\n+|$)/.exec(src) || /^\\\[([\s\S]+?)\\\][ \t]*(?:\n+|$)/.exec(src);
      if (m) return { type: 'mathBlock', raw: m[0], text: m[1] };
      return undefined;
    },
    renderer(t) { return mathHtml(t.text, true) + '\n'; },
  },
  {
    name: 'mathInline',
    level: 'inline',
    start(src) { const m = /\$|\\\(|\\\[/.exec(src); return m ? m.index : undefined; },
    tokenizer(src) {
      let m = /^\$\$([\s\S]+?)\$\$/.exec(src) || /^\\\[([\s\S]+?)\\\]/.exec(src);
      if (m) return { type: 'mathInline', raw: m[0], text: m[1], display: true };
      // $x$ but not prices: no space just inside the dollars, no digit right after.
      m = /^\\\(([\s\S]+?)\\\)/.exec(src) || /^\$(?![\s$])((?:\\\$|[^$\n])+?)(?<![\s\\])\$(?!\d)/.exec(src);
      if (m) return { type: 'mathInline', raw: m[0], text: m[1], display: false };
      return undefined;
    },
    renderer(t) { return mathHtml(t.text, t.display); },
  },
  {
    name: 'wikilink',
    level: 'inline',
    start(src) { const i = src.indexOf('[['); return i < 0 ? undefined : i; },
    tokenizer(src) {
      const m = /^\[\[([^\]\n|]+)(?:\|([^\]\n]+))?\]\]/.exec(src);
      if (m) return { type: 'wikilink', raw: m[0], target: m[1].trim(), label: (m[2] || m[1]).trim() };
      return undefined;
    },
    renderer(t) {
      return '<a class="internal-link" data-href="' + escHtml(t.target) + '" href="#">' + escHtml(t.label) + '</a>';
    },
  },
];

const MD_RENDERER = {
  code({ text, lang, raw }) {
    const language = String(lang || '').trim().split(/\s+/)[0].toLowerCase();
    if (language === 'scratch') return scratchCardHtml(text, raw);
    return '<div class="robchat-code"><div class="robchat-code-head"><span class="robchat-code-lang">' +
      escHtml(language || 'text') + '</span></div><pre><code>' + highlightCode(text, language) +
      '</code></pre></div>\n';
  },
  html({ text, block }) {
    if (/^<br\s*\/?>$/i.test(text.trim())) return '<br>';
    return block ? '<p>' + escHtml(text) + '</p>\n' : escHtml(text);
  },
  link({ href, title, tokens }) {
    const label = this.parser.parseInline(tokens);
    const url = String(href || '').trim();
    const tip = title ? ' title="' + escHtml(title) + '"' : '';
    if (/^(https?:|mailto:)/i.test(url)) {
      return '<a class="external-link" href="' + escHtml(url) + '"' + tip + ' target="_blank" rel="noopener">' + label + '</a>';
    }
    if (url && !/^[a-z][a-z0-9+.-]*:/i.test(url)) {
      let target = url;
      try { target = decodeURI(url); } catch (_) { /* keep it as written */ }
      return '<a class="internal-link" data-href="' + escHtml(target) + '" href="#"' + tip + '>' + label + '</a>';
    }
    return label;
  },
  image({ href, text }) {
    const url = String(href || '').trim();
    if (/^(https?:|data:image\/)/i.test(url)) return '<img src="' + escHtml(url) + '" alt="' + escHtml(text || '') + '">';
    return escHtml(text || '');
  },
};

function loadMarked(pluginDir) {
  if (MARKED) return MARKED;
  const { Marked } = runUmd(readVendor(pluginDir, 'marked.umd.js'), 'marked.umd.js');
  MARKED = new Marked({ gfm: true, breaks: false });
  MARKED.use({ extensions: MD_EXTENSIONS, renderer: MD_RENDERER });
  return MARKED;
}

/** Loads Obsidian's Prism and MathJax once, for highlighting and math in chat. */
let chatLibs = null;
function loadChatLibs() {
  if (!chatLibs) {
    chatLibs = Promise.all([
      Promise.resolve().then(() => loadPrism()).catch(() => null),
      Promise.resolve().then(() => loadMathJax()).catch(() => null),
    ]);
  }
  return chatLibs;
}

async function renderMd(pluginDir, markdown, el) {
  await loadChatLibs();
  el.innerHTML = loadMarked(pluginDir).parse(markdown);
  let math = false;
  el.querySelectorAll('.robchat-math').forEach((node) => {
    const tex = node.getAttribute('data-tex') || '';
    const display = node.getAttribute('data-display') === '1';
    try {
      const out = renderMath(tex, display);
      out.addClass(display ? 'robchat-math-block' : 'robchat-math-inline');
      node.replaceWith(out);
      math = true;
    } catch (_) {
      node.textContent = display ? '$$' + tex + '$$' : '$' + tex + '$';
    }
  });
  if (math) {
    try { await finishRenderMath(); } catch (_) { /* math stays unstyled */ }
  }
}

/** Gives every code block a copy button, and every table a scroll wrapper. */
function decorateCodeBlocks(root) {
  root.querySelectorAll('.robchat-code').forEach((box) => {
    const head = box.querySelector('.robchat-code-head');
    const code = box.querySelector('code');
    if (!head || !code || head.querySelector('.robchat-copy-code')) return;
    const btn = head.createEl('button', { cls: 'robchat-copy-code', attr: { 'aria-label': 'Copy code' } });
    const show = (icon, label) => {
      btn.empty();
      setIcon(btn.createSpan({ cls: 'robchat-copy-icon' }), icon);
      btn.createSpan({ text: label });
    };
    show('copy', 'Copy');
    btn.addEventListener('click', (evt) => {
      evt.preventDefault();
      evt.stopPropagation();
      navigator.clipboard.writeText(code.innerText.replace(/\n$/, ''));
      show('check', 'Copied');
      window.setTimeout(() => show('copy', 'Copy'), 1400);
    });
  });
  root.querySelectorAll('table').forEach((table) => {
    if (table.parentElement && table.parentElement.hasClass('robchat-table-wrap')) return;
    const wrap = document.createElement('div');
    wrap.className = 'robchat-table-wrap';
    table.replaceWith(wrap);
    wrap.appendChild(table);
  });
  root.querySelectorAll('.robchat-scard-icon').forEach((el) => {
    if (!el.firstChild) setIcon(el, SCRATCH_ICON);
  });
}

/* ---------------- scratch note helpers ----------------
 *
 * The scratch note is a temporary Markdown note beside a chat. While it is
 * open, every prompt carries it (in full when it changed since the agent last
 * saw it), plus one rule: to change the note, answer with the whole new note
 * in a ```scratch fenced block. The panel lifts that block into the note and
 * the transcript shows a small card in its place.
 */

const SCRATCH_ICON = 'sticky-note';
const ASK_ICON = 'message-circle';

const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})[ \t]*scratch\b[^`]*$/i;
const FENCE_CLOSE_RE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;

/** Every ```scratch block in an answer: [{from, to, text, closed}] (line indexes). */
function scratchBlocks(md) {
  const lines = String(md || '').replace(/\r/g, '').split('\n');
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const open = FENCE_OPEN_RE.exec(lines[i]);
    if (!open) continue;
    const fence = open[1];
    const body = [];
    let closed = false;
    let j = i + 1;
    for (; j < lines.length; j++) {
      const close = FENCE_CLOSE_RE.exec(lines[j]);
      if (close && close[1][0] === fence[0] && close[1].length >= fence.length) { closed = true; break; }
      body.push(lines[j]);
    }
    out.push({ from: i, to: Math.min(j, lines.length - 1), text: body.join('\n'), closed });
    i = j;
  }
  return out;
}

/** The last ```scratch block in an answer, or null. */
function extractScratch(md) {
  const blocks = scratchBlocks(md);
  return blocks.length ? blocks[blocks.length - 1] : null;
}

/** An answer with its ```scratch blocks taken out. */
function stripScratch(md) {
  const blocks = scratchBlocks(md);
  if (!blocks.length) return String(md || '');
  const lines = String(md || '').replace(/\r/g, '').split('\n');
  const keep = lines.filter((_, i) => !blocks.some((b) => i >= b.from && i <= b.to));
  return keep.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

/** Fences text so that no backtick run inside it can close the fence. */
function fenceFor(text, lang) {
  let longest = 0;
  for (const m of String(text).matchAll(/`+/g)) longest = Math.max(longest, m[0].length);
  const ticks = '`'.repeat(Math.max(3, longest + 1));
  return ticks + (lang || '') + '\n' + text + '\n' + ticks;
}

function scratchCardHtml(text, raw) {
  const closed = /\n[ \t]*(`{3,}|~{3,})[ \t]*\n*$/.test(String(raw || ''));
  const lines = String(text || '').split('\n').filter((l) => l.trim()).length;
  return '<div class="robchat-scard' + (closed ? '' : ' is-open') + '" data-scratch="' + escHtml(text || '') + '">' +
    '<span class="robchat-scard-icon"></span>' +
    '<span class="robchat-scard-label"><span class="robchat-scard-live">Writing the scratch note…</span>' +
    '<span class="robchat-scard-done">Updated the scratch note</span></span>' +
    '<span class="robchat-scard-meta">' + lines + (lines === 1 ? ' line' : ' lines') + '</span>' +
    '<button class="robchat-scard-open" aria-label="Show this version in the scratch note">Show</button></div>\n';
}

/** What a prompt carries while the scratch note is open. */
function scratchPrompt(text, fresh) {
  if (!fresh) {
    return '<scratch-note status="unchanged">The scratch note is still open and unchanged since you last saw it. ' +
      'Same rules: to change it, reply with the complete new note in one ```scratch block.</scratch-note>\n\n';
  }
  return [
    '<scratch-note>',
    'The user has a temporary scratch note open next to this chat: a working draft (notes, a summary, an outline) ' +
      'that they refine with you during this session. It is not a file, and it is thrown away when they close it.',
    '',
    'Current content:',
    text.trim() ? fenceFor(text, 'markdown') : '(empty)',
    '',
    'Rules:',
    '- When the user asks you to write, add to, change, shorten, reorganise or clean up the notes (they may say ' +
      '"scratch", "scratch note", "notes" or "pad"), reply with the COMPLETE updated note inside one fenced block ' +
      'whose info string is `scratch`: a line with ```scratch, the note, then a line with ```. If the note itself ' +
      'contains ``` fences, open and close the scratch block with four or more backticks instead.',
    '- The plugin moves that block into the scratch note and shows only a small card in the chat, so keep any ' +
      'comment outside the block and short.',
    '- Never write the scratch note to a file and never use tools to edit it.',
    '- If the request is not about the notes, answer normally and leave the scratch note alone.',
    '</scratch-note>',
    '',
    '',
  ].join('\n');
}

/** What the first prompt of a side question carries. */
function quotePrompt(q, forked) {
  const where = q.source === 'note'
    ? 'in the note "' + q.path + '"' + (q.line ? ' (line ' + q.line + ')' : '')
    : q.source === 'scratch' ? 'in the scratch note'
      : forked ? 'in this conversation (just above)' : 'in a chat answer';
  const out = [
    'This is a side question. The user highlighted this passage ' + where + ':',
    '',
    '<highlighted>',
    q.text,
    '</highlighted>',
    '',
  ];
  if (q.context && !forked) {
    out.push('For context, the full ' + (q.source === 'note' ? 'note' : 'message') + ' it comes from:', '',
      '<context>', clip(q.context, 12000), '</context>', '');
  }
  out.push('Answer the question below about the highlighted passage. Keep it focused, and fairly short unless they ask for more.',
    '', 'Question: ');
  return out.join('\n');
}

/**
 * `codex exec` arguments. verb: '' (new session), 'resume' or 'fork'; id is the
 * session to resume or fork. The prompt always comes on stdin ('-').
 */
function codexArgs(chat, verb, id) {
  const args = ['exec'];
  if (verb) args.push(verb);
  args.push('--json', '--skip-git-repo-check');
  if (chat.model) args.push('-m', chat.model);
  if (chat.perm) args.push('-c', 'sandbox_mode="' + chat.perm + '"');
  if (verb && id) args.push(id);
  args.push('-');
  return args;
}

/** A fork that failed because the main session is gone (Claude or Codex wording). */
const FORK_MISSING_RE = /no rollout found|no conversation found|(session|thread)[^\n]*not found/i;

/** True when Claude Code has a saved session file for this id under this cwd. */
function claudeSessionExists(cwd, id) {
  if (!id || !cwd) return false;
  const dir = String(cwd).replace(/[^a-zA-Z0-9]/g, '-');
  return exists(nodePath.join(process.env.USERPROFILE || '', '.claude', 'projects', dir, id + '.jsonl'));
}

function wordCount(text) {
  const m = String(text || '').match(/[^\s#>*_`|-]+/g);
  return m ? m.length : 0;
}

/** Plain text of one chat message (answers without their scratch blocks). */
function messageText(m) {
  if (!m) return '';
  if (m.role === 'user') return m.text || '';
  return stripScratch((m.parts || []).filter((p) => p.kind === 'text').map((p) => p.text).join('\n\n'));
}

/* ---------------- chat storage ---------------- */

/** Chats live as one JSON file each under <plugin>/chats, outside data.json. */
class ChatStore {
  constructor(dir) {
    this.dir = dir;
    this.index = null;
    this.pending = new Map();
    this.timer = 0;
  }

  file(id) {
    return nodePath.join(this.dir, id + '.json');
  }

  loadIndex() {
    if (this.index) return this.index;
    this.index = new Map();
    let names = [];
    try { names = fs.readdirSync(this.dir); } catch (_) { return this.index; }
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      try {
        const c = JSON.parse(fs.readFileSync(nodePath.join(this.dir, name), 'utf8'));
        if (c && c.id) this.index.set(c.id, ChatStore.summary(c));
      } catch (_) { /* skip a damaged file */ }
    }
    return this.index;
  }

  static summary(c) {
    return { id: c.id, agent: c.agent, title: c.title, cwd: c.cwd, updated: c.updated || 0 };
  }

  list(agent) {
    return Array.from(this.loadIndex().values())
      .filter((c) => c.agent === agent)
      .sort((a, b) => b.updated - a.updated);
  }

  load(id) {
    if (!id || !/^[a-z0-9-]+$/i.test(id)) return null;
    try { return JSON.parse(fs.readFileSync(this.file(id), 'utf8')); } catch (_) { return null; }
  }

  save(chat) {
    if (!chat.messages.length) return;
    chat.updated = Date.now();
    this.loadIndex().set(chat.id, ChatStore.summary(chat));
    this.pending.set(chat.id, chat);
    window.clearTimeout(this.timer);
    this.timer = window.setTimeout(() => this.flush(false), 500);
  }

  serialize(chat) {
    return JSON.stringify(chat, (k, v) => (k && k[0] === '_' ? undefined : v));
  }

  flush(sync) {
    window.clearTimeout(this.timer);
    const chats = Array.from(this.pending.values());
    this.pending.clear();
    if (!chats.length) return;
    try { fs.mkdirSync(this.dir, { recursive: true }); } catch (_) { /* exists */ }
    for (const chat of chats) {
      const data = this.serialize(chat);
      if (sync) {
        try { fs.writeFileSync(this.file(chat.id), data, 'utf8'); } catch (err) { console.error('RobTerminal chat save', err); }
      } else {
        fs.writeFile(this.file(chat.id), data, 'utf8', (err) => {
          if (err) console.error('RobTerminal chat save', err);
        });
      }
    }
  }

  remove(id) {
    this.pending.delete(id);
    this.loadIndex().delete(id);
    try { fs.unlinkSync(this.file(id)); } catch (_) { /* never saved */ }
  }
}

/* ---------------- voice ---------------- */

function defaultSttPaths() {
  const dir = nodePath.join(process.env.USERPROFILE || '', 'Desktop', 'jarvis-voice');
  const python = nodePath.join(dir, '.venv', 'Scripts', 'python.exe');
  const script = nodePath.join(dir, 'stt_server.py');
  return exists(python) && exists(script) ? { python, script } : { python: '', script: '' };
}

/**
 * Long-lived speech-to-text process. Protocol (jarvis-voice stt_server.py):
 *   startup  -> {"ready": true, "desc": "..."}\n
 *   request  <- {"n": <samples>}\n + n little-endian int16 samples at 16 kHz
 *   reply    -> {"text": "..."}\n
 */
class SttServer {
  constructor(python, script) {
    this.python = python;
    this.script = script;
    this.proc = null;
    this.ready = null;
    this.queue = [];
    this.buf = '';
    this.desc = '';
  }

  start() {
    if (this.ready) return this.ready;
    this.ready = new Promise((resolve, reject) => {
      const env = Object.assign({}, process.env, { PYTHONUNBUFFERED: '1', PYTHONIOENCODING: 'utf-8' });
      // Without a bigger CUDA cache the first GPU transcription costs ~15 s.
      if (!env.CUDA_CACHE_MAXSIZE) env.CUDA_CACHE_MAXSIZE = '4294967296';
      delete env.ELECTRON_RUN_AS_NODE;
      let proc;
      try {
        proc = spawn(this.python, [this.script], {
          cwd: nodePath.dirname(this.script), env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
        });
      } catch (err) {
        this.ready = null;
        reject(err);
        return;
      }
      this.proc = proc;
      let errText = '';
      proc.stderr.on('data', (d) => { errText = (errText + d.toString('utf8')).slice(-4000); });
      proc.stdout.on('data', (d) => {
        this.buf += d.toString('utf8');
        let nl;
        while ((nl = this.buf.indexOf('\n')) >= 0) {
          const line = this.buf.slice(0, nl).trim();
          this.buf = this.buf.slice(nl + 1);
          let msg;
          try { msg = JSON.parse(line); } catch (_) { continue; }
          if (msg.ready) {
            this.desc = msg.desc || '';
            resolve(this.desc);
          } else if (msg.text !== undefined) {
            const w = this.queue.shift();
            if (w) w.resolve(String(msg.text || '').trim());
          }
        }
      });
      proc.stdin.on('error', () => { /* surfaced through close */ });
      const die = (why) => {
        if (this.proc !== proc) return;
        this.proc = null;
        this.ready = null;
        const err = new Error(why);
        reject(err);
        for (const w of this.queue.splice(0)) w.reject(err);
      };
      proc.on('error', (err) => die('speech server failed: ' + err.message));
      proc.on('close', (code) => {
        const tail = errText.trim().split(/\r?\n/).slice(-3).join(' ');
        die('speech server exited (' + code + ')' + (tail ? ': ' + tail : ''));
      });
    });
    return this.ready;
  }

  async transcribe(pcm16) {
    await this.start();
    const proc = this.proc;
    if (!proc) throw new Error('speech server is not running');
    return new Promise((resolve, reject) => {
      this.queue.push({ resolve, reject });
      proc.stdin.write(JSON.stringify({ n: pcm16.length }) + '\n');
      proc.stdin.write(Buffer.from(pcm16.buffer, pcm16.byteOffset, pcm16.byteLength));
    });
  }

  dispose() {
    const proc = this.proc;
    this.proc = null;
    this.ready = null;
    if (!proc) return;
    try { proc.stdin.end(); } catch (_) { /* gone */ }
    window.setTimeout(() => { try { proc.kill(); } catch (_) { /* gone */ } }, 500);
  }
}

/** Records the microphone and hands back 16 kHz mono int16 PCM. */
class MicRecorder {
  async start() {
    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
    const Ctx = window.AudioContext || window.webkitAudioContext;
    this.ctx = new Ctx();
    this.rate = this.ctx.sampleRate;
    this.chunks = [];
    this.level = 0;
    this.src = this.ctx.createMediaStreamSource(this.stream);
    this.node = this.ctx.createScriptProcessor(4096, 1, 1);
    this.node.onaudioprocess = (e) => {
      const d = e.inputBuffer.getChannelData(0);
      this.chunks.push(new Float32Array(d));
      let s = 0;
      for (let i = 0; i < d.length; i++) s += d[i] * d[i];
      this.level = Math.sqrt(s / d.length);
    };
    this.src.connect(this.node);
    this.node.connect(this.ctx.destination);
  }

  release() {
    try { this.src.disconnect(); } catch (_) { /* gone */ }
    try { this.node.disconnect(); } catch (_) { /* gone */ }
    if (this.stream) for (const t of this.stream.getTracks()) t.stop();
    if (this.ctx) this.ctx.close().catch(() => { /* closed */ });
  }

  stop() {
    this.release();
    let total = 0;
    for (const c of this.chunks) total += c.length;
    const all = new Float32Array(total);
    let off = 0;
    for (const c of this.chunks) { all.set(c, off); off += c.length; }
    const mono = resampleTo16k(all, this.rate);
    const pcm = new Int16Array(mono.length);
    for (let i = 0; i < mono.length; i++) {
      const v = Math.max(-1, Math.min(1, mono[i]));
      pcm[i] = v < 0 ? v * 0x8000 : v * 0x7fff;
    }
    return pcm;
  }
}

/** Box-filter decimation: averages each output sample's source window. */
function resampleTo16k(f32, rate) {
  if (!rate || rate === 16000) return f32;
  const ratio = rate / 16000;
  const n = Math.floor(f32.length / ratio);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const a = Math.floor(i * ratio);
    const b = Math.max(a + 1, Math.min(f32.length, Math.floor((i + 1) * ratio)));
    let s = 0;
    for (let j = a; j < b; j++) s += f32[j];
    out[i] = s / (b - a);
  }
  return out;
}

/* ---------------- chat panel (DOM) ---------------- */

/**
 * One agent's chat inside a RobTerminal pane: header, rendered transcript
 * and a terminal-style composer. Claude and Codex each get their own panel,
 * so switching between them keeps both conversations (and any running turn).
 */
class ChatPanel {
  /**
   * @param {object} [opts]  {sub: true, host, quote} builds a side-question
   *   chat (SubChat) inside `host`, the main panel that owns the side column.
   */
  constructor(view, agentId, parentEl, opts) {
    this.view = view;
    this.plugin = view.plugin;
    this.app = view.app;
    this.agent = AGENTS[agentId];
    this.opts = opts || {};
    this.isSub = !!this.opts.sub;
    this.host = this.opts.host || this;
    this.chat = null;
    this.run = null;
    this.rec = null;
    this.histPos = -1;
    this.dirty = new Set();
    this.flushTimer = 0;
    this.tick = 0;
    this.scratch = null; // ScratchPad, main panel only
    this.sub = null; // SubChat, main panel only
    this.scratchSeen = new Map(); // chat id -> scratch rev that chat's agent last saw
    this.build(parentEl);
    this.setChat(this.initialChat());
  }

  initialChat() {
    const saved = this.view.chatIds && this.view.chatIds[this.agent.id];
    const loaded = saved ? this.plugin.chatStore.load(saved) : null;
    return loaded || this.blankChat();
  }

  /** Saves the chat to disk; side questions are never saved. */
  persist(chat) {
    this.plugin.chatStore.save(chat);
  }

  blankChat() {
    const s = this.plugin.settings;
    const claude = this.agent.id === 'claude';
    return {
      id: newId(),
      agent: this.agent.id,
      title: '',
      cwd: this.view.cwd,
      sessionId: '',
      model: claude ? s.claudeModel : s.codexModel,
      perm: claude ? s.claudePermission : s.codexSandbox,
      created: Date.now(),
      updated: Date.now(),
      messages: [],
    };
  }

  /* ---- layout ---- */

  build(parentEl) {
    this.el = parentEl.createDiv({ cls: 'robchat robchat-hidden' });

    const head = this.el.createDiv({ cls: 'robchat-head' });
    this.titleBtn = head.createEl('button', { cls: 'robchat-title-btn' });
    this.titleBtn.addEventListener('click', (evt) => this.showHistoryMenu(evt));
    head.createDiv({ cls: 'robterm-spacer' });
    this.modelChip = head.createEl('button', { cls: 'robchat-chip' });
    this.modelChip.addEventListener('click', (evt) => this.showModelMenu(evt));
    this.permChip = head.createEl('button', { cls: 'robchat-chip' });
    this.permChip.addEventListener('click', (evt) => this.showPermMenu(evt));
    this.scratchBtn = head.createEl('button', {
      cls: 'robterm-btn robchat-scratch-btn',
      attr: { 'aria-label': 'Scratch note: temporary notes ' + this.agent.name + ' can write and refine (gone when you close it)' },
    });
    setIcon(this.scratchBtn, SCRATCH_ICON);
    this.scratchBtn.addEventListener('click', () => this.toggleScratch());
    const newBtn = head.createEl('button', { cls: 'robterm-btn', attr: { 'aria-label': 'New chat' } });
    setIcon(newBtn, 'plus');
    newBtn.addEventListener('click', () => { this.newChat(); this.focus(); });

    // Body: the conversation, plus a side column for the scratch note and a
    // side question. Wide panes put the column on the right, narrow ones on top.
    this.bodyEl = this.el.createDiv({ cls: 'robchat-body' });
    const s = this.plugin.settings;
    this.bodyEl.style.setProperty('--robchat-side-w', (s.chatSideWidth || 40) + '%');
    this.bodyEl.style.setProperty('--robchat-side-h', (s.chatSideHeight || 46) + '%');
    this.mainEl = this.bodyEl.createDiv({ cls: 'robchat-main' });
    this.scrollEl = this.mainEl.createDiv({ cls: 'robchat-scroll' });
    this.msgsEl = this.scrollEl.createDiv({ cls: 'robchat-msgs' });
    this.msgsEl.addEventListener('click', (evt) => this.onTranscriptClick(evt));
    this.setupScroll();
    this.buildComposer(this.mainEl);
    this.buildSide();
    this.buildPill();
  }

  // Pinned to the bottom until the user scrolls up. While pinned, any growth
  // (async Markdown, streaming, expanded cards) re-pins through the
  // ResizeObserver. Auto-scrolls only ever move down, so any upward move is
  // the user and releases the pin; reaching the bottom again re-pins.
  setupScroll() {
    this.stuck = true;
    this.lastTop = 0;
    this.scrollEl.addEventListener('wheel', (evt) => {
      if (evt.deltaY < 0) this.stuck = false;
    }, { passive: true });
    this.scrollEl.addEventListener('scroll', () => {
      this.trackScroll();
      this.host.hidePill();
    });
    this.growObserver = new ResizeObserver(() => { if (this.stuck) this.scrollToBottom(true); });
    this.growObserver.observe(this.msgsEl);
  }

  composerPlaceholder() {
    return 'Message ' + this.agent.name + '…';
  }

  composerHint() {
    return 'Enter send · Shift+Enter newline · Esc stop · Ctrl+Shift+M terminal';
  }

  buildComposer(parent) {
    const wrap = parent.createDiv({ cls: 'robchat-composer' });
    const row = wrap.createDiv({ cls: 'robchat-input-row' });
    row.createSpan({ cls: 'robchat-prompt', text: '❯' });
    this.input = row.createEl('textarea', {
      cls: 'robchat-input',
      attr: {
        rows: '1',
        spellcheck: 'false',
        placeholder: this.composerPlaceholder(),
      },
    });
    this.input.addEventListener('input', () => this.autosize());
    this.input.addEventListener('keydown', (evt) => this.onInputKey(evt));

    this.micBtn = row.createEl('button', { cls: 'robchat-icon-btn robchat-mic', attr: { 'aria-label': 'Voice input' } });
    setIcon(this.micBtn, 'mic');
    this.micBtn.addEventListener('click', (evt) => { evt.preventDefault(); this.toggleMic(); });

    this.sendBtn = row.createEl('button', { cls: 'robchat-icon-btn robchat-send', attr: { 'aria-label': 'Send (Enter)' } });
    setIcon(this.sendBtn, 'arrow-up');
    this.sendBtn.addEventListener('click', (evt) => {
      evt.preventDefault();
      if (this.run) this.stop();
      else this.submit();
    });

    const foot = wrap.createDiv({ cls: 'robchat-foot' });
    this.footLeft = foot.createSpan({ cls: 'robchat-foot-left' });
    foot.createDiv({ cls: 'robterm-spacer' });
    foot.createSpan({ cls: 'robchat-foot-hint', text: this.composerHint() });
  }

  /* ---- side column: scratch note + side question ---- */

  buildSide() {
    this.sideEl = this.bodyEl.createDiv({ cls: 'robchat-side robchat-hidden' });
    const grip = this.sideEl.createDiv({ cls: 'robchat-side-grip', attr: { 'aria-label': 'Drag to resize' } });
    grip.addEventListener('pointerdown', (evt) => this.dragSide(evt, grip));
    this.scratchSlot = this.sideEl.createDiv({ cls: 'robchat-side-slot robchat-hidden' });
    this.subSlot = this.sideEl.createDiv({ cls: 'robchat-side-slot robchat-side-sub robchat-hidden' });
  }

  layoutSide() {
    const hasScratch = !!this.scratch;
    const hasSub = !!this.sub;
    this.scratchSlot.toggleClass('robchat-hidden', !hasScratch);
    this.subSlot.toggleClass('robchat-hidden', !hasSub);
    this.sideEl.toggleClass('robchat-hidden', !hasScratch && !hasSub);
    this.sideEl.toggleClass('has-both', hasScratch && hasSub);
    this.scratchBtn.toggleClass('is-active', hasScratch);
    if (this.stuck) this.scrollToBottom(true);
  }

  /** Resizes the side column: width when it sits on the right, height on top. */
  dragSide(evt, grip) {
    evt.preventDefault();
    const stacked = getComputedStyle(this.bodyEl).flexDirection === 'column';
    const box = this.bodyEl.getBoundingClientRect();
    const s = this.plugin.settings;
    grip.setPointerCapture(evt.pointerId);
    grip.addClass('is-dragging');
    const move = (e) => {
      if (stacked) {
        const pct = Math.round(Math.min(78, Math.max(18, ((e.clientY - box.top) / box.height) * 100)));
        s.chatSideHeight = pct;
        this.bodyEl.style.setProperty('--robchat-side-h', pct + '%');
      } else {
        const pct = Math.round(Math.min(72, Math.max(22, ((box.right - e.clientX) / box.width) * 100)));
        s.chatSideWidth = pct;
        this.bodyEl.style.setProperty('--robchat-side-w', pct + '%');
      }
    };
    const up = () => {
      grip.removeClass('is-dragging');
      grip.removeEventListener('pointermove', move);
      grip.removeEventListener('pointerup', up);
      grip.removeEventListener('pointercancel', up);
      this.plugin.saveSettingsSoon();
    };
    grip.addEventListener('pointermove', move);
    grip.addEventListener('pointerup', up);
    grip.addEventListener('pointercancel', up);
  }

  ensureScratch(initial) {
    const host = this.host;
    if (!host.scratch) {
      host.scratch = new ScratchPad(host, host.scratchSlot, initial || '');
      host.layoutSide();
    }
    return host.scratch;
  }

  toggleScratch() {
    const host = this.host;
    if (host.scratch) host.closeScratch();
    else this.ensureScratch().focusIfEmpty();
  }

  /** Closes the scratch note. Its text stays restorable until Obsidian quits. */
  closeScratch(quiet) {
    const host = this.host;
    const pad = host.scratch;
    if (!pad) return;
    pad.commitEditor();
    const text = pad.text;
    pad.dispose();
    host.scratch = null;
    host.scratchSlot.empty();
    host.layoutSide();
    if (!text.trim()) return;
    this.plugin.stashScratch(text);
    if (quiet) return;
    const frag = document.createDocumentFragment();
    frag.appendChild(document.createTextNode('Scratch note closed. '));
    const undo = document.createElement('a');
    undo.textContent = 'Undo';
    undo.href = '#';
    frag.appendChild(undo);
    const notice = new Notice(frag, 7000);
    undo.addEventListener('click', (evt) => {
      evt.preventDefault();
      notice.hide();
      if (!host.el.isConnected) return;
      this.plugin.takeStashedScratch(text);
      const had = !!host.scratch;
      const again = host.ensureScratch(had ? '' : text);
      if (had) again.commit(text, 'restored');
      again.setEditing(false);
    });
  }

  /** A ```scratch card was clicked: show that version in the scratch note. */
  showScratchVersion(text) {
    const host = this.host;
    const had = !!host.scratch;
    const pad = host.ensureScratch(had ? '' : text);
    if (had && pad.text.trimEnd() !== String(text).trimEnd()) {
      pad.commitEditor();
      pad.commit(text, 'restored');
      new Notice('Scratch note set to that version. Undo in its toolbar brings back the newer one.', 5000);
    }
    pad.setEditing(false);
    pad.flash();
  }

  /** Opens a side question about a highlighted passage (main panel only). */
  askAbout(quote) {
    const host = this.host;
    if (host.sub) host.closeSub(true);
    host.sub = new SubChat(host, host.subSlot, quote);
    host.sideEl.removeClass('focus-scratch');
    host.layoutSide();
    window.setTimeout(() => { if (host.sub) host.sub.focus(); }, 30);
    return host.sub;
  }

  closeSub(keepFocus) {
    const host = this.host;
    const sub = host.sub;
    if (!sub) return;
    sub.dispose();
    sub.el.remove();
    host.sub = null;
    host.subSlot.empty();
    host.layoutSide();
    if (!keepFocus) host.focus();
  }

  /* ---- selection pill: highlight text, then Ask / Add to scratch ---- */

  buildPill() {
    this.pill = this.el.createDiv({ cls: 'robchat-pill robchat-hidden' });
    const pillBtn = (icon, label, tip, fn) => {
      const b = this.pill.createEl('button', { attr: { 'aria-label': tip } });
      setIcon(b.createSpan({ cls: 'robchat-pill-icon' }), icon);
      b.createSpan({ text: label });
      // Keep the selection alive through the click.
      b.addEventListener('mousedown', (evt) => evt.preventDefault());
      b.addEventListener('click', (evt) => {
        evt.preventDefault();
        evt.stopPropagation();
        fn();
      });
      return b;
    };
    this.pillAsk = pillBtn(ASK_ICON, 'Ask', 'Ask a side question about this', () => this.askFromSelection());
    this.pillAdd = pillBtn(SCRATCH_ICON, 'Add to scratch', 'Add this to the scratch note', () => this.addSelectionToScratch());
    const doc = this.el.ownerDocument || document;
    this.view.registerDomEvent(doc, 'mouseup', (evt) => {
      if (this.pill.contains(evt.target)) return;
      window.setTimeout(() => this.updatePill(), 0);
    });
    this.view.registerDomEvent(doc, 'selectionchange', () => {
      if (this.pill.hasClass('robchat-hidden')) return;
      const sel = doc.getSelection();
      if (!sel || sel.isCollapsed) this.hidePill();
    });
  }

  hidePill() {
    if (this.pill) this.pill.addClass('robchat-hidden');
    this.pillSel = null;
  }

  /** Where a selection sits: the transcript, the side chat or the scratch preview. */
  selectionZone(node) {
    const el = node && (node.nodeType === 1 ? node : node.parentElement);
    if (!el) return null;
    if (this.msgsEl.contains(el)) return { kind: 'chat', panel: this };
    if (this.sub && this.sub.msgsEl.contains(el)) return { kind: 'chat', panel: this.sub };
    if (this.sub && this.sub.quoteEl && this.sub.quoteEl.contains(el)) return { kind: 'quote', panel: this.sub };
    if (this.scratch && this.scratch.previewEl.contains(el)) return { kind: 'scratch' };
    return null;
  }

  updatePill() {
    if (!this.el.isConnected || this.el.hasClass('robchat-hidden')) return;
    const doc = this.el.ownerDocument || document;
    const sel = doc.getSelection();
    if (!sel || sel.isCollapsed || !sel.rangeCount) { this.hidePill(); return; }
    const text = sel.toString().trim();
    const range = sel.getRangeAt(0);
    const zone = text ? this.selectionZone(range.commonAncestorContainer) : null;
    if (!zone) { this.hidePill(); return; }
    this.pillSel = { text, zone, node: range.commonAncestorContainer };
    this.pillAdd.toggleClass('robchat-hidden', zone.kind === 'scratch');
    this.pill.removeClass('robchat-hidden');

    const rects = Array.from(range.getClientRects()).filter((r) => r.width || r.height);
    const first = rects[0] || range.getBoundingClientRect();
    const last = rects[rects.length - 1] || first;
    const box = this.el.getBoundingClientRect();
    const pw = this.pill.offsetWidth;
    const ph = this.pill.offsetHeight;
    let left = last.right - box.left - pw / 2;
    left = Math.max(6, Math.min(box.width - pw - 6, left));
    let top = last.bottom - box.top + 6;
    if (top + ph > box.height - 6) top = first.top - box.top - ph - 6;
    top = Math.max(4, top);
    this.pill.style.left = left + 'px';
    this.pill.style.top = top + 'px';
  }

  askFromSelection() {
    const s = this.pillSel;
    this.hidePill();
    if (!s) return;
    let quote;
    if (s.zone.kind === 'scratch') {
      // The scratch note itself already rides along with every prompt.
      quote = { text: s.text, source: 'scratch', label: 'From the scratch note', fork: true, context: '' };
    } else if (s.zone.kind === 'quote') {
      const q = s.zone.panel.opts.quote;
      quote = Object.assign({}, q, { text: s.text });
    } else {
      const panel = s.zone.panel;
      const msg = panel.messageForNode(s.node);
      const who = msg && msg.role === 'user' ? 'your message' : (AGENTS[msg && msg.agent] || this.agent).name + '’s answer';
      quote = {
        text: s.text,
        source: 'chat',
        label: 'From ' + who + (panel.isSub ? ' (side chat)' : ''),
        fork: panel === this,
        context: messageText(msg),
      };
    }
    const doc = this.el.ownerDocument || document;
    const sel = doc.getSelection();
    if (sel) sel.removeAllRanges();
    this.askAbout(quote);
  }

  addSelectionToScratch() {
    const s = this.pillSel;
    this.hidePill();
    if (!s) return;
    const doc = this.el.ownerDocument || document;
    const sel = doc.getSelection();
    if (sel) sel.removeAllRanges();
    this.ensureScratch().append(s.text, 'you');
  }

  /** The chat message whose row contains a DOM node. */
  messageForNode(node) {
    const el = node && (node.nodeType === 1 ? node : node.parentElement);
    const row = el && el.closest('.robchat-msg');
    if (!row || !this.chat) return null;
    return this.chat.messages.find((m) => m._el === row) || null;
  }

  show(visible) {
    this.el.toggleClass('robchat-hidden', !visible);
    if (visible && this.chat && this.chat.messages.length) this.scrollToBottom(true);
  }

  focus() {
    if (this.input) this.input.focus();
  }

  autosize() {
    this.input.style.height = 'auto';
    this.input.style.height = Math.min(this.input.scrollHeight, 220) + 'px';
  }

  /* ---- chat lifecycle ---- */

  setChat(chat) {
    this.chat = chat;
    if (!this.isSub) this.view.chatIds[this.agent.id] = chat.id;
    this.msgsEl.empty();
    if (!chat.messages.length) this.renderEmpty();
    for (const m of chat.messages) this.renderMessage(m);
    this.updateHeader();
    this.scrollToBottom(true);
    if (!this.isSub) this.view.requestSave();
  }

  newChat() {
    if (this.run) this.stop();
    this.setChat(this.blankChat());
  }

  updateHeader() {
    const c = this.chat;
    this.titleBtn.empty();
    const icon = this.titleBtn.createSpan({ cls: 'robchat-title-icon' });
    setIcon(icon, this.agent.icon);
    this.titleBtn.createSpan({ cls: 'robchat-title-text', text: c.title || 'New ' + this.agent.name + ' chat' });
    const caret = this.titleBtn.createSpan({ cls: 'robchat-title-caret' });
    setIcon(caret, 'chevron-down');
    this.titleBtn.setAttribute('aria-label', 'Chat history');

    const claude = this.agent.id === 'claude';
    this.modelChip.setText(c.model || 'default model');
    this.modelChip.setAttribute('aria-label', 'Model');
    const perms = claude ? CLAUDE_PERMISSIONS : CODEX_SANDBOXES;
    const perm = perms.find((p) => p[0] === (c.perm || '')) || perms[0];
    this.permChip.setText(perm[1]);
    this.permChip.setAttribute('aria-label', (claude ? 'Permissions: ' : 'Sandbox: ') + perm[2]);
    this.permChip.toggleClass('robchat-chip-warn', c.perm === 'bypassPermissions' || c.perm === 'danger-full-access');
    this.footLeft.setText(this.agent.name + ' · ' + shortPath(c.cwd) + (c.sessionId ? '' : ' · new session'));
    this.footLeft.setAttribute('aria-label', c.cwd);
  }

  showHistoryMenu(evt) {
    const menu = new Menu();
    menu.addItem((i) => i.setTitle('New chat').setIcon('plus').onClick(() => this.newChat()));
    const list = this.plugin.chatStore.list(this.agent.id).slice(0, 20);
    if (list.length) menu.addSeparator();
    for (const c of list) {
      menu.addItem((i) => {
        i.setTitle((c.title || 'Untitled') + '  ·  ' + relTime(c.updated))
          .setIcon(c.id === this.chat.id ? 'check' : 'message-square')
          .onClick(() => {
            if (c.id === this.chat.id) return;
            const chat = this.plugin.chatStore.load(c.id);
            if (!chat) { new Notice('RobTerminal: that chat file is gone.'); return; }
            if (this.run) this.stop();
            this.setChat(chat);
          });
      });
    }
    if (this.chat.messages.length) {
      menu.addSeparator();
      menu.addItem((i) => i.setTitle('Copy chat as Markdown').setIcon('copy').onClick(() => {
        navigator.clipboard.writeText(this.chatMarkdown());
        new Notice('Chat copied.');
      }));
      menu.addItem((i) => i.setTitle('Delete this chat').setIcon('trash').onClick(() => {
        if (this.run) this.stop();
        this.plugin.chatStore.remove(this.chat.id);
        this.setChat(this.blankChat());
      }));
    }
    menu.showAtMouseEvent(evt);
  }

  showModelMenu(evt) {
    const menu = new Menu();
    const claude = this.agent.id === 'claude';
    const options = claude ? CLAUDE_MODELS.slice() : [['', 'Default (config.toml)']];
    if (this.chat.model && !options.some((o) => o[0] === this.chat.model)) options.push([this.chat.model, this.chat.model]);
    for (const [value, label] of options) {
      menu.addItem((i) => i.setTitle(label).setIcon(value === (this.chat.model || '') ? 'check' : null)
        .onClick(() => this.setModel(value)));
    }
    menu.addSeparator();
    menu.addItem((i) => i.setTitle('Other: type /model <name>').setDisabled(true));
    menu.showAtMouseEvent(evt);
  }

  showPermMenu(evt) {
    const menu = new Menu();
    const claude = this.agent.id === 'claude';
    for (const [value, label, desc] of claude ? CLAUDE_PERMISSIONS : CODEX_SANDBOXES) {
      menu.addItem((i) => i.setTitle(label + ' — ' + desc).setIcon(value === (this.chat.perm || '') ? 'check' : null)
        .onClick(() => this.setPerm(value)));
    }
    menu.showAtMouseEvent(evt);
  }

  setModel(value) {
    this.chat.model = value;
    this.updateHeader();
    this.persist(this.chat);
  }

  setPerm(value) {
    this.chat.perm = value;
    this.updateHeader();
    this.persist(this.chat);
  }

  /* ---- composer ---- */

  onInputKey(evt) {
    evt.stopPropagation();
    if (evt.isComposing) return;
    const key = evt.key;
    if (key === 'Enter' && !evt.shiftKey && !evt.ctrlKey && !evt.altKey) {
      evt.preventDefault();
      this.submit();
      return;
    }
    if (key === 'Escape') {
      if (this.run) { evt.preventDefault(); this.stop(); }
      return;
    }
    if (evt.ctrlKey && evt.shiftKey && key.toLowerCase() === 'm') {
      evt.preventDefault();
      this.view.toggleSurface();
      return;
    }
    const hist = this.plugin.settings.chatInputHistory || [];
    const v = this.input.value;
    const caret = this.input.selectionStart;
    if (key === 'ArrowUp' && !v.slice(0, caret).includes('\n') && hist.length) {
      evt.preventDefault();
      this.histPos = Math.min(hist.length - 1, this.histPos + 1);
      this.setInput(hist[hist.length - 1 - this.histPos]);
    } else if (key === 'ArrowDown' && !v.slice(caret).includes('\n') && this.histPos >= 0) {
      evt.preventDefault();
      this.histPos -= 1;
      this.setInput(this.histPos >= 0 ? hist[hist.length - 1 - this.histPos] : '');
    }
  }

  setInput(text) {
    this.input.value = text;
    this.autosize();
    this.input.setSelectionRange(text.length, text.length);
  }

  remember(text) {
    const s = this.plugin.settings;
    const hist = (s.chatInputHistory || []).filter((h) => h !== text);
    hist.push(text);
    s.chatInputHistory = hist.slice(-200);
    this.histPos = -1;
    this.plugin.saveSettingsSoon();
  }

  submit() {
    const text = this.input.value.trim();
    if (!text) return;
    if (text.startsWith('!')) {
      this.remember(text);
      this.setInput('');
      this.view.runInDrawer(text.slice(1).trim());
      // Keep typing in the composer; click the drawer to type into the shell.
      window.setTimeout(() => this.focus(), 60);
      return;
    }
    if (text.startsWith('/') && this.slash(text)) {
      this.remember(text);
      this.setInput('');
      return;
    }
    if (this.run) {
      new Notice(this.agent.name + ' is still working — Esc stops it.');
      return;
    }
    this.remember(text);
    this.setInput('');
    this.send(text);
  }

  /** Our own slash commands. Anything else goes to the agent untouched. */
  slash(text) {
    const [cmd, ...rest] = text.slice(1).split(/\s+/);
    const arg = rest.join(' ').trim();
    switch (cmd.toLowerCase()) {
      case 'help':
        this.note([
          '**Chat commands**',
          '',
          '| Command | Does |',
          '| --- | --- |',
          '| `/new`, `/clear` | Start a fresh chat |',
          '| `/model <name>` | Model for this chat (`/model` alone resets it) |',
          '| `/perm <mode>` | ' + (this.agent.id === 'claude'
            ? 'Permission mode: ' + CLAUDE_PERMISSIONS.map((p) => '`' + p[0] + '`').join(', ')
            : 'Sandbox: ' + CODEX_SANDBOXES.filter((p) => p[0]).map((p) => '`' + p[0] + '`').join(', ')) + ' |',
          '| `/cd <dir>` | New chat in another directory |',
          '| `/scratch` | Show or hide the scratch note |',
          '| `/terminal`, `/claude`, `/codex` | Switch view |',
          '| `/drawer` | Show or hide the live terminal under the chat |',
          '| `/stop` | Stop the running turn |',
          '| `!<command>` | Run a command in the real terminal |',
          '',
          'Any other `/command` is passed to ' + this.agent.name + ' as-is.',
          '',
          '**Scratch note.** A temporary note beside the chat. ' + this.agent.name + ' sees it while it is open and ' +
            'rewrites it when you ask ("add that to my notes", "make the notes shorter"). Edit it yourself too; ' +
            'Undo steps back through versions. It is gone when you close it, unless you click *Save as note*.',
          '',
          '**Side questions.** Highlight text in an answer, the scratch note or a note (right-click → *Ask about ' +
            'selection*), then click **Ask**. A small side chat opens with the passage quoted, branched from this ' +
            'conversation, so the main chat stays clean.',
        ].join('\n'));
        return true;
      case 'scratch':
      case 'notes':
        this.toggleScratch();
        return true;
      case 'new':
      case 'clear':
        this.newChat();
        return true;
      case 'model':
        this.setModel(arg);
        this.note('Model: **' + (arg || 'default') + '**');
        return true;
      case 'perm':
      case 'permission':
      case 'sandbox': {
        const list = this.agent.id === 'claude' ? CLAUDE_PERMISSIONS : CODEX_SANDBOXES;
        const hit = list.find((p) => p[0].toLowerCase() === arg.toLowerCase() || p[1].toLowerCase() === arg.toLowerCase());
        if (!hit) {
          this.note('Unknown mode `' + arg + '`. Options: ' + list.map((p) => '`' + (p[0] || 'config') + '`').join(', '));
        } else {
          this.setPerm(hit[0]);
          this.note('Now **' + hit[1] + '**: ' + hit[2]);
        }
        return true;
      }
      case 'cd': {
        const dir = nodePath.resolve(this.chat.cwd || this.view.cwd, arg || this.view.cwd);
        if (!exists(dir)) { this.note('No such directory: `' + dir + '`'); return true; }
        this.view.cwd = dir;
        this.view.updateTitle();
        this.newChat();
        return true;
      }
      case 'terminal':
      case 'claude':
      case 'codex':
        this.view.setSurface(cmd.toLowerCase());
        return true;
      case 'drawer':
        this.view.toggleDrawer();
        return true;
      case 'stop':
        this.stop();
        return true;
      default:
        return false;
    }
  }

  /* ---- running a turn ---- */

  buildArgs(chat) {
    if (this.agent.id === 'claude') {
      const args = ['-p', '--output-format', 'stream-json', '--verbose', '--include-partial-messages',
        '--permission-mode', chat.perm || 'auto'];
      if (chat.model) args.push('--model', chat.model);
      if (chat.sessionId) args.push('--resume', chat.sessionId);
      return args;
    }
    return codexArgs(chat, chat.sessionId ? 'resume' : '', chat.sessionId);
  }

  /** Called after every finished turn; side questions use it to recover a failed fork. */
  afterTurn() { /* nothing for the main chat */ }

  /** What actually goes to the CLI: the typed text plus any scratch context. */
  buildPrompt(text, chat) {
    return this.scratchContext(chat) + text;
  }

  scratchContext(chat) {
    const pad = this.host.scratch;
    if (!pad) return '';
    pad.commitEditor();
    const fresh = !chat.sessionId || this.scratchSeen.get(chat.id) !== pad.rev;
    this.scratchSeen.set(chat.id, pad.rev);
    return scratchPrompt(pad.text, fresh);
  }

  send(text) {
    const chat = this.chat;
    const s = this.plugin.settings;
    if (!chat.cwd) chat.cwd = this.view.cwd;
    const prompt = this.buildPrompt(text, chat);
    if (!chat.messages.length) this.msgsEl.empty();
    if (!chat.title) chat.title = text.replace(/\s+/g, ' ').slice(0, 60);

    const user = { role: 'user', text, ts: Date.now() };
    if (this.host.scratch) user.scratch = true;
    chat.messages.push(user);
    this.renderMessage(user);

    const turn = { role: 'assistant', agent: this.agent.id, parts: [], status: 'running', ts: Date.now() };
    chat.messages.push(turn);
    this.renderMessage(turn, true);
    this.updateHeader();
    this.scrollToBottom(true);

    const exe = findAgentExe(this.agent.id, this.agent.id === 'claude' ? s.claudePath : s.codexPath);
    const builder = new TurnBuilder(turn, {
      onChange: (part, isNew) => {
        if (isNew) {
          part._live = true;
          this.appendPart(turn, part);
        } else {
          this.markDirty(part);
        }
      },
      onSession: (id) => {
        if (id && chat.sessionId !== id) {
          chat.sessionId = id;
          if (this.chat === chat) this.updateHeader();
        }
      },
    });

    if (!exe) {
      builder.addPart({ kind: 'error', text: 'Could not find `' + this.agent.id + '.exe`. Set its path under Settings → RobTerminal → AI chat.' });
      turn.status = 'error';
      this.finishTurn(turn);
      return;
    }

    const run = new AgentRun({
      exe,
      args: this.buildArgs(chat),
      cwd: chat.cwd,
      prompt,
      onEvent: (ev) => (this.agent.id === 'claude' ? builder.claude(ev) : builder.codex(ev)),
      onExit: (code, stderr, stopped) => {
        builder.finish(code, stderr, stopped);
        if (this.run === run) this.run = null;
        this.setRunning(false);
        this.finishTurn(turn);
        this.applyScratch(turn, chat);
        this.persist(chat);
        this.afterTurn(turn, chat, user, stopped);
      },
    });
    this.run = run;
    this.setRunning(true);
    this.persist(chat);
    run.start();
  }

  /** While an answer streams a ```scratch block, show it live in the scratch note. */
  streamScratch(part) {
    if (!/```|~~~/.test(part.text || '')) return;
    const found = extractScratch(part.text);
    if (!found) return;
    this.ensureScratch().stream(found.text, this.agent.name);
  }

  /** End of a turn: the answer's last ```scratch block becomes the scratch note. */
  applyScratch(turn, chat) {
    let found = null;
    for (const p of turn.parts) {
      if (p.kind !== 'text') continue;
      const f = extractScratch(p.text);
      if (f) found = f;
    }
    const pad = this.host.scratch;
    // A block cut off by Stop or an error is not a finished note.
    if (!found || (!found.closed && turn.status !== 'done')) {
      if (pad) pad.endStream();
      return;
    }
    const target = this.ensureScratch();
    target.commitEditor();
    target.endStream();
    target.commit(found.text.replace(/\s+$/, ''), this.agent.name);
    this.scratchSeen.set(chat.id, target.rev);
  }

  stop() {
    if (this.run) this.run.stop();
  }

  setRunning(on) {
    this.sendBtn.empty();
    setIcon(this.sendBtn, on ? 'square' : 'arrow-up');
    this.sendBtn.toggleClass('is-running', on);
    this.sendBtn.setAttribute('aria-label', on ? 'Stop (Esc)' : 'Send (Enter)');
    window.clearInterval(this.tick);
    if (on) this.tick = window.setInterval(() => this.updateWorking(), 1000);
    this.view.updateTitle();
  }

  /* ---- rendering ---- */

  renderEmpty() {
    const box = this.msgsEl.createDiv({ cls: 'robchat-empty' });
    const icon = box.createDiv({ cls: 'robchat-empty-icon' });
    setIcon(icon, this.agent.icon);
    box.createDiv({ cls: 'robchat-empty-title', text: this.agent.name });
    box.createDiv({ cls: 'robchat-empty-sub', text: 'in ' + (this.chat ? this.chat.cwd : this.view.cwd) });
    const tips = box.createDiv({ cls: 'robchat-empty-tips' });
    for (const t of [
      'Answers render as Markdown: code blocks, tables, lists.',
      'The note button (top right) opens a scratch note ' + this.agent.name + ' can write and refine.',
      'Highlight any text, then Ask, for a side question that keeps this chat clean.',
      '!git status runs in the real terminal under the chat.',
      '/help lists chat commands. Ctrl+Shift+M flips to the plain terminal.',
    ]) tips.createDiv({ text: t });
  }

  renderMessage(m, live) {
    if (m.role === 'user') {
      const row = this.msgsEl.createDiv({ cls: 'robchat-msg robchat-user' });
      const bubble = row.createDiv({ cls: 'robchat-bubble' });
      bubble.setText(m.text);
      if (m.scratch) {
        const tag = bubble.createDiv({ cls: 'robchat-attach', attr: { 'aria-label': 'The scratch note was sent with this message' } });
        setIcon(tag.createSpan({ cls: 'robchat-attach-icon' }), SCRATCH_ICON);
        tag.createSpan({ text: 'scratch note' });
      }
      this.addCopy(row, () => m.text);
      m._el = row;
      return row;
    }
    const row = this.msgsEl.createDiv({ cls: 'robchat-msg robchat-assistant' });
    const head = row.createDiv({ cls: 'robchat-msg-head' });
    const ic = head.createSpan({ cls: 'robchat-msg-icon' });
    setIcon(ic, (AGENTS[m.agent] || this.agent).icon);
    head.createSpan({ text: (AGENTS[m.agent] || this.agent).name });
    m._partsEl = row.createDiv({ cls: 'robchat-parts' });
    m._workEl = row.createDiv({ cls: 'robchat-working' });
    m._workEl.createSpan({ cls: 'robchat-spinner' });
    m._workLabel = m._workEl.createSpan({ cls: 'robchat-working-label', text: 'Thinking…' });
    m._footEl = row.createDiv({ cls: 'robchat-msg-foot' });
    m._el = row;
    for (const p of m.parts || []) this.renderPart(m, p);
    if (live) row.addClass('is-running');
    else this.finishTurn(m);
    return row;
  }

  addCopy(row, getText) {
    const btn = row.createEl('button', { cls: 'robchat-msg-copy', attr: { 'aria-label': 'Copy' } });
    setIcon(btn, 'copy');
    btn.addEventListener('click', (evt) => {
      evt.preventDefault();
      navigator.clipboard.writeText(getText());
      setIcon(btn, 'check');
      window.setTimeout(() => setIcon(btn, 'copy'), 1200);
    });
    return btn;
  }

  appendPart(turn, part) {
    if (!turn._partsEl) return;
    this.renderPart(turn, part);
    if (part.kind === 'text' && part._live) this.streamScratch(part);
    this.updateWorking();
    if (this.stuck) this.scrollToBottom(true);
  }

  renderPart(turn, part) {
    const host = turn._partsEl;
    switch (part.kind) {
      case 'text':
        part._el = host.createDiv({ cls: 'robchat-text robchat-md' });
        this.renderText(part);
        break;
      case 'thinking': {
        const d = host.createEl('details', { cls: 'robchat-thinking' });
        d.createEl('summary', { text: 'Thinking' });
        part._el = d.createDiv({ cls: 'robchat-thinking-body' });
        part._el.setText(part.text || '');
        break;
      }
      case 'tool':
        this.renderTool(host, part);
        break;
      case 'todo':
        part._el = host.createDiv({ cls: 'robchat-todo robchat-md' });
        this.renderText(part);
        break;
      case 'error': {
        const e = host.createDiv({ cls: 'robchat-error' });
        const ic = e.createSpan({ cls: 'robchat-error-icon' });
        setIcon(ic, 'alert-triangle');
        part._el = e.createDiv({ cls: 'robchat-error-text' });
        part._el.setText(part.text || '');
        break;
      }
      default:
    }
  }

  renderTool(host, part) {
    const d = host.createEl('details', { cls: 'robchat-tool' });
    const sum = d.createEl('summary', { cls: 'robchat-tool-sum' });
    part._dot = sum.createSpan({ cls: 'robchat-tool-dot' });
    part._name = sum.createSpan({ cls: 'robchat-tool-name' });
    part._arg = sum.createSpan({ cls: 'robchat-tool-arg' });
    part._body = d.createDiv({ cls: 'robchat-tool-body robchat-md' });
    part._details = d;
    part._bodyStale = true;
    d.addEventListener('toggle', () => {
      if (d.open && part._bodyStale) this.renderToolBody(part);
    });
    this.updateToolHead(part);
  }

  updateToolHead(part) {
    if (!part._dot) return;
    part._dot.className = 'robchat-tool-dot is-' + (part.status || 'done');
    part._name.setText(part.name || 'tool');
    part._arg.setText(toolSummary(part.name, part.input));
  }

  async renderToolBody(part) {
    part._bodyStale = false;
    await this.renderInto(part, part._body, toolBodyMarkdown(part) || '_No details._', '_bodySeq');
  }

  async renderText(part) {
    const md = part.kind === 'todo'
      ? (part.items || []).map((t) => '- [' + (t.done ? 'x' : ' ') + '] ' + t.text).join('\n')
      : part.text || '';
    await this.renderInto(part, part._el, md, '_textSeq');
  }

  /** Renders off-DOM and swaps in, so streaming updates do not flicker. */
  async renderInto(part, el, md, seqKey) {
    const seq = (part[seqKey] || 0) + 1;
    part[seqKey] = seq;
    const tmp = document.createElement('div');
    try {
      await renderMd(this.plugin.pluginDir(), md, tmp);
    } catch (err) {
      tmp.setText(md);
    }
    if (part[seqKey] !== seq) return;
    decorateCodeBlocks(tmp);
    el.replaceChildren(...Array.from(tmp.childNodes));
    if (this.stuck) this.scrollToBottom(true);
  }

  markDirty(part) {
    this.dirty.add(part);
    if (this.flushTimer) return;
    this.flushTimer = window.setTimeout(() => {
      this.flushTimer = 0;
      const parts = Array.from(this.dirty);
      this.dirty.clear();
      for (const p of parts) this.refreshPart(p);
      this.updateWorking();
    }, 70);
  }

  refreshPart(part) {
    switch (part.kind) {
      case 'text':
      case 'todo':
        if (part._el) this.renderText(part);
        if (part.kind === 'text' && part._live) this.streamScratch(part);
        break;
      case 'thinking':
      case 'error':
        if (part._el) part._el.setText(part.text || '');
        break;
      case 'tool':
        this.updateToolHead(part);
        part._bodyStale = true;
        if (part._details && part._details.open) this.renderToolBody(part);
        break;
      default:
    }
  }

  updateWorking() {
    const turn = this.chat && this.chat.messages[this.chat.messages.length - 1];
    if (!turn || turn.role !== 'assistant' || !turn._workLabel || turn.status !== 'running') return;
    const secs = Math.round((Date.now() - turn.ts) / 1000);
    const running = turn.parts.filter((p) => p.kind === 'tool' && p.status === 'running').pop();
    const label = running ? 'Running ' + running.name + '…' : turn.parts.length ? 'Working…' : 'Thinking…';
    turn._workLabel.setText(label + '  ' + secs + 's');
  }

  finishTurn(turn) {
    if (!turn._el) return;
    // Flush any throttled render so the final text is on screen.
    for (const p of Array.from(this.dirty)) this.refreshPart(p);
    this.dirty.clear();
    turn._el.removeClass('is-running');
    turn._workEl.addClass('robchat-hidden');
    turn._footEl.empty();
    if (turn.status === 'running') turn.status = 'stopped'; // saved mid-turn, then reloaded
    const bits = [];
    if (turn.status === 'stopped') bits.push('stopped');
    const m = turn.meta || {};
    if (m.ms) bits.push((m.ms / 1000).toFixed(1) + 's');
    if (m.cost) bits.push('$' + m.cost.toFixed(m.cost < 0.1 ? 3 : 2));
    if (m.usage && m.usage.output_tokens) bits.push(m.usage.output_tokens + ' tokens out');
    if (turn.model) bits.push(turn.model);
    turn._footEl.createSpan({ cls: 'robchat-meta', text: bits.join(' · ') });
    this.addCopy(turn._footEl, () => turn.parts.filter((p) => p.kind === 'text').map((p) => p.text).join('\n\n'));
    const answer = messageText(turn);
    if (answer.trim()) {
      const add = turn._footEl.createEl('button', {
        cls: 'robchat-msg-copy robchat-msg-scratch',
        attr: { 'aria-label': 'Add this answer to the scratch note' },
      });
      setIcon(add, 'list-plus');
      add.addEventListener('click', (evt) => {
        evt.preventDefault();
        this.ensureScratch().append(messageText(turn), this.agent.name);
        setIcon(add, 'check');
        window.setTimeout(() => setIcon(add, 'list-plus'), 1200);
      });
    }
  }

  /** A local, unsaved message from the plugin itself (help, confirmations). */
  note(markdown) {
    if (!this.chat.messages.length) this.msgsEl.empty();
    const row = this.msgsEl.createDiv({ cls: 'robchat-msg robchat-note' });
    const part = { kind: 'text', text: markdown };
    part._el = row.createDiv({ cls: 'robchat-text robchat-md' });
    this.renderText(part);
    this.scrollToBottom(true);
  }

  chatMarkdown() {
    const out = ['# ' + (this.chat.title || 'Chat'), ''];
    for (const m of this.chat.messages) {
      if (m.role === 'user') {
        out.push('**You:**', '', m.text, '');
      } else {
        out.push('**' + (AGENTS[m.agent] || this.agent).name + ':**', '');
        for (const p of m.parts) {
          if (p.kind === 'text') out.push(p.text, '');
          else if (p.kind === 'tool') out.push('> ' + p.name + ': `' + toolSummary(p.name, p.input).replace(/`/g, "'") + '`', '');
          else if (p.kind === 'error') out.push('> [!error]\n> ' + p.text.replace(/\n/g, '\n> '), '');
        }
      }
    }
    return out.join('\n');
  }

  onTranscriptClick(evt) {
    const card = evt.target && evt.target.closest && evt.target.closest('.robchat-scard');
    if (card) {
      evt.preventDefault();
      this.showScratchVersion(card.getAttribute('data-scratch') || '');
      return;
    }
    const a = evt.target && evt.target.closest && evt.target.closest('a.internal-link');
    if (!a) return;
    evt.preventDefault();
    const href = a.getAttribute('data-href') || a.getAttribute('href');
    if (href) this.app.workspace.openLinkText(href, '', evt.ctrlKey || evt.metaKey);
  }

  nearBottom() {
    const s = this.scrollEl;
    return s.scrollHeight - s.scrollTop - s.clientHeight < 60;
  }

  scrollToBottom(force) {
    if (!force && !this.nearBottom()) return;
    this.stuck = true;
    window.requestAnimationFrame(() => {
      // The user may have scrolled up since the request, before the browser
      // delivered the scroll event, so check the position again here.
      this.trackScroll();
      if (!this.stuck) return;
      this.scrollEl.scrollTop = this.scrollEl.scrollHeight;
      this.lastTop = this.scrollEl.scrollTop;
    });
  }

  // Upward movement that isn't a clamp to the bottom (content shrinking) is
  // the user scrolling up: release the pin. Moving down to the bottom re-pins.
  trackScroll() {
    const s = this.scrollEl;
    const top = s.scrollTop;
    const gap = s.scrollHeight - top - s.clientHeight;
    if (top < this.lastTop - 1 && gap > 4) this.stuck = false;
    else if (gap < 30 && top >= this.lastTop) this.stuck = true;
    this.lastTop = top;
  }

  /* ---- voice ---- */

  setMicState(state) {
    this.micBtn.removeClass('is-recording', 'is-busy');
    if (state === 'rec') this.micBtn.addClass('is-recording');
    if (state === 'busy') this.micBtn.addClass('is-busy');
    this.micBtn.empty();
    setIcon(this.micBtn, state === 'busy' ? 'loader' : state === 'rec' ? 'square' : 'mic');
    this.micBtn.setAttribute('aria-label',
      state === 'rec' ? 'Stop and transcribe' : state === 'busy' ? 'Transcribing…' : 'Voice input');
  }

  async toggleMic() {
    if (this.micBusy) return;
    if (this.rec) {
      const rec = this.rec;
      this.rec = null;
      window.cancelAnimationFrame(this.levelRaf);
      this.micBtn.style.removeProperty('--robchat-level');
      this.micBusy = true;
      this.setMicState('busy');
      try {
        const pcm = rec.stop();
        if (pcm.length < 16000 * 0.3) return;
        const text = await this.plugin.speech().transcribe(pcm);
        if (!text) { new Notice('RobTerminal: heard nothing.'); return; }
        this.insertText(text);
        if (this.plugin.settings.voiceAutoSend) this.submit();
      } catch (err) {
        new Notice('RobTerminal voice: ' + err.message, 8000);
      } finally {
        this.micBusy = false;
        this.setMicState('idle');
      }
      return;
    }

    const stt = this.plugin.speech();
    if (!stt) {
      new Notice('RobTerminal: voice input needs a speech server. Set it under Settings → RobTerminal → Voice.', 8000);
      return;
    }
    // Load the model while the user talks; the first start takes a few seconds.
    if (!stt.desc) {
      stt.start().then(
        (desc) => { if (desc) new Notice('Speech model ready: ' + desc, 2500); },
        (err) => new Notice('RobTerminal voice: ' + err.message, 8000),
      );
    }
    const rec = new MicRecorder();
    try {
      await rec.start();
    } catch (err) {
      new Notice('RobTerminal: microphone unavailable — ' + err.message, 8000);
      return;
    }
    this.rec = rec;
    this.setMicState('rec');
    const pump = () => {
      if (this.rec !== rec) return;
      this.micBtn.style.setProperty('--robchat-level', String(Math.min(1, rec.level * 8)));
      this.levelRaf = window.requestAnimationFrame(pump);
    };
    pump();
  }

  insertText(text) {
    const el = this.input;
    const start = el.selectionStart;
    const end = el.selectionEnd;
    const before = el.value.slice(0, start);
    const sep = before && !/\s$/.test(before) ? ' ' : '';
    el.value = before + sep + text + el.value.slice(end);
    const pos = start + sep.length + text.length;
    el.setSelectionRange(pos, pos);
    this.autosize();
    el.focus();
  }

  dispose() {
    if (this.growObserver) this.growObserver.disconnect();
    if (this.run) this.run.stop();
    if (this.rec) { this.rec.release(); this.rec = null; }
    window.clearInterval(this.tick);
    window.clearTimeout(this.flushTimer);
    window.cancelAnimationFrame(this.levelRaf);
    if (this.sub) { this.sub.dispose(); this.sub = null; }
    // Closing the pane ends the scratch note; keep it restorable for this session.
    if (this.scratch) {
      this.scratch.commitEditor();
      if (this.scratch.text.trim()) this.plugin.stashScratch(this.scratch.text);
      this.scratch.dispose();
      this.scratch = null;
    }
    this.plugin.chatStore.flush(true);
  }
}

/* ---------------- scratch note ---------------- */

/**
 * The temporary note beside a chat. Lives in memory only: every change is a
 * revision (Undo/Redo walk them), and closing it ends it, apart from a short
 * in-memory stash so an accidental close can be undone. "Save as note" turns
 * it into a real note in the vault.
 */
class ScratchPad {
  constructor(panel, parentEl, initial) {
    this.panel = panel;
    this.plugin = panel.plugin;
    this.app = panel.app;
    this.revs = [{ text: initial || '', by: initial ? 'restored' : 'start', ts: Date.now() }];
    this.idx = 0;
    this.rev = 0; // bumps on every change; the chat resends the note when it moved
    this.editing = false;
    this.streaming = false;
    this.renderSeq = 0;
    this.build(parentEl);
    this.setEditing(!initial, false);
  }

  get text() {
    return this.revs[this.idx].text;
  }

  build(parentEl) {
    const name = this.panel.agent.name;
    this.el = parentEl.createDiv({ cls: 'robchat-scratch' });
    const head = this.el.createDiv({ cls: 'robchat-pane-head' });
    const title = head.createDiv({ cls: 'robchat-pane-title' });
    // In a narrow pane with a side question open, one of the two is folded.
    title.addEventListener('click', () => this.panel.sideEl.addClass('focus-scratch'));
    setIcon(title.createSpan({ cls: 'robchat-pane-icon' }), SCRATCH_ICON);
    title.createSpan({ text: 'Scratch note' });
    title.createSpan({
      cls: 'robchat-pane-badge',
      text: 'temporary',
      attr: { 'aria-label': 'Not saved anywhere: it disappears when you close it. Save as note keeps a copy.' },
    });
    head.createDiv({ cls: 'robterm-spacer' });
    const btn = (icon, tip, fn) => {
      const b = head.createEl('button', { cls: 'robterm-btn', attr: { 'aria-label': tip } });
      setIcon(b, icon);
      b.addEventListener('mousedown', (evt) => evt.preventDefault()); // keep the editor's focus and caret
      b.addEventListener('click', (evt) => { evt.preventDefault(); fn(); });
      return b;
    };
    this.undoBtn = btn('undo-2', 'Undo: back to the previous version', () => this.undo());
    this.redoBtn = btn('redo-2', 'Redo', () => this.redo());
    this.editBtn = btn('pencil', 'Edit', () => this.setEditing(!this.editing, true));
    btn('copy', 'Copy as Markdown', () => {
      this.commitEditor();
      navigator.clipboard.writeText(this.text);
      new Notice('Scratch note copied.');
    });
    btn('file-plus', 'Save as a note in the vault (keeps a copy)', () => this.saveAsNote());
    btn('x', 'Close the scratch note (it is thrown away)', () => this.panel.closeScratch());

    this.bodyEl = this.el.createDiv({ cls: 'robchat-scratch-body' });
    this.previewEl = this.bodyEl.createDiv({ cls: 'robchat-scratch-preview robchat-md' });
    this.previewEl.addEventListener('dblclick', () => {
      if (!this.streaming) this.setEditing(true, true);
    });
    this.previewEl.addEventListener('click', (evt) => {
      if (evt.target.closest && evt.target.closest('.robchat-scratch-start')) {
        evt.preventDefault();
        this.setEditing(true, true);
        return;
      }
      this.panel.onTranscriptClick(evt);
    });
    this.previewEl.addEventListener('scroll', () => this.panel.hidePill());

    this.editorEl = this.bodyEl.createEl('textarea', {
      cls: 'robchat-scratch-editor',
      attr: {
        spellcheck: 'true',
        placeholder: [
          'Temporary notes for this session (Markdown).',
          '',
          '• Type here, or ask ' + name + ': "put a summary of this in my notes".',
          '• ' + name + ' sees this note while it is open and rewrites it when you ask.',
          '• Use the list-plus button under an answer, or highlight text, to add to it.',
          '',
          'It disappears when you close it. Save as note keeps a copy.',
        ].join('\n'),
      },
    });
    this.editorEl.addEventListener('keydown', (evt) => {
      evt.stopPropagation();
      if (evt.key === 'Escape' && !evt.isComposing) {
        evt.preventDefault();
        this.setEditing(false);
        this.panel.focus();
      }
    });
    this.editorEl.addEventListener('blur', (evt) => {
      if (!this.editing) return;
      this.commitEditor();
      // Moving to another field shows the rendered note; leaving the window keeps editing.
      if (evt.relatedTarget && this.text.trim()) this.setEditing(false);
    });

    this.restoreEl = this.bodyEl.createDiv({ cls: 'robchat-scratch-restore robchat-hidden' });
    this.statusEl = this.el.createDiv({ cls: 'robchat-scratch-status' });
  }

  /* ---- revisions ---- */

  commit(text, by) {
    text = String(text == null ? '' : text);
    if (text === this.text) return false;
    this.revs = this.revs.slice(0, this.idx + 1);
    this.revs.push({ text, by: by || 'you', ts: Date.now() });
    if (this.revs.length > 200) this.revs.shift();
    this.idx = this.revs.length - 1;
    this.rev += 1;
    // Changes from elsewhere show rendered (the typed text is already a revision).
    if (by !== 'you') this.editing = false;
    this.render();
    if (by !== 'you') this.flash();
    return true;
  }

  append(text, by) {
    this.commitEditor();
    const add = String(text || '').trim();
    if (!add) return;
    const cur = this.text.replace(/\s+$/, '');
    this.commit(cur ? cur + '\n\n' + add : add, by === 'you' ? 'added' : by);
    this.scrollPreviewToEnd();
  }

  undo() {
    this.commitEditor();
    if (this.idx === 0) return;
    this.idx -= 1;
    this.rev += 1;
    this.render();
  }

  redo() {
    if (this.idx >= this.revs.length - 1) return;
    this.idx += 1;
    this.rev += 1;
    this.render();
  }

  /** Saves what is typed in the editor as a revision (before every prompt, too). */
  commitEditor() {
    if (!this.editing || !this.editorEl) return;
    const v = this.editorEl.value;
    if (v !== this.text) this.commit(v, 'you');
  }

  isFocused() {
    const doc = this.el.ownerDocument || document;
    return doc.activeElement === this.editorEl;
  }

  /* ---- live writing from an answer ---- */

  stream(text, who) {
    // Never type over the user: their edit is kept, the answer lands after the turn.
    if (this.editing && this.isFocused()) return;
    if (this.editing) this.setEditing(false);
    if (!this.streaming) {
      this.streaming = true;
      this.el.addClass('is-streaming');
    }
    this.statusEl.setText(who + ' is writing the scratch note…');
    this.renderPreview(text);
    this.scrollPreviewToEnd();
  }

  endStream() {
    if (!this.streaming) return;
    this.streaming = false;
    this.el.removeClass('is-streaming');
    this.render();
  }

  /* ---- view ---- */

  setEditing(on, focus) {
    if (!on) this.commitEditor();
    this.editing = !!on;
    this.panel.hidePill();
    if (on) this.editorEl.value = this.text;
    this.render();
    if (on && focus) {
      this.editorEl.focus();
      const end = this.editorEl.value.length;
      this.editorEl.setSelectionRange(end, end);
    }
  }

  focusIfEmpty() {
    if (!this.text.trim()) this.setEditing(true, true);
    else this.flash();
  }

  render() {
    this.el.toggleClass('is-editing', this.editing);
    if (this.editing) {
      if (this.editorEl.value !== this.text) this.editorEl.value = this.text;
    } else if (!this.streaming) {
      this.renderPreview(this.text);
    }
    this.updateChrome();
  }

  async renderPreview(text) {
    const seq = ++this.renderSeq;
    if (!String(text).trim()) {
      this.previewEl.empty();
      const empty = this.previewEl.createDiv({ cls: 'robchat-scratch-empty' });
      empty.createDiv({ text: 'The scratch note is empty.' });
      empty.createEl('a', { cls: 'robchat-scratch-start', text: 'Start typing', attr: { href: '#' } });
      return;
    }
    const tmp = document.createElement('div');
    try {
      await renderMd(this.plugin.pluginDir(), text, tmp);
    } catch (_) {
      tmp.setText(text);
    }
    if (seq !== this.renderSeq) return;
    decorateCodeBlocks(tmp);
    this.previewEl.replaceChildren(...Array.from(tmp.childNodes));
    if (this.wantEnd) {
      this.wantEnd = false;
      this.previewEl.scrollTop = this.previewEl.scrollHeight;
    }
  }

  /** Scrolls the preview to the end once the pending render lands. */
  scrollPreviewToEnd() {
    this.wantEnd = true;
  }

  updateChrome() {
    this.undoBtn.toggleClass('is-disabled', this.idx === 0);
    this.redoBtn.toggleClass('is-disabled', this.idx >= this.revs.length - 1);
    this.editBtn.empty();
    setIcon(this.editBtn, this.editing ? 'check' : 'pencil');
    this.editBtn.setAttribute('aria-label', this.editing ? 'Done editing (Esc)' : 'Edit (or double-click the note)');
    this.editBtn.toggleClass('is-active', this.editing);

    if (!this.streaming) {
      const r = this.revs[this.idx];
      const words = wordCount(this.text);
      const bits = [words + (words === 1 ? ' word' : ' words')];
      const who = { you: 'edited by you', added: 'added by you', restored: 'restored', start: '' }[r.by];
      const label = who === undefined ? 'written by ' + r.by : who;
      if (label) bits.push(label + ' ' + relTime(r.ts));
      if (this.revs.length > 1) bits.push('version ' + (this.idx + 1) + ' of ' + this.revs.length);
      bits.push('gone when closed');
      this.statusEl.setText(bits.join(' · '));
    }

    const stash = this.plugin.lastStashedScratch();
    const showRestore = !this.text.trim() && !!stash;
    this.restoreEl.toggleClass('robchat-hidden', !showRestore);
    this.restoreEl.empty();
    if (showRestore) {
      const a = this.restoreEl.createEl('a', { text: 'Restore the scratch note you closed ' + relTime(stash.ts), attr: { href: '#' } });
      this.restoreEl.createSpan({ cls: 'robchat-scratch-restore-meta', text: ' (' + wordCount(stash.text) + ' words)' });
      a.addEventListener('mousedown', (evt) => evt.preventDefault());
      a.addEventListener('click', (evt) => {
        evt.preventDefault();
        this.plugin.takeStashedScratch(stash.text);
        this.editing = false;
        this.commit(stash.text, 'restored');
      });
    }
  }

  flash() {
    this.el.removeClass('is-flash');
    void this.el.offsetWidth; // restart the animation
    this.el.addClass('is-flash');
  }

  async saveAsNote() {
    this.commitEditor();
    const text = this.text;
    if (!text.trim()) { new Notice('The scratch note is empty.'); return; }
    const d = new Date();
    const pad2 = (n) => String(n).padStart(2, '0');
    const stamp = d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) + ' ' + pad2(d.getHours()) + pad2(d.getMinutes());
    const heading = /^#{1,6}\s+(.+)$/m.exec(text);
    const base = ((heading ? heading[1] : '') || 'Scratch note ' + stamp)
      .replace(/[\\/:*?"<>|#^[\]]/g, '').replace(/\s+/g, ' ').trim().slice(0, 80) || 'Scratch note ' + stamp;
    try {
      const active = this.app.workspace.getActiveFile();
      const folder = this.app.fileManager.getNewFileParent(active ? active.path : '');
      const dir = folder && folder.path && folder.path !== '/' ? folder.path + '/' : '';
      let path = dir + base + '.md';
      for (let n = 2; this.app.vault.getAbstractFileByPath(path); n++) path = dir + base + ' ' + n + '.md';
      const file = await this.app.vault.create(path, text);
      const notice = new Notice('Saved the scratch note as "' + file.path + '". Click to open it.', 8000);
      const el = notice.noticeEl || notice.messageEl;
      if (el) {
        el.addClass('robchat-clickable-notice');
        el.addEventListener('click', () => this.app.workspace.getLeaf('tab').openFile(file));
      }
    } catch (err) {
      new Notice('RobTerminal: could not save the note — ' + err.message, 8000);
    }
  }

  dispose() {
    this.renderSeq += 1;
  }
}

/* ---------------- side question ---------------- */

/**
 * A small chat in the side column about one highlighted passage. The first
 * turn forks the main conversation (Claude: --resume <id> --fork-session;
 * Codex: exec fork <id>), so it knows the context without adding anything to
 * the main chat. If the fork fails because that session is gone, it retries
 * once as a fresh chat with the quoted message as context. Never saved.
 */
class SubChat extends ChatPanel {
  constructor(host, parentEl, quote) {
    super(host.view, host.agent.id, parentEl, { sub: true, host, quote });
  }

  initialChat() {
    const c = this.blankChat();
    const main = this.host.chat || {};
    c.model = main.model || c.model;
    c.perm = main.perm !== undefined ? main.perm : c.perm;
    c.cwd = main.cwd || this.view.cwd;
    c.title = 'Side question';
    return c;
  }

  persist() { /* side questions are not kept */ }

  build(parentEl) {
    const q = this.opts.quote;
    this.forkFrom = this.forkTarget(q, this.host.chat || {});

    this.el = parentEl.createDiv({ cls: 'robchat-sub' });
    const head = this.el.createDiv({ cls: 'robchat-pane-head' });
    const title = head.createDiv({ cls: 'robchat-pane-title' });
    title.addEventListener('click', () => this.host.sideEl.removeClass('focus-scratch'));
    setIcon(title.createSpan({ cls: 'robchat-pane-icon' }), ASK_ICON);
    title.createSpan({ text: 'Side question' });
    this.badgeEl = title.createSpan({ cls: 'robchat-pane-badge' });
    this.showForkState();
    head.createDiv({ cls: 'robterm-spacer' });
    const close = head.createEl('button', { cls: 'robterm-btn', attr: { 'aria-label': 'Close the side question (Esc)' } });
    setIcon(close, 'x');
    close.addEventListener('click', (evt) => { evt.preventDefault(); this.host.closeSub(); });

    this.quoteEl = this.el.createDiv({ cls: 'robchat-quote', attr: { 'aria-label': 'Click to expand' } });
    this.quoteEl.createDiv({ cls: 'robchat-quote-src', text: q.label || 'Highlighted' });
    this.quoteEl.createDiv({ cls: 'robchat-quote-text', text: q.text });
    this.quoteEl.addEventListener('click', () => {
      const sel = (this.el.ownerDocument || document).getSelection();
      if (sel && !sel.isCollapsed) return; // selecting inside the quote
      this.quoteEl.toggleClass('is-expanded', !this.quoteEl.hasClass('is-expanded'));
    });

    this.scrollEl = this.el.createDiv({ cls: 'robchat-scroll' });
    this.msgsEl = this.scrollEl.createDiv({ cls: 'robchat-msgs' });
    this.msgsEl.addEventListener('click', (evt) => this.onTranscriptClick(evt));
    this.setupScroll();
    this.buildComposer(this.el);
  }

  composerPlaceholder() {
    return 'Ask about the highlighted text… (Enter on empty: explain it)';
  }

  composerHint() {
    return 'Enter send · Esc close';
  }

  updateHeader() {
    if (!this.footLeft || !this.chat) return;
    this.footLeft.setText((this.chat.model || 'default model') + ' · ' + (this.forkFrom ? 'branched from the main chat' : 'separate chat'));
  }

  renderEmpty() {
    this.msgsEl.createDiv({
      cls: 'robchat-sub-empty',
      text: 'Ask anything about the highlighted passage. This side chat is temporary: closing it throws it away.',
    });
  }

  submit() {
    if (!this.input.value.trim() && !this.chat.messages.length && !this.run) {
      this.send('Explain this.');
      return;
    }
    super.submit();
  }

  onInputKey(evt) {
    if (evt.key === 'Escape' && !evt.isComposing && !this.run) {
      evt.preventDefault();
      evt.stopPropagation();
      this.host.closeSub();
      return;
    }
    super.onInputKey(evt);
  }

  buildPrompt(text, chat) {
    let prompt = this.scratchContext(chat);
    if (!chat.messages.length) prompt += quotePrompt(this.opts.quote, !!this.forkFrom);
    return prompt + text;
  }

  /** The main session to branch from, or '' to start a separate chat. */
  forkTarget(q, main) {
    if (!q.fork || !main.sessionId) return '';
    if (this.agent.id === 'claude') return claudeSessionExists(main.cwd || this.view.cwd, main.sessionId) ? main.sessionId : '';
    return main.sessionId; // Codex: a missing thread is caught after the turn (afterTurn)
  }

  showForkState() {
    this.badgeEl.setText(this.forkFrom ? 'knows this chat' : 'not saved');
    this.badgeEl.setAttribute('aria-label', this.forkFrom
      ? 'Branched from the main conversation: it knows the context, and nothing is added to the main chat'
      : 'A separate, temporary chat; closing it discards it');
    this.updateHeader();
  }

  buildArgs(chat) {
    if (!chat.sessionId && this.forkFrom) {
      if (this.agent.id === 'codex') return codexArgs(chat, 'fork', this.forkFrom);
      return super.buildArgs(chat).concat(['--resume', this.forkFrom, '--fork-session']);
    }
    return super.buildArgs(chat);
  }

  /** The fork failed because the main session is gone: ask again as a fresh chat. */
  afterTurn(turn, chat, user, stopped) {
    if (stopped || !this.forkFrom || chat.sessionId || turn.status !== 'error') return;
    const why = turn.parts.filter((p) => p.kind === 'error').map((p) => p.text).join('\n');
    if (!FORK_MISSING_RE.test(why) || chat.messages.length !== 2) return;
    this.forkFrom = '';
    this.showForkState();
    for (const m of chat.messages) if (m._el) m._el.remove();
    chat.messages = [];
    this.send(user.text);
    const note = document.createElement('div');
    note.className = 'robchat-msg robchat-note';
    note.setText('Couldn’t branch from the main chat (its session was not found), so this side chat started fresh with the quoted message as context.');
    this.msgsEl.prepend(note);
  }
}

/* ------------------------------------------------------------------ *
 * Terminal view
 * ------------------------------------------------------------------ */

class RobTerminalView extends ItemView {
  constructor(leaf, plugin) {
    super(leaf);
    this.plugin = plugin;
    this.cwd = plugin.vaultBase() || process.cwd();
    this.profileId = '';
    this.elevated = false;
    this.term = null;
    this.bridge = null;
    this.fitAddon = null;
    this.searchAddon = null;
    this.resizeObserver = null;
    this.exited = false;
    this.shellPid = 0;
    this.prefixArmed = false;
    this.prefixTimer = 0;
    // 'terminal' | 'claude' | 'codex'
    this.surface = 'terminal';
    this.lastChat = 'claude';
    this.chatIds = {};
    this.panels = {};
    this.drawerOpen = false;
  }

  getViewType() { return VIEW_TYPE_ROBTERM; }

  getDisplayText() {
    const dir = nodePath.basename(this.cwd) || this.cwd;
    if (this.surface !== 'terminal') return AGENTS[this.surface].name + ': ' + dir;
    return (this.elevated ? 'Admin: ' : '') + dir;
  }

  getIcon() {
    if (this.surface !== 'terminal') return AGENTS[this.surface].icon;
    return this.elevated ? 'shield' : 'terminal';
  }

  getState() {
    return {
      cwd: this.cwd,
      profileId: this.profileId,
      elevated: this.elevated,
      surface: this.surface,
      chatIds: Object.assign({}, this.chatIds),
      drawerOpen: this.drawerOpen,
    };
  }

  async setState(state, result) {
    if (state) {
      if (state.cwd) this.cwd = state.cwd;
      if (state.profileId) this.profileId = state.profileId;
      if (state.surface && (state.surface === 'terminal' || AGENTS[state.surface])) this.surface = state.surface;
      if (state.chatIds) this.chatIds = Object.assign({}, state.chatIds);
      if (state.drawerOpen !== undefined) this.drawerOpen = !!state.drawerOpen;
      // Never silently re-elevate on workspace restore; that would fire a UAC
      // prompt the user did not ask for.
      this.elevated = false;
    }
    await super.setState(state, result);
  }

  async onOpen() {
    const root = this.contentEl;
    root.empty();
    root.addClass('robterm-root');

    this.buildToolbar(root);
    this.chatHost = root.createDiv({ cls: 'robchat-host' });
    this.termEl = root.createDiv({ cls: 'robterm-term' });

    // Obsidian's hotkey manager wins the capture phase on window, so while
    // the terminal owns the keyboard we suppress global hotkeys via a Scope
    // (see claimKeyboard). Tracked by focus, not by active-leaf, so it also
    // covers popout windows. Only the xterm surface claims it: in the chat
    // composer Obsidian's own hotkeys keep working.
    this.registerDomEvent(this.contentEl, 'focusin', (evt) => {
      if (this.termEl.contains(evt.target)) this.plugin.claimKeyboard(this);
      else this.plugin.releaseKeyboard(this);
      if (this.surface !== 'terminal') this.plugin.lastChatView = this;
    });
    this.registerDomEvent(this.contentEl, 'focusout', (evt) => {
      const next = evt.relatedTarget;
      if (!next || !this.termEl.contains(next)) this.plugin.releaseKeyboard(this);
    });

    // setState arrives right after onOpen, so let it land before we spawn.
    window.setTimeout(() => this.setSurface(this.surface, true), 0);
  }

  /* ---------------- surfaces: terminal / Claude / Codex ---------------- */

  setSurface(surface, initial) {
    if (surface !== 'terminal' && !AGENTS[surface]) surface = 'terminal';
    this.surface = surface;
    if (surface !== 'terminal') this.lastChat = surface;
    const chat = surface !== 'terminal';
    this.contentEl.toggleClass('robterm-is-chat', chat);
    for (const [id, btn] of Object.entries(this.segButtons || {})) btn.toggleClass('is-active', id === surface);

    if (chat) {
      if (!this.panels[surface]) this.panels[surface] = new ChatPanel(this, surface, this.chatHost);
      for (const [id, panel] of Object.entries(this.panels)) panel.show(id === surface);
      this.plugin.lastChatView = this;
    } else {
      for (const panel of Object.values(this.panels)) panel.show(false);
    }
    this.layoutDrawer();
    this.updateTitle();
    if (!initial) this.requestSave();
    window.setTimeout(() => this.focusActive(), 0);
  }

  toggleSurface() {
    this.setSurface(this.surface === 'terminal' ? this.lastChat || 'claude' : 'terminal');
  }

  /** The visible chat panel, switching this pane to its last chat if needed. */
  chatPanel() {
    if (this.surface === 'terminal') this.setSurface(this.lastChat || 'claude');
    return this.panels[this.surface] || null;
  }

  /** In chat mode the live terminal can sit under the chat as a drawer. */
  layoutDrawer() {
    const chat = this.surface !== 'terminal';
    const showTerm = !chat || this.drawerOpen;
    this.termEl.toggleClass('robterm-drawer', chat && this.drawerOpen);
    this.termEl.toggleClass('robchat-hidden', !showTerm);
    if (this.drawerBtn) this.drawerBtn.toggleClass('is-active', this.drawerOpen);
    if (showTerm) {
      this.ensureTerminal();
      this.scheduleFit();
    }
  }

  toggleDrawer(force) {
    this.drawerOpen = force === undefined ? !this.drawerOpen : !!force;
    if (this.surface === 'terminal') {
      this.setSurface(this.lastChat || 'claude');
      return;
    }
    this.layoutDrawer();
    this.requestSave();
  }

  /** `!cmd` from the chat composer: run it in the real shell. */
  runInDrawer(cmd) {
    if (this.surface !== 'terminal' && !this.drawerOpen) this.toggleDrawer(true);
    this.ensureTerminal();
    if (this.exited) this.restart();
    if (!cmd) {
      this.focusTerm();
      return;
    }
    if (this.bridge) this.bridge.write(cmd + '\r');
  }

  ensureTerminal() {
    if (!this.term && !this.booted) {
      this.booted = true;
      this.boot();
    }
  }

  focusActive() {
    if (this.surface === 'terminal') this.focusTerm();
    else if (this.panels[this.surface]) this.panels[this.surface].focus();
  }

  requestSave() {
    if (this.app.workspace && typeof this.app.workspace.requestSaveLayout === 'function') {
      this.app.workspace.requestSaveLayout();
    }
  }

  buildToolbar(root) {
    const bar = root.createDiv({ cls: 'robterm-toolbar' });

    const seg = bar.createDiv({ cls: 'robterm-seg' });
    this.segButtons = {};
    const segBtn = (id, icon, label, tip) => {
      const b = seg.createEl('button', { cls: 'robterm-seg-btn', attr: { 'aria-label': tip } });
      const ic = b.createSpan({ cls: 'robterm-seg-icon' });
      setIcon(ic, icon);
      b.createSpan({ cls: 'robterm-seg-label', text: label });
      b.addEventListener('click', (evt) => {
        evt.preventDefault();
        this.setSurface(id);
      });
      this.segButtons[id] = b;
    };
    segBtn('terminal', 'terminal', 'Terminal', 'Plain terminal (Ctrl+Shift+M toggles)');
    segBtn('claude', AGENTS.claude.icon, 'Claude', 'Claude Code chat');
    segBtn('codex', AGENTS.codex.icon, 'Codex', 'Codex chat');

    this.statusEl = bar.createSpan({ cls: 'robterm-status' });
    this.prefixEl = bar.createSpan({ cls: 'robterm-prefix hidden', text: 'prefix' });
    this.titleEl = bar.createSpan({ cls: 'robterm-cwd robterm-term-only' });
    bar.createDiv({ cls: 'robterm-spacer' });

    this.searchWrap = bar.createDiv({ cls: 'robterm-search hidden' });
    this.searchInput = this.searchWrap.createEl('input', {
      cls: 'robterm-search-input',
      attr: { type: 'text', placeholder: 'Find\u2026', spellcheck: 'false' },
    });
    this.searchInput.addEventListener('keydown', (evt) => {
      evt.stopPropagation();
      if (evt.key === 'Enter') {
        if (this.searchAddon) {
          if (evt.shiftKey) this.searchAddon.findPrevious(this.searchInput.value);
          else this.searchAddon.findNext(this.searchInput.value);
        }
      } else if (evt.key === 'Escape') {
        this.toggleSearch(false);
      }
    });

    const button = (icon, tip, fn, cls) => {
      const el = bar.createEl('button', { cls: 'robterm-btn' + (cls ? ' ' + cls : '') });
      setIcon(el, icon);
      el.setAttribute('aria-label', tip);
      el.addEventListener('click', (evt) => {
        evt.preventDefault();
        fn();
        this.focusActive();
      });
      return el;
    };

    this.drawerBtn = button('square-terminal', 'Show the live terminal under the chat', () => this.toggleDrawer(), 'robterm-chat-only');
    button('search', 'Find (Ctrl+Shift+F)', () => this.toggleSearch(), 'robterm-term-only');
    button('external-link', 'Open this directory in a real console window', () =>
      launchExternal(this.cwd, this.plugin.profileById(this.profileId)));
    button('folder-open', 'Reveal in File Explorer', () => revealInExplorer(this.cwd));
    button('rotate-ccw', 'Restart terminal session (Ctrl+Shift+R)', () => this.restart(), 'robterm-term-only');
  }

  /* ---------------- lifecycle ---------------- */

  boot() {
    let xterm;
    try {
      xterm = loadXterm(this.plugin.pluginDir());
    } catch (err) {
      this.fatal('could not load the bundled xterm.js: ' + err.message);
      return;
    }
    injectXtermCss(xterm.css);

    const s = this.plugin.settings;
    this.term = new xterm.Terminal({
      allowProposedApi: true,
      fontSize: s.fontSize,
      fontFamily: s.fontFamily || 'Cascadia Mono, Consolas, "Courier New", monospace',
      scrollback: s.scrollback,
      cursorStyle: s.cursorStyle,
      cursorBlink: s.cursorBlink,
      theme: obsidianTheme(),
      windowsPty: { backend: 'conpty' },
      macOptionIsMeta: false,
      convertEol: false,
    });

    this.fitAddon = new xterm.FitAddon();
    this.term.loadAddon(this.fitAddon);
    this.searchAddon = new xterm.SearchAddon();
    this.term.loadAddon(this.searchAddon);

    try {
      const uni = new xterm.Unicode11Addon();
      this.term.loadAddon(uni);
      this.term.unicode.activeVersion = '11';
    } catch (_) { /* wide-char widths fall back to v6 tables */ }

    this.term.open(this.termEl);

    if (s.useWebgl) {
      try {
        const webgl = new xterm.WebglAddon();
        webgl.onContextLoss(() => { try { webgl.dispose(); } catch (_) { /* gone */ } });
        this.term.loadAddon(webgl);
      } catch (_) { /* DOM renderer is the fallback */ }
    }

    this.term.attachCustomKeyEventHandler((evt) => this.onTermKey(evt));
    // Keep Obsidian's global hotkeys out of the terminal: Ctrl+B belongs to
    // psmux, Ctrl+P to the shell, not to bold and the command palette.
    this.termEl.addEventListener('keydown', (evt) => {
      // Plugin launch bindings still work - unless a psmux prefix chord is
      // mid-flight, in which case even Ctrl+Alt belongs to the shell.
      if (evt.ctrlKey && evt.altKey && !this.prefixArmed) return;
      evt.stopPropagation();
    });
    this.termEl.addEventListener('mousedown', () => this.focusTerm());

    this.term.onData((d) => { if (this.bridge) this.bridge.write(d); });
    this.term.onBinary((d) => { if (this.bridge) this.bridge.writeBinary(d); });
    this.term.onResize(({ cols, rows }) => { if (this.bridge) this.bridge.resize(cols, rows); });
    this.term.onTitleChange((title) => {
      this.shellTitle = title;
      this.updateTitle();
    });

    this.resizeObserver = new ResizeObserver(() => this.scheduleFit());
    this.resizeObserver.observe(this.termEl);
    this.scheduleFit();

    this.connect();
  }

  connect() {
    const plugin = this.plugin;
    const profile = plugin.profileById(this.profileId);
    this.profileId = profile.id;

    const node = discoverNode(plugin.settings.nodePath);
    this.setStatus('starting', this.elevated ? 'elevating' : 'starting');
    this.updateTitle();

    this.bridge = new PtyBridge({
      pluginDir: plugin.pluginDir(),
      node,
      elevated: this.elevated,
      onData: (buf) => { if (this.term) this.term.write(buf); },
      onControl: (msg) => this.onControl(msg),
      onFailure: (message) => this.fatal(message),
    });

    const dims = this.term ? { cols: this.term.cols, rows: this.term.rows } : { cols: 80, rows: 24 };
    this.bridge.start({
      file: profile.file,
      args: profile.args,
      cwd: this.cwd,
      cols: dims.cols,
      rows: dims.rows,
      env: {},
    });

    if (this.elevated) {
      new Notice('RobTerminal: approve the UAC prompt to attach the admin shell.');
    }
  }

  onControl(msg) {
    switch (msg.t) {
      case 'spawned':
        this.shellPid = msg.pid;
        this.exited = false;
        this.setStatus('live', this.elevated ? 'admin' : 'live');
        this.scheduleFit();
        // A drawer booting under the chat must not steal the composer's focus.
        if (this.surface === 'terminal') this.focusTerm();
        break;
      case 'exit':
        this.exited = true;
        this.setStatus('dead', 'exited ' + msg.code);
        this.writeNotice('\r\n\x1b[90m[process exited with code ' + msg.code +
          ' \u2014 Ctrl+Shift+R to restart]\x1b[0m\r\n');
        break;
      case 'disconnected':
        if (!this.exited) {
          this.exited = true;
          this.setStatus('dead', 'disconnected');
          this.writeNotice('\r\n\x1b[90m[terminal host disconnected \u2014 Ctrl+Shift+R to restart]\x1b[0m\r\n');
        }
        break;
      case 'error':
        this.fatal(msg.message);
        break;
      default:
        break;
    }
  }

  writeNotice(text) {
    if (this.term) this.term.write(text);
  }

  fatal(message) {
    this.setStatus('dead', 'failed');
    this.writeNotice('\r\n\x1b[91mRobTerminal: ' + message + '\x1b[0m\r\n');
    new Notice('RobTerminal: ' + message, 8000);
  }

  restart() {
    if (!this.term) {
      this.ensureTerminal();
      return;
    }
    if (this.bridge) {
      this.bridge.dispose();
      this.bridge = null;
    }
    if (this.term) this.term.reset();
    this.exited = false;
    this.connect();
  }

  /** Re-points this pane at another directory by restarting the shell there. */
  changeDirectory(dir) {
    this.cwd = dir;
    this.updateTitle();
    if (this.term) this.restart();
  }

  /* ---------------- keys ---------------- */

  onTermKey(evt) {
    if (evt.type !== 'keydown') return true;

    // A psmux prefix chord is in flight: whatever comes next belongs to the
    // shell, bypassing every plugin shortcut and Obsidian binding below.
    if (this.prefixArmed) {
      evt.stopPropagation();
      if (!MODIFIER_KEYS.has(evt.key)) this.disarmPrefix();
      return true;
    }

    const prefix = this.plugin.prefixChord();
    if (prefix && matchesChord(evt, prefix)) {
      evt.stopPropagation();
      this.armPrefix();
      return true; // psmux still needs to see the prefix itself
    }

    // Ctrl+Alt+* are the plugin's launch bindings; let them reach Obsidian
    // instead of the shell.
    if (evt.ctrlKey && evt.altKey) return false;

    if (evt.ctrlKey && evt.shiftKey) {
      const key = evt.key.toLowerCase();
      if (key === 'c') {
        const sel = this.term.getSelection();
        if (sel) {
          navigator.clipboard.writeText(sel);
          this.term.clearSelection();
        }
        return false;
      }
      if (key === 'v') {
        navigator.clipboard.readText().then((text) => {
          if (text && this.bridge) this.term.paste(text);
        });
        return false;
      }
      if (key === 'f') { this.toggleSearch(); return false; }
      if (key === 'r') { this.restart(); return false; }
      if (key === 'm') { this.toggleSurface(); return false; }
      if (key === 'n') {
        this.plugin.openTerminal({ dir: this.cwd, mode: 'split', profileId: this.profileId });
        return false;
      }
    }

    // Ctrl+L clears the pane. Full-screen apps (psmux, vim) live on the
    // alternate buffer and keep it as their redraw key.
    if (evt.ctrlKey && !evt.shiftKey && evt.key.toLowerCase() === 'l') {
      if (this.onAltBuffer()) return true;
      this.clearOutput();
      return false;
    }

    // Anything else is the shell's: Ctrl+C interrupts for real, Ctrl+B is
    // psmux's prefix, Ctrl+R is history search.
    return true;
  }

  armPrefix() {
    this.prefixArmed = true;
    if (this.prefixEl) this.prefixEl.removeClass('hidden');
    window.clearTimeout(this.prefixTimer);
    this.prefixTimer = window.setTimeout(() => this.disarmPrefix(), PREFIX_WINDOW_MS);
  }

  disarmPrefix() {
    this.prefixArmed = false;
    window.clearTimeout(this.prefixTimer);
    if (this.prefixEl) this.prefixEl.addClass('hidden');
  }

  onAltBuffer() {
    return !!(this.term && this.term.buffer &&
      this.term.buffer.active && this.term.buffer.active.type === 'alternate');
  }

  /** Wipes screen and scrollback; the prompt line becomes the first line. */
  clearOutput() {
    if (!this.term) return;
    if (this.onAltBuffer()) {
      // A full-screen app owns the buffer; ask it to redraw instead.
      if (this.bridge) this.bridge.write('\x0c');
      return;
    }
    this.term.clear();
    // ConPTY keeps its own screen model; reset it too or it will keep
    // painting at the old cursor row as if nothing was cleared.
    if (this.bridge) this.bridge.clearPty();
  }

  toggleSearch(force) {
    const show = force === undefined ? this.searchWrap.hasClass('hidden') : force;
    this.searchWrap.toggleClass('hidden', !show);
    if (show) {
      this.searchInput.focus();
      this.searchInput.select();
    } else {
      if (this.searchAddon) this.searchAddon.clearDecorations();
      this.focusTerm();
    }
  }

  /* ---------------- layout ---------------- */

  scheduleFit() {
    if (this.fitPending) return;
    this.fitPending = true;
    window.requestAnimationFrame(() => {
      this.fitPending = false;
      this.fit();
    });
  }

  fit() {
    if (!this.fitAddon || !this.termEl) return;
    if (!this.termEl.clientWidth || !this.termEl.clientHeight) return; // hidden tab
    try { this.fitAddon.fit(); } catch (_) { /* mid-teardown */ }
  }

  onResize() { this.scheduleFit(); }

  focusTerm() {
    if (this.term && !this.termEl.hasClass('robchat-hidden')) this.term.focus();
  }

  setStatus(cls, label) {
    if (!this.statusEl) return;
    this.statusEl.className = 'robterm-status robterm-status-' + cls;
    this.statusEl.setText(label);
  }

  updateTitle() {
    if (this.titleEl) {
      const profile = this.plugin.profileById(this.profileId);
      const parts = this.cwd.split(/[\\/]/).filter(Boolean);
      const short = parts.length > 2 ? '\u2026\\' + parts.slice(-2).join('\\') : this.cwd;
      this.titleEl.setText(profile.name + '  \u00b7  ' + short);
      this.titleEl.setAttribute('aria-label', this.cwd);
    }
    if (this.leaf && typeof this.leaf.updateHeader === 'function') this.leaf.updateHeader();
  }

  applySettings() {
    const s = this.plugin.settings;
    if (!this.term) return;
    this.term.options.fontSize = s.fontSize;
    this.term.options.fontFamily = s.fontFamily || 'Cascadia Mono, Consolas, "Courier New", monospace';
    this.term.options.scrollback = s.scrollback;
    this.term.options.cursorStyle = s.cursorStyle;
    this.term.options.cursorBlink = s.cursorBlink;
    this.scheduleFit();
  }

  applyTheme() {
    if (this.term) this.term.options.theme = obsidianTheme();
  }

  async onClose() {
    this.plugin.releaseKeyboard(this);
    window.clearTimeout(this.prefixTimer);
    for (const panel of Object.values(this.panels)) panel.dispose();
    this.panels = {};
    if (this.resizeObserver) {
      this.resizeObserver.disconnect();
      this.resizeObserver = null;
    }
    if (this.bridge) {
      this.bridge.dispose();
      this.bridge = null;
    }
    if (this.term) {
      this.term.dispose();
      this.term = null;
    }
  }
}

/* ------------------------------------------------------------------ *
 * Plugin
 * ------------------------------------------------------------------ */

class RobTerminalPlugin extends Plugin {
  async onload() {
    await this.loadSettings();

    if (!Platform.isDesktopApp) {
      new Notice('RobTerminal only works on desktop Obsidian.');
      return;
    }

    this.profiles = detectProfiles();
    if (!this.profiles.length) {
      new Notice('RobTerminal: no usable shell found on this machine.');
      return;
    }

    this.chatStore = new ChatStore(nodePath.join(this.pluginDir(), 'chats'));
    this.app.workspace.onLayoutReady(() => loadChatLibs());
    this.registerView(VIEW_TYPE_ROBTERM, (leaf) => new RobTerminalView(leaf, this));

    if (this.settings.showRibbonIcon) {
      this.addRibbonIcon('terminal', 'RobTerminal: open terminal here', () =>
        this.openTerminal({ mode: 'split' }));
      this.addRibbonIcon(AGENTS.claude.icon, 'RobTerminal: open AI chat (Claude / Codex)', () =>
        this.openTerminal({ mode: 'split', surface: 'claude' }));
    }

    this.registerCommands();
    this.registerMenus();

    this.registerEvent(this.app.workspace.on('css-change', () => {
      for (const view of this.terminalViews()) view.applyTheme();
    }));

    this.addSettingTab(new RobTerminalSettingTab(this.app, this));
  }

  onunload() {
    if (this.termScope) {
      this.app.keymap.popScope(this.termScope);
      this.termScope = null;
    }
    if (this.chatStore) this.chatStore.flush(true);
    if (this.stt) {
      this.stt.dispose();
      this.stt = null;
    }
  }

  /* ---------------- settings ---------------- */

  async loadSettings() {
    this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
  }

  async saveSettings() {
    window.clearTimeout(this.saveTimer);
    await this.saveData(this.settings);
  }

  /** Debounced save for chatty state such as composer history. */
  saveSettingsSoon() {
    window.clearTimeout(this.saveTimer);
    this.saveTimer = window.setTimeout(() => this.saveData(this.settings), 1500);
  }

  /** The speech-to-text server, or null when none is configured. */
  speech() {
    const def = defaultSttPaths();
    const python = this.settings.sttPython || def.python;
    const script = this.settings.sttScript || def.script;
    if (!exists(python) || !exists(script)) return null;
    if (this.stt && (this.stt.python !== python || this.stt.script !== script)) {
      this.stt.dispose();
      this.stt = null;
    }
    if (!this.stt) this.stt = new SttServer(python, script);
    return this.stt;
  }

  /* ---------------- paths and profiles ---------------- */

  vaultBase() {
    const adapter = this.app.vault.adapter;
    if (adapter instanceof FileSystemAdapter) return adapter.getBasePath();
    if (typeof adapter.getBasePath === 'function') return adapter.getBasePath();
    return null;
  }

  pluginDir() {
    const adapter = this.app.vault.adapter;
    if (this.manifest.dir && typeof adapter.getFullPath === 'function') {
      return adapter.getFullPath(this.manifest.dir);
    }
    return nodePath.join(this.vaultBase(), this.app.vault.configDir, 'plugins', this.manifest.id);
  }

  profileById(id) {
    const wanted = id || this.settings.defaultProfile;
    return this.profiles.find((p) => p.id === wanted) || this.profiles[0];
  }

  /* ---------------- keyboard ownership ----------------
   *
   * Obsidian's hotkey manager listens for keydown on WINDOW in the CAPTURE
   * phase, so it beats every element handler: Ctrl+B became "toggle bold"
   * and Ctrl+L "toggle checkbox" before xterm.js ever saw the event, and no
   * stopPropagation further down can prevent that. While a terminal has
   * focus we push a Scope, which suppresses global hotkeys wholesale; the
   * plugin's own launch bindings are re-registered inside it so they keep
   * working (respecting any custom hotkeys from Settings > Hotkeys).
   */

  scopeCommandIds() {
    const ids = Object.keys(DEFAULT_COMMAND_HOTKEYS)
      .concat(['terminal-new-tab', 'terminal-popout-window', 'reveal-in-explorer', 'clear-terminal',
        'chat-claude', 'chat-codex', 'toggle-surface', 'scratch-toggle']);
    for (const profile of this.profiles || []) ids.push('open-profile-' + profile.id);
    return ids;
  }

  hotkeysFor(fullId, shortId) {
    const hm = this.app.hotkeyManager;
    try {
      if (hm && typeof hm.getHotkeys === 'function') {
        const custom = hm.getHotkeys(fullId);
        if (custom && custom.length) return custom;
      }
      if (hm && typeof hm.getDefaultHotkeys === 'function') {
        const def = hm.getDefaultHotkeys(fullId);
        if (def && def.length) return def;
      }
    } catch (_) { /* internal API drift; fall back to our own table */ }
    return DEFAULT_COMMAND_HOTKEYS[shortId] || [];
  }

  buildTerminalScope() {
    const scope = new Scope(); // no parent: global hotkeys stay suppressed
    for (const id of this.scopeCommandIds()) {
      const fullId = this.manifest.id + ':' + id;
      for (const hk of this.hotkeysFor(fullId, id)) {
        if (!hk || !hk.key) continue;
        scope.register(hk.modifiers || [], hk.key, () => {
          const view = this.activeTerminal();
          if (view && view.prefixArmed) return true; // psmux chord in flight
          this.app.commands.executeCommandById(fullId);
          return false;
        });
      }
    }
    return scope;
  }

  claimKeyboard(view) {
    if (!this.focusedTerms) this.focusedTerms = new Set();
    const wasEmpty = this.focusedTerms.size === 0;
    this.focusedTerms.add(view);
    if (wasEmpty && !this.termScope) {
      this.termScope = this.buildTerminalScope();
      this.app.keymap.pushScope(this.termScope);
    }
  }

  releaseKeyboard(view) {
    if (!this.focusedTerms || !this.focusedTerms.delete(view)) return;
    if (this.focusedTerms.size === 0 && this.termScope) {
      this.app.keymap.popScope(this.termScope);
      this.termScope = null;
    }
  }

  /** Parsed psmux prefix chord, re-parsed only when the setting changes. */
  prefixChord() {
    if (this.prefixSpec !== this.settings.psmuxPrefix) {
      this.prefixSpec = this.settings.psmuxPrefix;
      this.parsedPrefix = parseKeyChord(this.prefixSpec);
    }
    return this.parsedPrefix;
  }

  /** Absolute directory for a TFile/TFolder; folders map to themselves. */
  dirForAbstractFile(file) {
    const base = this.vaultBase();
    if (!base) return process.cwd();
    if (!file) return base;
    const isFolder = file instanceof TFolder || file.children !== undefined;
    const rel = isFolder ? file.path : (file.parent ? file.parent.path : '');
    if (!rel || rel === '/' || rel === '.') return base;
    return nodePath.join(base, rel);
  }

  dirForActiveFile() {
    return this.dirForAbstractFile(this.app.workspace.getActiveFile());
  }

  terminalViews() {
    return this.app.workspace
      .getLeavesOfType(VIEW_TYPE_ROBTERM)
      .map((leaf) => leaf.view)
      .filter((view) => view instanceof RobTerminalView);
  }

  activeTerminal() {
    return this.app.workspace.getActiveViewOfType(RobTerminalView);
  }

  /** Active terminal's directory wins over the active note's folder. */
  contextDir() {
    const view = this.activeTerminal();
    return view ? view.cwd : this.dirForActiveFile();
  }

  /* ---------------- opening ---------------- */

  /**
   * @param {object} o
   * @param {string}  [o.dir]
   * @param {'split'|'tab'|'window'} [o.mode]
   * @param {string}  [o.profileId]
   * @param {boolean} [o.elevated]
   */
  async openTerminal(o) {
    const opts = o || {};
    const dir = opts.dir || this.dirForActiveFile();
    const mode = opts.mode || 'split';
    const { workspace } = this.app;

    if (this.settings.reuseExistingPane && mode === 'split' && !opts.elevated) {
      const existing = this.terminalViews().find((v) => !v.elevated);
      if (existing) {
        workspace.revealLeaf(existing.leaf);
        existing.changeDirectory(dir);
        existing.setSurface(opts.surface || existing.surface);
        return existing;
      }
    }

    let leaf;
    if (mode === 'window') leaf = workspace.getLeaf('window');
    else if (mode === 'tab') leaf = workspace.getLeaf('tab');
    else leaf = workspace.getLeaf('split', this.settings.splitDirection);

    await leaf.setViewState({
      type: VIEW_TYPE_ROBTERM,
      active: true,
      state: {
        cwd: dir,
        profileId: opts.profileId || this.settings.defaultProfile,
        surface: opts.surface || 'terminal',
      },
    });
    workspace.revealLeaf(leaf);

    // Elevation is deliberately set after setState, which always clears it, so
    // that a restored workspace never triggers an unexpected UAC prompt.
    if (opts.elevated && leaf.view instanceof RobTerminalView) {
      leaf.view.elevated = true;
    }
    return leaf.view instanceof RobTerminalView ? leaf.view : null;
  }

  /* ---------------- scratch note + side questions from notes ---------------- */

  /** Keeps closed scratch notes in memory (never on disk) so a close can be undone. */
  stashScratch(text) {
    if (!this.closedScratches) this.closedScratches = [];
    this.closedScratches = this.closedScratches.filter((s) => s.text !== text);
    this.closedScratches.push({ text, ts: Date.now() });
    if (this.closedScratches.length > 10) this.closedScratches.shift();
  }

  lastStashedScratch() {
    const list = this.closedScratches || [];
    return list.length ? list[list.length - 1] : null;
  }

  takeStashedScratch(text) {
    if (this.closedScratches) this.closedScratches = this.closedScratches.filter((s) => s.text !== text);
  }

  /** The chat pane that note actions go to: the last chat used, or a new one. */
  async chatTarget(file) {
    const views = this.terminalViews();
    let view = views.includes(this.lastChatView) ? this.lastChatView : null;
    if (!view) view = views.find((v) => v.surface !== 'terminal') || null;
    if (!view) view = await this.openTerminal({ mode: 'split', surface: 'claude', dir: this.dirForAbstractFile(file) });
    if (!view) return null;
    this.app.workspace.revealLeaf(view.leaf);
    return view.chatPanel();
  }

  chatTargetName() {
    const views = this.terminalViews();
    const view = views.includes(this.lastChatView) ? this.lastChatView : views.find((v) => v.surface !== 'terminal');
    const id = view && view.surface !== 'terminal' ? view.surface : view ? view.lastChat : 'claude';
    return (AGENTS[id] || AGENTS.claude).name;
  }

  async askAboutSelection(editor, mdView) {
    const text = editor.getSelection().trim();
    if (!text) return;
    const file = mdView && mdView.file;
    const line = editor.getCursor('from').line + 1;
    const panel = await this.chatTarget(file);
    if (!panel) return;
    panel.askAbout({
      text,
      source: 'note',
      path: file ? file.path : '',
      line,
      label: 'From ' + (file ? file.basename : 'a note') + ', line ' + line,
      fork: false,
      context: editor.getValue(),
    });
  }

  async addSelectionToScratch(editor, mdView) {
    const text = editor.getSelection().trim();
    if (!text) return;
    const panel = await this.chatTarget(mdView && mdView.file);
    if (!panel) return;
    panel.ensureScratch().append(text, 'you');
  }

  /* ---------------- commands ---------------- */

  registerCommands() {
    this.addCommand({
      id: 'terminal-here',
      name: 'Open terminal below current note',
      hotkeys: DEFAULT_COMMAND_HOTKEYS['terminal-here'],
      callback: () => this.openTerminal({ mode: 'split' }),
    });

    this.addCommand({
      id: 'terminal-vault-root',
      name: 'Open terminal at vault root',
      hotkeys: DEFAULT_COMMAND_HOTKEYS['terminal-vault-root'],
      callback: () => this.openTerminal({ dir: this.vaultBase(), mode: 'split' }),
    });

    this.addCommand({
      id: 'terminal-admin',
      name: 'Open Administrator terminal here (UAC)',
      hotkeys: DEFAULT_COMMAND_HOTKEYS['terminal-admin'],
      callback: () => this.openTerminal({ dir: this.contextDir(), mode: 'split', elevated: true }),
    });

    this.addCommand({
      id: 'terminal-new-tab',
      name: 'Open terminal in a new tab',
      callback: () => this.openTerminal({ mode: 'tab' }),
    });

    this.addCommand({
      id: 'terminal-popout-window',
      name: 'Open terminal in a popout window',
      callback: () => this.openTerminal({ mode: 'window' }),
    });

    this.addCommand({
      id: 'terminal-focus',
      name: 'Focus terminal (open one if none)',
      hotkeys: DEFAULT_COMMAND_HOTKEYS['terminal-focus'],
      callback: () => {
        const views = this.terminalViews();
        if (!views.length) {
          this.openTerminal({ mode: 'split' });
          return;
        }
        this.app.workspace.revealLeaf(views[0].leaf);
        views[0].focusTerm();
      },
    });

    this.addCommand({
      id: 'external-here',
      name: 'Open external console window here',
      hotkeys: DEFAULT_COMMAND_HOTKEYS['external-here'],
      callback: () => launchExternal(this.contextDir(), this.profileById('')),
    });

    this.addCommand({
      id: 'restart-session',
      name: 'Restart active terminal',
      hotkeys: DEFAULT_COMMAND_HOTKEYS['restart-session'],
      checkCallback: (checking) => {
        const view = this.activeTerminal();
        if (!view) return false;
        if (!checking) view.restart();
        return true;
      },
    });

    this.addCommand({
      id: 'clear-terminal',
      name: 'Clear active terminal output',
      checkCallback: (checking) => {
        const view = this.activeTerminal();
        if (!view) return false;
        if (!checking) view.clearOutput();
        return true;
      },
    });

    this.addCommand({
      id: 'reveal-in-explorer',
      name: 'Reveal current folder in File Explorer',
      callback: () => revealInExplorer(this.contextDir()),
    });

    this.addCommand({
      id: 'chat-claude',
      name: 'Open Claude chat below current note',
      callback: () => this.openTerminal({ mode: 'split', surface: 'claude' }),
    });

    this.addCommand({
      id: 'chat-codex',
      name: 'Open Codex chat below current note',
      callback: () => this.openTerminal({ mode: 'split', surface: 'codex' }),
    });

    this.addCommand({
      id: 'ask-selection',
      name: 'Ask about the selected text (side question)',
      editorCheckCallback: (checking, editor, view) => {
        if (!editor.getSelection().trim()) return false;
        if (!checking) this.askAboutSelection(editor, view);
        return true;
      },
    });

    this.addCommand({
      id: 'scratch-add-selection',
      name: 'Add the selected text to the scratch note',
      editorCheckCallback: (checking, editor, view) => {
        if (!editor.getSelection().trim()) return false;
        if (!checking) this.addSelectionToScratch(editor, view);
        return true;
      },
    });

    this.addCommand({
      id: 'scratch-toggle',
      name: 'Show or hide the scratch note',
      callback: async () => {
        const panel = await this.chatTarget(this.app.workspace.getActiveFile());
        if (panel) panel.toggleScratch();
      },
    });

    this.addCommand({
      id: 'toggle-surface',
      name: 'Toggle plain terminal / chat view in the active pane',
      checkCallback: (checking) => {
        const view = this.activeTerminal();
        if (!view) return false;
        if (!checking) view.toggleSurface();
        return true;
      },
    });

    // One command per detected shell so any of them can get its own hotkey.
    for (const profile of this.profiles) {
      this.addCommand({
        id: 'open-profile-' + profile.id,
        name: 'Open terminal: ' + profile.name,
        callback: () => this.openTerminal({ mode: 'split', profileId: profile.id }),
      });
    }
  }

  /* ---------------- context menus ---------------- */

  registerMenus() {
    this.registerEvent(this.app.workspace.on('file-menu', (menu, file) => {
      this.addMenuEntries(menu, this.dirForAbstractFile(file));
    }));

    this.registerEvent(this.app.workspace.on('editor-menu', (menu, editor, view) => {
      const selected = editor && typeof editor.getSelection === 'function' ? editor.getSelection().trim() : '';
      if (selected) {
        menu.addItem((item) => item
          .setTitle('Ask ' + this.chatTargetName() + ' about selection')
          .setIcon(ASK_ICON)
          .onClick(() => this.askAboutSelection(editor, view)));
        menu.addItem((item) => item
          .setTitle('Add selection to scratch note')
          .setIcon(SCRATCH_ICON)
          .onClick(() => this.addSelectionToScratch(editor, view)));
      }
      if (view && view.file) this.addMenuEntries(menu, this.dirForAbstractFile(view.file));
    }));
  }

  addMenuEntries(menu, dir) {
    menu.addItem((item) => {
      item.setTitle('Launch terminal').setIcon('terminal');

      if (typeof item.setSubmenu !== 'function') {
        item.onClick(() => this.openTerminal({ dir, mode: 'split' }));
        return;
      }

      const sub = item.setSubmenu();
      sub.addItem((s) => s
        .setTitle('Split below')
        .setIcon('terminal')
        .onClick(() => this.openTerminal({ dir, mode: 'split' })));
      sub.addItem((s) => s
        .setTitle('New tab')
        .setIcon('layout')
        .onClick(() => this.openTerminal({ dir, mode: 'tab' })));
      sub.addItem((s) => s
        .setTitle('As Administrator (UAC)')
        .setIcon('shield')
        .onClick(() => this.openTerminal({ dir, mode: 'split', elevated: true })));
      sub.addSeparator();
      for (const agent of Object.values(AGENTS)) {
        sub.addItem((s) => s
          .setTitle(agent.name + ' chat')
          .setIcon(agent.icon)
          .onClick(() => this.openTerminal({ dir, mode: 'split', surface: agent.id })));
      }
      sub.addSeparator();
      for (const profile of this.profiles) {
        sub.addItem((s) => s
          .setTitle(profile.name)
          .setIcon(profile.icon)
          .onClick(() => this.openTerminal({ dir, mode: 'split', profileId: profile.id })));
      }
      sub.addSeparator();
      sub.addItem((s) => s
        .setTitle('External console window')
        .setIcon('external-link')
        .onClick(() => launchExternal(dir, this.profileById(''))));
      sub.addItem((s) => s
        .setTitle('Reveal in File Explorer')
        .setIcon('folder-open')
        .onClick(() => revealInExplorer(dir)));
    });
  }
}

/* ------------------------------------------------------------------ *
 * Settings tab
 * ------------------------------------------------------------------ */

class RobTerminalSettingTab extends PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  refreshViews() {
    for (const view of this.plugin.terminalViews()) view.applySettings();
  }

  display() {
    const { containerEl } = this;
    containerEl.empty();

    const profiles = this.plugin.profiles || [];
    const node = discoverNode(this.plugin.settings.nodePath);

    new Setting(containerEl)
      .setName('Default shell')
      .setDesc('Detected: ' + profiles.map((p) => p.name).join(', '))
      .addDropdown((drop) => {
        for (const p of profiles) drop.addOption(p.id, p.name);
        drop.setValue(this.plugin.profileById('').id);
        drop.onChange(async (value) => {
          this.plugin.settings.defaultProfile = value;
          await this.plugin.saveSettings();
        });
      });

    new Setting(containerEl)
      .setName('Node runtime')
      .setDesc(
        node.electron
          ? 'No system Node found; falling back to Obsidian\u2019s runtime. Installing Node.js is more reliable.'
          : 'Runs the PTY host. Detected: ' + node.path,
      )
      .addText((text) => text
        .setPlaceholder(node.path)
        .setValue(this.plugin.settings.nodePath)
        .onChange(async (value) => {
          this.plugin.settings.nodePath = value.trim();
          cachedNode = null;
          await this.plugin.saveSettings();
        }));

    new Setting(containerEl)
      .setName('Split direction')
      .setDesc('Horizontal puts the terminal beneath the note.')
      .addDropdown((drop) => drop
        .addOption('horizontal', 'Horizontal (below)')
        .addOption('vertical', 'Vertical (right)')
        .setValue(this.plugin.settings.splitDirection)
        .onChange(async (value) => {
          this.plugin.settings.splitDirection = value;
          await this.plugin.saveSettings();
        }));

    new Setting(containerEl)
      .setName('Reuse one terminal pane')
      .setDesc('Restart the existing terminal in the new folder instead of opening another pane.')
      .addToggle((t) => t
        .setValue(this.plugin.settings.reuseExistingPane)
        .onChange(async (value) => {
          this.plugin.settings.reuseExistingPane = value;
          await this.plugin.saveSettings();
        }));

    containerEl.createEl('h3', { text: 'Appearance' });

    new Setting(containerEl)
      .setName('Font size')
      .addSlider((sl) => sl
        .setLimits(8, 24, 1)
        .setValue(this.plugin.settings.fontSize)
        .setDynamicTooltip()
        .onChange(async (value) => {
          this.plugin.settings.fontSize = value;
          await this.plugin.saveSettings();
          this.refreshViews();
        }));

    new Setting(containerEl)
      .setName('Font family')
      .setDesc('Use a Nerd Font here if your prompt or psmux theme needs glyphs.')
      .addText((text) => text
        .setPlaceholder('Cascadia Mono, Consolas')
        .setValue(this.plugin.settings.fontFamily)
        .onChange(async (value) => {
          this.plugin.settings.fontFamily = value.trim();
          await this.plugin.saveSettings();
          this.refreshViews();
        }));

    new Setting(containerEl)
      .setName('Scrollback lines')
      .addSlider((sl) => sl
        .setLimits(1000, 50000, 1000)
        .setValue(this.plugin.settings.scrollback)
        .setDynamicTooltip()
        .onChange(async (value) => {
          this.plugin.settings.scrollback = value;
          await this.plugin.saveSettings();
          this.refreshViews();
        }));

    new Setting(containerEl)
      .setName('Cursor style')
      .addDropdown((drop) => drop
        .addOption('block', 'Block')
        .addOption('bar', 'Bar')
        .addOption('underline', 'Underline')
        .setValue(this.plugin.settings.cursorStyle)
        .onChange(async (value) => {
          this.plugin.settings.cursorStyle = value;
          await this.plugin.saveSettings();
          this.refreshViews();
        }));

    new Setting(containerEl)
      .setName('Blinking cursor')
      .addToggle((t) => t
        .setValue(this.plugin.settings.cursorBlink)
        .onChange(async (value) => {
          this.plugin.settings.cursorBlink = value;
          await this.plugin.saveSettings();
          this.refreshViews();
        }));

    new Setting(containerEl)
      .setName('GPU rendering')
      .setDesc('WebGL renderer. Turn off if you see artefacts. Applies to new terminals.')
      .addToggle((t) => t
        .setValue(this.plugin.settings.useWebgl)
        .onChange(async (value) => {
          this.plugin.settings.useWebgl = value;
          await this.plugin.saveSettings();
        }));

    new Setting(containerEl)
      .setName('Show ribbon icon')
      .setDesc('Applies after reloading the plugin.')
      .addToggle((t) => t
        .setValue(this.plugin.settings.showRibbonIcon)
        .onChange(async (value) => {
          this.plugin.settings.showRibbonIcon = value;
          await this.plugin.saveSettings();
        }));

    containerEl.createEl('h3', { text: 'AI chat' });
    containerEl.createEl('p', {
      cls: 'robterm-hint',
      text: 'The Claude and Codex tabs run the real CLIs headless (claude -p, codex exec) with JSON ' +
        'output and render the answers with Obsidian’s Markdown renderer. Each chat resumes its own ' +
        'session. Chats are saved under the plugin folder in chats/. These defaults apply to new chats; ' +
        'the chips in a chat’s header change that chat only.',
    });

    const exeSetting = (name, key, id) => {
      const found = findAgentExe(id, '');
      new Setting(containerEl)
        .setName(name)
        .setDesc(found ? 'Detected: ' + found : 'Not found on PATH — set the full path.')
        .addText((text) => text
          .setPlaceholder(found || id + '.exe')
          .setValue(this.plugin.settings[key])
          .onChange(async (value) => {
            this.plugin.settings[key] = value.trim();
            await this.plugin.saveSettings();
          }));
    };
    exeSetting('Claude Code executable', 'claudePath', 'claude');
    exeSetting('Codex executable', 'codexPath', 'codex');

    new Setting(containerEl)
      .setName('Claude permission mode')
      .setDesc('Headless Claude cannot ask you, so a tool that needs approval is either auto-judged or denied.')
      .addDropdown((drop) => {
        for (const [value, label, desc] of CLAUDE_PERMISSIONS) drop.addOption(value, label + ' — ' + desc);
        drop.setValue(this.plugin.settings.claudePermission);
        drop.onChange(async (value) => {
          this.plugin.settings.claudePermission = value;
          await this.plugin.saveSettings();
        });
      });

    new Setting(containerEl)
      .setName('Claude model')
      .addDropdown((drop) => {
        for (const [value, label] of CLAUDE_MODELS) drop.addOption(value, label);
        drop.setValue(this.plugin.settings.claudeModel);
        drop.onChange(async (value) => {
          this.plugin.settings.claudeModel = value;
          await this.plugin.saveSettings();
        });
      });

    new Setting(containerEl)
      .setName('Codex sandbox')
      .addDropdown((drop) => {
        for (const [value, label, desc] of CODEX_SANDBOXES) drop.addOption(value, label + ' — ' + desc);
        drop.setValue(this.plugin.settings.codexSandbox);
        drop.onChange(async (value) => {
          this.plugin.settings.codexSandbox = value;
          await this.plugin.saveSettings();
        });
      });

    new Setting(containerEl)
      .setName('Codex model')
      .setDesc('Empty uses the model from ~/.codex/config.toml.')
      .addText((text) => text
        .setPlaceholder('config default')
        .setValue(this.plugin.settings.codexModel)
        .onChange(async (value) => {
          this.plugin.settings.codexModel = value.trim();
          await this.plugin.saveSettings();
        }));

    containerEl.createEl('h3', { text: 'Voice' });
    const sttDef = defaultSttPaths();
    containerEl.createEl('p', {
      cls: 'robterm-hint',
      text: 'The mic button records locally and sends 16 kHz audio to a speech-to-text process that ' +
        'speaks the jarvis-voice stt_server.py protocol (faster-whisper). Nothing leaves this machine. ' +
        (sttDef.script ? 'Found jarvis-voice, so the defaults below already work.' : 'jarvis-voice was not found; set both paths.'),
    });

    new Setting(containerEl)
      .setName('Speech Python')
      .addText((text) => text
        .setPlaceholder(sttDef.python || 'path\\to\\python.exe')
        .setValue(this.plugin.settings.sttPython)
        .onChange(async (value) => {
          this.plugin.settings.sttPython = value.trim();
          await this.plugin.saveSettings();
        }));

    new Setting(containerEl)
      .setName('Speech server script')
      .addText((text) => text
        .setPlaceholder(sttDef.script || 'path\\to\\stt_server.py')
        .setValue(this.plugin.settings.sttScript)
        .onChange(async (value) => {
          this.plugin.settings.sttScript = value.trim();
          await this.plugin.saveSettings();
        }));

    new Setting(containerEl)
      .setName('Send after dictation')
      .setDesc('Off: the transcript lands in the box for you to check. On: it is sent straight away.')
      .addToggle((t) => t
        .setValue(this.plugin.settings.voiceAutoSend)
        .onChange(async (value) => {
          this.plugin.settings.voiceAutoSend = value;
          await this.plugin.saveSettings();
        }));

    containerEl.createEl('h3', { text: 'Keyboard' });

    new Setting(containerEl)
      .setName('psmux prefix key')
      .setDesc('After this chord the next keystroke always goes to the shell, bypassing ' +
        'the plugin\u2019s Ctrl+Shift shortcuts and Obsidian\u2019s Ctrl+Alt bindings, so every ' +
        'psmux "prefix + key" combination works. Format: ctrl+b, ctrl+space, ctrl+shift+a. ' +
        'Leave empty to disable.')
      .addText((text) => text
        .setPlaceholder('ctrl+b')
        .setValue(this.plugin.settings.psmuxPrefix)
        .onChange(async (value) => {
          this.plugin.settings.psmuxPrefix = value.trim().toLowerCase();
          await this.plugin.saveSettings();
        }));

    containerEl.createEl('p', {
      cls: 'robterm-hint',
      text: 'Inside a terminal every key goes to the shell \u2014 Ctrl+C interrupts, ' +
        'Ctrl+B is psmux\u2019s prefix, Ctrl+R searches history. Plugin actions use Ctrl+Shift. ' +
        'While a prefix chord is pending, a \u201cprefix\u201d badge shows in the toolbar.',
    });
    const list = containerEl.createEl('ul', { cls: 'robterm-keylist' });
    const rows = [
      ['Ctrl+Alt+`', 'Terminal below the current note'],
      ['Ctrl+Alt+Shift+`', 'Terminal at the vault root'],
      ['Ctrl+Alt+A', 'Administrator terminal in a pane (UAC)'],
      ['Ctrl+Alt+T', 'Focus the terminal'],
      ['Ctrl+Alt+E', 'External console window'],
      ['Ctrl+Alt+R', 'Restart the active terminal'],
      ['Ctrl+L', 'Clear output and scrollback (full-screen apps keep it as redraw)'],
      ['Ctrl+B, <key>', 'psmux chord \u2014 the second key bypasses all plugin shortcuts'],
      ['Ctrl+Shift+C / V', 'Copy / paste'],
      ['Ctrl+Shift+F', 'Find in scrollback'],
      ['Ctrl+Shift+R', 'Restart this terminal'],
      ['Ctrl+Shift+N', 'New terminal in the same directory'],
      ['Ctrl+Shift+M', 'Flip between the plain terminal and the chat view'],
    ];
    for (const [key, desc] of rows) {
      const li = list.createEl('li');
      li.createEl('code', { text: key });
      li.appendText(' \u2014 ' + desc);
    }
    containerEl.createEl('p', {
      cls: 'robterm-hint',
      text: 'Every shell also gets its own command, so you can bind one directly to psmux. ' +
        'Rebind under Settings > Hotkeys, search "RobTerminal".',
    });
  }
}

module.exports = RobTerminalPlugin;
module.exports.default = RobTerminalPlugin;
// For tests run outside Obsidian; the plugin itself never reads these.
module.exports._internals = {
  AgentRun, TurnBuilder, ChatStore, SttServer, toolBodyMarkdown, toolSummary, resampleTo16k, findAgentExe,
  scratchBlocks, extractScratch, stripScratch, fenceFor, scratchPrompt, quotePrompt, scratchCardHtml, messageText,
  codexArgs, FORK_MISSING_RE,
};
