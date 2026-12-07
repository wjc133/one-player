import { CircleAlert, LoaderCircle, Music2, Plus, RefreshCw, Trash2, Upload, X } from 'lucide-react'
import type { useLxSources } from '../lib/useLxSources'
import { LxSourceImportModal } from './LxSourceImportModal'
import { UpdateNotes } from './UpdateNotes'

type LxSources = ReturnType<typeof useLxSources>

export function LxSourceSettings({ lx }: { lx: LxSources }) {
  const { sources, activeSourceId, sourceStatus, sourceBusy, lxSourceChecking, lxSourceStatus } = lx
  const status = { ready: '已启用', loading: '正在初始化', error: '初始化失败', idle: '未启用' }[sourceStatus.state]
  return (
    <div className="settings-card source-manager-card">
      <div className="settings-card-title">
        <div className="settings-icon accent"><Music2 size={19} /></div>
        <div><h2>LX Music</h2><p>导入 LX 兼容脚本，连接在线音乐平台</p></div>
        <span className={`connection-badge ${sourceStatus.state}`}>{status}</span>
        {activeSourceId && <button className="secondary-button" onClick={() => void lx.activateSource('')} disabled={sourceBusy}>停用</button>}
      </div>
      {sourceStatus.state === 'error' && (
        <div className="source-error" role="alert">
          <CircleAlert size={18} /><span>{sourceStatus.message}</span>
          {activeSourceId && (
            <button onClick={() => void lx.activateSource(activeSourceId)} disabled={sourceBusy}><RefreshCw size={14} /> 重试</button>
          )}
        </div>
      )}
      <div className="source-import-row">
        <button className="secondary-button" onClick={() => void lx.handleLocalSourceImport()} disabled={sourceBusy}>
          <Upload size={17} /> 本地导入
        </button>
        <button className="secondary-button" onClick={() => void lx.handleLxSourceImport().catch(() => {})}
          title={lxSourceChecking ? '正在检测 LX Music 音源' : lxSourceStatus?.message}
          disabled={sourceBusy || lxSourceChecking || !lxSourceStatus?.canImport}>
          {lxSourceChecking ? <LoaderCircle className="spin" size={16} /> : <Music2 size={17} />}
          从 LX Music 导入
        </button>
        <form className="online-import" onSubmit={(event) => { event.preventDefault(); void lx.handleOnlineSourceImport() }}>
          <input aria-label="LX 脚本地址" type="url" required value={lx.onlineSourceUrl}
            onChange={(event) => lx.setOnlineSourceUrl(event.target.value)} placeholder="https://example.com/source.js" />
          <button type="submit" disabled={sourceBusy} aria-label="在线导入"><Plus size={18} /></button>
        </form>
      </div>
      <div className="source-list">
        {sources.map((source) => {
          const active = source.id === activeSourceId
          return (
            <div className={`source-item ${active ? 'active' : ''}`} key={source.id}>
              <button className="source-radio" onClick={() => void lx.activateSource(source.id, sources, true)}
                disabled={sourceBusy} aria-label={`启用 ${source.name}`} aria-pressed={active}><span /></button>
              <div className="source-item-main">
                <div><strong>{source.name}</strong>{source.version && <em>v{source.version}</em>}</div>
                {source.description && <p>{source.description}</p>}
                <small>{[source.author, active && status].filter(Boolean).join(' · ')}</small>
              </div>
              <label className="switch" title="允许显示更新提示">
                <input type="checkbox" disabled={sourceBusy} aria-label={`${source.name}更新提示`} checked={source.allowShowUpdateAlert}
                  onChange={() => void lx.handleToggleUpdateAlert(source)} /><span />
              </label>
              <button className="icon-button danger" disabled={sourceBusy} onClick={() => void lx.handleRemoveSource(source)}
                aria-label={`移除 ${source.name}`}><Trash2 size={16} /></button>
            </div>
          )
        })}
        {!sources.length && <div className="source-empty"><Music2 size={24} /><strong>还没有 LX 自定义脚本</strong></div>}
      </div>
      <div className="source-security-note"><CircleAlert size={16} /><span>脚本运行在独立 Web Worker 中，并可通过 LX 协议发起网络请求。</span></div>
    </div>
  )
}

export function LxSourceDialogs({ lx, notify }: { lx: LxSources; notify: (message: string) => void }) {
  const alert = lx.updateAlert
  return (
    <>
      {lx.lxSourcePickerOpen && lx.lxSourceStatus && (
        <LxSourceImportModal sources={lx.lxSourceStatus.sources} busy={lx.sourceBusy}
          onImport={lx.importSelectedLxSources} onClose={() => { if (!lx.sourceBusy) lx.setLxSourcePickerOpen(false) }} />
      )}
      {alert && (
        <div className="modal-backdrop" onClick={lx.closeSourceUpdateAlert}>
          <div className="modal-card source-update-modal" role="dialog" aria-modal="true" aria-labelledby="source-update-title"
            aria-busy={lx.sourceUpdateBusy} onClick={(event) => event.stopPropagation()}>
            <button className="modal-close" onClick={lx.closeSourceUpdateAlert} disabled={lx.sourceUpdateBusy} aria-label="关闭音源更新提示"><X size={18} /></button>
            <div className="modal-icon"><RefreshCw size={22} /></div>
            <h2 id="source-update-title">发现音源更新</h2>
            <p className="modal-source">{alert.source}</p>
            <UpdateNotes className="source-update-notes">{alert.log}</UpdateNotes>
            {lx.sourceUpdateError && <p className="source-update-error" role="alert">{lx.sourceUpdateError}</p>}
            <div className="modal-actions">
              {alert.updateUrl && <button className="secondary-button" onClick={async () => {
                try {
                  await navigator.clipboard.writeText(alert.updateUrl!)
                  notify('更新地址已复制')
                } catch {
                  notify('复制失败，请稍后重试')
                }
              }}>复制更新地址</button>}
              <button className={alert.updateUrl ? 'secondary-button' : 'primary-button'} onClick={lx.closeSourceUpdateAlert}
                disabled={lx.sourceUpdateBusy}>知道了</button>
              {alert.updateUrl && <button className="primary-button" onClick={() => void lx.handleSourceUpdate()} disabled={lx.sourceBusy}>
                {lx.sourceUpdateBusy ? <LoaderCircle className="spin" size={15} /> : <RefreshCw size={15} />}
                {lx.sourceUpdateBusy ? '更新中…' : '立即更新'}
              </button>}
            </div>
          </div>
        </div>
      )}
    </>
  )
}
