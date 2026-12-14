import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { MAX_IMAGE_SIZE, receiveImages, sendImage } from '../src/utils/p2pTransfer.ts';

class Channel extends EventEmitter {
  open = true;
  dataChannel = { bufferedAmount: 0 };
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
