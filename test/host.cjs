const v = require('vscode');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const cmd = (name, ...args) => v.commands.executeCommand('vibeReview.' + name, ...args);
async function until(check, description) {
  for (let i = 0; i < 80; i++) {
    const result = await check();
    if (result) return result;
    await wait(200);
  }
  throw new Error('Timeout: ' + description);
}
const lenses = async (uri, name = 'accept') => {
  const all = await v.commands.executeCommand('vscode.executeCodeLensProvider', uri, 500);
  return (all ?? []).filter((x) => x.command?.command === 'vibeReview.' + name);
};
const runLens = (l) => v.commands.executeCommand(l.command.command, ...l.command.arguments);
const show = (uri) => v.window.showTextDocument(uri, { preview: false });
const text = (doc) => doc.getText().replace(/\r\n/g, '\n');

exports.run = async function () {
  const cwd = v.workspace.workspaceFolders[0].uri.fsPath;
  assert.equal(path.basename(cwd), 'ReviewProbe');
  assert.equal(fs.readFileSync(path.join(cwd, '.probe-marker'), 'utf8'), 'temporary-vibe-review-tests');
  const log = (...args) => fs.appendFileSync(path.join(cwd, '..', 'test.log'), args.join(' ') + '\n');
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
  const file = v.Uri.file(path.join(cwd, 'example.txt'));
  const other = v.Uri.file(path.join(cwd, 'other.txt'));
  const created = v.Uri.file(path.join(cwd, '新增 [1].txt'));
  const removed = v.Uri.file(path.join(cwd, 'gone.txt'));
  const base = 'a\nb\nc\nd\ne\n';
  try {
    const ext = v.extensions.getExtension('vscodetool.vibe-review');
    assert.ok(ext);
    await ext.activate();
    log('Active', ext.extensionPath, 'trusted', v.workspace.isTrusted);
    const api = (await v.extensions.getExtension('vscode.git').activate()).getAPI(1);
    const repo = await until(() => api.getRepository(file), 'Git repository');
    await repo.status();
    await cmd('show');
    log('Git', api.git.path, 'repository', repo.rootUri.fsPath);
    const originalIndex = git('write-tree');
    const editor = await show(file);
    assert.equal(text(editor.document), base);
    // Simulate an independent code-writing tool. No manual refresh.
    fs.writeFileSync(file.fsPath, 'A\nb\nc\nD\ne\n');
    await until(() => text(editor.document).startsWith('A'), 'external file load');
    await until(async () => (await lenses(file)).length === 2, 'two external hunks');
    log('PASS external edit auto refresh / two CodeLens actions');
    assert.equal((await lenses(file, 'next')).length, 2);
    editor.selection = new v.Selection(0, 0, 0, 0);
    assert.notEqual(await cmd('next'), false);
    await until(() => v.window.activeTextEditor.selection.active.line === 3, 'second change in source');
    assert.ok(v.window.tabGroups.activeTabGroup.activeTab.input instanceof v.TabInputText);
    await cmd('prev');
    await until(() => v.window.activeTextEditor.selection.active.line === 0, 'first change in source');
    await runLens((await lenses(file, 'next'))[1]);
    assert.equal(
      v.window.activeTextEditor.selection.active.line,
      0,
      'lens index should wrap independently of cursor'
    );
    assert.equal(await cmd('acceptFile'), true);
    assert.deepEqual((await cmd('show')).groups, {});
    assert.equal(await cmd('rejectAll'), 0, 'already accepted files must not be rejected');
    assert.equal(await cmd('undo'), 1);
    log('PASS source navigation stays in the source editor, whole-file approval works without a diff');
    await cmd('open', file);
    const tab = await until(() => {
      const input = v.window.tabGroups.activeTabGroup.activeTab?.input;
      return input instanceof v.TabInputTextDiff && input.original.scheme === 'vibe-review' ? input : null;
    }, 'native diff');
    const left = await v.workspace.openTextDocument(tab.original);
    assert.equal(text(left), base);
    assert.equal(tab.modified.fsPath, file.fsPath);
    await cmd('next');
    await until(() => v.window.activeTextEditor?.selection.active.line === 3, 'next hunk navigation');
    await cmd('prev');
    await until(() => v.window.activeTextEditor?.selection.active.line === 0, 'previous hunk navigation');
    log(
      'PASS navigation; native diff CodeLens default',
      String(v.workspace.getConfiguration('diffEditor').get('codeLens'))
    );
    const accept = (await lenses(file))[0];
    const oldReject = (await lenses(file, 'reject'))[1];
    assert.equal(await runLens(accept), true);
    assert.deepEqual(
      (await cmd('show')).groups,
      { modified: 1 },
      'a file with an undecided hunk must remain'
    );
    await until(() => text(left) === 'A\nb\nc\nd\ne\n', 'accepted block updated left pane');
    assert.equal((await lenses(file)).length, 1);
    assert.equal(await runLens(oldReject), false);
    assert.equal(text(editor.document), 'A\nb\nc\nD\ne\n');
    log('PASS native diff / accept first / stale action blocked');
    await cmd('next');
    await until(() => v.window.activeTextEditor?.selection.active.line === 3, 'selected remaining hunk');
    assert.equal(await cmd('reject'), true);
    assert.equal(text(editor.document), 'A\nb\nc\nd\ne\n');
    assert.equal(editor.document.isDirty, true);
    assert.equal((await lenses(file)).length, 0);
    assert.equal(git('write-tree'), originalIndex);
    await cmd('undo');
    assert.equal((await lenses(file)).length, 1);
    await editor.document.save();
    log('PASS reject second / no forced save / undo acceptance / index unchanged');
    await cmd('start');
    const right = await show(file);
    await right.edit((e) => e.replace(new v.Range(0, 0, 0, 1), 'manual'));
    const dirty = await until(async () => (await lenses(file, 'reject'))[0], 'dirty changes');
    assert.equal(await runLens(dirty), true);
    assert.equal(text(right.document), 'A\nb\nc\nd\ne\n');
    await right.document.save();
    log('PASS round protects pre-existing edits / unsaved manual change');
    fs.writeFileSync(other.fsPath, 'new text\n');
    fs.writeFileSync(created.fsPath, 'new\r\n\r\nlast');
    fs.unlinkSync(removed.fsPath);
    await cmd('refresh');
    const focusCommands = await v.commands.getCommands(true);
    assert.ok(focusCommands.includes('vibeReview.explorer.focus'));
    assert.ok(focusCommands.includes('vibeReview.files.focus'));
    const checkSidebar = async (groups) => {
      const sidebar = await cmd('show');
      assert.equal(sidebar.visible, true, 'Explorer view must be visible after focusing');
      assert.deepEqual(sidebar.groups, groups);
      assert.deepEqual(sidebar.lineCounts, {
        added: '+3  −0',
        modified: '+' + groups.modified + '  −' + groups.modified,
        deleted: '+0  −1',
      });
    };
    await checkSidebar({ added: 1, modified: 2, deleted: 1 });
    await cmd('pendingOnly');
    await checkSidebar({ added: 1, modified: 1, deleted: 1 });
    await cmd('allFiles');
    await checkSidebar({ added: 1, modified: 2, deleted: 1 });
    await v.commands.executeCommand('vibeReview.files.focus');
    await checkSidebar({ added: 1, modified: 2, deleted: 1 });
    log('PASS Explorer and activity bar / 1 new, 2 modified, 1 deleted / pending filter');
    const openSource = async (uri, line = 0) => {
      await cmd('source', uri, line);
      await until(
        () => {
          const t = v.window.tabGroups.activeTabGroup.activeTab?.input;
          return (
            t instanceof v.TabInputText &&
            t.uri.fsPath === uri.fsPath &&
            v.window.activeTextEditor?.selection.active.line === line
          );
        },
        'plain editor for ' + path.basename(uri.fsPath)
      );
      return v.window.activeTextEditor.document;
    };
    assert.equal((await openSource(file, 1)).uri.scheme, 'file');
    assert.equal(text(await openSource(created, 2)), 'new\n\nlast');
    await cmd('nextFile');
    await until(
      () => v.window.activeTextEditor?.document.uri.fsPath === other.fsPath,
      'direct next file in display order'
    );
    assert.ok(v.window.tabGroups.activeTabGroup.activeTab.input instanceof v.TabInputText);
    await cmd('prevFile');
    await until(
      () => v.window.activeTextEditor?.document.uri.fsPath === created.fsPath,
      'direct previous file'
    );
    await cmd('next');
    await until(
      () => v.window.activeTextEditor?.document.uri.fsPath === other.fsPath,
      'cross file at last hunk'
    );
    await cmd('next');
    await until(
      () => v.window.activeTextEditor?.document.uri.query === 'deleted',
      'navigate to a deleted file'
    );
    await cmd('prev');
    await until(
      () => v.window.activeTextEditor?.document.uri.fsPath === other.fsPath,
      'back from deleted file'
    );
    log('PASS file navigation skips reviewed files and opens deleted sources read-only');
    const old = await openSource(removed);
    assert.equal(old.uri.query, 'deleted');
    assert.equal(text(old), 'deleted line\n');
    assert.equal(fs.existsSync(removed.fsPath), false);
    log('PASS file and group counts / direct navigation / deleted read-only without restoring');
    await cmd('overview');
    await until(
      () => v.window.tabGroups.activeTabGroup.activeTab?.input instanceof v.TabInputWebview,
      'overview panel'
    );
    await until(
      () => v.window.tabGroups.activeTabGroup.activeTab?.label === '改动总览 · 3 待审',
      'overview rendered and tallied files'
    );
    assert.equal(await cmd('acceptFile', other), true);
    await until(
      () => v.window.tabGroups.activeTabGroup.activeTab?.label === '改动总览 · 2 待审',
      'live pending file count'
    );
    await cmd('undo');
    await until(
      () => v.window.tabGroups.activeTabGroup.activeTab?.label === '改动总览 · 3 待审',
      'overview after undo'
    );
    log('PASS VS Code overview rendered / pending count 3 -> 2 -> 3');
    const filtered = {
      files: [{ uri: created }, { uri: other }],
      expected: new Map([[other.fsPath, 'out-of-date']]),
    };
    assert.deepEqual(await cmd('acceptAll', filtered), { accepted: 1, skipped: 1 });
    assert.deepEqual((await cmd('show')).groups, { modified: 2, deleted: 1 });
    assert.equal(await cmd('undo'), 1);
    log('PASS filtered batch respects selection and skips a stale revision');
    assert.deepEqual(await cmd('acceptAll'), { accepted: 3, skipped: 0 });
    await until(
      () => v.window.tabGroups.activeTabGroup.activeTab?.label === '改动总览 · 0 待审',
      'empty overview after batch'
    );
    assert.deepEqual(
      (await cmd('show')).groups,
      { modified: 1 },
      'only the pre-round baseline is still listed'
    );
    assert.equal(fs.readFileSync(other.fsPath, 'utf8'), 'new text\n');
    assert.equal(fs.readFileSync(created.fsPath, 'utf8'), 'new\r\n\r\nlast');
    assert.equal(fs.existsSync(removed.fsPath), false);
    assert.equal(git('write-tree'), originalIndex);
    assert.equal(await cmd('undo'), 3);
    await checkSidebar({ added: 1, modified: 2, deleted: 1 });
    log('PASS batch of three / overview cleared / one undo / disk and index unchanged');
    assert.deepEqual(await cmd('acceptGroup', { files: [{ uri: created }] }), { accepted: 1, skipped: 0 });
    assert.deepEqual((await cmd('show')).groups, { modified: 2, deleted: 1 });
    assert.equal(await cmd('undo'), 1);
    await cmd('open', created);
    await until(async () => (await lenses(created)).length === 1, 'new file');
    assert.equal((await openSource(created)).uri.scheme, 'file');
    assert.equal(await cmd('acceptFile', created), true);
    assert.deepEqual((await cmd('show')).groups, { modified: 2, deleted: 1 });
    await cmd('open', removed);
    const empty = await until(() => {
      const tab = v.window.tabGroups.activeTabGroup.activeTab?.input;
      return tab?.modified?.query === 'empty' && tab.modified;
    }, 'deletion diff');
    assert.equal((await lenses(empty, 'reject')).length, 1);
    assert.equal(await cmd('acceptFile', removed), true);
    assert.deepEqual((await cmd('show')).groups, { modified: 2 });
    assert.equal(fs.existsSync(removed.fsPath), false);
    await cmd('compare', file);
    const full = v.window.tabGroups.activeTabGroup.activeTab.input;
    assert.equal(full.original.query, 'head');
    assert.equal(text(await v.workspace.openTextDocument(full.original)), base);
    assert.equal(text(await v.workspace.openTextDocument(full.modified)), 'A\nb\nc\nd\ne\n');
    assert.equal(git('write-tree'), originalIndex);
    log('PASS untracked / deletion / read-only HEAD / no Git writes');
    await cmd('reset');
    await cmd('refresh');
    const binary = path.join(cwd, 'binary.dat');
    fs.writeFileSync(binary, Buffer.from([0, 1, 2]));
    const content = path.join(cwd, 'Content');
    fs.mkdirSync(content);
    for (let i = 0; i < 505; i++) fs.writeFileSync(path.join(content, 'BP_' + i + '.uasset'), 'placeholder');
    fs.writeFileSync(path.join(content, 'Map.UMAP'), 'placeholder');
    fs.writeFileSync(path.join(content, 'icon.PnG'), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    fs.writeFileSync(path.join(content, 'Preview.jpg'), 'version https://git-lfs.github.com/spec/v1\n');
    fs.writeFileSync(path.join(content, 'unknown'), Buffer.from([1, 2, 3]));
    fs.writeFileSync(path.join(content, 'test.pointer'), 'version https://git-lfs.github.com/spec/v1\n');
    await cmd('refresh');
    await checkSidebar({ added: 1, modified: 2, deleted: 1 });
    assert.equal(await cmd('selectAll'), 4);
    assert.equal(await cmd('selectNone'), 0);
    const checkpoint = await cmd('snapshot', 'only reviewable files');
    const saved = (await cmd('history')).find((x) => x.id === checkpoint);
    assert.ok(saved);
    assert.equal(saved.files.length, 4);
    assert.equal(await cmd('start'), 4);
    await cmd('reset');
    await cmd('refresh');
    assert.deepEqual(await cmd('acceptAll'), { accepted: 4, skipped: 0 });
    assert.deepEqual((await cmd('show')).groups, {});
    assert.equal(await cmd('undo'), 4);
    assert.deepEqual(fs.readFileSync(binary), Buffer.from([0, 1, 2]));
    fs.writeFileSync(binary, 'this file is now text\n');
    await cmd('refresh');
    assert.ok((await cmd('show')).files.includes('binary.dat'));
    fs.writeFileSync(binary, Buffer.from([254, 253, 252]));
    await cmd('refresh');
    assert.ok(!(await cmd('show')).files.includes('binary.dat'));
    fs.unlinkSync(binary);
    await cmd('refresh');
    log(
      'PASS >500 UE and image assets filtered before count, selection, start, snapshots and accept; content re-checked'
    );
    assert.deepEqual(await cmd('acceptAll'), { accepted: 4, skipped: 0 });
    await cmd('refresh');
    assert.deepEqual((await cmd('show')).groups, {});
    const again = await show(other);
    await again.edit((e) => e.insert(new v.Position(1, 0), 'another\n'));
    await cmd('refresh');
    assert.deepEqual((await cmd('show')).groups, { modified: 1 });
    const next = await lenses(other, 'reject');
    assert.equal(next.length, 1);
    assert.equal(next[0].range.start.line, 1);
    assert.deepEqual(await cmd('acceptAll'), { accepted: 1, skipped: 0 });
    assert.ok(again.document.isDirty);
    assert.equal(fs.readFileSync(other.fsPath, 'utf8'), 'new text\n');
    assert.deepEqual((await cmd('show')).groups, {});
    assert.equal(await cmd('undo'), 1);
    assert.equal(await runLens((await lenses(other, 'reject'))[0]), true);
    assert.equal(text(again.document), 'new text\n');
    await again.document.save();
    await cmd('reset');
    log('PASS empty sidebar / later changes reappear alone / unsaved buffer / batch undo');
    git('add', '--', 'example.txt');
    await cmd('refresh');
    const staged = git('write-tree');
    const edit = await show(file);
    await edit.edit((e) => e.replace(new v.Range(1, 0, 1, 1), 'B'));
    await until(async () => (await lenses(file)).length === 1, 'staged + dirty change');
    await cmd('refresh');
    assert.equal((await cmd('show')).lineCounts.modified, '+3  −3');
    assert.equal(await runLens((await lenses(file, 'reject'))[0]), true);
    assert.equal(text(edit.document), 'A\nb\nc\nd\ne\n');
    assert.equal(git('write-tree'), staged);
    git('add', '--', 'gone.txt', '新增 [1].txt');
    await cmd('refresh');
    await checkSidebar({ added: 1, modified: 2, deleted: 1 });
    log('PASS staged additions and deletions stay in their groups');
    log('PASS staged changes safe');
    // Exercise both deleted paths (no working copy bytes) and newly staged assets.
    const rawOld = path.join(cwd, 'payload.custom'),
      rawStaged = path.join(cwd, 'staged.custom');
    const blob = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2]);
    for (const name of [rawOld, rawStaged]) fs.writeFileSync(name, blob);
    git('add', '--', 'payload.custom', 'staged.custom');
    git(
      '-c',
      'core.hooksPath=.empty-hooks',
      '-c',
      'user.name=ReviewTest',
      '-c',
      'user.email=review@example.invalid',
      '-c',
      'commit.gpgSign=false',
      'commit',
      '-qm',
      'test binary baselines'
    );
    fs.unlinkSync(rawOld);
    fs.unlinkSync(rawStaged);
    git('add', '--', 'staged.custom', 'Content/Map.UMAP', 'Content/icon.PnG');
    const ueFiles = ['Actor.cpp', 'Config.ini', 'Demo.uproject', 'Demo.uplugin', 'Vector.svg'];
    for (const name of ueFiles) fs.writeFileSync(path.join(cwd, name), '中文 text\n');
    await cmd('refresh');
    const mixed = await cmd('show');
    assert.deepEqual(mixed.files.slice().sort(), [...ueFiles, 'other.txt'].sort());
    assert.deepEqual(await cmd('acceptAll'), { accepted: 6, skipped: 0 });
    assert.deepEqual((await cmd('show')).files, []);
    assert.ok(git('status', '--porcelain').includes('payload.custom'));
    log(
      'PASS deleted and staged binary assets stay in Git only; UE project, source, config and SVG remain reviewable'
    );
    // Generated fixture only. The staged CSV represents a previous export.
    const csv = v.Uri.file(path.join(cwd, 'Generated.csv'));
    const table = (after, variable = false) => {
      const rows = ['---,Type,Description' + (after ? ',NewColumn' : '')];
      for (let i = 0; i < 1700; i++) {
        rows.push(
          i +
            ',' +
            (after && i % 49 === 0 ? 'new' : 'old') +
            ',"comma, ""quoted"" ' +
            '.'.repeat(450) +
            '"' +
            (after ? ',' + (variable ? String(i) : '()') : '')
        );
      }
      return rows.join('\r\n') + '\r\n';
    };
    fs.writeFileSync(csv.fsPath, table(false));
    git('add', '--', 'Generated.csv');
    const tableIndex = git('write-tree');
    fs.writeFileSync(csv.fsPath, table(true));
    await cmd('refresh');
    const csvEditor = await show(csv);
    const actions = await until(async () => {
      const list = await lenses(csv);
      return list.length === 36 && list;
    }, 'column plus row lenses');
    assert.match(actions[0].command.title, /确认整列/);
    assert.ok(await runLens((await lenses(csv, 'reject'))[1]));
    assert.match(csvEditor.document.lineAt(1).text, /^0,old,.*?,\(\)$/);
    assert.match(csvEditor.document.lineAt(50).text, /^49,new,.*?,\(\)$/);
    assert.match(csvEditor.document.lineAt(0).text, /NewColumn$/);
    assert.equal(await runLens(actions[0]), false, 'stale column action must be rejected');
    assert.ok(await runLens((await lenses(csv))[0]));
    assert.equal((await lenses(csv)).length, 34);
    await cmd('inline', csv);
    const single = v.window.activeTextEditor.document;
    assert.equal(single.uri.scheme, 'vibe-inline');
    assert.equal((await lenses(single.uri)).length, 34);
    await cmd('overview');
    await until(
      () => v.window.tabGroups.activeTabGroup.activeTab?.label === '改动总览 · 1 待审',
      'CSV overview'
    );
    assert.equal(await cmd('acceptFile', csv), true);
    assert.deepEqual((await cmd('show')).files, []);
    assert.equal(await cmd('undo'), 1);
    assert.ok(csvEditor.document.isDirty);
    assert.ok(fs.readFileSync(csv.fsPath, 'utf8') === table(true));
    assert.equal(git('write-tree'), tableIndex);
    log(
      'PASS 1,701-line CSV in editor, structured lenses, reject record, stale guard, accept column and file, undo'
    );
    const fallback = v.Uri.file(path.join(cwd, 'Variable.csv'));
    fs.writeFileSync(fallback.fsPath, table(false));
    git('add', '--', 'Variable.csv');
    fs.writeFileSync(fallback.fsPath, table(true, true));
    await cmd('refresh');
    await show(fallback);
    assert.equal((await lenses(fallback, 'reject')).length, 0);
    assert.equal((await lenses(fallback, 'rejectFile')).length, 1);
    assert.equal(await cmd('acceptFile', fallback), true);
    assert.ok(fs.readFileSync(fallback.fsPath, 'utf8') === table(true, true));
    log('PASS non-uniform schema change allows whole-file actions only');
    log('ALL HOST TESTS PASSED');
  } catch (e) {
    log('FAIL', e.stack || e);
    throw e;
  }
};
