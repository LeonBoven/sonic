import { timeoutSignal } from '@/utils/abortSignals'
/**
 * EpoCanvas Sonic - EpoMail OAuth account state.
 * Access invites are intentionally independent from this store.
 */
import { defineStore } from 'pinia'
import { httpGet, httpPost } from '@/utils/http'
import { safeStorage } from '@/utils/safeStorage'
import { useLibraryStore } from './library'

export interface UserInfo {
  id: string
  email: string
  name: string
  avatar?: string
  role?: string
  createdAt?: string
  expiresAt?: string
}

export interface AuthState {
  oauthEnabled: boolean
  user: UserInfo | null
  isAuthenticated: boolean
  isLoading: boolean
  lastSyncTime: number
  sessionRevision: number
}

// Carries only a change notification. Account profiles are obtained from the server.
export const ACCOUNT_SESSION_NOTICE = 'sonic-account-session-change'

export function notifyAccountSessionChange(): void {
  safeStorage.setItem(ACCOUNT_SESSION_NOTICE, Array.from(crypto.getRandomValues(new Uint32Array(2))).join('-'))
}

interface AuthRequests {
  verification: number
  check?: Promise<UserInfo | null>
  capability?: Promise<boolean>
  capabilityKnown: boolean
  logout?: Promise<boolean>
}

const requests = new WeakMap<object, AuthRequests>()

function requestsFor(store: object) {
  let state = requests.get(store)
  if (!state) {
    state = { verification: 0, capabilityKnown: false }
    requests.set(store, state)
  }
  return state
}

function localProfile(user: UserInfo): UserInfo {
  // Older API responses and persisted profiles can contain a remote avatar URL.
  // The account controls already render an initial when no avatar is provided.
  return { ...user, avatar: undefined }
}

export const useAuthStore = defineStore('auth', {
  state: (): AuthState => ({
    oauthEnabled: false,
    user: null,
    isAuthenticated: false,
    isLoading: false,
    lastSyncTime: 0,
    sessionRevision: 0,
  }),

  getters: {
    userName: state => state.user?.name || state.user?.email?.split('@')[0] || 'Guest',
    userEmail: state => state.user?.email || '',
    userAvatar: state => state.user?.avatar || '',
    userInitial: state => (state.user?.name || state.user?.email || 'U').charAt(0).toUpperCase(),
    userRole: state => state.user?.role || 'user',
    verifiedAccountId: state => state.isAuthenticated && state.lastSyncTime > 0 ? state.user?.id : undefined,
  },

  actions: {
    async activateLibraryForUser(userId: string, force = false): Promise<boolean> {
      try {
        return await useLibraryStore().activateAccount(userId, force)
      } catch {
        return false
      }
    },

    deactivateLibrary(): void {
      try {
        useLibraryStore().deactivateAccount()
      } catch {}
    },

    getEpomailBaseUrl(): string {
      if (typeof window === 'undefined') return 'https://mail.epocanvas.com'
      const local = window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1'
      if (local && (window.location.port === '5089' || window.location.port === '5173')) {
        return `http://${window.location.hostname}:3001`
      }
      return 'https://mail.epocanvas.com'
    },

    getEpomailProfileUrl(): string {
      return `${this.getEpomailBaseUrl()}/#/settings/profile`
    },

    getEpomailInboxUrl(): string {
      return `${this.getEpomailBaseUrl()}/#/inbox`
    },

    /** Server verification is authoritative; cached profile data never grants account access. */
    checkAuth(force = false): Promise<UserInfo | null> {
      const requests = requestsFor(this)
      if (requests.logout) return Promise.resolve(null)
      if (requests.check) return requests.check
      const now = Date.now()
      if (!force && now - this.lastSyncTime < 5000) return Promise.resolve(this.user)

      const verification = ++requests.verification
      this.isLoading = true
      const check = (async () => {
        if (!requests.capabilityKnown) {
          requests.capability ??= httpGet<{ auth?: { oauthEnabled?: boolean } }>('', undefined, {
            signal: timeoutSignal(4000),
          }).then(api => {
            requests.capabilityKnown = true
            return api?.auth?.oauthEnabled === true
          }).catch(() => false).finally(() => { requests.capability = undefined })
          this.oauthEnabled = await requests.capability
        }
        if (verification !== requests.verification) return null
        try {
          if (this.oauthEnabled) {
            const response = await httpGet<{ ok: boolean; user?: UserInfo }>('/auth/user')
            if (verification !== requests.verification) return null
            if (response?.ok && response.user) {
              if (this.verifiedAccountId !== response.user.id) this.sessionRevision++
              this.user = localProfile(response.user)
              this.isAuthenticated = true
              this.lastSyncTime = now
              void this.activateLibraryForUser(response.user.id, force)
              return this.user
            }
          }
        } catch {
          // A network/API failure must not turn stale local profile data into a verified user.
        }
        if (verification !== requests.verification) return null
        if (this.verifiedAccountId) this.sessionRevision++
        this.user = null
        this.isAuthenticated = false
        this.lastSyncTime = now
        this.deactivateLibrary()
        return null
      })().finally(() => {
        if (requests.check === check) requests.check = undefined
        if (verification === requests.verification) this.isLoading = false
      })
      requests.check = check
      return check
    },

    async refreshChangedSession(): Promise<void> {
      const requests = requestsFor(this)
      ++requests.verification
      requests.check = undefined
      // Hide the previous account immediately while verifying the shared cookie.
      this.sessionRevision++
      this.user = null
      this.isAuthenticated = false
      this.lastSyncTime = 0
      this.deactivateLibrary()
      await this.checkAuth(true)
    },

    login(): void {
      if (this.oauthEnabled && typeof window !== 'undefined') window.location.href = '/api/auth/login'
    },

    async logout(): Promise<boolean> {
      const requests = requestsFor(this)
      if (requests.logout) return requests.logout
      ++requests.verification
      requests.check = undefined
      this.isLoading = true
      const logout = (async () => {
        try {
          const response = await httpPost<{ ok?: boolean }>('/auth/logout')
          if (response?.ok !== true) return false
          this.sessionRevision++
          this.user = null
          this.isAuthenticated = false
          this.lastSyncTime = 0
          this.deactivateLibrary()
          notifyAccountSessionChange()
          return true
        } catch {
          return false
        }
      })()
      requests.logout = logout
      try {
        return await logout
      } finally {
        requests.logout = undefined
        this.isLoading = false
      }
    },

    openProfile(): void {
      if (typeof window !== 'undefined') window.open(this.getEpomailProfileUrl(), '_blank', 'noopener,noreferrer')
    },

    openInbox(): void {
      if (typeof window !== 'undefined') window.open(this.getEpomailInboxUrl(), '_blank', 'noopener,noreferrer')
    },
  },

})
