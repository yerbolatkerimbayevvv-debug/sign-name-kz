// Страница распознавания: камера -> YOLOv5 (ONNX, прямо в браузере) -> буква -> имя.
(function () {
  'use strict';

  var C = window.SignCore;
  var META = window.SIGN_META;
  var S = META.imgsz;
  var LETTERS = META.letters.map(function (l) { return l.ru; });
  var ORT_DIST = 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.18.0/dist/';
  var MODEL_URL = 'model/best.onnx';
  var MAX_NAME = 20;

  function $(id) { return document.getElementById(id); }
  var video = $('cam');
  var view = $('view');
  var vctx = view.getContext('2d');
  var prep = document.createElement('canvas');
  prep.width = prep.height = S;
  var pctx = prep.getContext('2d', { willReadFrequently: true });
  var inputBuf = new Float32Array(3 * S * S);

  var state = {
    session: null,
    camOn: false,
    det: null,      // последняя рамка в координатах кадра
    detAt: 0,
    name: [],
    done: false,
    conf: 0.5,
    ms: 0,          // сглаженное время распознавания одного кадра
    failed: false,
    model: 'loading', // loading | ready | missing | error
    camError: false,
    camStarting: false
  };
  var acc = C.createAccumulator({ holdMs: 700 });

  // ---------- ссылки на репозиторий (на GitHub Pages вычисляются из адреса) ----------
  var repo = (function () {
    var m = /^([^.]+)\.github\.io$/.exec(location.hostname);
    var seg = location.pathname.split('/').filter(Boolean)[0];
    if (!m || !seg) return null;
    return {
      url: 'https://github.com/' + m[1] + '/' + seg,
      colab: 'https://colab.research.google.com/github/' + m[1] + '/' + seg + '/blob/main/training/train_colab.ipynb'
    };
  })();
  if (repo) $('repoLink').href = repo.url;

  // ---------- интерфейс ----------
  function setStatus(kind, text) {
    var el = $('status');
    el.dataset.kind = kind;
    el.textContent = text;
  }

  function showStage(html) {
    var el = $('stageMsg');
    el.innerHTML = html;
    el.hidden = false;
  }
  function hideStage() { $('stageMsg').hidden = true; }

  function renderName(justAdded) {
    var line = $('nameLine');
    line.textContent = '';
    state.name.forEach(function (ch, i) {
      var s = document.createElement('span');
      s.className = 'slot' + (justAdded && i === state.name.length - 1 ? ' new' : '');
      s.textContent = ch;
      line.appendChild(s);
    });
    if (!state.done && state.name.length < MAX_NAME) {
      var next = document.createElement('span');
      next.className = 'slot next';
      next.textContent = 'О';
      next.setAttribute('aria-hidden', 'true');
      line.appendChild(next);
    }
    if (!state.name.length) {
      var note = document.createElement('span');
      note.className = 'name-empty';
      note.textContent = 'Здесь появится имя';
      line.appendChild(note);
    }
    $('btnBack').disabled = state.done || !state.name.length;
    $('btnClear').disabled = !state.name.length;
    $('btnDone').disabled = !state.done && !state.name.length;
  }

  function showGlyph(letter, progress, locked) {
    var g = $('glyph');
    g.textContent = letter || '?';
    g.dataset.empty = letter ? 'false' : 'true';
    g.dataset.locked = locked ? 'true' : 'false';
    g.style.setProperty('--p', String(progress));
    var hint;
    if (state.done) hint = 'Имя готово. Нажмите «Начать заново», чтобы набрать другое';
    else if (!letter) hint = 'Покажите букву рукой';
    else if (locked) hint = 'Буква «' + letter + '» добавлена. Покажите следующую';
    else hint = 'Вижу «' + letter + '». Держите жест';
    if ($('hint').textContent !== hint) $('hint').textContent = hint;
  }

  function addLetter(ch) {
    if (state.done || state.name.length >= MAX_NAME) return;
    state.name.push(ch);
    renderName(true);
  }

  $('btnBack').addEventListener('click', function () {
    if (state.done) return;
    state.name.pop();
    renderName(false);
  });
  $('btnClear').addEventListener('click', resetName);
  $('btnDone').addEventListener('click', function () {
    if (state.done) { resetName(); return; }
    if (!state.name.length) return;
    state.done = true;
    $('btnDone').textContent = 'Начать заново';
    var r = $('result');
    r.textContent = 'Имя распознано: ';
    var b = document.createElement('b');
    b.textContent = C.formatName(state.name);
    r.appendChild(b);
    r.hidden = false;
    renderName(false);
    showGlyph(null, 0, false);
  });

  function resetName() {
    state.name = [];
    state.done = false;
    acc.reset();
    $('btnDone').textContent = 'Готово';
    $('result').hidden = true;
    renderName(false);
    showGlyph(null, 0, false);
  }

  document.addEventListener('keydown', function (e) {
    if (e.target && /^(INPUT|TEXTAREA|SELECT|BUTTON|SUMMARY)$/.test(e.target.tagName)) return;
    if (e.key === 'Backspace') { e.preventDefault(); $('btnBack').click(); }
    else if (e.key === 'Enter') { e.preventDefault(); $('btnDone').click(); }
  });

  $('hold').addEventListener('input', function () {
    var ms = Number(this.value);
    acc.setHold(ms);
    $('holdOut').textContent = (ms / 1000).toFixed(2).replace(/0$/, '').replace('.', ',') + ' с';
  });
  $('conf').addEventListener('input', function () {
    state.conf = Number(this.value) / 100;
    $('confOut').textContent = this.value + '%';
  });
  $('modelFile').addEventListener('change', function () {
    if (this.files && this.files[0]) loadModelFile(this.files[0]);
  });
  // Кнопки внутри сообщений поверх камеры
  $('stageMsg').addEventListener('click', function (e) {
    var act = e.target && e.target.dataset ? e.target.dataset.act : null;
    if (act === 'camera') startCamera();
    if (act === 'pick') $('modelFile').click();
  });

  // ---------- модель ----------
  function noModelMessage() {
    var colab = repo
      ? '<a href="' + repo.colab + '" target="_blank" rel="noopener">Обучите YOLOv5 в Colab</a>'
      : 'Обучите YOLOv5 в Colab (ноутбук training/train_colab.ipynb)';
    showStage(
      '<h2>Модель ещё не обучена</h2>' +
      '<ol>' +
      '<li><a href="collect.html">Запишите жесты</a> — около минуты на букву.</li>' +
      '<li>' + colab + ' — около 20 минут.</li>' +
      '<li>Положите файл best.onnx в папку model репозитория.</li>' +
      '</ol>' +
      '<p>Файл уже есть на этом компьютере?</p>' +
      '<button type="button" class="primary" data-act="pick">Выбрать best.onnx</button>'
    );
    state.model = 'missing';
    setStatus('err', 'Нет файла модели');
  }

  async function createSession(buffer) {
    if (!window.ort) throw new Error('ort');
    ort.env.wasm.wasmPaths = ORT_DIST;
    ort.env.wasm.numThreads = 1;
    var session = await ort.InferenceSession.create(new Uint8Array(buffer), {
      executionProviders: ['wasm'],
      graphOptimizationLevel: 'all'
    });
    // Пробный прогон: прогревает модель и проверяет, что она подходит странице.
    var feeds = {};
    feeds[session.inputNames[0]] = new ort.Tensor('float32', new Float32Array(3 * S * S), [1, 3, S, S]);
    var out = await session.run(feeds);
    var o = out[session.outputNames[0]];
    if (!o || o.dims.length !== 3 || o.dims[2] !== 5 + LETTERS.length) {
      throw new Error('shape');
    }
    return session;
  }

  function modelError(e) {
    console.error('Модель не загрузилась:', e);
    state.session = null;
    state.model = 'error';
    if (!window.ort) {
      setStatus('err', 'Не загрузилась библиотека распознавания');
      showStage('<h2>Не загрузилась библиотека распознавания</h2>' +
        '<p>Проверьте интернет и обновите страницу.</p>');
      return;
    }
    setStatus('err', 'Файл модели не подходит');
    showStage('<h2>Файл модели не подходит</h2>' +
      '<p>Нужна YOLOv5 в формате ONNX: размер входа ' + S + ', классов ' + LETTERS.length +
      ' (' + LETTERS.join(', ') + '). Такой файл выдаёт ноутбук обучения.</p>' +
      '<button type="button" class="primary" data-act="pick">Выбрать другой файл</button>');
  }

  async function useBuffer(buffer) {
    setStatus('wait', 'Готовлю модель…');
    try {
      state.session = await createSession(buffer);
      state.failed = false;
      state.model = 'ready';
      setStatus('ok', 'Модель готова');
      if (state.camError) cameraMessage(); else hideStage();
      if (!state.camOn && !state.camError) startCamera();
    } catch (e) {
      modelError(e);
    }
  }

  // Скачивает модель и показывает, сколько уже загружено: файл около 7 МБ.
  async function fetchModel(url) {
    var resp = await fetch(url, { cache: 'no-cache' });
    if (!resp.ok) return null;
    if (!resp.body || !resp.body.getReader) return await resp.arrayBuffer();
    var reader = resp.body.getReader();
    var chunks = [];
    var received = 0;
    for (;;) {
      var step = await reader.read();
      if (step.done) break;
      chunks.push(step.value);
      received += step.value.length;
      setStatus('wait', 'Загружаю модель: ' + (received / 1048576).toFixed(1).replace('.', ',') + ' МБ');
    }
    var out = new Uint8Array(received);
    var pos = 0;
    for (var i = 0; i < chunks.length; i++) { out.set(chunks[i], pos); pos += chunks[i].length; }
    return out.buffer;
  }

  async function loadModelFromSite() {
    if (!window.ort) { modelError(new Error('ort')); return; }
    var buffer = null;
    try {
      buffer = await fetchModel(MODEL_URL);
    } catch (e) {
      buffer = null; // страница открыта как файл или нет сети — предложим выбрать файл
    }
    if (!buffer) { noModelMessage(); return; }
    await useBuffer(buffer);
  }

  async function loadModelFile(file) {
    await useBuffer(await file.arrayBuffer());
  }

  // ---------- камера ----------
  async function startCamera() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      showStage('<h2>Камера недоступна</h2>' +
        '<p>Браузер даёт камеру только страницам по https или на localhost. Откройте страницу по ссылке GitHub Pages.</p>');
      return;
    }
    if (state.camStarting || state.camOn) return;
    state.camStarting = true;
    try {
      var stream = await navigator.mediaDevices.getUserMedia({
        video: { width: { ideal: 640 }, height: { ideal: 480 }, facingMode: 'user' },
        audio: false
      });
      video.srcObject = stream;
      await video.play();
      view.width = video.videoWidth || 640;
      view.height = video.videoHeight || 480;
      state.camOn = true;
      state.camError = false;
      if (state.model === 'loading' || state.model === 'ready') hideStage();
    } catch (e) {
      console.error('Камера:', e);
      state.camError = true;
      if (state.model === 'loading' || state.model === 'ready') cameraMessage();
    }
    state.camStarting = false;
  }

  function cameraMessage() {
    showStage('<h2>Нет доступа к камере</h2>' +
      '<p>Разрешите камеру для этой страницы (значок в адресной строке) и закройте программы, которые её занимают. ' +
      'Если страница открыта внутри другого приложения, откройте её в обычном браузере, например в Chrome.</p>' +
      '<button type="button" class="primary" data-act="camera">Включить камеру</button>');
  }

  // ---------- распознавание ----------
  async function inferOnce() {
    var lb = C.letterbox(video.videoWidth, video.videoHeight, S);
    pctx.fillStyle = '#727272'; // серые поля, как при обучении YOLOv5 (114,114,114)
    pctx.fillRect(0, 0, S, S);
    pctx.drawImage(video, lb.padX, lb.padY, lb.newW, lb.newH);
    C.rgbaToCHW(pctx.getImageData(0, 0, S, S).data, S, inputBuf);
    var feeds = {};
    feeds[state.session.inputNames[0]] = new ort.Tensor('float32', inputBuf, [1, 3, S, S]);
    var out = await state.session.run(feeds);
    var o = out[state.session.outputNames[0]];
    var dets = C.nms(C.decode(o.data, o.dims, state.conf), 0.45);
    return dets.length ? C.toSource(dets[0], lb) : null;
  }

  function onDetection(det, t) {
    state.det = det;
    state.detAt = t;
    var letter = det ? LETTERS[det.classId] : null;
    if (state.done) {
      showGlyph(letter, 0, false);
    } else {
      var ev = acc.update(letter, t);
      if (ev.commit) addLetter(ev.commit);
      showGlyph(ev.letter, ev.progress, ev.locked);
    }
    if (state.ms > 0) {
      $('speed').textContent = 'Кадр распознаётся за ' + Math.round(state.ms) + ' мс';
    }
  }

  function nextFrame() {
    return new Promise(function (resolve) { requestAnimationFrame(resolve); });
  }

  async function inferLoop() {
    for (;;) {
      if (state.session && state.camOn && !state.failed && video.readyState >= 2) {
        var t0 = performance.now();
        try {
          var det = await inferOnce();
          var t1 = performance.now();
          state.ms = state.ms ? state.ms * 0.8 + (t1 - t0) * 0.2 : (t1 - t0);
          onDetection(det, t1);
        } catch (e) {
          state.failed = true;
          modelError(e);
        }
      }
      await nextFrame();
    }
  }

  function drawDetection(d) {
    var W = view.width;
    var k = W / 640;
    var x = W - d.x2; // картинка зеркальная, как в зеркале
    var y = d.y1;
    var w = d.x2 - d.x1;
    var h = d.y2 - d.y1;
    vctx.lineWidth = 4 * k;
    vctx.strokeStyle = '#F2B705';
    vctx.strokeRect(x, y, w, h);

    var label = LETTERS[d.classId] + '  ' + Math.round(d.score * 100) + '%';
    vctx.font = '700 ' + Math.round(26 * k) + 'px Unbounded, "Golos Text", system-ui, sans-serif';
    var tw = vctx.measureText(label).width;
    var lh = 38 * k;
    var ly = y - lh >= 0 ? y - lh : y;
    vctx.fillStyle = '#F2B705';
    vctx.fillRect(x - 2 * k, ly, tw + 20 * k, lh);
    vctx.fillStyle = '#0F2B3C';
    vctx.textBaseline = 'middle';
    vctx.fillText(label, x + 8 * k, ly + lh / 2 + 1);
  }

  function renderLoop() {
    if (state.camOn && video.readyState >= 2) {
      var W = view.width;
      var H = view.height;
      vctx.save();
      vctx.translate(W, 0);
      vctx.scale(-1, 1);
      vctx.drawImage(video, 0, 0, W, H);
      vctx.restore();
      if (state.det && performance.now() - state.detAt < 500) drawDetection(state.det);
    }
    requestAnimationFrame(renderLoop);
  }

  // ---------- запуск ----------
  $('alphabet').textContent = LETTERS.join(' ');
  renderName(false);
  showGlyph(null, 0, false);
  renderLoop();
  inferLoop();
  startCamera();
  loadModelFromSite();

  // Для автоматической проверки страницы
  window.__signApp = { state: state };
})();
