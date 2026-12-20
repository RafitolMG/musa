import { lazy, useEffect } from 'react'
import { Navigate, Route, Routes, useParams } from 'react-router-dom'
import LoginPage from '@/pages/LoginPage'
import { RequireAuth } from '@/features/auth/RequireAuth'
import { RequireAdmin } from '@/features/auth/RequireAdmin'
import { useAuth } from '@/features/auth/AuthProvider'
import { AppShell } from './shell/AppShell'
import { NotFound } from './NotFound'

const pages = {
  home: () => import('@/pages/HomePage'),
  search: () => import('@/pages/SearchPage'),
  library: () => import('@/pages/LibraryPage'),
  videos: () => import('@/pages/VideosPage'),
  downloads: () => import('@/pages/DownloadsPage'),
  playlist: () => import('@/pages/PlaylistDetailPage'),
  liked: () => import('@/pages/LikedSongsPage'),
  album: () => import('@/pages/AlbumPage'),
  artist: () => import('@/pages/ArtistPage'),
  mix: () => import('@/pages/MixPage'),
  radio: () => import('@/pages/RadioPage'),
  explore: () => import('@/pages/ExplorePage'),
  explorePlaylist: () => import('@/pages/ExplorePlaylistPage'),
  stats: () => import('@/pages/StatsPage'),
  import: () => import('@/pages/ImportPage'),
  settings: () => import('@/pages/SettingsPage'),
  desktopApp: () => import('@/pages/DesktopAppPage'),
  admin: () => import('@/pages/AdminPage'),
  video: () => import('@/pages/VideoPage'),
}

const HomePage = lazy(pages.home)
const SearchPage = lazy(pages.search)
const LibraryPage = lazy(pages.library)
const VideosPage = lazy(pages.videos)
const DownloadsPage = lazy(pages.downloads)
const PlaylistDetailPage = lazy(pages.playlist)
const LikedSongsPage = lazy(pages.liked)
const AlbumPage = lazy(pages.album)
const ArtistPage = lazy(pages.artist)
const MixPage = lazy(pages.mix)
const RadioPage = lazy(pages.radio)
const ExplorePage = lazy(pages.explore)
const ExplorePlaylistPage = lazy(pages.explorePlaylist)
const StatsPage = lazy(pages.stats)
const ImportPage = lazy(pages.import)
const SettingsPage = lazy(pages.settings)
const DesktopAppPage = lazy(pages.desktopApp)
const AdminPage = lazy(pages.admin)
const VideoPage = lazy(pages.video)

/** Once signed in, fetch every page chunk while the browser is idle so moving
 *  around never waits on a network round trip for code. */
function PrefetchPages() {
  const { user } = useAuth()
  useEffect(() => {
    if (!user) return
    const run = () => {
      for (const [name, load] of Object.entries(pages)) {
        if (name === 'admin' && user.role !== 'ADMIN') continue
        void load().catch(() => {})
      }
    }
    if ('requestIdleCallback' in window) {
      const id = window.requestIdleCallback(run, { timeout: 4000 })
      return () => window.cancelIdleCallback(id)
    }
    const id = setTimeout(run, 1500)
    return () => clearTimeout(id)
  }, [user])
  return null
}

function LegacyPlaylistAlias() {
  const { id } = useParams()
  return <Navigate to={`/playlists/${id}`} replace />
}

export function AppRouter() {
  return (
    <>
      <PrefetchPages />
      <Routes>
        <Route path="/login" element={<LoginPage />} />
        <Route
          element={
            <RequireAuth>
              <AppShell />
            </RequireAuth>
          }
        >
          <Route index element={<HomePage />} />
          <Route path="search" element={<SearchPage />} />
          <Route path="library" element={<LibraryPage />} />
          <Route path="videos" element={<VideosPage />} />
          <Route path="downloads" element={<DownloadsPage />} />
          <Route path="playlists/liked" element={<LikedSongsPage />} />
          <Route path="playlists/:id" element={<PlaylistDetailPage />} />
          <Route path="albums/find" element={<AlbumPage />} />
          <Route path="albums/:id" element={<AlbumPage />} />
          <Route path="artists/:name" element={<ArtistPage />} />
          <Route path="mixes/:id" element={<MixPage />} />
          <Route path="radio/:videoId" element={<RadioPage />} />
          <Route path="explore/playlists/:id" element={<ExplorePlaylistPage />} />
          <Route path="explore/:slug" element={<ExplorePage />} />
          <Route path="stats" element={<StatsPage />} />
          <Route path="import" element={<ImportPage />} />
          <Route path="settings" element={<SettingsPage />} />
          <Route path="app" element={<DesktopAppPage />} />
          <Route path="video/local/:key" element={<VideoPage />} />
          <Route path="video/:id" element={<VideoPage />} />
          <Route
            path="admin"
            element={
              <RequireAdmin>
                <AdminPage />
              </RequireAdmin>
            }
          />
          {/* Pre-2026-12 paths, kept for bookmarks and the Android back stack. */}
          <Route path="catalog" element={<Navigate to="/library?tab=catalog" replace />} />
          <Route path="capture" element={<Navigate to="/search" replace />} />
          <Route path="albums" element={<Navigate to="/library?tab=albums" replace />} />
          <Route path="playlists" element={<Navigate to="/library" replace />} />
          <Route path="queue" element={<Navigate to="/downloads" replace />} />
          <Route path="categories/*" element={<Navigate to="/search" replace />} />
          <Route path="playlist/:id" element={<LegacyPlaylistAlias />} />
          <Route path="*" element={<NotFound />} />
        </Route>
      </Routes>
    </>
  )
}
