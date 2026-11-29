import { configDefaults, defineConfig } from 'vitest/config';

// The app's tests run from app/ with its own setup (jsdom), not here.
export default defineConfig({
  // Tests stay offline: without this the default metadata API (metadata.dev) would be asked for real.
  // Hardcover request spacing is off so tests don't wait.
  test: { exclude: [...configDefaults.exclude, 'app/**'], env: { METADATA_API: 'false', HARDCOVER_MIN_GAP_MS: '0' } },
});
