import type { DataConnection } from 'peerjs';

export type P2PControlMessage =
  | { type: 'settings'; maxImageDimension: number }
  | { type: 'disconnect' }
  | { type: 'meta'; fileId: string; fileName: string; mimeType: string; totalSize: number; totalChunks: number; optimized?: boolean }
  | { type: 'end'; fileId: string }
  | { type: 'ack'; fileId: string }
  | { type: 'error'; fileId: string };

type Meta = Extract<P2PControlMessage, { type: 'meta' }>;
const CHUNK_SIZE = 32 * 1024;
const READ_SIZE = 1024 * 1024;
const HIGH_WATER = 512 * 1024;
const TIMEOUT = 60_000;
export const MAX_IMAGE_SIZE = 64 * 1024 * 1024;

function validMeta(msg: Meta) {
  return typeof msg.fileName === 'string' && msg.fileName.length <= 512 &&
    typeof msg.mimeType === 'string' && /^image\/[\w.+-]{1,100}$/i.test(msg.mimeType) &&
    (msg.optimized === undefined || typeof msg.optimized === 'boolean') &&
    Number.isSafeInteger(msg.totalSize) && msg.totalSize > 0 && msg.totalSize <= MAX_IMAGE_SIZE &&
    msg.totalChunks === Math.ceil(msg.totalSize / CHUNK_SIZE);
}

function parseControl(data: unknown): P2PControlMessage {
  if (typeof data !== 'string' || data.length > 4096) throw new Error('Invalid control');
  const msg = JSON.parse(data);
  if (msg?.type === 'disconnect') return msg;
  if (msg?.type === 'settings' && Number.isInteger(msg.maxImageDimension) &&
      msg.maxImageDimension >= 640 && msg.maxImageDimension <= 4096) return msg;
  if (typeof msg?.fileId !== 'string' || !msg.fileId || msg.fileId.length > 128) {
    throw new Error('Invalid ID');
  }
  if (msg.type === 'ack' || msg.type === 'end' || msg.type === 'error') return msg;
  if (msg.type === 'meta' && validMeta(msg)) return msg;
  throw new Error('Invalid metadata');
}

function sendControl(conn: DataConnection, msg: P2PControlMessage) {
  conn.send(JSON.stringify(msg));
}

// 旧スマホは保存応答の待機中に未知のメッセージを受けると転送を中断する。
export function sendSettings(conn: DataConnection, maxImageDimension: number) {
  if (conn.metadata?.clipTrayVersion === 2) {
    sendControl(conn, { type: 'settings', maxImageDimension });
  }
}

export function listenForSession(
  conn: DataConnection,
  onSettings: (maxDimension: number) => void,
  onDisconnect: () => void
) {
  conn.on('data', (data) => {
    let msg: P2PControlMessage;
    try {
      msg = parseControl(data);
    } catch {
      conn.close();
      return;
    }
    if (msg.type === 'settings') onSettings(msg.maxImageDimension);
    if (msg.type === 'disconnect') onDisconnect();
  });
}

// destroy() 直前に送るだけでは通知が届かないため、相手が閉じるまで短時間待つ。
export async function endSession(conn: DataConnection) {
  if (!conn.open) return;
  await new Promise<void>((resolve) => {
    function finish() {
      clearTimeout(timer);
      conn.off('close', finish);
      resolve();
    }
    const timer = setTimeout(finish, 600);
    conn.once('close', finish);
    try {
      sendControl(conn, { type: 'disconnect' });
    } catch {
      // 終了操作と回線断が重なってもローカルの終了処理を続ける。
      finish();
    }
  });
  if (conn.open) conn.close();
}

function waitForBuffer(conn: DataConnection) {
  const channel = conn.dataChannel;
  return new Promise<void>((resolve, reject) => {
    function cleanup() {
      clearTimeout(timer);
      conn.off('close', fail);
      conn.off('error', fail);
      channel.removeEventListener('bufferedamountlow', finish);
    }
    function finish() {
      cleanup();
      resolve();
    }
    function fail() {
      cleanup();
      reject(new Error('Send interrupted'));
    }
    const timer = setTimeout(fail, TIMEOUT);
    conn.once('close', fail);
    conn.once('error', fail);
    channel.bufferedAmountLowThreshold = HIGH_WATER / 2;
    channel.addEventListener('bufferedamountlow', finish);
    if (channel.bufferedAmount <= channel.bufferedAmountLowThreshold) finish();
  });
}

// ordered + raw のためチャンクに ID は付けず、保存応答まで次の画像を送らない。
export async function sendImage(
  conn: DataConnection,
  file: File,
  onProgress: (sent: number) => void,
  optimized = false
): Promise<boolean> {
  const fileId = crypto.randomUUID();
  const meta: Meta = {
    type: 'meta', fileId, fileName: file.name, mimeType: file.type,
    totalSize: file.size, totalChunks: Math.ceil(file.size / CHUNK_SIZE),
    ...(optimized && { optimized: true }),
  };
  if (!validMeta(meta)) throw new Error('Invalid metadata');
  // DataChannel が closing になってから PeerJS の close 通知までには時間差がある。
  const canSend = () => conn.open && conn.dataChannel.readyState === 'open';
  if (!canSend()) throw new Error('Disconnected');
  sendControl(conn, meta);
  let lastUpdate = 0;
  for (let offset = 0; offset < file.size; offset += READ_SIZE) {
    if (!canSend()) throw new Error('Disconnected');
    const block = new Uint8Array(await file.slice(offset, offset + READ_SIZE).arrayBuffer());
    for (let pos = 0; pos < block.length; pos += CHUNK_SIZE) {
      if (!canSend()) throw new Error('Disconnected');
      if (conn.dataChannel.bufferedAmount >= HIGH_WATER) await waitForBuffer(conn);
      if (!canSend()) throw new Error('Disconnected');
      const chunk = block.subarray(pos, pos + CHUNK_SIZE);
      conn.send(chunk);
      const sent = offset + pos + chunk.length;
      const now = performance.now();
      if (sent < file.size && now - lastUpdate >= 80) {
        onProgress(sent);
        lastUpdate = now;
      }
    }
  }

  return new Promise((resolve, reject) => {
    function cleanup() {
      clearTimeout(timer);
      conn.off('data', onReply);
      conn.off('close', fail);
      conn.off('error', fail);
    }
    function fail() {
      cleanup();
      reject(new Error('No save confirmation'));
    }
    function onReply(data: unknown) {
      try {
        const msg = parseControl(data);
        if ((msg.type !== 'ack' && msg.type !== 'error') || msg.fileId !== fileId) return;
        cleanup();
        resolve(msg.type === 'ack');
      } catch {
        fail();
      }
    }
    const timer = setTimeout(fail, TIMEOUT);
    conn.on('data', onReply);
    conn.on('close', fail);
    conn.on('error', fail);
    if (!canSend()) return fail();
    try {
      sendControl(conn, { type: 'end', fileId });
      if (!canSend()) return fail();
      onProgress(file.size);
    } catch {
      fail();
    }
  });
}

export function receiveImages(
  conn: DataConnection,
  onStart: () => void,
  save: (file: File, signal: AbortSignal, optimized: boolean) => Promise<boolean>
) {
  const controller = new AbortController();
  let current: Meta | undefined;
  let parts: ArrayBuffer[] = [];
  let saving = false;
  let timer: ReturnType<typeof setTimeout>;

  function cleanup() {
    controller.abort();
    clearTimeout(timer);
    parts = [];
    conn.off('data', handleData);
  }

  async function handleData(data: unknown) {
    try {
      if (saving) throw new Error('Unexpected transfer');
      clearTimeout(timer);
      timer = setTimeout(() => conn.close(), TIMEOUT);
      if (data instanceof ArrayBuffer || data instanceof Uint8Array) {
        if (!current) throw new Error('Missing metadata');
        const remaining = current.totalSize - parts.length * CHUNK_SIZE;
        if (remaining <= 0 || data.byteLength !== Math.min(CHUNK_SIZE, remaining)) {
          throw new Error('Invalid chunk');
        }
        parts.push(data instanceof Uint8Array ? data.slice().buffer : data);
        return;
      }

      const msg = parseControl(data);
      if (msg.type === 'disconnect') {
        conn.close();
        return;
      }
      if (!current && msg.type === 'meta') {
        current = msg;
        onStart();
        return;
      }
      if (!current || msg.type !== 'end' || msg.fileId !== current.fileId ||
          parts.length !== current.totalChunks) {
        throw new Error('Incomplete transfer');
      }

      const file = new File(parts, current.fileName, { type: current.mimeType });
      const optimized = current.optimized === true;
      parts = [];
      current = undefined;
      saving = true;
      const saved = await save(file, controller.signal, optimized).catch(() => false);
      clearTimeout(timer);
      saving = false;
      if (conn.open) sendControl(conn, { type: saved ? 'ack' : 'error', fileId: msg.fileId });
    } catch {
      // 順序やサイズの不一致は以降のチャンクと混ざらないよう接続ごと破棄する。
      conn.close();
    }
  }

  conn.on('data', handleData);
  conn.once('close', cleanup);
}
