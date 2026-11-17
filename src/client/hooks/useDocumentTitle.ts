import { useEffect } from 'react'

// Sets the tab title while mounted.
export default function useDocumentTitle(title: string | undefined) {
  useEffect(() => {
    if (!title) {
      return undefined
    }
    const previous = document.title
    document.title = `${title} - SkyBind`
    return () => {
      document.title = previous
    }
  }, [title])
}
