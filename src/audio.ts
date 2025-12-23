export type AudioStreamController = {
  stop: () => Promise<void>;
};

type StartAudioStreamOptions = {
  targetSampleRate: number;
  onChunk: (chunk: ArrayBuffer) => void;
  onError: (error: string) => void;
};

const clampSample = (value: number) => Math.max(-1, Math.min(1, value));

const resampleLinear = (
  input: Float32Array,
  inputRate: number,
  targetRate: number
) => {
  if (inputRate === targetRate) return input;
  const ratio = inputRate / targetRate;
  const outputLength = Math.max(1, Math.round(input.length / ratio));
  const output = new Float32Array(outputLength);

  for (let i = 0; i < outputLength; i += 1) {
    const position = i * ratio;
    const left = Math.floor(position);
    const right = Math.min(left + 1, input.length - 1);
    const fraction = position - left;
    output[i] = input[left] * (1 - fraction) + input[right] * fraction;
  }

  return output;
};

const floatTo16BitPCM = (input: Float32Array) => {
  const buffer = new ArrayBuffer(input.length * 2);
  const view = new DataView(buffer);
  for (let i = 0; i < input.length; i += 1) {
    const sample = clampSample(input[i]);
    const value = sample < 0 ? sample * 0x8000 : sample * 0x7fff;
    view.setInt16(i * 2, value, true);
  }
  return buffer;
};

export const startAudioStream = async ({
  targetSampleRate,
  onChunk,
  onError
}: StartAudioStreamOptions): Promise<AudioStreamController> => {
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    const audioContext = new AudioContext();
    const source = audioContext.createMediaStreamSource(stream);
    const processor = audioContext.createScriptProcessor(4096, 1, 1);

    processor.onaudioprocess = (event) => {
      const inputBuffer = event.inputBuffer.getChannelData(0);
      const resampled = resampleLinear(
        inputBuffer,
        audioContext.sampleRate,
        targetSampleRate
      );
      const pcm = floatTo16BitPCM(resampled);
      onChunk(pcm);
    };

    source.connect(processor);
    processor.connect(audioContext.destination);

    const stop = async () => {
      processor.disconnect();
      source.disconnect();
      stream.getTracks().forEach((track) => track.stop());
      await audioContext.close();
    };

    return { stop };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    onError(message);
    throw error;
  }
};
