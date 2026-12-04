// Запуск: node tests/core.test.js
const assert = require('node:assert');
const C = require('../js/core.js');

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log('ok  ' + name);
}

// Прогоняет накопитель: steps = [[буква|null, сколько мс], ...], кадр каждые stepMs.
function run(acc, steps, stepMs, t0) {
  let t = t0 || 0;
  const commits = [];
  for (const [letter, dur] of steps) {
    for (let e = t + dur; t < e; t += stepMs) {
      const ev = acc.update(letter, t);
      if (ev.commit) commits.push(ev.commit);
    }
  }
  return { commits, t };
}

test('letterbox: кадр 640x480 в квадрат 416', () => {
  const lb = C.letterbox(640, 480, 416);
  assert.strictEqual(lb.newW, 416);
  assert.strictEqual(lb.newH, 312);
  assert.strictEqual(lb.padX, 0);
  assert.strictEqual(lb.padY, 52);
});

test('rgbaToCHW: каналы раскладываются по плоскостям', () => {
  const rgba = new Uint8ClampedArray([255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 51, 102, 153, 255]);
  const out = C.rgbaToCHW(rgba, 2);
  assert.deepStrictEqual(Array.from(out.slice(0, 4)).map(v => +v.toFixed(2)), [1, 0, 0, 0.2]);
  assert.deepStrictEqual(Array.from(out.slice(4, 8)).map(v => +v.toFixed(2)), [0, 1, 0, 0.4]);
  assert.deepStrictEqual(Array.from(out.slice(8, 12)).map(v => +v.toFixed(2)), [0, 0, 1, 0.6]);
});

test('decode + nms + toSource: одна рука, одна рамка, верные координаты', () => {
  const nc = 7, cols = 5 + nc, rows = 6;
  const data = new Float32Array(rows * cols);
  const put = (r, cx, cy, w, h, obj, cls, p) => {
    data.set([cx, cy, w, h, obj], r * cols);
    data[r * cols + 5 + cls] = p;
  };
  put(0, 208, 208, 100, 120, 0.9, 2, 0.95);   // Б, уверенно
  put(1, 210, 206, 104, 118, 0.8, 2, 0.90);   // дубль той же руки
  put(2, 212, 210, 98, 122, 0.7, 3, 0.80);    // та же рука, другой класс слабее
  put(3, 60, 80, 40, 40, 0.2, 1, 0.9);        // ниже порога
  put(4, 350, 100, 50, 50, 0.6, 5, 0.3);      // obj*cls = 0.18 — ниже порога
  const dets = C.nms(C.decode(data, [1, rows, cols], 0.5), 0.45);
  assert.strictEqual(dets.length, 1);
  assert.strictEqual(dets[0].classId, 2);
  assert.ok(Math.abs(dets[0].score - 0.855) < 1e-6);

  const lb = C.letterbox(640, 480, 416);
  const src = C.toSource(dets[0], lb);
  // центр (208,208) в квадрате = центр кадра (320,240)
  assert.ok(Math.abs((src.x1 + src.x2) / 2 - 320) < 0.5);
  assert.ok(Math.abs((src.y1 + src.y2) / 2 - 240) < 0.5);
  assert.ok(Math.abs((src.x2 - src.x1) - 100 / 0.65) < 0.5);
});

test('nms: две далёкие руки остаются обе, по убыванию уверенности', () => {
  const dets = C.nms([
    { x1: 0, y1: 0, x2: 50, y2: 50, score: 0.6, classId: 0 },
    { x1: 200, y1: 200, x2: 260, y2: 260, score: 0.9, classId: 1 }
  ], 0.45);
  assert.strictEqual(dets.length, 2);
  assert.strictEqual(dets[0].classId, 1);
});

test('накопитель: буква добавляется один раз при удержании', () => {
  const acc = C.createAccumulator({ holdMs: 700 });
  const { commits } = run(acc, [['Е', 3000]], 100);
  assert.deepStrictEqual(commits, ['Е']);
});

test('накопитель: добавление не позже чем через секунду', () => {
  const acc = C.createAccumulator({ holdMs: 700 });
  let t = 0, at = null;
  for (; t <= 2000 && at === null; t += 100) if (acc.update('Р', t).commit) at = t;
  assert.ok(at !== null && at <= 1000, 'буква добавлена на ' + at + ' мс');
});

test('накопитель: короткий показ не добавляет букву', () => {
  const acc = C.createAccumulator({ holdMs: 700 });
  const { commits } = run(acc, [['Е', 300], [null, 1000]], 100);
  assert.deepStrictEqual(commits, []);
});

test('накопитель: один «мигнувший» кадр не сбрасывает удержание', () => {
  const acc = C.createAccumulator({ holdMs: 700 });
  const { commits } = run(acc, [['Б', 300], ['О', 100], ['Б', 500]], 100);
  assert.deepStrictEqual(commits, ['Б']);
});

test('накопитель: смена буквы без убирания руки', () => {
  const acc = C.createAccumulator({ holdMs: 700 });
  const { commits } = run(acc, [['Е', 1000], ['Р', 1200], ['Б', 1200]], 100);
  assert.deepStrictEqual(commits, ['Е', 'Р', 'Б']);
});

test('накопитель: повтор буквы после того, как руку убрали', () => {
  const acc = C.createAccumulator({ holdMs: 700 });
  const { commits } = run(acc, [['Л', 1000], [null, 600], ['Л', 1000]], 100);
  assert.deepStrictEqual(commits, ['Л', 'Л']);
});

test('накопитель: короткий пропуск руки не даёт повтор', () => {
  const acc = C.createAccumulator({ holdMs: 700 });
  const { commits } = run(acc, [['Л', 1000], [null, 200], ['Л', 1000]], 100);
  assert.deepStrictEqual(commits, ['Л']);
});

test('накопитель: чередование двух букв ничего не добавляет', () => {
  const acc = C.createAccumulator({ holdMs: 700 });
  const steps = [];
  for (let i = 0; i < 15; i++) steps.push([i % 2 ? 'О' : 'Е', 100]);
  const { commits } = run(acc, steps, 100);
  assert.deepStrictEqual(commits, []);
});

test('накопитель: всё имя Ерболат с паузами', () => {
  const acc = C.createAccumulator({ holdMs: 700 });
  const steps = [];
  for (const ch of 'ЕРБОЛАТ') steps.push([ch, 900], [null, 500]);
  const { commits } = run(acc, steps, 90);
  assert.strictEqual(commits.join(''), 'ЕРБОЛАТ');
  assert.strictEqual(C.formatName(commits), 'Ерболат');
});

test('накопитель: медленное распознавание (3 кадра в секунду) тоже работает', () => {
  const acc = C.createAccumulator({ holdMs: 700 });
  const { commits } = run(acc, [['Т', 1400]], 333);
  assert.deepStrictEqual(commits, ['Т']);
});

test('накопитель: прогресс растёт от 0 до 1 и сбрасывается', () => {
  const acc = C.createAccumulator({ holdMs: 700 });
  assert.strictEqual(acc.update(null, 0).progress, 0);
  const p1 = acc.update('А', 100).progress;
  const p2 = acc.update('А', 450).progress;
  const p3 = acc.update('А', 800);
  assert.ok(p1 < p2 && p2 < 1);
  assert.strictEqual(p3.progress, 1);
  assert.strictEqual(p3.commit, 'А');
  acc.reset();
  assert.strictEqual(acc.update(null, 900).letter, null);
});

console.log('\nВсе проверки пройдены: ' + passed);
