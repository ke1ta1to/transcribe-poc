import "dotenv/config";
import express from "express";
import http from "http";
import path from "path";
import { fileURLToPath } from "url";
import { WebSocket, WebSocketServer } from "ws";
import {
  TranscribeStreamingClient,
  StartStreamTranscriptionCommand
} from "@aws-sdk/client-transcribe-streaming";
import type { LanguageCode } from "@aws-sdk/client-transcribe-streaming";

const PORT = Number(process.env.PORT ?? 8787);
const OPENAI_API_KEY = process.env.OPENAI_API_KEY ?? "";
const OPENAI_REALTIME_MODEL =
  process.env.OPENAI_REALTIME_MODEL ?? "gpt-4o-mini-realtime-preview";
const OPENAI_TRANSCRIBE_MODEL =
  process.env.OPENAI_TRANSCRIBE_MODEL ?? "gpt-4o-mini-transcribe";
const AWS_REGION = process.env.AWS_REGION ?? "ap-northeast-1";

const app = express();
const server = http.createServer(app);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const distPath = path.resolve(__dirname, "../dist");

app.use(express.static(distPath));

app.get("/", (_req, res) => {
  res.sendFile(path.join(distPath, "index.html"), (err) => {
    if (err) {
      res.json({ ok: true });
    }
  });
});

const sendJson = (ws: WebSocket, payload: Record<string, unknown>) => {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(payload));
  }
};

const createAudioStream = () => {
  let closed = false;
  const queue: Uint8Array[] = [];
  const resolvers: Array<(value: IteratorResult<{ AudioEvent: { AudioChunk: Uint8Array } }>) => void> = [];

  const push = (chunk: Uint8Array) => {
    if (closed) return;
    if (resolvers.length > 0) {
      const resolve = resolvers.shift();
      if (resolve) {
        resolve({ value: { AudioEvent: { AudioChunk: chunk } }, done: false });
      }
    } else {
      queue.push(chunk);
    }
  };

  const close = () => {
    closed = true;
    while (resolvers.length > 0) {
      const resolve = resolvers.shift();
      if (resolve) {
        resolve({ value: undefined, done: true });
      }
    }
  };

  const iterator = async function* () {
    while (true) {
      if (queue.length > 0) {
        const chunk = queue.shift();
        if (chunk) {
          yield { AudioEvent: { AudioChunk: chunk } };
        }
        continue;
      }
      if (closed) {
        return;
      }
      const next = await new Promise<IteratorResult<{ AudioEvent: { AudioChunk: Uint8Array } }>>(
        (resolve) => resolvers.push(resolve)
      );
      if (next.done) {
        return;
      }
      yield next.value;
    }
  };

  return { push, close, iterator };
};

const openAiWss = new WebSocketServer({ noServer: true });
openAiWss.on("connection", (client) => {
  let openAiSocket: WebSocket | null = null;
  let ready = false;
  let realtimeModel = OPENAI_REALTIME_MODEL;
  let transcriptionModel = OPENAI_TRANSCRIBE_MODEL;

  const connectOpenAi = () => {
    if (!OPENAI_API_KEY) {
      sendJson(client, {
        type: "error",
        message: "OPENAI_API_KEY が設定されていません。"
      });
      client.close();
      return;
    }

    const url = `wss://api.openai.com/v1/realtime?model=${realtimeModel}`;
    openAiSocket = new WebSocket(url, {
      headers: {
        Authorization: `Bearer ${OPENAI_API_KEY}`
      }
    });

    openAiSocket.on("open", () => {
      ready = true;
      console.log("[openai] connected");
      sendJson(client, { type: "open", text: "OpenAI に接続しました" });
      openAiSocket?.send(
        JSON.stringify({
          type: "session.update",
          session: {
            type: "realtime",
            audio: {
              input: {
                format: {
                  type: "audio/pcm",
                  rate: 24000
                },
                transcription: {
                  model: transcriptionModel
                }
              }
            }
          }
        })
      );
    });

    openAiSocket.on("message", (data) => {
      try {
        const event = JSON.parse(data.toString()) as Record<string, unknown>;
        const type = event.type as string | undefined;
        if (
          type === "conversation.item.input_audio_transcription.delta" ||
          type === "conversation.item.input_audio_transcription.completed"
        ) {
          const text =
            (event.delta as string) ||
            (event.text as string) ||
            (event.transcript as string) ||
            (event.delta && typeof event.delta === "object"
              ? (event.delta as { text?: string }).text
              : "") ||
            "";
          sendJson(client, {
            type: type.endsWith(".delta") ? "interim" : "final",
            text,
            item_id: event.item_id ?? event.conversation_item_id,
            ts: Date.now()
          });
        } else if (type === "error") {
          const errorMessage =
            (event.error && typeof event.error === "object"
              ? (event.error as { message?: string }).message
              : undefined) ??
            (event.message as string) ??
            "OpenAI でエラーが発生しました。";
          console.error("[openai] error event:", event);
          sendJson(client, {
            type: "error",
            message: errorMessage
          });
        }
      } catch {
        sendJson(client, {
          type: "error",
          message: "OpenAI のイベント解析に失敗しました。"
        });
      }
    });

    openAiSocket.on("close", (code, reason) => {
      ready = false;
      const reasonText = reason?.toString() || "";
      console.warn("[openai] closed:", code, reasonText);
      if (code !== 1000) {
        sendJson(client, {
          type: "error",
          message: `OpenAI 接続が切断されました: ${code} ${reasonText}`.trim()
        });
      }
      sendJson(client, { type: "close", text: "OpenAI 接続が終了しました" });
    });

    openAiSocket.on("error", (error) => {
      console.error("[openai] socket error:", error);
      sendJson(client, {
        type: "error",
        message: "OpenAI との接続でエラーが発生しました。"
      });
    });
  };

  client.on("message", (data, isBinary) => {
    if (!isBinary) {
      try {
        const message = JSON.parse(data.toString()) as {
          type: string;
          transcriptionModel?: string;
        };
        if (message.type === "config") {
          transcriptionModel =
            message.transcriptionModel ?? OPENAI_TRANSCRIBE_MODEL;
          connectOpenAi();
          return;
        }
        if (message.type === "stop") {
          if (ready) {
            openAiSocket?.send(
              JSON.stringify({ type: "input_audio_buffer.commit" })
            );
          }
          openAiSocket?.close();
          return;
        }
      } catch {
        sendJson(client, {
          type: "error",
          message: "OpenAI 設定の解析に失敗しました。"
        });
      }
      return;
    }

    if (ready && openAiSocket && openAiSocket.readyState === WebSocket.OPEN) {
      const chunk = Buffer.from(data as Buffer);
      const base64 = chunk.toString("base64");
      openAiSocket.send(
        JSON.stringify({
          type: "input_audio_buffer.append",
          audio: base64
        })
      );
    }
  });

  client.on("close", () => {
    openAiSocket?.close();
  });
});

const awsWss = new WebSocketServer({ noServer: true });
awsWss.on("connection", (client) => {
  const audioStream = createAudioStream();
  let active = true;
  let transcriptionStarted = false;
  let region = AWS_REGION;
  let language: LanguageCode = "ja-JP";

  const startTranscription = async () => {
    if (transcriptionStarted) return;
    transcriptionStarted = true;
    const transcribeClient = new TranscribeStreamingClient({ region });

    try {
      const command = new StartStreamTranscriptionCommand({
        LanguageCode: language,
        MediaEncoding: "pcm",
        MediaSampleRateHertz: 16000,
        AudioStream: audioStream.iterator()
      });

      const response = await transcribeClient.send(command);
      sendJson(client, { type: "open", text: "AWS Transcribe に接続しました" });

      for await (const event of response.TranscriptResultStream ?? []) {
        if (!active) break;
        const results = event.TranscriptEvent?.Transcript?.Results ?? [];
        for (const result of results) {
          const text = result.Alternatives?.[0]?.Transcript ?? "";
          if (!text) continue;
          sendJson(client, {
            type: result.IsPartial ? "interim" : "final",
            text,
            ts: Date.now()
          });
        }
      }
    } catch (error) {
      sendJson(client, {
        type: "error",
        message:
          error instanceof Error
            ? error.message
            : "AWS Transcribe でエラーが発生しました。"
      });
    } finally {
      audioStream.close();
      active = false;
      sendJson(client, { type: "close", text: "AWS 接続が終了しました" });
    }
  };

  client.on("message", (data, isBinary) => {
    if (!isBinary) {
      try {
        const message = JSON.parse(data.toString()) as {
          type: string;
          region?: string;
          language?: string;
        };
        if (message.type === "config") {
          region = message.region ?? AWS_REGION;
          language = (message.language ?? "ja-JP") as LanguageCode;
          startTranscription();
          return;
        }
        if (message.type === "stop") {
          active = false;
          audioStream.close();
          return;
        }
      } catch {
        sendJson(client, {
          type: "error",
          message: "AWS 設定の解析に失敗しました。"
        });
      }
      return;
    }

    if (!active) return;
    const chunk = new Uint8Array(data as Buffer);
    audioStream.push(chunk);
  });

  client.on("close", () => {
    active = false;
    audioStream.close();
  });
});

server.listen(PORT, () => {
  console.log(`Backend listening on http://localhost:${PORT}`);
});

server.on("upgrade", (req, socket, head) => {
  const { url } = req;
  if (url?.startsWith("/ws/openai")) {
    openAiWss.handleUpgrade(req, socket, head, (ws) => {
      openAiWss.emit("connection", ws, req);
    });
    return;
  }
  if (url?.startsWith("/ws/aws")) {
    awsWss.handleUpgrade(req, socket, head, (ws) => {
      awsWss.emit("connection", ws, req);
    });
    return;
  }
  socket.destroy();
});
