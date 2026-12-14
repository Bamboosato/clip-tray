import { useEffect, useRef, useState } from 'react';
import { Peer, type DataConnection } from 'peerjs';
import { listenForSession } from '../utils/p2pTransfer';

const CONNECT_TIMEOUT = 25_000;
const messages = {
  offline: 'インターネット接続を確認してから再接続してください。',
  signaling: '接続サービスに接続できません。ネットワークを確認し、少し待って再接続してください。',
  target: '接続先が見つかりません。PCで受信画面を開き、QRコードを読み直してください。',
  direct: 'PCと直接通信できません。PCの受信画面を開いたまま、スマホの回線を切り替えて「再接続」を押してください。',
  unsupported: 'HTTPSで開き、WebRTC対応のブラウザをご利用ください。',
  lost: 'PCとの接続が切れました。',
};
type Reason = keyof typeof messages | 'finished';

export function useTransferPeer(target: string | null, onIncoming?: (conn: DataConnection) => void) {
  const [attempt, setAttempt] = useState(0);
  const [peerId, setPeerId] = useState('');
  const [connection, setConnection] = useState<DataConnection | null>(null);
  const [reason, setReason] = useState<Reason>();
  const [maxDimension, setMaxDimension] = useState<number>();
  // 保存先や設定の更新で通信を張り直さない。
  const incoming = useRef(onIncoming);
  useEffect(() => { incoming.current = onIncoming; }, [onIncoming]);

  useEffect(() => {
    setReason(undefined);
    setMaxDimension(undefined);
    setConnection(null);
    setPeerId('');
    if (!window.isSecureContext || !window.RTCPeerConnection || !crypto.randomUUID) {
      setReason('unsupported');
      return;
    }
    if (target !== null && !/^[a-zA-Z0-9]+(?:[-_ ][a-zA-Z0-9]+)*$/.test(target)) {
      setReason('target');
      return;
    }
    if (!navigator.onLine) {
      setReason('offline');
      return;
    }

    let stopped = false;
    let active: DataConnection | undefined;
    const peer = new Peer('cliptray-' + crypto.randomUUID(), {
      // PeerJS 既定の TURN による画像の中継は使わない。
      config: { iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] },
    });
    let timer = window.setTimeout(signalFailed, CONNECT_TIMEOUT);

    function dispose() {
      stopped = true;
      clearTimeout(timer);
      window.removeEventListener('pagehide', signalFailed);
      peer.destroy();
    }
    function stop(reason: Reason) {
      if (stopped) return;
      dispose();
      setConnection(null);
      setPeerId('');
      setReason(reason);
    }
    function signalFailed() {
      stop(active?.open ? 'lost' : navigator.onLine ? 'signaling' : 'offline');
    }

    function attach(conn: DataConnection) {
      active = conn;
      let opened = false;
      if (target !== null) {
        listenForSession(conn, setMaxDimension, () => stop('finished'));
      }
      clearTimeout(timer);
      timer = window.setTimeout(release, CONNECT_TIMEOUT);

      function release() {
        if (stopped || active !== conn) return;
        clearTimeout(timer);
        active = undefined;
        conn.close();
        setConnection(null);
        if (target !== null) stop(opened ? 'lost' : navigator.onLine ? 'direct' : 'offline');
      }
      conn.once('close', release);
      conn.once('error', release);
      // タブ終了や回線断では DataChannel の close がすぐに届かないことがある。
      conn.on('iceStateChanged', (state) => {
        if (stopped || active !== conn || !conn.open) return;
        clearTimeout(timer);
        if (state === 'disconnected') timer = window.setTimeout(release, 5_000);
      });
      conn.once('open', () => {
        if (stopped || active !== conn) return;
        clearTimeout(timer);
        opened = true;
        if (target === null) incoming.current?.(conn);
        setConnection(conn);
      });
    }

    peer.on('open', (id) => {
      if (stopped) return;
      clearTimeout(timer);
      setPeerId(id);
      if (target !== null) {
        try {
          attach(peer.connect(target, {
            serialization: 'raw', reliable: true, metadata: { clipTrayVersion: 2 },
          }));
        } catch {
          stop('direct');
        }
      }
    });
    peer.on('connection', (conn) => {
      // PeerJSはopen前に破棄した接続でcloseイベントを発行しない。
      if (active && !active.open && !active.peerConnection) active = undefined;
      if (stopped || target !== null || active || conn.serialization !== 'raw' || !conn.reliable) {
        conn.close();
        return;
      }
      attach(conn);
    });
    peer.on('call', (call) => call.close());
    peer.on('error', (err) => {
      if (err.type === 'browser-incompatible') return stop('unsupported');
      if (err.type === 'peer-unavailable') return stop('target');
      if (err.type === 'webrtc') {
        if (target !== null && !active?.open) stop('direct');
        return;
      }
      signalFailed();
    });
    peer.on('disconnected', signalFailed);
    peer.on('close', signalFailed);
    window.addEventListener('pagehide', signalFailed);
    return dispose;
  }, [attempt, target]);

  const error = reason === 'lost' && target === null ? 'スマホとの接続が切れました。' :
    reason && reason !== 'finished' ? messages[reason] : '';
  return { peerId, connection, reason, error, maxDimension, retry: () => setAttempt((n) => n + 1) };
}
