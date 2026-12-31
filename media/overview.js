'use strict';
const api = acquireVsCodeApi();
const byId = (id) => document.getElementById(id);
const ui = { files: byId('files'), diff: byId('diff'), header: byId('filehead'), query: byId('query') };
const states = { pending: '待审', reviewed: '已保留', staged: '已暂存', conflict: '冲突' };
const make = (tag, cls = '', text = '') => {
  const el = document.createElement(tag);
  if (cls) el.className = cls;
  el.textContent = text;
  return el;
};
function button(text, action, cls = '', title = '') {
  const el = make('button', cls, text);
  el.title = title || text;
  el.addEventListener('click', action);
  return el;
}

let files = [],
  categories = [],
  version = 0,
  selected = 0,
  stamp = '',
  onlyPending = false;
let batchIds = [],
  batchBusy = false;
let checkedIds = [];
let previousPath = '',
  previousStamp = '';
let focusPart = 0,
  jumpTo = null,
  visibleIds = [];
const stats = new Map(),
  badges = new Map();
const post = (action, extra = {}) => api.postMessage({ version, id: selected, stamp, action, ...extra });
function delta(stat) {
  const el = make('span', 'delta');
  el.append(make('span', 'plus', '+' + stat.added), make('span', 'minus', '−' + stat.removed));
  return el;
}

function summary() {
  const waiting = files.filter((f) => f.state === 'pending');
  const total = { added: 0, removed: 0, count: 0 };
  let unknown = 0,
    scanned = 0;
  for (const file of waiting) {
    if (!stats.has(file.id)) continue;
    scanned++;
    const stat = stats.get(file.id);
    if (!stat) {
      unknown++;
      continue;
    }
    total.added += stat.added;
    total.removed += stat.removed;
    total.count += stat.count;
  }
  byId('counts').textContent = files.length + ' 个文件 · ' + waiting.length + ' 待审';
  byId('all').textContent = '全部 ' + files.length;
  byId('pending').textContent = '待审 ' + waiting.length;
  const el = byId('summary');
  el.replaceChildren();
  if (!waiting.length) {
    el.append(make('span', 'muted', '暂无待审改动'));
    post('rendered');
    return;
  }
  el.append(make('span', 'muted', '待审 ' + total.count + ' 处'), delta(total));
  if (scanned < waiting.length) el.append(make('span', 'muted', '统计中'));
  else if (unknown) el.append(make('span', 'muted', unknown + ' 个未计行数'));
  if (scanned === waiting.length) post('rendered');
}

function updateBadge(id) {
  const place = badges.get(id);
  if (!place) return;
  const stat = stats.get(id);
  place.replaceChildren(stat ? delta(stat) : make('span', 'muted', stat === null ? '未统计' : '…'));
}

function batchButtons() {
  const button = byId('acceptAll');
  const filtered = !!ui.query.value.trim();
  button.disabled = batchBusy || (!batchIds.length && !checkedIds.length);
  button.textContent = batchBusy
    ? '正在处理…'
    : checkedIds.length
      ? '确认选中 (' + checkedIds.length + ')'
      : (filtered ? '确认匹配项' : '一键确认全部') + ' (' + batchIds.length + ')';
  button.title = filtered ? '仅确认当前搜索结果中的待审文件' : '确认全部待审的新增、修改和删除，不暂存或提交';
  byId('undo').disabled = batchBusy;
  if (checkedIds.length) button.title = '确认所有已勾选的文件（包括搜索范围外的勾选项）';
  const reject = byId('rejectSelected');
  reject.textContent = checkedIds.length
    ? '打回选中 (' + checkedIds.length + ')'
    : (filtered ? '打回匹配项' : '打回全部') + ' (' + batchIds.length + ')';
  reject.title =
    (checkedIds.length ? '只处理勾选的文件' : filtered ? '只处理搜索结果中的待审文件' : '处理全部待审文件') +
    '，确认清单后先备份再打回';
  reject.disabled = button.disabled;
}

function select(id, edge = null) {
  const file = files[id];
  if (!file) return;
  jumpTo = edge;
  selected = id;
  stamp = '';
  for (const el of ui.files.querySelectorAll('button'))
    el.setAttribute('aria-current', String(Number(el.dataset.id) === id));
  if (previousPath !== file.path) loading();
  post('select');
}
function locate(index, scroll = true) {
  const sections = Array.from(ui.diff.querySelectorAll('.hunk'));
  if (!sections.length) return;
  focusPart = Math.max(0, Math.min(index, sections.length - 1));
  sections.forEach((el, i) => el.classList.toggle('current', i === focusPart));
  const counter = byId('partNumber');
  if (counter) counter.textContent = focusPart + 1 + ' / ' + sections.length;
  if (scroll) sections[focusPart].scrollIntoView({ block: 'start' });
}
function step(direction, byFile = false) {
  const n = ui.diff.querySelectorAll('.hunk').length;
  const line = focusPart + direction;
  if (!byFile && line >= 0 && line < n) {
    locate(line);
    return;
  }
  const pending = visibleIds.filter((id) => files[id].state === 'pending' && stats.get(id) !== null);
  const order = pending.length ? pending : visibleIds;
  if (!order.length) return;
  const from = order.indexOf(selected);
  const id =
    order[
      from < 0 ? (direction > 0 ? 0 : order.length - 1) : (from + direction + order.length) % order.length
    ];
  if (id === selected) {
    if (!byFile) locate(direction > 0 ? 0 : n - 1);
    return;
  }
  select(id, direction);
  ui.files.querySelector('[aria-current=true]')?.scrollIntoView({ block: 'nearest' });
}
function navigation() {
  const nav = make('div', 'quick-nav');
  const counter = make('span', 'part-number', '—');
  counter.id = 'partNumber';
  nav.append(
    button('‹ 上个文件', () => step(-1, true)),
    button('↑ 上一处', () => step(-1)),
    counter,
    button('↓ 下一处', () => step(1)),
    button('下个文件 ›', () => step(1, true))
  );
  return nav;
}
function loading() {
  ui.header.replaceChildren();
  ui.diff.replaceChildren(make('p', 'empty', '正在读取差异…'));
}

function renderList() {
  const oldScroll = ui.files.scrollTop;
  const input = ui.query.value.toLowerCase().trim().replaceAll('\\', '/');
  const list = files.filter(
    (f) => (!onlyPending || f.state === 'pending') && f.path.toLowerCase().includes(input)
  );
  batchIds = list.filter((f) => f.state === 'pending').map((f) => f.id);
  checkedIds = files.filter((f) => f.checked && f.state === 'pending').map((f) => f.id);
  batchButtons();
  byId('all').setAttribute('aria-pressed', String(!onlyPending));
  byId('pending').setAttribute('aria-pressed', String(onlyPending));
  const fragment = document.createDocumentFragment();
  badges.clear();
  visibleIds = [];
  for (const category of categories) {
    const matches = list.filter((f) => f.category === category.kind);
    if (!matches.length) continue;
    const heading = make('h3', 'file-group ' + category.kind + '-group');
    heading.append(make('span', '', category.label), make('span', '', String(matches.length)));
    fragment.append(heading);
    for (const f of matches) {
      visibleIds.push(f.id);
      const el = button('', () => select(f.id), 'file', f.path + ' · 单击预览，双击打开文件');
      el.dataset.id = String(f.id);
      el.setAttribute('aria-current', String(f.id === selected));
      el.addEventListener('dblclick', () => post('source', { id: f.id }));
      const icon = f.state === 'conflict' ? '!' : f.missing ? 'D' : f.fresh ? 'A' : 'M';
      const name = make('div', 'row-title');
      const meta = make('div', 'row-sub');
      name.append(make('span', 'mark mark-' + icon, icon), make('b', 'ellipsis', f.name));
      const dir = f.path.slice(0, -f.name.length).replace(/\/$/, '');
      const status = [
        f.dirty ? '未保存' : '',
        f.state !== 'pending' ? states[f.state] : f.staged ? '含暂存' : '',
      ]
        .filter(Boolean)
        .join(' · ');
      meta.append(make('span', 'ellipsis', dir || '根目录'));
      if (status) meta.append(make('span', 'state', status));
      if (f.state === 'pending') {
        const badge = make('span', 'badge');
        name.append(badge);
        badges.set(f.id, badge);
        updateBadge(f.id);
      }
      el.append(name, meta);
      const wrap = make('div', 'pick-file');
      if (f.state === 'pending') {
        const input = make('input');
        input.type = 'checkbox';
        input.checked = !!f.checked;
        input.setAttribute('aria-label', '勾选 ' + f.path);
        input.dataset.id = String(f.id);
        input.addEventListener('change', () => {
          f.checked = input.checked;
          checkedIds = files.filter((row) => row.checked && row.state === 'pending').map((row) => row.id);
          batchButtons();
          post('checkList', { ids: checkedIds });
        });
        wrap.append(input);
      }
      wrap.append(el);
      fragment.append(wrap);
    }
  }
  if (!list.length) fragment.append(make('p', 'empty', input ? '没有匹配的文件' : '暂无待审文件'));
  ui.files.replaceChildren(fragment);
  ui.files.scrollTop = oldScroll;
  if (!list.some((f) => f.id === selected)) {
    if (list.length) select(list[0].id);
    else {
      selected = -1;
      stamp = '';
      previousPath = '';
      previousStamp = '';
      ui.header.replaceChildren();
      ui.diff.replaceChildren(make('p', 'empty', input ? '换个文件名或路径试试。' : '暂无待审改动。'));
    }
  }
}

function codeRow([oldLine, newLine, kind, content]) {
  const row = make('div', 'code-row ' + (kind === '+' ? 'added' : kind === '-' ? 'removed' : ''));
  row.append(
    make('span', 'num', oldLine ?? ''),
    make('span', 'num', newLine ?? ''),
    make('span', 'sign', kind === '-' ? '−' : kind),
    make('code', '', content)
  );
  return row;
}

function display(data) {
  const f = files[data.id];
  if (!f || selected !== data.id) return;
  stamp = data.stamp || '';
  if (
    previousPath === f.path &&
    previousStamp === stamp &&
    !data.error &&
    ui.header.childElementCount &&
    ui.header.dataset.state === f.state
  )
    return;
  const scroll = previousPath === f.path ? ui.diff.scrollTop : 0;
  if (previousPath !== f.path) focusPart = 0;
  previousPath = f.path;
  previousStamp = stamp;
  const pending = f.state === 'pending';
  const title = make('div', 'identity');
  title.append(make('h2', 'ellipsis', f.name), make('div', 'subtext ellipsis', f.path));
  title.title = f.path;
  const actions = make('div', 'actions');
  actions.append(button(data.missing || f.missing ? '查看旧文件' : '打开文件', () => post('source')));
  if (f.canResume)
    actions.append(
      button(
        '重新审查此文件',
        () => post('resumeFile'),
        'secondary',
        '将此文件与 Git 暂存区重新比较，不修改内容'
      )
    );
  actions.append(
    button(f.state === 'conflict' ? '源代码管理' : '左右对比', () => post('compare'), 'secondary')
  );
  const first = make('div', 'bar');
  first.append(title, actions);
  ui.header.replaceChildren(first);
  ui.header.dataset.state = f.state;
  const bar = make('div', 'bar secondary-bar');
  const description = make('div', 'description');
  const status = pending ? '待审改动' : states[f.state] + ' · HEAD 对比';
  description.append(make('span', 'muted', status));
  if (data.parts?.[0]?.column)
    description.append(make('span', 'muted', '1 项列变更 · ' + (data.value.count - 1) + ' 条记录修改'));
  if (data.value) description.append(delta(data.value));
  bar.append(description);
  if (!data.error && pending && data.value.count) {
    const fileActions = make('div', 'actions');
    fileActions.append(
      button('打回本文件', () => post('rejectFile'), 'danger secondary', '打回该文件全部待审改动'),
      button('确认本文件', () => post('acceptFile'), 'primary', '确认该文件全部待审改动')
    );
    bar.append(fileActions);
  }
  ui.header.append(bar, navigation());
  const fragment = document.createDocumentFragment();
  if (data.error || !data.parts?.length) {
    fragment.append(make('p', 'empty', data.error || '无文本差异，可能仅有文件属性的改变。'));
  } else {
    for (const part of data.parts) {
      const section = make('article', 'hunk');
      section.addEventListener('pointerdown', () => locate(part.index, false));
      const head = make('div', 'bar hunk-title');
      const loc = make('div', 'description');
      loc.append(
        button(
          '第 ' + part.start + ' 行',
          () => post('source', { line: part.start - 1 }),
          'jump',
          '跳转到源文件'
        ),
        part.title ? make('span', 'csv-title', part.title) : delta(part)
      );
      head.append(loc);
      if (pending && !part.wholeReason) {
        const buttons = make('div', 'actions');
        if (!part.skipped && !part.clipped) {
          buttons.append(
            button(
              data.missing ? '恢复文件' : part.column ? '打回整列' : '打回',
              () => post('reject', { index: part.index }),
              'danger'
            ),
            button(
              data.missing ? '确认删除' : part.column ? '确认整列' : '确认',
              () => post('accept', { index: part.index }),
              'keep'
            )
          );
        } else buttons.append(button('查看完整改动', () => post('open', { index: part.index })));
        head.append(buttons);
      }
      const code = make('div', 'code');
      for (const row of part.rows) code.append(codeRow(row));
      if (!part.rows.length) code.append(make('p', 'empty', data.missing ? '删除空文件' : '新增空文件'));
      section.append(head);
      if (part.wholeReason)
        section.append(
          make('p', 'note', part.wholeReason + '。为避免只改动部分记录，请按整份文件核对和处理。')
        );
      if (part.clipped) section.append(make('p', 'note', '字段较长，预览已截短，请查看完整改动。'));
      section.append(code);
      if (part.skipped)
        section.append(make('p', 'note', '还有 ' + part.skipped + ' 行，打开左右对比查看全部内容。'));
      fragment.append(section);
    }
    if (data.parts.length < data.value.count)
      fragment.append(make('p', 'note', '预览仅显示部分改动。请打开左右对比查看其余内容。'));
  }
  ui.diff.replaceChildren(fragment);
  ui.diff.scrollTop = scroll;
  locate(jumpTo === -1 ? Number.MAX_SAFE_INTEGER : jumpTo === 1 ? 0 : focusPart, jumpTo !== null);
  jumpTo = null;
}

byId('refresh').onclick = () => post('refresh');
byId('sort').onclick = () => post('sort');
byId('selectAll').onclick = () => post('checkList', { ids: batchIds });
byId('selectNone').onclick = () => post('checkList', { ids: [] });
byId('invert').onclick = () => post('checkList', { ids: batchIds.filter((id) => !checkedIds.includes(id)) });
byId('rejectSelected').onclick = () => {
  if (batchBusy || (!batchIds.length && !checkedIds.length)) return;
  batchBusy = true;
  batchButtons();
  post('rejectAll', { ids: checkedIds.length ? checkedIds : batchIds });
};
byId('acceptAll').onclick = () => {
  if (batchBusy || (!batchIds.length && !checkedIds.length)) return;
  batchBusy = true;
  batchButtons();
  post('acceptAll', { ids: checkedIds.length ? checkedIds : batchIds });
};
byId('undo').onclick = () => {
  if (batchBusy) return;
  batchBusy = true;
  batchButtons();
  post('undo');
};
byId('all').onclick = () => {
  onlyPending = false;
  renderList();
};
byId('pending').onclick = () => {
  onlyPending = true;
  renderList();
};
ui.query.addEventListener('input', renderList);
ui.files.addEventListener('keydown', (event) => {
  if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
  const row = event.target.closest('button');
  const options = Array.from(ui.files.querySelectorAll('button.file'));
  const next = options[options.indexOf(row) + (event.key === 'ArrowUp' ? -1 : 1)];
  if (next) {
    event.preventDefault();
    next.focus();
    next.click();
  }
});
window.addEventListener('message', ({ data }) => {
  if (data.kind === 'checked' && data.version === version) {
    const ids = new Set(data.ids);
    for (const f of files) f.checked = ids.has(f.id);
    checkedIds = data.ids;
    for (const el of ui.files.querySelectorAll('input[type="checkbox"]'))
      el.checked = ids.has(Number(el.dataset.id));
    batchButtons();
    return;
  }
  if (data.kind === 'navigate') {
    step(data.direction, data.byFile);
    return;
  }
  if (data.kind === 'batchEnd') {
    batchBusy = false;
    batchButtons();
    return;
  }
  if (data.kind === 'files') {
    version = data.version;
    files = data.files;
    categories = data.categories;
    byId('sort').textContent = data.recent ? '按名称' : '最近修改';
    selected = data.selected;
    stats.clear();
    byId('undo').hidden = !data.canUndo;
    byId('scope').textContent = data.round ? '本轮' : '';
    if (files[selected]?.path !== previousPath && files[selected]) loading();
    renderList();
    summary();
    if (previousPath !== files[selected]?.path)
      ui.files.querySelector('[aria-current=true]')?.scrollIntoView({ block: 'nearest' });
  } else if (data.version === version && data.kind === 'stats') {
    for (const { id, value } of data.list) {
      stats.set(id, value);
      updateBadge(id);
    }
    summary();
  } else if (data.version === version && data.kind === 'detail') display(data);
});
post('ready');
