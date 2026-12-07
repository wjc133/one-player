import {
  ArrowDown, ArrowUp, ChevronLeft, ChevronRight, Disc3, GripVertical, LoaderCircle,
  Plus, Search, Trash2, X,
} from 'lucide-react'
import { type DragEvent, useEffect, useId, useRef, useState } from 'react'
import { getAlbumTrackGroups, type AlbumTrackGroup } from '../lib/albumTracks'
import { playbackTrackKey } from '../lib/playback'
import { musicSourceName, searchProviderId, type MusicSource, type SearchProviderId } from '../lib/musicSources'
import type { AppSettings, MusicTrack, SavedAlbum } from '../types'

interface TrackEntry {
  id: string
  track: MusicTrack
}

interface DraftGroup {
  id: string
  name: string | null
  entries: TrackEntry[]
}

interface DropPosition {
  groupId: string
  beforeId: string | null
}

const createEntry = (track: MusicTrack): TrackEntry => ({ id: crypto.randomUUID(), track })
const createGroup = (name: string | null, entries: TrackEntry[] = []): DraftGroup =>
  ({ id: crypto.randomUUID(), name, entries })

export function AlbumTrackEditor({ album, settings, sources, onClose, onSave }: {
  album: SavedAlbum
  settings: AppSettings
  sources: MusicSource[]
  onClose: () => void
  onSave: (groups: AlbumTrackGroup[]) => void
}) {
  const [groups, setGroups] = useState(() =>
    getAlbumTrackGroups(album.tracks, album.trackGroups).map(({ name, tracks }) =>
      createGroup(name, tracks.map(createEntry)),
    ),
  )
  const [addingTracks, setAddingTracks] = useState(false)
  const [saveError, setSaveError] = useState('')
  const [draggedId, setDraggedId] = useState<string | null>(null)
  const [dropPosition, setDropPosition] = useState<DropPosition | null>(null)
  const dialog = useRef<HTMLDivElement>(null)
  const addButton = useRef<HTMLButtonElement>(null)
  const titleId = useId()
  const grouped = groups[0].name !== null
  const total = groups.reduce((sum, group) => sum + group.entries.length, 0)

  useEffect(() => {
    const previous = document.activeElement
    addButton.current?.focus()
    return () => {
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus()
    }
  }, [])

  function closeSearch() {
    setAddingTracks(false)
    requestAnimationFrame(() => addButton.current?.focus())
  }

  function addDisc() {
    setGroups((current) => {
      if (current[0].name === null) {
        return [{ ...current[0], name: 'CD 1' }, createGroup('CD 2')]
      }
      let number = current.length + 1
      const names = new Set(current.map(({ name }) => name?.trim()))
      while (names.has(`CD ${number}`)) number += 1
      return [...current, createGroup(`CD ${number}`)]
    })
  }

  function removeDisc(index: number) {
    setGroups((current) => {
      const recipient = index === 0 ? 1 : index - 1
      return current.map((group, groupIndex) => groupIndex !== recipient ? group : {
        ...group,
        entries: index === 0
          ? [...current[index].entries, ...group.entries]
          : [...group.entries, ...current[index].entries],
      }).filter((_, groupIndex) => groupIndex !== index)
    })
  }

  function moveDisc(index: number, direction: -1 | 1) {
    setGroups((current) => {
      const next = [...current]
      const [group] = next.splice(index, 1)
      next.splice(index + direction, 0, group)
      return next
    })
  }

  function moveTrack(id: string, { groupId, beforeId }: DropPosition) {
    if (id === beforeId) return
    setGroups((current) => {
      const entry = current.flatMap(({ entries }) => entries).find((item) => item.id === id)
      if (!entry) return current
      return current.map((group) => {
        if (group.id !== groupId && !group.entries.some((item) => item.id === id)) return group
        const entries = group.entries.filter((item) => item.id !== id)
        if (group.id === groupId) {
          const index = entries.findIndex((item) => item.id === beforeId)
          entries.splice(index < 0 ? entries.length : index, 0, entry)
        }
        return { ...group, entries }
      })
    })
  }

  function getDropPosition(event: DragEvent<HTMLOListElement>, group: DraftGroup): DropPosition {
    const row = (event.target as Element).closest<HTMLElement>('[data-album-track-id]')
    const index = group.entries.findIndex(({ id }) => id === row?.dataset.albumTrackId)
    if (!row || index === -1) return { groupId: group.id, beforeId: null }
    const bounds = row.getBoundingClientRect()
    const offset = event.clientY >= bounds.top + bounds.height / 2 ? 1 : 0
    return { groupId: group.id, beforeId: group.entries[index + offset]?.id ?? null }
  }

  function finishDrag() {
    setDraggedId(null)
    setDropPosition(null)
  }

  function save() {
    setSaveError('')
    try {
      onSave(groups.map(({ name, entries }) => ({ name, tracks: entries.map(({ track }) => track) })))
    } catch (error) {
      setSaveError(`保存失败：${error instanceof Error ? error.message : String(error)}`)
    }
  }

  const content = (
    <>
      <header className="album-editor-header">
        {addingTracks && (
          <button className="album-editor-icon" aria-label="返回编辑曲目" title="返回编辑曲目" onClick={closeSearch}>
            <ChevronLeft size={19} />
          </button>
        )}
        <div>
          <h2 id={titleId}>{addingTracks ? '添加曲目' : '编辑专辑曲目'}</h2>
          <p>{album.album.name} · {total} 首{grouped && ` · ${groups.length} 碟`}</p>
        </div>
        <button className="modal-close" aria-label="关闭专辑编辑" onClick={onClose}>
          <X size={18} />
        </button>
      </header>

      {addingTracks ? (
        <AlbumTrackSearch
          initialProvider={searchProviderId(album.album)}
          groups={groups}
          settings={settings}
          sources={sources}
          onAdd={(groupId, tracks) => {
            const entries = tracks.map(createEntry)
            setGroups((current) => current.map((group) =>
              group.id === groupId ? { ...group, entries: [...group.entries, ...entries] } : group,
            ))
            closeSearch()
          }}
        />
      ) : (
        <>
          <div className="album-editor-toolbar">
            <button ref={addButton} className="secondary-button" onClick={() => setAddingTracks(true)}>
              <Plus size={16} /> 添加曲目
            </button>
            <button className="secondary-button" onClick={addDisc}>
              <Disc3 size={16} /> {grouped ? '添加一碟' : '拆分专辑'}
            </button>
            {grouped && (
              <button className="secondary-button" onClick={() => setGroups(
                (current) => [createGroup(null, current.flatMap(({ entries }) => entries))],
              )}>
                合并为单列表
              </button>
            )}
          </div>

          <div className="album-editor-body">
            {groups.map((group, groupIndex) => (
              <section className="album-editor-group" key={group.id} aria-label={group.name ?? '专辑曲目'}>
                {group.name !== null && (
                  <div className="album-editor-group-heading">
                    <Disc3 size={17} />
                    <input
                      className="setting-input"
                      aria-label={`第 ${groupIndex + 1} 碟名称`}
                      placeholder="分碟名称"
                      value={group.name}
                      required
                      onChange={(event) => {
                        const name = event.target.value
                        setGroups((current) => current.map((item) =>
                          item.id === group.id ? { ...item, name } : item,
                        ))
                      }}
                    />
                    <span>{group.entries.length} 首</span>
                    <button className="album-editor-icon" title="上移分碟" aria-label={`上移分碟：${group.name}`}
                      disabled={groupIndex === 0} onClick={() => moveDisc(groupIndex, -1)}>
                      <ArrowUp size={15} />
                    </button>
                    <button className="album-editor-icon" title="下移分碟" aria-label={`下移分碟：${group.name}`}
                      disabled={groupIndex === groups.length - 1} onClick={() => moveDisc(groupIndex, 1)}>
                      <ArrowDown size={15} />
                    </button>
                    <button className="album-editor-icon danger" title="移除分碟，保留曲目"
                      aria-label={`移除分碟并保留曲目：${group.name}`}
                      disabled={groups.length === 1} onClick={() => removeDisc(groupIndex)}>
                      <Trash2 size={15} />
                    </button>
                  </div>
                )}
                <ol
                  className="album-editor-entries"
                  onDragOver={(event) => {
                    if (!draggedId) return
                    event.preventDefault()
                    event.dataTransfer.dropEffect = 'move'
                    const target = getDropPosition(event, group)
                    setDropPosition((current) =>
                      current?.groupId === target.groupId && current.beforeId === target.beforeId ? current : target,
                    )
                  }}
                  onDragLeave={(event) => {
                    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDropPosition(null)
                  }}
                  onDrop={(event) => {
                    if (!draggedId) return
                    event.preventDefault()
                    moveTrack(draggedId, getDropPosition(event, group))
                    finishDrag()
                  }}
                >
                  {!group.entries.length && (
                    <li className="album-editor-empty">
                      {grouped ? '暂无曲目，可将曲目拖到这里' : '暂无曲目，点击「添加曲目」补充'}
                    </li>
                  )}
                  {group.entries.map(({ id, track }, index) => (
                    <li
                      key={id}
                      data-album-track-id={id}
                      className={`album-editor-entry${id === draggedId ? ' dragging' : ''}${
                        dropPosition?.groupId === group.id && dropPosition.beforeId === id ? ' drop-before' : ''
                      }`}
                    >
                      <span
                        className="album-editor-grip"
                        title="拖动调整曲目顺序"
                        aria-hidden="true"
                        draggable
                        onDragStart={(event) => {
                          event.dataTransfer.setData('text/plain', id)
                          event.dataTransfer.effectAllowed = 'move'
                          const row = event.currentTarget.closest('li')
                          if (row) event.dataTransfer.setDragImage(row, 18, row.offsetHeight / 2)
                          setDraggedId(id)
                        }}
                        onDragEnd={finishDrag}
                      >
                        <GripVertical size={17} />
                      </span>
                      <span className="album-editor-track-index">{index + 1}</span>
                      <TrackLabel track={track} />
                      {groups.length > 1 && (
                        <select
                          className="album-editor-select"
                          aria-label={`移动曲目到另一碟：${track.name}`}
                          value=""
                          onChange={(event) => moveTrack(id, { groupId: event.target.value, beforeId: null })}
                        >
                          <option value="" disabled>移到…</option>
                          {groups.map((target) => target.id !== group.id &&
                            <option key={target.id} value={target.id}>{target.name}</option>,
                          )}
                        </select>
                      )}
                      <button className="album-editor-icon" title="上移曲目" aria-label={`上移曲目：${track.name}`}
                        disabled={index === 0}
                        onClick={() => moveTrack(id, { groupId: group.id, beforeId: group.entries[index - 1].id })}>
                        <ArrowUp size={15} />
                      </button>
                      <button className="album-editor-icon" title="下移曲目" aria-label={`下移曲目：${track.name}`}
                        disabled={index === group.entries.length - 1}
                        onClick={() => moveTrack(id, { groupId: group.id, beforeId: group.entries[index + 2]?.id ?? null })}>
                        <ArrowDown size={15} />
                      </button>
                      <button className="album-editor-icon danger" title="移除曲目" aria-label={`移除曲目：${track.name}`}
                        onClick={() => setGroups((current) => current.map((item) => item.id === group.id
                          ? { ...item, entries: item.entries.filter((entry) => entry.id !== id) }
                          : item,
                        ))}>
                        <Trash2 size={15} />
                      </button>
                    </li>
                  ))}
                  {dropPosition?.groupId === group.id && dropPosition.beforeId === null && (
                    <li className="album-editor-drop-end" aria-hidden="true" />
                  )}
                </ol>
              </section>
            ))}
          </div>

          <footer className="album-editor-footer">
            {saveError && <p className="album-editor-error" role="alert">{saveError}</p>}
            <button className="secondary-button" onClick={onClose}>取消</button>
            <button className="primary-button" disabled={groups.some(({ name }) => name !== null && !name.trim())} onClick={save}>
              保存更改
            </button>
          </footer>
        </>
      )}
    </>
  )

  return (
    <div className="modal-backdrop album-editor-backdrop">
      <div
        ref={dialog}
        className="modal-card album-editor"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        onKeyDown={(event) => {
          if (event.key === 'Escape') {
            event.stopPropagation()
            if (addingTracks) closeSearch()
            else onClose()
          }
          if (event.key !== 'Tab') return
          const controls = dialog.current?.querySelectorAll<HTMLElement>(
            'button:not(:disabled), input:not(:disabled), select:not(:disabled)',
          )
          if (!controls?.length) return
          const first = controls[0]
          const last = controls[controls.length - 1]
          if (event.shiftKey && document.activeElement === first) {
            event.preventDefault()
            last.focus()
          } else if (!event.shiftKey && document.activeElement === last) {
            event.preventDefault()
            first.focus()
          }
        }}
      >
        {content}
      </div>
    </div>
  )
}

function TrackLabel({ track }: { track: MusicTrack }) {
  const source = musicSourceName(track)
  return (
    <span className="album-editor-track-label">
      <strong title={track.name}>{track.name}</strong>
      <small title={`${track.singer} · ${source}`}>{track.singer || '未知歌手'} · {source}</small>
    </span>
  )
}

function AlbumTrackSearch({ initialProvider, groups, settings, sources, onAdd }: {
  initialProvider?: SearchProviderId
  groups: DraftGroup[]
  settings: AppSettings
  sources: MusicSource[]
  onAdd: (groupId: string, tracks: MusicTrack[]) => void
}) {
  const [selectedProvider, setProvider] = useState(initialProvider)
  const provider = sources.find(({ id }) => id === selectedProvider)?.id ?? sources[0]?.id
  const [query, setQuery] = useState('')
  const [result, setResult] = useState<{ query: string; page: number; allPage: number; tracks: MusicTrack[] } | null>(null)
  const [searching, setSearching] = useState(false)
  const [error, setError] = useState('')
  const [selected, setSelected] = useState(new Map<string, MusicTrack>())
  const [destination, setDestination] = useState(groups[0].id)
  const request = useRef(0)
  const input = useRef<HTMLInputElement>(null)
  const resultBody = useRef<HTMLDivElement>(null)

  useEffect(() => {
    input.current?.focus()
  }, [])

  async function search(source: SearchProviderId | undefined, keyword: string, page: number) {
    const plugin = sources.find(({ id }) => id === source)
    if (!keyword || !plugin) return
    const requestId = ++request.current
    setSearching(true)
    setError('')
    setResult(null)
    try {
      const response = await plugin.searchTrack(keyword, page, settings)
      if (request.current !== requestId) return
      const tracks = [...new Map(response.list.map((track) => [playbackTrackKey(track), track])).values()]
      setResult({ query: keyword, page, allPage: response.allPage, tracks })
      resultBody.current?.scrollTo({ top: 0 })
    } catch (reason) {
      if (request.current === requestId) setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      if (request.current === requestId) setSearching(false)
    }
  }

  return (
    <>
      <form className="album-editor-search album-editor-toolbar" onSubmit={(event) => {
        event.preventDefault()
        void search(provider, query.trim(), 1)
      }}>
        <select className="album-editor-select" value={provider ?? ''} disabled={!provider} aria-label="曲目搜索音源" onChange={(event) => {
          const source = event.target.value as SearchProviderId
          setProvider(source)
          if (query.trim()) void search(source, query.trim(), 1)
          else {
            request.current += 1
            setSearching(false)
            setError('')
            setResult(null)
          }
        }}>
          {!provider && <option value="">未连接音源</option>}
          {sources.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
        </select>
        <input ref={input} className="setting-input" aria-label="歌曲或歌手" placeholder="输入歌曲或歌手"
          value={query} onChange={(event) => setQuery(event.target.value)} />
        <button className="secondary-button" type="submit" disabled={!provider || !query.trim() || searching}>
          <Search size={16} /> 搜索
        </button>
      </form>

      <div className="album-editor-body" ref={resultBody} aria-busy={searching}>
        {searching ? (
          <p className="album-editor-empty" role="status"><LoaderCircle size={17} className="spin" /> 正在搜索…</p>
        ) : error ? (
          <p className="album-editor-error" role="alert">搜索失败：{error}</p>
        ) : result?.tracks.length ? (
          <ul className="album-editor-search-results">
            {result.tracks.map((track) => {
              const key = playbackTrackKey(track)
              return (
                <li key={key}>
                  <label className="album-editor-result">
                    <input type="checkbox" checked={selected.has(key)} onChange={(event) => {
                      const checked = event.target.checked
                      setSelected((current) => {
                        const next = new Map(current)
                        if (checked) next.set(key, track)
                        else next.delete(key)
                        return next
                      })
                    }} />
                    <TrackLabel track={track} />
                    <span title={track.albumName}>{track.albumName}</span>
                    <small>{track.interval ?? '—'}</small>
                  </label>
                </li>
              )
            })}
          </ul>
        ) : (
          <p className="album-editor-empty">{result ? '没有找到匹配的曲目' : '搜索后可勾选一首或多首曲目'}</p>
        )}
      </div>

      {result && result.allPage > 1 && (
        <div className="pagination album-editor-pagination">
          <button aria-label="上一页曲目" disabled={result.page <= 1}
            onClick={() => void search(provider, result.query, result.page - 1)}><ChevronLeft size={17} /></button>
          <span>{result.page} / {result.allPage}</span>
          <button aria-label="下一页曲目" disabled={result.page >= result.allPage}
            onClick={() => void search(provider, result.query, result.page + 1)}><ChevronRight size={17} /></button>
        </div>
      )}

      <footer className="album-editor-footer">
        <span role="status">已选 {selected.size} 首</span>
        {groups[0].name !== null && (
          <label className="album-editor-destination">
            添加到
            <select className="album-editor-select" value={destination} onChange={(event) => setDestination(event.target.value)}>
              {groups.map(({ id, name }) => <option value={id} key={id}>{name || '未命名分碟'}</option>)}
            </select>
          </label>
        )}
        <button className="primary-button" disabled={!selected.size} onClick={() => onAdd(destination, [...selected.values()])}>
          添加所选曲目
        </button>
      </footer>
    </>
  )
}
