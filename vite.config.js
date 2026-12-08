import { execSync } from 'node:child_process'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

// Only the commit hash and branch name of this build are exposed to the page (shown in the footer). Nothing else from
// the environment is passed through. Vercel supplies them as system variables; locally the Git checkout is used.
function gitValue(command) {
  try {
    return execSync(command, { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim()
  } catch {
    return ''
  }
}
const build = {
  sha: process.env.VERCEL_GIT_COMMIT_SHA || gitValue('git rev-parse HEAD'),
  ref: process.env.VERCEL_GIT_COMMIT_REF || gitValue('git rev-parse --abbrev-ref HEAD'),
}

// https://vite.dev/config/
export default defineConfig({
  plugins: [react()],
  define: { __BALNEX_BUILD__: JSON.stringify(build) },
})
