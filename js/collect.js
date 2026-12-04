// Страница записи жестов: камера -> поиск руки (MediaPipe) -> рамка -> кадр + разметка YOLO -> zip.
(function () {
  'use strict';

  var META = window.SIGN_META;
  var Z = window.SignZip;

  var TARGET = 200;       // кадров на букву
  var BG_TARGET = 150;    // кадров без букв
  var INTERVAL = 150;     // мс между кадрами: соседние кадры не должны быть одинаковыми
  var COUNTDOWN = 3000;
  var SAVE_W = 640;
  var VAL_SHARE = 0.15;
  var MIN_OK = 60;        // меньше — предупреждаем, что кадров мало

  var MP_VERSIONS = ['0.10.14', 'latest'];
  var MP_BASE = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@';
  var HAND_MODEL = 'https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task';

  var HINTS = [
    'Держите жест по центру',
    'Поднесите руку ближе к камере',
    'Отодвиньте руку дальше',
    'Сместите руку влево',
    'Сместите руку вправо',
    'Поднимите руку выше',
    'Опустите руку ниже',
    'Слегка поворачивайте кисть'
  ];
  var BG_HINTS = [
    'Уберите руки из кадра',
    'Рука в кадре, но расслаблена',
    'Поправьте волосы, почешите нос',
    'Помашите рукой',
    'Снова уберите руки из кадра'
  ];
  // Рамки-подсказки для ручного режима (если поиск руки не загрузился): [x, y, ширина, высота] в долях кадра
  var GUIDES = [
    [0.35, 0.30, 0.30, 0.40], [0.30, 0.20, 0.40, 0.55], [0.40, 0.36, 0.20, 0.28],
    [0.10, 0.30, 0.30, 0.40], [0.60, 0.30, 0.30, 0.40], [0.35, 0.06, 0.30, 0.40],
    [0.35, 0.54, 0.30, 0.40], [0.33, 0.28, 0.34, 0.44]
  ];

  function $(id) { return document.getElementById(id); }
  var video = $('cam');
  var view = $('view');
  var vctx = view.getContext('2d');
  var shot = document.createElement('canvas');
  var sctx = shot.getContext('2d');

  var classes = META.letters.map(function (l, i) {
    return { key: l.name, ru: l.ru, id: i, target: TARGET, samples: [], n: 0 };
  });
  classes.push({ key: 'bg', ru: 'Фон', id: -1, target: BG_TARGET, samples: [], n: 0 });

  var session = (function () {
    var d = new Date();
    function p(v) { return String(v).padStart(2, '0'); }
    return p(d.getMonth() + 1) + p(d.getDate()) + '-' + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds());
  })();

  var landmarker = null;
  var mode = 'loading';   // loading | auto | manual
  var camOn = false;
  var lastVideoTime = -1;
  var box = null;         // текущая рамка руки в долях кадра (не зеркальная)
  var rec = null;         // { cls, countdownEnd, lastCap }
  var saved = true;       // есть ли кадры, не попавшие в скачанный архив

  // ---------- интерфейс ----------
  function setStatus(kind, text) {
    var el = $('status');
    el.dataset.kind = kind;
    el.textContent = text;
  }

  function buildRows() {
    var host = $('rows');
    classes.forEach(function (c) {
      var row = document.createElement('div');
      row.className = 'row';
      row.dataset.key = c.key;
      row.innerHTML =
        '<span class="row-letter"></span>' +
        '<div class="row-body"><div class="bar"><i></i></div><span class="row-count"></span></div>' +
        '<button type="button" class="rec"></button>' +
        '<button type="button" class="del">Удалить</button>';
      row.querySelector('.row-letter').textContent = c.ru;
      row.querySelector('.rec').addEventListener('click', function () {
        if (rec && rec.cls === c) stopRec(); else startRec(c);
      });
      var del = row.querySelector('.del');
      del.addEventListener('click', function () {
        if (del.dataset.armed === 'true') {
          c.samples = [];
          c.target = c.id < 0 ? BG_TARGET : TARGET;
          del.dataset.armed = 'false';
          refresh();
        } else {
          del.dataset.armed = 'true';
          del.textContent = 'Точно удалить?';
          setTimeout(function () { del.dataset.armed = 'false'; refresh(); }, 3000);
        }
      });
      c.row = row;
      host.appendChild(row);
    });
  }

  function refresh() {
    var total = 0;
    var few = [];
    classes.forEach(function (c) {
      var n = c.samples.length;
      total += n;
      if (n < MIN_OK) few.push(c.ru);
      var row = c.row;
      var active = !!rec && rec.cls === c;
      row.dataset.active = active ? 'true' : 'false';
      row.dataset.done = n >= c.target ? 'true' : 'false';
      row.querySelector('.bar i').style.width = Math.min(100, Math.round(100 * n / c.target)) + '%';
      var label = n + ' из ' + c.target;
      if (c.id < 0 && n === 0) label = 'без букв: рук нет или рука расслаблена';
      row.querySelector('.row-count').textContent = label;
      var b = row.querySelector('.rec');
      b.textContent = active ? 'Стоп' : (n >= c.target ? 'Ещё 100' : (n ? 'Продолжить' : 'Записать'));
      b.disabled = !camOn || mode === 'loading' || (!!rec && !active);
      var del = row.querySelector('.del');
      if (del.dataset.armed !== 'true') del.textContent = 'Удалить';
      del.disabled = !n || !!rec;
      del.style.visibility = n ? 'visible' : 'hidden';
    });
    $('summary').textContent = total
      ? 'Записано кадров: ' + total + '.' + (few.length ? ' Мало кадров: ' + few.join(', ') + '.' : ' Можно скачивать.')
      : 'Пока ничего не записано.';
    $('btnZip').disabled = !total || !!rec;
  }

  // ---------- поиск руки ----------
  async function loadLandmarker() {
    for (var i = 0; i < MP_VERSIONS.length; i++) {
      var base = MP_BASE + MP_VERSIONS[i];
      try {
        var mp = await import(base + '/vision_bundle.mjs');
        var fileset = await mp.FilesetResolver.forVisionTasks(base + '/wasm');
        var delegates = ['GPU', 'CPU'];
        for (var k = 0; k < delegates.length; k++) {
          try {
            return await mp.HandLandmarker.createFromOptions(fileset, {
              baseOptions: { modelAssetPath: HAND_MODEL, delegate: delegates[k] },
              runningMode: 'VIDEO',
              numHands: 1
            });
          } catch (e) {
            console.warn('Поиск руки (' + delegates[k] + '):', e);
          }
        }
      } catch (e) {
        console.warn('MediaPipe ' + MP_VERSIONS[i] + ':', e);
      }
    }
    return null;
  }

  function boxFromLandmarks(points, vw, vh) {
    var minX = 1, minY = 1, maxX = 0, maxY = 0;
    for (var i = 0; i < points.length; i++) {
      var x = Math.min(1, Math.max(0, points[i].x));
      var y = Math.min(1, Math.max(0, points[i].y));
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
    // Точки стоят на суставах, поэтому добавляем поле на толщину пальцев.
    var padPx = 0.16 * Math.max((maxX - minX) * vw, (maxY - minY) * vh);
    var x1 = Math.max(0, minX - padPx / vw);
    var y1 = Math.max(0, minY - padPx / vh);
    var x2 = Math.min(1, maxX + padPx / vw);
    var y2 = Math.min(1, maxY + padPx / vh);
    if (x2 - x1 < 0.04 || y2 - y1 < 0.04) return null;
    return [x1, y1, x2 - x1, y2 - y1];
  }

  function guideBox() {
    if (!rec || rec.cls.id < 0) return GUIDES[0];
    var c = rec.cls;
    var step = Math.floor(GUIDES.length * Math.min(c.samples.length, c.target - 1) / c.target);
    return GUIDES[step % GUIDES.length];
  }

  // ---------- запись ----------
  function startRec(c) {
    if (rec || !camOn) return;
    if (c.samples.length >= c.target) c.target += 100;
    rec = { cls: c, countdownEnd: performance.now() + COUNTDOWN, lastCap: 0 };
    refresh();
  }

  function stopRec() {
    rec = null;
    $('countdown').hidden = true;
    $('coach').hidden = true;
    refresh();
  }

  function hintFor(c) {
    var list = c.id < 0 ? BG_HINTS : HINTS;
    var step = Math.floor(list.length * Math.min(c.samples.length, c.target - 1) / c.target);
    return list[step % list.length];
  }

  function capture(c, b) {
    var vw = video.videoWidth;
    var vh = video.videoHeight;
    shot.width = Math.min(SAVE_W, vw);
    shot.height = Math.round(shot.width * vh / vw);
    sctx.drawImage(video, 0, 0, shot.width, shot.height);
    var label = '';
    if (b) {
      label = c.id + ' ' + (b[0] + b[2] / 2).toFixed(6) + ' ' + (b[1] + b[3] / 2).toFixed(6) + ' ' +
        b[2].toFixed(6) + ' ' + b[3].toFixed(6) + '\n';
    }
    var sample = { n: ++c.n, label: label, bytes: null, ready: null };
    sample.ready = new Promise(function (resolve) {
      shot.toBlob(function (blob) {
        if (!blob) { resolve(); return; }
        blob.arrayBuffer().then(function (ab) { sample.bytes = new Uint8Array(ab); resolve(); }, resolve);
      }, 'image/jpeg', 0.9);
    });
    c.samples.push(sample);
    saved = false;
  }

  function tick() {
    if (camOn && video.readyState >= 2) {
      var W = view.width;
      var H = view.height;
      vctx.save();
      vctx.translate(W, 0);
      vctx.scale(-1, 1);
      vctx.drawImage(video, 0, 0, W, H);
      vctx.restore();

      if (mode === 'auto' && video.currentTime !== lastVideoTime) {
        lastVideoTime = video.currentTime;
        try {
          var res = landmarker.detectForVideo(video, performance.now());
          box = res.landmarks && res.landmarks.length
            ? boxFromLandmarks(res.landmarks[0], video.videoWidth, video.videoHeight)
            : null;
        } catch (e) {
          console.warn('Поиск руки остановился:', e);
          mode = 'manual';
          setStatus('wait', 'Ручной режим: держите руку в рамке');
        }
      }
      if (mode === 'manual') box = guideBox();

      var now = performance.now();
      var recording = !!rec && now >= rec.countdownEnd;
      var isBg = !!rec && rec.cls.id < 0;

      if (box && !isBg) {
        var k = W / 640;
        vctx.lineWidth = (recording ? 4 : 2.5) * k;
        vctx.strokeStyle = recording ? '#F2B705' : '#FFFFFF';
        vctx.setLineDash(mode === 'manual' ? [12 * k, 8 * k] : []);
        vctx.strokeRect((1 - box[0] - box[2]) * W, box[1] * H, box[2] * W, box[3] * H);
        vctx.setLineDash([]);
      }

      if (rec) {
        var c = rec.cls;
        if (!recording) {
          $('countdown').hidden = false;
          $('countdown').textContent = String(Math.ceil((rec.countdownEnd - now) / 1000));
        } else {
          $('countdown').hidden = true;
          var canShoot = isBg || !!box;
          $('coach').hidden = false;
          $('coach').textContent = canShoot ? hintFor(c) : 'Рука не видна — верните её в кадр';
          if (canShoot && now - rec.lastCap >= INTERVAL) {
            capture(c, isBg ? null : box);
            rec.lastCap = now;
            refresh();
          }
          if (c.samples.length >= c.target) stopRec();
        }
      }
    }
    requestAnimationFrame(tick);
  }

  // ---------- архив ----------
  async function exportZip() {
    var btn = $('btnZip');
    btn.disabled = true;
    $('zipNote').textContent = 'Собираю архив…';
    var enc = new TextEncoder();
    var files = [];
    var counts = { train: 0, val: 0 };
    for (var i = 0; i < classes.length; i++) {
      var c = classes[i];
      await Promise.all(c.samples.map(function (s) { return s.ready; }));
      var good = c.samples.filter(function (s) { return s.bytes; });
      // Проверочная часть — последний кусок записи, а не каждый пятый кадр:
      // соседние кадры почти одинаковые, иначе оценка точности была бы завышена.
      var nVal = good.length >= 10 ? Math.round(good.length * VAL_SHARE) : 0;
      good.forEach(function (s, idx) {
        var split = idx >= good.length - nVal ? 'val' : 'train';
        var stem = c.key + '_' + session + '_' + String(s.n).padStart(4, '0');
        files.push({ name: 'dataset/images/' + split + '/' + stem + '.jpg', data: s.bytes });
        files.push({ name: 'dataset/labels/' + split + '/' + stem + '.txt', data: enc.encode(s.label) });
        counts[split]++;
      });
    }
    var yaml = '# Набор для YOLOv5: буквы ' + META.letters.map(function (l) { return l.ru; }).join(' ') + '\n' +
      'path: ../dataset\ntrain: images/train\nval: images/val\nnames:\n' +
      META.letters.map(function (l, idx) { return '  ' + idx + ': ' + l.name; }).join('\n') + '\n';
    files.push({ name: 'dataset/data.yaml', data: enc.encode(yaml) });

    var blob = new Blob(Z.zipParts(files), { type: 'application/zip' });
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'dataset-' + session + '.zip';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(function () { URL.revokeObjectURL(a.href); }, 60000);
    saved = true;
    $('zipNote').textContent = 'Архив ' + a.download + ' скачан: ' + counts.train + ' кадров для обучения и ' +
      counts.val + ' для проверки. Загрузите его в ноутбук обучения.';
    refresh();
  }

  // ---------- камера и запуск ----------
  async function startCamera() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      showStage('<h2>Камера недоступна</h2><p>Браузер даёт камеру только страницам по https или на localhost. Откройте страницу по ссылке GitHub Pages.</p>');
      return;
    }
    try {
      var stream = await navigator.mediaDevices.getUserMedia({
        video: { width: { ideal: 640 }, height: { ideal: 480 }, facingMode: 'user' },
        audio: false
      });
      video.srcObject = stream;
      await video.play();
      view.width = video.videoWidth || 640;
      view.height = video.videoHeight || 480;
      camOn = true;
      $('stageMsg').hidden = true;
    } catch (e) {
      console.error('Камера:', e);
      showStage('<h2>Нет доступа к камере</h2>' +
        '<p>Разрешите камеру для этой страницы (значок в адресной строке) и закройте программы, которые её занимают.</p>' +
        '<button type="button" class="primary" data-act="camera">Включить камеру</button>');
    }
    refresh();
  }

  function showStage(html) {
    var el = $('stageMsg');
    el.innerHTML = html;
    el.hidden = false;
  }

  $('stageMsg').addEventListener('click', function (e) {
    if (e.target && e.target.dataset && e.target.dataset.act === 'camera') startCamera();
  });
  $('btnZip').addEventListener('click', exportZip);
  window.addEventListener('beforeunload', function (e) {
    if (!saved) { e.preventDefault(); e.returnValue = ''; }
  });

  buildRows();
  refresh();
  tick();
  startCamera();
  loadLandmarker().then(function (lm) {
    landmarker = lm;
    if (lm) {
      mode = 'auto';
      setStatus('ok', 'Рамка ставится автоматически');
    } else {
      mode = 'manual';
      setStatus('wait', 'Ручной режим: держите руку в рамке');
    }
    refresh();
  });

  // Для автоматической проверки страницы
  window.__collect = { classes: classes, getMode: function () { return mode; } };
})();
