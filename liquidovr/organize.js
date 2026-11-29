// LiquidoVR — окна для наведения порядка на сайте: меню «⋯», ввод названия, подтверждение,
// выбор папки Google Диска (перемещение), теги видео, выбор плейлиста.
// Только интерфейс: сами изменения делает app.js (Drive API и библиотека на ПК-сервере).

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function dialog(cls, html) {
  const d = document.createElement('dialog');
  d.className = 'org ' + cls;
  d.innerHTML = html;
  document.body.append(d);
  d.addEventListener('close', () => setTimeout(() => d.remove(), 0));
  d.addEventListener('click', (e) => { if (e.target === d) d.close(); });   // клик мимо окна — закрыть
  d.showModal();
  return d;
}

// ── меню «⋯»: items = [{ label, icon?, danger?, run }] | null (разделитель) ──
let openMenu = null;
export function showMenu(anchor, items, title) {
  closeMenu();
  const m = document.createElement('div');
  m.className = 'org-menu';
  m.setAttribute('role', 'menu');
  if (title) {
    const h = document.createElement('div');
    h.className = 'org-menu-title';
    h.textContent = title;
    m.append(h);
  }
  for (const it of items) {
    if (!it) { const hr = document.createElement('hr'); m.append(hr); continue; }
    const b = document.createElement('button');
    b.type = 'button';
    b.setAttribute('role', 'menuitem');
    if (it.danger) b.classList.add('danger');
    b.innerHTML = (it.icon || '') + '<span></span>';
    b.querySelector('span').textContent = it.label;
    b.onclick = () => { closeMenu(); it.run(); };
    m.append(b);
  }
  document.body.append(m);
  // позиция: у кнопки (или у точки клика), не выходя за край окна
  const r = anchor instanceof Element ? anchor.getBoundingClientRect() : { left: anchor.x, right: anchor.x, top: anchor.y, bottom: anchor.y };
  const mw = m.offsetWidth, mh = m.offsetHeight;
  let x = Math.min(r.right - mw, innerWidth - mw - 8);
  if (x < 8) x = Math.min(r.left, innerWidth - mw - 8);
  let y = r.bottom + 6;
  if (y + mh > innerHeight - 8) y = Math.max(8, r.top - mh - 6);
  m.style.left = Math.max(8, x) + 'px';
  m.style.top = y + 'px';
  openMenu = m;
  m.querySelector('button')?.focus();
  setTimeout(() => {
    document.addEventListener('pointerdown', onOutside, true);
    document.addEventListener('keydown', onKey, true);
  }, 0);
}
function onOutside(e) { if (openMenu && !openMenu.contains(e.target)) closeMenu(); }
function onKey(e) { if (e.key === 'Escape') closeMenu(); }
export function closeMenu() {
  openMenu?.remove();
  openMenu = null;
  document.removeEventListener('pointerdown', onOutside, true);
  document.removeEventListener('keydown', onKey, true);
}

// ── ввод названия ──
export function promptText({ title, label = 'Название', value = '', ok = 'Сохранить', hint = '' }) {
  return new Promise((resolve) => {
    const d = dialog('org-prompt', `
      <form method="dialog">
        <h2>${esc(title)}</h2>
        ${hint ? `<p class="muted">${esc(hint)}</p>` : ''}
        <label class="field"><span class="label">${esc(label)}</span><input name="v" autocomplete="off" required></label>
        <div class="row"><button type="button" class="btn ghost small" data-x>Отмена</button><button class="btn small">${esc(ok)}</button></div>
      </form>`);
    const input = d.querySelector('input');
    input.value = value;
    // имя файла: выделяем без расширения, как в проводнике
    const dot = value.lastIndexOf('.');
    requestAnimationFrame(() => { input.focus(); input.setSelectionRange(0, dot > 0 ? dot : value.length); });
    let result = null;
    d.querySelector('form').onsubmit = () => { result = input.value.trim() || null; };
    d.querySelector('[data-x]').onclick = () => d.close();
    d.addEventListener('close', () => resolve(result));
  });
}

export function confirmDlg({ title, text, ok = 'Да', danger = false }) {
  return new Promise((resolve) => {
    const d = dialog('org-confirm', `
      <form method="dialog">
        <h2>${esc(title)}</h2>
        <p class="muted">${esc(text)}</p>
        <div class="row"><button type="button" class="btn ghost small" data-x>Отмена</button>
        <button class="btn small${danger ? ' danger' : ''}">${esc(ok)}</button></div>
      </form>`);
    let result = false;
    d.querySelector('form').onsubmit = () => { result = true; };
    d.querySelector('[data-x]').onclick = () => d.close();
    d.addEventListener('close', () => resolve(result));
  });
}

// ── выбор папки Google Диска (куда переместить). listFolders(id) → [{id, name}] ──
export function pickFolder({ title, listFolders, createFolder, exclude = [], ok = 'Переместить сюда' }) {
  return new Promise((resolve) => {
    const d = dialog('org-picker', `
      <h2>${esc(title)}</h2>
      <nav class="org-crumbs"></nav>
      <div class="org-folders"></div>
      <div class="row">
        <button type="button" class="btn ghost small" data-new>+ Новая папка</button>
        <span style="flex:1"></span>
        <button type="button" class="btn ghost small" data-x>Отмена</button>
        <button type="button" class="btn small" data-ok></button>
      </div>`);
    const stack = [{ id: 'root', name: 'Мой диск' }];
    const box = d.querySelector('.org-folders');
    const okBtn = d.querySelector('[data-ok]');
    let result = null;
    const here = () => stack[stack.length - 1];
    async function show() {
      const crumbs = d.querySelector('.org-crumbs');
      crumbs.replaceChildren();
      stack.forEach((f, i) => {
        if (i) crumbs.append(Object.assign(document.createElement('span'), { textContent: '›' }));
        const b = Object.assign(document.createElement('button'), { type: 'button', textContent: f.name });
        b.onclick = () => { stack.length = i + 1; show(); };
        crumbs.append(b);
      });
      okBtn.textContent = ok + ' — «' + here().name + '»';
      okBtn.disabled = exclude.includes(here().id);
      box.innerHTML = '<p class="muted">Загрузка…</p>';
      let list;
      try { list = await listFolders(here().id); } catch (e) { box.innerHTML = `<p class="bad">${esc(e.message)}</p>`; return; }
      box.replaceChildren();
      if (!list.length) box.innerHTML = '<p class="muted">Вложенных папок нет</p>';
      for (const f of list) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'org-folder';
        b.disabled = exclude.includes(f.id);   // папку нельзя переместить саму в себя
        b.innerHTML = '<svg viewBox="0 0 24 24"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z"/></svg><span></span><i>›</i>';
        b.querySelector('span').textContent = f.name;
        b.onclick = () => { stack.push({ id: f.id, name: f.name }); show(); };
        box.append(b);
      }
    }
    d.querySelector('[data-new]').onclick = async () => {
      const name = await promptText({ title: 'Новая папка', value: '', ok: 'Создать', hint: 'В папке «' + here().name + '»' });
      if (!name) return;
      try { const f = await createFolder(here().id, name); stack.push({ id: f.id, name: f.name }); } catch (e) { alert(e.message); }
      show();
    };
    okBtn.onclick = () => { result = here(); d.close(); };
    d.querySelector('[data-x]').onclick = () => d.close();
    d.addEventListener('close', () => resolve(result));
    show();
  });
}

// ── теги видео: свободный ввод, Enter или запятая — добавить; подсказки из уже существующих тегов ──
export function editTags({ title, tags, allTags }) {
  return new Promise((resolve) => {
    const d = dialog('org-tags', `
      <form method="dialog">
        <h2>Теги</h2>
        <p class="muted org-sub"></p>
        <div class="org-chips"><input placeholder="Новый тег — Enter" autocomplete="off" list=""></div>
        <div class="org-suggest"></div>
        <p class="muted">Каждый тег — как отдельная папка во вкладке «Теги» (на сайте и в шлеме).</p>
        <div class="row"><button type="button" class="btn ghost small" data-x>Отмена</button><button class="btn small">Сохранить</button></div>
      </form>`);
    d.querySelector('.org-sub').textContent = title;
    const cur = [...tags];
    const chips = d.querySelector('.org-chips');
    const input = chips.querySelector('input');
    const sug = d.querySelector('.org-suggest');
    const has = (t) => cur.some((x) => x.toLowerCase() === t.toLowerCase());
    function add(t) {
      t = t.replace(/\s+/g, ' ').trim().slice(0, 60);
      if (t && !has(t)) cur.push(t);
      input.value = '';
      draw();
    }
    function draw() {
      chips.querySelectorAll('.chip').forEach((c) => c.remove());
      for (const t of cur) {
        const c = document.createElement('span');
        c.className = 'chip';
        c.innerHTML = '<span></span><button type="button" aria-label="Убрать тег">×</button>';
        c.querySelector('span').textContent = t;
        c.querySelector('button').onclick = () => { cur.splice(cur.indexOf(t), 1); draw(); };
        chips.insertBefore(c, input);
      }
      const q = input.value.trim().toLowerCase();
      sug.replaceChildren();
      allTags.filter((t) => !has(t) && (!q || t.toLowerCase().includes(q))).slice(0, 24).forEach((t) => {
        const b = Object.assign(document.createElement('button'), { type: 'button', className: 'chip ghost', textContent: '+ ' + t });
        b.onclick = () => { add(t); input.focus(); };
        sug.append(b);
      });
    }
    input.addEventListener('keydown', (e) => {
      if ((e.key === 'Enter' || e.key === ',') && input.value.trim()) { e.preventDefault(); add(input.value); }
      else if (e.key === 'Enter') { e.preventDefault(); d.querySelector('form').requestSubmit(); }
      else if (e.key === 'Backspace' && !input.value && cur.length) { cur.pop(); draw(); }
    });
    input.addEventListener('input', draw);
    chips.onclick = (e) => { if (e.target === chips) input.focus(); };
    let result = null;
    d.querySelector('form').onsubmit = () => { if (input.value.trim()) add(input.value); result = cur; };
    d.querySelector('[data-x]').onclick = () => d.close();
    d.addEventListener('close', () => resolve(result));
    draw();
    requestAnimationFrame(() => input.focus());
  });
}

// ── добавить в плейлист: выбор существующего или новый. → { id } | { create: name } | null ──
export function pickPlaylist({ title, playlists, containsId }) {
  return new Promise((resolve) => {
    const d = dialog('org-picker', `
      <h2>Добавить в плейлист</h2>
      <p class="muted org-sub"></p>
      <div class="org-folders"></div>
      <div class="row"><button type="button" class="btn ghost small" data-new>+ Новый плейлист</button>
      <span style="flex:1"></span><button type="button" class="btn ghost small" data-x>Отмена</button></div>`);
    d.querySelector('.org-sub').textContent = title;
    const box = d.querySelector('.org-folders');
    let result = null;
    if (!playlists.length) box.innerHTML = '<p class="muted">Плейлистов пока нет — создайте первый.</p>';
    for (const p of playlists) {
      const inside = p.items.some((x) => x.id === containsId);
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'org-folder';
      b.disabled = inside;
      b.innerHTML = '<svg viewBox="0 0 24 24"><path d="M4 6h11M4 11h11M4 16h7"/><path d="m16 14 5 3-5 3Z"/></svg><span></span><i></i>';
      b.querySelector('span').textContent = p.name;
      b.querySelector('i').textContent = inside ? 'уже здесь' : p.items.length + ' видео';
      b.onclick = () => { result = { id: p.id }; d.close(); };
      box.append(b);
    }
    d.querySelector('[data-new]').onclick = async () => {
      const name = await promptText({ title: 'Новый плейлист', ok: 'Создать' });
      if (name) { result = { create: name }; d.close(); }
    };
    d.querySelector('[data-x]').onclick = () => d.close();
    d.addEventListener('close', () => resolve(result));
  });
}
