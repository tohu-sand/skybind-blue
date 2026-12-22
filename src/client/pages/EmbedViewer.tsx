import { useParams, useSearchParams } from 'react-router-dom'
import MangaStatus from '../components/MangaStatus'
import Reader, { type ReaderLayout } from '../components/Reader'
import useManga from '../hooks/useManga'

type UiMode = 'full' | 'minimal' | 'none'

const parseLayout = (value: string | null): ReaderLayout => {
  if (!value) {
    return 'auto'
  }
  const normalized = value.toLowerCase()
  if (['single', 'one', '1', '1up'].includes(normalized)) {
    return 'single'
  }
  if (['spread', 'double', '2', '2up', 'book'].includes(normalized)) {
    return 'spread'
  }
  return 'auto'
}

const parseInitialPage = (value: string | null): number | undefined => {
  if (!value) {
    return undefined
  }
  const parsed = Number.parseInt(value, 10)
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return undefined
  }
  return parsed
}

const parseUiMode = (value: string | null): UiMode => {
  if (!value) {
    return 'full'
  }
  const normalized = value.toLowerCase()
  if (['0', 'none', 'off', 'false'].includes(normalized)) {
    return 'none'
  }
  if (['min', 'minimal', 'compact'].includes(normalized)) {
    return 'minimal'
  }
  return 'full'
}

export default function EmbedViewer() {
  const { id } = useParams()
  const [searchParams] = useSearchParams()
  const { data, pages, status, error, retry } = useManga(id)

  const layoutParam =
    searchParams.get('layout') ||
    searchParams.get('mode') ||
    searchParams.get('view')
  const layout = parseLayout(layoutParam)
  const initialPage = parseInitialPage(searchParams.get('page'))
  const uiParam = searchParams.get('ui') || searchParams.get('chrome') || searchParams.get('controls')
  const uiMode = parseUiMode(uiParam)

  const viewerUrl = id ? new URL(`/v/${id}`, window.location.origin).toString() : ''
  const showBrand = uiMode === 'full'
  const showPageIndicator = uiMode !== 'none'

  if (status !== 'ready' || !pages.length) {
    return (
      <MangaStatus
        status={status}
        error={error}
        onRetry={retry}
        showBrand={showBrand}
      />
    )
  }

  return (
    <div className="min-h-screen w-full bg-paper">
      <Reader
        pages={pages}
        startOnLeft={data?.startSide === 'left'}
        layout={layout}
        initialPage={initialPage}
        brand={
          showBrand && viewerUrl
            ? {
                label: 'SkyBind',
                href: viewerUrl,
                target: '_blank',
                rel: 'noreferrer',
                title: 'Open in SkyBind',
              }
            : null
        }
        showPageIndicator={showPageIndicator}
      />
    </div>
  )
}
