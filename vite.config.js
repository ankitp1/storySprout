import { defineConfig } from 'vite'
import fs from 'node:fs'
import path from 'node:path'
import react from '@vitejs/plugin-react'
import legacy from '@vitejs/plugin-legacy'

if (!process.env.VITE_LEGACY_CDN_URL) {
  process.env.VITE_LEGACY_CDN_URL = ''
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
