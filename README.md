# Realtime Transcription Comparator

3 方式（Web Speech API / OpenAI Realtime / Amazon Transcribe）でリアルタイム文字起こしの精度と遅延を比較する検証用アプリです。

## セットアップ

```bash
pnpm install
```

### 環境変数

`.env.example` を `.env` にコピーしてキーを入力してください。

```bash
cp .env.example .env
```

- `OPENAI_API_KEY`
- `OPENAI_REALTIME_MODEL` (例: `gpt-4o-mini-realtime-preview`)
- `OPENAI_TRANSCRIBE_MODEL` (例: `gpt-4o-mini-transcribe`)
- `AWS_ACCESS_KEY_ID`
- `AWS_SECRET_ACCESS_KEY`
- `AWS_REGION` (既定: `ap-northeast-1`)

## 起動

```bash
pnpm dev
```

- フロント: http://localhost:5173
- バックエンド: http://localhost:8787

初回アクセス時にマイク許可が必要です。

## 使い方

1. 方式タブから選択
2. Start / Stop で録音
3. Clear でログ消去
4. Export JSON で結果をダウンロード

## 補足

- OpenAI / AWS 方式は WebSocket 経由でバックエンド中継します。
- Web Speech API はブラウザのみで動作します。
