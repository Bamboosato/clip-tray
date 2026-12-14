import { useEffect, useRef, useState } from 'react';
import { AlertCircle, CheckCircle2, Folder, Loader2, Smartphone, X } from 'lucide-react';
import { QRCodeSVG } from 'qrcode.react';
import { useTransferPeer } from '../hooks/useTransferPeer';
import { endSession, receiveImages, sendSettings } from '../utils/p2pTransfer';

interface Props {
  destination: string;
  maxImageDimension: number;
  onSave: (file: File, signal: AbortSignal, optimized: boolean) => Promise<boolean>;
  onClose: () => void;
}

export default function MobileReceiveModal({ destination, maxImageDimension, onSave, onClose }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const save = useRef(onSave);
  const [count, setCount] = useState(0);
  const [closing, setClosing] = useState(false);
  const [status, setStatus] = useState<'ready' | 'receiving' | 'saved' | 'failed'>('ready');
  useEffect(() => { save.current = onSave; }, [onSave]);
  useEffect(() => {
    const el = dialog.current!;
    el.showModal();
    return () => el.close();
  }, []);

  const { peerId, connection, error, retry } = useTransferPeer(null, (conn) => {
    setStatus('ready');
    setCount(0);
    sendSettings(conn, maxImageDimension);
    receiveImages(conn, () => setStatus('receiving'), async (file, signal, optimized) => {
      const ok = await save.current(file, signal, optimized).catch(() => false);
      if (!signal.aborted) {
        if (ok) setCount((n) => n + 1);
        setStatus(ok ? 'saved' : 'failed');
      }
      return ok;
    });
  });
  async function close() {
    if (closing) return;
    setClosing(true);
    if (connection?.open && status !== 'receiving' && connection.metadata?.clipTrayVersion === 2) {
      await endSession(connection);
    }
    onClose();
  }
  const url = `${window.location.origin}${window.location.pathname}?sendTo=${peerId}`;
  const label = {
    ready: '接続済み・送信待機中',
    receiving: '受信・保存中…',
    saved: `受信完了（${count}枚）`,
    failed: '保存できませんでした',
  }[status];
  const Icon = status === 'receiving' ? Loader2 : status === 'failed' ? AlertCircle
    : status === 'saved' ? CheckCircle2 : Smartphone;

  return (
    <dialog
      ref={dialog}
      aria-labelledby="receive-title"
      onCancel={(event) => { event.preventDefault(); void close(); }}
      className="m-auto max-h-[92dvh] w-[min(92vw,26rem)] overflow-y-auto rounded-2xl border border-slate-800 bg-slate-900 text-slate-100 shadow-2xl"
    >
      <div className="sticky top-0 flex items-center justify-between border-b border-slate-800 bg-slate-900 px-5 py-3">
        <h2 id="receive-title" className="flex items-center gap-2 font-bold">
          <Smartphone className="size-5 text-indigo-300" />スマホから受信
        </h2>
        <button type="button" onClick={close} disabled={closing} aria-label="受信を終了して閉じる"
          className="rounded-lg p-2 text-slate-400 hover:bg-slate-800 hover:text-white">
          <X className="size-5" />
        </button>
      </div>
      <div className="space-y-4 p-5 text-center text-sm">
        <p className="flex items-center justify-center gap-2 text-slate-300">
          <Folder className="size-4 shrink-0 text-indigo-300" />
          <span className="break-all">保存先　<strong>{destination}</strong></span>
        </p>
        <div role="status" className="flex flex-col items-center gap-4">
          {closing ? <p>接続を終了しています…</p> : error ? (
            <>
              <p className="text-rose-300">{error}</p>
              <button onClick={retry} className="rounded-lg bg-indigo-600 px-5 py-3 font-bold">再接続</button>
            </>
          ) : connection ? (
            <div className="flex flex-col items-center gap-4 py-6">
              <Icon className={`size-14 ${status === 'receiving' ? 'animate-spin text-indigo-300' :
                status === 'failed' ? 'text-rose-300' : 'text-emerald-400'}`} />
              <p className="text-lg font-semibold">{label}</p>
              <p className="text-slate-400">スマホから続けて送信できます。</p>
            </div>
          ) : peerId ? (
            <>
              <p>スマホのカメラでQRコードを読み取ってください</p>
              <QRCodeSVG value={url} size={240} marginSize={4} level="M"
                title="スマホ送信用QRコード" className="h-auto max-w-full rounded-xl" />
              <p className="text-xs text-slate-400">QRコードは共有せず、ご自身の端末で読み取ってください。</p>
              {['localhost', '127.0.0.1', '[::1]'].includes(location.hostname) && (
                <p className="text-xs text-amber-300">localhost は別の端末から開けません。両端末で利用できるHTTPSのURLが必要です。</p>
              )}
            </>
          ) : <p className="py-8">受信を準備中…</p>}
        </div>
        {peerId && <p className="font-mono text-slate-300">接続先 ID　{peerId.slice(-6)}</p>}
        <p className="border-t border-slate-800 pt-4 text-xs leading-5 text-slate-400">
          接続には外部サービスを使い、画像は端末間で直接転送します。画面を閉じると受信を終了します。
        </p>
      </div>
    </dialog>
  );
}
