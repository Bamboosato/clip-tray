import type { ClipItem } from '../types';

export interface PrintClipOptions {
  memo?: string;
}

let activeCleanup: (() => void) | null = null;

function buildPrintTitle(clip: ClipItem): string {
  return `clip-${new Date(clip.createdAt)
    .toISOString()
    .slice(0, 19)
    .replace(/[:T]/g, '-')}`;
}

function waitForAnimationFrame(win: Window): Promise<void> {
  return new Promise((resolve) => {
    const raf =
      typeof win.requestAnimationFrame === 'function'
        ? win.requestAnimationFrame.bind(win)
        : window.requestAnimationFrame.bind(window);
    raf(() => resolve());
  });
}

function waitForImageLoad(img: HTMLImageElement, src: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const handleLoad = () => {
      cleanupListeners();
      resolve();
    };
    const handleError = () => {
      cleanupListeners();
      reject(new Error('印刷用画像の読み込みに失敗しました'));
    };
    const cleanupListeners = () => {
      img.removeEventListener('load', handleLoad);
      img.removeEventListener('error', handleError);
    };

    img.addEventListener('load', handleLoad);
    img.addEventListener('error', handleError);
    img.src = src;
  });
}

/**
 * 独立した非表示 iframe に白紙ベース・1ページ完結の印刷レイアウトを構築し、
 * ブラウザの印刷／PDF保存ダイアログを起動する。
 */
export async function printClipImage(
  clip: ClipItem,
  options?: PrintClipOptions
): Promise<void> {
  if (activeCleanup) {
    activeCleanup();
  }

  const printTitle = buildPrintTitle(clip);
  const originalParentTitle = document.title;
  const orientation = clip.width > clip.height ? 'landscape' : 'portrait';
  const memoText = options?.memo?.trim() ?? '';

  const iframe = document.createElement('iframe');
  iframe.setAttribute('aria-hidden', 'true');
  iframe.style.position = 'fixed';
  iframe.style.left = '-9999px';
  iframe.style.top = '0';
  iframe.style.width = '1px';
  iframe.style.height = '1px';
  iframe.style.border = '0';
  iframe.style.opacity = '0';
  iframe.style.pointerEvents = 'none';

  let objectUrl: string | null = null;
  let fallbackTimer: number | null = null;
  let cleanedUp = false;
  let mediaQueryList: MediaQueryList | null = null;
  let iframeWinRef: Window | null = null;

  const handleAfterPrint = () => {
    cleanup();
  };

  const handleMediaChange = (event: MediaQueryListEvent) => {
    if (!event.matches) {
      cleanup();
    }
  };

  const cleanup = () => {
    if (cleanedUp) return;
    cleanedUp = true;

    if (activeCleanup === cleanup) {
      activeCleanup = null;
    }

    if (fallbackTimer !== null) {
      window.clearTimeout(fallbackTimer);
      fallbackTimer = null;
    }

    window.removeEventListener('afterprint', handleAfterPrint);
    if (iframeWinRef) {
      iframeWinRef.removeEventListener('afterprint', handleAfterPrint);
    }
    if (mediaQueryList) {
      mediaQueryList.removeEventListener('change', handleMediaChange);
      mediaQueryList = null;
    }

    if (document.title === printTitle) {
      document.title = originalParentTitle;
    }

    if (objectUrl) {
      URL.revokeObjectURL(objectUrl);
      objectUrl = null;
    }

    iframe.remove();
  };

  activeCleanup = cleanup;

  try {
    document.body.appendChild(iframe);

    const iframeWin = iframe.contentWindow;
    const iframeDoc = iframe.contentDocument;
    if (!iframeWin || !iframeDoc) {
      throw new Error('印刷用ドキュメントの初期化に失敗しました');
    }
    iframeWinRef = iframeWin;

    iframeDoc.open();
    iframeDoc.write(
      '<!doctype html><html lang="ja"><head><meta charset="utf-8"></head><body></body></html>'
    );
    iframeDoc.close();

    iframeDoc.title = printTitle;
    document.title = printTitle;

    const styleEl = iframeDoc.createElement('style');
    styleEl.textContent = `
      @page {
        size: ${orientation};
        margin: 12mm;
      }
      html, body {
        margin: 0;
        padding: 0;
        background: #ffffff;
        color: #0f172a;
        color-scheme: light;
        -webkit-print-color-adjust: exact;
        print-color-adjust: exact;
        font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", "Hiragino Sans", "Hiragino Kaku Gothic ProN", "Yu Gothic UI", "Meiryo", sans-serif;
      }
      .print-page {
        display: flex;
        flex-direction: column;
        align-items: center;
        justify-content: center;
        width: 100%;
        height: 100vh;
        box-sizing: border-box;
        gap: 10pt;
        overflow: hidden;
        break-inside: avoid;
        page-break-inside: avoid;
      }
      .image-wrap {
        flex: 1 1 0;
        min-height: 0;
        width: 100%;
        display: flex;
        align-items: center;
        justify-content: center;
      }
      .print-image {
        display: block;
        max-width: 100%;
        max-height: 100%;
        width: auto;
        height: auto;
        object-fit: contain;
        border: 1px solid #e2e8f0;
        border-radius: 2px;
        box-sizing: border-box;
      }
      .print-memo {
        flex: 0 0 auto;
        width: 100%;
        max-height: 22vh;
        overflow: hidden;
        margin: 0;
        padding-top: 8pt;
        border-top: 1px solid #e2e8f0;
        font-size: 10.5pt;
        line-height: 1.5;
        color: #1e293b;
        text-align: left;
        white-space: pre-wrap;
        overflow-wrap: anywhere;
        word-break: break-word;
      }
    `;
    iframeDoc.head.appendChild(styleEl);

    const pageEl = iframeDoc.createElement('main');
    pageEl.className = 'print-page';

    const imageWrapEl = iframeDoc.createElement('div');
    imageWrapEl.className = 'image-wrap';

    const imgEl = iframeDoc.createElement('img');
    imgEl.className = 'print-image';
    imgEl.alt = memoText || '印刷用スクリーンショット';
    imageWrapEl.appendChild(imgEl);
    pageEl.appendChild(imageWrapEl);

    if (memoText.length > 0) {
      const memoEl = iframeDoc.createElement('p');
      memoEl.className = 'print-memo';
      memoEl.textContent = memoText;
      pageEl.appendChild(memoEl);
    }

    iframeDoc.body.appendChild(pageEl);

    objectUrl = URL.createObjectURL(clip.imageBlob);
    await waitForImageLoad(imgEl, objectUrl);

    if (typeof imgEl.decode === 'function') {
      await imgEl.decode().catch(() => undefined);
    }

    await waitForAnimationFrame(iframeWin);
    await waitForAnimationFrame(iframeWin);

    if (cleanedUp) {
      return;
    }

    window.addEventListener('afterprint', handleAfterPrint);
    iframeWin.addEventListener('afterprint', handleAfterPrint);

    if (typeof iframeWin.matchMedia === 'function') {
      mediaQueryList = iframeWin.matchMedia('print');
      mediaQueryList.addEventListener('change', handleMediaChange);
    }

    fallbackTimer = window.setTimeout(cleanup, 60_000);

    iframeWin.focus();
    iframeWin.print();
  } catch (err) {
    cleanup();
    throw err;
  }
}
