import type { DataConnection } from 'peerjs';

export type P2PControlMessage =
  | { type: 'meta'; fileId: string; fileName: string; mimeType: string; totalSize: number; totalChunks: number }
  | { type: 'end'; fileId: string }
  | { type: 'ack'; fileId: string }
  | { type: 'error'; fileId: string };

type Meta = Extract<P2PControlMessage, { type: 'meta' }>;
const CHUNK_SIZE = 32 * 1024;
const TIMEOUT = 60_000;
export const MAX_IMAGE_SIZE = 64 * 1024 * 1024;

function validMeta(msg: Meta) {
  return typeof msg.fileName === 'string' && msg.fileName.length <= 512 &&
    typeof msg.mimeType === 'string' && /^image\/[\w.+-]{1,100}$/i.test(msg.mimeType) &&
    Number.isSafeInteger(msg.totalSize) && msg.totalSize > 0 && msg.totalSize <= MAX_IMAGE_SIZE &&
    msg.totalChunks === Math.ceil(msg.totalSize / CHUNK_SIZE);
}

function parseControl(data: unknown): P2PControlMessage {
  if (typeof data !== 'string' || data.length > 4096) throw new Error('Invalid control');
  const msg = JSON.parse(data);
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

// ordered + raw のためチャンクに ID は付けず、保存応答まで次の画像を送らない。
export async function sendImage(
  conn: DataConnection,
  file: File,
  onProgress: (sent: number) => void
): Promise<boolean> {
  const fileId = crypto.randomUUID();
  const meta: Meta = {
    type: 'meta', fileId, fileName: file.name, mimeType: file.type,
    totalSize: file.size, totalChunks: Math.ceil(file.size / CHUNK_SIZE),
  };
  if (!validMeta(meta)) throw new Error('Invalid metadata');
  if (!conn.open) throw new Error('Disconnected');
  sendControl(conn, meta);
  for (let offset = 0; offset < file.size; offset += CHUNK_SIZE) {
    // PeerJS 内部の送信待ちキューに大きな写真を丸ごと積まない。
    const start = Date.now();
    while (conn.open && conn.dataChannel.bufferedAmount > 512 * 1024) {
      if (Date.now() - start > TIMEOUT) throw new Error('Send timeout');
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    if (!conn.open) throw new Error('Disconnected');
    const chunk = await file.slice(offset, offset + CHUNK_SIZE).arrayBuffer();
    if (!conn.open) throw new Error('Disconnected');
    conn.send(chunk);
    onProgress(offset + chunk.byteLength);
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
        if (msg.fileId !== fileId || (msg.type !== 'ack' && msg.type !== 'error')) return;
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
    if (!conn.open) return fail();
    sendControl(conn, { type: 'end', fileId });
  });
}

export function receiveImages(
  conn: DataConnection,
  onStart: () => void,
  save: (file: File, signal: AbortSignal) => Promise<boolean>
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
      parts = [];
      current = undefined;
      saving = true;
      const saved = await save(file, controller.signal).catch(() => false);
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
