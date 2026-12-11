/** First retry wait for a dropped live pipe; each later retry waits twice as long. */
export const LIVE_PIPE_RETRY_MS = 500;
/** A short outage gets a few bounded chances before the call falls back to turn-based calling. */
export const LIVE_PIPE_MAX_RETRIES = 3;
