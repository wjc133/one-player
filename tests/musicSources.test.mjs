import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { createServer } from 'vite'
import { playlistTrackKey } from '../src/lib/playlists.ts'

let server
let registry
let synology
let invoke

before(async () => {
  globalThis.window = { __TAURI_INTERNALS__: { invoke: (...args) => invoke(...args) } }
  server = await createServer({
    configFile: false,
    optimizeDeps: { noDiscovery: true, include: [] },
    server: { middlewareMode: true, hmr: false, watch: null },
  })
  registry = await server.ssrLoadModule('/src/lib/musicSources.ts')
  synology = await server.ssrLoadModule('/src/lib/synology.ts')
})

after(async () => {
  await server?.close()
  delete globalThis.window
})

const profile = (id) => ({ id, name: `NAS ${id}`, address: 'https://nas.test', account: 'tester', allowInvalidCertificate: false })
const song = (id) => ({
  id, title: '夜航', path: '/music/night.flac',
  additional: { song_tag: { artist: '歌手', album: '专辑' }, song_audio: { duration: 180 } },
})

test('chooses a connected source and combines results only when a NAS participates', () => {
  const first = synology.createSynologySource(profile('first'), () => {})
  const second = synology.createSynologySource(profile('second'), () => {})
  const lx = registry.createLxSources(null, { tx: { actions: ['musicUrl'] } })
  assert.equal(registry.selectSearchProvider([], 'kw'), undefined)
  assert.equal(registry.selectSearchProvider([first], 'kw'), first.id)
  assert.equal(registry.selectSearchProvider([first, second], 'kw'), 'all')
  assert.equal(registry.selectSearchProvider(lx, 'all'), 'tx')
  assert.equal(registry.selectSearchProvider([...lx, first], 'all'), 'all')
})

test('combined search preserves successful results and skips exhausted providers', async () => {
  const sources = [
    { id: 'kw', name: '酷我', allPage: 1 },
    { id: 'nas:first', name: 'NAS 1', allPage: 2 },
    { id: 'nas:second', name: 'NAS 2', error: true },
  ]
  const calls = []
  const search = async (source) => {
    calls.push(source.id)
    if (source.error) throw new Error('已断开')
    return { list: [source.id], allPage: source.allPage }
  }
  const first = await registry.searchConnectedSources(sources, 'all', 1, {}, search)
  assert.deepEqual(first.list, ['kw', 'nas:first'])
  assert.equal(first.warning, 'NAS 2：已断开')
  calls.length = 0
  const second = await registry.searchConnectedSources(sources, 'all', 2, first.pages, search)
  assert.deepEqual(calls, ['nas:first', 'nas:second'])
  assert.deepEqual(second.list, ['nas:first'])
  const selected = await registry.searchConnectedSources(sources, 'nas:first', 1, {}, search)
  assert.deepEqual(selected.list, ['nas:first'])
})

test('equal DSM song IDs remain distinct and playlist edits stay on their own NAS', async () => {
  const calls = []
  const catalog = ['music_1', 'music_2', 'music_3'].map(song)
  invoke = async (command, args) => {
    calls.push([command, args])
    if (command === 'synology_media_url') return `http://127.0.0.1/${args.id}`
    if (args.operation === 'search') return { songs: catalog, songTotal: catalog.length }
    if (args.operation === 'playlist') {
      const offset = args.params.songs_offset
      return { playlists: [{ additional: { songs: catalog.slice(offset, offset + args.params.songs_limit), songs_total: catalog.length, songs_offset: offset } }] }
    }
    return null
  }
  const first = synology.createSynologySource(profile('first'), () => {})
  const second = synology.createSynologySource(profile('second'), () => {})
  const left = await first.searchTrack('夜航', 1)
  const right = await second.searchTrack('夜航', 1)
  assert.notEqual(playlistTrackKey(left.list[0]), playlistTrackKey(right.list[0]))
  const playback = await Promise.all([first.resolveAudio(left.list[0]), second.resolveAudio(right.list[0])])
  assert.deepEqual(playback.map(({ url, extension }) => [url, extension]), [
    ['http://127.0.0.1/first', 'flac'], ['http://127.0.0.1/second', 'flac'],
  ])
  const playlist = { id: 'playlist_personal_normal/15', name: '歌单', type: 'normal', library: 'personal' }
  assert.throws(() => first.addSong(playlist, right.list[0]), /这台 NAS/)
  await first.addSong(playlist, left.list[0])
  await first.removeSong(playlist, 1, 1, left.list)
  assert.deepEqual(calls.filter(([, { operation }]) => operation === 'updateSongs').map(([, args]) => [args.id, args.params]), [
    ['first', { id: playlist.id, offset: -1, limit: 0, songs: 'music_1', skip_duplicate: true }],
    ['first', { id: playlist.id, offset: 1, limit: 2, songs: 'music_3' }],
  ])
  catalog.shift()
  await assert.rejects(first.removeSong(playlist, 1, 1, left.list), /歌单已变更/)
})
