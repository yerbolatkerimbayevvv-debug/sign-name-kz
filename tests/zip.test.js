// Запуск: node tests/zip.test.js [куда-сохранить.zip]
const assert = require('node:assert');
const fs = require('node:fs');
const Z = require('../js/zip.js');

const enc = new TextEncoder();

// Известное значение CRC-32 для строки "123456789"
assert.strictEqual(Z.crc32(enc.encode('123456789')), 0xCBF43926);
console.log('ok  crc32');

const jpg = new Uint8Array(5000).map((_, i) => (i * 31 + 7) & 255);
const files = [
  { name: 'dataset/images/train/E_test_0001.jpg', data: jpg },
  { name: 'dataset/labels/train/E_test_0001.txt', data: enc.encode('0 0.500000 0.500000 0.300000 0.400000\n') },
  { name: 'dataset/labels/train/bg_test_0001.txt', data: new Uint8Array(0) },
  { name: 'dataset/data.yaml', data: enc.encode('names:\n  0: E\n') }
];
const parts = Z.zipParts(files, new Date(2026, 11, 4, 9, 30, 0));
const buf = Buffer.concat(parts.map(p => Buffer.from(p.buffer, p.byteOffset, p.byteLength)));

// Конец архива: сигнатура и число файлов
const eocd = buf.subarray(buf.length - 22);
assert.strictEqual(eocd.readUInt32LE(0), 0x06054b50);
assert.strictEqual(eocd.readUInt16LE(10), files.length);
// Центральный каталог начинается там, где сказано
assert.strictEqual(buf.readUInt32LE(eocd.readUInt32LE(16)), 0x02014b50);
// Первый файл начинается с локального заголовка
assert.strictEqual(buf.readUInt32LE(0), 0x04034b50);
console.log('ok  структура zip');

if (process.argv[2]) {
  fs.writeFileSync(process.argv[2], buf);
  console.log('сохранено: ' + process.argv[2]);
}
console.log('\nВсе проверки пройдены');
