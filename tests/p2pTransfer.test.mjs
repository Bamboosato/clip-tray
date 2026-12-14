import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import {
  endSession, listenForSession, MAX_IMAGE_SIZE, receiveImages, sendImage, sendSettings,
} from '../src/utils/p2pTransfer.ts';

class Channel extends EventEmitter {
  open = true;
  dataChannel = { bufferedAmount: 0, readyState: 'open' };
  sent = [];
  send(data) {
    this.sent.push(data);
    this.other?.emit('data', data);
  }
  close() {
    this.open = false;
    this.emit('close');
  }
}

test('32 KiB の境界をまたいで復元し、保存成功後だけ完了を返す', async () => {
  const phone = new Channel();
  const pc = new Channel();
  phone.other = pc;
  pc.other = phone;
  const saved = Promise.withResolvers();
  const received = Promise.withResolvers();
  receiveImages(pc, () => {}, async file => {
    received.resolve(file);
    return saved.promise;
  });
  const data = crypto.getRandomValues(new Uint8Array(32769));
  const result = sendImage(phone, new File([data], '写真.png', { type: 'image/png' }), () => {});
  const file = await received.promise;
  assert.equal(file.name, '写真.png');
  assert.deepEqual(new Uint8Array(await file.arrayBuffer()), data);
  assert.deepEqual(phone.sent.slice(1, -1).map(chunk => chunk.byteLength), [32768, 1]);
  assert.equal(pc.sent.length, 0);
  saved.resolve(true);
  assert.equal(await result, true);
  assert.equal(JSON.parse(pc.sent[0]).type, 'ack');
});

const meta = { type: 'meta', fileId: 'a', fileName: '1.png', mimeType: 'image/png',
  totalSize: 32768, totalChunks: 1 };
const end = { type: 'end', fileId: 'a' };

test('欠落、長さ・IDの不一致、容量超過、重複開始で保存しない', () => {
  for (const messages of [
    [meta, end],
    [meta, new Uint8Array(32767), end],
    [meta, new Uint8Array(32768), { ...end, fileId: 'b' }],
    [{ ...meta, totalSize: MAX_IMAGE_SIZE + 1, totalChunks: 2049 }],
    [{ ...meta, optimized: 'false' }],
    [meta, meta],
  ]) {
    const pc = new Channel();
    let saves = 0;
    receiveImages(pc, () => {}, async () => { saves++; return true; });
    for (const value of messages) {
      pc.emit('data', value instanceof Uint8Array ? value : JSON.stringify(value));
    }
    assert.equal(pc.open, false);
    assert.equal(saves, 0);
    assert.equal(pc.sent.length, 0);
  }
});

test('保存の失敗を通知し、次の画像の保存中に切断されたら応答を破棄する', async () => {
  const pc = new Channel();
  let signal;
  receiveImages(pc, () => {}, async (_, abort) => {
    signal = abort;
    throw new Error('storage full');
  });
  function deliver() {
    pc.emit('data', JSON.stringify(meta));
    pc.emit('data', new Uint8Array(32768));
    pc.emit('data', JSON.stringify(end));
  }
  deliver();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(pc.sent.map(value => JSON.parse(value)), [{ type: 'error', fileId: 'a' }]);
  deliver();
  pc.close();
  assert.ok(signal.aborted);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(pc.sent.length, 1);
});

test('別の画像への ack では完了せず、切断で待機を終了する', async () => {
  const phone = new Channel();
  const pc = new Channel();
  phone.other = pc;
  const ended = Promise.withResolvers();
  pc.on('data', data => {
    if (typeof data === 'string' && JSON.parse(data).type === 'end') ended.resolve();
  });
  const result = sendImage(phone, new File(['x'], '1.png', { type: 'image/png' }), () => {});
  await ended.promise;
  phone.emit('data', JSON.stringify({ type: 'ack', fileId: 'other' }));
  phone.close();
  await assert.rejects(result);
  assert.equal(phone.listenerCount('data'), 0);
});

test('1 MiBを越えても転送順と最終進捗を保ち、最適化済みの情報を渡す', async () => {
  const phone = new Channel();
  const pc = new Channel();
  phone.other = pc;
  pc.other = phone;
  const bytes = new Uint8Array(1024 * 1024 + 31);
  for (let i = 0; i < bytes.length; i++) bytes[i] = i % 251;
  const progress = [];
  let received;
  receiveImages(pc, () => {}, async (file, _, optimized) => {
    received = { optimized, data: new Uint8Array(await file.arrayBuffer()) };
    return true;
  });
  const file = new File([bytes], 'image.webp', { type: 'image/webp' });
  assert.equal(await sendImage(phone, file, n => progress.push(n), true), true);
  assert.deepEqual(received, { optimized: true, data: bytes });
  assert.equal(progress.at(-1), file.size);
  assert.equal(phone.sent.length, 35);
});

test('旧端末には設定を送らず、新端末で保存待ち中の設定通知と終了通知を区別する', async () => {
  const phone = new Channel();
  const pc = new Channel();
  phone.other = pc;
  pc.other = phone;
  sendSettings(pc, 800);
  assert.deepEqual(pc.sent, []);
  pc.metadata = { clipTrayVersion: 2 };
  let size;
  listenForSession(phone, n => { size = n; }, () => phone.close());
  phone.once('close', () => pc.close());
  receiveImages(pc, () => {}, async () => {
    sendSettings(pc, 800);
    return true;
  });
  const file = new File(['x'], '1.png', { type: 'image/png' });
  assert.equal(await sendImage(phone, file, () => {}), true);
  assert.equal(size, 800);
  await endSession(pc);
  assert.equal(phone.open, false);
  assert.equal(pc.open, false);
});

test('送信バッファが空くまで待ち、切断時は送信を再開しない', async () => {
  for (const interrupt of [false, true]) {
    const phone = new Channel();
    const pc = new Channel();
    phone.other = pc;
    pc.other = phone;
    receiveImages(pc, () => {}, async () => true);
    const waiting = Promise.withResolvers();
    phone.dataChannel = new class extends EventTarget {
      readyState = 'open';
      bufferedAmount = 1024 * 1024;
      addEventListener(...args) {
        super.addEventListener(...args);
        waiting.resolve();
      }
    }();
    const file = new File(['x'], '1.png', { type: 'image/png' });
    const result = sendImage(phone, file, () => {});
    await waiting.promise;
    assert.equal(phone.sent.length, 1);
    if (interrupt) {
      phone.close();
      pc.close();
    }
    phone.dataChannel.bufferedAmount = 0;
    phone.dataChannel.dispatchEvent(new Event('bufferedamountlow'));
    if (interrupt) {
      await assert.rejects(result);
      assert.equal(phone.sent.length, 1);
    } else {
      assert.equal(await result, true);
    }
    assert.equal(phone.listenerCount('close'), 0);
    assert.equal(phone.listenerCount('error'), 0);
  }
});

test('PeerJS の切断通知より先にチャネルが閉じ始めたら保存待ちに進まない', async () => {
  const phone = new Channel();
  phone.send = data => {
    phone.sent.push(data);
    if (data instanceof Uint8Array) phone.dataChannel.readyState = 'closing';
  };
  const file = new File(['x'], '1.png', { type: 'image/png' });
  const progress = [];
  await assert.rejects(sendImage(phone, file, n => progress.push(n)));
  assert.equal(phone.sent.length, 2);
  assert.ok(!progress.includes(file.size));
});
