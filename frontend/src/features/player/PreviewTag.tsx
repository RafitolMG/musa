/** The tag of a song that isn't downloaded, which plays as a preview. */
export function PreviewTag({ className = '' }: { className?: string }) {
  return <span className={`remote-tag ${className}`}>YT</span>
}
