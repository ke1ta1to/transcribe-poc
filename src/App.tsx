import { useMemo, useRef, useState } from "react";
import { startAudioStream, type AudioStreamController } from "./audio";

const ENGINES = [
  { id: "webspeech", label: "Web Speech API" },
  { id: "openai", label: "OpenAI Realtime" },
  { id: "aws", label: "Amazon Transcribe" }
] as const;

type Engine = (typeof ENGINES)[number]["id"];

type LogEvent = {
  ts: number;
  type: string;
  text?: string;
  latencyMs?: number;
  itemId?: string;
};

type FinalItem = {
  ts: number;
  text: string;
  itemId?: string;
};

const defaultOpenAiModel = "gpt-4o-mini-transcribe";
const defaultAwsRegion = "ap-northeast-1";

const formatTime = (ts: number) =>
  new Date(ts).toLocaleTimeString("ja-JP", {
    hour12: false,
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    fractionalSecondDigits: 3
  });

const buildWsBase = () => {
  const envBase = import.meta.env.VITE_WS_BASE as string | undefined;
  if (envBase) return envBase;
  const protocol = window.location.protocol === "https:" ? "wss" : "ws";
  return `${protocol}://${window.location.hostname}:8787`;
};

const App = () => {
  const [engine, setEngine] = useState<Engine>("webspeech");
  const [language, setLanguage] = useState("ja-JP");
  const [openAiModel, setOpenAiModel] = useState(defaultOpenAiModel);
  const [awsRegion, setAwsRegion] = useState(defaultAwsRegion);
  const [isRunning, setIsRunning] = useState(false);
  const [interimText, setInterimText] = useState("");
  const [finalItems, setFinalItems] = useState<FinalItem[]>([]);
  const [events, setEvents] = useState<LogEvent[]>([]);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [metrics, setMetrics] = useState({
    startTimestamp: null as number | null,
    firstInterimTimestamp: null as number | null,
    firstFinalTimestamp: null as number | null
  });

  const wsRef = useRef<WebSocket | null>(null);
  const audioRef = useRef<AudioStreamController | null>(null);
  const recognitionRef = useRef<SpeechRecognition | null>(null);
  const startTimestampRef = useRef<number | null>(null);
  const firstInterimRef = useRef<number | null>(null);
  const firstFinalRef = useRef<number | null>(null);

  const wsBase = useMemo(() => buildWsBase(), []);

  const resetMetrics = () => {
    startTimestampRef.current = null;
    firstInterimRef.current = null;
    firstFinalRef.current = null;
    setMetrics({
      startTimestamp: null,
      firstInterimTimestamp: null,
      firstFinalTimestamp: null
    });
  };

  const resetSession = () => {
    setInterimText("");
    setFinalItems([]);
    setEvents([]);
    setErrorMessage(null);
    resetMetrics();
  };

  const appendLog = (entry: LogEvent) => {
    setEvents((prev) => [entry, ...prev]);
  };

  const recordInterim = (text: string, itemId?: string) => {
    const ts = Date.now();
    if (!firstInterimRef.current) {
      firstInterimRef.current = ts;
      setMetrics((prev) => ({ ...prev, firstInterimTimestamp: ts }));
    }
    setInterimText(text);
    appendLog({
      ts,
      type: "interim",
      text,
      itemId,
      latencyMs: startTimestampRef.current
        ? ts - startTimestampRef.current
        : undefined
    });
  };

  const recordFinal = (text: string, itemId?: string) => {
    const ts = Date.now();
    if (!firstFinalRef.current) {
      firstFinalRef.current = ts;
      setMetrics((prev) => ({ ...prev, firstFinalTimestamp: ts }));
    }
    setInterimText("");
    setFinalItems((prev) => [{ ts, text, itemId }, ...prev]);
    appendLog({
      ts,
      type: "final",
      text,
      itemId,
      latencyMs: startTimestampRef.current
        ? ts - startTimestampRef.current
        : undefined
    });
  };

  const recordInfo = (type: string, text?: string) => {
    const ts = Date.now();
    appendLog({ ts, type, text });
  };

  const recordError = (message: string) => {
    setErrorMessage(message);
    recordInfo("error", message);
  };

  const closeWs = () => {
    if (wsRef.current) {
      wsRef.current.close();
      wsRef.current = null;
    }
  };

  const stopAudio = async () => {
    if (audioRef.current) {
      await audioRef.current.stop();
      audioRef.current = null;
    }
  };

  const stopRecognition = () => {
    if (recognitionRef.current) {
      recognitionRef.current.stop();
      recognitionRef.current = null;
    }
  };

  const stopAll = async () => {
    closeWs();
    await stopAudio();
    stopRecognition();
    setIsRunning(false);
  };

  const startSession = () => {
    setErrorMessage(null);
    resetMetrics();
    const now = Date.now();
    startTimestampRef.current = now;
    setMetrics((prev) => ({ ...prev, startTimestamp: now }));
    recordInfo("start", "録音開始");
  };

  const startWebSpeech = () => {
    const SpeechRecognitionConstructor =
      window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SpeechRecognitionConstructor) {
      recordError("このブラウザは SpeechRecognition に対応していません。");
      return;
    }
    const recognition = new SpeechRecognitionConstructor();
    recognition.lang = language;
    recognition.continuous = true;
    recognition.interimResults = true;
    recognition.onresult = (event) => {
      let interim = "";
      for (let i = event.resultIndex; i < event.results.length; i += 1) {
        const result = event.results[i];
        const transcript = result[0]?.transcript ?? "";
        if (result.isFinal) {
          recordFinal(transcript);
        } else {
          interim += transcript;
        }
      }
      if (interim) {
        recordInterim(interim);
      }
    };
    recognition.onerror = () => {
      recordError("SpeechRecognition でエラーが発生しました。");
    };
    recognition.onend = () => {
      recordInfo("end", "SpeechRecognition が終了しました");
    };
    recognition.start();
    recognitionRef.current = recognition;
  };

  const startOpenAi = async () => {
    const ws = new WebSocket(`${wsBase}/ws/openai`);
    wsRef.current = ws;

    ws.onopen = async () => {
      ws.send(
        JSON.stringify({
          type: "config",
          transcriptionModel: openAiModel,
          language
        })
      );
      try {
        audioRef.current = await startAudioStream({
          targetSampleRate: 24000,
          onChunk: (chunk) => {
            if (ws.readyState === WebSocket.OPEN) {
              ws.send(chunk);
            }
          },
          onError: (message) => recordError(message)
        });
      } catch {
        await stopAll();
      }
    };

    ws.onmessage = (event) => {
      try {
        const data = JSON.parse(event.data as string) as {
          type: string;
          text?: string;
          item_id?: string;
          ts?: number;
          message?: string;
        };
        if (data.type === "interim") {
          recordInterim(data.text ?? "", data.item_id);
        } else if (data.type === "final") {
          recordFinal(data.text ?? "", data.item_id);
        } else if (data.type === "error") {
          recordError(data.message ?? "OpenAI でエラーが発生しました。");
        } else {
          recordInfo(data.type, data.text ?? data.message);
        }
      } catch (error) {
        recordError("OpenAI の受信データ解析に失敗しました。");
      }
    };

    ws.onerror = () => {
      recordError("OpenAI WebSocket に接続できませんでした。");
    };

    ws.onclose = () => {
      recordInfo("close", "OpenAI WebSocket が切断されました");
    };
  };

  const startAws = async () => {
    const ws = new WebSocket(`${wsBase}/ws/aws`);
    wsRef.current = ws;

    ws.onopen = async () => {
      ws.send(
        JSON.stringify({
          type: "config",
          language,
          region: awsRegion
        })
      );
      try {
        audioRef.current = await startAudioStream({
          targetSampleRate: 16000,
          onChunk: (chunk) => {
            if (ws.readyState === WebSocket.OPEN) {
              ws.send(chunk);
            }
          },
          onError: (message) => recordError(message)
        });
      } catch {
        await stopAll();
      }
    };

    ws.onmessage = (event) => {
      try {
        const data = JSON.parse(event.data as string) as {
          type: string;
          text?: string;
          ts?: number;
          message?: string;
        };
        if (data.type === "interim") {
          recordInterim(data.text ?? "");
        } else if (data.type === "final") {
          recordFinal(data.text ?? "");
        } else if (data.type === "error") {
          recordError(data.message ?? "AWS でエラーが発生しました。");
        } else {
          recordInfo(data.type, data.text ?? data.message);
        }
      } catch {
        recordError("AWS の受信データ解析に失敗しました。");
      }
    };

    ws.onerror = () => {
      recordError("AWS WebSocket に接続できませんでした。");
    };

    ws.onclose = () => {
      recordInfo("close", "AWS WebSocket が切断されました");
    };
  };

  const handleStart = async () => {
    if (isRunning) return;
    resetSession();
    startSession();
    setIsRunning(true);

    if (engine === "webspeech") {
      startWebSpeech();
      return;
    }

    if (engine === "openai") {
      await startOpenAi();
      return;
    }

    await startAws();
  };

  const handleStop = async () => {
    if (!isRunning) return;
    if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify({ type: "stop" }));
    }
    await stopAll();
    recordInfo("stop", "録音停止");
  };

  const handleClear = () => {
    if (isRunning) return;
    resetSession();
  };

  const handleExport = () => {
    const exportData = {
      engine,
      config: {
        language,
        openAiModel,
        awsRegion
      },
      startTimestamp: metrics.startTimestamp,
      firstInterimTimestamp: metrics.firstInterimTimestamp,
      firstFinalTimestamp: metrics.firstFinalTimestamp,
      events: [...events].reverse(),
      finalText: [...finalItems]
        .reverse()
        .map((item) => item.text)
        .join(""),
      finalItems: [...finalItems].reverse()
    };

    const blob = new Blob([JSON.stringify(exportData, null, 2)], {
      type: "application/json"
    });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = `transcription-${engine}-${Date.now()}.json`;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    URL.revokeObjectURL(url);
  };

  const metricsView = {
    startLatency:
      metrics.startTimestamp && metrics.firstInterimTimestamp
        ? metrics.firstInterimTimestamp - metrics.startTimestamp
        : null,
    finalLatency:
      metrics.startTimestamp && metrics.firstFinalTimestamp
        ? metrics.firstFinalTimestamp - metrics.startTimestamp
        : null
  };

  return (
    <div className="app">
      <header className="header">
        <h1>リアルタイム文字起こし 比較</h1>
      </header>

      <section className="panel tabs">
        {ENGINES.map((item) => (
          <button
            key={item.id}
            type="button"
            className={`tab ${engine === item.id ? "active" : ""}`}
            onClick={() => !isRunning && setEngine(item.id)}
            disabled={isRunning}
          >
            {item.label}
          </button>
        ))}
      </section>

      <section className="panel controls">
        <div className="button-row">
          <button type="button" className="primary" onClick={handleStart}>
            Start
          </button>
          <button type="button" className="ghost" onClick={handleStop}>
            Stop
          </button>
          <button
            type="button"
            className="ghost"
            onClick={handleClear}
            disabled={isRunning}
          >
            Clear
          </button>
          <button type="button" className="ghost" onClick={handleExport}>
            Export JSON
          </button>
        </div>

        <div className="settings">
          <label>
            <span>言語</span>
            <input
              value={language}
              onChange={(event) => setLanguage(event.target.value)}
              placeholder="ja-JP"
              disabled={isRunning}
            />
          </label>
          {engine === "openai" && (
            <label>
              <span>OpenAI transcription model</span>
              <select
                value={openAiModel}
                onChange={(event) => setOpenAiModel(event.target.value)}
                disabled={isRunning}
              >
                <option value="gpt-4o-mini-transcribe">
                  gpt-4o-mini-transcribe
                </option>
                <option value="gpt-4o-transcribe">gpt-4o-transcribe</option>
              </select>
            </label>
          )}
          {engine === "aws" && (
            <label>
              <span>AWS region</span>
              <input
                value={awsRegion}
                onChange={(event) => setAwsRegion(event.target.value)}
                placeholder={defaultAwsRegion}
                disabled={isRunning}
              />
            </label>
          )}
        </div>
      </section>

      {errorMessage && (
        <section className="panel error">{errorMessage}</section>
      )}

      <section className="panel metrics">
        <div>
          <p className="label">録音開始</p>
          <p className="value">
            {metrics.startTimestamp ? formatTime(metrics.startTimestamp) : "-"}
          </p>
        </div>
        <div>
          <p className="label">最初の interim</p>
          <p className="value">
            {metrics.firstInterimTimestamp
              ? formatTime(metrics.firstInterimTimestamp)
              : "-"}
          </p>
          <p className="delta">
            {metricsView.startLatency !== null
              ? `${metricsView.startLatency} ms`
              : "-"}
          </p>
        </div>
        <div>
          <p className="label">最初の final</p>
          <p className="value">
            {metrics.firstFinalTimestamp
              ? formatTime(metrics.firstFinalTimestamp)
              : "-"}
          </p>
          <p className="delta">
            {metricsView.finalLatency !== null
              ? `${metricsView.finalLatency} ms`
              : "-"}
          </p>
        </div>
      </section>

      <section className="grid">
        <div className="panel transcript">
          <h2>Interim</h2>
          <div className="interim">{interimText || "(まだ入力がありません)"}</div>
        </div>
        <div className="panel transcript">
          <h2>Final</h2>
          <ul className="final-list">
            {finalItems.length === 0 && (
              <li className="empty">(確定結果はまだありません)</li>
            )}
            {finalItems.map((item, index) => (
              <li key={`${item.ts}-${index}`}> {item.text}</li>
            ))}
          </ul>
        </div>
      </section>

      <section className="panel log">
        <div className="log-header">
          <h2>イベントログ</h2>
          <span>{events.length} 件</span>
        </div>
        <div className="log-list">
          {events.length === 0 && <p>ログがまだありません。</p>}
          {events.map((eventItem, index) => (
            <div key={`${eventItem.ts}-${index}`} className="log-row">
              <span className="time">{formatTime(eventItem.ts)}</span>
              <span className="type">{eventItem.type}</span>
              <span className="text">{eventItem.text ?? "-"}</span>
              <span className="latency">
                {eventItem.latencyMs !== undefined
                  ? `${eventItem.latencyMs} ms`
                  : "-"}
              </span>
            </div>
          ))}
        </div>
      </section>
    </div>
  );
};

export default App;
