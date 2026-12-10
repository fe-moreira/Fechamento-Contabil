import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { supabase } from '../lib/supabase'
import { useAppData } from '../lib/appData'
import { useAuth } from '../components/AuthProvider'
import { fechaSozinho } from '../lib/clientes'
import { inativacaoDoCliente, inativoNaCompetencia } from '../lib/inativacao'
import { normalizaCompetencia } from '../lib/balancete'
import { calcularProgresso } from '../lib/progresso'
import { apurarVariacoes } from '../lib/variacoes'
import { apurarBancoResultado } from '../lib/bancoResultado'
import { gerarExcelTimbrado } from '../lib/excel'
import { theme } from '../lib/theme'
import InfoTela from '../components/InfoTela'

const MESES = ['Janeiro', 'Fevereiro', 'Março', 'Abril', 'Maio', 'Junho', 'Julho', 'Agosto', 'Setembro', 'Outubro', 'Novembro', 'Dezembro']
const MESES_CURTO = ['Jan', 'Fev', 'Mar', 'Abr', 'Mai', 'Jun', 'Jul', 'Ago', 'Set', 'Out', 'Nov', 'Dez']

const fmtDataHora = iso => { if (!iso) return ''; const d = new Date(iso); if (isNaN(d)) return ''; const p = n => String(n).padStart(2, '0'); return `${p(d.getDate())}/${p(d.getMonth() + 1)}/${d.getFullYear()} ${p(d.getHours())}:${p(d.getMinutes())}` }
const ST = {
  fechado: { txt: 'Encerrado', cor: theme.green, bg: 'rgba(48,164,108,0.15)', icon: 'ti-lock-check', sub: c => { const e = c?.integracoes?.encerramento; return e?.por ? `Encerrado por ${e.por}${e.em ? ' · ' + fmtDataHora(e.em) : ''}` : 'Encerrado (somente leitura)' } },
  // 100% dos gates OK, ainda não encerrado formalmente. Verde (conta como Fechado no resumo).
  pronto: { txt: 'Concluído', cor: theme.green, bg: 'rgba(48,164,108,0.15)', icon: 'ti-circle-check', sub: () => 'Pronto para encerrar · 100%' },
  andamento: { txt: 'Em andamento', cor: theme.yellow, bg: 'rgba(245,166,35,0.15)', icon: 'ti-progress', sub: c => `Progresso ${c.pct || 0}%` },
  pendente: { txt: 'Pendente', cor: theme.red, bg: 'rgba(229,72,77,0.15)', icon: 'ti-alert-triangle', sub: () => 'Aguardando importação do razão' },
}

export default function Fechamentos() {
  const { empresas, empresaId, empresaNome, competencia, setCompetencia, abrirFechamento, isAdmin, recalcularPendencias, refreshStatusCompetencia } = useAppData()
  const { user } = useAuth()
  const nav = useNavigate()
  const cli = empresas.find(e => e.id === empresaId)
  const podeFechar = cli ? fechaSozinho(cli) : true // filial consolidada fecha na matriz
  const matriz = cli && cli.tipo === 'Filial' ? empresas.find(e => e.codigo_dominio === cli.codigo_matriz) : null
  const [lista, setLista] = useState([])
  const [loading, setLoading] = useState(true)
  const [fAno, setFAno] = useState('todos')
  const [fMes, setFMes] = useState('todos')
  const [excluirAlvo, setExcluirAlvo] = useState(null) // { comp, motivo } (modal excluir c/ motivo)
  const [salvandoAcao, setSalvandoAcao] = useState(false)
  const [novo, setNovo] = useState(null)
  const [inat, setInat] = useState(null) // inativação do cliente (ou null): { desde }
  useEffect(() => { if (empresaId) inativacaoDoCliente(empresaId).then(setInat).catch(() => setInat(null)); else setInat(null) }, [empresaId])

  const [selMes, selAno] = competencia.split('/').map(Number)

  async function carregar() {
    setLoading(true)
    const { data } = await supabase.from('competencias').select('id, ano, mes, status, razao_importado, pct, documentos, integracoes')
      .eq('cliente_id', empresaId).order('ano', { ascending: false }).order('mes', { ascending: false })
    const rows = data || []
    setLista(rows); setLoading(false)
    // Progresso AO VIVO (não depende de abrir o Status de cada cliente): recalcula o % das
    // competências em andamento e atualiza o card + grava em competencias.pct (aquece o
    // Dashboard, que lê o pct salvo). Só as "em andamento" (com razão, não fechadas) —
    // fechadas já são 100% e sem razão ficam como estão.
    const alvo = rows.filter(c => c.status !== 'fechado' && c.razao_importado)
    if (!alvo.length) return
    const pcts = await Promise.all(alvo.map(c => calcularProgresso(empresaId, `${String(c.mes).padStart(2, '0')}/${c.ano}`)))
    const mapPct = {}
    alvo.forEach((c, i) => { mapPct[c.id] = pcts[i] })
    setLista(prev => prev.map(c => (c.id in mapPct ? { ...c, pct: mapPct[c.id] } : c)))
    for (const c of alvo) {
      if ((mapPct[c.id] || 0) !== (c.pct || 0)) await supabase.from('competencias').update({ pct: mapPct[c.id] }).eq('id', c.id)
    }
  }
  useEffect(() => { if (empresaId) carregar(); else { setLista([]); setLoading(false) } }, [empresaId]) // eslint-disable-line react-hooks/exhaustive-deps

  if (!empresaId) {
    return <Wrapper><Aviso texto="Selecione uma empresa no menu lateral para ver os fechamentos." /></Wrapper>
  }

  // Meses ANTERIORES ao início do cliente não são fechamentos — foram importados só
  // para alimentar o Comparativo de Movimento. Ficam guardados (mantêm razão/balancete
  // do comparativo), mas não aparecem na lista de fechamentos nem contam nos resumos.
  const iniM = String(normalizaCompetencia(cli?.competencia_inicio) || '').match(/^(\d{2})\/(\d{4})$/)
  const iniMes = iniM ? +iniM[1] : null
  const iniAno = iniM ? +iniM[2] : null
  const anteriorAoInicio = c => iniAno != null && (c.ano < iniAno || (c.ano === iniAno && c.mes < iniMes))

  const filtrada = lista.filter(c => !anteriorAoInicio(c) && (fAno === 'todos' || c.ano === +fAno) && (fMes === 'todos' || c.mes === +fMes))
  // Só é "em andamento" depois de importar o razão; sem razão (e não fechado) → "pendente".
  // 100% dos gates (pct) → "pronto" (verde), mesmo antes de encerrar formalmente.
  const efet = c => c.status === 'fechado' ? 'fechado' : (c.razao_importado ? ((c.pct || 0) >= 100 ? 'pronto' : 'andamento') : 'pendente')
  // Já foi encerrado alguma vez? (tem o carimbo de encerramento). Se está reaberto e abaixo de 100%,
  // permite RE-ENCERRAR reaceitando o estado anterior — sem refazer justificativas que não mudaram.
  const foiEncerrado = c => !!c?.integracoes?.encerramento?.por
  // Balancete do Domínio confere com a conciliação? (gravado em competencias.integracoes.balanceteConf
  // pelo Status). Encerrar EXIGE que bata — senão o fechamento sairia com o balancete divergente.
  const balanceteBate = c => !!c.integracoes?.balanceteConf?.bate
  const cont = { fechado: 0, andamento: 0, pendente: 0 }
  // "pronto" (100%) conta junto com "fechado" no resumo verde.
  filtrada.forEach(c => { const e = efet(c); const b = e === 'pronto' ? 'fechado' : e; cont[b] = (cont[b] || 0) + 1 })

  // Clicar no card abre a competência (a encerrada abre em SOMENTE LEITURA — a faixa de
  // leitura aparece na plataforma). Reabrir é feito pelo botão dedicado (com confirmação).
  function abrir(c) {
    abrirFechamento(c.mes, c.ano) // marca o fechamento como ativo (libera as funções)
    nav('/status')
  }
  // SNAPSHOT das aceitações no encerramento: guarda as chaves de banco×resultado e as células
  // (conta|mês) de variação que estão aceitas AGORA. Ao reabrir, os gates respeitam este carimbo —
  // nada que já estava aceito volta a ser pendência (só o que você realmente mudar é reavaliado).
  async function montarAceitacao(compId, mes) {
    try {
      const [br, v] = await Promise.all([
        apurarBancoResultado(empresaId, compId),
        apurarVariacoes(empresaId, { comLancamentos: true }),
      ])
      const banco = [...new Set((br?.lancamentos || []).map(l => l.chave).filter(Boolean))]
      const varCells = [...new Set((v?.celulas || []).filter(k => Number(String(k).split('|')[1]) <= mes))]
      return { banco, varCells, em: new Date().toISOString(), por: user?.email || null }
    } catch (e) { console.error('montarAceitacao:', e); return null }
  }
  // Encerrar DIRETO no card: pergunta se tem certeza e marca a competência como ENCERRADA
  // (somente leitura). Só aparece a 100% (pronto).
  async function encerrarDireto(c) {
    // TRAVA: não encerra se o balancete do Domínio não confere com a conciliação (ou nem foi
    // importado). Sem isso o fechamento poderia ser encerrado com o balancete divergente.
    if (!balanceteBate(c)) {
      alert('Não é possível encerrar: o balancete do Domínio ainda não confere com a conciliação (ou não foi importado). Abra o fechamento, importe o balancete no Status e corrija as divergências até bater.')
      abrir(c)
      return
    }
    if (!window.confirm(`Encerrar o fechamento de ${MESES[c.mes - 1]}/${c.ano}? Ele fica ENCERRADO (somente leitura) — para editar depois é preciso Reabrir (admin).\n\nTem certeza?`)) return
    setSalvandoAcao(true)
    // Carimba QUEM encerrou e QUANDO na própria competência (integracoes.encerramento) — histórico
    // imutável de quem fechou, independente de quem seja o responsável depois. Sem tabela nova.
    const { data: cur } = await supabase.from('competencias').select('integracoes').eq('id', c.id).maybeSingle()
    const aceit = await montarAceitacao(c.id, c.mes)
    const base = (cur?.integracoes && typeof cur.integracoes === 'object') ? cur.integracoes : {}
    const integ = { ...base, encerramento: { por: user?.email || null, em: new Date().toISOString() }, ...(aceit ? { aceitacao: aceit } : {}) }
    const { error } = await supabase.from('competencias').update({ status: 'fechado', integracoes: integ }).eq('id', c.id)
    setSalvandoAcao(false)
    if (error) { alert('Não consegui encerrar: ' + error.message); return }
    refreshStatusCompetencia?.()
    await carregar()
  }
  // Reabrir DIRETO no card (só administrador): pergunta se tem certeza e volta a ABERTO.
  async function reabrirDireto(c) {
    if (!isAdmin) { alert('Apenas um administrador pode reabrir um fechamento.'); return }
    if (!window.confirm(`Reabrir o fechamento de ${MESES[c.mes - 1]}/${c.ano}? Ele volta a ficar ABERTO para edição.\n\nTem certeza?`)) return
    setSalvandoAcao(true)
    // Carimba QUEM reabriu e QUANDO (mantém o encerramento anterior no histórico).
    const { data: cur } = await supabase.from('competencias').select('integracoes').eq('id', c.id).maybeSingle()
    const integ = { ...(cur?.integracoes && typeof cur.integracoes === 'object' ? cur.integracoes : {}), reabertura: { por: user?.email || null, em: new Date().toISOString() } }
    const { error } = await supabase.from('competencias').update({ status: 'andamento', integracoes: integ }).eq('id', c.id)
    setSalvandoAcao(false)
    if (error) { alert('Não consegui reabrir: ' + error.message); return }
    refreshStatusCompetencia?.()
    await carregar()
  }
  // RE-ENCERRAR (só admin): volta ao estado ENCERRADO uma competência que já tinha sido encerrada
  // e foi reaberta. Reaceita o que já estava aceito (a regra "mês fechado aceita tudo até ele" volta
  // a valer) — NÃO refaz nem apaga justificativas. Use quando reabriu, os gates reapareceram e você
  // NÃO alterou valores. Mantém a trava do balancete (que sobrevive à reabertura).
  async function reencerrarDireto(c) {
    if (!isAdmin) { alert('Apenas um administrador pode re-encerrar.'); return }
    if (!balanceteBate(c)) {
      alert('Não é possível re-encerrar: o balancete do Domínio não confere (ou foi alterado). Abra o Status, confira o balancete e tente de novo.')
      abrir(c); return
    }
    if (!window.confirm(`Re-encerrar ${MESES[c.mes - 1]}/${c.ano}?\n\nIsto REACEITA o estado que já estava encerrado e volta a competência para SOMENTE LEITURA. As justificativas/variações que reapareceram ao reabrir voltam a ser aceitas como antes — nada é refeito nem apagado.\n\nUse só se você NÃO alterou valores desde a reabertura.\n\nTem certeza?`)) return
    setSalvandoAcao(true)
    const { data: cur } = await supabase.from('competencias').select('integracoes').eq('id', c.id).maybeSingle()
    const aceit = await montarAceitacao(c.id, c.mes)
    const base = (cur?.integracoes && typeof cur.integracoes === 'object') ? cur.integracoes : {}
    const integ = { ...base, encerramento: { por: user?.email || null, em: new Date().toISOString(), reencerrado: true }, ...(aceit ? { aceitacao: aceit } : {}) }
    const { error } = await supabase.from('competencias').update({ status: 'fechado', integracoes: integ }).eq('id', c.id)
    setSalvandoAcao(false)
    if (error) { alert('Não consegui re-encerrar: ' + error.message); return }
    refreshStatusCompetencia?.()
    await carregar()
  }
  async function criar() {
    if (!podeFechar) { setNovo(null); return }
    const { ano, mes } = novo
    // TRAVA: cliente desativado a partir de uma competência não abre fechamento novo dessa data
    // em diante — fica só consulta. Confere no banco (evita estado velho).
    const inatAgora = await inativacaoDoCliente(empresaId)
    if (inativoNaCompetencia(inatAgora, ano, mes)) {
      setNovo(null)
      alert(`Cliente desativado a partir de ${inatAgora.desde}. Não é possível abrir o fechamento de ${MESES[mes - 1]}/${ano} — dessa competência em diante é somente consulta. Para voltar a fechar, reative o cliente no cadastro.`)
      return
    }
    const existe = lista.find(c => c.ano === +ano && c.mes === +mes)
    if (existe) { setNovo(null); abrir(existe); return }
    const { data, error } = await supabase.from('competencias')
      .insert({ cliente_id: empresaId, ano: +ano, mes: +mes, status: 'andamento' }).select('id, ano, mes, status, pct, documentos').single()
    setNovo(null)
    if (!error && data) { await carregar(); abrir(data) }
  }

  // Excluir: só administrador, e SEMPRE exige o motivo escrito (modal). Abre o modal.
  // Se o período tem LANÇAMENTOS manuais dentro, a exclusão só prossegue com uma
  // autorização EXPLÍCITA do admin (checkbox) — nunca apaga lançamentos em silêncio.
  async function excluir(c, e) {
    e.stopPropagation()
    if (!isAdmin) { alert('Apenas um administrador pode excluir um fechamento.'); return }
    setExcluirAlvo({ comp: c, motivo: '', qtdLanc: null, autorizaLanc: false })
    const { count } = await supabase.from('lancamentos').select('id', { count: 'exact', head: true }).eq('competencia_id', c.id)
    setExcluirAlvo(a => (a && a.comp?.id === c.id) ? { ...a, qtdLanc: count || 0 } : a)
  }
  // Exporta TODOS os lançamentos manuais do período em Excel (auditoria antes de excluir).
  // Usa a sessão autenticada do próprio app — baixa o .xlsx direto no navegador.
  async function exportarLancamentos(comp) {
    if (!comp) return
    setExcluirAlvo(a => a ? { ...a, exportando: true } : a)
    try {
      const { data: lancs } = await supabase.from('lancamentos')
        .select('data, conta_debito, conta_credito, valor, historico, origem, documento, usuario, created_at')
        .eq('competencia_id', comp.id).order('data', { ascending: true }).order('created_at', { ascending: true })
      if (!lancs?.length) { alert('Não há lançamentos manuais neste período para exportar.'); return }
      const linhas = lancs.map(l => [
        l.data || '', l.conta_debito || '', l.conta_credito || '', Number(l.valor) || 0,
        l.historico || '', l.origem || '', l.documento || '', l.usuario || '',
        l.created_at ? String(l.created_at).slice(0, 19).replace('T', ' ') : '',
      ])
      const total = lancs.reduce((s, l) => s + (Number(l.valor) || 0), 0)
      await gerarExcelTimbrado({
        titulo: `Lançamentos do período — ${empresaNome || ''}`,
        sub: `${MESES[comp.mes - 1]}/${comp.ano} · ${lancs.length} lançamento(s)`,
        colunas: [
          { nome: 'Data', largura: 12 },
          { nome: 'Conta débito', largura: 14 },
          { nome: 'Conta crédito', largura: 14 },
          { nome: 'Valor', alinhar: 'right', moeda: true, largura: 15 },
          { nome: 'Histórico', largura: 48, wrap: true },
          { nome: 'Origem', largura: 12 },
          { nome: 'Documento', largura: 16 },
          { nome: 'Usuário', largura: 24 },
          { nome: 'Criado em', largura: 20 },
        ],
        linhas,
        totais: ['', '', 'TOTAL', total, '', '', '', '', ''],
        arquivo: `${empresaNome || 'cliente'} - ${String(comp.mes).padStart(2, '0')}.${comp.ano} - Lancamentos.xlsx`,
        aba: 'Lançamentos',
      })
    } catch (err) {
      alert('Não consegui exportar: ' + (err.message || err))
    } finally {
      setExcluirAlvo(a => a ? { ...a, exportando: false } : a)
    }
  }
  async function excluirConfirmar() {
    const c = excluirAlvo?.comp
    const motivo = (excluirAlvo?.motivo || '').trim()
    if (!c) return
    if (!isAdmin) { alert('Apenas um administrador pode excluir um fechamento.'); return }
    if (motivo.length < 3) { alert('Escreva o motivo da exclusão.'); return }
    setSalvandoAcao(true)
    try {
      // Lançamentos manuais do período — o admin só apaga com autorização EXPLÍCITA (checkbox).
      // Guarda uma CÓPIA no log de exclusão (sobrevive à exclusão) para poder exportar depois.
      const { data: lancs } = await supabase.from('lancamentos')
        .select('data, conta_debito, conta_credito, valor, historico, origem, documento, usuario, created_at')
        .eq('competencia_id', c.id).order('data', { ascending: true })
      if ((lancs?.length || 0) > 0 && !excluirAlvo?.autorizaLanc) {
        setSalvandoAcao(false)
        alert(`Este período tem ${lancs.length} lançamento(s) manual(is). Marque a autorização do administrador para apagá-los antes de excluir o período.`)
        return
      }
      // Registra o motivo (com usuário e data) num log que SOBREVIVE à exclusão da competência,
      // junto com a CÓPIA dos lançamentos apagados (backup para exportação/recuperação).
      await supabase.from('cargas_cadastro').insert({
        cliente_id: empresaId, tipo: 'exclusao_fechamento', vigencia: `${String(c.mes).padStart(2, '0')}/${c.ano}`,
        dados: { mes: c.mes, ano: c.ano, status: c.status, motivo, lancamentos: lancs || [], qtd_lancamentos: lancs?.length || 0 },
        usuario: user?.email || null, obs: `Excluído por ${user?.email || '—'} · ${(lancs?.length || 0)} lançamento(s)`,
      })
      // Se estiver fechada, reabre antes (o bloqueio do banco impede apagar dados de fechada).
      if (c.status === 'fechado') await supabase.from('competencias').update({ status: 'andamento' }).eq('id', c.id)
      for (const t of ['razao', 'balancete', 'lancamentos', 'auditoria', 'ajuste_leitura', 'conciliacao_conta', 'observacoes']) {
        await supabase.from(t).delete().eq('competencia_id', c.id)
      }
      await supabase.from('competencias').delete().eq('id', c.id)
      setExcluirAlvo(null)
      await carregar(); recalcularPendencias?.()
    } catch (err) {
      alert('Não consegui excluir: ' + (err.message || err))
    } finally { setSalvandoAcao(false) }
  }

  return (
    <Wrapper>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 12, marginBottom: 18, flexWrap: 'wrap' }}>
        <p style={{ color: theme.sub, fontSize: 13.5 }}><b style={{ color: theme.text }}>{empresaNome}</b> — escolha uma competência ou abra um novo fechamento.</p>
        {podeFechar && (
          <button className="btn" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }} onClick={() => setNovo({ ano: 2026, mes: 6 })}>
            <i className="ti ti-plus" /> Novo fechamento
          </button>
        )}
      </div>

      {inat?.desde && (
        <div style={{ background: 'rgba(229,72,77,0.10)', border: `1px solid ${theme.red}`, borderRadius: 12, padding: '14px 18px', display: 'flex', alignItems: 'center', gap: 14, marginBottom: 16 }}>
          <i className="ti ti-ban" style={{ fontSize: 22, color: theme.red, flexShrink: 0 }} />
          <p style={{ fontSize: 13.5, color: theme.text, margin: 0, lineHeight: 1.5 }}>
            Cliente <b>desativado a partir de {inat.desde}</b>: dessa competência em diante <b>não é possível abrir fechamento novo</b> — fica só como consulta. O histórico anterior continua acessível. Para voltar a fechar, <b>reative o cliente</b> no cadastro.
          </p>
        </div>
      )}

      {!podeFechar && (
        <div style={{ background: 'rgba(74,124,255,0.12)', border: `1px solid ${theme.accent}`, borderRadius: 12, padding: '16px 18px', display: 'flex', alignItems: 'center', gap: 14, marginBottom: 16 }}>
          <i className="ti ti-git-merge" style={{ fontSize: 22, color: theme.accent, flexShrink: 0 }} />
          <p style={{ fontSize: 13.5, color: theme.text, margin: 0, lineHeight: 1.5 }}>
            Esta filial tem fechamento <b>consolidado na matriz</b>{matriz ? <> — <b>{matriz.razao_social}</b> (código {matriz.codigo_dominio})</> : cli?.codigo_matriz ? <> (código da matriz {cli.codigo_matriz})</> : ''}. Faça o fechamento pela matriz.
            {' '}Para dar fechamento próprio a esta filial, altere o <b>Tipo de fechamento</b> para <b>Individualizado</b> no cadastro.
          </p>
        </div>
      )}

      {/* Filtro */}
      <div style={{ background: theme.card, border: `0.5px solid ${theme.cb}`, borderRadius: 12, padding: '14px 16px', display: 'flex', alignItems: 'center', gap: 14, flexWrap: 'wrap', marginBottom: 16 }}>
        <span style={{ color: theme.sub, fontSize: 13, display: 'inline-flex', alignItems: 'center', gap: 6 }}><i className="ti ti-calendar-event" style={{ color: theme.accent }} /> Filtrar período</span>
        <select className="input" style={selS} value={fAno} onChange={e => setFAno(e.target.value)}>
          <option value="todos">Todos os anos</option><option value="2026">2026</option><option value="2025">2025</option>
        </select>
        <select className="input" style={selS} value={fMes} onChange={e => setFMes(e.target.value)}>
          <option value="todos">Todos os meses</option>
          {MESES_CURTO.map((m, i) => <option key={i} value={i + 1}>{m}</option>)}
        </select>
      </div>

      {/* Cards de resumo */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(220px, 1fr))', gap: 14, marginBottom: 16 }}>
        <ResumoCard label="Fechados" valor={cont.fechado} icon="ti-circle-check" cor={theme.green} />
        <ResumoCard label="Em andamento" valor={cont.andamento} icon="ti-progress" cor={theme.yellow} />
        <ResumoCard label="Pendentes" valor={cont.pendente} icon="ti-alert-triangle" cor={theme.red} />
      </div>

      {/* Lista de fechamentos (linhas) */}
      {loading ? (
        <p style={{ color: theme.sub, fontSize: 13 }}>Carregando…</p>
      ) : filtrada.length === 0 ? (
        <div style={{ background: theme.card, border: `0.5px solid ${theme.cb}`, borderRadius: 12, padding: '26px 22px', color: theme.sub, fontSize: 13.5 }}>
          Nenhum fechamento para este filtro. Clique em <b style={{ color: theme.text }}>Novo fechamento</b> para abrir uma competência.
        </div>
      ) : (
        <div style={{ display: 'grid', gap: 12 }}>
          {filtrada.map(c => {
            const s = ST[efet(c)] || ST.pendente
            const aberto = c.mes === selMes && c.ano === selAno
            return (
              <div key={c.id} onClick={() => abrir(c)} style={{
                background: theme.card, borderRadius: 12, padding: '16px 18px', cursor: 'pointer',
                display: 'flex', alignItems: 'center', gap: 16,
                border: aberto ? `1px solid ${theme.accent}` : `0.5px solid ${theme.cb}`,
              }}>
                <div style={{ width: 48, height: 48, borderRadius: 12, flexShrink: 0, display: 'flex', alignItems: 'center', justifyContent: 'center', background: s.bg }}>
                  <i className={`ti ${s.icon}`} style={{ fontSize: 24, color: s.cor }} />
                </div>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <p style={{ fontSize: 16, fontWeight: 600, margin: 0 }}>
                    {MESES[c.mes - 1]} {c.ano}
                    {aberto && <span style={{ color: theme.accent, fontSize: 13, fontWeight: 500 }}> · aberto</span>}
                  </p>
                  <p style={{ color: theme.sub, fontSize: 13, margin: '2px 0 0' }}>{s.sub(c)}</p>
                </div>
                <span style={{ background: s.bg, color: s.cor, fontSize: 12, fontWeight: 600, padding: '5px 12px', borderRadius: 20, display: 'inline-flex', alignItems: 'center', gap: 6, whiteSpace: 'nowrap' }}>
                  <i className={`ti ${s.icon}`} /> {s.txt}
                </span>
                {efet(c) === 'fechado' && (
                  <button className="btn btn-ghost" disabled={salvandoAcao} onClick={e => { e.stopPropagation(); reabrirDireto(c) }}
                    style={{ fontSize: 12.5, padding: '5px 12px', color: theme.yellow, borderColor: theme.yellow, flexShrink: 0, whiteSpace: 'nowrap' }} title="Reabrir este fechamento (somente administrador)">
                    <i className="ti ti-lock-open" /> Reabrir
                  </button>
                )}
                {efet(c) === 'pronto' && (
                  balanceteBate(c) ? (
                    <button className="btn" disabled={salvandoAcao} onClick={e => { e.stopPropagation(); encerrarDireto(c) }}
                      style={{ fontSize: 12.5, padding: '5px 12px', background: theme.green, borderColor: theme.green, flexShrink: 0, whiteSpace: 'nowrap' }} title="Encerrar o fechamento (fica somente leitura)">
                      <i className="ti ti-lock-check" /> Encerrar
                    </button>
                  ) : (
                    <button className="btn btn-ghost" onClick={e => { e.stopPropagation(); abrir(c) }}
                      style={{ fontSize: 12.5, padding: '5px 12px', color: theme.red, borderColor: theme.red, flexShrink: 0, whiteSpace: 'nowrap' }}
                      title="O balancete do Domínio ainda não confere com a conciliação — abra o Status para importar/corrigir antes de encerrar">
                      <i className="ti ti-alert-triangle" /> Conferir balancete
                    </button>
                  )
                )}
                {/* Reaberto e abaixo de 100%, mas JÁ tinha sido encerrado: re-encerrar reaceita o estado
                    anterior sem refazer as justificativas (só admin). */}
                {isAdmin && (efet(c) === 'andamento' || efet(c) === 'pendente') && foiEncerrado(c) && (
                  <button className="btn btn-ghost" disabled={salvandoAcao} onClick={e => { e.stopPropagation(); reencerrarDireto(c) }}
                    style={{ fontSize: 12.5, padding: '5px 12px', color: theme.green, borderColor: theme.green, flexShrink: 0, whiteSpace: 'nowrap' }}
                    title="Este fechamento já tinha sido encerrado e foi reaberto. Re-encerrar reaceita o estado anterior (sem refazer justificativas) — só administrador.">
                    <i className="ti ti-lock-check" /> Re-encerrar
                  </button>
                )}
                <i className="ti ti-trash" title="Excluir fechamento" onClick={e => excluir(c, e)}
                  style={{ color: theme.sub, fontSize: 17, flexShrink: 0, cursor: 'pointer' }} />
                <i className="ti ti-chevron-right" style={{ color: theme.sub, fontSize: 20, flexShrink: 0 }} />
              </div>
            )
          })}
        </div>
      )}

      {/* Modal novo fechamento */}
      {novo && (
        <div onClick={() => setNovo(null)} style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.55)', display: 'grid', placeItems: 'center', padding: 20, zIndex: 60 }}>
          <div onClick={e => e.stopPropagation()} style={{ width: 'min(420px, 96vw)', background: theme.card, border: `0.5px solid ${theme.cb}`, borderRadius: 16, padding: 24 }}>
            <h2 style={{ fontSize: 17, marginBottom: 16 }}>Novo fechamento</h2>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
              <div><label>Mês</label>
                <select className="input" value={novo.mes} onChange={e => setNovo(n => ({ ...n, mes: +e.target.value }))}>
                  {MESES_CURTO.map((m, i) => <option key={i} value={i + 1}>{m}</option>)}
                </select>
              </div>
              <div><label>Ano</label>
                <select className="input" value={novo.ano} onChange={e => setNovo(n => ({ ...n, ano: +e.target.value }))}>
                  <option value={2026}>2026</option><option value={2025}>2025</option>
                </select>
              </div>
            </div>
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 18 }}>
              <button className="btn btn-ghost" onClick={() => setNovo(null)}>Cancelar</button>
              <button className="btn" onClick={criar}>Abrir fechamento</button>
            </div>
          </div>
        </div>
      )}


      {/* Modal: EXCLUIR fechamento — exige motivo escrito */}
      {excluirAlvo && (
        <div onClick={() => !salvandoAcao && setExcluirAlvo(null)} style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.55)', display: 'grid', placeItems: 'center', padding: 20, zIndex: 60 }}>
          <div onClick={e => e.stopPropagation()} style={{ width: 'min(480px, 96vw)', background: theme.card, border: `0.5px solid ${theme.cb}`, borderRadius: 16, padding: 24 }}>
            <h2 style={{ fontSize: 17, marginBottom: 6, display: 'flex', alignItems: 'center', gap: 8, color: theme.red }}><i className="ti ti-alert-triangle" /> Excluir fechamento</h2>
            <p style={{ color: theme.sub, fontSize: 13.5, margin: '0 0 14px', lineHeight: 1.55 }}>
              Vai apagar <b style={{ color: theme.text }}>{MESES[excluirAlvo.comp.mes - 1]}/{excluirAlvo.comp.ano}</b> e todos os dados dela (razão, balancete, lançamentos, auditoria, conciliação). <b>Escreva o motivo</b> — fica registrado com seu usuário e a data.
            </p>
            {excluirAlvo.qtdLanc == null ? (
              <p style={{ color: theme.sub, fontSize: 12.5, margin: '0 0 12px' }}><i className="ti ti-loader" /> Verificando lançamentos do período…</p>
            ) : excluirAlvo.qtdLanc > 0 ? (
              <div style={{ background: 'rgba(229,72,77,0.10)', border: `1px solid rgba(229,72,77,0.35)`, borderRadius: 10, padding: '12px 14px', margin: '0 0 12px' }}>
                <p style={{ color: theme.red, fontSize: 13, fontWeight: 600, margin: '0 0 6px' }}>
                  <i className="ti ti-alert-hexagon" /> Este período tem {excluirAlvo.qtdLanc} lançamento(s) manual(is).
                </p>
                <p style={{ color: theme.sub, fontSize: 12, margin: '0 0 10px', lineHeight: 1.5 }}>
                  Excluir o período vai <b>apagar esses lançamentos</b>. Uma <b>cópia é guardada</b> no log de exclusão (para exportar depois). Só o <b>administrador</b> pode autorizar.
                </p>
                <button className="btn btn-ghost" style={{ fontSize: 12.5, padding: '6px 12px', marginBottom: 10 }}
                  disabled={excluirAlvo.exportando} onClick={() => exportarLancamentos(excluirAlvo.comp)}
                  title="Baixar em Excel todos os lançamentos deste período para conferir antes de excluir">
                  <i className="ti ti-file-spreadsheet" /> {excluirAlvo.exportando ? 'Exportando…' : 'Exportar lançamentos (Excel)'}
                </button>
                <label style={{ display: 'flex', gap: 8, alignItems: 'flex-start', cursor: 'pointer', color: theme.text, fontSize: 13 }}>
                  <input type="checkbox" checked={!!excluirAlvo.autorizaLanc} onChange={e => setExcluirAlvo(a => ({ ...a, autorizaLanc: e.target.checked }))} style={{ marginTop: 2 }} />
                  <span>Autorizo (admin) apagar os {excluirAlvo.qtdLanc} lançamento(s) deste período.</span>
                </label>
              </div>
            ) : (
              <p style={{ color: theme.green, fontSize: 12.5, margin: '0 0 12px' }}><i className="ti ti-check" /> Sem lançamentos manuais no período.</p>
            )}
            <textarea className="input" rows={3} autoFocus placeholder="Motivo da exclusão (obrigatório)"
              value={excluirAlvo.motivo} onChange={e => setExcluirAlvo(a => ({ ...a, motivo: e.target.value }))}
              style={{ width: '100%', resize: 'vertical' }} />
            {(() => {
              const bloqueado = salvandoAcao || excluirAlvo.motivo.trim().length < 3 || excluirAlvo.qtdLanc == null || (excluirAlvo.qtdLanc > 0 && !excluirAlvo.autorizaLanc)
              return (
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 16 }}>
              <button className="btn btn-ghost" onClick={() => setExcluirAlvo(null)} disabled={salvandoAcao}>Cancelar</button>
              <button className="btn" style={{ background: theme.red, opacity: bloqueado ? 0.5 : 1 }}
                onClick={excluirConfirmar} disabled={bloqueado}>
                <i className="ti ti-trash" /> {salvandoAcao ? 'Excluindo…' : 'Excluir definitivamente'}
              </button>
            </div>
              )
            })()}
          </div>
        </div>
      )}
    </Wrapper>
  )
}

const selS = { width: 'auto', padding: '8px 12px' }

function ResumoCard({ label, valor, icon, cor }) {
  return (
    <div style={{ background: theme.card, border: `0.5px solid ${theme.cb}`, borderRadius: 12, padding: 18 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
        <span style={{ color: theme.sub, fontSize: 11, textTransform: 'uppercase', letterSpacing: .5 }}>{label}</span>
        <span style={{ background: 'rgba(74,124,255,0.15)', borderRadius: 8, width: 30, height: 30, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
          <i className={`ti ${icon}`} style={{ color: cor, fontSize: 16 }} />
        </span>
      </div>
      <p style={{ fontSize: 30, fontWeight: 700, margin: '8px 0 2px' }}>{valor}</p>
      <p style={{ color: theme.sub, fontSize: 12, margin: 0 }}>no período</p>
    </div>
  )
}

function Wrapper({ children }) {
  return (
    <div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 4 }}>
        <h1 style={{ fontSize: 22, fontWeight: 500, margin: 0 }}>Período de fechamento</h1>
        <InfoTela titulo="Período de fechamento">Abre e acompanha a competência de fechamento de cada cliente. É o <b>contexto</b> (mês/ano) em que as demais telas de fechamento operam.</InfoTela>
      </div>
      {children}
    </div>
  )
}
function Aviso({ texto }) {
  return (
    <div style={{ background: theme.card, border: `0.5px solid ${theme.cb}`, borderRadius: 12, padding: '28px 24px', display: 'flex', alignItems: 'center', gap: 14, maxWidth: 560 }}>
      <i className="ti ti-building" style={{ fontSize: 24, color: theme.accent }} />
      <p style={{ fontSize: 14, color: theme.text }}>{texto}</p>
    </div>
  )
}
