export interface ProcessedImageResult {
  imageBlob: Blob;
  thumbnailBlob: Blob;
  mimeType: string;
  width: number;
  height: number;
}

const THUMBNAIL_MAX_DIMENSION = 400;
const WEBP_QUALITY = 0.85;

/**
 * BlobまたはFileからHTMLImageElementを読み込む
 */
export function loadImageFromBlob(blob: Blob): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve(img);
    };
    img.onerror = (err) => {
      URL.revokeObjectURL(url);
      reject(err);
    };
    img.src = url;
  });
}

/**
 * 長辺がmaxDimensionを超える場合、アスペクト比を維持して縮小サイズを計算する
 */
function calculateDimensions(
  srcWidth: number,
  srcHeight: number,
  maxDimension: number
): { width: number; height: number } {
  if (srcWidth <= maxDimension && srcHeight <= maxDimension) {
    return { width: srcWidth, height: srcHeight };
  }
  if (srcWidth >= srcHeight) {
    const width = maxDimension;
    const height = Math.max(1, Math.round((srcHeight * maxDimension) / srcWidth));
    return { width, height };
  } else {
    const height = maxDimension;
    const width = Math.max(1, Math.round((srcWidth * maxDimension) / srcHeight));
    return { width, height };
  }
}

/**
 * Canvasから指定フォーマットのBlobを生成する（WebP非対応環境ではimage/pngにフォールバック）
 */
export function canvasToBlob(
  canvas: HTMLCanvasElement,
  mimeType: string,
  quality?: number
): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => {
        if (blob) {
          resolve(blob);
          return;
        }
        // フォールバックとしてPNGで再試行
        canvas.toBlob((fallbackBlob) => {
          if (fallbackBlob) {
            resolve(fallbackBlob);
          } else {
            reject(new Error('CanvasからBlobの生成に失敗しました'));
          }
        }, 'image/png');
      },
      mimeType,
      quality
    );
  });
}

function resize(source: HTMLImageElement | HTMLCanvasElement, maxDimension: number) {
  const width = source instanceof HTMLImageElement ? source.naturalWidth : source.width;
  const height = source instanceof HTMLImageElement ? source.naturalHeight : source.height;
  const dims = calculateDimensions(width, height, maxDimension);
  const canvas = document.createElement('canvas');
  canvas.width = dims.width;
  canvas.height = dims.height;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas 2D context の取得に失敗しました');
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(source, 0, 0, dims.width, dims.height);
  return canvas;
}

/** 小さいファイルや変換できない画像は従来どおりPCで処理する。 */
export async function prepareTransferImage(file: File, maxDimension?: number): Promise<File> {
  if (!maxDimension || file.size < 256 * 1024) return file;
  try {
    const img = await loadImageFromBlob(file);
    const canvas = resize(img, maxDimension);
    const blob = await canvasToBlob(canvas, 'image/webp', WEBP_QUALITY);
    if (blob.type === 'image/webp' && blob.size > 0 && blob.size < file.size) {
      return new File([blob], 'image.webp', { type: blob.type });
    }
  } catch {
    // スマホのデコーダーやCanvasが対応していない場合もPCで取り込める。
  }
  return file;
}

// 送信側のフラグやMIMEだけで受信データをそのまま保存しない。
async function isWebP(blob: Blob) {
  if (blob.type !== 'image/webp' || blob.size < 20) return false;
  const header = new DataView(await blob.slice(0, 12).arrayBuffer());
  return header.getUint32(0) === 0x52494646 && // RIFF
    header.getUint32(4, true) === blob.size - 8 &&
    header.getUint32(8) === 0x57454250; // WEBP
}

export async function processIncomingImage(
  sourceBlob: Blob,
  maxImageDimension: number = 1920,
  optimized = false
): Promise<ProcessedImageResult> {
  const img = await loadImageFromBlob(sourceBlob);
  const reuse = optimized && img.naturalWidth > 0 && img.naturalHeight > 0 &&
    Math.max(img.naturalWidth, img.naturalHeight) <= maxImageDimension && await isWebP(sourceBlob);
  const main = reuse ? img : resize(img, maxImageDimension);
  const imageBlob = main instanceof HTMLCanvasElement
    ? await canvasToBlob(main, 'image/webp', WEBP_QUALITY)
    : sourceBlob.slice(0, sourceBlob.size, 'image/webp');
  const thumbnailBlob = await canvasToBlob(resize(main, THUMBNAIL_MAX_DIMENSION), 'image/webp', 0.8);

  return {
    imageBlob,
    thumbnailBlob,
    mimeType: imageBlob.type || 'image/webp',
    width: main.width,
    height: main.height,
  };
}

/**
 * 任意の画像BlobをPNG Blobに変換するPromiseを返す
 * Safari / Firefox互換のため、ClipboardItemにPromiseを直接渡せるように設計
 */
export function convertBlobToPngPromise(blob: Blob): Promise<Blob> {
  if (blob.type === 'image/png') {
    return Promise.resolve(blob);
  }
  return loadImageFromBlob(blob).then((img) => {
    const canvas = document.createElement('canvas');
    canvas.width = img.naturalWidth || img.width;
    canvas.height = img.naturalHeight || img.height;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      throw new Error('Canvas 2D context の取得に失敗しました');
    }
    ctx.drawImage(img, 0, 0);
    return canvasToBlob(canvas, 'image/png');
  });
}

/**
 * ユーザージェスチャーの同期コンテキスト内で呼び出し、画像をPNGとしてクリップボードに書き込む。
 * Safari / Firefox 互換のため、await してから ClipboardItem を作るのではなく、
 * new ClipboardItem({ 'image/png': convertToPngBlobPromise }) として渡す。
 */
export function copyImageBlobToClipboard(blob: Blob): Promise<void> {
  if (!navigator.clipboard || typeof ClipboardItem === 'undefined') {
    return Promise.reject(new Error('このブラウザはクリップボードへの画像コピーに対応していません'));
  }

  const convertToPngBlobPromise = convertBlobToPngPromise(blob);
  const clipboardItem = new ClipboardItem({
    'image/png': convertToPngBlobPromise,
  });

  return navigator.clipboard.write([clipboardItem]);
}
