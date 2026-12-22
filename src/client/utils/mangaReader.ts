import type { StartSide } from '../../shared/comicRecord'
import type { ReaderPage } from '../components/Reader'

export type MangaResponse = {
  id: string
  title?: string
  pages: string[]
  startSide: StartSide
  originalPostUri: string
  hasSensitive: boolean
  author: {
    did: string
    handle?: string
    displayName?: string
    avatar?: string
  }
}

export const readJsonResponse = async <T,>(response: Response): Promise<T> => {
  const contentType = response.headers.get('content-type') || ''
  if (!contentType.includes('application/json')) {
    const text = await response.text()
    const fallback =
      'サーバーの応答が不正です。時間をおいて再度お試しください。'
    throw new Error(text && !text.trim().startsWith('<') ? text : fallback)
  }
  try {
    return (await response.json()) as T
  } catch {
    throw new Error('サーバーの応答が不正です。時間をおいて再度お試しください。')
  }
}

export const readErrorMessage = async (response: Response) => {
  const contentType = response.headers.get('content-type') || ''
  if (contentType.includes('application/json')) {
    try {
      const body = (await response.json()) as { error?: string }
      return body.error || 'データ取得に失敗しました。'
    } catch {
      return 'サーバーの応答が不正です。'
    }
  }
  const text = await response.text()
  if (text && !text.trim().startsWith('<')) {
    return text
  }
  return 'サーバーの応答が不正です。'
}

export const toBskyPostUrl = (uri: string, actor: string) => {
  if (!uri) {
    return ''
  }
  if (uri.startsWith('http')) {
    return uri
  }
  if (!uri.startsWith('at://')) {
    return ''
  }
  const parts = uri.split('/').filter(Boolean)
  const rkey = parts[parts.length - 1]
  if (!rkey || !actor) {
    return ''
  }
  return `https://bsky.app/profile/${actor}/post/${rkey}`
}

export const buildReaderPages = (data: MangaResponse): ReaderPage[] => {
  if (!data.pages.length) {
    return []
  }

  const imagePages = data.pages.map((url, index) => ({
    type: 'image' as const,
    url,
    alt: `Manga page ${index + 1}`,
    nsfw: Boolean(data.hasSensitive),
  }))

  const { did, displayName, avatar } = data.author
  // The AppView returns this placeholder when a handle fails verification.
  const handle = data.author.handle === 'handle.invalid' ? undefined : data.author.handle

  return [
    ...imagePages,
    {
      type: 'author',
      name: displayName || handle || did,
      handle,
      avatar,
      url: `https://bsky.app/profile/${did}`,
      firstPostUrl: toBskyPostUrl(data.originalPostUri, did),
    },
  ]
}
