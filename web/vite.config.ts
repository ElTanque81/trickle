import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { nodePolyfills } from 'vite-plugin-node-polyfills'

// The Stellar SDK and the MPP client use Node's Buffer, so it is polyfilled.
// The passkey wallet (smart-account-kit, SDK 17) is a separate bundle in
// public/vendor, built from ../passkey-wallet, so the two SDK majors never mix.
export default defineConfig({
  plugins: [react(), nodePolyfills({ include: ['buffer'], globals: { Buffer: true } })],
  server: { port: 5173 },
})
