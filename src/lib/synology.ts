import { invoke } from '@tauri-apps/api/core'
import type { AlbumSummary, ArtistSummary, MusicTrack, Quality } from '../types'
import { matchPlatformLyrics, type MusicSource } from './musicSources'

export interface SynologyProfile {
  id: string
  name: string
  address: string
  account: string
  allowInvalidCertificate: boolean
}

type LoginResult = { status: 'connected' } | { status: 'otp'; challenge?: string; message: string }
type SynologyError = { message: string; expired?: boolean }
type Operation = 'search' | 'songs' | 'albums' | 'lyrics' | 'rating' | 'playlists' | 'playlist'
  | 'createPlaylist' | 'renamePlaylist' | 'deletePlaylist' | 'updateSongs'
type Params = Record<string, string | number | boolean>

export const connectSynology = (login: SynologyProfile & { password: string; otp?: string; challenge?: string }) =>
  invoke<LoginResult>('connect_synology', { login })

export const disconnectSynology = (id: string) => invoke<void>('disconnect_synology', { id })

export const synologyMediaUrl = (id: string, songId: string, kind: 'audio' | 'transcode' | 'cover') =>
  invoke<string>('synology_media_url', { id, songId, kind })

export function synologyError(error: unknown, expire?: () => void) {
  if (error && typeof error === 'object' && 'message' in error) {
    const failure = error as SynologyError
    if (failure.expired) expire?.()
    return new Error(failure.message)
  }
  return new Error(String(error))
}

interface Song {
  id?: string
  title?: string
  path?: string
  additional?: {
    song_tag?: { album?: string; album_artist?: string; artist?: string; disc?: number; track?: number }
    song_audio?: { container?: string; codec?: string; duration?: number; bitrate?: number; filesize?: number; bitdepth?: number }
    song_rating?: { rating?: number }
  }
}

interface NasAlbum {
  name?: string
  album_artist?: string
  artist?: string
  display_artist?: string
  year?: number
}

interface Catalog {
  songs?: Song[]
  albums?: NasAlbum[]
  artists?: { name?: string }[]
  songTotal?: number
  albumTotal?: number
  artistTotal?: number
  total?: number
}

export interface SynologyPlaylist {
  id: string
  name: string
  type?: string
  library?: string
}

const pageSize = 30
const songFields = 'song_tag,song_audio,song_rating'
const pagination = (page: number, limit = pageSize) => ({ offset: (page - 1) * limit, limit })
const pages = (total: number | undefined, count: number, page: number, limit = pageSize) =>
  Number.isFinite(Number(total)) ? Math.max(1, Math.ceil(Number(total) / limit)) : page + Number(count === limit)

const albumId = (connectionId: string, name: string, artist: string) => JSON.stringify([connectionId, name, artist])
const coverId = (id: string, songId: string) => `nas-cover:${JSON.stringify([id, songId])}`

const nasAlbum = (id: string, item: NasAlbum): AlbumSummary[] => {
  if (!item.name) return []
  const artist = item.album_artist || item.artist || ''
  return [{
    id: albumId(id, item.name, artist),
    name: item.name,
    singer: item.display_artist || artist,
    source: 'synology',
    synology: { connectionId: id, albumArtist: artist },
    img: null,
    publishTime: item.year ? String(item.year) : undefined,
  }]
}

function nasTrack(id: string, song: Song): MusicTrack[] {
  if (!song.id) return []
  const { song_audio: audio, song_tag: tag, song_rating: rating } = song.additional ?? {}
  const rawExtension = song.path?.split('.').at(-1)?.toLowerCase()
    || (audio?.container || audio?.codec || '').toLowerCase()
  const transcode = song.id.includes('_v_') || !['mp3', 'm4a', 'aac', 'flac', 'wav'].includes(rawExtension)
  const extension = transcode ? 'mp3' : rawExtension
  const quality: Quality = transcode ? '320k'
    : extension === 'flac' || extension === 'wav'
      ? (audio?.bitdepth ?? 0) > 16 ? 'flac24bit' : 'flac'
      : (audio?.bitrate ?? 320_000) < 192_000 ? '128k' : '320k'
  const seconds = Number(audio?.duration)
  const hasDuration = Number.isFinite(seconds) && seconds >= 0
  const size = audio?.filesize ? `${(audio.filesize / 1024 ** 2).toFixed(2)} MB` : null
  const albumArtist = tag?.album_artist || tag?.artist || ''
  return [{
    id: JSON.stringify([id, song.id]),
    source: 'synology',
    songmid: song.id,
    name: song.title || song.path?.split('/').at(-1) || song.id,
    singer: tag?.artist || tag?.album_artist || '',
    albumName: tag?.album || '',
    albumId: tag?.album ? albumId(id, tag.album, albumArtist) : undefined,
    interval: hasDuration ? `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, '0')}` : null,
    _interval: hasDuration ? seconds * 1000 : undefined,
    img: coverId(id, song.id),
    types: [{ type: quality, size }],
    _types: { [quality]: { size } },
    typeUrl: {},
    ext: extension,
    synology: { connectionId: id, albumArtist, rating: Number(rating?.rating) || 0 },
  }]
}

export function isEditableNasPlaylist(playlist: SynologyPlaylist) {
  return !playlist.id.includes('__SYNO_AUDIO_SHARED_SONGS__')
    && playlist.type === 'normal' && playlist.library === 'personal'
}

export function createSynologySource(profile: SynologyProfile, expire: () => void) {
  const { id } = profile
  const request = <T,>(operation: Operation, params: Params = {}) =>
    invoke<T>('synology_request', { id, operation, params })
      .catch((error) => { throw synologyError(error, expire) })
  const search = (keyword: string, page: number) => request<Catalog>('search', {
    keyword, library: 'all', ...pagination(page), sort_by: 'title', sort_direction: 'ASC', additional: songFields,
  })
  const tracks = (songs: Song[] = []) => songs.flatMap((song) => nasTrack(id, song))
  const albums = (items: NasAlbum[] = []) => items.flatMap((album) => nasAlbum(id, album))
  const browseSongs = async (page: number, filters: Params = {}, limit = pageSize) => {
    const raw = await request<Catalog>('songs', {
      library: 'all', ...pagination(page, limit), sort_by: 'title', sort_direction: 'ASC', additional: songFields, ...filters,
    })
    return { list: tracks(raw.songs), allPage: pages(raw.total, raw.songs?.length ?? 0, page, limit) }
  }
  const playlistSongs = async (playlist: SynologyPlaylist, offset: number, limit: number) => {
    const raw = await request<Catalog & {
      playlists?: Array<Catalog & {
        additional?: { songs?: Song[]; songs_total?: number; songs_offset?: number }
        songs_total?: number
      }>
    }>('playlist', {
      id: playlist.id, library: playlist.library ?? 'all', songs_offset: offset, songs_limit: limit,
      additional: 'songs_song_tag,songs_song_audio,songs_song_rating', sort_direction: 'ASC',
    })
    const item = raw.playlists?.[0]
    if (!item && !raw.songs) throw new Error('Audio Station 未返回该歌单')
    return {
      songs: raw.songs ?? item?.songs ?? item?.additional?.songs ?? [],
      offset: item?.additional?.songs_offset ?? offset,
      total: item?.songs_total ?? item?.additional?.songs_total ?? item?.total ?? raw.songTotal ?? (item ? undefined : raw.total),
    }
  }

  return {
    id: `nas:${id}`,
    name: profile.name,
    kind: 'synology',
    playable: true,
    async searchTrack(keyword, page) {
      const raw = await search(keyword, page)
      return { list: tracks(raw.songs), allPage: pages(raw.songTotal, raw.songs?.length ?? 0, page) }
    },
    async searchAlbum(keyword, page) {
      const raw = await search(keyword, page)
      return { list: albums(raw.albums), allPage: pages(raw.albumTotal, raw.albums?.length ?? 0, page) }
    },
    async searchArtist(keyword, page) {
      const raw = await search(keyword, page)
      const list: ArtistSummary[] = (raw.artists ?? []).flatMap(({ name }) => name
        ? [{ id: JSON.stringify([id, name]), name, source: 'synology', img: null, synology: { connectionId: id } }]
        : [])
      return { list, allPage: pages(raw.artistTotal, raw.artists?.length ?? 0, page) }
    },
    async album(album) {
      const list: MusicTrack[] = []
      let previousFirst = ''
      for (let page = 1; ; page += 1) {
        const result = await browseSongs(page, {
          album: album.name, album_artist: album.synology?.albumArtist ?? '', sort_by: 'track',
        }, 100)
        if (!result.list.length) break
        if (result.list[0].id === previousFirst) throw new Error('Audio Station 返回了重复的专辑分页')
        previousFirst = result.list[0].id
        list.push(...result.list)
        if (page >= result.allPage) break
      }
      return { album: { ...album, songCount: list.length, img: album.img ?? list[0]?.img ?? null }, list }
    },
    async artist(artist) { return artist },
    artistAlbums: (artist) => async (page) => {
      const raw = await request<Catalog>('albums', { artist: artist.name, library: 'all', ...pagination(page), sort_by: 'year', sort_direction: 'DESC' })
      return { list: albums(raw.albums), hasMore: page < pages(raw.total, raw.albums?.length ?? 0, page) }
    },
    async resolveAudio(track) {
      const songId = String(track.songmid)
      const transcode = songId.includes('_v_') || !['mp3', 'm4a', 'aac', 'flac', 'wav'].includes(track.ext ?? '')
      const url = await synologyMediaUrl(id, songId, transcode ? 'transcode' : 'audio')
        .catch((error) => { throw synologyError(error, expire) })
      return { url, quality: transcode ? '320k' : track.types[0]?.type ?? '320k', extension: transcode ? 'mp3' : track.ext }
    },
    async lyrics(track, settings) {
      const raw = await request<{ lyrics?: string }>('lyrics', { id: String(track.songmid) }).catch(() => null)
      if (raw?.lyrics && /\[\d{1,3}:\d{1,2}/.test(raw.lyrics)) return { lyric: raw.lyrics }
      return matchPlatformLyrics(track, settings)
    },
    browseSongs,
    checkSession: () => request('songs', { library: 'all', limit: 1 }),
    async playlists(page: number) {
      const raw = await request<{ playlists?: SynologyPlaylist[]; total?: number }>('playlists', { library: 'all', ...pagination(page) })
      return { list: raw.playlists ?? [], allPage: pages(raw.total, raw.playlists?.length ?? 0, page) }
    },
    async playlist(playlist: SynologyPlaylist, page: number) {
      const { offset, limit } = pagination(page)
      const data = await playlistSongs(playlist, offset, limit)
      return { list: tracks(data.songs), allPage: pages(data.total, data.songs.length, page) }
    },
    createPlaylist: (name: string) => request('createPlaylist', { name, library: 'personal' }),
    renamePlaylist: (playlist: SynologyPlaylist, name: string) => request('renamePlaylist', { id: playlist.id, new_name: name, library: 'personal' }),
    deletePlaylist: (playlist: SynologyPlaylist) => request('deletePlaylist', { id: playlist.id }),
    addSong: (playlist: SynologyPlaylist, track: MusicTrack) => {
      if (track.synology?.connectionId !== id) throw new Error('只能添加这台 NAS 上的歌曲')
      return request('updateSongs', { id: playlist.id, offset: -1, limit: 0, songs: String(track.songmid), skip_duplicate: true })
    },
    async removeSong(playlist: SynologyPlaylist, page: number, index: number, visible: MusicTrack[]) {
      const offset = pagination(page).offset
      const batch = await playlistSongs(playlist, offset, pageSize)
      if (batch.offset !== offset || tracks(batch.songs).map(({ id }) => id).join('\n') !== visible.map(({ id }) => id).join('\n')) {
        throw new Error('群晖歌单已变更，请刷新后重试')
      }
      if (batch.songs.some(({ id }) => !id) || batch.songs[index]?.id !== String(visible[index]?.songmid)
        || batch.total === undefined) throw new Error('无法确认歌单中的歌曲位置')
      const start = offset + index
      const count = Number(batch.total) - start
      if (!Number.isSafeInteger(count) || count < 1) throw new Error('群晖返回了无效的歌单长度')
      const suffix = await playlistSongs(playlist, start, count)
      if (suffix.offset !== start || Number(suffix.total) !== Number(batch.total) || suffix.songs.length !== count
        || batch.songs.slice(index).some(({ id }, suffixIndex) => id !== suffix.songs[suffixIndex]?.id)
        || suffix.songs.some(({ id }) => !id || id.includes(','))) {
        throw new Error('无法确认群晖歌单的完整曲目顺序，请刷新后重试')
      }
      await request('updateSongs', { id: playlist.id, offset: start, limit: count, songs: suffix.songs.slice(1).map(({ id }) => id).join(',') })
    },
    setRating: (track: MusicTrack, rating: number) => request('rating', { id: String(track.songmid), rating }),
  } satisfies MusicSource & Record<'browseSongs' | 'checkSession' | 'playlists' | 'playlist' | 'createPlaylist' | 'renamePlaylist' | 'deletePlaylist' | 'addSong' | 'removeSong' | 'setRating', unknown>
}

export type SynologySource = ReturnType<typeof createSynologySource>
