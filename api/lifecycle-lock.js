// Vercel Serverless Function: GET/POST /api/lifecycle-lock. All logic lives in server/lifecycleLock.js.
// Requires UPSTASH_REDIS_REST_URL + UPSTASH_REDIS_REST_TOKEN (or the Vercel KV equivalents), server-side only. See docs/DEPLOYMENT.md.
import { createHandler } from "../server/lifecycleLock.js";

export default createHandler();
