import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent,
} from 'react'
import { loadFonts } from '../fonts'
import useMediaQuery from '../hooks/useMediaQuery'
import AuthorFrame, { type AuthorPage } from './AuthorFrame'
import ImageFrame, { type ImagePage } from './ImageFrame'
import type { FrameVariant } from './frameStyles'

export type ReaderPage = ImagePage | AuthorPage

export type ReaderLayout = 'auto' | 'single' | 'spread'

type ReaderBrand = {
  label: string
  href: string
  target?: '_self' | '_blank'
  rel?: string
  title?: string
}

type ReaderProps = {
  pages: ReaderPage[]
  startOnLeft?: boolean
  layout?: ReaderLayout
  initialPage?: number
  brand?: ReaderBrand | null
  showPageIndicator?: boolean
}

const clamp = (value: number, min: number, max: number) =>
  Math.min(Math.max(value, min), max)

// React 18 needs the string form; React 19 expects a boolean.
const INERT = { inert: '' } as Record<string, string>

// Inside a frame, vertical gestures must scroll the host page.
const IS_FRAMED = window.self !== window.top

// Pointer travel up to this distance counts as a tap, beyond it as a drag.
const TAP_SLOP = 12

// Up to this scale swipes still turn pages, above it they pan the zoomed page.
const ZOOMED_SCALE = 1.1

// After a fast pinch Safari can keep reporting an old scale, but the width is current.
const isPageZoomed = () =>
  document.documentElement.clientWidth / (window.visualViewport?.width ?? Infinity) > ZOOMED_SCALE

const toViewIndex = (
  logicalIndex: number,
  pageCount: number,
  isSpread: boolean,
  startOnLeft: boolean,
) => {
  const safeIndex = clamp(logicalIndex, 0, Math.max(0, pageCount - 1))
  if (!isSpread) {
    return safeIndex
  }
  const viewIndex = safeIndex + (startOnLeft ? 1 : 0)
  return viewIndex - (viewIndex % 2)
}

const getStartIndex = (
  initialPage: number | undefined,
  pageCount: number,
  isSpread: boolean,
  startOnLeft: boolean,
) => toViewIndex((initialPage ?? 1) - 1, pageCount, isSpread, startOnLeft)

export default function Reader({
  pages,
  startOnLeft = false,
  layout = 'auto',
  initialPage,
  brand,
  showPageIndicator = true,
}: ReaderProps) {
  const isLandscape = useMediaQuery('(orientation: landscape)')
  const reduceMotion = useMediaQuery('(prefers-reduced-motion: reduce)')
  const isSpread =
    layout === 'spread' ? true : layout === 'single' ? false : isLandscape
  const [index, setIndex] = useState(() =>
    getStartIndex(initialPage, pages.length, isSpread, startOnLeft),
  )
  const [nsfwRevealed, setNsfwRevealed] = useState(false)
  const leftStartSpread = isSpread && startOnLeft
  const preloadedRef = useRef<Set<string>>(new Set())
  // Image URLs that finished loading or failed. Entries stay valid across page
  // changes, and frames report only once, so this is never cleared.
  const [settledUrls, setSettledUrls] = useState<ReadonlySet<string>>(() => new Set())
  const markSettled = useCallback((url: string) => {
    setSettledUrls((prev) => (prev.has(url) ? prev : new Set(prev).add(url)))
  }, [])
  const previousViewRef = useRef<{
    pages: ReaderPage[]
    initialPage: number | undefined
    isSpread: boolean
    startOnLeft: boolean
  } | null>(null)
  const animationTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const gestureRef = useRef<HTMLDivElement>(null)
  const [swipeOffset, setSwipeOffset] = useState(0)
  const [isAnimating, setIsAnimating] = useState(false)
  const [isZoomed, setIsZoomed] = useState(false)
  const containerRef = useRef<HTMLDivElement>(null)
  const resolvedBrand = brand === undefined ? { label: 'SkyBind', href: '/' } : brand
  const pointerState = useRef({
    pointerId: null as number | null,
    startX: 0,
    startY: 0,
    isDragging: false,
  })

  useEffect(() => {
    const { body, documentElement } = document
    const previousBodyOverflow = body.style.overflow
    const previousRootOverflow = documentElement.style.overflow

    body.style.overflow = 'hidden'
    documentElement.style.overflow = 'hidden'

    return () => {
      body.style.overflow = previousBodyOverflow
      documentElement.style.overflow = previousRootOverflow
    }
  }, [])

  useEffect(() => {
    if (IS_FRAMED) {
      return undefined
    }
    const { body, documentElement } = document
    const previousBodyOverscroll = body.style.overscrollBehavior
    const previousRootOverscroll = documentElement.style.overscrollBehavior

    // 'none' on the body also stops one-finger panning of the zoomed page.
    body.style.overscrollBehavior = isZoomed ? 'auto' : 'none'
    documentElement.style.overscrollBehavior = 'none'

    return () => {
      body.style.overscrollBehavior = previousBodyOverscroll
      documentElement.style.overscrollBehavior = previousRootOverscroll
    }
  }, [isZoomed])

  const resetPointer = useCallback(() => {
    const pointerId = pointerState.current.pointerId
    pointerState.current = {
      pointerId: null,
      startX: 0,
      startY: 0,
      isDragging: false,
    }
    const target = gestureRef.current
    if (pointerId !== null && target?.hasPointerCapture(pointerId)) {
      target.releasePointerCapture(pointerId)
    }
  }, [])

  const cancelInteraction = useCallback(() => {
    if (animationTimerRef.current !== null) {
      clearTimeout(animationTimerRef.current)
      animationTimerRef.current = null
    }
    resetPointer()
    setSwipeOffset(0)
    setIsAnimating(false)
  }, [resetPointer])

  const viewLength = useMemo(() => {
    if (!pages.length) {
      return 0
    }
    return pages.length + (leftStartSpread ? 1 : 0)
  }, [pages.length, leftStartSpread])

  const maxIndex = useMemo(() => {
    if (!pages.length) {
      return 0
    }
    if (!isSpread) {
      return pages.length - 1
    }
    return viewLength % 2 === 0 ? viewLength - 2 : viewLength - 1
  }, [pages.length, isSpread, viewLength])

  useLayoutEffect(() => {
    const previous = previousViewRef.current
    const resetPage = !previous || previous.pages !== pages || previous.initialPage !== initialPage
    previousViewRef.current = { pages, initialPage, isSpread, startOnLeft }
    cancelInteraction()

    setIndex((prev) => {
      if (resetPage) {
        return getStartIndex(initialPage, pages.length, isSpread, startOnLeft)
      }
      // Remove the previous layout's leading blank page before reindexing.
      const logicalIndex = prev - (previous.isSpread && previous.startOnLeft ? 1 : 0)
      return toViewIndex(logicalIndex, pages.length, isSpread, startOnLeft)
    })

    if (resetPage) {
      setNsfwRevealed(false)
      preloadedRef.current = new Set()
    }

    return cancelInteraction
  }, [pages, initialPage, isSpread, startOnLeft, cancelInteraction])

  useEffect(() => {
    // Resizing changes swipe distances even when the layout mode stays the same.
    window.addEventListener('resize', cancelInteraction)
    return () => window.removeEventListener('resize', cancelInteraction)
  }, [cancelInteraction])

  useEffect(() => {
    const viewport = window.visualViewport
    if (!viewport) {
      return undefined
    }
    const update = () => setIsZoomed(isPageZoomed())
    update()
    viewport.addEventListener('resize', update)
    return () => viewport.removeEventListener('resize', update)
  }, [])

  const pageStep = isSpread ? 2 : 1

  const toLogicalIndex = useCallback(
    (viewIndex: number) => (leftStartSpread ? viewIndex - 1 : viewIndex),
    [leftStartSpread],
  )

  const getPageAt = useCallback(
    (viewIndex: number) => {
      const logicalIndex = toLogicalIndex(viewIndex)
      if (logicalIndex < 0 || logicalIndex >= pages.length) {
        return null
      }
      return pages[logicalIndex] || null
    },
    [pages, toLogicalIndex],
  )

  // Other image requests wait for the pages on screen: started together, they
  // split the connection and the page being read arrives later.
  const visibleSettled = useMemo(() => {
    const visible = isSpread ? [getPageAt(index), getPageAt(index + 1)] : [getPageAt(index)]
    return visible.every((page) => page?.type !== 'image' || settledUrls.has(page.url))
  }, [getPageAt, index, isSpread, settledUrls])

  useEffect(() => {
    if (visibleSettled) {
      loadFonts()
    }
  }, [visibleSettled])

  const navigate = useCallback((direction: -1 | 1, animate = false) => {
    // Refs block overlapping events before React commits state updates.
    if (animationTimerRef.current !== null || pointerState.current.pointerId !== null) {
      return
    }
    const targetIndex = clamp(index + direction * pageStep, 0, maxIndex)
    if (targetIndex === index) {
      setSwipeOffset(0)
      return
    }
    const width = containerRef.current?.getBoundingClientRect().width
    if (animate && !reduceMotion && !isSpread && width) {
      setSwipeOffset(direction * width)
      setIsAnimating(true)
      animationTimerRef.current = setTimeout(() => {
        animationTimerRef.current = null
        setIndex(targetIndex)
        setSwipeOffset(0)
        setIsAnimating(false)
      }, 200)
    } else {
      // A drag may have left the page partly moved.
      setSwipeOffset(0)
      setIndex((prev) => clamp(prev + direction * pageStep, 0, maxIndex))
    }
  }, [index, isSpread, maxIndex, pageStep, reduceMotion])

  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey ||
        (event.target instanceof HTMLElement &&
          (event.target.isContentEditable || event.target.closest('input, textarea, select')))) {
        return
      }
      if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
        event.preventDefault()
        navigate(event.key === 'ArrowLeft' ? 1 : -1)
      }
    }
    window.addEventListener('keydown', handler)
    return () => window.removeEventListener('keydown', handler)
  }, [navigate])

  useEffect(() => {
    if (!visibleSettled) {
      return undefined
    }
    const schedule =
      typeof window !== 'undefined' && 'requestIdleCallback' in window
        ? (window as Window & {
            requestIdleCallback: (cb: IdleRequestCallback) => number
          }).requestIdleCallback
        : (fn: () => void) => window.setTimeout(fn, 120)

    const cancel =
      typeof window !== 'undefined' && 'cancelIdleCallback' in window
        ? (window as Window & { cancelIdleCallback: (id: number) => void }).cancelIdleCallback
        : (id: number) => window.clearTimeout(id)

    // Closer pages are already mounted.
    const offsets = isSpread ? [4, 5] : [2]
    const id = schedule(() => {
      for (const offset of offsets) {
        const page = getPageAt(index + offset)
        if (page?.type !== 'image') {
          continue
        }
        if (preloadedRef.current.has(page.url)) {
          continue
        }
        const nextImage = new Image()
        nextImage.decoding = 'async'
        nextImage.src = page.url
        preloadedRef.current.add(page.url)
      }
    })

    return () => cancel(id)
  }, [getPageAt, index, isSpread, visibleSettled])

  const handlePointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (!pages.length || event.button !== 0) {
      return
    }
    // The end of a pinch may not fire a resize event.
    const zoomed = isPageZoomed()
    setIsZoomed(zoomed)
    // Touches pan the zoomed page, mouse clicks still turn it.
    if (zoomed && event.pointerType !== 'mouse') {
      return
    }
    if (pointerState.current.pointerId !== null) {
      return
    }
    if (animationTimerRef.current !== null) {
      return
    }
    pointerState.current.pointerId = event.pointerId
    pointerState.current.startX = event.clientX
    pointerState.current.startY = event.clientY
    pointerState.current.isDragging = false
    event.currentTarget.setPointerCapture(event.pointerId)
  }

  const handlePointerMove = (event: PointerEvent<HTMLDivElement>) => {
    if (!pages.length || isSpread) {
      return
    }
    if (pointerState.current.pointerId !== event.pointerId) {
      return
    }
    const dx = event.clientX - pointerState.current.startX
    const dy = event.clientY - pointerState.current.startY

    if (!pointerState.current.isDragging && Math.abs(dx) > TAP_SLOP && Math.abs(dx) > Math.abs(dy)) {
      pointerState.current.isDragging = true
    }

    if (pointerState.current.isDragging) {
      const canGoPrev = index > 0
      const canGoNext = index < pages.length - 1
      if ((dx < 0 && canGoPrev) || (dx > 0 && canGoNext)) {
        setSwipeOffset(dx)
      } else {
        setSwipeOffset(0)
      }
    }
  }

  const handlePointerUp = (event: PointerEvent<HTMLDivElement>) => {
    if (!pages.length) {
      return
    }
    if (pointerState.current.pointerId !== event.pointerId) {
      return
    }
    const rect = event.currentTarget.getBoundingClientRect()
    const dx = event.clientX - pointerState.current.startX
    const dy = event.clientY - pointerState.current.startY
    const swipeThreshold = Math.max(32, Math.min(80, rect.width * 0.08))

    const wasDragging = pointerState.current.isDragging
    resetPointer()

    if (!isSpread && wasDragging) {
      const containerWidth = containerRef.current?.getBoundingClientRect().width || rect.width
      if (Math.abs(dx) > containerWidth * 0.15) {
        navigate(dx > 0 ? 1 : -1, true)
      } else {
        setSwipeOffset(0)
      }
      return
    }

    if (Math.abs(dx) > Math.abs(dy) && Math.abs(dx) > swipeThreshold) {
      navigate(dx > 0 ? 1 : -1, true)
      return
    }

    if (Math.abs(dx) <= TAP_SLOP && Math.abs(dy) <= TAP_SLOP) {
      const x = event.clientX - rect.left
      navigate(x < rect.width / 2 ? 1 : -1, true)
    }
  }

  const handlePointerCancel = (event: PointerEvent<HTMLDivElement>) => {
    if (pointerState.current.pointerId === event.pointerId) {
      cancelInteraction()
    }
  }

  const revealAllNsfw = () => {
    setNsfwRevealed(true)
  }

  // Frames are keyed by page, not by slot, and the pages around the visible
  // ones stay mounted. Turning the page then moves an <img> that has already
  // loaded; recreating it would blank the page until it loads and fades in.
  const mountedIndices = isSpread
    ? [index - 2, index - 1, index, index + 1, index + 2, index + 3]
    : [index - 1, index, index + 1]

  const visibleIndices = isSpread ? [index, index + 1] : [index]
  const visibleLabels = visibleIndices
    .map((viewIndex) => {
      const logicalIndex = toLogicalIndex(viewIndex)
      if (logicalIndex < 0 || logicalIndex >= pages.length) {
        return null
      }
      return logicalIndex + 1
    })
    .filter((value): value is number => value !== null)

  const rangeLabel =
    visibleLabels.length > 1 && visibleLabels[0] !== visibleLabels[1]
      ? `${visibleLabels[0]}-${visibleLabels[1]}`
      : `${visibleLabels[0] ?? 0}`

  const renderPage = (
    page: ReaderPage | null,
    viewIndex: number,
    priority: boolean,
    frame: FrameVariant,
    deferred: boolean,
  ) => {
    if (!page) {
      return null
    }
    if (page.type === 'author') {
      return <AuthorFrame author={page} />
    }
    const logicalIndex = toLogicalIndex(viewIndex)
    return (
      <ImageFrame
        image={page}
        index={logicalIndex}
        revealed={nsfwRevealed}
        onReveal={revealAllNsfw}
        priority={priority}
        frame={frame}
        deferred={deferred}
        onSettled={markSettled}
      />
    )
  }

  return (
    <main className="relative min-h-screen w-full">
      {resolvedBrand ? (
        <a
          href={resolvedBrand.href}
          target={resolvedBrand.target}
          rel={resolvedBrand.rel}
          title={resolvedBrand.title}
          className="absolute bottom-4 right-5 z-20 text-xs uppercase tracking-[0.35em] text-ink/45 transition hover:text-ink/70"
        >
          {resolvedBrand.label}
        </a>
      ) : null}
      {/* Page turning for assistive technology; keyboard users have the arrow keys. */}
      <button type="button" className="sr-only" tabIndex={-1} onClick={() => navigate(1, true)}>
        次のページ
      </button>
      <button type="button" className="sr-only" tabIndex={-1} onClick={() => navigate(-1, true)}>
        前のページ
      </button>
      <p role="status" className="sr-only">
        {rangeLabel} / {pages.length}
      </p>
      <div className="relative z-10 flex h-screen w-screen items-center justify-center p-2 sm:p-6">
        <div
          className="relative h-full w-full max-w-[1500px] select-none animate-soft-in"
          ref={gestureRef}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onPointerCancel={handlePointerCancel}
          onLostPointerCapture={handlePointerCancel}
          role="presentation"
          style={{ touchAction: isZoomed ? 'auto' : IS_FRAMED ? 'pan-y pinch-zoom' : 'pinch-zoom' }}
        >
          {isSpread ? (
            <div className="h-full w-full overflow-hidden rounded-2xl border border-ink/10 bg-white/70 shadow-frame">
              <div className="relative h-full w-full">
                {mountedIndices.map((viewIndex) => {
                  const page = getPageAt(viewIndex)
                  const offset = viewIndex - index
                  const visible = offset === 0 || offset === 1
                  if (!page && !visible) {
                    return null
                  }
                  const isLeft = Math.abs(offset) % 2 === 1
                  return (
                    <div
                      key={viewIndex}
                      className={`absolute inset-y-0 w-1/2 ${isLeft ? 'left-0' : 'left-1/2'} ${
                        visible ? '' : 'invisible'
                      }`}
                    >
                      {renderPage(
                        page,
                        viewIndex,
                        visible,
                        isLeft ? 'spread-left' : 'spread-right',
                        !visible && !visibleSettled,
                      )}
                    </div>
                  )
                })}
              </div>
            </div>
          ) : (
            <div className="relative h-full w-full overflow-hidden flex items-center justify-center">
              <div
                ref={containerRef}
                className="relative h-full max-h-full overflow-hidden rounded-2xl border border-ink/10 bg-white/70 shadow-frame"
                style={{ aspectRatio: '0.7' }}
              >
                <div
                  className="relative h-full w-full"
                  style={{
                    transform: `translateX(${swipeOffset}px)`,
                    transition: isAnimating ? 'transform 200ms ease-out' : 'none',
                  }}
                >
                  {mountedIndices.map((viewIndex) => {
                    const page = getPageAt(viewIndex)
                    const offset = viewIndex - index
                    if (!page && offset !== 0) {
                      return null
                    }
                    // The next page sits to the left: the book reads right to left.
                    // Off-screen pages are inert so Tab skips them.
                    return (
                      <div
                        key={viewIndex}
                        className="absolute inset-y-0 w-full"
                        style={{ left: `${-offset * 100}%` }}
                        {...(offset !== 0 ? INERT : undefined)}
                      >
                        {renderPage(
                          page,
                          viewIndex,
                          offset === 0,
                          'single',
                          offset !== 0 && !visibleSettled,
                        )}
                      </div>
                    )
                  })}
                </div>
              </div>
            </div>
          )}
          {showPageIndicator ? (
            <div
              aria-hidden="true"
              className="pointer-events-none absolute bottom-4 left-1/2 -translate-x-1/2 rounded-full bg-paper/70 px-4 py-1 text-[11px] uppercase tracking-[0.35em] text-ink/70 shadow-md backdrop-blur"
            >
              {rangeLabel} / {pages.length}
            </div>
          ) : null}
          <div className="pointer-events-none absolute inset-y-0 left-0 w-1/5 bg-gradient-to-r from-ink/5 via-transparent to-transparent" />
          <div className="pointer-events-none absolute inset-y-0 right-0 w-1/5 bg-gradient-to-l from-ink/5 via-transparent to-transparent" />
        </div>
      </div>
    </main>
  )
}
