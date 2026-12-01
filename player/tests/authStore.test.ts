import { beforeEach, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { useAuthStore } from '@/stores/modules/auth'

const mock = vi.hoisted(() => ({
  httpGet: vi.fn(), capability: vi.fn(), httpPost: vi.fn(), activateAccount: vi.fn(), deactivateAccount: vi.fn(),
}))
vi.mock('@/utils/http', () => ({ httpGet: (path: string) => path === '' ? mock.capability() : mock.httpGet(path), httpPost: mock.httpPost }))
vi.mock('@/stores/modules/library', () => ({ useLibraryStore: () => mock }))

const user = { id: 'account-a', email: 'a@example.test', name: 'A' }

function delayedVerification() {
  let finish!: (response: unknown) => void
  const promise = new Promise(resolve => { finish = resolve })
  return { promise, finish }
}

beforeEach(() => {
  vi.resetAllMocks()
  mock.capability.mockResolvedValue({ auth: { oauthEnabled: true } })
  setActivePinia(createPinia())
})

it('ignores an earlier account response during and after confirmed logout', async () => {
  const earlier = delayedVerification()
  const signOut = delayedVerification()
  mock.httpGet.mockReturnValueOnce(earlier.promise)
  mock.httpPost.mockReturnValueOnce(signOut.promise)
  const auth = useAuthStore()
  const checking = auth.checkAuth(true)
  await vi.waitFor(() => expect(mock.httpGet).toHaveBeenCalledOnce())
  const logout = auth.logout()
  expect(await auth.checkAuth(true)).toBeNull()
  expect(mock.httpGet).toHaveBeenCalledTimes(1)
  signOut.finish({ ok: true })
  expect(await logout).toBe(true)
  earlier.finish({ ok: true, user })
  expect(await checking).toBeNull()
  expect(auth.user).toBeNull()
  expect(auth.verifiedAccountId).toBeUndefined()
  expect(auth.isLoading).toBe(false)
  expect(mock.activateAccount).not.toHaveBeenCalled()
})

it.each(['network error', 'unconfirmed response'])('keeps the verified account after a failed logout (%s)', async (failure) => {
  mock.httpGet.mockResolvedValueOnce({ ok: true, user })
  if (failure === 'network error') mock.httpPost.mockRejectedValueOnce(new Error('unavailable'))
  else mock.httpPost.mockResolvedValueOnce({ ok: false })
  const auth = useAuthStore()
  expect(await auth.checkAuth()).toMatchObject(user)
  const revision = auth.sessionRevision
  expect(await auth.logout()).toBe(false)
  expect(auth.verifiedAccountId).toBe(user.id)
  expect(auth.sessionRevision).toBe(revision)
  expect(auth.isLoading).toBe(false)
  expect(mock.deactivateAccount).not.toHaveBeenCalled()
})

it('shares a single capability request and user verification across concurrent checks', async () => {
  const verification = delayedVerification()
  mock.httpGet.mockReturnValueOnce(verification.promise)
  const auth = useAuthStore()
  const checking = [auth.checkAuth(), auth.checkAuth(true), auth.checkAuth()]
  await vi.waitFor(() => expect(mock.httpGet).toHaveBeenCalledOnce())
  expect(mock.capability).toHaveBeenCalledOnce()
  verification.finish({ ok: true, user })
  expect(await Promise.all(checking)).toEqual(Array.from({ length: 3 }, () => user))
  expect(auth.oauthEnabled).toBe(true)
  expect(auth.isLoading).toBe(false)
})

it.each([{ auth: { oauthEnabled: false } }, {}])('skips auth/user when OAuth is not explicitly enabled', async (capability) => {
  mock.capability.mockResolvedValue(capability)
  const auth = useAuthStore()
  expect(await Promise.all([auth.checkAuth(), auth.checkAuth(true)])).toEqual([null, null])
  expect(mock.capability).toHaveBeenCalledOnce()
  expect(mock.httpGet).not.toHaveBeenCalled()
  expect(auth.oauthEnabled).toBe(false)
})

it('allows a new shared session to supersede an in-flight user check', async () => {
  const earlier = delayedVerification()
  const nextUser = { id: 'account-b', email: 'b@example.test', name: 'B' }
  mock.httpGet.mockReturnValueOnce(earlier.promise).mockResolvedValueOnce({ ok: true, user: nextUser })
  const auth = useAuthStore()
  const checking = auth.checkAuth(true)
  await vi.waitFor(() => expect(mock.httpGet).toHaveBeenCalledOnce())
  await auth.refreshChangedSession()
  earlier.finish({ ok: true, user })
  expect(await checking).toBeNull()
  expect(auth.verifiedAccountId).toBe(nextUser.id)
  expect(mock.activateAccount).toHaveBeenCalledExactlyOnceWith(nextUser.id, true)
})

it('hides the previous account while another tab changes the shared session', async () => {
  mock.httpGet.mockResolvedValueOnce({ ok: true, user })
  const auth = useAuthStore()
  await auth.checkAuth()
  const changed = delayedVerification()
  mock.httpGet.mockReturnValueOnce(changed.promise)
  const verify = auth.refreshChangedSession()
  expect(auth.user).toBeNull()
  expect(auth.verifiedAccountId).toBeUndefined()
  expect(mock.deactivateAccount).toHaveBeenCalledOnce()
  changed.finish({ ok: true, user: { ...user, id: 'account-b' } })
  await verify
  expect(auth.verifiedAccountId).toBe('account-b')
})
