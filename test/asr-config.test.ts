import { expect, it } from 'vitest';
import { asrConfigFromEnv } from '../src/connectors/asr.js';

const DEFAULT_MAX_BYTES = 100 * 1024 * 1024;

it('falls back to the default upload cap when ASR_MAX_BYTES is empty or junk', () => {
  // Number('') is 0 and Number('abc') is NaN; either would break ffmpeg chunking.
  expect(asrConfigFromEnv({ ASR_MAX_BYTES: '' }).maxBytes).toBe(DEFAULT_MAX_BYTES);
  expect(asrConfigFromEnv({ ASR_MAX_BYTES: 'abc' }).maxBytes).toBe(DEFAULT_MAX_BYTES);
  expect(asrConfigFromEnv({}).maxBytes).toBe(DEFAULT_MAX_BYTES);
  expect(asrConfigFromEnv({ ASR_MAX_BYTES: '1000' }).maxBytes).toBe(1000);
});

it('accepts a Whisper server base URL, /v1 URL, or full endpoint', () => {
  const endpoint = 'http://whisper:8000/v1/audio/transcriptions';
  expect(asrConfigFromEnv({}).url).toBe('');
  expect(asrConfigFromEnv({ ASR_URL: 'http://whisper:8000' }).url).toBe(endpoint);
  expect(asrConfigFromEnv({ ASR_URL: 'http://whisper:8000/v1/' }).url).toBe(endpoint);
  expect(asrConfigFromEnv({ ASR_URL: endpoint }).url).toBe(endpoint);
  expect(asrConfigFromEnv({ ASR_API_KEY: 'secret' }).apiKey).toBe('secret');
});
