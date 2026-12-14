import { useRef, useState } from 'react';
import { AlertCircle, CheckCircle2, Images, Loader2, Monitor, RefreshCw } from 'lucide-react';
import { clipboardImages, useClipboardPaste } from '../hooks/useClipboardPaste';
import { useTransferPeer } from '../hooks/useTransferPeer';
import { MAX_IMAGE_SIZE, sendImage } from '../utils/p2pTransfer';

export default function MobileSenderView({ target }: { target: string }) {
  const { connection, error, retry } = useTransferPeer(target);
  const input = useRef<HTMLInputElement>(null);
  const busy = useRef(false);
  const [progress, setProgress] = useState<{ index: number; total: number; percent: number }>();
  const [sent, setSent] = useState(0);
  const [message, setMessage] = useState('');
  const enabled = !!connection && !progress;

  async function send(files: File[]) {
    if (!connection?.open || busy.current) return;
    setSent(0);
    setMessage('');
    if (!files.length || files.some((file) => !file.type.startsWith('image/') ||
        !file.size || file.size > MAX_IMAGE_SIZE)) {
      setMessage('1枚64 MiB以内の画像を選択してください。');
      return;
    }

    busy.current = true;
    try {
      for (const [index, file] of files.entries()) {
        const update = (bytes: number) => setProgress({
          index: index + 1, total: files.length, percent: Math.floor(100 * bytes / file.size),
        });
        update(0);
        const saved = await sendImage(connection, file, update);
        if (!saved) {
          setMessage(`${index + 1}枚目を保存できず、送信を停止しました。画像形式とPCの空き容量を確認してください。`);
          return;
        }
        setSent(index + 1);
      }
    } catch {
      setMessage('保存を確認できませんでした。再送前にPCの保存内容を確認してください。');
      connection.close();
    } finally {
      setProgress(undefined);
      busy.current = false;
    }
  }

  useClipboardPaste(send, enabled);

  const Icon = error || message ? AlertCircle : progress || !connection ? Loader2
    : sent ? CheckCircle2 : Monitor;
  return (
    <main className="mx-auto flex min-h-dvh max-w-md flex-col justify-center gap-7 px-5 pt-[max(1.5rem,env(safe-area-inset-top))] pb-[max(1.5rem,env(safe-area-inset-bottom))]">
      <header className="flex items-center gap-2.5 font-bold">
        <img src="/favicon.svg" alt="" width={32} height={32} />
        ClipTray
      </header>
      <section>
        <h1 className="text-2xl font-bold tracking-tight">PCに画像を送る</h1>
        <p className="mt-2 text-sm leading-6 text-slate-400">
          PCの接続先 ID と一致することを確認してください。選んだ画像はすぐに送信されます。
        </p>
      </section>
      <section className="space-y-3 rounded-2xl border border-slate-800 bg-slate-900 p-5">
        <div className="flex items-center gap-3" role="status">
          <Icon className={`size-6 shrink-0 ${error || message ? 'text-rose-300' :
            progress || !connection ? 'animate-spin text-indigo-300' : 'text-emerald-400'}`} />
          <div>
            <p className="font-semibold">
              {error ? '接続エラー' : !connection ? 'PCに接続中…' :
                progress ? `${progress.index} / ${progress.total} 枚　${progress.percent === 100 ? 'PCに保存中…' : '送信中'}` :
                sent && !message ? `送信完了（${sent}枚）` : 'PCと接続完了'}
            </p>
            {connection && <p className="mt-1 font-mono text-sm text-slate-400">接続先 ID　{target.slice(-6)}</p>}
          </div>
        </div>
        {progress && (
          <progress className="block h-2 w-full accent-indigo-400" max={100}
            value={progress.percent} aria-label="画像の送信状況" />
        )}
        {(message || error) && (
          <p role="alert" className="text-sm leading-6 text-rose-200">
            {sent > 0 && `${sent}枚は保存済みです。`}{message || error}
          </p>
        )}
        {error && (
          <button onClick={() => { setMessage(''); setSent(0); retry(); }}
            className="flex min-h-12 w-full items-center justify-center gap-2 rounded-xl bg-indigo-600 font-semibold">
            <RefreshCw className="size-5" />再接続
          </button>
        )}
      </section>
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
      </div>
    </main>
  );
}
