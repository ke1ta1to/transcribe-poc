# タスク: ブラウザでリアルタイム文字起こしを比較できる検証用 Web アプリを作る

目的

- Web Speech API / OpenAI Realtime API / Amazon Transcribe の 3 方式で、同一 UI・同一操作でリアルタイム文字起こし精度と体感遅延を比較できる検証用アプリをローカルで動かす
- セキュリティは考慮しない（ローカル実行前提で環境変数にキーを入れるだけでよい）

参照（実装はこの仕様に沿うこと）

- OpenAI Realtime transcription: input_audio_buffer.append と transcription delta/completed イベント
  - conversation.item.input_audio_transcription.delta / completed を受けて UI 表示する
  - 音声入力は audio/pcm, rate 24000 を session.update で指定する
- OpenAI Realtime WebSocket: Node で ws を使い Authorization ヘッダで接続できる
- Amazon Transcribe: WebSockets/Streaming があるが、SDK 推奨。今回は Node サーバで AWS SDK for JavaScript v3 の @aws-sdk/client-transcribe-streaming を使う
- Web Speech API: SpeechRecognition(interimResults/continuous) を使う

上記の根拠（Codex はリンクを辿らなくて良いが、イベント名等はこの通りにする）

- OpenAI Realtime transcription events: conversation.item.input_audio_transcription.delta / completed
- OpenAI audio input: input_audio_buffer.append, audio/pcm 24000, session.update
- OpenAI Realtime WebSocket: wss://api.openai.com/v1/realtime?model=... + Authorization: Bearer
- Amazon Transcribe: Streaming / WebSockets と SigV4、ただし SDK 推奨
- AWS JS v3: TranscribeStreamingClient + StartStreamTranscriptionCommand
- Web Speech API: interimResults が中間結果、SpeechRecognition あり

成果物

- 1 つのリポジトリとして動くコード一式
- フロント: ブラウザでマイク入力してリアルタイム字幕表示
- バックエンド: OpenAI Realtime と Amazon Transcribe に接続する中継サーバ（Web Speech API はフロントのみ）

推奨技術スタック

- Node.js 20+ / TypeScript
- フロント: Vite + React + TypeScript（Next.js でも可だが最小優先）
- バックエンド: Express + ws（フロントと別ポート）または同一サーバで静的配信
- 追加ライブラリは最小限
  - OpenAI Realtime: ws
  - AWS: @aws-sdk/client-transcribe-streaming
  - 音声処理: Web Audio API（AudioWorklet か ScriptProcessorNode。簡単な方で良い）

アプリ要件（UI）

- 画面上部に方式選択タブ: Web Speech API / OpenAI Realtime / Amazon Transcribe
- 共通操作
  - Start（録音開始）
  - Stop（録音停止）
  - Clear（ログ消去）
  - Export（JSON で結果をダウンロード）
- 表示
  - interim（暫定）テキスト領域
  - final（確定）テキスト領域（発話ターンごとに積む）
  - イベントログ（時刻、イベント種別、テキスト断片、レイテンシ指標）
- 設定
  - 言語: ja-JP をデフォルト（変更可能にしてもよい）
  - マイク入力ゲインはデフォルトでよい
  - 方式別の必要設定だけ簡単に
    - OpenAI: model（デフォルト gpt-4o-mini-transcribe か gpt-4o-transcribe を選べるように）
    - AWS: region（デフォルト ap-northeast-1 ）
- メトリクス（簡易で良い）
  - startTimestamp（録音開始）
  - firstInterimTimestamp（最初の中間結果が出た時刻）
  - firstFinalTimestamp（最初の確定結果が出た時刻）
  - 方式別に「録音開始から最初の中間結果までの ms」「録音開始から最初の確定結果までの ms」を表示
  - 発話ターンごとに delta/completed を紐づけて時系列に保存

音声取り扱い（共通方針）

- ブラウザでマイクを取り、PCM 16-bit little-endian mono に変換してストリーミング送信する
- サンプルレート
  - OpenAI Realtime: 24000 Hz にリサンプルして送る
  - Amazon Transcribe: 16000 Hz にリサンプルして送る（標準的な設定）
- 実装簡略化のため
  - AudioWorklet が大変なら ScriptProcessorNode でよい（非推奨だが検証目的なので OK）
  - リサンプルは線形補間など簡易でよい

方式 1: Web Speech API（フロントのみ）

- window.SpeechRecognition || window.webkitSpeechRecognition を使う
- recognition.lang = "ja-JP"
- recognition.continuous = true
- recognition.interimResults = true
- onresult で
  - isFinal=false の結果は interim に表示更新
  - isFinal=true の結果は final リストに追加し、interim をクリア
- onerror, onend も UI に出す

方式 2: OpenAI Realtime API（バックエンド中継）

- バックエンドが OpenAI Realtime に WebSocket 接続（Authorization ヘッダに OPENAI_API_KEY）
- 接続 URL は Realtime WebSocket の形式（モデルをクエリで指定）
- セッション初期化として session.update を送る
  - audio.input.format: type audio/pcm, rate 24000
  - audio.input.transcription.model: gpt-4o-mini-transcribe など
  - turn_detection はデフォルト有効のままでよい（サーバ VAD に任せる）
- フロント -> バックエンド
  - /ws/openai に接続して、PCM チャンクをバイナリ or base64 で送る（設計は任せるが最小で）
- バックエンド -> OpenAI
  - 受け取った PCM を base64 にして input_audio_buffer.append イベントで送る
- OpenAI -> バックエンド -> フロント
  - conversation.item.input_audio_transcription.delta は interim に反映
  - conversation.item.input_audio_transcription.completed は final に追加
  - フロントへは {type, text, item_id, ts} の JSON で通知
- Stop 時
  - フロントから stop を送ったら、必要なら input_audio_buffer.commit を送って終了処理
  - その後 WebSocket をクローズ

方式 3: Amazon Transcribe（バックエンド中継）

- バックエンドで TranscribeStreamingClient + StartStreamTranscriptionCommand を使う
- 設定
  - LanguageCode: ja-JP（固定でよい）
  - MediaEncoding: pcm
  - MediaSampleRateHertz: 16000
- フロント -> バックエンド
  - /ws/aws に接続して PCM チャンクを送る
- バックエンド
  - 受け取った PCM を async iterable に流し込み、StartStreamTranscriptionCommand に渡す
  - 返ってくる TranscriptEvent を読み取り
    - partial は interim に反映
    - final は final に追加
  - フロントへ {type, text, ts} の JSON で通知
- Stop 時
  - async iterable を閉じてストリームを終了

環境変数

- ルートに .env.example を置く
- OpenAI
  - OPENAI_API_KEY=
  - OPENAI_REALTIME_MODEL=（例: gpt-4o-mini-transcribe）
- AWS
  - AWS_ACCESS_KEY_ID=
  - AWS_SECRET_ACCESS_KEY=
  - AWS_REGION=ap-northeast-1

起動手順（README に記載）

- pnpm install
- pnpm dev
  - フロント: http://localhost:5173
  - バックエンド: http://localhost:8787（例、任意）
- 初回アクセスでマイク許可が必要なことを明記

受け入れ条件

- 3 つの方式すべてで、Start/Stop によりリアルタイムに文字が出る
- interim と final が分かれて表示される
- Export で JSON がダウンロードでき、方式名、タイムスタンプ、イベント列、final 全文が入っている
- エラー時（キー未設定、接続失敗、マイク拒否）に画面に分かるメッセージが出る

実装メモ

- OpenAI の transcription は conversation.item.input_audio_transcription.delta / completed を使う
- OpenAI の音声送信は input_audio_buffer.append を使う
- Amazon Transcribe は @aws-sdk/client-transcribe-streaming を使う（フロントから AWS へ直接はしない）
- UI は見た目より検証しやすさ優先（ログと Export が重要）
