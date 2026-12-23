import assert from 'node:assert/strict';
import test from 'node:test';
import {
  assembleRecognizedLines,
  buildAsciiWhiteList,
  computePaddleInputScale,
  extractTarEntries,
  maskBarcodesWithLocalBg,
  normalizeOcrText,
  parsePaddleRecYamlDictionary,
  pickTarEntry,
} from '../src/utils/ocrPreprocess.ts';

function createSolidBuffer(width, height, r, g, b, a = 255) {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < data.length; i += 4) {
    data[i] = r;
    data[i + 1] = g;
    data[i + 2] = b;
    data[i + 3] = a;
  }
  return data;
}

function fillRect(data, width, height, x0, y0, w, h, r, g, b) {
  const xEnd = Math.min(width, x0 + w);
  const yEnd = Math.min(height, y0 + h);
  for (let y = Math.max(0, y0); y < yEnd; y++) {
    for (let x = Math.max(0, x0); x < xEnd; x++) {
      const idx = (y * width + x) * 4;
      data[idx] = r;
      data[idx + 1] = g;
      data[idx + 2] = b;
      data[idx + 3] = 255;
    }
  }
}

function createUstarEntry(name, payload, typeFlag = '0') {
  const header = new Uint8Array(512);
  const encoder = new TextEncoder();
  const nameBytes = encoder.encode(name);
  header.set(nameBytes.subarray(0, 100), 0);

  const sizeOctal = payload.length.toString(8).padStart(11, '0') + '\0';
  header.set(encoder.encode(sizeOctal), 124);
  header[156] = typeFlag.charCodeAt(0);
  header.set(encoder.encode('ustar\0'), 257);

  const dataBlocks = Math.ceil(payload.length / 512) * 512;
  const paddedData = new Uint8Array(dataBlocks);
  paddedData.set(payload, 0);

  const out = new Uint8Array(512 + dataBlocks);
  out.set(header, 0);
  out.set(paddedData, 512);
  return out;
}

test('computePaddleInputScale: 小画像・1行切り抜きは拡大し、フルHD/スマホ縦長は等倍、4K超は縮小する', () => {
  assert.equal(computePaddleInputScale(590, 611), 2.25);
  assert.equal(computePaddleInputScale(600, 40), 2.25);
  assert.equal(computePaddleInputScale(1920, 1080), 1);
  assert.equal(computePaddleInputScale(1179, 2556), 1);
  assert.equal(computePaddleInputScale(0, 100), 1);

  const scaled4k = computePaddleInputScale(3840, 2160);
  assert.ok(scaled4k < 0.85, `expected < 0.85 for 4K, got ${scaled4k}`);
  assert.ok(Math.round(3840 * scaled4k) <= 3200);
  assert.ok(Math.round(3840 * scaled4k) * Math.round(2160 * scaled4k) <= 6_000_000);
});

test('extractTarEntries / pickTarEntry: ustar tar からファイルを抽出しメタデータを除外する', () => {
  const encoder = new TextEncoder();
  const onnxBytes = new Uint8Array([0x08, 0x09, 0x0a, 0x0b]);
  const ymlBytes = encoder.encode('Global:\n  model_name: test\n');

  const parts = [
    createUstarEntry('model_dir/', new Uint8Array(0), '5'),
    createUstarEntry('model_dir/._inference.onnx', new Uint8Array([1, 2]), '0'),
    createUstarEntry('__MACOSX/model_dir/junk', new Uint8Array([3]), '0'),
    createUstarEntry('model_dir/inference.onnx', onnxBytes, '0'),
    createUstarEntry('model_dir/inference.yml', ymlBytes, '0'),
    new Uint8Array(1024), // EOF zero blocks
  ];

  const totalLen = parts.reduce((sum, p) => sum + p.length, 0);
  const tar = new Uint8Array(totalLen);
  let pos = 0;
  for (const part of parts) {
    tar.set(part, pos);
    pos += part.length;
  }

  const entries = extractTarEntries(tar);
  assert.equal(entries.size, 2);
  assert.deepEqual(pickTarEntry(entries, 'inference.onnx'), onnxBytes);
  assert.deepEqual(pickTarEntry(entries, 'inference.yml'), ymlBytes);
  assert.throws(() => pickTarEntry(entries, 'missing.txt'));
});

test('parsePaddleRecYamlDictionary: シングルクォート・ダブルクォート・日本語・絵文字を復元する', () => {
  const yaml = [
    'Global:',
    '  model_name: PP-OCRv6_small_rec',
    'PostProcess:',
    '  name: CTCLabelDecode',
    '  character_dict:',
    "  - '!'",
    "  - ''''",
    '  - "\\""',
    '  - あ',
    '  - 顧',
    '  - ①',
    '  - 🚩',
    'NextSection:',
    '  - ignored',
  ].join('\n');

  assert.deepEqual(parsePaddleRecYamlDictionary(yaml), [
    '!',
    "'",
    '"',
    'あ',
    '顧',
    '①',
    '🚩',
  ]);
  assert.throws(() => parsePaddleRecYamlDictionary('Global:\n  model_name: none\n'));
});

test('maskBarcodesWithLocalBg: 明背景・暗背景の周囲色でマスクし残存コンテンツ率を返す', () => {
  // 明背景＋バーコードのみ
  const light = createSolidBuffer(100, 100, 250, 250, 250);
  fillRect(light, 100, 100, 20, 20, 40, 40, 10, 10, 10);
  const resLight = maskBarcodesWithLocalBg(
    light,
    100,
    100,
    [{ format: 'qr_code', boundingBox: { x: 20, y: 20, width: 40, height: 40 } }],
    1,
    new Set(['ean_13'])
  );
  assert.deepEqual(resLight.borderColor, [250, 250, 250]);
  assert.equal(resLight.remainingContentRatio, 0);
  assert.equal(light[(40 * 100 + 40) * 4], 250);

  // 暗背景＋バーコード＋テキスト相当領域
  const dark = createSolidBuffer(100, 100, 20, 24, 38);
  fillRect(dark, 100, 100, 10, 10, 30, 30, 245, 245, 245); // QRコード
  fillRect(dark, 100, 100, 60, 70, 25, 10, 240, 240, 240); // 別テキスト
  const resDark = maskBarcodesWithLocalBg(
    dark,
    100,
    100,
    [{ format: 'qr_code', boundingBox: { x: 10, y: 10, width: 30, height: 30 } }],
    1,
    new Set(['ean_13'])
  );
  assert.deepEqual(resDark.borderColor, [20, 24, 38]);
  assert.equal(dark[(25 * 100 + 25) * 4], 20);
  assert.ok(resDark.remainingContentRatio > 0.02);
});

test('assembleRecognizedLines / normalizeOcrText / buildAsciiWhiteList', () => {
  assert.equal(buildAsciiWhiteList().length, 95);
  assert.equal(buildAsciiWhiteList()[0], ' ');
  assert.equal(buildAsciiWhiteList().at(-1), '~');

  const text = assembleRecognizedLines(
    [
      // 同一行の左・右カラム（大きく離れている → 2スペース）
      { text: 'ステータス', confidence: 0.96, box: { x: 20, y: 10, width: 100, height: 24 } },
      { text: '完了', confidence: 0.95, box: { x: 220, y: 12, width: 50, height: 24 } },
      // 2行目の分割された日本語ボックス（近接 → 隙間なし）
      { text: '顧客環境の', confidence: 0.98, box: { x: 20, y: 50, width: 110, height: 24 } },
      { text: '生成AIツール', confidence: 0.97, box: { x: 132, y: 50, width: 130, height: 24 } },
      // 3行目の英数字（近接 → 単一スペース）
      { text: 'npm', confidence: 0.99, box: { x: 20, y: 90, width: 40, height: 20 } },
      { text: 'ERR!', confidence: 0.98, box: { x: 64, y: 90, width: 45, height: 20 } },
      // 低信頼度ゴミ（除外される）
      { text: '|||', confidence: 0.25, box: { x: 300, y: 90, width: 10, height: 20 } },
    ],
    'jpn+eng'
  );

  assert.equal(text, 'ステータス  完了\n顧客環境の生成AIツール\nnpm ERR!');
  assert.equal(
    normalizeOcrText('「 TypeError 」  右カラム（ 404 ）、確認。', 'jpn+eng'),
    '「TypeError」  右カラム（404）、確認。'
  );
  assert.equal(
    normalizeOcrText('「 TypeError 」  右カラム', 'eng'),
    '「 TypeError 」  右カラム'
  );
});
