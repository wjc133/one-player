import { useEffect, useState } from 'react'
import { localStore } from './storage'
import { connectSynology, createSynologySource, disconnectSynology, synologyError, type SynologyProfile, type SynologySource } from './synology'

const profileKey = 'one-player:synology-profiles'

function loadProfiles(): SynologyProfile[] {
  try {
    const profiles = JSON.parse(localStore.getItem(profileKey) ?? '[]')
    return Array.isArray(profiles) ? profiles.filter((profile) =>
      typeof profile?.id === 'string' && typeof profile.name === 'string' &&
      typeof profile.address === 'string' && typeof profile.account === 'string' &&
      typeof profile.allowInvalidCertificate === 'boolean',
    ) : []
  } catch {
    return []
  }
}

export function useSynologySources() {
  const [profiles, setProfiles] = useState(loadProfiles)
  const [connected, setConnected] = useState<SynologySource[]>([])

  useEffect(() => {
    if (!connected.length) return
    const check = () => { for (const source of connected) void source.checkSession().catch(() => {}) }
    const timer = window.setInterval(check, 60_000)
    return () => window.clearInterval(timer)
  }, [connected])

  function saveProfiles(update: (current: SynologyProfile[]) => SynologyProfile[]) {
    setProfiles((current) => {
      const next = update(current)
      localStore.setItem(profileKey, JSON.stringify(next))
      return next
    })
  }

  async function connect(login: SynologyProfile & { password: string; otp?: string; challenge?: string }) {
    const result = await connectSynology(login).catch((error) => { throw synologyError(error) })
    if (result.status !== 'connected') return result

    const { id, name, address, account, allowInvalidCertificate } = login
    const profile = { id, name, address, account, allowInvalidCertificate }
    const source: SynologySource = createSynologySource(profile, () => {
      setConnected((current) => current.filter((item) => item !== source))
    })
    setConnected((current) => [...current.filter((item) => item.id !== source.id), source])
    saveProfiles((current) => [...current.filter((item) => item.id !== id), profile])
    return result
  }

  async function disconnect(id: string) {
    await disconnectSynology(id)
    setConnected((current) => current.filter((item) => item.id !== `nas:${id}`))
  }

  async function remove(id: string) {
    await disconnect(id)
    saveProfiles((current) => current.filter((item) => item.id !== id))
  }

  return { profiles, connected, connect, disconnect, remove }
}

export type SynologySources = ReturnType<typeof useSynologySources>
