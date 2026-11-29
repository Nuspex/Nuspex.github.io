// LiquidoVR — загрузка файлов с компьютера в Google Диск через сайт.
// Файл идёт из браузера прямо в Google (resumable upload): ни на ПК-сервер, ни на сайт он не попадает.
// Большие видео загружаются кусками по 64 МБ; при обрыве связи загрузка продолжается с того же места.
// Справа внизу — плашка как в Google Диске: имя, размер, сколько загружено, сколько осталось по МБ и по времени.

const UPLOAD_URL = 'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&supportsAllDrives=true&fields=id,name,mimeType,size';
const CHUNK = 64 * 1024 * 1024;          // кратно 256 КБ — требование Google
const MAX_RETRY_WAIT = 60000;

const EXT_MIME = { mkv: 'video/x-matroska', mp4: 'video/mp4', m4v: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm', avi: 'video/x-msvideo', ts: 'video/mp2t' };

function fmtBytes(n) {
  if (!n && n !== 0) return '';
  if (n >= 1024 ** 3) return (n / 1024 ** 3).toFixed(n >= 10 * 1024 ** 3 ? 1 : 2).replace('.', ',') + ' ГБ';
  if (n >= 1024 ** 2) return Math.round(n / 1024 ** 2) + ' МБ';
  if (n >= 1024) return Math.round(n / 1024) + ' КБ';
  return n + ' Б';
}
function fmtLeft(sec) {
  if (!isFinite(sec) || sec < 0) return '';
  if (sec < 60) return Math.max(1, Math.round(sec)) + ' с';
  if (sec < 3600) return Math.round(sec / 60) + ' мин';
  const h = Math.floor(sec / 3600), m = Math.round((sec % 3600) / 60);
  return h + ' ч' + (m ? ' ' + m + ' мин' : '');
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class UploadError extends Error {
  constructor(msg, kind) { super(msg); this.kind = kind; }   // kind: 'auth' | 'perm' | 'gone' | 'net' | 'cancel' | 'fatal'
}

// ctx: { getToken(force), target() → {id, name} | null, canWrite() → bool, onUploaded(folderId), needWrite() }
export function initUploads(ctx) {
  const queue = [];       // { file, folder, state, sent, session, xhr, error, startedAt, samples }
  let running = false;

  // ── разметка плашки ──
  const box = document.createElement('section');
  box.id = 'uploads';
  box.hidden = true;
  box.setAttribute('aria-live', 'polite');
  box.innerHTML = `
    <header>
      <div><b id="upTitle"></b><span id="upSub"></span></div>
      <button class="icon-btn" id="upToggle" title="Свернуть" aria-label="Свернуть">
        <svg viewBox="0 0 24 24"><path d="m6 9 6 6 6-6"/></svg></button>
      <button class="icon-btn" id="upClose" title="Закрыть" aria-label="Закрыть">
        <svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6 6 18"/></svg></button>
    </header>
    <ol id="upList"></ol>`;
  document.body.append(box);
  const $ = (s) => box.querySelector(s);
  $('#upToggle').onclick = () => { box.classList.toggle('collapsed'); };
  $('#upClose').onclick = () => {
    if (queue.some((u) => u.state === 'uploading' || u.state === 'queued')) {
      if (!confirm('Отменить все незавершённые загрузки?')) return;
      for (const u of queue) cancel(u);
    }
    queue.length = 0;
    box.hidden = true;
    render();
  };

  // ── выбор файлов: кнопка и перетаскивание ──
  const input = document.createElement('input');
  input.type = 'file'; input.multiple = true; input.hidden = true;
  input.accept = 'video/*,image/*,.mkv,.mp4,.mov,.webm,.avi,.ts';
  input.addEventListener('change', () => { add([...input.files]); input.value = ''; });
  document.body.append(input);

  function pick() {
    if (!checkTarget()) return;
    input.click();
  }
  function checkTarget() {
    if (!ctx.canWrite()) { ctx.needWrite(); return false; }
    if (!ctx.target()) { alert('Откройте папку на «Моём диске», в которую загрузить файлы.'); return false; }
    return true;
  }

  const drop = document.createElement('div');
  drop.id = 'uploadDrop';
  drop.hidden = true;
  document.body.append(drop);
  let dragDepth = 0;
  const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes('Files');
  window.addEventListener('dragenter', (e) => {
    if (!hasFiles(e) || document.querySelector('#viewBrowser')?.hidden) return;
    dragDepth++;
    const t = ctx.target();
    drop.textContent = t ? `Отпустите, чтобы загрузить в «${t.name}»` : 'Откройте папку, чтобы загрузить в неё';
    drop.hidden = false;
  });
  window.addEventListener('dragleave', (e) => { if (hasFiles(e) && --dragDepth <= 0) { dragDepth = 0; drop.hidden = true; } });
  window.addEventListener('dragover', (e) => { if (hasFiles(e)) e.preventDefault(); });
  window.addEventListener('drop', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    dragDepth = 0; drop.hidden = true;
    if (document.querySelector('#viewBrowser')?.hidden || !checkTarget()) return;
    add([...e.dataTransfer.files]);
  });

  window.addEventListener('beforeunload', (e) => {
    if (queue.some((u) => u.state === 'uploading' || u.state === 'queued')) { e.preventDefault(); e.returnValue = ''; }
  });

  function add(files) {
    const folder = ctx.target();
    if (!folder || !files.length) return;
    for (const file of files) {
      queue.push({ file, folder, state: 'queued', sent: 0, session: null, xhr: null, error: '', samples: [] });
    }
    box.hidden = false;
    box.classList.remove('collapsed');
    render();
    pump();
  }

  async function pump() {
    if (running) return;
    running = true;
    try {
      for (;;) {
        const u = queue.find((x) => x.state === 'queued');
        if (!u) break;
        u.state = 'uploading';
        u.startedAt = performance.now();
        render();
        try {
          await uploadOne(u);
          u.state = 'done';
          ctx.onUploaded(u.folder.id);
        } catch (e) {
          if (e.kind === 'cancel') u.state = 'cancelled';
          else {
            u.state = 'error';
            u.error = e.message;
            if (e.kind === 'perm') ctx.needWrite();
          }
        }
        render();
      }
    } finally { running = false; }
  }

  function cancel(u) {
    if (u.state === 'queued') u.state = 'cancelled';
    else if (u.state === 'uploading') { u.cancelled = true; u.xhr?.abort(); }
    // сессию загрузки у Google отменяем, чтобы недогруженный файл не остался «висеть»
    if (u.session) fetch(u.session, { method: 'DELETE' }).catch(() => {});
    render();
  }

  // ── протокол Google resumable upload ──
  async function startSession(u) {
    const f = u.file;
    const ext = (f.name.split('.').pop() || '').toLowerCase();
    const type = f.type || EXT_MIME[ext] || 'application/octet-stream';
    for (let attempt = 0; ; attempt++) {
      const token = await ctx.getToken(attempt > 0);
      let r;
      try {
        r = await fetch(UPLOAD_URL, {
          method: 'POST',
          headers: {
            Authorization: 'Bearer ' + token,
            'Content-Type': 'application/json; charset=UTF-8',
            'X-Upload-Content-Type': type,
            'X-Upload-Content-Length': String(f.size),
          },
          body: JSON.stringify({ name: f.name, parents: [u.folder.id] }),
        });
      } catch {
        if (u.cancelled) throw new UploadError('Отменено', 'cancel');
        await sleep(Math.min(2000 * 2 ** attempt, MAX_RETRY_WAIT));
        continue;
      }
      if (r.ok && r.headers.get('Location')) return r.headers.get('Location');
      if (r.status === 401 && attempt < 2) continue;
      const msg = await googleError(r);
      if (r.status === 403 && /insufficient|scope|permission/i.test(msg)) {
        throw new UploadError('Нет права на запись в Google Диск — войдите заново на ПК (страница /setup).', 'perm');
      }
      if (r.status >= 500 && attempt < 6) { await sleep(Math.min(2000 * 2 ** attempt, MAX_RETRY_WAIT)); continue; }
      throw new UploadError('Google Диск: ' + msg, 'fatal');
    }
  }

  async function googleError(r) {
    let m = 'HTTP ' + r.status;
    try { const j = await r.json(); m = j.error?.message || m; } catch { /* ignore */ }
    return m;
  }

  // один PUT: кусок файла [from, to) или запрос статуса (body=null). Ответ: {status, range, body}
  function put(u, token, from, to) {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      u.xhr = xhr;
      xhr.open('PUT', u.session);
      xhr.setRequestHeader('Authorization', 'Bearer ' + token);
      const size = u.file.size;
      if (to == null) xhr.setRequestHeader('Content-Range', 'bytes */' + size);
      else xhr.setRequestHeader('Content-Range', `bytes ${from}-${to - 1}/${size}`);
      if (to != null) {
        xhr.upload.onprogress = (e) => { u.sent = from + e.loaded; sample(u); renderSoon(); };
      }
      xhr.onload = () => resolve({ status: xhr.status, range: xhr.getResponseHeader('Range'), body: xhr.responseText });
      xhr.onerror = () => reject(new UploadError('Нет связи с Google', 'net'));
      xhr.onabort = () => reject(new UploadError('Отменено', 'cancel'));
      xhr.send(to == null ? null : u.file.slice(from, to));
    });
  }

  // сколько байт Google уже принял (по заголовку Range: bytes=0-N)
  const acceptedFrom = (range, fallback) => {
    const m = /bytes=\d+-(\d+)/.exec(range || '');
    return m ? Number(m[1]) + 1 : fallback;
  };

  async function uploadOne(u) {
    const size = u.file.size;
    u.session = await startSession(u);
    let offset = 0, fails = 0;
    while (true) {
      if (u.cancelled) throw new UploadError('Отменено', 'cancel');
      const to = Math.min(offset + CHUNK, size);
      let res;
      try {
        const token = await ctx.getToken(false);
        res = size === 0 ? await put(u, token, 0, null) : await put(u, token, offset, to);   // пустой файл: только «завершить»
      } catch (e) {
        if (e.kind === 'cancel' || u.cancelled) throw new UploadError('Отменено', 'cancel');
        res = null;   // обрыв связи — ниже узнаём у Google, сколько он успел принять
      }
      if (res && (res.status === 200 || res.status === 201)) { u.sent = size; return JSON.parse(res.body || '{}'); }
      if (res && res.status === 308) { offset = acceptedFrom(res.range, to); u.sent = offset; fails = 0; continue; }
      if (res && (res.status === 404 || res.status === 410)) {   // сессия истекла (≈ неделя) — начинаем файл заново
        u.session = await startSession(u); offset = 0; u.sent = 0; continue;
      }
      if (res && res.status === 401) { await ctx.getToken(true); continue; }
      if (res && res.status === 403) {
        let msg = res.body;
        try { msg = JSON.parse(res.body).error?.message || msg; } catch { /* ignore */ }
        throw new UploadError('Google Диск: ' + (msg || '403'), /quota|storage/i.test(msg) ? 'fatal' : 'perm');
      }
      // сеть или 5xx: ждём и спрашиваем у Google, с какого байта продолжать
      fails++;
      u.waiting = true; render();
      await sleep(Math.min(1000 * 2 ** Math.min(fails, 6), MAX_RETRY_WAIT));
      u.waiting = false;
      try {
        const token = await ctx.getToken(false);
        const st = await put(u, token, 0, null);
        if (st.status === 200 || st.status === 201) { u.sent = size; return JSON.parse(st.body || '{}'); }
        if (st.status === 308) offset = acceptedFrom(st.range, 0);
        else if (st.status === 404 || st.status === 410) { u.session = await startSession(u); offset = 0; }
        u.sent = offset;
      } catch (e) {
        if (e.kind === 'cancel' || u.cancelled) throw new UploadError('Отменено', 'cancel');
        // всё ещё нет связи — следующая попытка через увеличенную паузу
      }
      if (fails > 40) throw new UploadError('Связь с Google так и не восстановилась', 'net');
    }
  }

  // скорость — по последним ~8 секундам
  function sample(u) {
    const t = performance.now();
    u.samples.push([t, u.sent]);
    while (u.samples.length > 2 && t - u.samples[0][0] > 8000) u.samples.shift();
  }
  function speed(u) {
    const s = u.samples;
    if (s.length < 2) return 0;
    const [t0, b0] = s[0], [t1, b1] = s[s.length - 1];
    return t1 > t0 ? ((b1 - b0) * 1000) / (t1 - t0) : 0;
  }

  // ── отрисовка ──
  let raf = 0;
  function renderSoon() { if (!raf) raf = requestAnimationFrame(() => { raf = 0; render(); }); }

  const ICON = {
    done: '<svg viewBox="0 0 24 24"><path d="m5 12 5 5 9-10"/></svg>',
    error: '<svg viewBox="0 0 24 24"><path d="M12 8v5M12 16.5v.5"/><circle cx="12" cy="12" r="9"/></svg>',
    cancel: '<svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6 6 18"/></svg>',
    retry: '<svg viewBox="0 0 24 24"><path d="M20 12a8 8 0 1 1-2.3-5.6"/><path d="M20 4v5h-5"/></svg>',
  };

  function render() {
    const list = $('#upList');
    const active = queue.filter((u) => u.state === 'uploading' || u.state === 'queued');
    const done = queue.filter((u) => u.state === 'done').length;
    const cur = queue.find((u) => u.state === 'uploading');
    const leftBytes = active.reduce((a, u) => a + (u.file.size - u.sent), 0);
    const sp = cur ? speed(cur) : 0;
    if (active.length) {
      $('#upTitle').textContent = `Загрузка ${done + 1} из ${done + active.length}`;
      $('#upSub').textContent = ` · осталось ${fmtBytes(leftBytes)}` + (sp > 0 ? `, ~${fmtLeft(leftBytes / sp)}` : '');
    } else {
      const errs = queue.filter((u) => u.state === 'error').length;
      $('#upTitle').textContent = errs ? `Загружено ${done}, ошибок: ${errs}` : `Загружено файлов: ${done}`;
      $('#upSub').textContent = '';
    }
    box.classList.toggle('busy', active.length > 0);

    // строки: переиспользуем элементы, чтобы не мигало при обновлении прогресса
    const want = new Set(queue);
    for (const li of [...list.children]) if (!want.has(li._u)) li.remove();
    queue.forEach((u, i) => {
      let li = [...list.children].find((x) => x._u === u);
      if (!li) {
        li = document.createElement('li');
        li._u = u;
        li.innerHTML = `<div class="up-row"><span class="up-name"></span><button class="icon-btn up-act"></button></div>
          <div class="up-bar"><i></i></div><div class="up-meta"></div>`;
        li.querySelector('.up-name').textContent = u.file.name;
        li.querySelector('.up-name').title = u.file.name;
        li.querySelector('.up-act').onclick = () => {
          if (u.state === 'error' || u.state === 'cancelled') {
            Object.assign(u, { state: 'queued', sent: 0, session: null, error: '', cancelled: false, samples: [] });
            render(); pump();
          } else if (u.state === 'uploading' || u.state === 'queued') cancel(u);
        };
      }
      if (list.children[i] !== li) list.insertBefore(li, list.children[i] || null);
      const pct = u.file.size ? (u.sent / u.file.size) * 100 : (u.state === 'done' ? 100 : 0);
      li.className = 'up-' + u.state;
      li.querySelector('.up-bar i').style.width = pct.toFixed(1) + '%';
      const act = li.querySelector('.up-act');
      const actKind = u.state === 'done' ? 'done' : (u.state === 'error' || u.state === 'cancelled') ? 'retry' : 'cancel';
      if (act.dataset.k !== actKind) {
        act.dataset.k = actKind;
        act.innerHTML = actKind === 'done' ? ICON.done : actKind === 'retry' ? ICON.retry : ICON.cancel;
        act.title = actKind === 'done' ? 'Загружено' : actKind === 'retry' ? 'Повторить' : 'Отменить';
        act.disabled = actKind === 'done';
      }
      let meta;
      const total = fmtBytes(u.file.size);
      if (u.state === 'uploading') {
        const s = speed(u);
        const left = u.file.size - u.sent;
        meta = `${fmtBytes(u.sent)} из ${total} · осталось ${fmtBytes(left)}` +
          (u.waiting ? ' · нет связи, повторяю…' : s > 0 ? ` · ${fmtBytes(s)}/с · ~${fmtLeft(left / s)}` : '');
      } else if (u.state === 'queued') meta = `${total} · в очереди`;
      else if (u.state === 'done') meta = `${total} · загружено в «${u.folder.name}»`;
      else if (u.state === 'cancelled') meta = `${total} · отменено`;
      else meta = u.error || 'Ошибка';
      const m = li.querySelector('.up-meta');
      if (m.textContent !== meta) m.textContent = meta;
    });
  }

  return { pick, add };
}
