import type {
  AlbumDetail, AlbumSummary, AppSettings, ArtistSummary, LyricPayload,
  MusicTrack, OnlineSourceKey, Quality, SourceCapabilities,
} from '../types'
import {
  createArtistAlbumLoader, getAlbumDetail, getArtistProfile, getBuiltinLyrics,
  providerNames, searchAlbums, searchArtists, searchMusic,
} from './providers'
import type { SourceRuntime } from './sourceRuntime'

export type SearchMode = 'track' | 'album' | 'artist'
export type SearchProviderId = OnlineSourceKey | `nas:${string}`
export type SearchSelection = SearchProviderId | 'all'

export interface SearchPage<Item> {
  list: Item[]
  allPage: number
}

export interface MusicSource {
  id: SearchProviderId
  name: string
  kind: 'lx' | 'synology'
  playable: boolean
  searchTrack: (keyword: string, page: number, settings: AppSettings) => Promise<SearchPage<MusicTrack>>
  searchAlbum: (keyword: string, page: number, settings: AppSettings) => Promise<SearchPage<AlbumSummary>>
  searchArtist: (keyword: string, page: number, settings: AppSettings) => Promise<SearchPage<ArtistSummary>>
  album: (album: AlbumSummary, settings: AppSettings) => Promise<AlbumDetail>
  artist: (artist: ArtistSummary, settings: AppSettings) => Promise<ArtistSummary>
  artistAlbums: typeof createArtistAlbumLoader
  resolveAudio: (track: MusicTrack, quality: Quality) => Promise<SourceAudio>
  lyrics: (track: MusicTrack, settings: AppSettings) => Promise<LyricPayload>
}

export interface SourceAudio {
  url: string
  quality: Quality
  extension?: string
}

export async function resolveLxAudio(runtime: SourceRuntime | null, track: MusicTrack, quality: Quality): Promise<SourceAudio> {
  if (!runtime || track.source === 'synology') throw new Error('请先在设置中启用 LX Music 音源')
  const result = await runtime.request({
    source: track.source,
    action: 'musicUrl',
    info: { type: track.source === 'local' ? null : quality, musicInfo: track },
  }) as { data?: { url?: string; type?: Quality } }
  if (!result.data?.url) throw new Error('LX Music 音源没有返回播放地址')
  return { url: result.data.url, quality: result.data.type ?? quality }
}

export function createLxSources(runtime: SourceRuntime | null, capabilities: SourceCapabilities): MusicSource[] {
  return (Object.keys(providerNames) as OnlineSourceKey[]).map((id) => {
    const playable = capabilities[id]?.actions.includes('musicUrl') ?? false
    return {
      id, name: providerNames[id], kind: 'lx', playable,
      searchTrack: (keyword, page, settings) => searchMusic(id, keyword, page, settings),
      searchAlbum: (keyword, page, settings) => searchAlbums(id, keyword, page, settings),
      searchArtist: (keyword, page, settings) => searchArtists(id, keyword, page, settings),
      album: getAlbumDetail,
      artist: getArtistProfile,
      artistAlbums: createArtistAlbumLoader,
      async resolveAudio(track, quality) {
        if (!playable) throw new Error(`当前 LX Music 音源不支持${providerNames[id]}播放`)
        return resolveLxAudio(runtime, track, quality)
      },
      lyrics: getBuiltinLyrics,
    }
  })
}

export const searchProviderId = (item: MusicTrack | AlbumSummary | ArtistSummary) =>
  item.source === 'synology' ? `nas:${item.synology?.connectionId ?? ''}` as const
    : item.source === 'local' ? undefined : item.source

export function musicSourceName(item: MusicTrack | AlbumSummary | ArtistSummary) {
  if (item.source === 'local') return '本地'
  return item.source === 'synology' ? '群晖 NAS' : providerNames[item.source]
}

export function canSearchAllSources(sources: readonly MusicSource[]) {
  return sources.length > 1 && sources.some(({ kind }) => kind === 'synology')
}

export function selectSearchProvider(sources: readonly MusicSource[], selected: SearchSelection): SearchSelection | undefined {
  const combined = canSearchAllSources(sources)
  if (selected === 'all' && combined) return selected
  if (sources.some((source) => source.id === selected)) return selected
  if (combined) return 'all'
  return sources.find((source) => source.playable)?.id ?? sources[0]?.id
}

export async function searchConnectedSources<Item>(
  sources: readonly MusicSource[],
  selection: SearchSelection,
  page: number,
  previousPages: Readonly<Record<string, number>>,
  search: (source: MusicSource) => Promise<SearchPage<Item>>,
) {
  const selected = sources.filter((source) => selection === 'all' || selection === source.id)
  if (!selected.length) throw new Error('请在设置中连接音乐源')
  const targets = selected.filter(({ id }) => page === 1 || page <= (previousPages[id] ?? Infinity))
  const results = await Promise.allSettled(targets.map(search))
  const pages = { ...(page === 1 ? {} : previousPages) }
  const failures: string[] = []
  const list: Item[] = []
  let successes = 0
  results.forEach((result, index) => {
    const source = targets[index]
    if (result.status === 'fulfilled') {
      successes += 1
      pages[source.id] = result.value.allPage
      list.push(...result.value.list)
    } else {
      const reason = result.reason instanceof Error ? result.reason.message : String(result.reason)
      failures.push(`${source.name}：${reason}`)
    }
  })
  if (!successes && failures.length) throw new Error(failures.join('；'))
  return { list, pages, allPage: Math.max(1, ...Object.values(pages)), warning: failures.join('；') }
}

const normalized = (value: string) => value.normalize('NFKC').toLowerCase().replace(/[\p{P}\p{Z}\s]+/gu, '')
const lyricArtists = (value: string) => value.split(/\s*(?:[、／/,，;；&＆]|\bfeat\.?\s+)\s*/i)
  .map(normalized).filter(Boolean).sort().join(':')

export async function matchPlatformLyrics(track: MusicTrack, settings: AppSettings) {
  const title = normalized(track.name)
  const artist = lyricArtists(track.singer)
  if (!title || !artist) throw new Error('歌曲缺少匹配歌词所需的歌名或歌手')
  const keyword = `${track.name} ${track.singer}`
  const providers = ['wy', 'tx', 'kw', 'kg', 'mg'] as const
  const matches = providers.map(async (provider) => {
    const { list } = await searchMusic(provider, keyword, 1, settings)
    const candidates = list.filter((item) => normalized(item.name) === title && lyricArtists(item.singer) === artist)
    const byDuration = candidates.map((item) => {
      const [minutes, seconds] = (item.interval ?? '').split(':').map(Number)
      const gap = track._interval && Number.isFinite(minutes * 60 + seconds)
        ? Math.abs(track._interval / 1000 - (minutes * 60 + seconds)) : 0
      return { item, gap }
    }).filter(({ gap }) => gap <= 12).sort((left, right) => left.gap - right.gap)
    for (const { item } of byDuration.slice(0, 2)) {
      const lyrics = await getBuiltinLyrics(item, settings).catch(() => null)
      if (lyrics && /\[\d{1,3}:\d{1,2}/.test(lyrics.lyric)) return lyrics
    }
    throw new Error('未找到匹配的歌词')
  })
  return Promise.any(matches).catch(() => { throw new Error('未找到匹配的歌词') })
}
