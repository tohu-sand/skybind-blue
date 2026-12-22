export type FrameVariant = 'single' | 'spread-left' | 'spread-right'

// Spread pages meet at the gutter; a single page is centered.
export const getObjectPositionClass = (frame: FrameVariant) => {
  if (frame === 'spread-left') {
    return 'object-right'
  }
  if (frame === 'spread-right') {
    return 'object-left'
  }
  return 'object-center'
}
