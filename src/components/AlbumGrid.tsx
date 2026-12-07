import { Music2 } from 'lucide-react'
import { musicSourceName } from '../lib/musicSources'
import type { AlbumSummary } from '../types'
import { CachedCover } from './CachedCover'

export function AlbumGrid({ albums, onOpen, sourceName = musicSourceName }: {
  albums: AlbumSummary[]
  onOpen: (album: AlbumSummary) => void
  sourceName?: (album: AlbumSummary) => string
}) {
  if (!albums.length) return null

  return (
    <div className="album-grid">
      {albums.map((album) => (
        <button
          className="album-card"
          key={`${album.source}_${album.id}`}
          onClick={() => onOpen(album)}
        >
          <div className="album-card-cover">
            <CachedCover url={album.img} fallback={<Music2 size={25} />} />
          </div>
          <div className="album-card-info">
            <strong>{album.name}</strong>
            <span>{album.singer || '未知歌手'}</span>
            <small>
              {[album.publishTime, album.songCount && `${album.songCount} 首`]
                .filter(Boolean)
                .concat(sourceName(album))
                .join(' · ')}
            </small>
          </div>
        </button>
      ))}
    </div>
  )
}
