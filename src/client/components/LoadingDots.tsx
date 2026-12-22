export default function LoadingDots() {
  return (
    <div className="mt-6 flex items-center justify-center gap-2">
      <span className="h-2 w-2 rounded-full bg-accent animate-breath" />
      <span
        className="h-2 w-2 rounded-full bg-accent/70 animate-breath"
        style={{ animationDelay: '180ms' }}
      />
      <span
        className="h-2 w-2 rounded-full bg-accent/40 animate-breath"
        style={{ animationDelay: '360ms' }}
      />
    </div>
  )
}
