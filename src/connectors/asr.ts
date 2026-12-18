import { createWriteStream } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { splitAudio } from './audio-split.js';
import type { TranscriptWord } from './word-align.js';

/**
 * Speech-to-text through any self-hosted OpenAI-compatible Whisper endpoint
 * (Speaches, faster-whisper-server, whisper.cpp server, ...). The endpoint
 * returns word timestamps; matching the words to the book happens here.
 */
export interface AsrConfig {
  /** OpenAI-compatible transcription endpoint (`ASR_URL`). */
  url: string;
  /** Optional bearer token (`ASR_API_KEY`). */
  apiKey: string;
  /** Transcription model name (`ASR_MODEL`). */
  model: string;
  /** Refuse files larger than this: the endpoint may cap uploads. */
  maxBytes: number;
}

export interface AsrSource {
  url: string;
  headers: Record<string, string>;
}

const DEFAULT_MAX_BYTES = 100 * 1024 * 1024;
// Sanity cap on what we are willing to write to disk before splitting.
const MAX_DOWNLOAD_BYTES = 4 * 1024 * 1024 * 1024;

export function asrConfigFromEnv(env: NodeJS.ProcessEnv = process.env): AsrConfig {
  return {
    url: asrEndpointUrl(env.ASR_URL ?? ''),
    apiKey: env.ASR_API_KEY ?? '',
    model: env.ASR_MODEL ?? 'whisper-1',
    maxBytes: positiveNumber(env.ASR_MAX_BYTES, DEFAULT_MAX_BYTES),
  };
}

/** Accept a server base URL (`/`, `/v1`) or the full transcription endpoint. */
export function asrEndpointUrl(raw: string): string {
  const url = raw.trim().replace(/\/+$/, '');
  if (!url || url.endsWith('/audio/transcriptions')) return url;
  return `${url.endsWith('/v1') ? url : `${url}/v1`}/audio/transcriptions`;
}

/** `Number('')` is 0 and `Number('abc')` is NaN: both would break chunking. */
function positiveNumber(raw: string | undefined, fallback: number): number {
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

export type Fetch = typeof fetch;

function authHeaders(config: AsrConfig): Record<string, string> {
  return config.apiKey ? { authorization: `Bearer ${config.apiKey}` } : {};
}

/** True when an endpoint is configured and reachable (a 4xx still means it answers). */
export async function asrReady(config: AsrConfig, fetchImpl: Fetch = fetch): Promise<boolean> {
  if (!config.url) return false;
  const models = config.url.replace(/\/audio\/transcriptions$/, '/models');
  try {
    return (await fetchImpl(models, {
      headers: authHeaders(config),
      signal: AbortSignal.timeout(5000),
    })).status < 500;
  } catch {
    return false;
  }
}

/**
 * Times for every word in one audio file, relative to that file's start.
 * Throws with an actionable message when the file cannot be transcribed.
 */
export async function transcribe(
  config: AsrConfig,
  source: AsrSource,
  fetchImpl: Fetch = fetch
): Promise<TranscriptWord[]> {
  if (!config.url) throw new Error('ASR_URL is not set; point it at an OpenAI-compatible Whisper endpoint');
  const dir = await mkdtemp(join(tmpdir(), 'crosspoint-asr-'));
  try {
    const file = join(dir, 'source');
    const size = await downloadTo(source, file, fetchImpl);
    if (size <= config.maxBytes) {
      return postAudio(config, await readFile(file), fileName(source.url), fetchImpl);
    }
    // An audiobook chapter fits, a 20-hour m4b may not: split so the endpoint
    // sees several small uploads instead of refusing the book.
    const words: TranscriptWord[] = [];
    for (const chunk of await splitAudio(file, dir, config.maxBytes)) {
      const bytes = await readFile(chunk.path);
      if (bytes.byteLength > config.maxBytes) throw tooBig(bytes.byteLength, config.maxBytes);
      for (const word of await postAudio(config, bytes, 'audio.mp3', fetchImpl)) {
        words.push({ ...word, startMs: word.startMs + chunk.offsetMs, endMs: word.endMs + chunk.offsetMs });
      }
    }
    return words;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function postAudio(
  config: AsrConfig, bytes: Uint8Array, name: string, fetchImpl: Fetch
): Promise<TranscriptWord[]> {
  const form = new FormData();
  form.set('file', new Blob([new Uint8Array(bytes)], { type: 'application/octet-stream' }), name);
  form.set('model', config.model);
  form.set('response_format', 'verbose_json');
  form.append('timestamp_granularities[]', 'word');
  const response = await fetchImpl(config.url, {
    method: 'POST',
    headers: authHeaders(config),
    body: form,
  });
  if (!response.ok) throw new Error(`Whisper endpoint transcription failed (${response.status}): ${(await response.text()).slice(0, 500)}`);
  const body = (await response.json()) as { words?: { word?: string; start?: number; end?: number }[] };
  // An empty list is valid: a silent intro or music-only track yields no words.
  // Only a missing/malformed field means the server ignored word timestamps.
  if (!Array.isArray(body.words)) {
    throw new Error(`Whisper endpoint returned no word timestamps for ${name}; model ${config.model} must support verbose_json word timestamps`);
  }
  return body.words
    .map(w => ({ word: w.word ?? '', startMs: Math.round((w.start ?? 0) * 1000), endMs: Math.round((w.end ?? 0) * 1000) }))
    .filter(w => w.word && w.endMs > w.startMs);
}

/** Streams the audio to disk (an audiobook must not sit in memory) and returns its size. */
async function downloadTo(source: AsrSource, file: string, fetchImpl: Fetch): Promise<number> {
  const response = await fetchImpl(source.url, { headers: source.headers });
  if (!response.ok || !response.body) throw new Error(`audio download failed (${response.status})`);
  const declared = Number(response.headers.get('content-length') ?? 0);
  if (declared > MAX_DOWNLOAD_BYTES) throw tooBig(declared, MAX_DOWNLOAD_BYTES);
  let size = 0;
  const counter = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      size += chunk.length;
      callback(size > MAX_DOWNLOAD_BYTES ? tooBig(size, MAX_DOWNLOAD_BYTES) : null, chunk);
    },
  });
  await pipeline(Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0]), counter, createWriteStream(file));
  return size;
}

function fileName(url: string): string {
  try {
    return decodeURIComponent(new URL(url).pathname.split('/').pop() || 'audio.mp3');
  } catch {
    return 'audio.mp3';
  }
}

function tooBig(size: number, max: number): Error {
  const mb = (n: number) => `${Math.round(n / (1024 * 1024))} MiB`;
  return new Error(
    `audio file is ${mb(size)}, over the ${mb(max)} transcription limit; install ffmpeg so it can be split, or split the audiobook into files in Audiobookshelf`
  );
}
