import { defineConfig } from 'vitest/config'

export default defineConfig({
  // Native Windows integration tests start PowerShell to verify ACLs.
  test: process.platform === 'win32' ? { testTimeout: 60_000, hookTimeout: 30_000 } : {}
})
