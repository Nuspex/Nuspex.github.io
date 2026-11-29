// LiquidoVR — диагностика воспроизведения (только для отладки, в обычном режиме не загружается).
// Включение: открыть плеер с ?diag (или ?diag=probe — плюс поиск чёрных блоков в кадре,
// ?diag=gate — плюс экспериментальная двойная видеотекстура). Выключение: ?diag=0.
// Флаг хранится в localStorage, поэтому в приложении LiquidoVR он сохраняется между запусками.
//
// Что пишется в лог (кольцевой буфер в памяти + console):
//  * окружение: браузер, WebGL-рендерер, MAX_TEXTURE_SIZE, поддержка XR-слоёв, память;
//  * MediaCapabilities.decodingInfo для текущего видео (supported / smooth / powerEfficient ≈ аппаратный декодер);
//  * события <video> (waiting, stalled, seeking, error…) с буфером, readyState и networkState;
//  * requestVideoFrameCallback: пропуски кадров (presentedFrames), задержка обработки, скачки mediaTime;
//  * getVideoPlaybackQuality(): dropped / corrupted кадры (раз в секунду, приращения);
//  * кадры рендера (XR rAF): средний и максимальный интервал, «рывки»;
//  * режим вывода: XR-слой (видео рисует компоновщик шлема) или WebGL-текстура;
//  * Service Worker: каждый HTTP-запрос к Google (диапазон, статус, Content-Range, сколько байт пришло, обрывы);
//  * ?diag=probe: кадр уменьшается до 128×64 и сравнивается с предыдущим — внезапно потемневшие клетки
//    (локальные чёрные блоки) пишутся как событие black-blocks с координатами.
// Просмотр: в DevTools (chrome://inspect на ПК, шлем по USB) — __liquidoDiag.summary(), __liquidoDiag.dump(),
// __liquidoDiag.download() — сохранить лог в файл. В 2D-интерфейсе появляются кнопки «Лог» и «Локальный файл».

const MAX_ENTRIES = 6000;

export function startDiag(h) {
  const { video } = h;
  const opts = String(h.flag || '1').split(',');
  const t0 = performance.now();
  const entries = [];
  const counters = { swReq: 0, swErr: 0, swShort: 0, swMismatch: 0, waiting: 0, stalled: 0, freezes: 0, blackEvents: 0, skipped: 0 };

  const ms = () => Math.round(performance.now() - t0);
  function log(kind, data = {}, level = 'info') {
    const e = { t: ms(), kind, ...data };
    entries.push(e);
    if (entries.length > MAX_ENTRIES) entries.splice(0, entries.length - MAX_ENTRIES);
    if (level !== 'quiet') (console[level] || console.info)('[diag]', kind, data);
    return e;
  }

  const r2 = (v) => (typeof v === 'number' && isFinite(v) ? Math.round(v * 100) / 100 : v);
  function bufferedAhead() {
    const t = video.currentTime;
    for (let i = 0; i < video.buffered.length; i++) {
      if (video.buffered.start(i) <= t + 0.3 && video.buffered.end(i) > t) return video.buffered.end(i) - t;
    }
    return 0;
  }
  function ranges() {
    const out = [];
    for (let i = 0; i < video.buffered.length; i++) out.push([r2(video.buffered.start(i)), r2(video.buffered.end(i))]);
    return out;
  }
  const vstate = () => ({
    ct: r2(video.currentTime), rs: video.readyState, ns: video.networkState, paused: video.paused,
    ahead: r2(bufferedAhead()), mode: h.mode,
  });

  // ── окружение ──
  function environment() {
    const env = {
      ua: navigator.userAgent, app: h.isApp, cores: navigator.hardwareConcurrency, deviceMemory: navigator.deviceMemory,
      xr: !!navigator.xr, XRMediaBinding: typeof XRMediaBinding !== 'undefined', rvfc: 'requestVideoFrameCallback' in video,
      dpr: devicePixelRatio,
    };
    try {
      const gl = h.renderer?.getContext?.() || document.createElement('canvas').getContext('webgl2');
      const dbg = gl.getExtension('WEBGL_debug_renderer_info');
      env.glRenderer = dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER);
      env.glVendor = dbg ? gl.getParameter(dbg.UNMASKED_VENDOR_WEBGL) : gl.getParameter(gl.VENDOR);
      env.maxTexture = gl.getParameter(gl.MAX_TEXTURE_SIZE);
    } catch (e) { env.glError = String(e); }
    for (const c of ['hvc1.1.6.L183.B0', 'hvc1.2.4.L183.B0', 'hev1.1.6.L186.B0', 'avc1.640033', 'av01.0.16M.08']) {
      env['canPlay ' + c] = video.canPlayType(`video/mp4; codecs="${c}"`);
    }
    log('env', env);
  }

  // ── MediaCapabilities: поддержка именно этого видео и «аппаратность» (powerEfficient) ──
  async function capabilities() {
    if (!navigator.mediaCapabilities || !video.videoWidth) return;
    const cur = h.current || {};
    const bitrate = cur.size && isFinite(video.duration) && video.duration > 0
      ? Math.round((Number(cur.size) * 8) / video.duration) : 60e6;
    const res = { width: video.videoWidth, height: video.videoHeight, estBitrateMbps: r2(bitrate / 1e6) };
    const tries = [
      ['HEVC Main L6.1', 'video/mp4; codecs="hvc1.1.6.L183.B0"'],
      ['HEVC Main10 L6.1', 'video/mp4; codecs="hvc1.2.4.L183.B0"'],
      ['HEVC Main L6.2', 'video/mp4; codecs="hvc1.1.6.L186.B0"'],
      ['H.264 High L5.1', 'video/mp4; codecs="avc1.640033"'],
    ];
    for (const [name, contentType] of tries) {
      for (const framerate of [30, 60]) {
        try {
          const r = await navigator.mediaCapabilities.decodingInfo({
            type: 'file', video: { contentType, width: video.videoWidth, height: video.videoHeight, bitrate, framerate },
          });
          res[`${name} @${framerate}`] = `supported=${r.supported} smooth=${r.smooth} powerEfficient=${r.powerEfficient}`;
        } catch (e) { res[`${name} @${framerate}`] = 'error ' + e.message; }
      }
    }
    log('media-capabilities', res);
  }

  // ── события <video> ──
  const EVENTS = ['loadstart', 'loadedmetadata', 'loadeddata', 'canplay', 'canplaythrough', 'playing', 'waiting', 'stalled',
    'suspend', 'seeking', 'seeked', 'pause', 'play', 'ended', 'emptied', 'abort', 'resize', 'ratechange'];
  for (const ev of EVENTS) {
    video.addEventListener(ev, () => {
      if (ev === 'waiting') counters.waiting++;
      if (ev === 'stalled') counters.stalled++;
      const extra = ev === 'loadedmetadata' || ev === 'resize'
        ? { w: video.videoWidth, h: video.videoHeight, dur: r2(video.duration), src: String(video.currentSrc).slice(0, 80) } : {};
      if (ev === 'waiting' || ev === 'stalled' || ev === 'seeking') extra.ranges = ranges();
      log('video:' + ev, { ...vstate(), ...extra }, ev === 'suspend' || ev === 'canplaythrough' ? 'quiet' : 'info');
      if (ev === 'loadedmetadata') setTimeout(capabilities, 0);
    });
  }
  video.addEventListener('error', () => {
    log('video:error', { ...vstate(), code: video.error?.code, message: video.error?.message }, 'error');
  });

  // ── кадры видео: requestVideoFrameCallback ──
  const fr = { last: null, presented: 0, skipped: 0, maxProc: 0, sumProc: 0, n: 0, lastChange: performance.now(), backwards: 0 };
  if ('requestVideoFrameCallback' in video) {
    const onFrame = (nowTs, md) => {
      if (fr.last) {
        const gap = md.presentedFrames - fr.last.presentedFrames - 1;
        if (gap > 0) { fr.skipped += gap; counters.skipped += gap; }
        if (md.mediaTime < fr.last.mediaTime - 0.001 && !video.seeking) fr.backwards++;
        if (md.width !== fr.last.width || md.height !== fr.last.height) {
          log('frame-size', { w: md.width, h: md.height, was: [fr.last.width, fr.last.height] });
        }
      }
      fr.presented++;
      if (typeof md.processingDuration === 'number') {
        fr.sumProc += md.processingDuration; fr.n++;
        fr.maxProc = Math.max(fr.maxProc, md.processingDuration);
      }
      fr.last = { presentedFrames: md.presentedFrames, mediaTime: md.mediaTime, width: md.width, height: md.height };
      fr.lastChange = performance.now();
      if (opts.includes('probe')) probeFrame(md);
      video.requestVideoFrameCallback(onFrame);
    };
    video.requestVideoFrameCallback(onFrame);
  }

  // ── кадры рендера (XR rAF или обычный rAF) — вызывается из renderFrame ──
  const rf = { prev: 0, n: 0, sum: 0, max: 0, janks: 0 };
  function frame() {
    const t = performance.now();
    if (rf.prev) {
      const dt = t - rf.prev;
      rf.n++; rf.sum += dt; rf.max = Math.max(rf.max, dt);
      if (rf.n > 5 && dt > 2 * (rf.sum / rf.n)) rf.janks++;
    }
    rf.prev = t;
  }

  // ── ?diag=probe: локальные чёрные блоки в кадре (копия кадра через 2D-canvas — отдельный путь от WebGL/XR) ──
  // Если блоки видны в шлеме, но probe их не ловит — повреждение на этапе вывода (текстура / компоновщик).
  // Если probe ловит — кадр испорчен уже на выходе декодера (или в данных из сети).
  const PW = 128, PH = 64;
  const probe = { canvas: null, ctx: null, prev: null, lastT: 0, samples: 0 };
  function probeFrame(md) {
    const t = performance.now();
    if (t - probe.lastT < 100) return;           // не чаще 10 раз в секунду
    probe.lastT = t;
    if (!probe.canvas) {
      probe.canvas = new OffscreenCanvas(PW, PH);
      probe.ctx = probe.canvas.getContext('2d', { willReadFrequently: true });
    }
    let px;
    try {
      probe.ctx.drawImage(video, 0, 0, PW, PH);
      px = probe.ctx.getImageData(0, 0, PW, PH).data;
    } catch (e) { log('probe-error', { e: String(e) }, 'warn'); opts.splice(opts.indexOf('probe'), 1); return; }
    probe.samples++;
    const lum = new Float32Array(PW * PH);
    for (let i = 0, j = 0; j < lum.length; i += 4, j++) lum[j] = 0.2126 * px[i] + 0.7152 * px[i + 1] + 0.0722 * px[i + 2];
    const prev = probe.prev;
    probe.prev = lum;
    if (!prev || video.seeking) return;
    const dark = [];
    let changed = 0;
    for (let j = 0; j < lum.length; j++) {
      if (Math.abs(lum[j] - prev[j]) > 40) changed++;
      if (lum[j] < 4 && prev[j] > 30) dark.push(j);
    }
    // смена сцены меняет почти весь кадр — это не артефакт; блок — это немного клеток при спокойном кадре
    if (dark.length >= 2 && dark.length < lum.length * 0.15 && changed < lum.length * 0.35) {
      counters.blackEvents++;
      let x0 = PW, y0 = PH, x1 = 0, y1 = 0;
      for (const j of dark) { const x = j % PW, y = (j / PW) | 0; x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y); }
      log('black-blocks', {
        cells: dark.length, box: [x0, y0, x1, y1], frac: r2(dark.length / lum.length), mediaTime: r2(md.mediaTime),
        presented: md.presentedFrames, ...vstate(),
      }, 'warn');
    }
  }

  // ── Service Worker: запросы к Google ──
  navigator.serviceWorker?.addEventListener('message', (e) => {
    const d = e.data || {};
    if (d.type !== 'diag-sw') return;
    if (d.ev === 'resp') { counters.swReq++; if (d.mismatch) counters.swMismatch++; }
    if (d.ev === 'error' || d.ev === 'fetch-error' || (d.status && d.status >= 400)) counters.swErr++;
    if (d.ev === 'end' && d.expected && d.bytes < d.expected) counters.swShort++;
    const warn = d.mismatch || d.ev === 'error' || d.ev === 'fetch-error' || (d.ev === 'end' && d.expected && d.bytes < d.expected);
    log('sw:' + d.ev, { ...d, type: undefined }, warn ? 'warn' : 'info');
  });

  // ── раз в секунду: сводка ──
  let q0 = video.getVideoPlaybackQuality?.() || null;
  const tick = setInterval(() => {
    const q = video.getVideoPlaybackQuality?.();
    const s = { ...vstate() };
    if (q) {
      s.dropped = q.droppedVideoFrames - (q0?.droppedVideoFrames || 0);
      s.corrupted = (q.corruptedVideoFrames || 0) - (q0?.corruptedVideoFrames || 0);
      s.total = q.totalVideoFrames;
      s.totalDropped = q.droppedVideoFrames;
      q0 = q;
    }
    s.vfps = fr.presented; s.skipped = fr.skipped; s.backwards = fr.backwards;
    s.procAvgMs = fr.n ? r2((fr.sumProc / fr.n) * 1000) : null;
    s.procMaxMs = fr.n ? r2(fr.maxProc * 1000) : null;
    s.rfps = rf.n; s.rAvgMs = rf.n ? r2(rf.sum / rf.n) : null; s.rMaxMs = r2(rf.max); s.janks = rf.janks;
    if (performance.memory) s.heapMB = Math.round(performance.memory.usedJSHeapSize / 1048576);
    const info = h.renderer?.info;
    if (info) { s.textures = info.memory.textures; s.geometries = info.memory.geometries; s.calls = info.render.calls; }
    if (h.gate) s.gate = h.gate;
    s.layer = h.layerInfo;
    // замирание: видео идёт, а новых кадров нет
    s.hidden = document.hidden;   // скрытая вкладка/окно: браузер сам урезает кадры — это не ошибка плеера
    if (!document.hidden && !video.paused && !video.seeking && video.readyState >= 2 && performance.now() - fr.lastChange > 700) {
      counters.freezes++;
      log('freeze', { sinceFrameMs: Math.round(performance.now() - fr.lastChange), ...vstate() }, 'warn');
    }
    Object.assign(fr, { presented: 0, skipped: 0, maxProc: 0, sumProc: 0, n: 0, backwards: 0 });
    Object.assign(rf, { n: 0, sum: 0, max: 0, janks: 0 });
    if (!video.paused || s.dropped || s.corrupted) log('tick', s, 'quiet');
    if (!document.hidden && (s.dropped > 0 || s.corrupted > 0 || s.skipped > 3)) log('frames-lost', s, 'warn');
  }, 1000);

  let lastMode = null;
  const modeWatch = setInterval(() => {
    const m = h.mode;
    if (m !== lastMode) { log('mode', { mode: m, was: lastMode, layer: h.layerInfo, retries: h.layerRetries }); lastMode = m; }
  }, 250);

  // ── экспорт ──
  function summary() {
    const ticks = entries.filter((e) => e.kind === 'tick');
    const sum = (k) => ticks.reduce((a, e) => a + (Number(e[k]) || 0), 0);
    return {
      seconds: ticks.length, ...counters, droppedFrames: sum('dropped'), corruptedFrames: sum('corrupted'),
      janks: sum('janks'), modes: [...new Set(entries.filter((e) => e.kind === 'mode').map((e) => e.mode))],
      capabilities: entries.filter((e) => e.kind === 'media-capabilities').pop() || null,
    };
  }
  function dump() {
    return [JSON.stringify({ summary: summary() }), ...entries.map((e) => JSON.stringify(e))].join('\n');
  }
  function download() {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([dump()], { type: 'application/x-ndjson' }));
    a.download = 'liquidovr-diag-' + new Date().toISOString().replace(/[:.]/g, '-') + '.jsonl';
    document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 10000);
  }

  // ── кнопки в 2D-интерфейсе: лог и локальный файл (тот же плеер без сети и Service Worker) ──
  function addButtons() {
    const bar = document.querySelector('#btnFull')?.parentElement;
    if (!bar) return;
    const mk = (label, title, fn) => {
      const b = document.createElement('button');
      b.className = 'btn ghost small'; b.textContent = label; b.title = title;
      b.addEventListener('click', fn);
      bar.append(b);
    };
    const input = document.createElement('input');
    input.type = 'file'; input.accept = 'video/*,.mkv,.mp4,.webm'; input.hidden = true;
    input.addEventListener('change', () => {
      const f = input.files?.[0];
      if (!f) return;
      log('local-file', { name: f.name, sizeMB: Math.round(f.size / 1048576), type: f.type });
      h.playLocal(f);
      input.value = '';
    });
    document.body.append(input);
    mk('Локальный файл', 'Диагностика: открыть видео с устройства (без Google Диска)', () => input.click());
    mk('Лог', 'Диагностика: сохранить лог воспроизведения', download);
  }

  document.addEventListener('visibilitychange', () => log('visibility', { hidden: document.hidden }));
  environment();
  addButtons();
  log('diag-start', { opts });
  return {
    log, frame, summary, dump, download, entries,
    stop() { clearInterval(tick); clearInterval(modeWatch); },
  };
}
