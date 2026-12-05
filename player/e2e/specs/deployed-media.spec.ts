import { execFile } from 'node:child_process'
import { resolve } from 'node:path'
import { promisify } from 'node:util'
import { expect, test } from '@playwright/test'

const exec = promisify(execFile)

test('release smoke verifies the selected recording, decoded playback and seek', async ({ baseURL }) => {
  const run = (id: string) => exec(process.execPath, ['scripts/verify-media-playback.mjs', baseURL!], {
    cwd: resolve('..'),
    env: {
      ...process.env, SONIC_DEPLOY_ENV: 'test', SONIC_ACCESS_MODE: 'open',
      SONIC_ALLOWED_SOURCES: 'synthetic', SONIC_SMOKE_SOURCE: 'synthetic', SONIC_SMOKE_QUERY: 'media-smoke', SONIC_SMOKE_TRACK_ID: id,
    },
    timeout: 40000,
  })
  expect(JSON.parse((await run('9002')).stdout)).toMatchObject({ ok: true, range: 206, decoded: true, seek: true })
  await expect(run('missing')).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining('Approved recording missing') })
})
