const vscode = require('vscode');
const fs = require('fs');
const path = require('path');

const IGNORED_DIRS = new Set([
  '.git', 'node_modules', 'dist', 'build', 'out', '.next', '.nuxt',
  '.vscode', '__pycache__', '.venv', 'venv', 'coverage', '.cache', '.idea'
]);

const IGNORED_FILES = new Set([
  '.DS_Store', 'Thumbs.db', 'package-lock.json', 'yarn.lock',
  'pnpm-lock.yaml', 'poetry.lock', 'Pipfile.lock', 'Cargo.lock',
  'composer.lock', 'Gemfile.lock'
]);

const IGNORED_SUFFIXES = [
  '.vsix', '.lock', '.min.js', '.min.css', '.map'
];

const ALLOWED_EXTENSIONS = new Set([
  '.luau', '.lua', '.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs',
  '.json', '.md', '.txt', '.html', '.css', '.scss', '.py', '.sh',
  '.yml', '.yaml', '.toml', '.xml', '.svg', '.env.example'
]);

const MAX_FILE_SIZE_BYTES = 500 * 1024; // 500 KB

// Stores an in-memory snapshot of the last Apply operation
let lastBackup = null;

function getWorkspaceRoot() {
  const folders = vscode.workspace.workspaceFolders;
  if (!folders || folders.length === 0) return null;
  const activeEditor = vscode.window.activeTextEditor;
  if (activeEditor) {
    const ws = vscode.workspace.getWorkspaceFolder(activeEditor.document.uri);
    if (ws) return ws.uri.fsPath;
  }
  return folders[0].uri.fsPath;
}

function isSafePath(rootDir, relPath) {
  const resolvedRoot = path.resolve(rootDir);
  const fullPath = path.resolve(resolvedRoot, relPath);
  const relative = path.relative(resolvedRoot, fullPath);
  return {
    fullPath,
    safe: relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative)
  };
}

// Returns a fence longer than any backtick run that starts a line in the content
function fenceFor(content) {
  const runs = content.match(/^[ \t]*`{3,}/gm) || [];
  const longest = runs.reduce((max, r) => Math.max(max, r.trim().length), 2);
  return '`'.repeat(longest + 1);
}

// Line-based parser: headers count only outside code blocks
function parseResponse(rawText) {
  const lines = rawText.replace(/\r\n?/g, '\n').split('\n');
  const ops = [];
  const errors = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    const header = line.match(/^###\s*(FILE|PATCH|DELETE|CMD):(.*)$/i);

    if (!header) {
      if (ops.length > 0) {
        // closing fence of the chat-apply block: ignore everything after it
        if (/^`{5,}\s*$/.test(line)) break;
        if (line.trim() !== '') {
          errors.push({ message: `Line ${i + 1}: unexpected text outside a block (a code block probably ended too early): "${line.trim().slice(0, 80)}"` });
          break;
        }
      }
      i++;
      continue;
    }

    const type = header[1].toUpperCase();
    const relPath = header[2].trim();
    i++;

    if (type !== 'CMD' && !relPath) {
      errors.push({ message: `Line ${i}: ${type} without a path` });
      continue;
    }
    if (type === 'DELETE') {
      ops.push({ type, relPath });
      continue;
    }

    while (i < lines.length && lines[i].trim() === '') i++;
    const open = (lines[i] || '').match(/^(`{3,})[^`]*$/);
    if (!open) {
      errors.push({ message: `${type} ${relPath}: missing opening code fence` });
      break;
    }
    const closing = new RegExp(`^\`{${open[1].length},}\\s*$`);
    const body = [];
    i++;
    while (i < lines.length && !closing.test(lines[i])) body.push(lines[i++]);
    if (i >= lines.length) {
      errors.push({ message: `${type} ${relPath}: code block is not closed (response cut off?)` });
      break;
    }
    i++;
    ops.push({ type, relPath, body: body.map((l) => l + '\n').join('') });
  }

  return { ops, errors };
}

function parsePatch(body) {
  const blocks = [];
  let state = null;
  let search = [];
  let replace = [];

  for (const line of body.split('\n')) {
    if (state === null) {
      if (/^<{7}\s*SEARCH\s*$/.test(line)) {
        state = 'search';
        search = [];
        replace = [];
      } else if (line.trim() !== '') {
        return null;
      }
    } else if (state === 'search') {
      if (/^={7}\s*$/.test(line)) state = 'replace';
      else search.push(line);
    } else if (/^>{7}\s*REPLACE\s*$/.test(line)) {
      blocks.push({ search: search.join('\n'), replace: replace.join('\n') });
      state = null;
    } else {
      replace.push(line);
    }
  }

  return state === null && blocks.length > 0 ? blocks : null;
}

// Computes every change in memory. Nothing is written to disk here.
function planChanges(ops, rootDir) {
  const writes = new Map();
  const deletes = [];
  const errors = [];
  const stats = { written: 0, patched: 0, deleted: 0 };
  const order = { FILE: 0, PATCH: 1, DELETE: 2 };
  const fileOps = ops.filter((op) => op.type !== 'CMD').sort((a, b) => order[a.type] - order[b.type]);

  for (const { type, relPath, body } of fileOps) {
    const fail = (message) => errors.push({ message: `${type} ${relPath}: ${message}`, relPath, type });
    const { fullPath, safe } = isSafePath(rootDir, relPath);

    if (!safe) {
      fail('unsafe path');
      continue;
    }

    const exists = fs.existsSync(fullPath);

    if (type === 'DELETE') {
      if (exists || writes.has(fullPath)) {
        deletes.push(fullPath);
        stats.deleted++;
      }
      continue;
    }

    if (exists && fs.statSync(fullPath).isDirectory()) {
      fail('path is a directory');
      continue;
    }

    if (type === 'FILE') {
      writes.set(fullPath, body);
      stats.written++;
      continue;
    }

    if (!exists && !writes.has(fullPath)) {
      fail('file not found');
      continue;
    }

    const blocks = parsePatch(body);
    if (!blocks) {
      fail('malformed SEARCH/REPLACE markers');
      continue;
    }

    const original = writes.has(fullPath) ? writes.get(fullPath) : fs.readFileSync(fullPath, 'utf8');
    const usesCrlf = original.includes('\r\n');
    let updated = original.replace(/\r\n/g, '\n');
    let ok = true;

    blocks.forEach(({ search, replace }, n) => {
      const idx = search === '' ? -1 : updated.indexOf(search);
      if (idx === -1) {
        fail(`SEARCH block #${n + 1} not found:\n${search}`);
        ok = false;
        return;
      }
      let end = idx + search.length;
      // empty REPLACE removes the whole lines, including the line break
      if (replace === '' && updated[end] === '\n' && (idx === 0 || updated[idx - 1] === '\n')) end++;
      updated = updated.slice(0, idx) + replace + updated.slice(end);
    });

    if (ok) {
      writes.set(fullPath, usesCrlf ? updated.replace(/\n/g, '\r\n') : updated);
      stats.patched++;
    }
  }

  return { writes, deletes, errors, stats };
}

// Saves the state of a path (file, folder or missing) as raw bytes
function snapshotTarget(backupMap, fullPath) {
  if (backupMap.has(fullPath)) return;

  let stat;
  try {
    stat = fs.lstatSync(fullPath);
  } catch {
    backupMap.set(fullPath, { kind: 'missing' });
    return;
  }

  if (stat.isSymbolicLink()) {
    backupMap.set(fullPath, { kind: 'link', target: fs.readlinkSync(fullPath) });
  } else if (stat.isDirectory()) {
    backupMap.set(fullPath, { kind: 'dir' });
    for (const name of fs.readdirSync(fullPath)) {
      snapshotTarget(backupMap, path.join(fullPath, name));
    }
  } else {
    backupMap.set(fullPath, { kind: 'file', content: fs.readFileSync(fullPath) });
  }
}

function restoreEntries(entries) {
  let restored = 0;
  const failed = [];
  // remove what did not exist before (deepest first), then recreate the rest (parents first)
  const byDepth = [...entries].sort((a, b) => a[0].length - b[0].length);

  for (const [fullPath, info] of [...byDepth].reverse()) {
    if (info.kind !== 'missing' || !fs.existsSync(fullPath)) continue;
    try {
      const isDir = fs.statSync(fullPath).isDirectory();
      if (isDir) fs.rmdirSync(fullPath);
      else {
        fs.rmSync(fullPath);
        restored++;
      }
    } catch {
      failed.push(fullPath);
    }
  }

  for (const [fullPath, info] of byDepth) {
    try {
      if (info.kind === 'dir') {
        fs.mkdirSync(fullPath, { recursive: true });
      } else if (info.kind === 'file') {
        fs.mkdirSync(path.dirname(fullPath), { recursive: true });
        fs.writeFileSync(fullPath, info.content);
        restored++;
      } else if (info.kind === 'link' && !fs.existsSync(fullPath)) {
        fs.symlinkSync(info.target, fullPath);
        restored++;
      }
    } catch {
      failed.push(fullPath);
    }
  }

  return { restored, failed };
}

// All or nothing: any error means no file is changed
function applyBlocks(rawText, rootDir) {
  const { ops, errors: parseErrors } = parseResponse(rawText);
  const { writes, deletes, errors: planErrors, stats } = planChanges(ops, rootDir);
  const errors = [...parseErrors, ...planErrors];
  const none = { written: 0, patched: 0, deleted: 0 };

  if (errors.length > 0) return { stats: none, commands: [], errors };

  const backupMap = new Map();
  try {
    for (const [fullPath, content] of writes) {
      // remember folders that this write is going to create
      for (let dir = path.dirname(fullPath); !fs.existsSync(dir); dir = path.dirname(dir)) {
        backupMap.set(dir, { kind: 'missing' });
      }
      snapshotTarget(backupMap, fullPath);
      fs.mkdirSync(path.dirname(fullPath), { recursive: true });
      fs.writeFileSync(fullPath, content, 'utf8');
    }
    for (const fullPath of deletes) {
      snapshotTarget(backupMap, fullPath);
      fs.rmSync(fullPath, { recursive: true, force: true });
    }
  } catch (err) {
    const { failed } = restoreEntries(backupMap.entries());
    const note = failed.length > 0 ? ` Could not restore: ${failed.join(', ')}` : '';
    return { stats: none, commands: [], errors: [{ message: `Write failed: ${err.message}.${note}` }] };
  }

  if (backupMap.size > 0) {
    lastBackup = { rootDir, entries: Array.from(backupMap.entries()) };
  }

  const cleanMarkdownUrls = (text) =>
    text.replace(/\[(https?:\/\/[^\]]+)\]\(\1\)/g, '$1');

  const commands = ops
    .filter((op) => op.type === 'CMD')
    .map((op) => cleanMarkdownUrls(op.body).trim())
    .filter((block) => block.length > 0);

  return { stats, commands, errors };
}

// Text for the clipboard, ready to paste back into the AI chat
function buildErrorReport(errors, rootDir) {
  const parts = [
    'Chat Apply failed. NO files were changed. Fix the errors below and send the COMPLETE chat-apply block again (all operations, not only the broken ones).',
    `### ERRORS:\n${errors.map((e) => `- ${e.message}`).join('\n')}`
  ];
  const patched = new Set(errors.filter((e) => e.type === 'PATCH').map((e) => e.relPath));

  for (const relPath of patched) {
    const { fullPath, safe } = isSafePath(rootDir, relPath);
    if (!safe || !fs.existsSync(fullPath) || !fs.statSync(fullPath).isFile()) continue;
    if (fs.statSync(fullPath).size > MAX_FILE_SIZE_BYTES) continue;
    const content = fs.readFileSync(fullPath, 'utf8');
    const fence = fenceFor(content);
    parts.push(`### CURRENT CONTENT OF ${relPath}:\n${fence}\n${content.endsWith('\n') ? content : content + '\n'}${fence}`);
  }

  return parts.join('\n\n');
}

function undoBackup() {
  if (!lastBackup || lastBackup.entries.length === 0) return 0;
  const { restored } = restoreEntries(lastBackup.entries);
  lastBackup = null;
  return restored;
}

function collectFiles(dir, rootDir, result = { nonEmpty: [], empty: [], skippedLarge: [] }) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return result;
  }

  for (const entry of entries) {
    if (IGNORED_DIRS.has(entry.name)) continue;
    if (IGNORED_FILES.has(entry.name)) continue;
    const fullPath = path.join(dir, entry.name);

    if (entry.isDirectory()) {
      collectFiles(fullPath, rootDir, result);
    } else if (entry.isFile()) {
      if (IGNORED_SUFFIXES.some((s) => entry.name.endsWith(s))) continue;

      const ext = path.extname(entry.name).toLowerCase();
      if (!ALLOWED_EXTENSIONS.has(ext) && !entry.name.endsWith('.env.example') && entry.name !== 'Dockerfile' && entry.name !== 'Makefile') {
        continue;
      }
      try {
        const stat = fs.statSync(fullPath);
        const relPath = path.relative(rootDir, fullPath).replace(/\\/g, '/');
        if (stat.size > MAX_FILE_SIZE_BYTES) {
          result.skippedLarge.push(`${relPath} (${Math.round(stat.size / 1024)} KB)`);
          continue;
        }
        const content = fs.readFileSync(fullPath, 'utf8');
        if (content.includes('\0')) continue;

        if (content.trim().length === 0) {
          result.empty.push(relPath);
        } else {
          result.nonEmpty.push({ relPath, ext: ext.replace('.', ''), content });
        }
      } catch {
        continue;
      }
    }
  }
  return result;
}

function activate(context) {
  const applyStatusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
  applyStatusBar.text = '$(clippy) Apply Chat';
  applyStatusBar.tooltip = 'Paste and apply ### FILE:, ### PATCH:, ### DELETE:, and ### CMD: blocks from clipboard';
  applyStatusBar.command = 'chatApply.applyClipboard';
  applyStatusBar.show();

  const undoStatusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 99.5);
  undoStatusBar.text = '$(discard) Undo Apply';
  undoStatusBar.tooltip = 'Undo the last changes made by Chat Apply';
  undoStatusBar.command = 'chatApply.undoLastApply';
  undoStatusBar.hide();

  const copyStatusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 99);
  copyStatusBar.text = '$(copy) Copy Context';
  copyStatusBar.tooltip = 'Copy filtered project files to clipboard';
  copyStatusBar.command = 'chatApply.copyContext';
  copyStatusBar.show();

  const applyDisposable = vscode.commands.registerCommand('chatApply.applyClipboard', async () => {
    const rootDir = getWorkspaceRoot();
    if (!rootDir) {
      vscode.window.showErrorMessage('Open a project folder in VS Code first.');
      return;
    }

    const clipboardText = await vscode.env.clipboard.readText();
    if (!clipboardText) {
      vscode.window.showWarningMessage('Clipboard is empty.');
      return;
    }

    const { stats, commands, errors } = applyBlocks(clipboardText, rootDir);

    if (errors.length > 0) {
      await vscode.env.clipboard.writeText(buildErrorReport(errors, rootDir));
      vscode.window.showErrorMessage(
        `Chat Apply: nothing changed, ${errors.length} error(s). Report copied to clipboard. First: ${errors[0].message.split('\n')[0]}`
      );
      return;
    }

    const total = stats.written + stats.patched + stats.deleted;

    if (lastBackup) {
      undoStatusBar.show();
    }

    if (total === 0 && commands.length === 0) {
      vscode.window.showWarningMessage('No ### FILE:, ### PATCH:, ### DELETE:, or ### CMD: blocks found in clipboard.');
    } else if (total > 0) {
      const parts = [];
      if (stats.written > 0) parts.push(`written: ${stats.written}`);
      if (stats.patched > 0) parts.push(`patched: ${stats.patched}`);
      if (stats.deleted > 0) parts.push(`deleted: ${stats.deleted}`);
      vscode.window.showInformationMessage(`Chat Apply (${path.basename(rootDir)}): ${parts.join(', ')}`);
    }

    if (commands.length > 0) {
      const fullCmdText = commands.join('\n');
      const hasMultilineOrHeredoc = fullCmdText.includes('<<') || commands.some((c) => c.includes('\n'));
      const runCmd = hasMultilineOrHeredoc
        ? fullCmdText
        : commands
            .flatMap((c) => c.split('\n'))
            .map((l) => l.trim())
            .filter((l) => l.length > 0 && !l.startsWith('#'))
            .join(' && ');

      const choice = await vscode.window.showInformationMessage(
        `Chat Apply wants to run:\n${runCmd}`,
        { modal: true },
        'Run in Terminal',
        'Copy',
        'Skip'
      );

      if (choice === 'Run in Terminal') {
        const terminal = vscode.window.activeTerminal || vscode.window.createTerminal('Chat Apply');
        terminal.show();
        terminal.sendText(runCmd, true);
      } else if (choice === 'Copy') {
        await vscode.env.clipboard.writeText(fullCmdText);
        vscode.window.showInformationMessage('Copied command(s) to clipboard.');
      }
    }
  });

  const undoDisposable = vscode.commands.registerCommand('chatApply.undoLastApply', () => {
    if (!lastBackup) {
      vscode.window.showWarningMessage('Nothing to undo.');
      undoStatusBar.hide();
      return;
    }
    const projectName = path.basename(lastBackup.rootDir);
    const count = undoBackup();
    undoStatusBar.hide();
    vscode.window.showInformationMessage(`Reverted ${count} file(s) in: ${projectName}`);
  });

  const copyDisposable = vscode.commands.registerCommand('chatApply.copyContext', async () => {
    const rootDir = getWorkspaceRoot();
    if (!rootDir) {
      vscode.window.showErrorMessage('Open a project folder in VS Code first.');
      return;
    }

    const { nonEmpty, empty, skippedLarge } = collectFiles(rootDir, rootDir);
    nonEmpty.sort((a, b) => a.relPath.localeCompare(b.relPath));
    empty.sort((a, b) => a.localeCompare(b));
    skippedLarge.sort((a, b) => a.localeCompare(b));

    if (nonEmpty.length === 0 && empty.length === 0 && skippedLarge.length === 0) {
      vscode.window.showWarningMessage('No matching text files found to copy.');
      return;
    }

    const sections = [];
    if (empty.length > 0) {
      sections.push(`### EMPTY FILES:\n${empty.map((p) => `- ${p}`).join('\n')}`);
    }
    if (skippedLarge.length > 0) {
      sections.push(`### SKIPPED LARGE FILES (>500 KB):\n${skippedLarge.map((p) => `- ${p}`).join('\n')}`);
    }
    for (const f of nonEmpty) {
      const fence = fenceFor(f.content);
      sections.push(`### FILE: ${f.relPath}\n${fence}${f.ext || 'txt'}\n${f.content.endsWith('\n') ? f.content : f.content + '\n'}${fence}`);
    }

    const output = sections.join('\n\n');
    await vscode.env.clipboard.writeText(output);
    const extraParts = [];
    if (empty.length > 0) extraParts.push(`${empty.length} empty`);
    if (skippedLarge.length > 0) extraParts.push(`${skippedLarge.length} large skipped`);
    const extraInfo = extraParts.length > 0 ? ` + ${extraParts.join(', ')}` : '';
    vscode.window.showInformationMessage(`Copied ${nonEmpty.length} file(s)${extraInfo} (${Math.round(output.length / 1024)} KB) from: ${path.basename(rootDir)}`);
  });

  const copyInstructionsDisposable = vscode.commands.registerCommand('chatApply.copyInstructions', async () => {
    const instructionsPath = path.join(context.extensionPath, 'CHAT_APPLY_INSTRUCTIONS.md');
    if (!fs.existsSync(instructionsPath)) {
      vscode.window.showErrorMessage('CHAT_APPLY_INSTRUCTIONS.md not found in extension folder.');
      return;
    }
    const content = fs.readFileSync(instructionsPath, 'utf8');
    await vscode.env.clipboard.writeText(content);
    vscode.window.showInformationMessage('Copied Chat Apply instructions to clipboard.');
  });

  context.subscriptions.push(
    applyStatusBar, undoStatusBar, copyStatusBar,
    applyDisposable, undoDisposable, copyDisposable, copyInstructionsDisposable
  );
}

function deactivate() {}

module.exports = { activate, deactivate, applyBlocks, undoBackup, buildErrorReport };
