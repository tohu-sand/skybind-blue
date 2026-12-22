import { useParams } from 'react-router-dom'
import MangaStatus from '../components/MangaStatus'
import Reader from '../components/Reader'
import useDocumentTitle from '../hooks/useDocumentTitle'
import useManga from '../hooks/useManga'

export default function Viewer() {
  const { id } = useParams()
  const { data, pages, status, error, retry } = useManga(id)

  useDocumentTitle(data?.title?.trim())

  if (status !== 'ready' || !pages.length) {
    return <MangaStatus status={status} error={error} onRetry={retry} />
  }

  return <Reader pages={pages} startOnLeft={data?.startSide === 'left'} />
}
