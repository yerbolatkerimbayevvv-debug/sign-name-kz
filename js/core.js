// Чистая логика без браузера: подготовка кадра, разбор ответа YOLOv5,
// подавление дублей (NMS) и накопление букв в имя. Проверяется в tests/core.test.js.
(function (root, factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.SignCore = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // Как вписать кадр srcW x srcH в квадрат size x size с сохранением пропорций.
  function letterbox(srcW, srcH, size) {
    var scale = Math.min(size / srcW, size / srcH);
    var newW = Math.round(srcW * scale);
    var newH = Math.round(srcH * scale);
    return {
      size: size,
      scale: scale,
      newW: newW,
      newH: newH,
      padX: Math.floor((size - newW) / 2),
      padY: Math.floor((size - newH) / 2)
    };
  }

  // RGBA-пиксели квадрата -> тензор [3, size, size] со значениями 0..1.
  function rgbaToCHW(rgba, size, out) {
    var n = size * size;
    out = out || new Float32Array(3 * n);
    for (var i = 0, p = 0; i < n; i++, p += 4) {
      out[i] = rgba[p] / 255;
      out[n + i] = rgba[p + 1] / 255;
      out[2 * n + i] = rgba[p + 2] / 255;
    }
    return out;
  }

  // Ответ YOLOv5: [1, строк, 5 + классов], строка = cx, cy, w, h, objectness, оценки классов.
  function decode(data, dims, confThr) {
    var rows = dims[1];
    var cols = dims[2];
    var nc = cols - 5;
    var dets = [];
    for (var r = 0; r < rows; r++) {
      var o = r * cols;
      var obj = data[o + 4];
      if (obj < confThr) continue;
      var best = 0;
      var bestC = -1;
      for (var c = 0; c < nc; c++) {
        var s = data[o + 5 + c];
        if (s > best) { best = s; bestC = c; }
      }
      var score = obj * best;
      if (bestC < 0 || score < confThr) continue;
      var cx = data[o], cy = data[o + 1], w = data[o + 2], h = data[o + 3];
      dets.push({
        x1: cx - w / 2, y1: cy - h / 2, x2: cx + w / 2, y2: cy + h / 2,
        score: score, classId: bestC
      });
    }
    return dets;
  }

  function iou(a, b) {
    var ix = Math.max(0, Math.min(a.x2, b.x2) - Math.max(a.x1, b.x1));
    var iy = Math.max(0, Math.min(a.y2, b.y2) - Math.max(a.y1, b.y1));
    var inter = ix * iy;
    var union = (a.x2 - a.x1) * (a.y2 - a.y1) + (b.x2 - b.x1) * (b.y2 - b.y1) - inter;
    return union > 0 ? inter / union : 0;
  }

  // Одна рука = одна рамка: классы не разделяем, оставляем самую уверенную.
  function nms(dets, iouThr) {
    var sorted = dets.slice().sort(function (a, b) { return b.score - a.score; });
    var keep = [];
    for (var i = 0; i < sorted.length; i++) {
      var ok = true;
      for (var k = 0; k < keep.length; k++) {
        if (iou(sorted[i], keep[k]) > iouThr) { ok = false; break; }
      }
      if (ok) keep.push(sorted[i]);
    }
    return keep;
  }

  // Рамка из координат квадрата модели обратно в координаты кадра камеры.
  function toSource(det, lb) {
    return {
      x1: (det.x1 - lb.padX) / lb.scale,
      y1: (det.y1 - lb.padY) / lb.scale,
      x2: (det.x2 - lb.padX) / lb.scale,
      y2: (det.y2 - lb.padY) / lb.scale,
      score: det.score,
      classId: det.classId
    };
  }

  // Накопитель букв. На каждый распознанный кадр вызывается update(буква или null, время в мс).
  // Буква добавляется один раз, когда жест держали holdMs. Чтобы добавить её ещё раз,
  // нужно убрать руку (на releaseMs) или показать другую букву.
  function createAccumulator(opts) {
    opts = opts || {};
    var holdMs = opts.holdMs != null ? opts.holdMs : 700;
    var graceMs = opts.graceMs != null ? opts.graceMs : 250;     // столько терпим «мигание» другой буквы
    var releaseMs = opts.releaseMs != null ? opts.releaseMs : 400; // столько без руки = жест снят
    var minShare = opts.minShare != null ? opts.minShare : 0.7;   // доля кадров с этой буквой за время удержания

    var cur = null, since = 0, lastSeen = 0, seen = 0, total = 0, locked = false;
    var rival = null, rivalSince = 0, rivalSeen = 0, rivalTotal = 0;

    function clear() {
      cur = null; locked = false; seen = 0; total = 0; rival = null;
    }

    function update(letter, t) {
      var commit = null;
      if (cur === null) {
        if (letter !== null) {
          cur = letter; since = t; lastSeen = t; seen = 1; total = 1; locked = false; rival = null;
        }
      } else if (letter === cur) {
        lastSeen = t; seen++; total++; rival = null;
      } else {
        total++;
        if (letter !== null) {
          if (rival !== letter) { rival = letter; rivalSince = t; rivalSeen = 0; rivalTotal = 0; }
          rivalSeen++; rivalTotal++;
          if (t - lastSeen > graceMs) {
            cur = rival; since = rivalSince; lastSeen = t;
            seen = rivalSeen; total = rivalTotal; locked = false; rival = null;
          }
        } else {
          if (rival !== null) rivalTotal++;
          if (t - lastSeen > releaseMs) clear();
        }
      }

      if (cur !== null && !locked && letter === cur && t - since >= holdMs) {
        if (seen / total >= minShare) { locked = true; commit = cur; }
        else { since = t; seen = 1; total = 1; } // жест «дрожал» — считаем удержание заново
      }

      var progress = cur === null ? 0 : (locked ? 1 : Math.min(1, (t - since) / holdMs));
      return { letter: cur, progress: progress, locked: locked, commit: commit };
    }

    return {
      update: update,
      reset: clear,
      setHold: function (ms) { holdMs = ms; }
    };
  }

  // ['Е','Р','Б'] -> 'Ерб'
  function formatName(letters) {
    var s = letters.join('');
    return s ? s.charAt(0).toUpperCase() + s.slice(1).toLowerCase() : '';
  }

  return {
    letterbox: letterbox,
    rgbaToCHW: rgbaToCHW,
    decode: decode,
    iou: iou,
    nms: nms,
    toSource: toSource,
    createAccumulator: createAccumulator,
    formatName: formatName
  };
});
