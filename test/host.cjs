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
    await cmd('open', created);
    await until(async () => (await lenses(created)).length === 1, 'new file');
    assert.equal((await openSource(created)).uri.scheme, 'file');
    assert.equal(await cmd('acceptFile', created), true);
    await cmd('open', removed);
    const empty = await until(() => {
      const tab = v.window.tabGroups.activeTabGroup.activeTab?.input;
      return tab?.modified?.query === 'empty' && tab.modified;
    }, 'deletion diff');
    assert.equal((await lenses(empty, 'reject')).length, 1);
    assert.equal(await cmd('acceptFile', removed), true);
    assert.equal(fs.existsSync(removed.fsPath), false);
    await cmd('compare', file);
    const full = v.window.tabGroups.activeTabGroup.activeTab.input;
    assert.equal(full.original.query, 'head');
    assert.equal(text(await v.workspace.openTextDocument(full.original)), base);
    assert.equal(text(await v.workspace.openTextDocument(full.modified)), 'A\nb\nc\nd\ne\n');
    assert.equal(git('write-tree'), originalIndex);
    log('PASS untracked / deletion / read-only HEAD / no Git writes');
    await cmd('reset');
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
    log('ALL HOST TESTS PASSED');
  } catch (e) {
    log('FAIL', e.stack || e);
    throw e;
  }
};
