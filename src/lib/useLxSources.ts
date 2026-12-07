import { useEffect, useRef, useState } from 'react'
import { open } from '@tauri-apps/plugin-dialog'
import type { CustomSourceInfo, LxMusicSourceStatus, SourceStatus } from '../types'
import { SourceRuntime } from './sourceRuntime'
import { updateSourceFromUrl } from './sourceUpdater'
import { localStore } from './storage'
import {
  detectLxMusicSource, getCustomSourceScript, importCustomSourceFile, importCustomSourceScript,
  importLxMusicSources, inspectCustomSourceUpdate, listCustomSources, openExternalUrl, removeCustomSource,
  requestHttp, setCustomSourceUpdateAlert, updateCustomSourceScript,
} from './tauri'

const activeSourceKey = 'one-player:active-source'
const idle: SourceStatus = { state: 'idle', capabilities: {} }
type UpdateAlert = { sourceId: string; source: string; log: string; updateUrl?: string }
const message = (error: unknown) => error instanceof Error ? error.message : String(error)

export function useLxSources(getProxy: () => string, notify: (text: string) => void, viewingSources: boolean) {
  const [sources, setSources] = useState<CustomSourceInfo[]>([])
  const [activeSourceId, setActiveSourceId] = useState(() => localStore.getItem(activeSourceKey) ?? '')
  const [sourceStatus, setSourceStatus] = useState<SourceStatus>(idle)
  const [sourceBusy, setSourceBusy] = useState(false)
  const [onlineSourceUrl, setOnlineSourceUrl] = useState('')
  const [lxSourceStatus, setLxSourceStatus] = useState<LxMusicSourceStatus | null>(null)
  const [lxSourceChecking, setLxSourceChecking] = useState(false)
  const [lxSourcePickerOpen, setLxSourcePickerOpen] = useState(false)
  const [updateAlert, setUpdateAlert] = useState<UpdateAlert | null>(null)
  const [sourceUpdateBusy, setSourceUpdateBusy] = useState(false)
  const [sourceUpdateError, setSourceUpdateError] = useState('')
  const runtimeRef = useRef<SourceRuntime | null>(null)
  const generation = useRef(0)
  const updateBusyRef = useRef(false)
  const alertPreferences = useRef(new Map<string, boolean>())

  function signalUpdate(source: CustomSourceInfo, alert: { log: string; updateUrl?: string }) {
    setSourceUpdateError('')
    setUpdateAlert({ sourceId: source.id, source: source.name, ...alert })
  }

  async function activateSource(id: string, knownSources = sources, notifySwitch = false) {
    const activation = ++generation.current
    runtimeRef.current?.dispose()
    runtimeRef.current = null
    setUpdateAlert(null)
    setActiveSourceId(id)
    localStore.setItem(activeSourceKey, id)
    if (!id) {
      setSourceStatus(idle)
      return
    }
    const source = knownSources.find((item) => item.id === id)
    if (!source) {
      setSourceStatus({ state: 'error', message: '自定义源不存在', capabilities: {} })
      return
    }
    setSourceStatus({ state: 'loading', capabilities: {} })
    let runtime: SourceRuntime | null = null
    try {
      const script = await getCustomSourceScript(id)
      if (activation !== generation.current) return
      runtime = new SourceRuntime({
        getProxy,
        onUpdateAlert: (alert) => {
          if (activation !== generation.current || updateBusyRef.current) return
          if (alertPreferences.current.get(source.id) ?? source.allowShowUpdateAlert) signalUpdate(source, alert)
        },
        onOpenDevTools: () => {
          if (activation === generation.current) notify('脚本请求打开调试工具，请在开发模式中检查控制台')
        },
      })
      runtimeRef.current = runtime
      const capabilities = await runtime.initialize(source, script)
      if (activation !== generation.current) return
      setSourceStatus({ state: 'ready', capabilities })
      if (notifySwitch) notify(`已切换到「${source.name}」`)
    } catch (error) {
      if (activation !== generation.current) return
      runtime?.dispose()
      if (runtimeRef.current === runtime) runtimeRef.current = null
      setSourceStatus({ state: 'error', message: message(error), capabilities: {} })
    }
  }

  useEffect(() => {
    const initial = generation.current
    void listCustomSources().then((list) => {
      if (initial !== generation.current) return
      setSources(list)
      const saved = localStore.getItem(activeSourceKey)
      const selected = saved === '' || list.some((source) => source.id === saved) ? saved : list[0]?.id
      return activateSource(selected ?? '', list)
    }).catch((error) => {
      if (initial === generation.current) notify(`读取自定义源失败：${message(error)}`)
    })
    return () => {
      generation.current += 1
      runtimeRef.current?.dispose()
      runtimeRef.current = null
    }
  }, [])

  useEffect(() => {
    if (!viewingSources) return
    let active = true
    setLxSourceChecking(true)
    void detectLxMusicSource().then((status) => {
      if (active) setLxSourceStatus(status)
    }).catch((error) => {
      if (active) setLxSourceStatus({ installed: false, canImport: false, sources: [], message: `检测 LX Music 失败：${message(error)}` })
    }).finally(() => { if (active) setLxSourceChecking(false) })
    return () => { active = false }
  }, [viewingSources])

  async function importSource(load: () => Promise<CustomSourceInfo | undefined>) {
    setSourceBusy(true)
    try {
      const source = await load()
      if (!source) return
      const list = [...sources, source]
      setSources(list)
      await activateSource(source.id, list)
      notify(`已导入「${source.name}」`)
    } catch (error) {
      notify(message(error))
    } finally {
      setSourceBusy(false)
    }
  }

  const handleLocalSourceImport = () => importSource(async () => {
    const path = await open({ multiple: false, directory: false, title: '选择 LX 自定义源脚本', filters: [{ name: 'JavaScript', extensions: ['js'] }] })
    return typeof path === 'string' ? importCustomSourceFile(path) : undefined
  })

  const handleOnlineSourceImport = () => importSource(async () => {
    const url = onlineSourceUrl.trim()
    if (!/^https?:\/\//i.test(url)) throw new Error('请输入有效的 HTTP 或 HTTPS 地址')
    const response = await requestHttp({ url, proxy: getProxy() || undefined, timeoutMs: 30_000 })
    if (response.statusCode < 200 || response.statusCode >= 300) throw new Error(`下载脚本失败：HTTP ${response.statusCode}`)
    const imported = await importCustomSourceScript(response.bodyText)
    setOnlineSourceUrl('')
    return imported
  })

  async function importSelectedLxSources(sourceIds: string[]) {
    setSourceBusy(true)
    try {
      const result = await importLxMusicSources(sourceIds)
      const list = await listCustomSources()
      setSources(list)
      const first = result.sources[0]?.source
      if (first && (sourceIds.length === 1 || !activeSourceId)) await activateSource(first.id, list)
      if (result.failures.length) {
        notify(`已添加 ${result.sources.length} 个音源，${result.failures.length} 个导入失败`)
      } else {
        notify(`已从 LX Music 添加 ${result.sources.length} 个音源`)
        setLxSourcePickerOpen(false)
      }
      return result
    } catch (error) {
      notify(message(error))
      throw error
    } finally {
      setSourceBusy(false)
    }
  }

  async function handleLxSourceImport() {
    if (!lxSourceStatus?.canImport || sourceBusy || lxSourceChecking) return
    if (lxSourceStatus.sources.length > 1) setLxSourcePickerOpen(true)
    else await importSelectedLxSources(lxSourceStatus.sources.map((source) => source.id))
  }

  async function handleRemoveSource(source: CustomSourceInfo) {
    if (!window.confirm(`确定移除自定义源「${source.name}」吗？`)) return
    try {
      const list = await removeCustomSource(source.id)
      setSources(list)
      if (source.id === activeSourceId) await activateSource(list[0]?.id ?? '', list)
    } catch (error) {
      notify(message(error))
    }
  }

  async function handleToggleUpdateAlert(source: CustomSourceInfo) {
    const enabled = !source.allowShowUpdateAlert
    try {
      await setCustomSourceUpdateAlert(source.id, enabled)
      alertPreferences.current.set(source.id, enabled)
      setSources((items) => items.map((item) => item.id === source.id ? { ...item, allowShowUpdateAlert: enabled } : item))
    } catch (error) {
      notify(message(error))
    }
  }

  async function handleSourceUpdate() {
    if (!updateAlert?.updateUrl || sourceBusy || updateBusyRef.current || updateAlert.sourceId !== activeSourceId) return
    updateBusyRef.current = true
    setSourceUpdateBusy(true)
    setSourceBusy(true)
    setSourceUpdateError('')
    const activation = generation.current
    let nextAlert: UpdateAlert | null = null
    let active = false
    try {
      const result = await updateSourceFromUrl(updateAlert.sourceId, updateAlert.updateUrl, getProxy(), {
        request: requestHttp,
        openExternalUrl,
        inspect: inspectCustomSourceUpdate,
        save: async (id, script) => {
          if (activation !== generation.current) throw new Error('当前音源已切换，请重新检查更新')
          return updateCustomSourceScript(id, script)
        },
        createRuntime: (source) => {
          const candidate = new SourceRuntime({
            getProxy,
            onUpdateAlert: (alert) => {
              if (!(alertPreferences.current.get(source.id) ?? source.allowShowUpdateAlert)) return
              if (!active) nextAlert = { sourceId: source.id, source: source.name, ...alert }
              else if (runtimeRef.current === candidate) signalUpdate(source, alert)
            },
            onOpenDevTools: () => {
              if (runtimeRef.current === candidate) notify('脚本请求打开调试工具，请在开发模式中检查控制台')
            },
          })
          return candidate
        },
      })
      if (result.kind === 'browser') {
        setUpdateAlert(null)
        notify('更新地址已在默认浏览器中打开')
        return
      }
      const { source, runtime, capabilities } = result
      setSources((items) => items.map((item) => item.id === source.id ? source : item))
      if (activation === generation.current) {
        generation.current += 1
        runtimeRef.current?.dispose()
        runtimeRef.current = runtime
        active = true
        setSourceStatus({ state: 'ready', capabilities })
        setUpdateAlert(nextAlert)
      } else {
        runtime.dispose()
      }
      notify(`已更新「${source.name}」${source.version ? `至 v${source.version}` : ''}`)
    } catch (error) {
      setSourceUpdateError(`更新失败：${message(error)}`)
    } finally {
      updateBusyRef.current = false
      setSourceUpdateBusy(false)
      setSourceBusy(false)
    }
  }

  function closeSourceUpdateAlert() {
    if (!updateBusyRef.current) {
      setUpdateAlert(null)
      setSourceUpdateError('')
    }
  }

  return {
    sources, activeSourceId, sourceStatus, runtimeRef, activateSource, sourceBusy,
    lxSourceStatus, lxSourceChecking, lxSourcePickerOpen, setLxSourcePickerOpen,
    onlineSourceUrl, setOnlineSourceUrl, updateAlert, sourceUpdateBusy, sourceUpdateError,
    handleLocalSourceImport, handleOnlineSourceImport, handleLxSourceImport, importSelectedLxSources,
    handleRemoveSource, handleToggleUpdateAlert, handleSourceUpdate, closeSourceUpdateAlert,
  }
}
