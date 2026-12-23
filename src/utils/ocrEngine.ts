import { detectBarcodesFromImage, type DetectedBarcodeResult } from './barcodeDecoder';
import { computePaddleInputScale, maskBarcodesWithLocalBg } from './ocrPreprocess';
import type { PaddleWorkerRequest, PaddleWorkerResponse } from './paddleOcr.worker';
import type { OcrLanguage } from '../types';

export interface OcrProgress {
  status: string;
  progress: number;
  label: string;
}

export interface OcrResult {
  text: string;
}

export interface OcrEngine {
  recognize(
    imageBlob: Blob,
    language: OcrLanguage,
    onProgress?: (progress: OcrProgress) => void
  ): Promise<OcrResult>;
  dispose(): Promise<void>;
}

const IDLE_TERMINATE_MS = 30_000;
const PURE_BARCODE_AREA_RATIO = 0.4;
const MIN_REMAINING_CONTENT_RATIO = 0.008;

const LINEAR_BARCODE_FORMATS = new Set([
  'ean_13',
  'ean_8',
  'upc_a',
  'upc_e',
  'code_128',
  'code_39',
  'code_93',
  'codabar',
  'itf',
  'itf_14',
  'isbn',
]);

function loadImageFromBlob(blob: Blob): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve(img);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('OCR用画像の読み込みに失敗しました'));
    };
    img.src = url;
  });
}

interface PreprocessedPaddleInput {
  skipOcr: boolean;
  width: number;
  height: number;
  rgbaBuffer: ArrayBuffer | null;
  borderColor: [number, number, number];
}

/**
 * PP-OCRv6_small（自然色RGB入力）向けに
 * 1) スマート解像度スケーリング（小画像は最大 2.25x 拡大、フルHD/スマホ縦長は等倍維持）
 * 2) 白背景でのアルファ合成（透明PNGの黒化防止）
 * 3) 外周背景色推定＆バーコード領域の局所背景色マスク
 * 4) 純粋バーコード画像の高速スキップ判定
 * 5) Transferable RGBA バッファ抽出（PNG再エンコード不要）
 * を行う。
 */
function preprocessImageForPaddle(
  img: HTMLImageElement,
  barcodes: DetectedBarcodeResult[],
  barcodeAreaRatio: number
): PreprocessedPaddleInput {
  const srcWidth = img.naturalWidth || img.width;
  const srcHeight = img.naturalHeight || img.height;

  if (srcWidth <= 0 || srcHeight <= 0) {
    throw new Error('画像サイズが不正です');
  }

  const scale = computePaddleInputScale(srcWidth, srcHeight);
  const width = Math.max(1, Math.round(srcWidth * scale));
  const height = Math.max(1, Math.round(srcHeight * scale));

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) {
    throw new Error('Canvas 2D context の取得に失敗しました');
  }

  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, width, height);

  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(img, 0, 0, width, height);

  const imageData = ctx.getImageData(0, 0, width, height);
  const { borderColor, remainingContentRatio } = maskBarcodesWithLocalBg(
    imageData.data,
    width,
    height,
    barcodes,
    scale,
    LINEAR_BARCODE_FORMATS
  );

  // バーコード専有率が高い、またはマスク後に文字らしい非背景画素がほぼ残らない場合は OCR をスキップ
  if (
    barcodes.length > 0 &&
    (barcodeAreaRatio >= PURE_BARCODE_AREA_RATIO ||
      remainingContentRatio < MIN_REMAINING_CONTENT_RATIO)
  ) {
    return {
      skipOcr: true,
      width,
      height,
      rgbaBuffer: null,
      borderColor,
    };
  }

  return {
    skipOcr: false,
    width,
    height,
    rgbaBuffer: imageData.data.buffer,
    borderColor,
  };
}

/**
 * デコード済みバーコード値と周囲の OCR テキストを重複除去しつつ統合する
 */
function mergeBarcodeAndOcrText(barcodeValues: string[], ocrText: string): string {
  if (barcodeValues.length === 0) {
    return ocrText;
  }
  if (!ocrText) {
    return barcodeValues.join('\n');
  }

  const normalizedBarcodes = barcodeValues.map((value) => ({
    compact: value.replace(/\s+/g, '').toLowerCase(),
    digits: value.replace(/\D+/g, ''),
  }));

  const filteredLines: string[] = [];
  for (const rawLine of ocrText.split('\n')) {
    const trimmed = rawLine.trim();
    if (!trimmed) {
      if (filteredLines.length > 0 && filteredLines[filteredLines.length - 1] !== '') {
        filteredLines.push('');
      }
      continue;
    }

    const compactLine = trimmed.replace(/\s+/g, '').toLowerCase();
    const digitsInLine = trimmed.replace(/\D+/g, '');
    const looksLikeBarcodeNoise = /^[\s|Il!.,\-_0-9]+$/.test(trimmed);

    const isRedundant = normalizedBarcodes.some(({ compact, digits }) => {
      if (compact.length >= 4 && compactLine === compact) {
        return true;
      }
      if (
        compact.length >= 6 &&
        looksLikeBarcodeNoise &&
        compactLine.length >= 4 &&
        (compactLine.includes(compact) || compact.includes(compactLine))
      ) {
        return true;
      }
      if (
        digits.length >= 6 &&
        looksLikeBarcodeNoise &&
        digitsInLine.length >= 4 &&
        (digits.includes(digitsInLine) || digitsInLine.includes(digits))
      ) {
        return true;
      }
      return false;
    });

    if (!isRedundant) {
      filteredLines.push(trimmed);
    }
  }

  const cleanOcr = filteredLines.join('\n').trim();
  if (!cleanOcr) {
    return barcodeValues.join('\n');
  }
  return `${barcodeValues.join('\n')}\n${cleanOcr}`;
}

interface PendingJob {
  resolve: (text: string) => void;
  reject: (err: Error) => void;
  onProgress?: (progress: OcrProgress) => void;
}

export class PaddleOcrEngine implements OcrEngine {
  private worker: Worker | null = null;
  private idleTimer: number | null = null;
  private nextJobId = 1;
  private pendingJobs = new Map<number, PendingJob>();

  private clearIdleTimer(): void {
    if (this.idleTimer !== null) {
      window.clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private scheduleIdleDispose(): void {
    this.clearIdleTimer();
    this.idleTimer = window.setTimeout(() => {
      void this.dispose();
    }, IDLE_TERMINATE_MS);
  }

  private rejectAllPending(err: Error): void {
    for (const job of this.pendingJobs.values()) {
      job.reject(err);
    }
    this.pendingJobs.clear();
  }

  private ensureWorker(): Worker {
    if (this.worker) {
      return this.worker;
    }

    const worker = new Worker(new URL('./paddleOcr.worker.ts', import.meta.url), {
      type: 'module',
    });

    worker.onmessage = (event: MessageEvent<PaddleWorkerResponse>) => {
      const msg = event.data;
      const pending = this.pendingJobs.get(msg.id);
      if (!pending) return;

      if (msg.type === 'progress') {
        pending.onProgress?.({
          status: msg.status,
          progress: msg.progress,
          label: msg.label,
        });
        return;
      }

      this.pendingJobs.delete(msg.id);
      if (msg.type === 'result') {
        pending.resolve(msg.text);
      } else {
        pending.reject(new Error(msg.message));
      }
    };

    worker.onerror = (event) => {
      const error = new Error(event.message || 'OCR Worker の実行中にエラーが発生しました');
      this.rejectAllPending(error);
      void this.dispose();
    };

    this.worker = worker;
    return worker;
  }

  async recognize(
    imageBlob: Blob,
    language: OcrLanguage,
    onProgress?: (progress: OcrProgress) => void
  ): Promise<OcrResult> {
    this.clearIdleTimer();

    try {
      onProgress?.({
        status: 'detecting barcodes',
        progress: 0.03,
        label: 'バーコード解析中',
      });

      const img = await loadImageFromBlob(imageBlob);
      const barcodes = await detectBarcodesFromImage(img);
      const barcodeValues = Array.from(new Set(barcodes.map((b) => b.rawValue)));

      const srcWidth = img.naturalWidth || img.width;
      const srcHeight = img.naturalHeight || img.height;
      const barcodeAreaRatio =
        srcWidth > 0 && srcHeight > 0
          ? Math.min(
              1,
              barcodes.reduce(
                (sum, b) => sum + b.boundingBox.width * b.boundingBox.height,
                0
              ) /
                (srcWidth * srcHeight)
            )
          : 0;

      onProgress?.({
        status: 'preprocessing',
        progress: 0.06,
        label: '画像前処理中',
      });

      const preprocessed = preprocessImageForPaddle(img, barcodes, barcodeAreaRatio);

      // バーコード単体画像なら推論エンジンを呼ばず正確なデコード値を即返却
      if (preprocessed.skipOcr || !preprocessed.rgbaBuffer) {
        if (this.worker) {
          this.scheduleIdleDispose();
        }
        return { text: barcodeValues.join('\n') };
      }

      const worker = this.ensureWorker();
      const jobId = this.nextJobId++;
      const rgbaBuffer = preprocessed.rgbaBuffer;

      const ocrText = await new Promise<string>((resolve, reject) => {
        this.pendingJobs.set(jobId, { resolve, reject, onProgress });
        const request: PaddleWorkerRequest = {
          type: 'recognize',
          id: jobId,
          width: preprocessed.width,
          height: preprocessed.height,
          rgbaBuffer,
          borderColor: preprocessed.borderColor,
          language,
        };
        worker.postMessage(request, [rgbaBuffer]);
      });

      this.scheduleIdleDispose();
      return { text: mergeBarcodeAndOcrText(barcodeValues, ocrText) };
    } catch (err) {
      await this.dispose();
      throw err;
    }
  }

  async dispose(): Promise<void> {
    this.clearIdleTimer();
    const workerToClose = this.worker;
    this.worker = null;
    if (this.pendingJobs.size > 0) {
      this.rejectAllPending(new Error('OCR処理がキャンセルされました'));
    }
    if (workerToClose) {
      try {
        const disposeMsg: PaddleWorkerRequest = { type: 'dispose' };
        workerToClose.postMessage(disposeMsg);
        workerToClose.terminate();
      } catch {
        // Ignore termination errors
      }
    }
  }
}

export const ocrEngine: OcrEngine = new PaddleOcrEngine();
