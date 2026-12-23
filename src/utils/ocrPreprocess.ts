import type { OcrLanguage } from '../types';

export const OCR_PADDING_PX = 24;

const PADDLE_MAX_SIDE = 3200;
const PADDLE_MAX_PIXELS = 6_000_000;
const PADDLE_UPSCALE_TARGET_MAX_SIDE = 1500;
const PADDLE_MIN_SHORT_SIDE = 140;
const PADDLE_MAX_UPSCALE = 2.25;
const CONTENT_DIFF_THRESHOLD = 28;

const JP_CHAR_CLASS =
  '[\\u3000-\\u303F\\u3040-\\u309F\\u30A0-\\u30FF\\u3400-\\u4DBF\\u4E00-\\u9FFF\\uF900-\\uFAFF\\uFF01-\\uFF65]';
const JP_CHAR_START_RE = new RegExp(`^${JP_CHAR_CLASS}`);
const JP_CHAR_END_RE = new RegExp(`${JP_CHAR_CLASS}$`);

const textDecoder = new TextDecoder('utf-8');

export interface BarcodeMaskInput {
  format: string;
  boundingBox: {
    x: number;
    y: number;
    width: number;
    height: number;
  };
}

export interface RecognizedBoxItem {
  text: string;
  confidence: number;
  box: {
    x: number;
    y: number;
    width: number;
    height: number;
  };
}

export interface BarcodeMaskResult {
  borderColor: [number, number, number];
  remainingContentRatio: number;
}

function clamp(value: number, min: number, max: number): number {
  return value < min ? min : value > max ? max : value;
}

/**
 * PP-OCRv6_small（自然色RGB入力）向けのスマート解像度スケーリング倍率を計算する。
 * - 小画像・切り抜きは小さい漢字ストロークを鮮明化するため拡大する（最大 2.25x）。
 * - フルHD / スマホ縦長スクショは等倍維持し、上限超過時のみ縮小する。
 */
export function computePaddleInputScale(srcWidth: number, srcHeight: number): number {
  if (
    !Number.isFinite(srcWidth) ||
    !Number.isFinite(srcHeight) ||
    srcWidth <= 0 ||
    srcHeight <= 0
  ) {
    return 1;
  }

  const maxSide = Math.max(srcWidth, srcHeight);
  const minSide = Math.min(srcWidth, srcHeight);
  const pixels = srcWidth * srcHeight;

  if (maxSide > PADDLE_MAX_SIDE || pixels > PADDLE_MAX_PIXELS) {
    return Math.min(PADDLE_MAX_SIDE / maxSide, Math.sqrt(PADDLE_MAX_PIXELS / pixels));
  }

  const longScale =
    maxSide < PADDLE_UPSCALE_TARGET_MAX_SIDE ? PADDLE_UPSCALE_TARGET_MAX_SIDE / maxSide : 1;
  const shortScale = minSide < PADDLE_MIN_SHORT_SIDE ? PADDLE_MIN_SHORT_SIDE / minSide : 1;

  return Math.min(PADDLE_MAX_UPSCALE, Math.max(1, longScale, shortScale));
}

function computeBorderColor(
  data: Uint8ClampedArray,
  width: number,
  height: number
): [number, number, number] {
  const border = Math.min(4, Math.floor(width / 2), Math.floor(height / 2));
  if (border <= 0) {
    return [255, 255, 255];
  }

  let rSum = 0;
  let gSum = 0;
  let bSum = 0;
  let count = 0;

  const sample = (x: number, y: number) => {
    const idx = (y * width + x) * 4;
    rSum += data[idx];
    gSum += data[idx + 1];
    bSum += data[idx + 2];
    count += 1;
  };

  for (let y = 0; y < border; y++) {
    for (let x = 0; x < width; x++) {
      sample(x, y);
      sample(x, height - 1 - y);
    }
  }
  for (let y = border; y < height - border; y++) {
    for (let x = 0; x < border; x++) {
      sample(x, y);
      sample(width - 1 - x, y);
    }
  }

  if (count === 0) {
    return [255, 255, 255];
  }
  return [Math.round(rSum / count), Math.round(gSum / count), Math.round(bSum / count)];
}

function computeSurroundingColor(
  data: Uint8ClampedArray,
  width: number,
  height: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  fallback: [number, number, number]
): [number, number, number] {
  let rSum = 0;
  let gSum = 0;
  let bSum = 0;
  let count = 0;

  const sample = (x: number, y: number) => {
    const idx = (y * width + x) * 4;
    rSum += data[idx];
    gSum += data[idx + 1];
    bSum += data[idx + 2];
    count += 1;
  };

  // 矩形の1px外側周囲をサンプリング
  if (y0 > 0) {
    for (let x = Math.max(0, x0 - 1); x < Math.min(width, x1 + 1); x++) {
      sample(x, y0 - 1);
    }
  }
  if (y1 < height) {
    for (let x = Math.max(0, x0 - 1); x < Math.min(width, x1 + 1); x++) {
      sample(x, y1);
    }
  }
  if (x0 > 0) {
    for (let y = y0; y < y1; y++) {
      sample(x0 - 1, y);
    }
  }
  if (x1 < width) {
    for (let y = y0; y < y1; y++) {
      sample(x1, y);
    }
  }

  if (count === 0) {
    return fallback;
  }
  return [Math.round(rSum / count), Math.round(gSum / count), Math.round(bSum / count)];
}

/**
 * 外周平均背景色（borderColor）を算出し、検出済みバーコード領域を各領域の周囲背景色でマスクする。
 * マスク後に残っている非背景画素の割合（remainingContentRatio）を返却する。
 */
export function maskBarcodesWithLocalBg(
  data: Uint8ClampedArray,
  width: number,
  height: number,
  barcodes: ReadonlyArray<BarcodeMaskInput>,
  scale: number,
  linearFormats: ReadonlySet<string>
): BarcodeMaskResult {
  if (width <= 0 || height <= 0) {
    return { borderColor: [255, 255, 255], remainingContentRatio: 0 };
  }

  const borderColor = computeBorderColor(data, width, height);

  for (const barcode of barcodes) {
    const box = barcode.boundingBox;
    if (box.width <= 0 || box.height <= 0) continue;

    const isLinear = linearFormats.has(barcode.format);
    const padLeft = isLinear ? box.width * 0.1 : Math.max(box.width, box.height) * 0.03;
    const padRight = isLinear ? box.width * 0.1 : Math.max(box.width, box.height) * 0.03;
    const padTop = isLinear ? box.height * 0.02 : Math.max(box.width, box.height) * 0.03;
    const padBottom = isLinear ? box.height * 0.24 : Math.max(box.width, box.height) * 0.03;

    const x0 = clamp(Math.floor((box.x - padLeft) * scale), 0, width);
    const y0 = clamp(Math.floor((box.y - padTop) * scale), 0, height);
    const x1 = clamp(Math.ceil((box.x + box.width + padRight) * scale), 0, width);
    const y1 = clamp(Math.ceil((box.y + box.height + padBottom) * scale), 0, height);

    if (x1 <= x0 || y1 <= y0) continue;

    const [fillR, fillG, fillB] = computeSurroundingColor(
      data,
      width,
      height,
      x0,
      y0,
      x1,
      y1,
      borderColor
    );

    for (let y = y0; y < y1; y++) {
      const rowOffset = y * width;
      for (let x = x0; x < x1; x++) {
        const idx = (rowOffset + x) * 4;
        data[idx] = fillR;
        data[idx + 1] = fillG;
        data[idx + 2] = fillB;
        data[idx + 3] = 255;
      }
    }
  }

  const [bR, bG, bB] = borderColor;
  const pixelCount = width * height;
  let contentPixels = 0;
  for (let i = 0; i < pixelCount * 4; i += 4) {
    const dr = Math.abs(data[i] - bR);
    const dg = Math.abs(data[i + 1] - bG);
    const db = Math.abs(data[i + 2] - bB);
    const maxDiff = dr > dg ? (dr > db ? dr : db) : dg > db ? dg : db;
    if (maxDiff > CONTENT_DIFF_THRESHOLD) {
      contentPixels += 1;
    }
  }

  return {
    borderColor,
    remainingContentRatio: pixelCount > 0 ? contentPixels / pixelCount : 0,
  };
}

function isEmptyTarBlock(bytes: Uint8Array, offset: number): boolean {
  for (let i = 0; i < 512; i++) {
    if (bytes[offset + i] !== 0) {
      return false;
    }
  }
  return true;
}

function readTarString(bytes: Uint8Array, offset: number, length: number): string {
  let end = offset;
  const max = Math.min(bytes.length, offset + length);
  while (end < max && bytes[end] !== 0) {
    end += 1;
  }
  return textDecoder.decode(bytes.subarray(offset, end));
}

function readTarOctal(bytes: Uint8Array, offset: number, length: number): number {
  const raw = readTarString(bytes, offset, length).trim();
  if (!raw) return 0;
  const parsed = parseInt(raw, 8);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
}

function normalizeTarEntryName(name: string): string {
  return name.replace(/\\/g, '/').replace(/^\.\/+/, '').replace(/^\/+/, '');
}

function isTarMetadataEntry(name: string): boolean {
  const segments = name.split('/');
  const baseName = segments[segments.length - 1] ?? '';
  return (
    baseName.startsWith('._') ||
    segments.includes('PaxHeader') ||
    segments.includes('__MACOSX')
  );
}

/**
 * 非圧縮 ustar .tar アーカイブからファイルエントリを展開する。
 */
export function extractTarEntries(buffer: ArrayBuffer | Uint8Array): Map<string, Uint8Array> {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  const entries = new Map<string, Uint8Array>();
  let offset = 0;

  while (offset + 512 <= bytes.length) {
    if (isEmptyTarBlock(bytes, offset)) {
      break;
    }

    const rawName = readTarString(bytes, offset, 100);
    const rawPrefix = readTarString(bytes, offset + 345, 155);
    const fullName = rawPrefix ? `${rawPrefix}/${rawName}` : rawName;
    const normalizedName = normalizeTarEntryName(fullName);
    const size = readTarOctal(bytes, offset + 124, 12);
    const typeFlag = bytes[offset + 156];
    const dataStart = offset + 512;
    const dataEnd = dataStart + size;

    if (dataEnd > bytes.length) {
      throw new Error(`tar エントリ "${normalizedName}" が途中で切れています`);
    }

    // '5' (53)=directory, 'x' (120)=PAX header, 'g' (103)=global PAX header を除外
    if (
      typeFlag !== 53 &&
      typeFlag !== 120 &&
      typeFlag !== 103 &&
      normalizedName &&
      !isTarMetadataEntry(normalizedName)
    ) {
      entries.set(normalizedName, bytes.slice(dataStart, dataEnd));
    }

    offset = dataStart + Math.ceil(size / 512) * 512;
  }

  return entries;
}

/**
 * 展開済み tar エントリから指定ファイル名（完全一致またはサブディレクトリ配下 basename 一致）を取り出す。
 */
export function pickTarEntry(
  entries: Map<string, Uint8Array>,
  targetBaseName: string
): Uint8Array {
  const normalizedTarget = normalizeTarEntryName(targetBaseName);
  const direct = entries.get(normalizedTarget);
  if (direct) {
    return direct;
  }

  for (const [name, value] of entries) {
    if (name === normalizedTarget || name.endsWith(`/${normalizedTarget}`)) {
      return value;
    }
  }

  throw new Error(`tar アーカイブ内に "${targetBaseName}" が見つかりませんでした`);
}

/**
 * PaddleOCR 公式 inference.yml の character_dict セクションから認識文字辞書を抽出する。
 */
export function parsePaddleRecYamlDictionary(yamlText: string): string[] {
  const lines = yamlText.split(/\r?\n/);
  let inDict = false;
  let dictIndent = 0;
  const dict: string[] = [];

  for (const line of lines) {
    if (!inDict) {
      const headerMatch = line.match(/^(\s*)character_dict:\s*$/);
      if (headerMatch) {
        inDict = true;
        dictIndent = headerMatch[1].length;
      }
      continue;
    }

    const itemMatch = line.match(/^(\s*)-\s?(.*)$/);
    if (!itemMatch || itemMatch[1].length < dictIndent) {
      if (line.trim() !== '') {
        break;
      }
      continue;
    }

    let val = itemMatch[2];
    if (val.length >= 2 && val.startsWith("'") && val.endsWith("'")) {
      val = val.slice(1, -1).replace(/''/g, "'");
    } else if (val.length >= 2 && val.startsWith('"') && val.endsWith('"')) {
      val = JSON.parse(val) as string;
    }
    dict.push(val);
  }

  if (dict.length === 0) {
    throw new Error('inference.yml から character_dict を読み取れませんでした');
  }
  return dict;
}

/**
 * 英語のみモード（'eng'）向けの ASCII 印字可能文字ホワイトリスト（0x20〜0x7E）を返す。
 */
export function buildAsciiWhiteList(): string[] {
  const chars: string[] = [];
  for (let code = 0x20; code <= 0x7e; code++) {
    chars.push(String.fromCharCode(code));
  }
  return chars;
}

/**
 * 認識済みテキストの改行・行末空白・全角括弧周辺の単一余分スペースを整形する。
 * カラム区切りの2連続スペースや英単語間の空白は維持する。
 */
export function normalizeOcrText(raw: string, language: OcrLanguage): string {
  let text = raw.replace(/\r\n/g, '\n').replace(/[ \t]+$/gm, '');

  if (language === 'jpn+eng') {
    // 単一の半角スペースのみ除去（2連続スペースのカラム区切りを保持）
    text = text.replace(/([（「『【〈《〔［｛])[ \t](?![ \t])/g, '$1');
    text = text.replace(/(?<![ \t])[ \t]([）」』】〉》〕］｝、。，．])/g, '$1');
  }

  return text.replace(/\n{3,}/g, '\n\n').trim();
}

/**
 * 検出・認識済みボックス群を読み順（上から下、左から右）に整列し、行・カラム間隔に応じてテキストへ結合する。
 */
export function assembleRecognizedLines(
  items: ReadonlyArray<RecognizedBoxItem>,
  language: OcrLanguage,
  minScore: number = 0.45
): string {
  const filtered = items
    .map((item) => ({
      ...item,
      text: item.text.trim(),
    }))
    .filter((item) => item.text.length > 0 && item.confidence >= minScore);

  if (filtered.length === 0) {
    return '';
  }

  const sortedByY = [...filtered].sort((a, b) => {
    const cyA = a.box.y + a.box.height * 0.5;
    const cyB = b.box.y + b.box.height * 0.5;
    if (cyA !== cyB) return cyA - cyB;
    return a.box.x - b.box.x;
  });

  interface RowGroup {
    items: typeof sortedByY;
    cySum: number;
    hSum: number;
  }

  const rows: RowGroup[] = [];
  for (const item of sortedByY) {
    const cy = item.box.y + item.box.height * 0.5;
    const lastRow = rows[rows.length - 1];
    if (lastRow) {
      const avgCy = lastRow.cySum / lastRow.items.length;
      const avgH = lastRow.hSum / lastRow.items.length;
      const threshold = Math.min(item.box.height, avgH) * 0.55;
      if (Math.abs(cy - avgCy) <= threshold) {
        lastRow.items.push(item);
        lastRow.cySum += cy;
        lastRow.hSum += item.box.height;
        continue;
      }
    }
    rows.push({
      items: [item],
      cySum: cy,
      hSum: item.box.height,
    });
  }

  const lineStrings: string[] = [];
  for (const row of rows) {
    row.items.sort((a, b) => a.box.x - b.box.x);
    let line = row.items[0].text;
    for (let i = 1; i < row.items.length; i++) {
      const prev = row.items[i - 1];
      const curr = row.items[i];
      const gapX = curr.box.x - (prev.box.x + prev.box.width);
      const avgH = (prev.box.height + curr.box.height) * 0.5;

      if (gapX > avgH * 0.85) {
        line += `  ${curr.text}`;
      } else if (
        language === 'jpn+eng' &&
        (JP_CHAR_END_RE.test(prev.text) || JP_CHAR_START_RE.test(curr.text))
      ) {
        line += curr.text;
      } else {
        line += ` ${curr.text}`;
      }
    }
    lineStrings.push(line);
  }

  return normalizeOcrText(lineStrings.join('\n'), language);
}
