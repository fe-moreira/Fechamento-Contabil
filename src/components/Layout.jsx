import { useEffect, useState } from 'react'
import { NavLink, Link, Outlet, useLocation, useNavigate } from 'react-router-dom'
import { useAuth } from './AuthProvider'
import { useAppData } from '../lib/appData'
import SeletorEmpresa from './SeletorEmpresa'
import { theme, applyThemeMode, getThemeMode } from '../lib/theme'

// Rotas (funções do fechamento) que só liberam com um fechamento aberto.
const ROTAS_FECHAMENTO = new Set(['/razao', '/documentos', '/integracao', '/conciliacao', '/comparativo', '/comparativo-consolidado', '/sugestoes', '/outras', '/contabilizar', '/relatorios', '/painel-cliente', '/status', '/base'])

const PRINCIPAL = [
  { to: '/', end: true, icon: 'ti-layout-dashboard', label: 'Dashboard' },
]

const FECHAMENTO = [
  { to: '/fechamentos', icon: 'ti-folders', label: 'Período de fechamento' },
  { to: '/documentos', icon: 'ti-file-check', label: 'Documentos Recebidos' },
  { to: '/consulta', icon: 'ti-file-search', label: 'Consulta de Lançamentos' },
  { to: '/razao', icon: 'ti-file-import', label: 'Importar Razão' },
  { to: '/sugestoes', icon: 'ti-bulb', label: 'Sugestões de Contab.' },
  { to: '/outras', icon: 'ti-layout-grid-add', label: 'Outras Contabilizações' },
  { to: '/integracao', icon: 'ti-plug-connected', label: 'Integração' },
  { to: '/conciliacao', icon: 'ti-checklist', label: 'Conciliação' },
  { to: '/comparativo', icon: 'ti-arrows-diff', label: 'Comp. Movimento' },
  { to: '/comparativo-consolidado', icon: 'ti-arrows-join', label: 'Comp. Mov. Consolidado' },
  { to: '/status', icon: 'ti-traffic-lights', label: 'Status' },
  { to: '/relatorios', icon: 'ti-report', label: 'Relatórios' },
  { to: '/painel-cliente', icon: 'ti-presentation-analytics', label: 'Cockpit Financeiro' },
  { to: '/demonstracoes', icon: 'ti-file-text-ai', label: 'Demonstrações Contábeis' },
]

const SISTEMA = [
  { to: '/config', icon: 'ti-settings', label: 'Configurações' },
  { to: '/timesheet', icon: 'ti-clock', label: 'Tempo (Timesheet)' },
  { to: '/ajuda', icon: 'ti-help-circle', label: 'Ajuda' },
]

function Item({ to, end, icon, label, sub, badge, colapsado }) {
  return (
    <NavLink to={to} end={end} className={`nav-link${sub ? ' sub' : ''}`} title={colapsado ? label : undefined}
      style={colapsado ? { justifyContent: 'center', padding: '10px 0', position: 'relative' } : undefined}>
      <i className={`ti ${icon}`} />
      {!colapsado && <span style={{ flex: 1 }}>{label}</span>}
      {!colapsado && badge != null && (
        <span style={{ minWidth: 20, height: 18, padding: '0 6px', borderRadius: 20, fontSize: 11, fontWeight: 600, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', color: '#fff', background: badge > 0 ? theme.red : theme.green }}>{badge}</span>
      )}
      {colapsado && badge != null && badge > 0 && (
        <span style={{ position: 'absolute', top: 6, right: 14, width: 8, height: 8, borderRadius: '50%', background: theme.red }} />
      )}
    </NavLink>
  )
}

// Alternância de tema (claro/escuro). Troca o atributo data-theme — as cores vêm das
// CSS variables, então a mudança é instantânea e persiste no localStorage.
function ThemeToggle({ colapsado }) {
  const [mode, setMode] = useState(getThemeMode())
  const claro = mode === 'light'
  const flip = () => setMode(applyThemeMode(claro ? 'dark' : 'light'))

  if (colapsado) {
    return (
      <div style={{ display: 'flex', justifyContent: 'center', padding: '0 12px 8px' }}>
        <i className={`ti ${claro ? 'ti-sun' : 'ti-moon'}`} onClick={flip} title={claro ? 'Tema claro' : 'Tema escuro'}
          style={{ color: '#C5CFE3', cursor: 'pointer', fontSize: 19, background: '#141A2A', borderRadius: 10, width: 42, height: 42, display: 'flex', alignItems: 'center', justifyContent: 'center' }} />
      </div>
    )
  }
  return (
    <div style={{ padding: '0 14px 8px' }}>
      <div onClick={flip} title="Alternar tema claro/escuro"
        style={{ background: '#141A2A', borderRadius: 10, padding: '10px 14px', display: 'flex', alignItems: 'center', justifyContent: 'space-between', cursor: 'pointer' }}>
        <span style={{ color: '#C5CFE3', fontSize: 13, display: 'flex', alignItems: 'center', gap: 8 }}>
          <i className={`ti ${claro ? 'ti-sun' : 'ti-moon'}`} /> {claro ? 'Claro' : 'Escuro'}
        </span>
        <span style={{ width: 38, height: 22, borderRadius: 20, background: claro ? theme.accent : '#3A4356', position: 'relative', transition: 'background .15s', flexShrink: 0, display: 'inline-block' }}>
          <span style={{ position: 'absolute', top: 2, left: claro ? 18 : 2, width: 18, height: 18, borderRadius: '50%', background: '#fff', transition: 'left .15s' }} />
        </span>
      </div>
    </div>
  )
}

// Ocultar o NOME do cliente — para apresentar em reunião/demonstração sem expor o cliente real.
// Fica ao lado do tema. Só mascara o nome (o resto continua igual); persiste no localStorage.
function PrivacyToggle({ colapsado }) {
  const { ocultarCliente, setOcultarCliente } = useAppData()
  const on = !!ocultarCliente
  const flip = () => setOcultarCliente(v => !v)
  if (colapsado) {
    return (
      <div style={{ display: 'flex', justifyContent: 'center', padding: '0 12px 8px' }}>
        <i className={`ti ${on ? 'ti-eye-off' : 'ti-eye'}`} onClick={flip} title={on ? 'Cliente oculto — clique para mostrar' : 'Ocultar o nome do cliente'}
          style={{ color: on ? theme.accent : '#C5CFE3', cursor: 'pointer', fontSize: 19, background: '#141A2A', borderRadius: 10, width: 42, height: 42, display: 'flex', alignItems: 'center', justifyContent: 'center' }} />
      </div>
    )
  }
  return (
    <div style={{ padding: '0 14px 8px' }}>
      <div onClick={flip} title="Ocultar o nome do cliente — para apresentar sem expor o cliente real"
        style={{ background: '#141A2A', borderRadius: 10, padding: '10px 14px', display: 'flex', alignItems: 'center', justifyContent: 'space-between', cursor: 'pointer' }}>
        <span style={{ color: '#C5CFE3', fontSize: 13, display: 'flex', alignItems: 'center', gap: 8 }}>
          <i className={`ti ${on ? 'ti-eye-off' : 'ti-eye'}`} /> {on ? 'Cliente oculto' : 'Ocultar cliente'}
        </span>
        <span style={{ width: 38, height: 22, borderRadius: 20, background: on ? theme.accent : '#3A4356', position: 'relative', transition: 'background .15s', flexShrink: 0, display: 'inline-block' }}>
          <span style={{ position: 'absolute', top: 2, left: on ? 18 : 2, width: 18, height: 18, borderRadius: '50%', background: '#fff', transition: 'left .15s' }} />
        </span>
      </div>
    </div>
  )
}

// Indicador de tempo da sessão atual (zera ao trocar de empresa).
function TimerSessao() {
  const [s, setS] = useState(0)
  useEffect(() => { const iv = setInterval(() => setS(x => x + 1), 1000); return () => clearInterval(iv) }, [])
  const mm = String(Math.floor(s / 60)).padStart(2, '0'), ss = String(s % 60).padStart(2, '0')
  return (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12.5, color: theme.green }}>
      <i className="ti ti-clock" /> {mm}:{ss}
    </span>
  )
}

// Sino de downloads em segundo plano (ex.: o .zip do Book): mostra o que está sendo
// gerado e o que já ficou pronto — visível em qualquer tela. O badge vermelho conta os
// prontos ainda "não vistos"; abrir a bandeja marca como visto.
function SinoDownloads() {
  const { downloads, downloadsNaoVistos, downloadsGerando, marcarDownloadsVistos, rebaixarDownload, removerDownload } = useAppData()
  const [aberto, setAberto] = useState(false)
  function toggle() { setAberto(a => { const n = !a; if (n) marcarDownloadsVistos(); return n }) }
  useEffect(() => {
    if (!aberto) return
    const onDoc = () => setAberto(false)
    const t = setTimeout(() => document.addEventListener('click', onDoc), 0)
    return () => { clearTimeout(t); document.removeEventListener('click', onDoc) }
  }, [aberto])
  return (
    <div style={{ position: 'relative' }} onClick={e => e.stopPropagation()}>
      <button onClick={toggle} title="Downloads em segundo plano"
        style={{ position: 'relative', background: 'none', border: 'none', cursor: 'pointer', color: '#C5CFE3', padding: 6, display: 'inline-flex', alignItems: 'center' }}>
        <i className={`ti ${downloadsGerando ? 'ti-loader-2' : 'ti-bell'}`} style={{ fontSize: 19 }} />
        {downloadsNaoVistos > 0 && (
          <span style={{ position: 'absolute', top: 0, right: 0, minWidth: 16, height: 16, padding: '0 4px', borderRadius: 20, fontSize: 10, fontWeight: 700, color: '#fff', background: theme.red, display: 'inline-flex', alignItems: 'center', justifyContent: 'center' }}>{downloadsNaoVistos}</span>
        )}
      </button>
      {aberto && (
        <div style={{ position: 'absolute', right: 0, top: 'calc(100% + 8px)', width: 340, maxHeight: 420, overflow: 'auto', background: theme.card, border: `1px solid ${theme.border}`, borderRadius: 12, boxShadow: '0 12px 40px rgba(0,0,0,0.35)', zIndex: 80 }}>
          <div style={{ padding: '11px 14px', borderBottom: `1px solid ${theme.border}`, fontSize: 12.5, fontWeight: 700, color: theme.text }}>Downloads</div>
          {downloads.length === 0 ? (
            <p style={{ padding: '16px 14px', fontSize: 12.5, color: theme.sub, margin: 0 }}>Nenhum download ainda. Gere o Book (ou outro relatório pesado) — ele continua em segundo plano mesmo se você trocar de tela e aparece aqui quando ficar pronto.</p>
          ) : downloads.map(d => (
            <div key={d.id} style={{ padding: '11px 14px', borderBottom: `1px solid ${theme.border}`, display: 'flex', alignItems: 'flex-start', gap: 10 }}>
              <i className={`ti ${d.estado === 'gerando' ? 'ti-loader-2' : d.estado === 'erro' ? 'ti-alert-triangle' : 'ti-file-zip'}`}
                style={{ fontSize: 17, color: d.estado === 'erro' ? theme.red : d.estado === 'pronto' ? theme.green : theme.sub, marginTop: 1 }} />
              <div style={{ minWidth: 0, flex: 1 }}>
                <div style={{ fontSize: 12.5, color: theme.text, fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={d.nome}>{d.nome}</div>
                <div style={{ fontSize: 11, color: d.estado === 'erro' ? theme.red : theme.sub, marginTop: 2 }}>
                  {d.estado === 'gerando' ? 'Gerando…' : d.estado === 'erro' ? `Erro: ${d.erro}` : 'Pronto — baixado'}
                </div>
                {d.estado === 'pronto' && (
                  <button onClick={() => rebaixarDownload(d.id)} className="btn-ghost" style={{ fontSize: 11.5, padding: '4px 9px', marginTop: 6, display: 'inline-flex', alignItems: 'center', gap: 5 }}><i className="ti ti-download" /> Baixar de novo</button>
                )}
              </div>
              {d.estado !== 'gerando' && (
                <i className="ti ti-x" title="Remover" onClick={() => removerDownload(d.id)} style={{ fontSize: 15, color: theme.sub, cursor: 'pointer' }} />
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

export default function Layout() {
  const { user, signOut } = useAuth()
  const { competencia, empresaId, empresaNome, pendencias, fechamentoAtivo, competenciaFechada } = useAppData()
  const location = useLocation()
  const navigate = useNavigate()
  // Ao trocar de cliente, vai para a tela de Fechamentos para escolher/abrir um.
  useEffect(() => { if (empresaId) navigate('/fechamentos') }, [empresaId]) // eslint-disable-line react-hooks/exhaustive-deps
  const precisaFechamento = ROTAS_FECHAMENTO.has(location.pathname) && !fechamentoAtivo
  const [grupoAberto, setGrupoAberto] = useState(true)
  const [colapsado, setColapsado] = useState(false)

  return (
    <div style={{ display: 'flex', height: '100vh', overflow: 'hidden' }}>
      {/* SIDEBAR — altura fixa da tela e rolagem PRÓPRIA: fica congelada ao rolar o conteúdo */}
      <aside style={{ width: colapsado ? 72 : 248, background: theme.sidebar, display: 'flex', flexDirection: 'column', flexShrink: 0, transition: 'width .2s ease', height: '100vh', overflowY: 'auto' }}>
        {/* Marca + recolher */}
        <div style={{ padding: colapsado ? '20px 12px 16px' : '20px 16px 16px', display: 'flex', alignItems: 'center', gap: 9, justifyContent: colapsado ? 'center' : 'space-between' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 9, minWidth: 0 }}>
            <img src="/attentive-logo.png" alt="Attentive" style={{ width: 34, height: 34, borderRadius: 8, flexShrink: 0 }} />
            {!colapsado && (
              <div style={{ lineHeight: 1.15, minWidth: 0 }}>
                <p style={{ margin: 0, color: '#fff', fontSize: 16, fontWeight: 600 }}>Contabilidade</p>
                <p style={{ margin: '1px 0 0', color: '#8FB0FF', fontSize: 11, fontWeight: 500 }}>by Attentive</p>
              </div>
            )}
          </div>
          {!colapsado && (
            <i className="ti ti-chevron-left" title="Recolher" onClick={() => setColapsado(true)}
              style={{ color: '#8A9BBE', cursor: 'pointer', fontSize: 18, flexShrink: 0 }} />
          )}
        </div>
        {colapsado && (
          <div style={{ display: 'flex', justifyContent: 'center', padding: '0 0 8px' }}>
            <i className="ti ti-chevron-right" title="Expandir" onClick={() => setColapsado(false)} style={{ color: '#8A9BBE', cursor: 'pointer', fontSize: 18 }} />
          </div>
        )}

        {/* Seletor de empresa */}
        <div style={{ padding: colapsado ? '0 12px 6px' : '0 14px 6px' }}>
          <div className="side-divider" style={{ margin: '0 0 14px' }} />
          {colapsado ? (
            <div onClick={() => setColapsado(false)} title={empresaNome || 'Empresa'}
              style={{ background: '#222B3D', borderRadius: 10, height: 42, display: 'flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer' }}>
              <i className="ti ti-building" style={{ color: '#8A9BBE', fontSize: 20 }} />
            </div>
          ) : <SeletorEmpresa />}
        </div>

        {/* Navegação */}
        <nav style={{ padding: colapsado ? '4px 12px' : '4px 8px', flex: 1, overflowY: 'auto' }}>
          {!colapsado && <p className="sec-title">Principal</p>}
          {PRINCIPAL.map(i => <Item key={i.to} {...i} colapsado={colapsado} />)}

          <div className="side-divider" />
          {!colapsado && <p className="sec-title">Fechamento Contábil</p>}
          <a className="nav-link" onClick={() => colapsado ? setColapsado(false) : setGrupoAberto(o => !o)} title="Fechamento"
            style={colapsado ? { justifyContent: 'center', padding: '10px 0', userSelect: 'none' } : { userSelect: 'none' }}>
            <i className="ti ti-calendar-check" />
            {!colapsado && <span style={{ flex: 1 }}>Fechamento</span>}
            {!colapsado && <i className={`ti ti-chevron-${grupoAberto ? 'down' : 'right'}`} style={{ fontSize: 15 }} />}
          </a>
          {(grupoAberto || colapsado) && FECHAMENTO.map(i => <Item key={i.to} {...i} sub={!colapsado} colapsado={colapsado} badge={i.to === '/status' ? pendencias : undefined} />)}

          <div className="side-divider" />
          {!colapsado && <p className="sec-title">Nível cliente</p>}
          <Item to="/base" icon="ti-info-circle" label="Base de Informações" colapsado={colapsado} />
          <Item to="/importacoes" icon="ti-file-upload" label="Ações em Massa" colapsado={colapsado} />
          <Item to="/relatorios-massa" icon="ti-report-analytics" label="Relatórios em massa" colapsado={colapsado} />

          <div className="side-divider" />
          {!colapsado && <p className="sec-title">Sistema</p>}
          {SISTEMA.map(i => <Item key={i.to} {...i} colapsado={colapsado} />)}
        </nav>

        {/* Ocultar cliente (apresentação) + tema claro/escuro */}
        <PrivacyToggle colapsado={colapsado} />
        <ThemeToggle colapsado={colapsado} />

        {/* Usuário */}
        <div style={{ padding: 14, borderTop: '1px solid #263044' }}>
          {colapsado ? (
            <button className="btn btn-ghost" title="Sair" onClick={signOut} style={{ width: '100%', fontSize: 14, padding: '8px 0' }}><i className="ti ti-logout" /></button>
          ) : (
            <>
              <p style={{ color: '#8A9BBE', fontSize: 11.5, marginBottom: 8, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{user?.email}</p>
              <button className="btn btn-ghost" style={{ width: '100%', fontSize: 13 }} onClick={signOut}>Sair</button>
            </>
          )}
        </div>
      </aside>

      {/* CONTEÚDO */}
      <main style={{ flex: 1, background: theme.contentBg, overflow: 'auto', display: 'flex', flexDirection: 'column' }}>
        {/* Barra superior: faixa navy CONGELADA (sticky) — fica fixa ao rolar o conteúdo */}
        <div style={{ position: 'sticky', top: 0, zIndex: 20, display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, padding: '16px 32px', background: theme.sidebar, borderBottom: '1px solid rgba(255,255,255,0.08)' }}>
          <div style={{ fontSize: 13, color: '#8A9BBE', display: 'flex', alignItems: 'center', gap: 14, flexWrap: 'wrap' }}>
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8, color: '#fff', fontWeight: 500 }}>
              <i className="ti ti-building" style={{ color: '#8A9BBE' }} />
              {empresaNome || 'Nenhuma empresa selecionada'}
            </span>
            {empresaNome && (
              <Link to="/timesheet" title="Relatório de tempo" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                <TimerSessao key={empresaId} />
              </Link>
            )}
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 14 }}>
            {fechamentoAtivo && (
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <i className="ti ti-calendar-event" style={{ color: theme.green }} />
                <span style={{ fontSize: 12.5, color: '#8A9BBE' }}>Fechamento</span>
                <span style={{ fontSize: 13, fontWeight: 600, color: '#fff' }}>{competencia}</span>
                <Link to="/fechamentos" style={{ fontSize: 12, padding: '5px 10px', borderRadius: 8, border: '1px solid rgba(255,255,255,0.18)', color: '#C5CFE3', display: 'inline-flex', alignItems: 'center', gap: 5 }}><i className="ti ti-switch-horizontal" /> Trocar</Link>
              </div>
            )}
            <SinoDownloads />
          </div>
        </div>

        {fechamentoAtivo && competenciaFechada && (
          <div style={{ background: 'rgba(48,164,108,0.12)', borderBottom: `1px solid ${theme.green}`, padding: '10px 32px', display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
            <i className="ti ti-lock" style={{ color: theme.green, fontSize: 18 }} />
            <span style={{ fontSize: 13, color: theme.text }}>
              <b>Competência {competencia} encerrada — somente leitura.</b> Nenhuma alteração é permitida enquanto o fechamento estiver fechado.
            </span>
            <Link to="/status" className="btn btn-ghost" style={{ fontSize: 12, padding: '5px 10px', marginLeft: 'auto' }}>
              <i className="ti ti-lock-open" /> Reabrir no Status
            </Link>
          </div>
        )}
        <div style={{ padding: '28px 32px', flex: 1 }}>
          {precisaFechamento ? <GateFechamento empresaId={empresaId} /> : <Outlet />}
        </div>
      </main>
    </div>
  )
}

// Bloqueio: função do fechamento sem um fechamento aberto.
function GateFechamento({ empresaId }) {
  return (
    <div style={{ background: theme.card, border: `1px solid ${theme.yellow}`, borderRadius: 14, padding: '30px 28px', maxWidth: 620, display: 'flex', alignItems: 'flex-start', gap: 16 }}>
      <i className="ti ti-calendar-exclamation" style={{ fontSize: 28, color: theme.yellow, marginTop: 2 }} />
      <div>
        <p style={{ fontSize: 16, fontWeight: 600, margin: '0 0 6px' }}>Abra um fechamento para continuar</p>
        <p style={{ color: theme.sub, fontSize: 13.5, margin: '0 0 16px', lineHeight: 1.55 }}>
          {empresaId
            ? 'As funções (importar razão, documentos, conciliação, relatórios…) só funcionam com um fechamento aberto. Escolha um fechamento existente ou crie um novo.'
            : 'Selecione uma empresa no menu lateral e abra um fechamento.'}
        </p>
        <Link to="/fechamentos" className="btn"><i className="ti ti-calendar-plus" /> Ir para Período de fechamento</Link>
      </div>
    </div>
  )
}
