import * as ort from 'onnxruntime-web';
import {
  DetectionService,
  RecognitionService,
  getModelPresetOptions,
  normalizeInputToRgb,
  type OrtModule,
} from 'paddleocr';
import {
  OCR_PADDING_PX,
  assembleRecognizedLines,
  buildAsciiWhiteList,
  extractTarEntries,
  parsePaddleRecYamlDictionary,
  pickTarEntry,
  type RecognizedBoxItem,
} from './ocrPreprocess';
import type { OcrLanguage } from '../types';

const MODEL_CACHE_NAME = 'cliptray-paddleocr-models-v1';
const DET_TAR_URL =
  'https://paddle-model-ecology.bj.bcebos.com/paddlex/official_inference_model/paddle3.0.0/PP-OCRv6_small_det_onnx_infer.tar';
const REC_TAR_URL =
  'https://paddle-model-ecology.bj.bcebos.com/paddlex/official_inference_model/paddle3.0.0/PP-OCRv6_small_rec_onnx_infer.tar';

// COOP/COEP ヘッダー不要で安全に動作する WASM SIMD シングルスレッド設定
ort.env.wasm.numThreads = 1;
ort.env.wasm.proxy = false;
ort.env.wasm.simd = true;
ort.env.logLevel = 'error';

export type PaddleWorkerRequest =
  | {
      type: 'recognize';
      id: number;
      width: number;
      height: number;
      rgbaBuffer: ArrayBuffer;
      borderColor: [number, number, number];
      language: OcrLanguage;
    }
  | {
      type: 'dispose';
    };

export type PaddleWorkerResponse =
  | {
      type: 'progress';
      id: number;
      status: string;
      progress: number;
      label: string;
    }
  | {
      type: 'result';
      id: number;
      text: string;
    }
  | {
      type: 'error';
      id: number;
      message: string;
    };

type BackendProvider = 'webgpu' | 'wasm';

interface LoadedModelAssets {
  detModelBytes: Uint8Array;
  recModelBytes: Uint8Array;
  charDict: string[];
}

interface ActiveEngineState {
  provider: BackendProvider;
  detSession: ort.InferenceSession;
  recSession: ort.InferenceSession;
  detectionService: DetectionService;
  recognitionService: RecognitionService;
}

const ortModule = ort as unknown as OrtModule;
const ASCII_WHITE_LIST = buildAsciiWhiteList();
const V6_PRESET = getModelPresetOptions('PP-OCRv6_small');

let cachedAssets: LoadedModelAssets | null = null;
let activeState: ActiveEngineState | null = null;
let webGpuDisabled = false;

function postWorkerMessage(message: PaddleWorkerResponse): void {
  self.postMessage(message);
}

function reportProgress(id: number, status: string, progress: number, label: string): void {
  postWorkerMessage({ type: 'progress', id, status, progress, label });
}

async function detectWebGpuAvailable(): Promise<boolean> {
  if (webGpuDisabled) return false;
  const gpu = (
    globalThis.navigator as Navigator & {
      gpu?: { requestAdapter?: () => Promise<unknown | null> };
    }
  )?.gpu;
  if (!gpu?.requestAdapter) return false;
  try {
    const adapter = await gpu.requestAdapter();
    return Boolean(adapter);
  } catch {
    return false;
  }
}

async function fetchTarWithCache(
  url: string,
  jobId: number,
  progressStart: number,
  progressEnd: number,
  label: string
): Promise<Uint8Array> {
  let cache: Cache | null = null;
  try {
    if (typeof caches !== 'undefined') {
      cache = await caches.open(MODEL_CACHE_NAME);
      const cached = await cache.match(url);
      if (cached) {
        reportProgress(jobId, 'loading model (cache)', progressEnd, `${label}（キャッシュ）`);
        return new Uint8Array(await cached.arrayBuffer());
      }
    }
  } catch {
    cache = null;
  }

  reportProgress(jobId, 'downloading model', progressStart, label);
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`モデル取得に失敗しました (HTTP ${response.status}): ${url}`);
  }

  const contentLengthHeader = response.headers.get('content-length');
  const totalBytes = contentLengthHeader ? Number(contentLengthHeader) : 0;
  let combined: Uint8Array;

  if (response.body) {
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let received = 0;

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        chunks.push(value);
        received += value.byteLength;
        if (totalBytes > 0) {
          const ratio = Math.min(1, received / totalBytes);
          reportProgress(
            jobId,
            'downloading model',
            progressStart + (progressEnd - progressStart) * ratio,
            `${label} ${Math.round(ratio * 100)}%`
          );
        }
      }
    }

    combined = new Uint8Array(received);
    let offset = 0;
    for (const chunk of chunks) {
      combined.set(chunk, offset);
      offset += chunk.byteLength;
    }
  } else {
    combined = new Uint8Array(await response.arrayBuffer());
  }

  if (cache) {
    try {
      // CacheStorage へ永続保存（次回以降はオフライン即利用）
      const copy = combined.slice();
      await cache.put(
        url,
        new Response(copy, {
          headers: { 'Content-Type': 'application/octet-stream' },
        })
      );
    } catch {
      // クォータ超過等は無視して推論を継続
    }
  }

  reportProgress(jobId, 'downloaded model', progressEnd, label);
  return combined;
}

async function ensureModelAssets(jobId: number): Promise<LoadedModelAssets> {
  if (cachedAssets) {
    return cachedAssets;
  }

  const [detTar, recTar] = await Promise.all([
    fetchTarWithCache(DET_TAR_URL, jobId, 0.08, 0.17, '検出モデル読込中'),
    fetchTarWithCache(REC_TAR_URL, jobId, 0.17, 0.30, '認識モデル読込中'),
  ]);

  reportProgress(jobId, 'extracting model', 0.32, 'モデル展開中');
  const detEntries = extractTarEntries(detTar);
  const recEntries = extractTarEntries(recTar);

  const detModelBytes = pickTarEntry(detEntries, 'inference.onnx');
  const recModelBytes = pickTarEntry(recEntries, 'inference.onnx');
  const recYmlBytes = pickTarEntry(recEntries, 'inference.yml');
  const recYmlText = new TextDecoder('utf-8').decode(recYmlBytes);
  const charDict = parsePaddleRecYamlDictionary(recYmlText);

  cachedAssets = {
    detModelBytes,
    recModelBytes,
    charDict,
  };
  return cachedAssets;
}

async function releaseSessions(): Promise<void> {
  const state = activeState;
  activeState = null;
  if (!state) return;

  await Promise.allSettled([state.detSession.release?.(), state.recSession.release?.()]);
}

async function createSessionWithProvider(
  modelBytes: Uint8Array,
  provider: BackendProvider
): Promise<ort.InferenceSession> {
  return ort.InferenceSession.create(modelBytes, {
    executionProviders: [provider],
    graphOptimizationLevel: 'all',
  });
}

async function ensureEngineState(
  jobId: number,
  forceWasm = false
): Promise<ActiveEngineState> {
  if (activeState && (!forceWasm || activeState.provider === 'wasm')) {
    return activeState;
  }

  await releaseSessions();
  const assets = await ensureModelAssets(jobId);

  const useWebGpu = !forceWasm && (await detectWebGpuAvailable());
  const candidates: BackendProvider[] = useWebGpu ? ['webgpu', 'wasm'] : ['wasm'];

  let lastError: unknown = null;
  for (const provider of candidates) {
    reportProgress(
      jobId,
      'initializing session',
      0.36,
      provider === 'webgpu' ? 'GPU推論エンジン初期化中' : 'WASM推論エンジン初期化中'
    );

    let detSession: ort.InferenceSession | null = null;
    let recSession: ort.InferenceSession | null = null;
    try {
      detSession = await createSessionWithProvider(assets.detModelBytes, provider);
      recSession = await createSessionWithProvider(assets.recModelBytes, provider);

      const detectionService = new DetectionService(
        ortModule,
        detSession as never,
        V6_PRESET.detection
      );
      const recognitionService = new RecognitionService(ortModule, recSession as never, {
        ...V6_PRESET.recognition,
        charactersDictionary: assets.charDict,
      });

      activeState = {
        provider,
        detSession,
        recSession,
        detectionService,
        recognitionService,
      };
      return activeState;
    } catch (err) {
      lastError = err;
      await Promise.allSettled([detSession?.release?.(), recSession?.release?.()]);
      if (provider === 'webgpu') {
        webGpuDisabled = true;
      }
    }
  }

  throw lastError instanceof Error
    ? lastError
    : new Error('ONNX推論セッションの初期化に失敗しました');
}

async function runInference(
  req: Extract<PaddleWorkerRequest, { type: 'recognize' }>,
  state: ActiveEngineState,
  charDict: string[]
): Promise<string> {
  const rgbImage = normalizeInputToRgb({
    width: req.width,
    height: req.height,
    data: new Uint8Array(req.rgbaBuffer),
  }).padding({
    padding: OCR_PADDING_PX,
    color: req.borderColor,
  });

  reportProgress(req.id, 'detecting text', 0.42, '文字領域を検出中');
  const boxes = await state.detectionService.run(rgbImage, {
    ...V6_PRESET.detection,
    limitType: 'max',
    maxSideLength: 1536,
    textPixelThreshold: 0.2,
    boxScoreThreshold: 0.45,
    unclipRatio: 1.6,
  });

  reportProgress(req.id, 'detected text', 0.5, '文字領域を検出完了');
  if (boxes.length === 0) {
    return '';
  }

  const charWhiteList = req.language === 'eng' ? ASCII_WHITE_LIST : undefined;
  const recognizedItems: RecognizedBoxItem[] = [];

  for (let i = 0; i < boxes.length; i++) {
    const box = boxes[i];
    const [one] = await state.recognitionService.run(rgbImage, [box], {
      recognition: {
        ...V6_PRESET.recognition,
        charactersDictionary: charDict,
      },
      ordering: { sortByReadingOrder: false },
      charWhiteList,
    });

    if (one) {
      recognizedItems.push({
        text: one.text,
        confidence: one.confidence,
        box: {
          x: one.box.x,
          y: one.box.y,
          width: one.box.width,
          height: one.box.height,
        },
      });
    }

    const ratio = (i + 1) / boxes.length;
    reportProgress(
      req.id,
      'recognizing text',
      0.5 + 0.48 * ratio,
      `文字抽出中 (${i + 1}/${boxes.length})`
    );
  }

  return assembleRecognizedLines(recognizedItems, req.language, 0.45);
}

async function handleRecognize(
  req: Extract<PaddleWorkerRequest, { type: 'recognize' }>
): Promise<void> {
  let state = await ensureEngineState(req.id, false);
  const assets = cachedAssets;
  if (!assets) {
    throw new Error('モデルデータの読み込み状態が不正です');
  }

  try {
    const text = await runInference(req, state, assets.charDict);
    postWorkerMessage({ type: 'result', id: req.id, text });
  } catch (err) {
    // WebGPU 実行中エラーの場合は WASM へ自動フォールバックして1回リトライ
    if (state.provider === 'webgpu') {
      webGpuDisabled = true;
      state = await ensureEngineState(req.id, true);
      const text = await runInference(req, state, assets.charDict);
      postWorkerMessage({ type: 'result', id: req.id, text });
      return;
    }
    throw err;
  }
}

self.onmessage = (event: MessageEvent<PaddleWorkerRequest>) => {
  const message = event.data;
  if (message.type === 'dispose') {
    void releaseSessions().finally(() => {
      cachedAssets = null;
    });
    return;
  }

  void handleRecognize(message).catch((err: unknown) => {
    const errorMessage =
      err instanceof Error ? err.message : 'OCR推論中にエラーが発生しました';
    postWorkerMessage({ type: 'error', id: message.id, message: errorMessage });
  });
};
