import type { Agent } from '@atproto/api'
import {
  TokenInvalidError,
  TokenRefreshError,
  TokenRevokedError,
} from '@atproto/oauth-client-browser'
import {
  COMIC_COLLECTION,
  SERVICE_AUTH_AUD,
  SERVICE_AUTH_LXM,
  comicRecordUri,
  parsePostUri,
  type ComicRecord,
  type StartSide,
  type StrongRef,
} from '../../shared/comicRecord'

export const RETRY_LIMIT = 3
const RETRY_BASE_MS = 700

const AUTH_REFRESH_MESSAGE =
  '権限の更新が必要です。一度ログアウトして、ログインし直してください。'
const AUTH_TEMPORARY_MESSAGE =
  'Blueskyとの通信に失敗しました。時間をおいて再度お試しください。'

const sleep = (ms: number) =>
  new Promise<void>((resolve) => {
    window.setTimeout(resolve, ms)
  })

export const getErrorStatus = (err: unknown): number | null => {
  if (!err || typeof err !== 'object') {
    return null
  }
  const status = (err as { status?: number; statusCode?: number }).status
  if (typeof status === 'number') {
    return status
  }
  const statusCode = (err as { statusCode?: number }).statusCode
  if (typeof statusCode === 'number') {
    return statusCode
  }
  const causeStatus = (err as { cause?: { status?: number } }).cause?.status
  return typeof causeStatus === 'number' ? causeStatus : null
}

const isRetriableError = (err: unknown) => {
  if (isSessionEnded(err)) {
    return false
  }
  const status = getErrorStatus(err)
  if (status === null) {
    const message = err instanceof Error ? err.message : ''
    return message.includes('Network') || message.includes('fetch')
  }
  if (status === 1 || status === 2) {
    return true
  }
  if (status === 408 || status === 429) {
    return true
  }
  return status >= 500
}

export async function withRetry<T>(
  task: () => Promise<T>,
  onRetry?: (attempt: number) => void,
  limit = RETRY_LIMIT,
): Promise<T> {
  let attempt = 0
  while (true) {
    try {
      return await task()
    } catch (err) {
      if (!isRetriableError(err) || attempt >= limit - 1) {
        throw err
      }
      attempt += 1
      onRetry?.(attempt)
      const delay = RETRY_BASE_MS * Math.pow(2, attempt - 1)
      await sleep(delay)
    }
  }
}

const POST_COLLECTION = 'app.bsky.feed.post'
const POST_LOOKUP_RETRY_LIMIT = 5
const TID_CHARS = '234567abcdefghijklmnopqrstuvwxyz'

// A TID is 11 base32 characters of microseconds plus a 2-character clock ID.
const createTid = () => {
  const encode = (value: number, length: number) => {
    let rest = value
    let out = ''
    for (let i = 0; i < length; i += 1) {
      out = TID_CHARS[rest % 32] + out
      rest = Math.floor(rest / 32)
    }
    return out
  }
  const micros = Date.now() * 1000 + Math.floor(Math.random() * 1000)
  return encode(micros, 11) + encode(Math.floor(Math.random() * 1024), 2)
}

// A fixed rkey keeps retries from posting twice when a response is lost.
export const createPost = async (
  agent: Agent,
  did: string,
  record: Parameters<Agent['post']>[0],
  onRetry?: (attempt: number) => void,
): Promise<StrongRef> => {
  const rkey = createTid()
  const post = {
    ...record,
    $type: POST_COLLECTION,
    createdAt: new Date().toISOString(),
  }
  const findPost = async (): Promise<StrongRef | null> => {
    const { data } = await agent.com.atproto.repo.getRecord({
      repo: did,
      collection: POST_COLLECTION,
      rkey,
    })
    return data.cid ? { uri: data.uri, cid: data.cid } : null
  }
  let attempted = false
  try {
    return await withRetry(async () => {
      const existing = attempted ? await findPost().catch(() => null) : null
      if (existing) {
        return existing
      }
      attempted = true
      const { data } = await agent.com.atproto.repo.createRecord({
        repo: did,
        collection: POST_COLLECTION,
        rkey,
        record: post,
      })
      return { uri: data.uri, cid: data.cid }
    }, onRetry)
  } catch (err) {
    const existing = await withRetry(findPost, undefined, POST_LOOKUP_RETRY_LIMIT).catch(
      () => null,
    )
    if (existing) {
      return existing
    }
    throw err
  }
}

// XRPCError reports an ended OAuth session as status 1, like a network error.
export const isSessionEnded = (err: unknown) => {
  const cause = (err as { cause?: unknown } | null)?.cause
  return (
    cause instanceof TokenRefreshError ||
    cause instanceof TokenRevokedError ||
    cause instanceof TokenInvalidError
  )
}

// Sessions without the service-auth RPC scope must log in again.
export const getServiceAuthHeader = async (agent: Agent): Promise<string> => {
  try {
    const response = await agent.com.atproto.server.getServiceAuth({
      aud: SERVICE_AUTH_AUD,
      lxm: SERVICE_AUTH_LXM,
    })
    return `Bearer ${response.data.token}`
  } catch (err) {
    console.error('service auth minting failed', err)
    throw new Error(
      isRetriableError(err) ? AUTH_TEMPORARY_MESSAGE : AUTH_REFRESH_MESSAGE,
    )
  }
}

export const isRecordNotFound = (err: unknown): boolean => {
  const code = (err as { error?: string } | null)?.error
  const message = err instanceof Error ? err.message : ''
  return code === 'RecordNotFound' || /could not locate record/i.test(message)
}

// Return null only when the record does not exist; other failures are thrown.
export const getComicRecord = async (
  agent: Agent,
  did: string,
  subjectUri: string,
): Promise<Pick<Partial<ComicRecord>, 'title' | 'language' | 'createdAt'> | null> => {
  const rkey = parsePostUri(subjectUri)?.rkey
  if (!rkey) {
    return null
  }
  try {
    const response = await agent.com.atproto.repo.getRecord({
      repo: did,
      collection: COMIC_COLLECTION,
      rkey,
    })
    const { title, language, createdAt } = response.data.value as Record<string, unknown>
    return {
      title: typeof title === 'string' ? title : undefined,
      language: typeof language === 'string' ? language : undefined,
      createdAt: typeof createdAt === 'string' ? createdAt : undefined,
    }
  } catch (err) {
    if (isRecordNotFound(err)) {
      return null
    }
    throw err
  }
}

type GenerateLinkResponse = {
  id: string
  viewerUrl: string
  rootUri?: string
  rootCid?: string | null
  posts?: StrongRef[]
  pageCount?: number
  sensitiveSelfLabels?: string[]
  reused?: boolean
  title?: string
  error?: string
}

export const generateLink = async (
  agent: Agent,
  input: { postUrl: string; title?: string; startSide: StartSide },
) => {
  const authHeader = await getServiceAuthHeader(agent)
  const response = await fetch('/api/manga/generate', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: authHeader,
    },
    body: JSON.stringify(input),
  })
  const data = (await response.json().catch(() => null)) as GenerateLinkResponse | null
  return { response, data }
}

// Match the root post's rkey so clients can find the comic record from the post.
export const putComicRecord = async (
  agent: Agent,
  did: string,
  input: {
    subject: StrongRef
    url: string
    posts?: StrongRef[]
    title?: string
    startSide: StartSide
    language?: string
    labelValues?: string[]
    pageCount?: number
    // Preserve the original creation time when editing.
    createdAt?: string
  },
) => {
  const subjectPost = parsePostUri(input.subject.uri)
  if (!subjectPost) {
    throw new Error('subjectのURIが不正です。')
  }
  const record: ComicRecord = {
    $type: COMIC_COLLECTION,
    subject: input.subject,
    url: input.url,
    startSide: input.startSide,
    createdAt: input.createdAt ?? new Date().toISOString(),
  }
  if (input.posts?.length) {
    record.posts = input.posts
  }
  if (input.title) {
    record.title = input.title
  }
  if (input.language) {
    record.language = input.language
  }
  if (input.pageCount) {
    record.pageCount = input.pageCount
  }
  if (input.labelValues?.length) {
    record.labels = {
      $type: 'com.atproto.label.defs#selfLabels',
      values: input.labelValues.map((val) => ({ val })),
    }
  }
  const response = await agent.com.atproto.repo.putRecord({
    repo: did,
    collection: COMIC_COLLECTION,
    rkey: subjectPost.rkey,
    record: record as unknown as Record<string, unknown>,
  })
  return { uri: comicRecordUri(did, subjectPost.rkey), cid: response.data.cid }
}

type CompleteResponse = {
  id: string
  viewerUrl: string
  pending?: boolean
  recordCid?: string
}

export const completeLink = async (
  body:
    | { id: string; recordUri: string; recordCid: string }
    | { id: string; postUrl: string },
  // Service-auth tokens are single-use, so each retry mints a fresh one.
  mintAuthHeader?: () => Promise<string>,
): Promise<CompleteResponse> => {
  const maxAttempts = 3
  let lastError: Error | null = null

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      const authHeader = mintAuthHeader ? await mintAuthHeader() : null
      const response = await fetch('/api/manga/complete', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(authHeader ? { Authorization: authHeader } : {}),
        },
        body: JSON.stringify(body),
      })

      // HTML error responses still need their HTTP status for retry decisions.
      const data = (await response.json().catch(() => null)) as
        | (CompleteResponse & { error?: string })
        | null
      if (response.ok && data) {
        return data
      }

      const message = data?.error || 'リンクの紐づけに失敗しました。'
      throw Object.assign(new Error(`[${response.status}] ${message}`), {
        status: response.status,
      })
    } catch (err) {
      lastError = err instanceof Error ? err : new Error('リンクの紐づけに失敗しました。')
      const status = getErrorStatus(err)
      const retriable = status === null || status === 404 || status >= 500
      if (!retriable) {
        throw lastError
      }
      if (attempt < maxAttempts - 1) {
        await sleep(1000 * (attempt + 1))
      }
    }
  }

  throw lastError || new Error('リンクの紐づけに失敗しました。')
}
