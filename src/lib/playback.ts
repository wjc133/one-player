interface PlaybackTrack {
  source: string
  id: string
}

export const playbackTrackKey = (track: PlaybackTrack): string =>
  `${track.source}:${track.id}`

export const isSameTrack = (left: PlaybackTrack, right: PlaybackTrack): boolean =>
  left.source === right.source && left.id === right.id

const distinctQueueTracks = new WeakSet<PlaybackTrack>()

export function createAlbumQueue<Track extends PlaybackTrack>(tracks: Track[]): Track[] {
  const seen = new Set<string>()
  const repeated = new Set<string>()
  for (const track of tracks) {
    const key = playbackTrackKey(track)
    if (seen.has(key)) repeated.add(key)
    seen.add(key)
  }
  return tracks.map((track) => {
    if (!repeated.has(playbackTrackKey(track))) return track
    const entry = { ...track }
    distinctQueueTracks.add(entry)
    return entry
  })
}

export const isSameQueueTrack = (left: PlaybackTrack, right: PlaybackTrack): boolean =>
  left === right ||
  (!distinctQueueTracks.has(left) && !distinctQueueTracks.has(right) && isSameTrack(left, right))

export function insertTrackNext<Track extends PlaybackTrack>(
  queue: Track[],
  currentTrack: Track | null,
  track: Track,
): Track[] {
  if (currentTrack && isSameQueueTrack(track, currentTrack)) return queue

  const nextQueue = queue.filter((item) => !isSameQueueTrack(item, track))
  const currentIndex = currentTrack
    ? nextQueue.findIndex((item) => isSameQueueTrack(item, currentTrack))
    : -1
  nextQueue.splice(currentIndex + 1, 0, track)
  return nextQueue
}

export function getNextTrackAfterFailure<Track extends PlaybackTrack>(
  queue: readonly Track[],
  currentTrack: Track,
  failedTrackKeys: ReadonlySet<string>,
  wrap: boolean,
): Track | null {
  const currentIndex = queue.findIndex(
    (track) => isSameQueueTrack(track, currentTrack),
  )
  for (let offset = 1; offset <= queue.length; offset += 1) {
    const nextIndex = currentIndex + offset
    if (!wrap && nextIndex >= queue.length) break
    const track = queue[nextIndex % queue.length]
    if (!failedTrackKeys.has(playbackTrackKey(track))) return track
  }
  return null
}

export function getActiveLyricIndex(
  lines: ReadonlyArray<{ time: number }>,
  currentTime: number,
): number {
  let active = -1
  for (let index = 0; index < lines.length; index += 1) {
    if (lines[index].time > currentTime) break
    active = index
  }
  return active
}

export function seekAudio(audio: HTMLMediaElement, target: number): void {
  if (!Number.isFinite(target)) return
  if (audio.readyState < 1) {
    throw new Error('音频尚未加载完成，请稍后再跳转')
  }
  const end = Number.isFinite(audio.duration) ? audio.duration : Infinity
  audio.currentTime = Math.max(0, Math.min(target, end))
}
