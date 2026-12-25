// Pure logic: parsing, planning, writing, undo, context. No VS Code imports, so it is testable with plain Node.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
 
const MAX_FILE_SIZE_BYTES = 500 * 1024;
const PROTECTED_DIRS = new Set(['.git', '.vscode', 'node_modules']);
const IGNORED_DIRS = new Set([
  '.git', 'node_modules', 'dist', 'build', 'out', 'target', 'bin', 'obj', '.next', '.nuxt',
  '.vscode', '__pycache__', '.venv', 'venv', 'coverage', '.cache', '.idea', '.gradle'
]);
const IGNORED_FILES = new Set([
  '.DS_Store', 'Thumbs.db', 'package-lock.json', 'yarn.lock', 'pnpm-lock.yaml', 'poetry.lock',
  'Pipfile.lock', 'Cargo.lock', 'composer.lock', 'Gemfile.lock'
]);
const TEXT_EXTENSIONS = new Set((
  'luau lua js jsx ts tsx mjs cjs json md txt html htm css scss sass less py ipynb sh bash ps1 bat ' +
  'yml yaml toml xml svg ini cfg properties gradle java kt kts c h cpp hpp cc hh cs go rs php rb swift ' +
  'dart scala r m sql vue svelte astro prisma graphql proto tf cmake csproj sln'
).split(' ').map((e) => `.${e}`));
const TEXT_NAMES = new Set(['Dockerfile', 'Makefile', 'CMakeLists.txt', '.gitignore', '.chatignore', '.vscodeignore', '.env.example']);
const SECRET_NAME = /^(\.env(\..+)?|.*\.(pem|key|p12|pfx|keystore|jks)|id_(rsa|ed25519)|(credentials|secrets?|service[-_]?account)[^/]*\.(json|ya?ml|toml)|.*firebase-adminsdk.*\.json)$/i;
const SECRET_CONTENT = /-----BEGIN [A-Z ]*PRIVATE KEY-----|\bAKIA[0-9A-Z]{16}\b|\bAIza[0-9A-Za-z_-]{35}\b|\bsk-[A-Za-z0-9_-]{32,}\b|\bgh[pousr]_[A-Za-z0-9]{36}\b/;
 
const HEADER = /^\s{0,3}#{2,4}\s*\**\s*(FILE|PATCH|DELETE|READ|CMD)\s*:\s*\**(.*)$/i;
 
function cleanPath(raw) {
  return raw.trim().replace(/\*+$/, '').trim().replace(/^[`"']+|[`"']+$/g, '').replace(/\\/g, '/');
}
 
// Headers count only outside code blocks.
function parseResponse(rawText) {
  const lines = rawText.replace(/\uFEFF/g, '').replace(/\r\n?/g, '\n').split('\n');
  const ops = [];
  const errors = [];
  let wrapper = null; // fence of the outer chat-apply block, when present
  let i = 0;
 
  const isWrapperEnd = (line) => {
    const t = line.trim();
    return wrapper !== null && t.length >= wrapper.length && t === wrapper[0].repeat(t.length);
  };
 
  while (i < lines.length) {
    const line = lines[i];
    const header = line.match(HEADER);
 
    if (!header) {
      const open = line.match(/^\s*(`{3,}|~{3,})\s*chat-apply\s*$/i);
      if (open && ops.length === 0) wrapper = open[1];
      else if (ops.length > 0 && isWrapperEnd(line)) {
        if (lines.slice(i + 1).some((l) => HEADER.test(l))) {
          errors.push({ message: 'Found more operations after the chat-apply block was closed. Put ALL operations in ONE block.' });
        }
        break;
      } else if (ops.length > 0 && line.trim() !== '') {
        errors.push({ message: `Line ${i + 1}: unexpected text outside a block (a code block probably ended too early): "${line.trim().slice(0, 80)}"` });
        break;
      }
      i++;
      continue;
    }
 
    const type = header[1].toUpperCase();
    const relPath = type === 'CMD' ? '' : cleanPath(header[2]);
    i++;
 
    if (type !== 'CMD' && !relPath) {
      errors.push({ message: `Line ${i}: ${type} without a path` });
      continue;
    }
    if (type === 'DELETE' || type === 'READ') {
      ops.push({ type, relPath });
      continue;
    }
 
    while (i < lines.length && lines[i].trim() === '') i++;
    const open = (lines[i] || '').match(/^\s{0,3}(`{3,}|~{3,})[^`]*$/);
    if (!open) {
      errors.push({ message: `${type} ${relPath}: missing opening code fence (copy the whole answer with the copy button of the code block)` });
      break;
    }
    const closing = new RegExp(`^\\s{0,3}${open[1][0]}{${open[1].length},}\\s*$`);
    const body = [];
    i++;
    while (i < lines.length && !closing.test(lines[i])) body.push(lines[i++]);
    if (i >= lines.length) {
      errors.push({ message: `${type} ${relPath}: code block is not closed (response cut off?)` });
      break;
    }
    i++;
    ops.push({ type, relPath, body: body.map((l) => `${l}\n`).join('') });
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
      if (/^<{5,9}\s*SEARCH\s*$/.test(line)) {
        state = 'search';
        search = [];
        replace = [];
      } else if (line.trim() !== '') return null;
    } else if (state === 'search') {
      if (/^={7}\s*$/.test(line)) state = 'replace';
      else search.push(line);
    } else if (/^>{5,9}\s*REPLACE\s*$/.test(line)) {
      blocks.push({ search, replace });
      state = null;
    } else replace.push(line);
  }
  return state === null && blocks.length > 0 ? blocks : null;
}
 
const loose = (s) => s.replace(/\u00a0/g, ' ').trimEnd();
const unlatex = (s) => loose(s).replace(/\\vert\{\}/g, '|');

// Matches whole lines. Exact first, then ignoring trailing spaces/NBSP, then unescaping LaTeX \vert{}.
// Falls back to a unique substring for single-line fragments. Ambiguity is always an error.
function applyHunk(text, search, replace) {
  if (search.join('').trim() === '') return { error: 'empty SEARCH' };
  const lines = text.split('\n');
  for (const same of [(a, b) => a === b, (a, b) => loose(a) === loose(b), (a, b) => unlatex(a) === unlatex(b)]) {
    const hits = [];
    for (let i = 0; i + search.length <= lines.length; i++) {
      if (search.every((s, j) => same(lines[i + j], s))) hits.push(i);
    }
    if (hits.length > 1) return { error: `matches ${hits.length} places, add more surrounding lines` };
    if (hits.length === 1) {
      lines.splice(hits[0], search.length, ...replace);
      return { text: lines.join('\n') };
    }
  }
  const needle = search.join('\n');
  const first = text.indexOf(needle);
  if (first === -1) return { error: 'not found' };
  if (text.indexOf(needle, first + 1) !== -1) return { error: 'matches more than one place, add more surrounding lines' };
  return { text: text.slice(0, first) + replace.join('\n') + text.slice(first + needle.length) };
}
 
const inside = (root, target) => {
  const rel = path.relative(root, target);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
};
 
// Blocks escaping the workspace (also through symlinks) and touching protected folders.
function resolveSafe(rootDir, relPath) {
  const root = path.resolve(rootDir);
  const fullPath = path.resolve(root, relPath);
  if (fullPath === root || !inside(root, fullPath)) return { error: 'unsafe path (outside the project)' };
 
  let probe = fullPath;
  while (!fs.existsSync(probe) && !fs.lstatSync(probe, { throwIfNoEntry: false })) probe = path.dirname(probe);
  const realRoot = fs.realpathSync(root);
  const real = fs.realpathSync(probe);
  if (!inside(realRoot, real)) return { error: 'unsafe path (symlink leaves the project)' };
 
  const parts = [...path.relative(root, fullPath).split(path.sep), ...path.relative(realRoot, real).split(path.sep)];
  const blocked = parts.find((p) => PROTECTED_DIRS.has(p.toLowerCase()));
  if (blocked) return { error: `protected folder "${blocked}"` };
  return { fullPath };
}
 
// Computes every change in memory. Nothing is written here.
function planChanges(rawText, rootDir) {
  const { ops, errors } = parseResponse(rawText);
  const writes = new Map();
  const deletes = [];
  const reads = [];
  const commands = [];
  const order = { FILE: 0, PATCH: 1, DELETE: 2 };
 
  for (const op of ops) {
    if (op.type === 'READ') reads.push(op.relPath);
    if (op.type === 'CMD') {
      const cmd = op.body.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '$2').trim();
      if (cmd) commands.push(cmd);
    }
  }
 
  for (const { type, relPath, body } of ops.filter((o) => o.type in order).sort((a, b) => order[a.type] - order[b.type])) {
    const fail = (message) => errors.push({ message: `${type} ${relPath}: ${message}`, relPath, type });
    const { fullPath, error } = resolveSafe(rootDir, relPath);
    if (error) { fail(error); continue; }
 
    const exists = fs.existsSync(fullPath);
    if (type === 'DELETE') {
      if (exists || writes.has(fullPath)) {
        writes.delete(fullPath);
        if (exists) deletes.push(fullPath);
      }
      continue;
    }
    if (exists && fs.statSync(fullPath).isDirectory()) { fail('path is a directory'); continue; }
 
    const current = writes.has(fullPath) ? writes.get(fullPath) : exists ? fs.readFileSync(fullPath, 'utf8') : null;
    if (type === 'FILE') {
      const crlf = current !== null && current.includes('\r\n');
      writes.set(fullPath, crlf ? body.replace(/\n/g, '\r\n') : body);
      continue;
    }
 
    if (current === null) { fail('file not found'); continue; }
    const hunks = parsePatch(body);
    if (!hunks) { fail('malformed SEARCH/REPLACE markers'); continue; }
 
    const crlf = current.includes('\r\n');
    let text = current.replace(/\r\n/g, '\n');
    let ok = true;
    hunks.forEach(({ search, replace }, n) => {
      if (!ok) return;
      const result = applyHunk(text, search, replace);
      if (result.error) {
        ok = false;
        fail(`SEARCH block #${n + 1} ${result.error}:\n${search.join('\n')}`);
      } else text = result.text;
    });
    if (ok) writes.set(fullPath, crlf ? text.replace(/\n/g, '\r\n') : text);
  }
 
  return { rootDir: path.resolve(rootDir), writes, deletes, reads, commands, errors };
}
 
function snapshot(map, fullPath) {
  if (map.has(fullPath)) return;
  let stat;
  try { stat = fs.lstatSync(fullPath); } catch { map.set(fullPath, { kind: 'missing' }); return; }
  if (stat.isSymbolicLink()) map.set(fullPath, { kind: 'link', target: fs.readlinkSync(fullPath) });
  else if (stat.isDirectory()) {
    map.set(fullPath, { kind: 'dir' });
    for (const name of fs.readdirSync(fullPath)) snapshot(map, path.join(fullPath, name));
  } else map.set(fullPath, { kind: 'file', content: fs.readFileSync(fullPath).toString('base64'), mode: stat.mode });
}
 
function restoreEntries(entries) {
  const failed = [];
  let restored = 0;
  const byDepth = [...entries].sort((a, b) => a[0].length - b[0].length);
 
  for (const [fullPath, info] of [...byDepth].reverse()) {
    if (info.kind !== 'missing' || !fs.existsSync(fullPath)) continue;
    try {
      if (fs.statSync(fullPath).isDirectory()) fs.rmdirSync(fullPath);
      else { fs.rmSync(fullPath); restored++; }
    } catch { failed.push(fullPath); }
  }
  for (const [fullPath, info] of byDepth) {
    try {
      if (info.kind === 'dir') fs.mkdirSync(fullPath, { recursive: true });
      else if (info.kind === 'file') {
        fs.mkdirSync(path.dirname(fullPath), { recursive: true });
        fs.writeFileSync(fullPath, Buffer.from(info.content, 'base64'), { mode: info.mode });
        restored++;
      } else if (info.kind === 'link' && !fs.existsSync(fullPath)) {
        fs.symlinkSync(info.target, fullPath);
        restored++;
      }
    } catch { failed.push(fullPath); }
  }
  return { restored, failed };
}
 
const fingerprint = (fullPath) => {
  try {
    if (fs.statSync(fullPath).isDirectory()) return 'dir';
    return crypto.createHash('sha1').update(fs.readFileSync(fullPath)).digest('hex');
  } catch { return 'missing'; }
};
 
// Writes the plan. On any failure everything is rolled back. Returns an undo record.
function commitPlan(plan) {
  const backup = new Map();
  const stats = { created: 0, modified: 0, deleted: 0 };
  try {
    for (const [fullPath, content] of plan.writes) {
      for (let dir = path.dirname(fullPath); !fs.existsSync(dir); dir = path.dirname(dir)) backup.set(dir, { kind: 'missing' });
      const existed = fs.existsSync(fullPath);
      snapshot(backup, fullPath);
      fs.mkdirSync(path.dirname(fullPath), { recursive: true });
      fs.writeFileSync(fullPath, content, 'utf8');
      stats[existed ? 'modified' : 'created']++;
    }
    for (const fullPath of plan.deletes) {
      snapshot(backup, fullPath);
      fs.rmSync(fullPath, { recursive: true, force: true });
      stats.deleted++;
    }
  } catch (err) {
    const { failed } = restoreEntries(backup);
    const note = failed.length ? ` Could not restore: ${failed.join(', ')}` : '';
    return { stats: { created: 0, modified: 0, deleted: 0 }, record: null, errors: [{ message: `Write failed: ${err.message}.${note}` }] };
  }
  const after = [...plan.writes.keys(), ...plan.deletes].map((p) => [p, fingerprint(p)]);
  const record = backup.size ? { rootDir: plan.rootDir, time: Date.now(), entries: [...backup], after } : null;
  return { stats, record, errors: [] };
}
 
// Files edited by hand after the apply; undo would overwrite those edits.
const changedSince = (record) => record.after.filter(([p, hash]) => fingerprint(p) !== hash).map(([p]) => p);
 
// Returns a fence longer than any backtick run that starts a line in the content
function fenceFor(content) {
  const runs = content.match(/^[ \t]*`{3,}/gm) || [];
  return '`'.repeat(runs.reduce((max, r) => Math.max(max, r.trim().length), 2) + 1);
}
 
// Inside a git repo .gitignore is respected. Returns null when git cannot answer.
function gitFiles(dir) {
  try {
    const out = execFileSync('git', ['-c', 'core.fsmonitor=false', 'ls-files', '-co', '--exclude-standard', '-z'],
      { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 20 * 1024 * 1024 });
    return out.split('\0').filter(Boolean).map((p) => path.join(dir, p));
  } catch { return null; }
}
 
function walk(dir, out = []) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) { if (!IGNORED_DIRS.has(e.name)) walk(full, out); }
    else if (e.isFile()) out.push(full);
  }
  return out;
}
 
function loadChatIgnore(rootDir) {
  const file = path.join(rootDir, '.chatignore');
  if (!fs.existsSync(file)) return [];
  try {
    return fs.readFileSync(file, 'utf8')
      .replace(/^\uFEFF/, '')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith('#'))
      .map((raw) => {
        const dirOnly = raw.endsWith('/');
        const pat = raw.replace(/^\/+|\/+$/g, '');
        const anchored = raw.startsWith('/') || pat.includes('/');
        const escaped = pat
          .replace(/[.+^${}()|[\]\\]/g, '\\$&')
          .replace(/\*\*/g, '::DOUBLE_STAR::')
          .replace(/\*/g, '[^/]*')
          .replace(/\?/g, '[^/]')
          .replace(/::DOUBLE_STAR::/g, '.*');
        const regex = new RegExp(
          (anchored ? '^' : '(?:^|/)') + escaped + (dirOnly ? '(?:/|$)' : '(?:/.*)?$')
        );
        return (rel) => regex.test(rel);
      });
  } catch {
    return [];
  }
}

function buildTree(entries) {
  if (!entries.length) return '';
  const root = new Map();
  for (const { rel, tag } of entries) {
    const parts = rel.split('/');
    let node = root;
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      if (!node.has(part)) node.set(part, { children: new Map(), tag: null });
      const cur = node.get(part);
      if (i === parts.length - 1 && tag) cur.tag = tag;
      node = cur.children;
    }
  }
  const lines = [];
  const render = (map, prefix) => {
    const keys = [...map.keys()].sort((a, b) => {
      const aDir = map.get(a).children.size > 0;
      const bDir = map.get(b).children.size > 0;
      if (aDir !== bDir) return aDir ? -1 : 1;
      return a.localeCompare(b);
    });
    keys.forEach((key, idx) => {
      const last = idx === keys.length - 1;
      const entry = map.get(key);
      const isDir = entry.children.size > 0;
      const suffix = entry.tag ? ` [${entry.tag}]` : '';
      lines.push(`${prefix}${last ? '└── ' : '├── '}${key}${isDir ? '/' : ''}${suffix}`);
      if (isDir) render(entry.children, `${prefix}${last ? '    ' : '│   '}`);
    });
  };
  render(root, '');
  return lines.join('\n');
}

function buildContext(rootDir, targets = [rootDir], options = {}) {
  const { respectChatIgnore = true } = options;
  const root = path.resolve(rootDir);
  const chatIgnore = respectChatIgnore ? loadChatIgnore(root) : [];
  const files = new Set();
  for (const target of targets) {
    if (!inside(root, path.resolve(target))) continue;
    let stat;
    try { stat = fs.statSync(target); } catch { continue; }
    if (stat.isFile()) files.add(path.resolve(target));
    else for (const f of gitFiles(target) || walk(target)) files.add(path.resolve(f));
  }
 
  const result = { files: 0, empty: [], large: [], secrets: [], text: '' };
  const sections = [];
  const treeEntries = [];
  for (const full of [...files].sort()) {
    const rel = path.relative(root, full).replace(/\\/g, '/');
    const parts = rel.split('/');
    const name = parts.pop();
    if (respectChatIgnore && chatIgnore.some((match) => match(rel))) {
      treeEntries.push({ rel, tag: 'ignored' });
      continue;
    }
    if (parts.some((p) => IGNORED_DIRS.has(p)) || IGNORED_FILES.has(name) || /\.min\.(js|css)$|\.(map|lock|vsix)$/.test(name)) continue;
    if (name !== '.env.example' && SECRET_NAME.test(name)) { result.secrets.push(rel); continue; }
    if (!TEXT_NAMES.has(name) && !TEXT_EXTENSIONS.has(path.extname(name).toLowerCase())) continue;
    try {
      if (fs.lstatSync(full).isSymbolicLink()) continue;
      const size = fs.statSync(full).size;
      if (size > MAX_FILE_SIZE_BYTES) { result.large.push(`${rel} (${Math.round(size / 1024)} KB)`); continue; }
      const content = fs.readFileSync(full, 'utf8');
      if (content.includes('\0')) continue;
      if (SECRET_CONTENT.test(content)) { result.secrets.push(rel); continue; }
      if (!content.trim()) { result.empty.push(rel); continue; }
      const fence = fenceFor(content);
      const lang = path.extname(name).slice(1) || 'txt';
      sections.push(`### FILE: ${rel}\n${fence}${lang}\n${content.endsWith('\n') ? content : `${content}\n`}${fence}`);
      treeEntries.push({ rel, tag: null });
      result.files++;
    } catch { /* unreadable file */ }
  }
 
  const tree = buildTree(treeEntries);
  const list = (title, items) => (items.length ? [`### ${title}:\n${items.map((p) => `- ${p}`).join('\n')}`] : []);
  result.text = [
    ...(tree ? [`### PROJECT TREE:\n\`\`\`txt\n${tree}\n\`\`\``] : []),
    ...list('EMPTY FILES', result.empty),
    ...list('SKIPPED LARGE FILES (>500 KB)', result.large),
    ...list('SKIPPED SECRET FILES', result.secrets),
    ...sections
  ].join('\n\n');
  return result;
}
 
// Text for the clipboard, ready to paste back into the AI chat
function buildErrorReport(errors, rootDir) {
  const parts = [
    'Chat Apply failed. NO files were changed. Fix the errors below and send the COMPLETE chat-apply block again (all operations, not only the broken ones).',
    `### ERRORS:\n${errors.map((e) => `- ${e.message}`).join('\n')}`
  ];
  const patched = [...new Set(errors.filter((e) => e.type === 'PATCH').map((e) => path.resolve(rootDir, e.relPath)))]
    .filter((p) => fs.existsSync(p));
  if (patched.length) {
    const context = buildContext(rootDir, patched).text;
    if (context) parts.push('### CURRENT CONTENT:', context);
  }
  return parts.join('\n\n');
}
 
module.exports = {
  parseResponse, parsePatch, planChanges, commitPlan, restoreEntries, changedSince,
  buildContext, buildErrorReport, fenceFor
};
