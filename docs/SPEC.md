# スクリーンショット一時保存・グループ管理Webアプリ 仕様書

## 1. プロジェクト概要
* **目的:** WindowsおよびmacOSのデスクトップブラウザ上で、スクリーンショットや参考画像を「一時的に」素早くストックし、グループ単位で整理・再利用するためのWebアプリケーション。
* **基本方針:**
  * 画像やメモはPCのブラウザの **IndexedDB** に保存し、クラウド同期は行わない。
  * 大量アーカイブではなく「作業中のスクショの仮置き場」に特化し、**ペースト即保存・ワンクリック再利用・期限切れ自動削除** を最優先とする。

## 2. 技術スタック・セットアップ要件
* **構成:** Vite + React + TypeScript（`strict: true`）
* **スタイリング:** Tailwind CSS（落ち着いたダーク基調、またはシステム設定連動のシンプルで視認性の高いダッシュボードUI）
* **アイコン:** `lucide-react`
* **ローカルDB:** `dexie` + `dexie-react-hooks`
* **対応環境:** Windows / macOS のモダンブラウザ（Chrome, Edge, Safari, Firefox）。キーボードショートカットは `Ctrl`（Windows）および `Cmd / Meta`（macOS）の両方に対応すること。

## 3. 機能要件

### 3.1. グループ（ボード／タブ）管理
* **初期状態:** アプリ初回起動時にデフォルトグループ（例：「Inbox」）を1つ自動作成する（StrictModeの二重実行で重複作成されないようトランザクションや存在チェックを徹底すること）。
* **CRUD操作:**
  * グループの新規作成（名前、任意のアクセントカラー設定）。
  * グループ名のインライン編集（ダブルクリック等）。
  * グループの並び替え（ドラッグ＆ドロップ、または左右移動ボタン）。
  * グループの削除（確認ダイアログ付き。配下の画像も同時に削除）。
* **フィルタリング:** 「すべて表示」「ピン留めのみ」「各グループ」の切り替え。各タブにアイテム件数バッジを表示。

### 3.2. 画像の取り込み（インプット）
* **クリップボードからの直接ペースト（最重要）:**
  * 画面上のどこにいても `Ctrl + V` / `Cmd + V`（`window` の `paste` イベント）でクリップボード内の画像（PNG / JPEG / WebP）を取得し、現在選択中のグループ（「すべて」「ピン留め」選択時はデフォルトグループ）に即座に追加する。
  * テキスト入力欄（`input`, `textarea`, `contentEditable`）にフォーカスがある場合は、通常のテキストペーストを優先し画像登録を発火させないこと。
* **ドラッグ＆ドロップ / ファイル選択:**
  * ブラウザ画面全体への画像ファイルドロップ（複数ファイル同時対応、ドラッグオーバー時の視覚的フィードバック表示）。
  * ヘッダーの「画像を追加」ボタンからのファイルピッカー選択。
* **スマホから受信:**
  * 受信モーダルごとにランダムなIDを発行し、同じURLパスに `?sendTo=<ID>` を付けてQR表示する。送信専用画面ではDBの初期化・保存・OCRを実行しない。
  * PeerJS Cloudで接続情報を交換し、Google STUNを利用する。画像は中継なしのWebRTC DataChannelで転送する。同時接続は1台、1枚64 MiBまで。モーダルを閉じるとPeerを破棄する。
  * 接続時にスマホが `clipTrayVersion: 2` を通知した場合のみ、PCは `settings` で最大辺を返す。スマホは256 KiB以上の画像をその設定でWebP（品質0.85）に変換し、小さくなった場合だけ `optimized: true` を付けて送る。設定未受信、旧版、変換失敗時は元画像を送る。PCはデコード後にサイズとWebP形式を確認し、条件を満たした最適化済み画像の再圧縮を省く。サムネイルはPCで生成する。
  * 順序保証付きのraw接続で、1枚ずつJSONの `meta`、32 KiB単位のバイナリ、JSONの `end` を送る。1 MiBずつ読み出し、送信バッファが512 KiBに達したら256 KiB以下になるまで待つ。PCはID・サイズ・チャンク数を検証し、保存後に `ack`、保存失敗時は `error` を返す。応答がない場合は自動再送しない。
  * スマホでは保存確認済みの枚数を接続状態とは別に表示する。双方が対応していれば終了操作時に `disconnect` を送り、スマホ側からの終了後はPCが受信待機に戻る。転送中断、保存結果未確認、保存失敗を区別し、接続失敗時は原因に応じて再接続や権限確認を案内する。
* **保存時の自動最適化（軽量化）:**
  * Canvas APIを用いて、長辺が `maxImageDimension`（デフォルト `1920px`）を超える画像はアスペクト比を維持して縮小し、`WebP`（品質 `0.85`）または軽量フォーマットの `Blob` として保存する。
  * 一覧表示のパフォーマンス維持のため、軽量なサムネイル用 `Blob`（長辺 `400px` 程度）も同時に生成して保存する。

### 3.3. 画像カードの操作・閲覧（アウトプット）
* **一覧表示:** レスポンシブなグリッドレイアウト（カードサイズの「小・中・大」切り替え対応）。
* **プレビュー（ライトボックス）:** 画像クリックで原寸大モーダル表示。左右矢印キーでグループ内の前後画像へ移動、`Esc` で閉じる、ボタンやホイールで拡大縮小。
* **クリップボードへ再コピー（重要・ブラウザ互換性厳守）:**
  * カード上の「コピー」ボタン（またはプレビュー中の `Ctrl + C` / `Cmd + C`）で、画像をPNG形式に変換してクリップボードへ書き込む。
  * **実装制約:** Safari / Firefox 互換のため、ユーザージェスチャー（クリック／キーイベント）の同期コンテキスト内で `new ClipboardItem({ 'image/png': convertToPngBlobPromise })` のように **Promiseを直接 `ClipboardItem` に渡して `navigator.clipboard.write()` を呼ぶこと**（`await` してから `ClipboardItem` を作らないこと）。コピー完了時はトースト通知を表示。
* **グループ移動:** カード上のメニュー（またはドラッグ＆ドロップ）で別グループへ移動。
* **メモ・検索:** 各画像に短いインラインメモ（検索対象）を付与・編集可能。ヘッダーの検索バーでリアルタイム絞り込み。
* **画像内文字・バーコード抽出（OCR / Barcode）:**
  * フロントエンド完結（`paddleocr` + `onnxruntime-web` の `PP-OCRv6_small` 専用 Web Worker（WebGPU 優先＋WASM SIMD フォールバック） + `barcode-detector` / ZXing-C++ WASM + 直列キュー）で画像内テキスト・バーコード・QRコードを抽出し、外部サーバーへの送信は行わない。
  * 貼り付け／ドロップ／編集保存時のバックグラウンド自動抽出（デフォルト ON、設定で OFF 切替可）では WebP 圧縮・縮小前の元画像 `Blob` をメモリ上で直接キューへ渡す。カード／ライトボックス上のボタンから手動抽出・再抽出が可能。
  * **バーコード／QRコード自動デコード:** JAN / EAN-13 / EAN-8 / UPC / Code 128 / Code 39 / ITF / QRコード等を検出し、余白が切り詰められた画像向けに白いクワイエットゾーン（24px）を補完して高精度にデコードする。純粋なバーコード画像は OCR をスキップし高速・高精度に値のみを出力し、テキスト混在画像ではバーコード領域を各周囲の背景色でマスクして誤検出を防ぎつつ周囲テキストと重複除去して統合する。
  * **スクリーンショット向け OCR 前処理・後処理:** 自然色 RGB 入力のままスマート解像度スケーリング（小画像・切り抜きは最大 2.25x 拡大、フルHD / スマホ縦長は等倍維持、超巨大画像は縮小）と外周背景色の余白パディング（24px）を実施。テキスト検出ボックスごとに動的幅で推論して高速化し、読み順（上から下・左から右）ソートと日本語／カラム間隔に応じた行結合を行う。設定から `jpn+eng`（標準）・`eng`（英語のみ・ASCII ホワイトリスト適用）を選択可能。
  * 抽出したテキストはライトボックス内で閲覧・手直し編集・ワンクリックコピーでき、ヘッダー検索バーの横断検索対象（一致スニペット表示付き）になる。
* **ピン留め機能:** 重要な画像をピン留め（`isPinned: true`）し、一覧の上部に固定＆自動削除の対象外にする。
* **ダウンロード / 削除:** 個別画像のローカル保存（`<a download>`）および個別削除。
* **印刷 / PDF出力:** ライトボックスの通常プレビュー表示中にツールバーの「印刷 / PDF保存」ボタンまたは `Ctrl + P` / `⌘ + P` から、表示中の画像1枚を対象に独立した非表示 `<iframe>` 上の白背景・1ページ完結レイアウト（縦横比に応じた `@page` 向き自動提案、薄い枠線、入力済みメモの印字、`clip-YYYY-MM-DD-HH-mm-ss` タイトル付与）を生成してブラウザ印刷ダイアログを起動する。

### 3.4. 一時保存向けクリーンアップ機能
* **自動期限切れ削除（TTL）:**
  * 設定モーダルから自動削除期間を選択可能にする（選択肢：`オフ` / `24時間` / `3日` / `7日` / `30日`、デフォルトは `7日`）。
  * アプリ起動時および定期インターバルで、`isPinned === false` かつ `expiresAt` を過ぎたレコードを自動削除する。
* **グループ一括クリア:** 「ピン留め以外をすべて削除」ボタンを配置（確認ダイアログ付き）。
* **ストレージ使用量表示:** `navigator.storage.estimate()` を利用し、現在の使用容量の目安を設定画面またはフッターに表示。

### 3.5. PWA / デプロイ対応（Vercel）
* **Web App Manifest & アイコン:** `vite-plugin-pwa` を用いて `display: "standalone"`、テーマカラー `#020617`、`start_url: "/"` の Manifest と各種アイコン（`192×192`, `512×512`, `maskable`, Apple Touch Icon `180×180`, SVG favicon）を提供。
* **キャッシュ戦略（オフライン対応）:**
  * アプリ本体（HTML / JS / CSS / アイコン）およびバーコード解析 WASM（`zxing_reader.wasm`）は Workbox で事前キャッシュ（Precache）。
  * `onnxruntime-web` の WASM/MJS（`/assets/ort-wasm-*`）および PaddleOCR 公式モデル（`paddle-model-ecology.bj.bcebos.com`）は `CacheFirst` のランタイムキャッシュ（＋Worker 内 CacheStorage）で初回取得後にオフライン利用可能。
* **インストール & 更新 UX:** `registerType: 'prompt'` により更新通知バナー（`PwaUpdatePrompt`）から任意タイミングで再読み込み適用でき、`beforeinstallprompt` 対応環境ではヘッダー・設定モーダルからインストール可能。
* **Vercel 設定:** `vercel.json` にて `/sw.js`, `/workbox-*.js`, `/manifest.webmanifest` に `Cache-Control: public, max-age=0, must-revalidate` を指定し、`.gitignore` を整備。

## 4. データ設計（IndexedDB / Dexie.js）

```typescript
// src/types/index.ts

export interface Group {
  id: string;           // crypto.randomUUID()
  name: string;         // グループ名
  color: string;        // ラベル色 (hex)
  order: number;        // 表示順
  createdAt: number;    // Unix timestamp (ms)
}

export type OcrStatus = 'idle' | 'pending' | 'processing' | 'done' | 'error';
export type OcrLanguage = 'jpn+eng' | 'eng';

export interface ClipItem {
  id: string;           // crypto.randomUUID()
  groupId: string;      // 所属する Group.id
  imageBlob: Blob;      // 保存用画像データ (WebP等)
  thumbnailBlob: Blob;  // 一覧表示用軽量サムネイル
  mimeType: string;     // 'image/webp' | 'image/png' 等
  width: number;        // リサイズ後の幅
  height: number;       // リサイズ後の高さ
  memo: string;         // 検索用メモ（初期値: ""）
  ocrText?: string;     // 画像内から抽出した文字（検索・コピー用）
  ocrStatus?: OcrStatus;// OCR処理状態
  ocrError?: string;    // OCR失敗時のメッセージ
  isPinned: boolean;    // ピン留めフラグ（自動削除除外）
  createdAt: number;    // 作成日時 (ms)
  expiresAt: number | null; // 削除予定日時 (ms) / nullは無期限
}

export interface AppSettings {
  retentionDays: number | null; // 1, 3, 7, 30, または null (無期限)
  gridSize: 'sm' | 'md' | 'lg';
  maxImageDimension: number;    // デフォルト 1920
  autoOcr: boolean;             // デフォルト true
  ocrLanguage: OcrLanguage;     // デフォルト 'jpn+eng'
}
```

### メモリ管理ルール
`Blob` から `URL.createObjectURL(blob)` で生成したURLは、専用カスタムフック（`useObjectUrl`）等で管理し、コンポーネントのアンマウント時やBlob変更時に必ず `URL.revokeObjectURL()` を呼び出してメモリリークを防ぐこと。

## 5. ディレクトリ構成案
```text
src/
├── db/
│   └── database.ts          # Dexieインスタンス定義、初期データ投入、TTL削除ロジック
├── hooks/
│   ├── useClipboardPaste.ts # window全体のpasteイベント監視と画像抽出
│   ├── useObjectUrl.ts      # Blob -> ObjectURL変換と安全なrevoke管理
│   ├── useOcrQueue.ts       # 単一Worker直列キューによるバックグラウンドOCR制御
│   ├── usePwaInstall.ts     # beforeinstallprompt・standalone状態の管理
│   └── useSettings.ts       # localStorageを使ったAppSettings永続化
├── utils/
│   ├── imageProcessor.ts    # Canvasによるリサイズ・サムネイル生成・PNG変換(コピー用)
│   ├── barcodeDecoder.ts    # barcode-detector (ZXing-C++ WASM) による1D/2Dバーコード・QRデコード
│   ├── ocrPreprocess.ts     # OCR前処理・tar展開・YAML辞書解析・行結合の純粋関数
│   ├── paddleOcr.worker.ts  # PP-OCRv6 (ONNX Runtime Web) 専用Web Worker
│   ├── ocrEngine.ts         # 差し替え可能なOCRエンジン抽象化・Canvas前処理・Worker制御
│   ├── printClip.ts         # 独立iframeを用いた単体画像印刷・PDF出力ユーティリティ
│   └── dateUtils.ts         # 相対時間（「2時間前」）や残り期限（「あと5日」）のフォーマット
├── components/
│   ├── Header.tsx           # 検索バー、ファイル追加ボタン、グリッドサイズ切替、設定ボタン
│   ├── GroupTabs.tsx        # グループ切り替えタブ、新規作成、名前変更、削除
│   ├── ImageGrid.tsx        # グリッド一覧、ドラッグ＆ドロップ受け入れ領域、空状態ガイド
│   ├── ImageCard.tsx        # サムネイル、ホバーアクション(コピー/ピン/移動/削除)、インラインメモ
│   ├── LightboxModal.tsx    # 原寸プレビュー、ズーム、キーボードナビゲーション
│   ├── SettingsModal.tsx    # 自動削除期間(TTL)設定、リサイズ設定、ストレージ使用量表示
│   ├── PwaUpdatePrompt.tsx  # Service Worker 更新通知バナー
│   └── Toast.tsx            # 操作フィードバック通知
├── types/
│   └── index.ts
├── App.tsx
└── main.tsx
```

## 6. 実装の進め方（ステップ分割）
* **Step 1（基盤構築）:** Vite + React + TS + Tailwind + Dexie + Lucide のセットアップ、型定義、DB層（初期グループ作成・TTL削除含む）、画像リサイズ・サムネイル生成ユーティリティの実装。
* **Step 2（コアUI・取り込み機能）:** ヘッダー、グループタブ管理、`Ctrl+V` / `Cmd+V` ペースト＆ドラッグ＆ドロップ取り込み、画像グリッド・カード表示の実装。
* **Step 3（再利用・管理機能）:** クリップボード再コピー（Safari対応Promise形式）、ライトボックスプレビュー、インラインメモ・検索、ピン留め、設定モーダル、トースト通知の実装と全体動作確認。
