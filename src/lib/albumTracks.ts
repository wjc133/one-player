import type { AlbumDetail, AlbumSummary, MusicTrack, SavedAlbum } from '../types'

export interface AlbumTrackGroup {
  name: string | null
  tracks: MusicTrack[]
}

export const albumCollectionKey = (album: AlbumSummary) =>
  `${album.source}:${album.id || album.albumMid || `${album.singer}:${album.name}`}`

export function normalizeSavedAlbums(albums: Array<SavedAlbum | AlbumSummary>): SavedAlbum[] {
  return albums.map((item) => {
    if (!('album' in item)) return { album: item, tracks: [], savedAt: Date.now() }
    const tracks = Array.isArray(item.tracks) ? item.tracks : []
    const groups = item.trackGroups
    const validGroups = Array.isArray(groups) &&
      groups.every((group) => group && typeof group.name === 'string' && group.name.trim() &&
        Number.isSafeInteger(group.trackCount) && group.trackCount >= 0) &&
      groups.reduce((total, group) => total + group.trackCount, 0) === tracks.length
    return {
      album: item.album,
      tracks,
      savedAt: item.savedAt || Date.now(),
      coverDataUrl: item.coverDataUrl,
      trackGroups: groups === undefined ? undefined : validGroups ? groups : [],
    }
  })
}

export function savedAlbumDetail(savedAlbum: SavedAlbum): AlbumDetail {
  const { album, coverDataUrl, tracks } = savedAlbum
  return {
    album: { ...album, img: coverDataUrl ?? album.img },
    list: coverDataUrl && savedAlbum.trackGroups === undefined
      ? tracks.map((track) => ({ ...track, img: coverDataUrl }))
      : tracks,
  }
}

export function updateSavedAlbumFromProvider(savedAlbum: SavedAlbum, detail: AlbumDetail): SavedAlbum {
  return {
    ...savedAlbum,
    album: detail.album,
    tracks: savedAlbum.trackGroups === undefined ? detail.list : savedAlbum.tracks,
  }
}

export function getAlbumTrackGroups(
  tracks: MusicTrack[],
  groups: SavedAlbum['trackGroups'],
): AlbumTrackGroup[] {
  if (!groups?.length) return [{ name: null, tracks }]

  let offset = 0
  return groups.map(({ name, trackCount }) => {
    const groupTracks = tracks.slice(offset, offset + trackCount)
    offset += trackCount
    return { name, tracks: groupTracks }
  })
}

export function saveAlbumTrackGroups(savedAlbum: SavedAlbum, groups: AlbumTrackGroup[]): SavedAlbum {
  return {
    ...savedAlbum,
    tracks: groups.flatMap(({ tracks }) => tracks),
    trackGroups: groups.flatMap(({ name, tracks }) =>
      name === null ? [] : [{ name: name.trim(), trackCount: tracks.length }],
    ),
  }
}
