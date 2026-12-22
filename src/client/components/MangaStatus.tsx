import type { MangaStatusValue } from '../hooks/useManga'
import LoadingDots from './LoadingDots'
import StatusScreen from './StatusScreen'

type MangaStatusProps = {
  status: MangaStatusValue
  error: string
  onRetry: () => void
  showBrand?: boolean
}

export default function MangaStatus({
  status,
  error,
  onRetry,
  showBrand = true,
}: MangaStatusProps) {
  if (status === 'loading') {
    return (
      <StatusScreen
        showBrand={showBrand}
        title="Loading"
        subtitle="Fetching pages from Bluesky."
      >
        <LoadingDots />
      </StatusScreen>
    )
  }

  if (status === 'error') {
    return (
      <StatusScreen showBrand={showBrand} title="Unable to open thread" subtitle={error}>
        <button
          type="button"
          onClick={onRetry}
          className="mt-6 rounded-full bg-ink px-6 py-2.5 text-xs font-semibold uppercase tracking-[0.3em] text-paper transition hover:bg-ink/90"
        >
          再読み込み
        </button>
      </StatusScreen>
    )
  }

  return (
    <StatusScreen
      showBrand={showBrand}
      title="No pages found"
      subtitle="画像付きの投稿が見つかりませんでした。"
    />
  )
}
