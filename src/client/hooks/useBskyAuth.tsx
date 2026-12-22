import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react'
import {
  BrowserOAuthClient,
  buildLoopbackClientId,
  type OAuthSession,
} from '@atproto/oauth-client-browser'

type AuthStatus = 'loading' | 'authenticated' | 'anonymous' | 'error'

type AuthProfile = {
  handle?: string
}

type AuthContextValue = {
  session: OAuthSession | null
  profile: AuthProfile | null
  status: AuthStatus
  error: string | null
  signingIn: boolean
  // OAuth return path; null for logins without a destination and restored sessions.
  postLoginPath: string | null
  signIn: (options?: { returnTo?: string }) => Promise<void>
  signOut: () => Promise<void>
}

const BskyAuthContext = createContext<AuthContextValue | null>(null)

const getEnv = (key: string, fallback: string) =>
  (import.meta.env[key] as string | undefined) ?? fallback

const hasOAuthParams = (params: URLSearchParams) =>
  params.has('state') && (params.has('code') || params.has('error'))

// OAuth state is untrusted; allow only in-app return paths.
const parseReturnTo = (state: string | null | undefined): string | null => {
  if (!state) {
    return null
  }
  try {
    const parsed = JSON.parse(state) as { returnTo?: unknown }
    const returnTo = parsed?.returnTo
    if (
      typeof returnTo === 'string' &&
      returnTo.startsWith('/') &&
      !returnTo.startsWith('//')
    ) {
      return returnTo
    }
  } catch {
    // Unrecognized OAuth state has no return path.
  }
  return null
}

const getCallbackMode = () => {
  const searchParams = new URLSearchParams(window.location.search)
  if (hasOAuthParams(searchParams)) {
    return 'query' as const
  }
  const hashParams = new URLSearchParams(window.location.hash.slice(1))
  if (hasOAuthParams(hashParams)) {
    return 'fragment' as const
  }
  return null
}

// The library's sync dispose() throws; use the async disposer.
const disposeClient = (client: BrowserOAuthClient | null) => {
  void client?.[Symbol.asyncDispose]().catch(() => undefined)
}

export function BskyAuthProvider({ children }: { children: ReactNode }) {
  const [client, setClient] = useState<BrowserOAuthClient | null>(null)
  const [session, setSession] = useState<OAuthSession | null>(null)
  const [profile, setProfile] = useState<AuthProfile | null>(null)
  const [status, setStatus] = useState<AuthStatus>('loading')
  const [error, setError] = useState<string | null>(null)
  const [signingIn, setSigningIn] = useState(false)
  const [postLoginPath, setPostLoginPath] = useState<string | null>(null)

  useEffect(() => {
    let alive = true
    let localClient: BrowserOAuthClient | null = null

    const init = async () => {
      setError(null)
      setStatus('loading')
      const hostname = window.location.hostname
      const isLoopback =
        hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '[::1]'
      const handleResolver = getEnv(
        'VITE_BSKY_HANDLE_RESOLVER',
        'https://bsky.social',
      )
      const callbackMode = getCallbackMode()
      const responseMode = callbackMode ?? 'fragment'

      if (isLoopback) {
        const loopbackClientId = buildLoopbackClientId({
          hostname: window.location.hostname,
          port: window.location.port,
          pathname: '/',
        })
        localClient = await BrowserOAuthClient.load({
          clientId: loopbackClientId,
          handleResolver,
          responseMode,
        })
      } else {
        const fallbackClientId = new URL(
          '/client-metadata.json',
          window.location.origin,
        ).toString()
        const clientId = getEnv('VITE_OAUTH_CLIENT_ID', fallbackClientId)
        localClient = await BrowserOAuthClient.load({
          clientId,
          handleResolver,
          responseMode,
        })
      }

      if (!alive || !localClient) {
        disposeClient(localClient)
        return
      }

      setClient(localClient)
      const result = await localClient.init()
      if (!alive) {
        return
      }

      if (result?.session) {
        setSession(result.session)
        setPostLoginPath(
          parseReturnTo((result as { state?: string | null }).state),
        )
        setStatus('authenticated')
      } else {
        setStatus('anonymous')
      }
    }

    init().catch((err: unknown) => {
      if (!alive) {
        return
      }
      setError(err instanceof Error ? err.message : 'OAuth initialization failed')
      setStatus('error')
    })

    return () => {
      alive = false
      disposeClient(localClient)
    }
  }, [])

  useEffect(() => {
    if (!session) {
      setProfile(null)
      return
    }

    let alive = true
    const publicApi = getEnv('VITE_BSKY_PUBLIC_API', 'https://public.api.bsky.app')
    const fetchProfile = async () => {
      const response = await fetch(
        `${publicApi}/xrpc/app.bsky.actor.getProfile?actor=${encodeURIComponent(
          session.did,
        )}`,
        { headers: { Accept: 'application/json' } },
      )
      if (!response.ok) {
        return
      }
      const data = (await response.json()) as { handle?: string }
      if (alive) {
        setProfile({
          handle: data.handle?.startsWith('did:') ? undefined : data.handle,
        })
      }
    }
    // The handle is only a label; pages show a placeholder without it.
    fetchProfile().catch(() => undefined)

    return () => {
      alive = false
    }
  }, [session])

  const signIn = useCallback(
    async (options?: { returnTo?: string }) => {
      // Without a client, only a reload can retry initialization.
      if (!client) {
        window.location.reload()
        return
      }
      setError(null)
      setStatus((prev) => (prev === 'error' ? 'anonymous' : prev))
      setSigningIn(true)
      const entryway = getEnv('VITE_BSKY_ENTRYWAY', 'https://bsky.social')
      try {
        await client.signIn(
          entryway,
          options?.returnTo
            ? { state: JSON.stringify({ returnTo: options.returnTo }) }
            : undefined,
        )
      } catch (err) {
        // The library rejects this way when the user returns from the login page.
        if (err instanceof Error && err.message === 'User navigated back') {
          return
        }
        console.error('sign-in failed', err)
        setError('ログインを開始できませんでした。時間をおいて再度お試しください。')
        setStatus('error')
      } finally {
        setSigningIn(false)
      }
    },
    [client],
  )

  const signOut = useCallback(async () => {
    if (!client || !session) {
      return
    }
    try {
      await client.revoke(session.sub)
    } catch (err) {
      console.error('session revoke failed', err)
    }
    setSession(null)
    setProfile(null)
    setStatus('anonymous')
  }, [client, session])

  const value = useMemo(
    () => ({
      session,
      profile,
      status,
      error,
      signingIn,
      postLoginPath,
      signIn,
      signOut,
    }),
    [session, profile, status, error, signingIn, postLoginPath, signIn, signOut],
  )

  return <BskyAuthContext.Provider value={value}>{children}</BskyAuthContext.Provider>
}

export function useBskyAuth() {
  const context = useContext(BskyAuthContext)
  if (!context) {
    throw new Error('useBskyAuth must be used within BskyAuthProvider')
  }
  return context
}
