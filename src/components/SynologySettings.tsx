import { HardDrive, Plus, Trash2, X } from 'lucide-react'
import { useId, useState } from 'react'
import { synologyError, type SynologyProfile } from '../lib/synology'
import type { SynologySources } from '../lib/useSynologySources'

export function SynologySettings({ sources }: { sources: SynologySources }) {
  const [editing, setEditing] = useState<SynologyProfile | null>(null)
  const [pending, setPending] = useState('')
  const [error, setError] = useState('')

  async function changeConnection(id: string, operation: () => Promise<void>) {
    setPending(id)
    setError('')
    try {
      await operation()
    } catch (reason) {
      setError(synologyError(reason).message)
    } finally {
      setPending('')
    }
  }

  return (
    <div className="settings-card nas-settings-card">
      <div className="settings-card-title">
        <div className="settings-icon"><HardDrive size={19} /></div>
        <div>
          <h2>群晖 Audio Station</h2>
          <p>{sources.connected.length ? `${sources.connected.length} 台 NAS 已连接` : '连接 DSM 上的 Audio Station 音乐库'}</p>
        </div>
        <button className="secondary-button nas-add-button" disabled={!!pending} onClick={() => setEditing({
          id: crypto.randomUUID(), name: '', address: '', account: '', allowInvalidCertificate: false,
        })}><Plus size={16} /> 添加 NAS</button>
      </div>
      {error && <p className="download-error" role="alert">{error}</p>}
      <div className="source-list">
        {sources.profiles.map((profile) => {
          const connected = sources.connected.some(({ id }) => id === `nas:${profile.id}`)
          return (
            <div className="source-item" key={profile.id}>
              <span className={`status-dot ${connected ? 'ready' : 'idle'}`} aria-hidden="true" />
              <div className="source-item-main">
                <strong>{profile.name}</strong>
                <p title={profile.address}>{profile.address}</p>
                <small>{profile.account} · {connected ? '已连接' : '未连接'}</small>
              </div>
              <button className="secondary-button" disabled={!!pending} onClick={() => {
                if (connected) void changeConnection(profile.id, () => sources.disconnect(profile.id))
                else setEditing(profile)
              }}>{pending === profile.id ? '处理中…' : connected ? '断开' : '连接'}</button>
              <button className="icon-button danger" aria-label={`移除 ${profile.name}`} disabled={!!pending} onClick={() => {
                if (window.confirm(`移除 One Player 中的「${profile.name}」连接配置？`)) {
                  void changeConnection(profile.id, () => sources.remove(profile.id))
                }
              }}><Trash2 size={16} /></button>
            </div>
          )
        })}
      </div>
      {editing && (
        <NasLogin key={editing.id} profile={editing} existing={sources.profiles.some(({ id }) => id === editing.id)}
          onConnect={sources.connect} onClose={() => setEditing(null)} />
      )}
    </div>
  )
}

function NasLogin({ profile, existing, onConnect, onClose }: {
  profile: SynologyProfile
  existing: boolean
  onConnect: SynologySources['connect']
  onClose: () => void
}) {
  const titleId = useId()
  const [form, setForm] = useState(profile)
  const [password, setPassword] = useState('')
  const [otp, setOtp] = useState('')
  const [challenge, setChallenge] = useState<{ token?: string } | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  async function connect() {
    setBusy(true)
    setError('')
    try {
      const address = new URL(form.address.trim())
      const result = await onConnect({
        ...form,
        name: form.name.trim() || address.hostname,
        address: address.href,
        account: form.account.trim(),
        password,
        otp: challenge ? otp.trim() : undefined,
        challenge: challenge?.token,
      })
      if (result.status === 'connected') {
        setPassword('')
        onClose()
      } else {
        setChallenge({ token: result.challenge })
        setOtp('')
        setError(result.message)
      }
    } catch (reason) {
      setError(synologyError(reason).message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="modal-backdrop" onClick={() => { if (!busy) onClose() }}>
      <form className="modal-card nas-login" role="dialog" aria-modal="true" aria-labelledby={titleId}
        onClick={(event) => event.stopPropagation()}
        onKeyDown={(event) => { if (event.key === 'Escape' && !busy) onClose() }}
        onSubmit={(event) => { event.preventDefault(); if (!busy) void connect() }}>
        <button className="modal-close" type="button" aria-label="关闭" disabled={busy} onClick={onClose}><X size={18} /></button>
        <h2 id={titleId}>{challenge ? 'DSM 二次验证' : existing ? `连接 ${profile.name}` : '添加群晖 NAS'}</h2>
        {challenge ? (
          <label className="nas-login-field">身份验证器验证码
            <input key="otp" className="setting-input" inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{6}"
              required maxLength={6} autoFocus disabled={busy} value={otp} onChange={(event) => setOtp(event.target.value)} />
          </label>
        ) : (
          <>
            <label className="nas-login-field">连接名称
              <input className="setting-input" placeholder="可选，默认使用主机名" maxLength={48}
                disabled={busy} value={form.name} onChange={(event) => setForm({ ...form, name: event.target.value })} />
            </label>
            <label className="nas-login-field">DSM 地址
              <input className="setting-input" type="url" required placeholder="https://nas.example.com:5001" spellCheck={false}
                readOnly={existing} disabled={busy} value={form.address}
                onChange={(event) => setForm({ ...form, address: event.target.value })} />
            </label>
            <label className="nas-login-field">DSM 账号
              <input className="setting-input" autoComplete="username" required readOnly={existing}
                disabled={busy} value={form.account} onChange={(event) => setForm({ ...form, account: event.target.value })} />
            </label>
            <label className="nas-login-field">密码
              <input className="setting-input" type="password" autoComplete="current-password" autoFocus={existing}
                required disabled={busy} value={password} onChange={(event) => setPassword(event.target.value)} />
            </label>
            <label className="nas-login-check">
              <input type="checkbox" disabled={busy} checked={form.allowInvalidCertificate}
                onChange={(event) => setForm({ ...form, allowInvalidCertificate: event.target.checked })} />
              允许使用自签名 HTTPS 证书
            </label>
            <p className="modal-source">重启应用后重新登录。密码和验证码仅在登录时使用。</p>
          </>
        )}
        {error && <p className="download-error" role="alert">{error}</p>}
        <div className="modal-actions">
          <button type="button" className="secondary-button" disabled={busy} onClick={() => {
            if (challenge) { setChallenge(null); setOtp(''); setError('') }
            else onClose()
          }}>{challenge ? '返回登录' : '取消'}</button>
          <button type="submit" className="primary-button" disabled={busy}>
            {busy ? '正在连接…' : challenge ? '验证并连接' : '连接'}
          </button>
        </div>
      </form>
    </div>
  )
}
