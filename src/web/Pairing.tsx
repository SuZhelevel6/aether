import React, { useEffect, useState } from 'react'
import { KeyRound } from 'lucide-react'

async function authorize(input?: string) {
  const code = input?.trim().split('#pair=').at(-1)
  const response = await fetch('/api/session', {
    method: code ? 'POST' : 'GET',
    headers: { 'content-type': 'application/json', 'x-aether-web': '1' },
    body: code ? JSON.stringify({ code }) : undefined,
  })
  return response.ok
}

let initial: Promise<boolean> | undefined
function bootstrap() {
  const code = location.hash.startsWith('#pair=') ? location.hash.slice(6) : undefined
  if (code) history.replaceState(null, '', location.pathname)
  return authorize(code)
}

export function Pairing({ children }: React.PropsWithChildren) {
  const [ready, setReady] = useState<boolean | null>(null)
  const [code, setCode] = useState('')
  const [error, setError] = useState('')
  useEffect(() => {
    initial ??= bootstrap()
    initial.then(setReady).catch(() => setReady(false))
    const expired = () => setReady(false)
    window.addEventListener('aether-expired', expired)
    return () => window.removeEventListener('aether-expired', expired)
  }, [])
  if (ready) return <>{children}</>
  if (ready === null) return <main className="pair-screen">正在连接本地工作台…</main>
  return <main className="pair-screen">
    <form className="pair-card" onSubmit={async e => {
      e.preventDefault()
      try {
        if (await authorize(code)) { setCode(''); setReady(true); return }
        setError('配对链接已过期或使用过，请重新获取。')
      } catch { setError('无法连接，请确认本地服务正在运行。') }
    }}>
      <div className="handoff-label"><KeyRound size={17}/> Aether · 仅本机访问</div>
      <h1>连接你的工作台</h1>
      <p>在本机终端运行 <code>aether pair</code>，打开返回的链接，或在下方粘贴。配对链接两分钟内有效，仅可使用一次。</p>
      <input type="password" className="input" aria-label="配对链接或配对码" autoComplete="off" placeholder="配对链接或配对码" required value={code} onChange={e => setCode(e.target.value)} />
      {error && <p role="alert">{error}</p>}
      <button className="btn btn-primary" type="submit">连接工作台</button>
    </form>
  </main>
}
