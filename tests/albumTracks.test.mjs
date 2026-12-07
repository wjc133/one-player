import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  getAlbumTrackGroups,
  normalizeSavedAlbums,
  savedAlbumDetail,
  saveAlbumTrackGroups,
  updateSavedAlbumFromProvider,
} from '../src/lib/albumTracks.ts'

const album = { source: 'wy', id: 'album', name: '专辑', img: null }
const first = { source: 'wy', id: 'first' }
const second = { source: 'tx', id: 'second', img: 'external-cover' }
const third = { source: 'kw', id: 'third' }
const snapshot = { album, tracks: [first], savedAt: 10, coverDataUrl: 'album-cover' }

test('legacy favorites retain their one-list presentation and accept refreshed tracks', () => {
  const [summary, saved] = normalizeSavedAlbums([album, snapshot])
  assert.equal(summary.album, album)
  assert.deepEqual(summary.tracks, [])
  assert.equal(saved.trackGroups, undefined)
  assert.deepEqual(getAlbumTrackGroups(saved.tracks, saved.trackGroups), [{ name: null, tracks: [first] }])
  assert.deepEqual(updateSavedAlbumFromProvider(saved, { album, list: [third] }).tracks, [third])
})

test('named discs round-trip in order and preserve cross-platform track metadata', () => {
  const groups = [
    { name: '  现场  ', tracks: [second, first] },
    { name: '安可', tracks: [third] },
  ]
  const edited = saveAlbumTrackGroups(snapshot, groups)
  const [reloaded] = normalizeSavedAlbums(JSON.parse(JSON.stringify([edited])))
  const detail = savedAlbumDetail(reloaded)
  assert.equal(detail.album.img, 'album-cover')
  assert.deepEqual(detail.list, [second, first, third])
  assert.deepEqual(getAlbumTrackGroups(detail.list, reloaded.trackGroups), [
    { name: '现场', tracks: [second, first] },
    { name: '安可', tracks: [third] },
  ])
  assert.deepEqual(updateSavedAlbumFromProvider(reloaded, { album, list: [first] }), reloaded)
})

test('merging discs keeps the edited order and removing every track remains saved', () => {
  const groups = [{ name: null, tracks: [third, second] }]
  const flat = saveAlbumTrackGroups(snapshot, groups)
  assert.deepEqual(flat.trackGroups, [])
  assert.deepEqual(getAlbumTrackGroups(flat.tracks, flat.trackGroups), groups)

  const cleared = saveAlbumTrackGroups(flat, [{ name: null, tracks: [] }])
  const [reloaded] = normalizeSavedAlbums(JSON.parse(JSON.stringify([cleared])))
  assert.deepEqual(reloaded.trackGroups, [])
  assert.deepEqual(updateSavedAlbumFromProvider(reloaded, { album, list: [first] }).tracks, [])
})
