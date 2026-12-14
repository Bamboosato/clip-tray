import { useEffect, useRef, useState } from 'react';
import { Peer, type DataConnection } from 'peerjs';

const CONNECT_TIMEOUT = 25_000;

export function useTransferPeer(target: string | null, onIncoming?: (conn: DataConnection) => void) {
  const [attempt, setAttempt] = useState(0);
  const [peerId, setPeerId] = useState('');
  const [connection, setConnection] = useState<DataConnection | null>(null);
  const [error, setError] = useState('');
  // 保存先や設定の更新で通信を張り直さない。
  const incoming = useRef(onIncoming);
  useEffect(() => { incoming.current = onIncoming; }, [onIncoming]);

  useEffect(() => {
    setError('');
    setConnection(null);
    setPeerId('');
    if (!window.isSecureContext || !window.RTCPeerConnection) {
      setError('HTTPSで開き、WebRTC対応のブラウザをご利用ください。');
      return;
    }
    if (target !== null && !/^[a-zA-Z0-9]+(?:[-_ ][a-zA-Z0-9]+)*$/.test(target)) {
      setError('接続先が無効です。PCのQRコードを読み直してください。');
      return;
    }

    let stopped = false;
    let active: DataConnection | undefined;
    const peer = new Peer('cliptray-' + crypto.randomUUID(), {
      // PeerJS 既定の TURN による画像の中継は使わない。
      config: { iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] },
    });
    let timer = window.setTimeout(fail, CONNECT_TIMEOUT);

    function dispose() {
      stopped = true;
      clearTimeout(timer);
      window.removeEventListener('pagehide', fail);
      peer.destroy();
    }
    function fail() {
      if (stopped) return;
      dispose();
      setConnection(null);
      setPeerId('');
      setError('接続できませんでした。ネットワークとPCの受信画面を確認してください。');
    }

    function attach(conn: DataConnection) {
      active = conn;
      clearTimeout(timer);
      timer = window.setTimeout(release, CONNECT_TIMEOUT);

      function release() {
        if (stopped || active !== conn) return;
        clearTimeout(timer);
        active = undefined;
        conn.close();
        setConnection(null);
        if (target !== null) fail();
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
        if (target === null) incoming.current?.(conn);
        setConnection(conn);
      });
    }

    peer.on('open', (id) => {
      if (stopped) return;
      clearTimeout(timer);
      setPeerId(id);
      if (target !== null) {
        attach(peer.connect(target, { serialization: 'raw', reliable: true }));
      }
    });
    peer.on('connection', (conn) => {
      if (stopped || target !== null || active || conn.serialization !== 'raw' || !conn.reliable) {
        conn.close();
        return;
      }
      attach(conn);
    });
    peer.on('call', (call) => call.close());
    peer.on('error', (err) => {
      if (err.type === 'webrtc' && active?.open) return;
      fail();
    });
    peer.on('disconnected', fail);
    peer.on('close', fail);
    window.addEventListener('pagehide', fail);
    return dispose;
  }, [attempt, target]);

  return { peerId, connection, error, retry: () => setAttempt((n) => n + 1) };
}
