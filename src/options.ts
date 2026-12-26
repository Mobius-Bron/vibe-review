import * as v from 'vscode';
import { relative } from './git';
import { isBinaryPath } from './content';
const picomatch: (
  pattern: string,
  options: Record<string, unknown>
) => (file: string) => boolean = require('picomatch');

export function rules(patterns: string[]) {
  const matches = patterns
    .filter((s) => typeof s === 'string' && s.trim())
    .map((raw) => {
      let p = raw.trim().replace(/\\/g, '/').replace(/^\.\//, '');
      if (p.endsWith('/')) p += '**';
      const base = !p.includes('/');
      return picomatch(p.replace(/^\//, ''), {
        dot: true,
        nonegate: true,
        noext: true,
        nocase: process.platform === 'win32',
        basename: base,
      });
    });
  return (name: string) => matches.some((fn) => fn(name));
}

export class Preferences {
  private ignores = new Map<string, (name: string) => boolean>();
  reset() {
    this.ignores.clear();
  }
  ignored(uri: v.Uri) {
    const folder = v.workspace.getWorkspaceFolder(uri);
    if (!folder || uri.scheme !== 'file' || isBinaryPath(uri.fsPath)) return true;
    const root = folder.uri.fsPath;
    let check = this.ignores.get(root);
    if (!check) {
      check = rules(v.workspace.getConfiguration('vibeReview', uri).get<string[]>('ignore', []));
      this.ignores.set(root, check);
    }
    try {
      return check(relative(root, uri.fsPath));
    } catch {
      return true;
    }
  }
  async exclude(uri: v.Uri) {
    const folder = v.workspace.getWorkspaceFolder(uri);
    if (!folder) throw new Error('请先打开工作区。');
    const pattern = '/' + relative(folder.uri.fsPath, uri.fsPath).replace(/[[\]*?{}()!]/g, '[$&]');
    const cfg = v.workspace.getConfiguration('vibeReview', uri);
    const list = cfg.get<string[]>('ignore', []);
    if (!list.includes(pattern))
      await cfg.update('ignore', [...list, pattern], v.ConfigurationTarget.WorkspaceFolder);
    this.reset();
  }
}
