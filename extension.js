const vscode = require('vscode');
const fs = require('fs');
const path = require('path');
const { exec } = require('child_process');
const core = require('./core');
 
const HISTORY_LIMIT = 10;
const OUTPUT_LIMIT = 20000;
 
function getWorkspaceRoot(uri) {
  const folders = vscode.workspace.workspaceFolders;
  if (!folders || folders.length === 0) return null;
  const target = uri || vscode.window.activeTextEditor?.document.uri;
  const ws = target && vscode.workspace.getWorkspaceFolder(target);
  return (ws || folders[0]).uri.fsPath;
}
 
const info = (m) => vscode.window.showInformationMessage(m);
const warn = (m) => vscode.window.showWarningMessage(m);
const toClipboard = (t) => vscode.env.clipboard.writeText(t);
 
// Undo history lives on disk, so it survives a window reload.
function createHistory(context) {
  const dir = context.storageUri?.fsPath;
  const file = dir && path.join(dir, 'history.json');
  let records = [];
  try { records = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* no history yet */ }
  const save = () => {
    if (!file) return;
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(file, JSON.stringify(records));
    } catch (err) {
      warn(`Chat Apply: undo history could not be saved (${err.message}).`);
    }
  };
  return {
    get size() { return records.length; },
    last: () => records[records.length - 1],
    push: (r) => { records = [...records, r].slice(-HISTORY_LIMIT); save(); },
    pop: () => { records.pop(); save(); }
  };
}
 
function describe(plan) {
  const rel = (p) => path.relative(plan.rootDir, p).replace(/\\/g, '/');
  return [
    ...[...plan.writes.keys()].map((p) => `${fs.existsSync(p) ? 'EDIT  ' : 'NEW   '} ${rel(p)}`),
    ...plan.deletes.map((p) => `DELETE ${rel(p)}`)
  ];
}
 
async function showDiffs(plan, previews) {
  previews.clear();
  const targets = [...plan.writes.keys(), ...plan.deletes.filter((p) => fs.existsSync(p) && fs.statSync(p).isFile())];
  for (const [n, fullPath] of targets.slice(0, 10).entries()) {
    const make = (side, text) => {
      const uri = vscode.Uri.parse(`chatapply:/${side}/${n}-${Date.now()}/${encodeURIComponent(path.basename(fullPath))}`);
      previews.set(uri.toString(), text);
      return uri;
    };
    const before = fs.existsSync(fullPath) ? fs.readFileSync(fullPath, 'utf8') : '';
    await vscode.commands.executeCommand('vscode.diff', make('before', before), make('after', plan.writes.get(fullPath) || ''),
      `${path.basename(fullPath)} (preview)`, { preview: false });
  }
}
 
// Returns true when the person accepts the changes.
async function confirm(plan, previews) {
  const mode = vscode.workspace.getConfiguration('chatApply').get('confirm', 'deletes');
  if (mode === 'never' || (mode === 'deletes' && plan.deletes.length === 0)) return true;
  const lines = describe(plan);
  const shown = lines.slice(0, 20).join('\n') + (lines.length > 20 ? `\n...and ${lines.length - 20} more` : '');
  const message = `Apply ${lines.length} change(s) in ${path.basename(plan.rootDir)}?`;
  const choice = await vscode.window.showWarningMessage(message, { modal: true, detail: shown }, 'Apply', 'Show Diff');
  if (choice !== 'Show Diff') return choice === 'Apply';
  await showDiffs(plan, previews);
  return (await vscode.window.showInformationMessage(`${message}\n${shown}`, 'Apply', 'Cancel')) === 'Apply';
}
 
// Unsaved editor changes would be lost or conflict, so they must be saved first.
async function saveDirty(paths) {
  const dirty = vscode.workspace.textDocuments.filter((d) =>
    d.isDirty && paths.some((p) => d.uri.fsPath === p || d.uri.fsPath.startsWith(p + path.sep)));
  if (dirty.length === 0) return true;
  const names = dirty.map((d) => path.basename(d.uri.fsPath)).join(', ');
  const choice = await vscode.window.showWarningMessage(`Unsaved changes in: ${names}`, { modal: true }, 'Save and Continue');
  if (choice !== 'Save and Continue') return false;
  for (const doc of dirty) if (!(await doc.save())) return false;
  return true;
}
 
function runOne(command, cwd) {
  return new Promise((resolve) => {
    exec(command, { cwd, timeout: 120000, maxBuffer: 10 * 1024 * 1024 }, (err, stdout, stderr) => {
      let output = `${stdout}${stderr}`;
      if (output.length > OUTPUT_LIMIT) output = `[...cut...]\n${output.slice(-OUTPUT_LIMIT)}`;
      const code = err ? (err.killed ? 'timeout' : err.code) : 0;
      resolve({ code, output });
    });
  });
}
 
// Runs blocks one by one, stops on the first failure, returns a report for the chat.
async function runAndReport(commands, cwd) {
  const parts = ['Results of the commands you asked for:'];
  for (const command of commands) {
    const { code, output } = await runOne(command, cwd);
    const fence = core.fenceFor(`${command}\n${output}`);
    parts.push(`${fence}\n$ ${command}\n${output.trimEnd()}\n[exit code: ${code}]\n${fence}`);
    if (code !== 0) break;
  }
  return parts.join('\n\n');
}
 
async function handleCommands(commands, rootDir) {
  const text = commands.join('\n');
  const choice = await vscode.window.showWarningMessage(
    'Chat Apply wants to run commands. Read them first.',
    { modal: true, detail: text },
    'Run in Terminal', 'Run and Copy Output', 'Copy'
  );
  if (choice === 'Run in Terminal') {
    const terminal = vscode.window.createTerminal({ name: 'Chat Apply', cwd: rootDir });
    terminal.show();
    terminal.sendText(text, true);
  } else if (choice === 'Run and Copy Output') {
    const report = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: 'Chat Apply: running commands...' },
      () => runAndReport(commands, rootDir));
    await toClipboard(report);
    info('Output copied. Paste it into the chat.');
  } else if (choice === 'Copy') {
    await toClipboard(text);
  }
}
 
async function copyContext(rootDir, targets, prefix = '', options = {}) {
  const result = core.buildContext(rootDir, targets, options);
  if (!result.text) return warn('No matching text files found to copy.');
  await toClipboard(prefix + result.text);
  const extra = [
    result.empty.length && `${result.empty.length} empty`,
    result.large.length && `${result.large.length} too large`,
    result.secrets.length && `${result.secrets.length} secret skipped`
  ].filter(Boolean).join(', ');
  const size = prefix.length + result.text.length;
  info(`Copied ${result.files} file(s)${extra ? ` (${extra})` : ''}, ~${Math.ceil(size / 4000)}k tokens.`);
}
 
function activate(context) {
  const history = createHistory(context);
  const previews = new Map();
  let busy = false;
 
  const button = (priority, text, command, tooltip) => {
    const item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, priority);
    Object.assign(item, { text, command, tooltip });
    item.show();
    context.subscriptions.push(item);
    return item;
  };
  button(100, '$(clippy) Apply Chat', 'chatApply.applyClipboard', 'Apply the AI answer from the clipboard');
  const undoButton = button(99.5, '$(discard) Undo Apply', 'chatApply.undoLastApply', 'Undo the last Apply');
  button(99, '$(copy) Copy Context', 'chatApply.copyContext', 'Copy project files to the clipboard');
  button(98, '$(comment-discussion)', 'chatApply.newChat', 'New chat: copy instructions + project');
  const syncUndo = () => (history.size ? undoButton.show() : undoButton.hide());
  syncUndo();
 
  const register = (name, handler) =>
    context.subscriptions.push(vscode.commands.registerCommand(`chatApply.${name}`, handler));
 
  const needRoot = (uri) => {
    const root = getWorkspaceRoot(uri);
    if (!root) vscode.window.showErrorMessage('Open a project folder in VS Code first.');
    return root;
  };
 
  async function apply() {
    const rootDir = needRoot();
    if (!rootDir) return;
    const clipboard = await vscode.env.clipboard.readText();
    let plan = core.planChanges(clipboard, rootDir);
 
    const fail = async (errors) => {
      await toClipboard(core.buildErrorReport(errors, rootDir));
      vscode.window.showErrorMessage(
        `Chat Apply: nothing changed, ${errors.length} error(s). Report copied, paste it into the chat. First: ${errors[0].message.split('\n')[0]}`);
    };
    if (plan.errors.length) return fail(plan.errors);
 
    const changes = plan.writes.size + plan.deletes.length;
    if (!changes && !plan.commands.length && !plan.reads.length) {
      return warn('No ### FILE / PATCH / DELETE / READ / CMD operations found in the clipboard.');
    }
 
    if (changes) {
      if (!(await confirm(plan, previews))) return;
      if (!(await saveDirty([...plan.writes.keys(), ...plan.deletes]))) return;
      plan = core.planChanges(clipboard, rootDir); // files may have changed while the dialog was open
      if (plan.errors.length) return fail(plan.errors);
      const { stats, record, errors } = core.commitPlan(plan);
      if (errors.length) return fail(errors);
      if (record) history.push(record);
      syncUndo();
      info(`Chat Apply: ${stats.created} new, ${stats.modified} edited, ${stats.deleted} deleted.`);
    }
 
    if (plan.reads.length) {
      const targets = plan.reads.map((p) => path.resolve(rootDir, p)).filter((p) => fs.existsSync(p));
      const missing = plan.reads.filter((p) => !fs.existsSync(path.resolve(rootDir, p)));
      const note = missing.length ? `These paths do not exist: ${missing.join(', ')}\n\n` : '';
      if (targets.length) await copyContext(rootDir, targets, note);
      else await toClipboard(note.trim());
      info('The AI asked for files. They are in the clipboard, paste them into the chat.');
    }
 
    if (plan.commands.length) await handleCommands(plan.commands, rootDir);
  }
 
  register('applyClipboard', async () => {
    if (busy) return warn('Chat Apply: answer the pending dialog first (check the notifications).');
    busy = true;
    try {
      await apply();
    } catch (err) {
      vscode.window.showErrorMessage(`Chat Apply: ${err.message}`);
    } finally {
      busy = false;
    }
  });
 
  register('undoLastApply', async () => {
    const record = history.last();
    if (!record) return warn('Nothing to undo.');
    const changed = core.changedSince(record);
    if (changed.length) {
      const choice = await vscode.window.showWarningMessage(
        `Edited after Apply: ${changed.map((p) => path.basename(p)).join(', ')}. Undo will overwrite these edits.`,
        { modal: true }, 'Undo Anyway');
      if (choice !== 'Undo Anyway') return;
    }
    if (!(await saveDirty(record.entries.map(([p]) => p)))) return;
    const { restored, failed } = core.restoreEntries(record.entries);
    if (failed.length) return warn(`Undo incomplete, could not restore: ${failed.join(', ')}`);
    history.pop();
    syncUndo();
    info(`Reverted ${restored} file(s). ${history.size} more step(s) available.`);
  });
 
  register('copyContext', async () => {
    const rootDir = needRoot();
    if (rootDir) await copyContext(rootDir);
  });
 
  register('copySelected', async (uri, uris) => {
    const selected = uris?.length ? uris : [uri || vscode.window.activeTextEditor?.document.uri].filter(Boolean);
    if (!selected.length) return warn('Select files in the Explorer first.');
    const rootDir = needRoot(selected[0]);
    if (rootDir) await copyContext(rootDir, selected.map((u) => u.fsPath), '', { respectChatIgnore: false });
  });

  register('addToChatIgnore', async (uri, uris) => {
    const selected = uris?.length ? uris : [uri || vscode.window.activeTextEditor?.document.uri].filter(Boolean);
    if (!selected.length) return warn('Select files in the Explorer first.');
    const rootDir = needRoot(selected[0]);
    if (!rootDir) return;
    const ignoreFile = path.join(rootDir, '.chatignore');
    const existing = fs.existsSync(ignoreFile) ? fs.readFileSync(ignoreFile, 'utf8') : '';
    const lines = existing.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const toAdd = [];
    for (const u of selected) {
      let rel = path.relative(rootDir, u.fsPath).replace(/\\/g, '/');
      if (!rel || rel.startsWith('..')) continue;
      try { if (fs.statSync(u.fsPath).isDirectory() && !rel.endsWith('/')) rel += '/'; } catch { /* ignore */ }
      if (!lines.includes(rel) && !toAdd.includes(rel)) toAdd.push(rel);
    }
    if (!toAdd.length) return info('Selected path(s) are already in .chatignore.');
    const prefix = existing && !existing.endsWith('\n') ? '\n' : '';
    fs.writeFileSync(ignoreFile, `${existing}${prefix}${toAdd.join('\n')}\n`, 'utf8');
    info(`Added to .chatignore: ${toAdd.join(', ')}`);
  });
 
  const instructions = () => fs.readFileSync(path.join(context.extensionPath, 'CHAT_APPLY_INSTRUCTIONS.md'), 'utf8');
 
  register('copyInstructions', async () => {
    await toClipboard(instructions());
    info('Instructions copied.');
  });
 
  register('newChat', async () => {
    const rootDir = needRoot();
    if (rootDir) await copyContext(rootDir, undefined, `${instructions()}\n\n# PROJECT FILES\n\n`);
  });
 
  register('copyProblems', async () => {
    const rootDir = needRoot();
    if (!rootDir) return;
    const lines = [];
    for (const [uri, list] of vscode.languages.getDiagnostics()) {
      const rel = path.relative(rootDir, uri.fsPath).replace(/\\/g, '/');
      if (rel.startsWith('..') || path.isAbsolute(rel)) continue;
      for (const d of list) {
        if (d.severity > 1) continue; // errors and warnings only
        lines.push(`- ${rel}:${d.range.start.line + 1} [${d.severity === 0 ? 'error' : 'warning'}] ${d.message}`);
      }
    }
    if (!lines.length) return info('No errors or warnings in Problems.');
    await toClipboard(`Fix these problems:\n${lines.join('\n')}`);
    info(`Copied ${lines.length} problem(s).`);
  });
 
  context.subscriptions.push(vscode.workspace.registerTextDocumentContentProvider('chatapply', {
    provideTextDocumentContent: (uri) => previews.get(uri.toString()) || ''
  }));
}
 
function deactivate() {}
 
module.exports = { activate, deactivate };
