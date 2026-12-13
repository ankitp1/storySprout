import { defineConfig } from 'vite'
import fs from 'node:fs'
import path from 'node:path'
import react from '@vitejs/plugin-react'
import legacy from '@vitejs/plugin-legacy'

// Public Cloudflare R2 mirror used by the legacy iOS 9 player (public/legacy.html).
// legacy.html falls back to Google Drive automatically if catalog.json is unavailable.
if (!process.env.VITE_LEGACY_CDN_URL) {
  process.env.VITE_LEGACY_CDN_URL = 'https://pub-e0e65d50b84d4418b9f6dd9004854234.r2.dev'
}

function stampLegacyAppCache() {
  return {
    name: 'stamp-legacy-appcache',
    closeBundle() {
      const outFile = path.resolve('dist', 'legacy.appcache')
      if (fs.existsSync(outFile)) {
        const content = fs.readFileSync(outFile, 'utf8')
        const stamped = content.replace(
          /# storysprout-legacy-.*/,
          `# storysprout-legacy-${Date.now()}`
        )
        fs.writeFileSync(outFile, stamped, 'utf8')
      }
    }
  }
}

// https://vite.dev/config/
export default defineConfig({
  plugins: [
    react(),
    legacy({
      targets: ['iOS >= 9', 'Chrome >= 49', 'Firefox >= 52', 'Safari >= 9'],
      polyfills: true,
    }),
    stampLegacyAppCache()
  ],
  test: {
    globals: true,
    environment: 'jsdom',
    setupFiles: ['./src/setupTests.js'],
  }
})
