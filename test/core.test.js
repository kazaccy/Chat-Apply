const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const core = require('../core');
 
const F = '`'.repeat(3);
const W = '`'.repeat(5);
const project = (files = {}) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ca-'));
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), text);
  }
  return dir;
};
const read = (dir, name) => fs.readFileSync(path.join(dir, name), 'utf8');
const file = (name, text, fence = F) => `### FILE: ${name}\n${fence}js\n${text}\n${fence}\n`;
const patch = (name, search, replace) =>
  `### PATCH: ${name}\n${F}\n<<<<<<< SEARCH\n${search}\n=======\n${replace}\n>>>>>>> REPLACE\n${F}\n`;
const run = (dir, text) => {
  const plan = core.planChanges(text, dir);
  return plan.errors.length ? { errors: plan.errors } : { ...core.commitPlan(plan), plan };
};
 
const styles = {
  'wrapper and intro text': (b) => `Gotowe, poprawiłem.\n\n${W}chat-apply\n${b}${W}\n`,
  'code block copy button': (b) => b,
  'chatty tail after wrapper': (b) => `${W}chat-apply\n${b}${W}\nDaj znać, czy działa!\n`,
  'four backtick wrapper': (b) => `${'`'.repeat(4)}chat-apply\n${b}${'`'.repeat(4)}\nok\n`,
  'three backtick wrapper': (b) => `${F}chat-apply\n${b}${F}\n`,
  'CRLF and BOM': (b) => `\uFEFF${b}`.replace(/\n/g, '\r\n'),
  'bold header and quoted path': (b) => b.replace('### FILE: a.js', '### **FILE:** `a.js`'),
  'tilde fences': (b) => b.split(F).join('~~~')
};
for (const [name, style] of Object.entries(styles)) {
  test(`parses: ${name}`, () => {
    const dir = project();
    assert.deepStrictEqual(run(dir, style(file('a.js', 'x'))).errors, []);
    assert.strictEqual(read(dir, 'a.js'), 'x\n');
  });
}
 
test('rejects cut off, early closed and split answers without writing', () => {
  for (const bad of [
    `### FILE: a.md\n${F}md\ntext`,
    `### FILE: a.md\n${F}md\n${F}\ncode\n${F}\n${F}\n`,
    `${W}chat-apply\n${file('a.js', '1')}${W}\n${W}chat-apply\n${file('b.js', '2')}${W}`
  ]) {
    const dir = project();
    assert.ok(run(dir, bad).errors.length);
    assert.deepStrictEqual(fs.readdirSync(dir), []);
  }
});
 
test('patch: unique, ambiguous, loose whitespace, CRLF, delete lines, $ signs', () => {
  const dir = project({ 'a.js': 'let a = 1;\r\nlet b = 2;  \r\nlet a = 1;\r\nend\r\n' });
  assert.match(run(dir, patch('a.js', 'let a = 1;', 'x')).errors[0].message, /2 places/);
  assert.deepStrictEqual(run(dir, patch('a.js', 'let b = 2;', "s.replace('$&')")).errors, []);
  assert.strictEqual(read(dir, 'a.js'), "let a = 1;\r\ns.replace('$&')\r\nlet a = 1;\r\nend\r\n");
  run(dir, `### PATCH: a.js\n${F}\n<<<<<<< SEARCH\nend\n=======\n>>>>>>> REPLACE\n${F}\n`);
  assert.strictEqual(read(dir, 'a.js'), "let a = 1;\r\ns.replace('$&')\r\nlet a = 1;\r\n");
});

test('patch: falls back when chat converts pipe to \\vert{} in SEARCH', () => {
  const dir = project({ 'r.js': 'const re = /a|b/;\n' });
  const result = run(dir, patch('r.js', 'const re = /a\\vert{}b/;', 'const re = /a|c/;'));
  assert.deepStrictEqual(result.errors, []);
  assert.strictEqual(read(dir, 'r.js'), 'const re = /a|c/;\n');
});
 
test('all or nothing', () => {
  const dir = project({ 'a.js': 'a\n' });
  assert.ok(run(dir, file('new.js', '1') + patch('a.js', 'missing', 'x')).errors.length);
  assert.ok(!fs.existsSync(path.join(dir, 'new.js')));
});
 
test('blocks escapes, protected folders and symlinks', () => {
  const dir = project({ '.git/config': 'x' });
  const outside = project();
  fs.symlinkSync(outside, path.join(dir, 'link'));
  for (const p of ['../x.js', '/etc/x', '.git/hooks/pre-commit', '.GIT/x', '.vscode/tasks.json', 'link/x.js']) {
    assert.ok(run(dir, file(p, '1')).errors.length, p);
  }
  assert.ok(run(dir, '### DELETE: .').errors.length);
  assert.deepStrictEqual(fs.readdirSync(outside), []);
});
 
test('undo restores edits, deleted folders, binaries and new folders', () => {
  const dir = project({ 'a.js': 'a\n', 'd/b.bin': 'bin' });
  const { record } = run(dir, `${file('a.js', 'changed')}${file('n/m/c.js', 'c')}### DELETE: d\n`);
  assert.deepStrictEqual(core.changedSince(record), []);
  core.restoreEntries(JSON.parse(JSON.stringify(record)).entries);
  assert.strictEqual(read(dir, 'a.js'), 'a\n');
  assert.strictEqual(read(dir, 'd/b.bin'), 'bin');
  assert.ok(!fs.existsSync(path.join(dir, 'n')));
});
 
test('READ and CMD are collected, markdown links cleaned', () => {
  const plan = core.planChanges(`### READ: src\n### CMD:\n${F}bash\ncurl [https://a.pl](https://a.pl)\n${F}\n`, project());
  assert.deepStrictEqual(plan.reads, ['src']);
  assert.deepStrictEqual(plan.commands, ['curl https://a.pl']);
});
 
test('context: more languages, secrets skipped, gitignore respected, round trip', () => {
  const dir = project({
    'Main.java': 'class Main {}\n', '.env': 'A=1', 'credentials.json': '{}',
    'k.js': `const k = "AKIA${'A'.repeat(16)}";`, 'ign.txt': 'no', '.gitignore': 'ign.txt\n',
    'r.md': `${F}\ncode\n${F}\n`
  });
  execFileSync('git', ['init', '-q'], { cwd: dir });
  const c = core.buildContext(dir);
  assert.match(c.text, /FILE: Main\.java/);
  assert.ok(!c.text.includes('FILE: ign.txt') && !c.text.includes('AKIA') && !c.text.includes('A=1'));
  assert.deepStrictEqual(c.secrets.sort(), ['.env', 'credentials.json', 'k.js']);
  const copy = project();
  const body = c.text.slice(c.text.indexOf('### FILE:'));
  assert.deepStrictEqual(run(copy, body).errors, []);
  assert.strictEqual(read(copy, 'r.md'), read(dir, 'r.md'));
});
 
test('context: .chatignore skips matching files and folders', () => {
  const dir = project({
    'keep.js': 'const ok = 1;\n',
    'notes.txt': 'notatki\n',
    'notes/draft.md': 'wip\n',
    'src/temp.log.txt': 'log\n',
    '.chatignore': '# ignore notes\nnotes.txt\nnotes/\n*.log.txt\n'
  });
  const c = core.buildContext(dir);
  assert.match(c.text, /### PROJECT TREE:/);
  assert.ok(c.text.includes('notes.txt [ignored]'));
  assert.match(c.text, /FILE: keep\.js/);
  assert.ok(!c.text.includes('FILE: notes.txt'));
  assert.ok(!c.text.includes('FILE: notes/draft.md'));
  assert.ok(!c.text.includes('FILE: src/temp.log.txt'));

  const forced = core.buildContext(dir, [path.join(dir, 'notes.txt')], { respectChatIgnore: false });
  assert.match(forced.text, /FILE: notes\.txt/);
});

test('the example in the instructions really works', () => {
  const text = fs.readFileSync(path.join(__dirname, '..', 'CHAT_APPLY_INSTRUCTIONS.md'), 'utf8');
  const example = text.slice(text.indexOf(`${W}chat-apply\n###`), text.lastIndexOf(W) + 5);
  const dir = project({ 'src/app.js': "console.log('start');\n", 'src/old.js': 'o' });
  const result = run(dir, example);
  assert.deepStrictEqual(result.errors, []);
  assert.deepStrictEqual(result.plan.commands, ['npm test']);
  assert.ok(!fs.existsSync(path.join(dir, 'src/old.js')));
});
