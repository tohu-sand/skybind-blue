import { useCallback, useEffect, useMemo, useState } from 'react'
import { loadFonts } from '../fonts'
import {
  buildReaderPages,
  readErrorMessage,
  readJsonResponse,
  type MangaResponse,
} from '../utils/mangaReader'

export type MangaStatusValue = 'loading' | 'ready' | 'error'

const fetchManga = async (id: string, signal: AbortSignal) => {
  const response = await fetch(`/api/manga/${id}`, { signal })
  if (!response.ok) {
    throw new Error(`[${response.status}] ${await readErrorMessage(response)}`)
  }
  try {
    return await readJsonResponse<MangaResponse>(response)
  } catch (err) {
    throw new Error(`[${response.status}] ${(err as Error).message}`)
  }
}

export default function useManga(id: string | undefined) {
  const [data, setData] = useState<MangaResponse | null>(null)
  const [status, setStatus] = useState<MangaStatusValue>('loading')
  const [error, setError] = useState('')
  const [retryCount, setRetryCount] = useState(0)

  useEffect(() => {
    if (!id) {
      return
    }

    const controller = new AbortController()
    setStatus('loading')
    setError('')

    fetchManga(id, controller.signal)
      .then((payload) => {
        if (controller.signal.aborted) {
          return
        }
        setData(payload)
        setStatus('ready')
      })
      .catch((err) => {
        if (controller.signal.aborted) {
          return
        }
        setError(err instanceof Error ? err.message : 'データ取得に失敗しました。')
        setStatus('error')
      })

    return () => {
      controller.abort()
    }
  }, [id, retryCount])

  const pages = useMemo(() => (data ? buildReaderPages(data) : []), [data])
  const retry = useCallback(() => setRetryCount((count) => count + 1), [])

  // The reader requests fonts after its first page; these states never show one.
  const showsReader = status === 'loading' || (status === 'ready' && pages.length > 0)
  useEffect(() => {
    if (!showsReader) {
      loadFonts()
    }
  }, [showsReader])

  return { data, pages, status, error, retry }
}
