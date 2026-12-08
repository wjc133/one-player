import { ChevronLeft, ChevronRight, Download, HardDrive, ListPlus, Music2, Play, Plus, RefreshCw, Trash2 } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import type { MusicTrack } from '../types'
import { playbackTrackKey } from '../lib/playback'
import { isEditableNasPlaylist, type SynologyPlaylist, type SynologySource } from '../lib/synology'
import { Select } from './Select'
import { CachedCover } from './CachedCover'
import { PlaylistDeleteDialog, PlaylistRenameDialog } from './PlaylistDialogs'
import type { SearchPage } from '../lib/musicSources'

interface LibraryProps {
  sources: SynologySource[]
  onConnect: () => void
  onPlay: (track: MusicTrack, tracks: MusicTrack[]) => void
  onDownload: (track: MusicTrack) => void
}

export function SynologyLibrary({ sources, onConnect, onPlay, onDownload }: LibraryProps) {
  const [id, setId] = useState(sources[0]?.id)
  const source = sources.find((item) => item.id === id) ?? sources[0]

  return (
    <section>
      <div className="library-detail-heading">
        <h2>群晖音乐库</h2>
        {source && sources.length > 1 && (
          <Select label="选择群晖 NAS" value={source.id} options={sources.map(({ id, name }) => ({ value: id, label: name }))}
            onChange={setId} />
        )}
      </div>
      {source ? <NasCatalog key={source.id} source={source} onPlay={onPlay} onDownload={onDownload} />
        : <button className="secondary-button" onClick={onConnect}><HardDrive size={16} /> 连接群晖 NAS</button>}
    </section>
  )
}

type TrackLoad = {
  pages: MusicTrack[][]
  status: 'loading' | 'ready' | 'error'
  hasMore: boolean
  error?: string
}

const initialTrackLoad: TrackLoad = { pages: [], status: 'loading', hasMore: true }

function NasCatalog({ source, onPlay, onDownload }: Pick<LibraryProps, 'onPlay' | 'onDownload'> & { source: SynologySource }) {
  const [playlists, setPlaylists] = useState<SynologyPlaylist[]>([])
  const [playlist, setPlaylist] = useState<SynologyPlaylist | null>(null)
  const [listPage, setListPage] = useState(1)
  const [allListPages, setAllListPages] = useState(1)
  const [trackLoad, setTrackLoad] = useState(initialTrackLoad)
  const { pages, status, hasMore, error } = trackLoad
  const page = pages.length + 1
  const tracks = pages.flat()
  const footerRef = useRef<HTMLDivElement>(null)
  const [refresh, setRefresh] = useState(0)
  const [busy, setBusy] = useState(false)
  const [playlistError, setPlaylistError] = useState('')
  const [actionError, setActionError] = useState('')
  const [dialog, setDialog] = useState<'create' | 'rename' | 'delete' | null>(null)
  const [adding, setAdding] = useState<MusicTrack | null>(null)
  const [destination, setDestination] = useState('')
  const [feedback, setFeedback] = useState('')

  useEffect(() => {
    let active = true
    setPlaylistError('')
    void source.playlists(listPage).then(({ list, allPage }) => {
      if (!active) return
      setAllListPages(allPage)
      if (listPage > allPage) setListPage(allPage)
      setPlaylists(list)
    }).catch((reason) => { if (active) setPlaylistError(String(reason)) })
    return () => { active = false }
  }, [source, refresh, listPage])

  useEffect(() => {
    if (status !== 'loading') return
    let active = true
    const load: Promise<SearchPage<MusicTrack>> = playlist ? source.playlist(playlist, page) : source.browseSongs(page)
    void load.then(({ list, allPage }) => {
      if (!active) return
      setTrackLoad((current) => ({
        pages: [...current.pages, list],
        status: 'ready',
        hasMore: page < allPage,
      }))
    }).catch((reason) => {
      if (active) setTrackLoad((current) => ({ ...current, status: 'error', error: reason instanceof Error ? reason.message : String(reason) }))
    })
    return () => { active = false }
  }, [source, playlist, page, refresh, status])

  useEffect(() => {
    const footer = footerRef.current
    const root = footer?.closest('.library-detail')
    if (!footer || !root || !hasMore || status !== 'ready' || busy) return
    const observer = new IntersectionObserver((entries) => {
      if (!entries.some((entry) => entry.isIntersecting)) return
      observer.disconnect()
      setTrackLoad((current) => current.status === 'ready' && current.pages.length + 1 === page
        ? { ...current, status: 'loading' } : current)
    }, { root })
    observer.observe(footer)
    return () => observer.disconnect()
  }, [busy, hasMore, page, status])

  function reloadTracks() {
    footerRef.current?.closest('.library-detail')?.scrollTo({ top: 0 })
    setTrackLoad(initialTrackLoad)
    setRefresh((current) => current + 1)
  }

  function select(playlist: SynologyPlaylist | null) {
    setPlaylist(playlist)
    reloadTracks()
    setActionError('')
    setFeedback('')
  }

  async function addToPlaylist() {
    const target = playlists.find(({ id }) => id === destination)
    if (!target || !adding) return
    setBusy(true)
    setActionError('')
    try {
      await source.addSong(target, adding)
      setFeedback(`已将「${adding.name}」加入「${target.name}」`)
      setAdding(null)
      if (playlist?.id === target.id) reloadTracks()
    } catch (reason) {
      setActionError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setBusy(false)
    }
  }

  async function removeSong(track: MusicTrack, pageIndex: number, index: number) {
    if (!playlist || !window.confirm(`将「${track.name}」从「${playlist.name}」移除？`)) return
    setBusy(true)
    setActionError('')
    try {
      await source.removeSong(playlist, pageIndex + 1, index, pages[pageIndex])
      reloadTracks()
    } catch (reason) {
      setActionError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setBusy(false)
    }
  }

  const writable = playlists.filter(isEditableNasPlaylist)
  return (
    <>
      <div className="nas-library-tools">
        <Select label="群晖歌单" value={playlist?.id ?? ''} options={[
          { value: '', label: '全部歌曲' },
          ...(playlist && !playlists.some(({ id }) => id === playlist.id) ? [{ value: playlist.id, label: playlist.name }] : []),
          ...playlists.map(({ id, name }) => ({ value: id, label: name })),
        ]} disabled={busy} onChange={(id) => select(id === playlist?.id ? playlist : playlists.find((item) => item.id === id) ?? null)} />
        {allListPages > 1 && <Pager label="歌单" page={listPage} total={allListPages} disabled={busy} change={setListPage} />}
        <button className="secondary-button" onClick={() => setDialog('create')} disabled={busy}><Plus size={16} /> 新建个人歌单</button>
        {playlist && isEditableNasPlaylist(playlist) && <>
          <button className="secondary-button" onClick={() => setDialog('rename')} disabled={busy}>重命名</button>
          <button className="secondary-button danger" onClick={() => setDialog('delete')} disabled={busy}><Trash2 size={15} /> 删除歌单</button>
        </>}
        <button className="icon-button" aria-label="刷新群晖音乐库" disabled={busy || status === 'loading'} onClick={reloadTracks}><RefreshCw size={17} /></button>
      </div>
      <div className="results-heading">
        <h2>{playlist?.name ?? '全部歌曲'}</h2>
      </div>
      {feedback && <p className="artist-message" role="status">{feedback}</p>}
      {playlistError && <p className="download-error" role="alert">歌单加载失败：{playlistError}</p>}
      {actionError && !adding && <p className="download-error" role="alert">{actionError}</p>}
      {!tracks.length && status === 'ready' && <p className="artist-message" role="status">暂无歌曲</p>}
      {!!tracks.length && (
          <ul className={`nas-track-list${playlist && isEditableNasPlaylist(playlist) ? ' editable' : ''}`}>
            {pages.map((batch, pageIndex) => batch.map((track, index) => (
              <li key={`${playbackTrackKey(track)}:${pageIndex}:${index}`}>
                <button className="icon-button" aria-label={`播放 ${track.name}`} onClick={() => onPlay(track, tracks)}><Play size={16} /></button>
                <div className="track-main">
                  <CachedCover className="nas-track-cover" url={track.img} fallback={<Music2 size={18} />} />
                  <div>
                    <strong title={track.name}>{track.name}</strong>
                    <span>{[track.singer, track.albumName, track.interval].filter(Boolean).join(' · ')}</span>
                  </div>
                </div>
                <button className="icon-button" aria-label={`将 ${track.name} 加入群晖歌单`} disabled={busy || !writable.length}
                  onClick={() => { setAdding(track); setActionError(''); setDestination(writable[0].id) }}><ListPlus size={17} /></button>
                <button className="icon-button" aria-label={`下载 ${track.name}`} onClick={() => onDownload(track)}><Download size={17} /></button>
                {playlist && isEditableNasPlaylist(playlist) && (
                  <button className="icon-button danger" aria-label={`从群晖歌单移除 ${track.name}`} disabled={busy}
                    onClick={() => void removeSong(track, pageIndex, index)}><Trash2 size={16} /></button>
                )}
              </li>
            )))}
          </ul>
        )}
      <div ref={footerRef} className="nas-track-footer">
        {status === 'loading' && <p className="artist-message" role="status">正在加载{page === 1 ? '群晖音乐库' : '更多歌曲'}…</p>}
        {status === 'error' && <>
          <p className="download-error" role="alert">{error}</p>
          <button className="secondary-button" disabled={busy} onClick={() => setTrackLoad((current) => ({ ...current, status: 'loading' }))}>重试</button>
        </>}
      </div>
      {(dialog === 'create' || (dialog === 'rename' && playlist)) && (
        <PlaylistRenameDialog
          title={dialog === 'create' ? '新建群晖个人歌单' : '重命名群晖歌单'}
          creating={dialog === 'create'}
          playlist={{ id: playlist?.id ?? '', name: dialog === 'rename' ? playlist?.name ?? '' : '', createdAt: 0, tracks: [] }}
          onRename={async (name) => {
            if (dialog === 'rename' && playlist) {
              await source.renamePlaylist(playlist, name)
              setPlaylist({ ...playlist, name })
            } else await source.createPlaylist(name)
            reloadTracks()
          }}
          onClose={() => setDialog(null)}
        />
      )}
      {dialog === 'delete' && playlist && (
        <PlaylistDeleteDialog
          playlist={{ id: playlist.id, name: playlist.name, createdAt: 0, tracks: [] }}
          onDelete={async () => {
            await source.deletePlaylist(playlist)
            select(null)
          }}
          onClose={() => setDialog(null)}
        />
      )}
      {adding && (
        <div className="modal-backdrop">
          <div className="modal-card" role="dialog" aria-modal="true" aria-label="加入群晖歌单">
            <h2>加入群晖歌单</h2>
            <p className="modal-source">{adding.name}</p>
            <Select label="目标群晖歌单" value={destination} options={writable.map(({ id, name }) => ({ value: id, label: name }))}
              disabled={busy} onChange={setDestination} />
            {actionError && <p className="download-error" role="alert">{actionError}</p>}
            <div className="modal-actions">
              <button className="secondary-button" disabled={busy} onClick={() => { setAdding(null); setActionError('') }}>取消</button>
              <button className="primary-button" disabled={busy || !destination} onClick={() => void addToPlaylist()}>{busy ? '正在添加…' : '添加'}</button>
            </div>
          </div>
        </div>
      )}
    </>
  )
}

function Pager({ label, page, total, disabled, change }: {
  label: string; page: number; total: number; disabled: boolean; change: (page: number) => void
}) {
  if (total <= 1) return null
  return (
    <div className="pagination">
      <button aria-label={`上一页${label}`} disabled={disabled || page <= 1} onClick={() => change(page - 1)}><ChevronLeft size={17} /></button>
      <span>{page} / {total}</span>
      <button aria-label={`下一页${label}`} disabled={disabled || page >= total} onClick={() => change(page + 1)}><ChevronRight size={17} /></button>
    </div>
  )
}
