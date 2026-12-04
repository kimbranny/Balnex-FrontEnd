// Vercel Serverless Function: POST/GET /api/upload-metadata. All logic lives in server/uploadMetadata.js.
// Requires the PINATA_JWT environment variable (server-side only; no VITE_ prefix). See docs/DEPLOYMENT.md.
import { createHandler } from "../server/uploadMetadata.js";

export default createHandler();
