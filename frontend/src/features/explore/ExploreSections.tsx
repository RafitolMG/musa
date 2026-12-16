import type { ExploreCard, ExploreOverview } from '@/shared/api/types'
import { GenreCard, QuickTile } from '@/features/tracks/cards'
import { useT } from '@/shared/i18n'
import { LoadError } from '@/shared/ui/LoadError'
import { Section, Shelf, Skeleton } from '@/shared/ui/Section'
import { explorePath, exploreTitle } from './lib'

export function yourGenres(data: ExploreOverview | undefined): ExploreCard[] {
  if (!data) return []
  return data.yours.flatMap((slug) => data.genres.filter((g) => g.slug === slug))
}

/** The user's genres as a shelf of cards; `to` adds the "see all" link. */
export function YourGenres({ data, to }: { data: ExploreOverview | undefined; to?: string }) {
  const t = useT()
  const yours = yourGenres(data)
  if (yours.length === 0) return null
  return (
    <Section title={t('explore.yours')} to={to}>
      <Shelf>
        {yours.map((g, i) => (
          <GenreCard key={g.slug} card={g} index={i} />
        ))}
      </Shelf>
    </Section>
  )
}

function TileGrid({ title, items }: { title: string; items: ExploreCard[] }) {
  if (items.length === 0) return null
  return (
    <Section title={title}>
      <div className="grid grid-cols-2 gap-2 sm:gap-3 lg:grid-cols-3 xl:grid-cols-4">
        {items.map((c) => (
          <QuickTile key={c.slug} label={exploreTitle(c)} art={c.covers[0]} to={explorePath(c.slug)} />
        ))}
      </div>
    </Section>
  )
}

/** Search's idle page: the user's genres, then every other genre and mood. */
export function ExploreBrowse({ data, loading, onRetry }: {
  data: ExploreOverview | undefined
  loading: boolean
  /** Set when the genres couldn't load. */
  onRetry?: () => void
}) {
  const t = useT()
  if (loading)
    return (
      <div className="grid grid-cols-2 gap-2 sm:gap-3 lg:grid-cols-3 xl:grid-cols-4" aria-hidden>
        {Array.from({ length: 8 }, (_, i) => (
          <Skeleton key={i} className="h-12 sm:h-14 rounded-sm" />
        ))}
      </div>
    )
  if (!data) return onRetry ? <Section title={t('explore.genres')}><LoadError onRetry={onRetry} /></Section> : null
  const yours = new Set(data.yours)
  return (
    <>
      <YourGenres data={data} />
      <TileGrid title={t(yours.size ? 'explore.moreGenres' : 'explore.genres')} items={data.genres.filter((g) => !yours.has(g.slug))} />
      <TileGrid title={t('explore.moods')} items={data.moods} />
    </>
  )
}
