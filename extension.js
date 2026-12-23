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

function snapshotTarget(backupMap, fullPath) {
  if (!fs.existsSync(fullPath)) {
    if (!backupMap.has(fullPath)) {
      backupMap.set(fullPath, { existed: false, content: null });
    }
    return;
  }

  const stat = fs.statSync(fullPath);
  if (stat.isFile()) {
    if (!backupMap.has(fullPath)) {
      backupMap.set(fullPath, { existed: true, content: fs.readFileSync(fullPath, 'utf8') });
    }
  } else if (stat.isDirectory()) {
    const entries = fs.readdirSync(fullPath, { withFileTypes: true });
    for (const entry of entries) {
      snapshotTarget(backupMap, path.join(fullPath, entry.name));
    }
  }
}

function unwrapChatApplyBlock(raw) {
  const trimmed = raw.trim();
  const match = trimmed.match(/^`{5}(?:chat-apply|markdown|text)?\s*\r?\n([\s\S]*?)\r?\n`{5}$/i);
  return match ? match[1] : raw;
}

function applyBlocks(rawText, rootDir) {
  const text = unwrapChatApplyBlock(rawText);
  const stats = { written: 0, patched: 0, deleted: 0, errors: 0 };
  const backupMap = new Map();

  // 1. ### FILE: create or overwrite
  const filePattern = /###\s*FILE:\s*([^\n`]+?)\s*\n+```[a-zA-Z0-9_-]*\n([\s\S]*?)```/g;
  let match;

  while ((match = filePattern.exec(text)) !== null) {
    const relPath = match[1].trim();
    const content = match[2];
    const { fullPath, safe } = isSafePath(rootDir, relPath);

    if (!safe) {
      vscode.window.showWarningMessage(`Skipped unsafe path (FILE): ${relPath}`);
      stats.errors++;
      continue;
    }

    snapshotTarget(backupMap, fullPath);
    fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    fs.writeFileSync(fullPath, content, 'utf8');
    stats.written++;
  }

  // 2. ### PATCH: search & replace inside existing files
  const patchPattern = /###\s*PATCH:\s*([^\n`]+?)\s*\n+```[a-zA-Z0-9_-]*\n([\s\S]*?)```/g;
  const blockPattern = /<<<<<<<\s*SEARCH\r?\n([\s\S]*?)\r?\n=======\r?\n([\s\S]*?)\r?\n>>>>>>>\s*REPLACE/g;

  while ((match = patchPattern.exec(text)) !== null) {
    const relPath = match[1].trim();
    const patchBody = match[2];
    const { fullPath, safe } = isSafePath(rootDir, relPath);

    if (!safe) {
      vscode.window.showWarningMessage(`Skipped unsafe path (PATCH): ${relPath}`);
      stats.errors++;
      continue;
    }

    if (!fs.existsSync(fullPath)) {
      vscode.window.showWarningMessage(`File not found for PATCH: ${relPath}`);
      stats.errors++;
      continue;
    }

    let content = fs.readFileSync(fullPath, 'utf8');
    const usesCrlf = content.includes('\r\n');
    const normalized = usesCrlf ? content.replace(/\r\n/g, '\n') : content;
    let updated = normalized;
    let patchCount = 0;

    let bMatch;
    blockPattern.lastIndex = 0;
    while ((bMatch = blockPattern.exec(patchBody)) !== null) {
      const searchStr = bMatch[1].replace(/\r\n/g, '\n');
      const replaceStr = bMatch[2].replace(/\r\n/g, '\n');

      const idx = updated.indexOf(searchStr);
      if (idx === -1) {
        vscode.window.showWarningMessage(`SEARCH block not found in: ${relPath}`);
        stats.errors++;
        continue;
      }

      updated = updated.slice(0, idx) + replaceStr + updated.slice(idx + searchStr.length);
      patchCount++;
    }

    if (patchCount > 0) {
      snapshotTarget(backupMap, fullPath);
      const finalContent = usesCrlf ? updated.replace(/\n/g, '\r\n') : updated;
      fs.writeFileSync(fullPath, finalContent, 'utf8');
      stats.patched++;
    }
  }

  // 3. ### DELETE: remove file or directory
  const deletePattern = /###\s*DELETE:\s*([^\n`]+)/g;
  while ((match = deletePattern.exec(text)) !== null) {
    const relPath = match[1].trim();
    const { fullPath, safe } = isSafePath(rootDir, relPath);

    if (!safe) {
      vscode.window.showWarningMessage(`Skipped unsafe path (DELETE): ${relPath}`);
      stats.errors++;
      continue;
    }

    if (fs.existsSync(fullPath)) {
      snapshotTarget(backupMap, fullPath);
      fs.rmSync(fullPath, { recursive: true, force: true });
      stats.deleted++;
    }
  }

  if (backupMap.size > 0) {
    lastBackup = { rootDir, entries: Array.from(backupMap.entries()) };
  }

  // 4. ### CMD: extract terminal commands (executed only after user confirmation)
  const commands = [];
  const cmdPattern = /###\s*CMD:[^\n]*\r?\n+```[a-zA-Z0-9_-]*[ \t]*\r?\n([\s\S]*?)```/gi;
  cmdPattern.lastIndex = 0;
  while ((match = cmdPattern.exec(text)) !== null) {
    const lines = match[1]
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0 && !l.startsWith('#'));
    if (lines.length > 0) {
      commands.push(...lines);
    }
  }

  return { stats, commands };
}

function undoBackup() {
  if (!lastBackup || lastBackup.entries.length === 0) return 0;
  let restored = 0;

  for (const [fullPath, info] of lastBackup.entries) {
    try {
      if (info.existed) {
        fs.mkdirSync(path.dirname(fullPath), { recursive: true });
        fs.writeFileSync(fullPath, info.content, 'utf8');
        restored++;
      } else if (fs.existsSync(fullPath)) {
        fs.rmSync(fullPath, { recursive: true, force: true });
        restored++;
      }
    } catch {
      continue;
    }
  }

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
      if (!ALLOWED_EXTENSIONS.has(ext) && entry.name !== 'Dockerfile' && entry.name !== 'Makefile') {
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

    const { stats, commands } = applyBlocks(clipboardText, rootDir);
    const total = stats.written + stats.patched + stats.deleted;

    if (lastBackup) {
      undoStatusBar.show();
    }

    if (total === 0 && stats.errors === 0 && commands.length === 0) {
      vscode.window.showWarningMessage('No ### FILE:, ### PATCH:, ### DELETE:, or ### CMD: blocks found in clipboard.');
    } else if (total > 0 || stats.errors > 0) {
      const parts = [];
      if (stats.written > 0) parts.push(`written: ${stats.written}`);
      if (stats.patched > 0) parts.push(`patched: ${stats.patched}`);
      if (stats.deleted > 0) parts.push(`deleted: ${stats.deleted}`);
      if (stats.errors > 0) parts.push(`errors: ${stats.errors}`);
      vscode.window.showInformationMessage(`Chat Apply (${path.basename(rootDir)}): ${parts.join(', ')}`);
    }

    if (commands.length > 0) {
      const joinedCmd = commands.join(' && ');
      const choice = await vscode.window.showInformationMessage(
        `Chat Apply wants to run: ${joinedCmd}`,
        { modal: true },
        'Run in Terminal',
        'Copy',
        'Skip'
      );

      if (choice === 'Run in Terminal') {
        const terminal = vscode.window.activeTerminal || vscode.window.createTerminal('Chat Apply');
        terminal.show();
        terminal.sendText(joinedCmd, true);
      } else if (choice === 'Copy') {
        await vscode.env.clipboard.writeText(commands.join('\n'));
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
      sections.push(`### FILE: ${f.relPath}\n\`\`\`${f.ext || 'txt'}\n${f.content.endsWith('\n') ? f.content : f.content + '\n'}\`\`\``);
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

module.exports = { activate, deactivate };
