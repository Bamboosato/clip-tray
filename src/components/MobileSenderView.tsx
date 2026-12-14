import { useRef, useState } from 'react';
import { AlertCircle, CheckCircle2, Images, Loader2, Monitor, RefreshCw, Unplug } from 'lucide-react';
import { clipboardImages, useClipboardPaste } from '../hooks/useClipboardPaste';
import { useTransferPeer } from '../hooks/useTransferPeer';
import { prepareTransferImage } from '../utils/imageProcessor';
import { endSession, MAX_IMAGE_SIZE, sendImage } from '../utils/p2pTransfer';

type Progress = {
  index: number;
  total: number;
  phase: '画像を最適化中' | '送信中' | 'PCに保存中';
  percent: number;
};

export default function MobileSenderView({ target }: { target: string }) {
  const { connection, reason, error, retry, maxDimension } = useTransferPeer(target);
  const input = useRef<HTMLInputElement>(null);
  const busy = useRef(false);
  const [progress, setProgress] = useState<Progress>();
  const [sent, setSent] = useState(0);
  const [message, setMessage] = useState('');
  const [endedHere, setEndedHere] = useState(false);
  const finished = endedHere || reason === 'finished';
  const enabled = !!connection && !progress && !finished;

  async function send(files: File[]) {
    if (!connection?.open || busy.current || endedHere) return;
    setMessage('');
    if (!files.length || files.some((file) => !file.type.startsWith('image/') ||
        !file.size || file.size > MAX_IMAGE_SIZE)) {
      setMessage('1枚64 MiB以内の画像を選択してください。');
      return;
    }

    busy.current = true;
    setSent(0);
    let waitingForSave = false;
    try {
      for (const [index, original] of files.entries()) {
        waitingForSave = false;
        const item = { index: index + 1, total: files.length };
        if (maxDimension) setProgress({ ...item, phase: '画像を最適化中', percent: 0 });
        const file = await prepareTransferImage(original, maxDimension);
        const update = (bytes: number) => {
          waitingForSave = bytes === file.size;
          setProgress({
            ...item, phase: waitingForSave ? 'PCに保存中' : '送信中',
            percent: Math.floor(100 * bytes / file.size),
          });
        };
        update(0);
        const saved = await sendImage(connection, file, update, file !== original);
        if (!saved) {
          setMessage(`${index + 1}枚目を保存できず、送信を停止しました。画像形式とPCの空き容量を確認してください。`);
          return;
        }
        setSent(index + 1);
      }
    } catch {
      setMessage(waitingForSave
        ? '保存結果を確認できませんでした。再送前にPCの保存内容を確認してください。'
        : '送信が中断されました。接続後に未送信の画像を選び直してください。');
      connection.close();
    } finally {
      setProgress(undefined);
      busy.current = false;
    }
  }

  useClipboardPaste(send, enabled);

  function disconnect() {
    if (!connection || busy.current) return;
    setEndedHere(true);
    if (maxDimension) void endSession(connection);
    else connection.close();
  }

  // 保存確認を受け取った後の切断は、送信結果を上書きしない。
  const success = sent > 0 && !progress && !message;
  const failure = !!message || (!!error && !success && !finished && !progress);
  const pending = !!progress || (!connection && !error && !finished);
  const Icon = failure ? AlertCircle : pending ? Loader2 : success ? CheckCircle2 : finished ? Unplug : Monitor;
  let title = 'PCと接続完了';
  if (progress) title = `${progress.index} / ${progress.total} 枚　${progress.phase}…`;
  else if (message) title = '送信を停止しました';
  else if (success) title = `送信完了（${sent}枚）`;
  else if (finished) title = endedHere ? '接続を終了しました' : 'PCで受信を終了しました';
  else if (error) title = reason === 'lost' ? '接続が切れました' : 'PCに接続できませんでした';
  else if (!connection) title = 'PCに接続中…';

  return (
    <main className="mx-auto flex min-h-dvh max-w-md flex-col justify-center gap-6 px-5 pt-[max(1.5rem,env(safe-area-inset-top))] pb-[max(1.5rem,env(safe-area-inset-bottom))]">
      <header className="flex items-center gap-2.5 font-bold">
        <img src="/favicon.svg" alt="" width={32} height={32} />
        ClipTray
      </header>
      <section>
        <h1 className="text-2xl font-bold tracking-tight">PCに画像を送る</h1>
        {!finished && !error && (
          <p className="mt-2 text-sm leading-6 text-slate-400">
            PCの接続先 ID と一致することを確認してください。選んだ画像はすぐに送信されます。
          </p>
        )}
      </section>
      <section className="space-y-3 rounded-2xl border border-slate-800 bg-slate-900 p-5">
        <div className="flex items-center gap-3" role="status">
          <Icon className={`size-6 shrink-0 ${failure ? 'text-amber-300' :
            pending ? 'animate-spin text-indigo-300' : 'text-emerald-400'}`} />
          <div>
            <p className="font-semibold">{title}</p>
            {connection && !finished && (
              <p className="mt-1 font-mono text-sm text-slate-400">接続先 ID　{target.slice(-6)}</p>
            )}
          </div>
        </div>
        {progress && progress.phase !== '画像を最適化中' && (
          <progress className="block h-2 w-full accent-indigo-400" max={100}
            value={progress.percent} aria-label="画像の送信状況" />
        )}
        {sent > 0 && !progress && <p className="text-sm text-emerald-300">{sent}枚をPCに保存しました。</p>}
        {failure && <p role="alert" className="text-sm leading-6 text-amber-200">{message || error}</p>}
        {finished ? (
          <p className="text-sm leading-6 text-slate-300">
            {(success || message) && (endedHere ? '接続を終了しました。' : 'PCで受信を終了しました。')}
            この画面を閉じてください。次回はPCのQRコードを読み直してください。
          </p>
        ) : success && error && (
          <p className="text-sm text-slate-300">PCとの接続が切れました。続けて送る場合は再接続してください。</p>
        )}
        {reason === 'direct' && !finished && (
          <div className="space-y-3 border-t border-slate-700 pt-3 text-sm leading-6 text-slate-300">
            <dl className="space-y-3">
              <div>
                <dt className="font-semibold text-slate-100">モバイル回線（4G・5G）を使用中</dt>
                <dd>PCのホットスポットか、PCと同じWi-Fiに接続してください。</dd>
              </div>
              <div>
                <dt className="font-semibold text-slate-100">Wi-Fiを使用中</dt>
                <dd>PCのホットスポットに接続するか、Wi-Fiをオフにしてモバイル回線をお試しください。通信料がかかる場合があります。</dd>
              </div>
            </dl>
            {/Android/i.test(navigator.userAgent) && (
              <p>Androidでは「設定 → アプリ → 使用中のブラウザ（Chromeなど）→ 権限」に「付近のデバイス」があれば、許可されているか確認してください。</p>
            )}
          </div>
        )}
        {error && !finished && !progress && reason !== 'unsupported' && (
          <button onClick={() => { setMessage(''); setSent(0); retry(); }}
            className="flex min-h-12 w-full items-center justify-center gap-2 rounded-xl bg-indigo-600 font-semibold">
            <RefreshCw className="size-5" />再接続
          </button>
        )}
      </section>
      {!finished && !error && (
        <div className="space-y-4">
          <input ref={input} type="file" accept="image/*" multiple hidden disabled={!enabled}
            onChange={(event) => {
              const files = Array.from(event.target.files ?? []);
              event.target.value = '';
              if (files.length) void send(files);
            }} />
          <button type="button" disabled={!enabled} onClick={() => input.current?.click()}
            className="flex min-h-16 w-full items-center justify-center gap-2 rounded-xl bg-indigo-600 px-3 py-4 font-bold text-white transition hover:bg-indigo-500 disabled:opacity-45">
            <Images className="size-5 shrink-0" />写真・スクショを選択して送信
          </button>
          <textarea
            aria-label="画像を貼り付けて送信" placeholder="長押しで画像を貼り付けて送信"
            rows={1} inputMode="none" disabled={!enabled} value="" onChange={() => {}}
            onPaste={(event) => {
              event.preventDefault();
              event.stopPropagation();
              void send(clipboardImages(event.clipboardData));
            }}
            className="block w-full resize-none rounded-xl border border-dashed border-slate-600 bg-slate-900/60 p-4 text-center text-base placeholder:text-slate-300 focus:outline-indigo-400 disabled:opacity-45"
          />
          <p className="text-center text-xs leading-5 text-slate-400">
            複数選択可・1枚64 MiBまで。保存先はPCのみです。<br />
            完了まで両方の画面を閉じずにお待ちください。
          </p>
          {connection && (
            <button type="button" onClick={disconnect} disabled={!enabled}
              className="flex min-h-11 w-full items-center justify-center gap-2 rounded-xl text-sm text-slate-300 hover:bg-slate-900 disabled:opacity-45">
              <Unplug className="size-4" />接続を終了
            </button>
          )}
        </div>
      )}
    </main>
  );
}
