import { expect, open, test } from 'nsh/test'

const URL = 'http://127.0.0.1:47615/api/state'

test('sends bearer token and parses state', async () => {
  const app = await open('../../ApiHarness.tsx', { network: { [`GET ${URL}`]: { body: { paused: true, running: 0, queued: 0, version: '0.1.0' } } } })
  await app.press('run')
  await app.waitFor('text:ok:true')
  expect(app.requests()[0].headers['authorization']).toBe('Bearer tkn')
})

test('401 becomes unauthorized', async () => {
  const app = await open('../../ApiHarness.tsx', { network: { [`GET ${URL}`]: { status: 401, body: { error: 'unauthorized' } } } })
  await app.press('run')
  await app.waitFor('text:err:unauthorized')
})

test('refused connection becomes offline', async () => {
  const app = await open('../../ApiHarness.tsx', { network: { [`GET ${URL}`]: { error: 'connection refused' } } })
  await app.press('run')
  await app.waitFor('text:err:offline')
})
