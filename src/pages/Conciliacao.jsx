import { useEffect, useMemo, useRef, useState } from 'react'
import { useLocation } from 'react-router-dom'
import { supabase } from '../lib/supabase'
import { lerTudo } from '../lib/lerTudo'
import { useAppData } from '../lib/appData'
import { useAuth } from '../components/AuthProvider'
import { theme, money, moneyDC } from '../lib/theme'
import InfoTela from '../components/InfoTela'
import { montarBalancete, parsePlano, composicaoAbertura, difConciliacao, applyMask, erroContaSintetica, ehCompetenciaInicial, excluirLinhaAbertura, limparNomeEntidade, dataNaCompetencia, forcarReleituraFoto } from '../lib/balancete'
import { lerConfigContas, configEfetiva, salvarConfigConta, tipoAutomatico, ROTULO_TIPO } from '../lib/configContas'
import { abrePdfTimbrado } from '../lib/pdf'
import { gerarExcelTimbrado } from '../lib/excel'
import { listarComentariosConta, adicionarComentario, excluirComentario } from '../lib/comentarios'
import { resolverEntidade, aplicarLink, ehNomeGenerico, mesmaEntidadeForcavel, docId } from '../lib/conciliacaoCore'
import { aberturaComp, excluirSaldoInicialTudo } from '../lib/cargaInicial'
import { extrairNfHistorico } from '../lib/lerNota'
import { GENERICAS } from '../lib/genericas'
import CampoConta from '../components/CampoConta'

const dataHora = iso => { const d = new Date(iso); return isNaN(d) ? '' : d.toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' }) }

// Comentários da conta (histórico que acompanha a conta em todos os meses). Independe da
// competência: fica por cliente + conta e vai acumulando a cada fechamento. Aparece também
// no Book de Composições. Editável aqui na Conciliação.
function ComentariosConta({ clienteId, conta, usuario }) {
  const [itens, setItens] = useState(null)
  const [texto, setTexto] = useState('')
  const [salvando, setSalvando] = useState(false)

  useEffect(() => {
    let vivo = true
    listarComentariosConta(clienteId, conta).then(r => { if (vivo) setItens(r) })
    return () => { vivo = false }
  }, [clienteId, conta])

  async function adicionar() {
    const t = texto.trim()
    if (!t || salvando) return
    setSalvando(true)
    const { data, error } = await adicionarComentario(clienteId, conta, t, usuario)
    setSalvando(false)
    if (!error && data) { setItens(l => [data, ...(l || [])]); setTexto('') }
  }
  async function remover(id) {
    if (!window.confirm('Excluir este comentário do histórico da conta?')) return
    await excluirComentario(id)
    setItens(l => (l || []).filter(i => i.id !== id))
  }

  return (
    <div style={{ background: theme.card, border: `0.5px solid ${theme.cb}`, borderRadius: 12, padding: 16 }}>
      <p style={{ fontSize: 14, fontWeight: 600, margin: '0 0 4px' }}>Comentários da conta</p>
      <p style={{ fontSize: 12, color: theme.sub, margin: '0 0 10px' }}>
        Observações que acompanham esta conta em <b>todos os meses</b> (vão para o Book). Todo mundo acompanha o que está acontecendo.
      </p>
      <textarea className="input" rows={2} value={texto} onChange={e => setTexto(e.target.value)} placeholder="Escreva um comentário sobre esta conta…" />
      <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: 8 }}>
        <button className="btn" disabled={!texto.trim() || salvando} onClick={adicionar}><i className="ti ti-message-plus" /> Adicionar comentário</button>
      </div>
      <div style={{ marginTop: 12 }}>
        {itens === null ? <p style={{ color: theme.sub, fontSize: 12.5 }}>Carregando…</p>
          : itens.length === 0 ? <p style={{ color: theme.sub, fontSize: 12.5 }}>Nenhum comentário ainda.</p>
          : itens.map(c => (
            <div key={c.id} style={{ borderTop: `1px solid ${theme.border}`, padding: '9px 0', display: 'flex', gap: 10, alignItems: 'flex-start' }}>
              <i className="ti ti-message-2" style={{ color: theme.accent, fontSize: 16, marginTop: 2 }} />
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ fontSize: 13, color: theme.text, whiteSpace: 'pre-wrap' }}>{c.texto}</div>
                <div style={{ fontSize: 11, color: theme.sub, marginTop: 3 }}>{dataHora(c.created_at)}{c.usuario ? ` · ${String(c.usuario).split('@')[0]}` : ''}</div>
              </div>
              <span onClick={() => remover(c.id)} title="Excluir" style={{ cursor: 'pointer', color: theme.sub, fontSize: 15 }}><i className="ti ti-trash" /></span>
            </div>
          ))}
      </div>
    </div>
  )
}

// NF no histórico só faz sentido em contas de cliente/fornecedor (a pagar/a receber,
// duplicatas, adiantamentos). Nas demais (banco, despesa, etc.) o histórico sai sem NF.
const contaComNF = (nome) => {
  const s = String(nome || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '')
  // cliente/fornecedor/duplicata/adiantamento, ou "contas/títulos/valores a pagar/receber"
  // (exclui "salários a pagar", "impostos a pagar" etc. — não envolvem NF).
  return /cliente|fornecedor|duplicata|adiantament|(contas?|titulos?|valores?|creditos?) a (pagar|receber)/.test(s)
}

// ---- Leitura do histórico: extrai NF e entidade (cliente/fornecedor) com confiança ----
const RUIDO = /\b(VENDA|VENDAS|COMPRA|COMPRAS|PAGTO|PAGAMENTO|RECEBIMENTO|RECEBTO|REF|REFERENTE|NOTA|FISCAL|DUPLICATA|DUPL|BOLETO|TITULO|TÍTULO|VLR|VALOR|PARCELA|PARC|CONF|S\/|A|DE|DA|DO|DOS|DAS|E|NO|NA|EM)\b/ig
// Remove o sufixo societário (S.A, LTDA, EIRELI, ME, EPP) e o que vier depois.
const tiraSufixo = e => e.replace(/\s+(S[./]?\s?A\.?|LTDA\.?|EIRELI|EPP|ME)\b.*$/i, '').replace(/\s+/g, ' ').trim()
// Tira o rabicho de REFERÊNCIA/competência e o "CONF." do fim do nome (ex.: "FULANO REF 92026",
// "FULANO CONF. NF") — senão o MESMO fornecedor mudaria de nome a cada mês e não agruparia.
const tiraRefConf = e => { const s = String(e || '').replace(/\s+(?:REF|CONF)\.?\b.*$/i, '').trim(); return s.length >= 3 ? s : String(e || '').trim() }

// ---- Unificação de nomes parecidos (mesmo cliente/fornecedor escrito de formas diferentes) ----
// Palavras genéricas de razão social / rubrica: não distinguem uma empresa de outra, então são
// ignoradas na comparação (senão "...DE FORCA E LUZ" casaria empresas distintas). Fonte ÚNICA
// em `src/lib/genericas.js`, compartilhada com aberturaArrasto.js — antes eram duas listas que
// divergiram e a tela fundia fornecedores diferentes por rubrica comum.
// Memoizador por string: as funções de nome (normNome/nucleoNome/tokensNome/descritoresNome)
// são puras e chamadas MUITAS vezes (o agrupamento é O(n²)); em contas grandes (ex.: clientes
// da Metroform, ~1300 nomes) recalcular o normalize+regex a cada comparação travava a tela.
// Cachear por string transforma isso em lookup. Limite de tamanho evita crescer sem parar.
const _memo1 = fn => { const c = new Map(); return x => { const k = String(x ?? ''); const h = c.get(k); if (h !== undefined) return h; const v = fn(k); if (c.size < 60000) c.set(k, v); return v } }
const normNome = _memo1(s => String(s || '').toUpperCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^A-Z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim())
// NÚCLEO do nome (p/ AUTO-UNIR idênticos): tira CNPJ/CPF/código no INÍCIO e o sufixo jurídico
// (LTDA/EIRELI/EPP/ME/MEI/SA) no FIM. Assim "DVP CONSULTORIA EMPRESARIAL" ≡ "…LTDA" e
// "61.111.913 TIAGO SANTOS COSTA" ≡ "TIAGO SANTOS COSTA" caem no MESMO bloco sozinhos.
const SUFIXO_JUR = /\b(?:LTDA|EIRELI|EPP|MEI|ME|S\s?A)\b/g
const nucleoNome = _memo1(nome => normNome(nome).replace(/^(?:\d[\d ]*)/, '').replace(SUFIXO_JUR, ' ').replace(/\s+/g, ' ').trim())
// Palavras de LIGAÇÃO e SUFIXO jurídico — não descrevem a atividade, ignoradas ao comparar
// descritores. (O sufixo já sai do núcleo; aqui é só para não contarem como "descritor".)
const CONECTORES_DESC = new Set(['DO', 'DA', 'DE', 'DOS', 'DAS', 'E', 'EM', 'LTDA', 'EIRELI', 'EPP', 'MEI', 'ME', 'SA'])
// "Descritores" de um nome = as palavras GENÉRICAS de atividade (CONTABILIDADE, SERVICOS,
// ADMINISTRATIVOS, COMERCIO…), fora ligações e sufixo jurídico. Servem para diferenciar
// fornecedores da MESMA família de nome (mesmo token distintivo) mas ramos distintos.
const descritoresNome = _memo1(nome => new Set(normNome(nome).split(' ').filter(w => w.length >= 3 && GENERICAS.has(w) && !CONECTORES_DESC.has(w))))
// Dois nomes CONFLITAM quando CADA lado tem um descritor que o outro não tem — ex.:
// "ATTENTIVE CONTABILIDADE" (CONTABILIDADE) × "ATTENTIVE SERVICOS ADMINISTRATIVOS"
// (ADMINISTRATIVOS): mesma "família" ATTENTIVE, mas ramos diferentes → fornecedores DIFERENTES.
// Se um lado não tem descritor (ex.: só "LENON" × "LENON COMERCIO LTDA"), NÃO conflita —
// é o mesmo, só que um veio mais curto. Assim o vínculo/união não "arrasta" outro bloco só
// porque compartilha UMA palavra do nome (regra do usuário: junta só o que foi linkado).
const descritoresConflitam = (nomeA, nomeB) => {
  const da = descritoresNome(nomeA), db = descritoresNome(nomeB)
  if (!da.size || !db.size) return false
  return [...da].some(w => !db.has(w)) && [...db].some(w => !da.has(w))
}
// Mesmo fornecedor? por token distintivo (mesmoCliente) OU pelo NÚCLEO idêntico (>=3 chars).
// O caminho por token só une se os DESCRITORES não conflitarem (senão "ATTENTIVE CONTABILIDADE"
// puxaria "ATTENTIVE SERVICOS ADMINISTRATIVOS" só pela palavra ATTENTIVE em comum).
const mesmoFornecedor = (nomeA, tkA, nomeB, tkB) => {
  // DOCUMENTO (CNPJ/CPF) só AGREGA, nunca separa (regra do usuário): no histórico do Domínio o
  // TÍTULO traz o CNPJ, mas o PAGAMENTO vem SEM CNPJ no nome — então documento igual = MESMO
  // fornecedor (junta, mesmo com o nome escrito diferente); documento diferente/ausente NÃO separa,
  // cai na regra do NOME abaixo (o pagamento sem CNPJ junta com o título pelo nome).
  const da = docId(nomeA), db = docId(nomeB)
  if (da && db && da === db) return true
  if (mesmoCliente(tkA, tkB) && !descritoresConflitam(nomeA, nomeB)) return true
  const na = nucleoNome(nomeA)
  return !!na && na.length >= 3 && na === nucleoNome(nomeB)
}
// Tokens distintivos de um nome (>=3 letras, sem genéricas). Se não sobrar nenhum "forte",
// usa os tokens NÃO genéricos mesmo CURTOS (iniciais como "C K", "A S", "RC") — que
// distinguem melhor do que cair em TODOS (com as palavras genéricas juntas, que encadeiam
// empresas diferentes). Só se nem isso sobrar é que usa todos.
const tokensNome = _memo1(nome => {
  const todos = normNome(nome).split(' ').filter(Boolean)
  const dist = todos.filter(t => t.length >= 3 && !GENERICAS.has(t))
  if (dist.length) return dist
  const naoGen = todos.filter(t => !GENERICAS.has(t))
  return naoGen.length ? naoGen : todos
})
// Nome do fornecedor/cliente que vem DEPOIS de um trecho no histórico. Ex.: trecho "OBTIDOS"
// em "VALOR REF. RCTO. DESCONTOS OBTIDOS LPS COMPANY LTDA CF. NF. N 184870" → "LPS COMPANY LTDA".
// Corta o sufixo de nota (CF/NF/NOTA/RPS/N nnn) e números soltos. Devolve '' se não achar/curto.
function nomeAposTrecho(historico, trecho) {
  const h = String(historico || '')
  if (!trecho) return ''
  const re = new RegExp(String(trecho).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i')
  const m = re.exec(h)
  if (!m) return ''
  let resto = h.slice(m.index + m[0].length)
  resto = resto.split(/\s+(?:CF|NF|NOTA|RPS)\b/i)[0]         // corta no marcador de documento
  // Corta a CLASSIFICAÇÃO que vem depois do nome com travessão (" - SALÁRIOS E ENCARGOS",
  // " - CONTABILIDADE", " - INFRAESTRUTURA…"): o fornecedor é o 1º pedaço. Aceita qualquer traço.
  resto = resto.split(/\s[-–—−]\s/)[0]
  resto = resto.replace(/\bN[ºo°.]*\s*\d[\d.\/-]*/gi, ' ')   // "N 184870"
  resto = resto.replace(/\b\d[\d.\/-]*\b/g, ' ')             // números soltos
  resto = resto.replace(/\s+/g, ' ').replace(/^[\s.,\-\/]+|[\s.,\-\/]+$/g, '').trim()
  return resto.length >= 3 ? resto : ''
}
// Modo de uma regra de identificação a partir do exemplo (histórico + nome digitado):
//  'apos' → o nome está DEPOIS do trecho (o trecho é um prefixo; cada linha tem seu fornecedor).
//  'fixo' → o trecho identifica ESTE fornecedor (ex.: gateway "…DELL" → sempre DELL).
function modoRegraIdent(historico, trecho, nome) {
  const H = normNome(historico), P = normNome(trecho), N = normNome(nome)
  if (!P || !N) return 'fixo'
  const iP = H.indexOf(P)
  return (iP >= 0 && H.indexOf(N, iP + P.length) >= 0) ? 'apos' : 'fixo'
}
// Dois nomes são o mesmo cliente se um conjunto de tokens é subconjunto do outro,
// ou a interseção cobre a maioria do menor e há um token forte (>=4 letras) em comum.
function mesmoCliente(a, b) {
  const inter = a.filter(t => b.includes(t))
  if (!inter.length) return false
  const menor = Math.min(a.length, b.length)
  // Conjuntos de tokens IDÊNTICOS → mesmo cliente (ex.: duas linhas "BRIT CONTABILIDADE").
  if (a.length === b.length && inter.length === menor) return true
  // Um dos nomes tem UM só token distintivo, contido no outro (subconjunto): só é o mesmo
  // cliente se esse token for FORTE (>=5 letras). Senão "NOVA" uniria "NOVA CONTABILIDADE"
  // com "NOVA ALIANCA" (empresas diferentes que só compartilham a palavra comum "NOVA").
  if (menor === 1) return inter.length === 1 && inter[0].length >= 5
  if (inter.length === menor) return true
  return inter.length / menor >= 0.6 && inter.some(t => t.length >= 4)
}
// "Recorte" da correção: quando o nome novo é um pedaço do nome antigo, devolve o que foi
// tirado no começo (prefixo) e/ou no fim (sufixo) — ex.: antigo "RECEITA DE SERVICOS –
// MONTAGEM TRS 03 SPE", novo "TRS 03 SPE" → { prefixo: "RECEITA DE SERVICOS – MONTAGEM ", sufixo: "" }.
// Serve para sugerir o MESMO corte em outros nomes que tenham o mesmo prefixo/sufixo.
function recorteDe(old, neu) {
  if (!old || !neu) return null
  const strip = s => String(s).toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '')
  const o = String(old).trim(), n = String(neu).trim()
  if (n.length < 3) return null
  // Compara SEM acento (o razão vem sem acento, ex.: "INCORPORACOES", e o usuário digita
  // "Incorporações"). O prefixo/sufixo recortado costuma ser sem acento, então os índices batem.
  const nS = strip(n)
  const idx = strip(o).indexOf(nS)
  if (idx < 0) return null
  const prefixo = o.slice(0, idx), sufixo = o.slice(idx + nS.length)
  if (prefixo.length < 4 && sufixo.length < 4) return null // recorte pequeno demais p/ ser padrão
  return { prefixo, sufixo }
}

function lerHistorico(h) {
  const s = String(h || '').trim()
  // NF pela regra ÚNICA (ignora competência "07/2026", CNPJ/CPF e ACUM.). `nfm` fica só para
  // recortar o marcador do NOME abaixo (não é mais a fonte do número da nota).
  const nfm = s.match(/\bNF\.?\s*(?:N[ºo°.]*\s*)?(\d{1,9})/i) || s.match(/\bNOTA\s*(?:FISCAL)?\s*N?[ºo°.]*\s*(\d{1,9})/i) || s.match(/\bN[ºo°]\.?\s*(\d{1,9})/i)
  const nf = extrairNfHistorico(s)

  // O nome do cliente/fornecedor vem antes do bloco fiscal (CF./NF/NOTA/RPS).
  const corpo = s.split(/\s(?:CF\b|NF\b|NOTA\s+FISCAL|RPS\b)/i)[0].trim()
  let entidade = '', ident = false
  const mRec = corpo.match(/\b(?:RECEBIMENTO|RECEBTO|RCTO|PAGAMENTO|PAGTO)\.?\s+(?:A\s+|DE\s+|AO\s+)?(.+)$/i)
  // Fiscal integrado (SAÍDAS/serviços): "<natureza> — CUMULATIVO ACUM. N — <CLIENTE> CF. NF. Nº".
  // O CLIENTE vem DEPOIS do "ACUM. N —"; pega o que vem após o ÚLTIMO acumulador. Aceita
  // qualquer traço (hífen, en-dash –, em-dash —, sinal −). Sem isso o prefixo comum ("SERV.
  // PREST. PROPAGANDA – CUMULATIVO ACUM. 27 –") ficava no nome e fundia clientes diferentes.
  const mAcum = corpo.match(/\bACUM(?:ULADOR)?\.?\s*\d+[\s|\-–—−]+(.+)$/i)
  // "VALOR REF. <TIPO DE CONTA> NF <num> <CLIENTE>": o cliente real vem DEPOIS do número da nota
  // quando o texto antes da NF é só o tipo de conta (adiantamento de cliente/fornecedor etc.).
  const corpoSoTipoConta = /^(?:VALOR\s+REF(?:ERENTE)?\.?\s*(?:A\s+)?)?(?:ADIANTAMENTOS?\s+(?:DE\s+|A\s+|AO\s+|AOS\s+)?(?:FORNECEDOR(?:ES)?|CLIENTE(?:S)?)|DUPLICATAS?(?:\s+A\s+(?:PAGAR|RECEBER))?|CLIENTE(?:S)?|FORNECEDOR(?:ES)?)\s*$/i.test(corpo)
  const mPosNf = s.match(/\bNF\.?\s*(?:N[ºo°.]*\s*)?\d{1,9}[\s.\-–—]+(.+)$/i)
  const posNfNome = mPosNf ? mPosNf[1].trim() : ''
  const posNfOk = posNfNome.replace(/[^A-Za-zÀ-ÿ]/g, '').length >= 3 && !/^(?:RECLASSIFICA|ESTORNO|JUROS|MULTA|DESCONTO|TRANSFER|APLICA|RESGATE|BAIXA|ENCERRAMENTO|APURA)/i.test(posNfNome)
  // Sem NOME antes da NF: o Conta Azul manda o cliente DEPOIS do número ("VALOR REF. NF NF 339 -
  // UNIDAS LOCADORA S.A."); como o corpo é cortado no primeiro " NF", sobra só "VALOR REF." (sem
  // nome). Nesse caso o cliente real vem no mPosNf, igual ao caso de "tipo de conta".
  const semNomeAntesNf = corpo.replace(/^\s*VALOR\s+REF(?:ERENTE)?\.?\s*(?:A\s+)?/i, '').replace(/[^A-Za-zÀ-ÿ]/g, ' ').trim().length < 3
  if ((corpoSoTipoConta || semNomeAntesNf) && posNfOk) {
    entidade = tiraSufixo(limparNomeEntidade(posNfNome)); ident = true
  } else if (mRec) {
    // "VALOR REF. RECEBIMENTO <NOME> NF ..." (tira também o prefixo "ADIANTAMENTO DE FORNECEDOR/CLIENTE").
    entidade = tiraSufixo(limparNomeEntidade(mRec[1].trim())); ident = true
  } else if (mAcum && mAcum[1].trim().length >= 3) {
    entidade = tiraSufixo(limparNomeEntidade(mAcum[1].trim())); ident = true
  } else if (/^\s*ADIANTAMENTOS?\s+(?:DE\s+|A\s+|AO\s+|AOS\s+)?(?:FORNECEDOR(?:ES)?|CLIENTE(?:S)?)\b/i.test(corpo)) {
    // "ADIANTAMENTO DE FORNECEDOR <NOME> 003881" → tira o prefixo do tipo de conta e o código.
    entidade = tiraSufixo(limparNomeEntidade(corpo)); ident = true
  } else if (/\s[-–—−]\s/.test(corpo)) {
    // "... - ACUM. N - <NOME> CF. NF. ..." → último segmento entre travessões (qualquer traço)
    entidade = tiraSufixo(limparNomeEntidade(corpo.split(/\s[-–—−]\s/).map(x => x.trim()).filter(Boolean).slice(-1)[0])); ident = true
  } else if (corpo.includes('|')) {
    // Domínio separa a natureza do fornecedor/cliente com "|" (ex.: "VALOR REF. ENERGIA ELÉTRICA /
    // ÁGUA | ELETROPAULO METROPOLITANA …"). O nome é o que vem DEPOIS do último "|".
    const seg = tiraRefConf(corpo.split('|').map(x => x.trim()).filter(Boolean).pop() || '')
    if (seg.length >= 3) { entidade = tiraSufixo(limparNomeEntidade(seg)); ident = true }
  } else if (/^\s*VALOR\s+REF(?:ERENTE)?\b/i.test(corpo)) {
    // "VALOR REF. <nome>" (sem traço/pipe) — o nome vem logo depois do "VALOR REF(ERENTE)?". Só NÃO
    // identifica quando o que vem é uma OPERAÇÃO pura (reclassificação, estorno, juros/multa, etc.).
    const seg = tiraRefConf(corpo.replace(/^\s*VALOR\s+REF(?:ERENTE)?\.?\s*(?:A\s+)?/i, '').trim())
    if (seg.length >= 3 && !/^(?:RECLASSIFICA|ESTORNO|JUROS|MULTA|DESCONTO|TRANSFER|APLICA|RESGATE|BAIXA|ENCERRAMENTO|APURA)/i.test(seg)) {
      entidade = tiraSufixo(limparNomeEntidade(seg)); ident = true
    }
  }
  // Fallback: heurística antiga de remoção de ruído (leitura incerta).
  if (!entidade || entidade.length < 3) {
    entidade = s.replace(nfm ? nfm[0] : '', ' ').replace(/\b\d+\b/g, ' ').replace(RUIDO, ' ').replace(/[.\-/]+/g, ' ').replace(/\s+/g, ' ').trim()
    ident = false
  }
  // Confiança: alta = nome confiável + NF; média = nome confiável sem NF; baixa = leitura incerta.
  let conf = 'baixa'
  if (ident && entidade.length >= 4 && nf) conf = 'alta'
  else if (ident && entidade.length >= 4) conf = 'media'
  return { nf, entidade: entidade || '', ident, conf }
}

// Tira zeros à esquerda da NF para EXIBIR/COMPARAR (mantém a letra de parcela): "004011" → "4011".
// A NF lida já vem sem zeros (extrairNfHistorico); isto cobre a NF digitada à mão e a herdada.
const semZerosNf = n => String(n ?? '').replace(/^0+(?=\d)/, '')

// Aplica um ajuste de leitura (correção manual de NF/nome/histórico) sobre o lançamento.
function aplicarAjuste(l, aj) {
  let historico = l.historico
  let leitura = lerHistorico(historico)
  if (aj) {
    if (aj.historico) { historico = aj.historico; leitura = lerHistorico(historico) }
    if (aj.nf) leitura = { ...leitura, nf: semZerosNf(String(aj.nf).trim()) }
    if (aj.entidade) leitura = { ...leitura, entidade: String(aj.entidade).trim(), ident: true }
    const ent = (leitura.entidade || '')
    leitura = { ...leitura, ajustado: true, conf: (leitura.ident && ent.length >= 4 && leitura.nf) ? 'alta' : (leitura.ident && ent.length >= 4) ? 'media' : leitura.conf }
  }
  return { ...l, historico, leitura }
}

function tipoConta(nome) {
  const n = (nome || '').toLowerCase()
  if (/(icms|pis|cofins|iss|imposto|tribut|darf|das\b)/.test(n)) return 'Imposto'
  if (/(cliente|duplicata|receber|fornecedor|pagar|estoque|mercadoria)/.test(n)) return 'Composição'
  return 'Saldo'
}

// Agrupa lançamentos por cliente/fornecedor (unificando nomes parecidos) → blocos p/ relatório.
// Ordena lançamentos por DATA (mais antiga → mais nova) — facilita a conciliação. Datas
// inválidas / 'abertura' (saldo inicial sem dia) vão primeiro. Ordenação ESTÁVEL: empates
// (mesma data) mantêm a ordem de entrada (título antes do pagamento, etc.).
const dataOrdConc = l => { const d = String(l?.data || ''); return /^\d{4}-\d{2}-\d{2}/.test(d) ? d.slice(0, 10) : '0000-00-00' }
// Data no padrão brasileiro com pontos: "2026-01-26" → "26.01.2026". Datas não-ISO
// (ex.: 'abertura', ou já formatada) passam sem alterar.
const fmtDataBR = d => { const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(d || '')); return m ? `${m[3]}.${m[2]}.${m[1]}` : String(d || '') }
const ordenarPorData = arr => arr.slice().sort((a, b) => { const da = dataOrdConc(a), db = dataOrdConc(b); return da < db ? -1 : da > db ? 1 : 0 })

function agruparPorCliente(lancs) {
  // Título e pagamento com a MESMA NF específica (>=5 díg.) são o mesmo fornecedor, mesmo
  // com o nome lido diferente (ex.: "RSM ... AUDITORIA" no título e "RSM ... AUDITORES
  // INDEPENDENTES" no pagamento). Junta os dois no MESMO bloco — assim o subtotal do
  // fornecedor bate (débito e crédito juntos) no "Conciliados".
  const canonPorNF = {}
  const porNF = {}
  for (const l of lancs) { const nf = nfKey(l.leitura?.nf); if (nf && nf.length >= 5 && l.leitura?.ident && String(l.leitura.entidade || '').trim()) (porNF[nf] = porNF[nf] || []).push(l.leitura.entidade.trim()) }
  // Rótulo por NF (>=5 díg.): o nome mais curto/limpo. SÓ vale quando TODOS os nomes identificados
  // daquela NF são o MESMO cliente (mesmos tokens) — aí uma linha da mesma NF que veio sem
  // identificar (ex.: a linha de TÍTULO "VALOR REF. BRW... NF 125110", sem "PAGAMENTO") herda o
  // cliente. Se a NF tem clientes DIFERENTES, é número GENÉRICO/compartilhado (ex.: "062026",
  // "00000002" — usados por vários) e NÃO pode juntar: senão funde entidades distintas no mesmo
  // bloco (MARCELA no bloco do MARCELO; dezenas de nomes no "CONDOMÍNIO DUMAS").
  for (const nf in porNF) {
    const ns = [...new Set(porNF[nf])]
    const tks = ns.map(n => tokensNome(n))
    if (tks.every(t => mesmoCliente(t, tks[0]))) canonPorNF[nf] = ns.slice().sort((a, b) => a.length - b.length)[0]
  }
  const nomeCanon = l => {
    const nf = nfKey(l.leitura?.nf)
    if (nf && canonPorNF[nf]) return canonPorNF[nf]
    return l.leitura?.ident && l.leitura.entidade ? l.leitura.entidade : '(não identificado)'
  }
  const grupos = {}, nomes = []
  for (const l of lancs) {
    const k = nomeCanon(l)
    if (!grupos[k]) { grupos[k] = []; nomes.push(k) }
    grupos[k].push(l)
  }
  const idents = nomes.filter(k => k !== '(não identificado)')
  const tk = Object.fromEntries(idents.map(k => [k, tokensNome(k)]))
  // Mesma otimização do agrupamento em aberto: indexa por token distintivo/núcleo e só compara
  // com os candidatos que compartilham algo (mesmoFornecedor exige) — evita o O(n²) em contas
  // grandes. Candidatos em ordem de criação para casar no MESMO cluster que a busca linear.
  const clusters = []
  const idxTok = new Map(), idxNuc = new Map()
  const indexar = (ci, k) => {
    for (const t of tk[k]) { let s = idxTok.get(t); if (!s) { s = new Set(); idxTok.set(t, s) } s.add(ci) }
    const nuc = nucleoNome(k); if (nuc.length >= 3 && !idxNuc.has(nuc)) idxNuc.set(nuc, ci)
  }
  for (const k of idents) {
    const cand = new Set()
    for (const t of tk[k]) { const s = idxTok.get(t); if (s) for (const ci of s) cand.add(ci) }
    const nuc = nucleoNome(k); if (nuc.length >= 3) { const ci = idxNuc.get(nuc); if (ci != null) cand.add(ci) }
    let alvoIdx = -1
    for (const ci of [...cand].sort((a, b) => a - b)) {
      if (clusters[ci].some(m => mesmoFornecedor(k, tk[k], m, tk[m]))) { alvoIdx = ci; break }
    }
    if (alvoIdx >= 0) { clusters[alvoIdx].push(k); indexar(alvoIdx, k) }
    else { const ci = clusters.length; clusters.push([k]); indexar(ci, k) }
  }
  if (grupos['(não identificado)']) clusters.push(['(não identificado)'])
  return clusters.map(membros => {
    const cliente = membros.slice().sort((a, b) => b.length - a.length)[0]
    return { cliente, lancs: ordenarPorData(membros.flatMap(m => grupos[m])) }
  }).sort((a, b) => (a.cliente === '(não identificado)' ? 1 : 0) - (b.cliente === '(não identificado)' ? 1 : 0) || a.cliente.localeCompare(b.cliente, 'pt-BR'))
}

// Composição "por entidade" (cliente/fornecedor + NF): só clientes, fornecedores,
// contas a pagar e adiantamentos. As demais contas mostram só os lançamentos do razão,
// sem extrair nome/NF nem agrupar por entidade.
function ehPorEntidade(nome) {
  const n = baixaTxt(nome)
  return /client|fornecedor|duplicat|adiantament|contas? a pagar|a receber/.test(n)
}

// Conta retificadora (redutora): saldo na natureza invertida é NORMAL — não destacar.
// Padrão Domínio: nome começa com "(-)"; também depreciação/amortização/PCLD/perdas.
function ehRedutora(nome) {
  const n = baixaTxt(nome)
  return /\(\s*-\s*\)|deprecia|amortiza|exaust|pcld|perdas estimad|provis[aã]o para perda|redutora/.test(n) || /^\s*\(?\s*-/.test(String(nome || ''))
}

// Valor que é COMPETÊNCIA (MM/AAAA), não NF: ex.: "062026" = 06/2026, "06/2026", "2026-06".
// A carga de saldo anterior usa a competência como referência do item, e isso vinha sendo lido
// como "NF 062026" — fazendo contas de clientes DIFERENTES casarem por uma "mesma NF" que não
// existe. Aqui detectamos MMAAAA e AAAAMM com mês válido e ano 20xx para IGNORAR como NF.
const ehCompetencia = nf => {
  const d = String(nf ?? '').replace(/\D/g, '')
  if (d.length !== 6) return false
  const mmIni = +d.slice(0, 2), anoFim = +d.slice(2)   // 06 2026
  const anoIni = +d.slice(0, 4), mmFim = +d.slice(4)    // 2026 06
  return (mmIni >= 1 && mmIni <= 12 && anoFim >= 2000 && anoFim <= 2099) ||
         (anoIni >= 2000 && anoIni <= 2099 && mmFim >= 1 && mmFim <= 12)
}
// Chave da NF ignorando zeros à esquerda e não-dígitos: "05602823" e "5602823" casam.
// Um valor que é COMPETÊNCIA (06/2026) NÃO é NF → devolve '' (não agrupa/baixa por ele).
const nfKey = nf => ehCompetencia(nf) ? '' : String(nf ?? '').replace(/\D/g, '').replace(/^0+/, '')

// APRENDER O PADRÃO DA NF POR EXEMPLO: o usuário informa a NF de UM histórico (ex.: em
// "…SPE LTDA 98-2/8" a NF é 98) e a gente descobre ONDE aquele número está para puxar o mesmo
// nos outros lançamentos SEM NF (ex.: "…SPE LTDA 99-3/8" → 99). Retorna uma função (historico → NF)
// ou null se não deu para inferir. O usuário SEMPRE revisa o resultado antes de gravar.
function inferirNFmatcher(historico, nfVal) {
  const H = String(historico || '')
  const V = String(nfVal ?? '').replace(/\D/g, '').replace(/^0+/, '')
  if (!V || !H) return null
  const esc = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  // Acha o número V isolado (sem outro dígito colado) no histórico — casa mesmo com zeros à esquerda.
  const re = new RegExp(`(?<![\\d])0*${esc(V)}(?![\\d])`, 'g')
  const m = re.exec(H)
  if (!m) return null
  const idx = m.index, fim = idx + m[0].length
  const sufBruto = H.slice(fim, fim + 12)
  const preBruto = H.slice(Math.max(0, idx - 14), idx)
  const gen = s => esc(s).replace(/\d+/g, '\\d+')  // generaliza qualquer dígito no contexto
  // 1) Âncora pelo SUFIXO distintivo (contém não-dígito), ex.: "-2/8" → "(\d+)-\d+/\d+".
  const sufTok = (sufBruto.match(/^\S*/) || [''])[0]
  if (sufTok && /\D/.test(sufTok)) {
    try { const r = new RegExp(`(\\d+)${gen(sufTok)}`); return h => { const mm = String(h || '').match(r); return mm ? mm[1].replace(/^0+/, '') || mm[1] : '' } } catch { /* segue */ }
  }
  // 2) Âncora pela PALAVRA anterior, ex.: "SERV 1234" → "SERV\s*(\d+)".
  const preTok = (preBruto.match(/(\S+)\s*$/) || [])[1]
  if (preTok && /\D/.test(preTok)) {
    try { const r = new RegExp(`${gen(preTok)}\\s*(\\d+)`); return h => { const mm = String(h || '').match(r); return mm ? mm[1].replace(/^0+/, '') || mm[1] : '' } } catch { /* segue */ }
  }
  return null
}

// Baixa (conciliação) por NÚMERO DA NOTA + cliente: um débito e um crédito só se
// conciliam (zeram) quando têm a MESMA NF (ignorando zeros à esquerda) e o cliente bate
// (nome aproximado). Valor igual com NF diferente NÃO zera (ex.: faturou NF 3256 e
// recebeu NF 3249 — títulos distintos). Retorna { baixados, aproximadas } onde
// aproximadas são as NFs que só casaram após ignorar zeros (para alertar e confirmar).
function baixadosPorNF(lancs, skipNF = new Set()) {
  const porNF = {}
  for (const l of lancs) { const nf = nfKey(l.leitura?.nf); if (nf && !skipNF.has(nf)) (porNF[nf] = porNF[nf] || []).push(l) }
  const baixados = new Set()
  const aproximadas = []
  // Tenta baixar um conjunto de lançamentos da mesma NF+cliente: precisa de débito e
  // crédito e o líquido tem que zerar.
  const tryBaix = grp => {
    const temD = grp.some(l => Number(l.debito) > 0.005)
    const temC = grp.some(l => Number(l.credito) > 0.005)
    if (!temD || !temC) return
    if (Math.abs(grp.reduce((s, l) => s + (Number(l.debito) || 0) - (Number(l.credito) || 0), 0)) >= 0.005) return
    // Bateu cliente + NF (MESMO número, ignorando zeros à esquerda — "559" = "000559", que é
    // só padding do Domínio, NÃO uma nota diferente) + valor (o par zera): concilia AUTOMÁTICO.
    // NF genuinamente diferente vai para outro bucket (nfKey distinta) e não zera aqui — fica em
    // aberto; e uma baixa com NF sem título do mesmo cliente é sinalizada em "NF não confere".
    for (const l of grp) baixados.add(l)
    const strs = [...new Set(grp.map(l => String(l.leitura?.nf ?? '').trim()).filter(Boolean))]
    if (strs.length > 1) aproximadas.push(strs.join(' = '))
  }
  const nomeDe = l => (l.leitura?.ident && l.leitura.entidade) ? l.leitura.entidade : null
  for (const nf in porNF) {
    const grp = porNF[nf]
    // Clusters de cliente DENTRO desta NF — números pequenos (NF 64) e genéricos ("062026",
    // "00000002") se repetem entre fornecedores diferentes.
    const nomes = [...new Set(grp.map(nomeDe).filter(Boolean))]
    // REGRA (usuário): a baixa automática exige que o FORNECEDOR BATA — não basta a NF.
    // Se NINGUÉM está identificado nesta NF, não dá pra confirmar o fornecedor → NÃO baixa
    // (evita baixar em lote entidades diferentes de um número genérico só porque o batelão
    // fecha em zero — ex.: várias contas na "NF 062026").
    if (!nomes.length) continue
    const clusters = []
    for (const nm of nomes) { const tk = tokensNome(nm); const c = clusters.find(c => mesmoCliente(c.tk, tk)); if (c) c.nomes.push(nm); else clusters.push({ tk, nomes: [nm] }) }
    // Casa cada fornecedor ISOLADAMENTE, e SÓ com as linhas DAQUELE fornecedor (nome bate). Linhas
    // sem fornecedor identificado NÃO entram no automático (o fornecedor não bateu) — ficam em
    // aberto para revisão manual. Fornecedores diferentes com a mesma NF nunca se cruzam.
    for (const c of clusters) tryBaix(grp.filter(l => { const nm = nomeDe(l); return nm && mesmoCliente(tokensNome(nm), c.tk) }))
  }
  return { baixados, aproximadas }
}

// Natureza invertida do SALDO da conta (não redutora):
// 'credor' = conta do Ativo (1) com saldo credor; 'devedor' = Passivo (2) com saldo devedor.
// Contas de DUPLA NATUREZA: podem ficar devedoras OU credoras normalmente, então não se
// alerta natureza invertida (ex.: Ajustes de Exercícios Anteriores, Lucros/Prejuízos
// Acumulados, Resultado do Exercício, Conta Corrente de Sócios). Vale para todos os clientes.
function ehDuplaNatureza(nome) {
  const n = baixaTxt(nome)
  return /ajuste.{0,6}exerc|exerc.{0,8}anterior|lucros?.{0,8}preju|preju[ií]zos?.{0,6}acumulad|lucros?.{0,6}acumulad|resultado.{0,8}(do\s+)?exerc|resultado.{0,6}acumulad|conta.?corrente.{0,14}(s[oó]cio|acionist|cotist)|(s[oó]cio|acionist|cotist).{0,14}conta.?corrente/.test(n)
}
function saldoInvertido(classifRaw, nome, saldoFinal, redutoraCtx) {
  if (redutoraCtx || ehRedutora(nome) || ehDuplaNatureza(nome)) return null
  const d = String(classifRaw || '').replace(/\D/g, '')[0]
  const s = Number(saldoFinal) || 0
  if (d === '1' && s < -0.005) return 'credor'
  if (d === '2' && s > 0.005) return 'devedor'
  return null
}


const baixaTxt = s => String(s ?? '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '')

// Deriva o tipo de tratamento (Composição/Imposto/Saldo) a partir da classificação do plano.
function tipoPorClassif(c) {
  const n = baixaTxt(c)
  if (!n) return ''
  if (/imposto|icms|pis|cofins|tribut/.test(n)) return 'Imposto'
  if (/composi/.test(n)) return 'Composição'
  if (/saldo|banco|simples/.test(n)) return 'Saldo'
  return ''
}

export default function Conciliacao() {
  const { empresaId, empresaNome, competencia, getCompetenciaId } = useAppData()
  const { user } = useAuth()
  const [compId, setCompId] = useState(null)
  const [baseContas, setBaseContas] = useState([]) // contas do balancete (Ativo/Passivo)
  const [planoRed, setPlanoRed] = useState({})     // reduzido → { nome, classif, sintetica } (p/ contas só de lançamento)
  const [planoFull, setPlanoFull] = useState([])   // plano inteiro (p/ achar as sintéticas ancestrais)
  const [planoMask, setPlanoMask] = useState('9.9.9.999.9999') // máscara de classificação do cliente
  const [conf, setConf] = useState({}) // conta -> registro conciliacao_conta
  const [acertos, setAcertos] = useState({}) // conta -> ajuste (soma dos lançamentos de acerto pendentes)
  const [carregando, setCarregando] = useState(true)
  const [sel, setSel] = useState(null) // conta selecionada (detalhe)
  const [filtroFarol, setFiltroFarol] = useState('todos') // 'todos' | 'red' | 'yellow' | 'green'
  const [saldoIni, setSaldoIni] = useState({ periodo: '', fechada: false }) // trava do saldo inicial (abertura)
  const [configContas, setConfigContas] = useState({ porComp: {} }) // tipo de cada conta (entidade/composicao/saldo), por mês com herança
  const [compFechado, setCompFechado] = useState(false) // o mês exibido está FECHADO? (trava o seletor de tipo)
  const [menuTipo, setMenuTipo] = useState(null) // conta cujo menu de tipo está aberto
  const [contasForaPlano, setContasForaPlano] = useState([]) // contas do balancete que não estão no plano

  // Competência de abertura do cliente + se está fechada (para o atalho de excluir saldo inicial).
  useEffect(() => {
    let ativo = true
    if (!empresaId) { setSaldoIni({ periodo: '', fechada: false }); return }
    supabase.from('clientes').select('competencia_inicio').eq('id', empresaId).maybeSingle()
      .then(async ({ data }) => { const per = data?.competencia_inicio || ''; const ab = await aberturaComp(empresaId, per); if (ativo) setSaldoIni({ periodo: per, fechada: !!ab.fechada }) })
    return () => { ativo = false }
  }, [empresaId])

  async function excluirSaldoIni() {
    if (saldoIni.fechada) { alert('A competência de abertura está FECHADA. Reabra-a para mexer no saldo inicial.'); return }
    if (!window.confirm('Excluir TODO o saldo inicial (carga inicial) deste cliente? Você poderá subir os arquivos de novo em Base de Informações.')) return
    try { const n = await excluirSaldoInicialTudo(empresaId, saldoIni.periodo, user?.email); alert(`Saldo inicial excluído (${n} registro(s)).`); recarregar() }
    catch (e) { alert(e.message) }
  }
  // Clicar em "Conciliação" no menu (mesma rota) volta para a lista, mesmo estando
  // no detalhe de uma conta — cada navegação gera uma location.key nova.
  const location = useLocation()
  useEffect(() => { setSel(null) }, [location.key])

  async function carregarConf(cid) {
    const { data } = await supabase.from('conciliacao_conta').select('*').eq('competencia_id', cid)
    const m = {}; for (const r of (data || [])) m[r.conta] = r
    setConf(m)
  }

  // Correções pendentes (tabela lançamentos) alteram o saldo da conta antes mesmo
  // de irem para o Domínio. Somamos aqui para o saldo "efetivo" reconferir com o extrato.
  async function carregarAcertos(cid) {
    const { data } = await supabase.from('lancamentos').select('conta_debito, conta_credito, valor').eq('competencia_id', cid)
    const m = {}
    const add = (c, campo, v) => { if (!c) return; m[c] = m[c] || { deb: 0, cred: 0 }; m[c][campo] += v }
    for (const l of (data || [])) {
      const v = Number(l.valor) || 0
      add(l.conta_debito, 'deb', v)
      add(l.conta_credito, 'cred', v)
    }
    setAcertos(m)
  }
  const recarregar = () => { if (compId) { carregarConf(compId); carregarAcertos(compId) } }
  const ajNet = c => { const a = acertos[c.conta]; return a ? a.deb - a.cred : 0 } // efeito no saldo (D-C)
  const saldoEf = c => (Number(c.saldo_final) || 0) + ajNet(c)

  useEffect(() => {
    setSel(null); setBaseContas([]); setCompId(null); setConf({}); setPlanoRed({}); setPlanoFull([])
    if (!empresaId) { setCarregando(false); return }
    setCarregando(true)
    const [mes, ano] = competencia.split('/').map(Number)
    supabase.from('competencias').select('id, status').eq('cliente_id', empresaId).eq('ano', ano).eq('mes', mes).maybeSingle()
      .then(async ({ data: comp }) => {
        if (!comp) { setCarregando(false); return }
        setCompId(comp.id)
        setCompFechado(String(comp.status || '').toLowerCase() === 'fechado')
        lerConfigContas(empresaId).then(setConfigContas).catch(() => {})
        const { linhas } = await montarBalancete(empresaId, comp.id)
        // Conciliação trata só Ativo (1) e Passivo (2). Receita/Custos/Despesa vão no Comparativo.
        // A Conciliação SEGUE O PLANO: contas que vieram no balancete mas NÃO estão no plano têm
        // classificação provisória (pelo próprio código) — não entram na lista de Ativo/Passivo
        // (senão um custo fora do plano se disfarçaria de conta do Ativo). Ficam num AVISO para você
        // incluí-las no plano. (Não agregam em nenhuma sintética, então não desequilibram nada.)
        const ehPatrim = l => { const d = String(l.classifRaw || l.classif).trim()[0]; return d === '1' || d === '2' }
        const folhas = linhas.filter(l => !l.sintetica)
        const fora = folhas.filter(l => l.foraDoPlano)
        // SEGURANÇA (nunca "sumir tudo"): só ESCONDE as contas fora do plano quando elas são uma
        // MINORIA clara (< 40% das analíticas). Se MUITAS caírem fora, é problema de CASAMENTO do
        // plano (plano desatualizado/diferente do balancete), não contas estranhas de verdade —
        // nesse caso NÃO esconde nada (mostra tudo, como antes) para não ocultar o cliente inteiro.
        const matchingRuim = folhas.length > 0 && fora.length > folhas.length * 0.4
        setContasForaPlano(matchingRuim ? [] : fora.map(l => ({ conta: l.reduzido, nome: l.nome, saldo: l.saldo_final })))
        const ap = linhas.filter(l => (matchingRuim || !l.foraDoPlano) && ehPatrim(l))
        setBaseContas(ap.map(l => ({ ...l, conta: l.reduzido })))
        // Índice do plano (reduzido → nome/classif) p/ mostrar contas que só têm
        // lançamento manual/correção e não vieram no balancete importado.
        const { data: pc } = await supabase.from('cargas_cadastro').select('dados')
          .eq('cliente_id', empresaId).eq('tipo', 'plano').order('created_at', { ascending: false }).limit(1).maybeSingle()
        const parsed = parsePlano(pc?.dados)
        const idx = {}
        for (const p of parsed) { if (p.reduzido) idx[String(p.reduzido)] = { nome: p.nome, classif: p.classif, sintetica: !!p.sintetica } }
        setPlanoRed(idx)
        setPlanoFull(parsed)
        setPlanoMask(parsed.find(p => p.mascara)?.mascara || '9.9.9.999.9999')
        await carregarConf(comp.id)
        await carregarAcertos(comp.id)
        setCarregando(false)
      })
  }, [empresaId, competencia])

  // Config EFETIVA do mês exibido (funde os meses <= competencia, com herança pra frente).
  const cfgMerged = useMemo(() => configEfetiva(configContas, competencia), [configContas, competencia])
  // Tipo EFETIVO (3 valores: entidade/composicao/saldo). Prioridade: config manual (nova) >
  // override legado por mês (conciliacao_conta.tipo: saldo/composicao) > automático.
  const tipoEf = c => {
    const ov = cfgMerged[String(c.conta)]
    if (ov === 'entidade' || ov === 'composicao' || ov === 'saldo') return ov
    const old = conf[c.conta]?.tipo
    if (old === 'saldo') return 'saldo'
    if (old === 'composicao') return ehPorEntidade(c.nome) ? 'entidade' : 'composicao'
    return tipoAutomatico(c.classifRaw, c.nome)
  }
  // A conta tem config MANUAL (entidade/composicao/saldo)? → o detalhe usa esse tipo; senão o detalhe
  // decide "por nome" como antes (automático/botão). null = sem config manual.
  const entidadeConfDe = c => {
    const ov = cfgMerged[String(c.conta)]
    if (ov === 'entidade') return true
    if (ov === 'composicao' || ov === 'saldo') return false
    return null
  }
  // Define o tipo da conta (a partir deste mês): grava e recarrega a config. Bloqueado em mês fechado.
  async function definirTipo(contaCod, tipo) {
    setMenuTipo(null)
    if (compFechado) { alert('Mês FECHADO — reabra o fechamento para mudar o tipo da conta.'); return }
    try { const novo = await salvarConfigConta(empresaId, competencia, contaCod, tipo, user?.email); setConfigContas(novo) }
    catch { alert('Não consegui salvar o tipo da conta. Tente de novo.') }
  }

  // Régua única (todas as contas começam vermelhas):
  // - Verde:   documento suporte importado que bate com o saldo.
  // - Amarelo: confirmada ("está certo") e com justificativa da falta de documento.
  // - Vermelho: nada disso (padrão).
  function statusConta(c) {
    const reg = conf[c.conta]
    if (!reg) return theme.red
    const docBate = reg.documento_path && reg.saldo_documento != null &&
      Math.abs(difConciliacao(saldoEf(c), reg.saldo_documento)) < 0.05 // natureza da conta (D/C)
    if (docBate) return theme.green
    if (reg.conciliada && reg.justificativa) return theme.yellow
    return theme.red
  }

  // Contas que só têm LANÇAMENTO (manual/correção) e não vieram no balancete importado
  // (ex.: "a distribuir" de um sócio recém-criada). Entram na lista como analíticas com
  // saldo de balancete zero — o acerto do lançamento vira o saldo efetivo. Só Ativo/Passivo.
  const dig = s => String(s || '').replace(/\D/g, '')
  const mk = x => applyMask(dig(x), planoMask) // classificação com pontos (padrão das demais contas)
  const baseSet = new Set(baseContas.map(c => String(c.reduzido)))
  const baseClassif = new Set(baseContas.map(c => dig(c.classifRaw || c.classif)))
  // Analíticas que só têm lançamento (não vieram no balancete) — Ativo/Passivo.
  const analiticasExtra = Object.keys(acertos)
    .filter(cod => !baseSet.has(String(cod)) && planoRed[String(cod)] && !planoRed[String(cod)].sintetica && ['1', '2'].includes(dig(planoRed[String(cod)].classif)[0]))
    .map(cod => {
      const p = planoRed[String(cod)]; const raw = dig(p.classif)
      // Débito/Crédito/Saldo destas contas (que só têm lançamento) JÁ são somados na exibição
      // por ajDebOf/ajCredOf/ajTotal (que vêm de `acertos`). Por isso a base fica ZERADA em
      // débito/crédito/saldo — senão o movimento entrava duas vezes (a coluna somava a base +
      // o ajuste do MESMO lançamento, dobrando o crédito). Ex.: crédito de 39.417,66 aparecia
      // como 78.835,32. O saldo já vinha certo (usa o ajuste uma vez), o que expunha a dobra.
      return { reduzido: String(cod), conta: String(cod), classif: mk(p.classif), classifRaw: raw, nome: p.nome || '', sintetica: false, folha: true, saldo_final: 0, saldo_inicial: 0, debito: 0, credito: 0 }
    })
  // Sintéticas ANCESTRAIS dessas analíticas que ainda não estão na lista — para amarrar a
  // analítica à(s) sintética(s) no painel, igual às demais contas. Saldo vem da soma das
  // analíticas (ajSintMap, por prefixo de classificação); Débito/Crédito somam as filhas.
  const sintMap = {}
  for (const a of analiticasExtra) {
    for (const p of planoFull) {
      if (!p.sintetica) continue
      const sr = dig(p.classif)
      if (!sr || sr === a.classifRaw || !a.classifRaw.startsWith(sr) || baseClassif.has(sr) || sintMap[sr]) continue
      sintMap[sr] = { reduzido: p.reduzido ? String(p.reduzido) : '', conta: String(p.reduzido || `sint_${sr}`), classif: mk(p.classif), classifRaw: sr, nome: p.nome || '', sintetica: true, folha: false, saldo_final: 0, saldo_inicial: 0, debito: 0, credito: 0 }
    }
  }
  for (const a of analiticasExtra) for (const sr in sintMap) if (a.classifRaw.startsWith(sr)) { sintMap[sr].debito += a.debito; sintMap[sr].credito += a.credito }
  const extras = [...analiticasExtra, ...Object.values(sintMap)]
  // Ordena TODAS as contas pela classificação (dígitos) — assim as contas criadas por
  // lançamento (ex.: "a distribuir" de um sócio) entram na posição certa, não no fim.
  // A comparação por string dos dígitos preserva a hierarquia (sintética = prefixo → antes).
  const chaveClassif = c => String(c.classifRaw || c.classif || '').replace(/\D/g, '')
  const contas = (extras.length ? [...baseContas, ...extras] : [...baseContas])
    .sort((a, b) => { const ka = chaveClassif(a), kb = chaveClassif(b); return ka < kb ? -1 : ka > kb ? 1 : 0 })
  // Redutora por herança da sintética: se a SINTÉTICA-mãe é redutora (ex.: "(–) Depreciações
  // Acumuladas"), a analítica também é — então saldo na natureza invertida é NORMAL nela.
  const prefixosRedutores = contas.filter(c => c.sintetica && ehRedutora(c.nome)).map(chaveClassif).filter(Boolean)
  const herdaRedutora = c => { const cr = chaveClassif(c); return !!cr && prefixosRedutores.some(sr => cr.length > sr.length && cr.startsWith(sr)) }

  if (!empresaId) return <Wrapper><Aviso texto="Selecione uma empresa no menu lateral." /></Wrapper>
  if (carregando) return <Wrapper><p style={{ color: theme.sub, fontSize: 13 }}>Carregando…</p></Wrapper>
  if (!compId || contas.length === 0) return <Wrapper><Aviso icon="ti-table-off" texto="Nenhum balancete nesta competência. Importe o razão primeiro." /></Wrapper>

  if (sel) return <Detalhe conta={sel} tipoCta={tipoEf(sel) === 'saldo' ? 'saldo' : 'composicao'} entidadeConf={entidadeConfDe(sel)} reg={conf[sel.conta]} compId={compId} empresaId={empresaId} usuario={user?.email} competencia={competencia} ajuste={acertos[sel.conta] || null} getCompetenciaId={getCompetenciaId} onSalvarConf={recarregar} onMudou={recarregar} onVoltar={() => setSel(null)} />

  // A SINTÉTICA é a soma das ANALÍTICAS: as correções/estornos pendentes ficam nas
  // analíticas (acertos por conta), então acumulamos o ajuste nas sintéticas ancestrais
  // (classificação que é prefixo) para o total refletir os estornos feitos embaixo.
  // Débito E crédito das correções pendentes acumulados nas sintéticas ancestrais (por
  // prefixo de classificação) — para a MOVIMENTAÇÃO (não só o saldo) refletir os estornos.
  const ajSintDC = (() => {
    const map = {}
    const sints = contas.filter(c => c.sintetica)
    for (const a of contas) {
      if (a.sintetica) continue
      const acc = acertos[a.conta]
      if (!acc || (Math.abs(acc.deb) < 0.005 && Math.abs(acc.cred) < 0.005)) continue
      const ar = String(a.classifRaw || a.classif)
      for (const s of sints) {
        const sr = String(s.classifRaw || s.classif)
        if (ar !== sr && ar.startsWith(sr)) { const e = map[sr] || (map[sr] = { deb: 0, cred: 0 }); e.deb += acc.deb; e.cred += acc.cred }
      }
    }
    return map
  })()
  // Débito/crédito pendentes de uma conta (analítica = acertos dela; sintética = soma das filhas).
  const ajDebOf = c => c.sintetica ? (ajSintDC[String(c.classifRaw || c.classif)]?.deb || 0) : (acertos[c.conta]?.deb || 0)
  const ajCredOf = c => c.sintetica ? (ajSintDC[String(c.classifRaw || c.classif)]?.cred || 0) : (acertos[c.conta]?.cred || 0)
  const ajTotal = c => ajDebOf(c) - ajCredOf(c)
  const saldoEfAll = c => (Number(c.saldo_final) || 0) + ajTotal(c)

  // Contadores por farol (só analíticas — as sintéticas não têm status).
  const corFarol = { red: theme.red, yellow: theme.yellow, green: theme.green }
  const cont = { red: 0, yellow: 0, green: 0 }
  for (const c of contas) {
    if (c.sintetica) continue
    const s = statusConta(c)
    if (s === theme.red) cont.red++; else if (s === theme.yellow) cont.yellow++; else if (s === theme.green) cont.green++
  }
  // Lista visível: "todos" mostra tudo (com sintéticas); um farol específico mostra
  // só as analíticas daquele status (foca no que falta corrigir).
  const contasVis = filtroFarol === 'todos'
    ? contas
    : contas.filter(c => !c.sintetica && statusConta(c) === corFarol[filtroFarol])

  const farois = [
    { k: 'todos', cor: null, txt: 'Todos', n: cont.red + cont.yellow + cont.green },
    { k: 'red', cor: theme.red, txt: 'Vermelho', n: cont.red },
    { k: 'yellow', cor: theme.yellow, txt: 'Amarelo', n: cont.yellow },
    { k: 'green', cor: theme.green, txt: 'Verde', n: cont.green },
  ]

  return (
    <Wrapper nome={empresaNome} comp={competencia}>
      <div style={{ display: 'flex', gap: 8, marginBottom: 8, flexWrap: 'wrap' }}>
        {farois.map(o => (
          <button key={o.k} onClick={() => setFiltroFarol(o.k)} className="btn btn-ghost"
            title={o.k === 'red' ? 'Pendente' : o.k === 'yellow' ? 'Confirmada + justificada (sem documento)' : o.k === 'green' ? 'Documento bate com o saldo' : 'Mostrar todas'}
            style={{ fontSize: 12, padding: '5px 12px', display: 'flex', alignItems: 'center', gap: 7, fontWeight: filtroFarol === o.k ? 700 : 400, borderColor: filtroFarol === o.k ? (o.cor || theme.accent) : theme.cb, background: filtroFarol === o.k ? 'rgba(255,255,255,0.05)' : 'transparent' }}>
            {o.cor ? <Dot c={o.cor} /> : <i className="ti ti-list" />} {o.txt} <span style={{ color: theme.sub }}>({o.n})</span>
          </button>
        ))}
        <span style={{ flex: 1 }} />
        {saldoIni.periodo && <button className="btn btn-ghost" style={{ fontSize: 12, padding: '5px 12px', color: saldoIni.fechada ? theme.sub : theme.red, borderColor: saldoIni.fechada ? theme.cb : 'rgba(229,72,77,0.4)' }} disabled={saldoIni.fechada} onClick={excluirSaldoIni} title={saldoIni.fechada ? `Abertura (${saldoIni.periodo}) fechada — reabra para mexer no saldo inicial` : 'Apagar TODO o saldo inicial para subir os arquivos de novo (Base de Informações)'}><i className={`ti ${saldoIni.fechada ? 'ti-lock' : 'ti-trash'}`} /> {saldoIni.fechada ? 'Saldo inicial travado' : 'Excluir saldo inicial'}</button>}
      </div>
      {contasForaPlano.length > 0 && (
        <div style={{ background: 'rgba(245,166,35,0.10)', border: `1px solid ${theme.yellow}`, borderRadius: 10, padding: '10px 14px', marginBottom: 10, fontSize: 12.5 }}>
          <div style={{ color: theme.yellow, fontWeight: 700, marginBottom: 4 }}><i className="ti ti-alert-triangle" /> {contasForaPlano.length} conta(s) do balancete fora do plano</div>
          <div style={{ color: theme.sub, marginBottom: 6 }}>Estas contas vieram no balancete mas <b>não estão no plano de contas</b> — por isso <b>não aparecem</b> na lista abaixo (a Conciliação segue o plano). Inclua-as no <b>Plano de contas</b> (Base de Informações) com a classificação certa.</div>
          {contasForaPlano.map((c, i) => (
            <div key={i} style={{ display: 'flex', justifyContent: 'space-between', gap: 10, padding: '2px 0', color: theme.text }}>
              <span><span style={{ color: theme.sub }}>{c.conta}</span> · {c.nome || '—'}</span>
              <span style={{ color: theme.sub, whiteSpace: 'nowrap' }}>{moneyDC(c.saldo)}</span>
            </div>
          ))}
        </div>
      )}
      <div style={{ background: theme.card, border: `0.5px solid ${theme.cb}`, borderRadius: 12, overflow: 'auto' }}>
        <table style={{ width: '100%', minWidth: 960, borderCollapse: 'collapse' }}>
          <thead>
            <tr style={{ background: theme.input }}>
              <th style={th}>Conta</th><th style={th}>Classificação</th><th style={th}>Nome da Conta</th><th style={th}>Tipo</th>
              <th style={thR}>Saldo inicial</th><th style={thR}>Débito</th>
              <th style={thR}>Crédito</th><th style={thR}>Saldo atual</th><th style={{ ...th, textAlign: 'center' }}>Status</th>
            </tr>
          </thead>
          <tbody>
            {contasVis.length === 0 && (
              <tr><td colSpan={9} style={{ ...td, textAlign: 'center', color: theme.sub, padding: 20 }}>Nenhuma conta com esse farol.</td></tr>
            )}
            {contasVis.map((c, i) => {
              const sint = c.sintetica
              const peso = sint ? 700 : 400 // só as sintéticas em negrito
              const t = tipoEf(c)
              const inv = sint ? null : saldoInvertido(c.classifRaw, c.nome, saldoEfAll(c), herdaRedutora(c))
              return (
                <tr key={i} onClick={() => !sint && setSel(c)}
                  style={{ borderTop: `1px solid ${theme.border}`, cursor: sint ? 'default' : 'pointer', background: inv ? 'rgba(229,72,77,0.08)' : sint ? theme.input : 'transparent', fontWeight: peso }}>
                  <td style={{ ...td, color: theme.sub, fontSize: 11, whiteSpace: 'nowrap' }}>{c.reduzido || ''}</td>
                  <td style={{ ...td, color: theme.sub, fontSize: 11, whiteSpace: 'nowrap' }}>{c.classif}</td>
                  <td style={{ ...td, fontWeight: peso }}>
                    {c.nome || '—'}
                    {inv && <span title={`Conta do ${inv === 'credor' ? 'Ativo com saldo credor' : 'Passivo com saldo devedor'} (não é redutora) — verifique`} style={{ marginLeft: 8, background: 'rgba(229,72,77,0.18)', color: theme.red, fontSize: 10, fontWeight: 700, padding: '2px 7px', borderRadius: 20, textTransform: 'uppercase', letterSpacing: .3 }}><i className="ti ti-alert-octagon" /> saldo {inv}</span>}
                  </td>
                  <td style={{ ...td }}>{sint ? '' : (() => {
                    const cor = t === 'saldo' ? theme.yellow : t === 'entidade' ? theme.accent : '#9B8AFB'
                    const bg = t === 'saldo' ? 'rgba(245,166,35,0.15)' : t === 'entidade' ? 'rgba(74,124,255,0.14)' : 'rgba(155,138,251,0.16)'
                    const manual = !!cfgMerged[String(c.conta)]
                    return (
                      <span onClick={e => { e.stopPropagation(); const r = e.currentTarget.getBoundingClientRect(); setMenuTipo({ conta: c.conta, x: r.left, y: r.bottom, top: r.top }) }}
                        title={`Tipo da conta: ${ROTULO_TIPO[t]}${manual ? ' (definido)' : ' (automático)'}. Clique para mudar — vale deste mês em diante.`}
                        style={{ display: 'inline-flex', alignItems: 'center', gap: 4, cursor: 'pointer', fontSize: 11, fontWeight: 600, padding: '2px 8px', borderRadius: 20, background: bg, color: cor }}>
                        {manual && <span style={{ width: 5, height: 5, borderRadius: 5, background: cor, flex: '0 0 auto' }} />}
                        {ROTULO_TIPO[t]} <i className="ti ti-chevron-down" style={{ fontSize: 12 }} />
                      </span>)
                  })()}</td>
                  <td style={{ ...tdR, fontWeight: peso }}>{moneyDC(c.saldo_inicial)}</td>
                  <td style={{ ...tdR, fontWeight: peso }} title={Math.abs(ajDebOf(c)) > 0.005 ? `Balancete ${money(c.debito)} + correções pendentes ${money(ajDebOf(c))}` : undefined}>
                    {money((Number(c.debito) || 0) + ajDebOf(c))}
                    {Math.abs(ajDebOf(c)) > 0.005 && <span title="Inclui correções pendentes de contabilização" style={{ marginLeft: 5, color: theme.accent, fontSize: 10, fontWeight: 700 }}>±</span>}
                  </td>
                  <td style={{ ...tdR, fontWeight: peso }} title={Math.abs(ajCredOf(c)) > 0.005 ? `Balancete ${money(c.credito)} + correções pendentes ${money(ajCredOf(c))}` : undefined}>
                    {money((Number(c.credito) || 0) + ajCredOf(c))}
                    {Math.abs(ajCredOf(c)) > 0.005 && <span title="Inclui correções pendentes de contabilização" style={{ marginLeft: 5, color: theme.accent, fontSize: 10, fontWeight: 700 }}>±</span>}
                  </td>
                  <td style={{ ...tdR, fontWeight: peso, color: inv ? theme.red : undefined }} title={Math.abs(ajTotal(c)) > 0.005 ? `Saldo do balancete ${moneyDC(c.saldo_final)} + correções pendentes ${moneyDC(ajTotal(c))}` : undefined}>
                    {moneyDC(saldoEfAll(c))}
                    {Math.abs(ajTotal(c)) > 0.005 && <span title="Inclui correções pendentes de contabilização" style={{ marginLeft: 6, color: theme.accent, fontSize: 10, fontWeight: 700 }}>±</span>}
                  </td>
                  <td style={{ ...td, textAlign: 'center' }}>{sint ? '' : <Dot c={statusConta(c)} />}</td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
      {menuTipo && (() => {
        const atual = cfgMerged[String(menuTipo.conta)] || null // 'entidade'|'composicao'|'saldo'|null(auto)
        const opts = [
          { v: 'auto', lab: 'Automático', desc: 'o sistema decide (banco→saldo, cliente/forn→por nome)', ic: 'ti-wand' },
          { v: 'entidade', lab: 'Cliente/Fornecedor', desc: 'blocos por nome, baixa por NF+nome', ic: 'ti-users' },
          { v: 'composicao', lab: 'Composição sem nome', desc: 'impostos: lista em aberto + baixa, sem blocos', ic: 'ti-list-details' },
          { v: 'saldo', lab: 'Só saldo', desc: 'banco/estoque: sem baixa, arrasta só o saldo', ic: 'ti-wallet' },
        ]
        return (
          <>
            <div onClick={() => setMenuTipo(null)} style={{ position: 'fixed', inset: 0, zIndex: 300 }} />
            <div style={{ position: 'fixed', left: Math.min(menuTipo.x, (typeof window !== 'undefined' ? window.innerWidth : 1200) - 300),
              // Abre para BAIXO; se não couber (conta no fim da lista / perto da borda), abre para CIMA.
              ...(((typeof window !== 'undefined' ? window.innerHeight : 800) - menuTipo.y < 260)
                ? { bottom: (typeof window !== 'undefined' ? window.innerHeight : 800) - menuTipo.top + 4 }
                : { top: menuTipo.y + 4 }),
              zIndex: 301, width: 290, maxHeight: '70vh', overflowY: 'auto', background: theme.card, border: `0.5px solid ${theme.cb}`, borderRadius: 10, boxShadow: '0 12px 40px rgba(0,0,0,0.4)' }}>
              <div style={{ padding: '8px 12px', fontSize: 11, color: theme.sub, borderBottom: `1px solid ${theme.border}` }}>
                Tipo da conta <b>{menuTipo.conta}</b> — vale de <b>{competencia}</b> em diante{compFechado ? ' (mês FECHADO — bloqueado)' : ''}
              </div>
              {opts.map(o => {
                const sel = (o.v === 'auto' && !atual) || o.v === atual
                return (
                  <div key={o.v} onClick={() => definirTipo(menuTipo.conta, o.v)}
                    style={{ padding: '9px 12px', cursor: compFechado ? 'not-allowed' : 'pointer', display: 'flex', gap: 10, alignItems: 'flex-start', opacity: compFechado ? 0.5 : 1, background: sel ? 'rgba(74,124,255,0.10)' : 'transparent' }}
                    onMouseEnter={e => { if (!compFechado && !sel) e.currentTarget.style.background = 'rgba(255,255,255,0.04)' }}
                    onMouseLeave={e => { if (!sel) e.currentTarget.style.background = 'transparent' }}>
                    <i className={`ti ${o.ic}`} style={{ fontSize: 15, color: sel ? theme.accent : theme.sub, marginTop: 1 }} />
                    <div style={{ flex: 1 }}>
                      <div style={{ fontSize: 12.5, fontWeight: 600, color: sel ? theme.accent : undefined }}>{o.lab} {sel && <i className="ti ti-check" style={{ fontSize: 12 }} />}</div>
                      <div style={{ fontSize: 10.5, color: theme.sub, marginTop: 1 }}>{o.desc}</div>
                    </div>
                  </div>
                )
              })}
            </div>
          </>
        )
      })()}
    </Wrapper>
  )
}

function Detalhe({ conta, tipoCta, entidadeConf = null, reg, compId, empresaId, usuario, competencia, ajuste = null, getCompetenciaId, onSalvarConf, onMudou, onVoltar }) {
  const [lanc, setLanc] = useState([])
  // Débito/crédito/SALDO ATUAL têm que incluir os lançamentos feitos NESTA conta (manuais e
  // gerados) — seja conta de SALDO ou de COMPOSIÇÃO. Somamos direto dos lançamentos carregados
  // (os `acerto`), que é a fonte FRESCA do que aparece em "Lançamentos da conta". Antes usávamos
  // o prop `ajuste` (calculado no pai), que ficava DEFASADO quando um lançamento era gerado aqui
  // dentro: o saldo não atualizava e a diferença virava exatamente o valor do lançamento.
  const ajDeb = lanc.reduce((s, l) => l.acerto ? s + (Number(l.debito) || 0) : s, 0)
  const ajCred = lanc.reduce((s, l) => l.acerto ? s + (Number(l.credito) || 0) : s, 0)
  const ajNet = ajDeb - ajCred
  const [carregando, setCarregando] = useState(true)
  const [processando, setProcessando] = useState(false) // indicador VISÍVEL de "pensando" (ações + recargas)
  // Preserva a POSIÇÃO DE SCROLL nas recargas IN-PLACE (reabrir/confirmar/conectar/corrigir): sem
  // isso a tela some no "Carregando…" e o navegador volta pro topo. Só restaura quando é a MESMA
  // conta (troca de conta abre no topo normalmente).
  const scrollRef = useRef(null)
  const contaKeyRef = useRef('')
  // Nomes (chaveNome) que estão em blocos UNIDOS ainda NÃO confirmados — a baixa é bloqueada
  // até confirmar o nome (preenchido no render, lido nas funções de baixa).
  const blocosNaoConfRef = useRef(new Set())
  // Mapa _uid da linha → índice do BLOCO (quadrante) em que ela está no em aberto. Usado para
  // PROIBIR baixar linhas de blocos DIFERENTES (regra do usuário: só baixa no mesmo bloco).
  const blocoDeRef = useRef(new Map())
  // Guarda o mapa { competencia: { baixasReabertas, conciliadosReabertos, separados } } de TODOS os
  // meses — essas ações são POR MÊS (regra do usuário: mês novo = razão novo = bloco fresh; só o
  // APRENDIZADO de nome/fornecedor é herdado). Salvar um mês não pode apagar o estado dos outros.
  const porCompRef = useRef({})
  // Base LEGADA (aprendizado que estava global, por cliente) — serve de ponto de partida para meses
  // que ainda não têm snapshot próprio em porComp (migração). Preservada ao salvar.
  const legacyBaseRef = useRef({})
  // Ids (estáveis) de tudo que está conciliado AGORA — preenchido no render; o efeito abaixo
  // grava os NOVOS no "congelado" (aditivo).
  const congelaveisRef = useRef([])
  useEffect(() => {
    if (!carregando && scrollRef.current != null) {
      const a = scrollRef.current; scrollRef.current = null
      requestAnimationFrame(() => requestAnimationFrame(() => {
        try {
          if (typeof a === 'number') { window.scrollTo(0, a); return } // compat
          const esc = s => (window.CSS && CSS.escape) ? CSS.escape(s) : String(s).replace(/["\\]/g, '\\$&')
          let el = null
          for (const k of (a.follow || [])) { el = document.querySelector(`[data-fornec="${esc(k)}"]`); if (el) break }
          if (el) window.scrollBy(0, el.getBoundingClientRect().top - a.top) // recoloca o fornecedor no mesmo ponto
        } catch { /* noop */ }
      }))
    }
  }, [carregando])
  const [selReabrir, setSelReabrir] = useState(new Set()) // linhas de CONCILIADOS marcadas p/ reabrir em lote (por _uid)
  const [selReabrirNF, setSelReabrirNF] = useState(new Set()) // linhas de BAIXADOS POR NF marcadas p/ reabrir em lote (por _uid)
  const [acao, setAcao] = useState(null)   // lançamento clicado (justificar/corrigir)
  const [propNF, setPropNF] = useState(null)     // { itens:[{l, nf}] } — propostas de NF por padrão aprendido
  const [selPropNF, setSelPropNF] = useState(new Set()) // índices marcados na revisão de propostas de NF
  const [propIdent, setPropIdent] = useState(null)     // { itens:[{l, nome}] } — propostas de identificação por regra aprendida
  const [selPropIdent, setSelPropIdent] = useState(new Set()) // índices marcados na revisão de identificação
  const [identDispensados, setIdentDispensados] = useState(new Set()) // linhas cuja sugestão o usuário DISPENSOU (não propor de novo)
  const [verCorr, setVerCorr] = useState(null) // lançamento já tratado (ver o que foi feito / desfazer)
  const [plano, setPlano] = useState([])   // [{ cod, nome }] para os seletores de conta
  const [partidas, setPartidas] = useState({}) // chave (data|histórico) -> lançamentos da partida (p/ contrapartida)
  const [msg, setMsg] = useState('')
  const [verComposic, setVerComposic] = useState(null) // { titulo, itens } — composição de um saldo
  const [tratados, setTratados] = useState(new Set()) // razao_ids já corrigidos/estornados/justificados
  const [tratadosAb, setTratadosAb] = useState(new Set()) // itens de ABERTURA já conferidos (sem razao_id, chave AB·…)
  const [confirmados, setConfirmados] = useState(new Set()) // linhas confirmadas EM LOTE — saem do em aberto (Conciliados)
  const [conexoesManuais, setConexoesManuais] = useState(new Set()) // linhas de VÍNCULO/CONEXÃO manual (par explícito que zera) — saem SEMPRE, mesmo que o resto do nome siga aberto
  const [verConferidos, setVerConferidos] = useState(false) // mostra a seção "Conferidos" (p/ reabrir)
  const [verBaixados, setVerBaixados] = useState(false) // mostra a seção "Baixados por NF" (p/ reabrir e vincular à mão)
  const [buscaNome, setBuscaNome] = useState('') // busca por nome na composição de clientes/fornecedores
  const [selLin, setSelLin] = useState(() => new Set()) // linhas marcadas p/ conectar (baixa manual)
  const [abertura, setAbertura] = useState({ inicial: false, fechada: false }) // esta competência é a de abertura? está fechada?
  const [periodoFechado, setPeriodoFechado] = useState(false) // ESTA competência (o mês que você está conciliando) está FECHADA → tudo travado
  // TRAVA de período fechado: um mês FECHADO é somente leitura. Nada pode ser conciliado,
  // reaberto, corrigido, vinculado ou lançado aqui — só depois de reabrir o fechamento (em
  // Fechamentos). Chame no início de TODA ação que grava algo.
  const bloqueadoFechado = () => {
    if (periodoFechado) { setMsg('Período FECHADO — este mês é somente leitura. Reabra o fechamento (em Fechamentos) para editar. Nada pode ser conciliado, reaberto ou corrigido aqui.'); return true }
    return false
  }
  const [loteForn, setLoteForn] = useState(null) // { lines } — corrigir fornecedor em lote
  const [conectarDif, setConectarDif] = useState(null) // { alvo, net } — apontar desconto/juros da diferença
  const [novoLanc, setNovoLanc] = useState(false)       // abre o modal de novo lançamento manual nesta conta
  const [reclassLote, setReclassLote] = useState(null)  // { lines } — reclassificar conta em lote
  const [nomesConf, setNomesConf] = useState(new Set())   // nomes CONFIÁVEIS do cliente (não pede revisão)
  const [nomesIsolados, setNomesIsolados] = useState(new Set()) // nomes a NÃO unir com parecidos (desvincular)
  const [separados, setSeparados] = useState(new Set()) // linhas (por id) forçadas a ficar no PRÓPRIO grupo (desvincular determinístico)
  const [nomesAlias, setNomesAlias] = useState({}) // APELIDOS: nomeAntigoKey -> nome correto (renomeia em todo lugar)
  const [aliasesForcados, setAliasesForcados] = useState({}) // VÍNCULO MANUAL: nomeKey -> nome correto, aplicado SEM a trava do "mesmo cliente" (o usuário mandou juntar)
  const [ultimaCorrecao, setUltimaCorrecao] = useState(null) // { old, neu } da última correção de nome → alimenta as sugestões
  const [sugDismiss, setSugDismiss] = useState(() => new Set()) // sugestões de nome descartadas (chaveNome do atual)
  const [aberturaAj, setAberturaAj] = useState({}) // ajustes por item de saldo inicial: {chave:{nf,entidade,historico}}
  const [acertoNomes, setAcertoNomes] = useState({}) // nome de fornecedor por lançamento de acerto: {uuid: nome}
  const [baixasReabertas, setBaixasReabertas] = useState(new Set()) // baixas por NF que o usuário PUXOU de volta p/ em aberto: {`conta·nfKey`} — não baixa de novo no automático
  const [conciliadosReabertos, setConciliadosReabertos] = useState(new Set()) // grupos que ZERARAM por NOME e o usuário reabriu: {chaveReabrir} — NÃO conciliam sozinhos de novo (compõem o saldo até baixa manual)
  // CONGELADOS: linhas que JÁ FORAM conciliadas/baixadas (manual OU automático) — carimbadas por
  // identidade estável (razao_id/_srcRaz/AB·). REGRA DO USUÁRIO: uma vez conciliado, NUNCA reabre
  // sozinho, nem quando o sistema muda (matcher, leitura, releitura). Só o "Reabrir" tira daqui.
  const [congelados, setCongelados] = useState(new Set())
  const [unificadosConf, setUnificadosConf] = useState(new Set()) // nomes cuja UNIFICAÇÃO o usuário confirmou (chaveNome) — esconde os chips "Unificado de" e mantém aprendido
  const [sugestoesRejeitadas, setSugestoesRejeitadas] = useState(new Set()) // sugestões de vínculo que o usuário NÃO aprovou: {chaveSug} — não sugere de novo
  const [modoPorNome, setModoPorNome] = useState({}) // por conta: força "conciliar por nome" ligado/desligado {conta: true|false} — sobrepõe a detecção pelo nome
  // Parcelamentos MANUAIS (nota × parcelas): agrupa visualmente a nota e as parcelas do MESMO
  // fornecedor/cliente, com saldo a pagar. Cada grupo: {id, conta, entidade(chaveNome), nf,
  // membros:[sepKey...], origem:'manual'}. É só agrupamento/visual — NÃO baixa.
  const [parcelamentos, setParcelamentos] = useState([])
  // Auto-parcelamentos DESFEITOS pelo usuário (chave `conta·nfKey`): NFs que, mesmo aparecendo 2+
  // vezes no mesmo bloco, NÃO devem reagrupar sozinhas (o usuário tirou). Herdado p/ frente.
  const [parcelDesfeitos, setParcelDesfeitos] = useState(new Set())
  // Chave ESTÁVEL de um item de saldo inicial (não muda ao editar NF/nome/histórico): conta +
  // valor + nome ORIGINAL da carga. Usa _origEntidade quando já foi ajustado antes.
  // INCLUI A DATA: cada linha "Saldo anterior" é INDIVIDUAL. Sem a data, duas linhas de mesmo
  // valor + mesmo nome (ex.: dois "CLARA SOLUTIONS LTDA" de R$ 22.530) caíam na MESMA chave e
  // editar a NF de uma mexia na outra. Com a data, cada uma tem sua própria chave.
  // Chave SEM a identidade da linha (compat com ajustes salvos antes do _srcRaz).
  const chaveAberturaAjBase = l => `${conta.conta}·${(l.data && l.data !== 'abertura') ? String(l.data) : ''}·${Math.round(((Number(l.debito) || 0) - (Number(l.credito) || 0)) * 100)}·${chaveNome(l._origEntidade || l.leitura?.entidade || '')}`
  // Chave POR LINHA: inclui a identidade estável (_srcRaz) — assim duas linhas idênticas (mesmo
  // valor/data/nome, ex.: 4 títulos DINGLI de 8.152,78) têm chaves DIFERENTES e a NF de uma NÃO
  // mexe nas outras. Sem _srcRaz (linha antiga), cai na chave base.
  const chaveAberturaAj = l => l?._srcRaz ? `${chaveAberturaAjBase(l)}·${l._srcRaz}` : chaveAberturaAjBase(l)

  // Cadastro permanente de nomes do cliente (confiáveis + isolados + apelidos) — cargas_cadastro
  // tipo 'conciliacao_nomes', um por cliente (vale para todos os meses).
  const chaveNome = s => baixaTxt(s).replace(/\s+/g, ' ').trim()
  async function carregarNomes() {
    const { data } = await supabase.from('cargas_cadastro').select('dados').eq('cliente_id', empresaId).eq('tipo', 'conciliacao_nomes').order('created_at', { ascending: false }).limit(1).maybeSingle()
    const d = data?.dados && typeof data.dados === 'object' ? data.dados : {}
    // POR MÊS COM HERANÇA (regra do usuário): o APRENDIZADO (nomes, apelidos, uniões, ajustes de
    // saldo anterior) é um retrato por competência. Um mês novo HERDA o retrato do mês anterior mais
    // recente (ou a base legada global, na migração); o que você muda fica SÓ naquele mês — não volta
    // pro passado — e segue para frente (o mês seguinte herda este). As AÇÕES do mês (reabertura/
    // separação) são do próprio mês, sem herança. Tudo em dados.porComp[competencia].
    const comp = competencia || '00/0000'
    const vnum = v => { const m = /^(\d{1,2})\/(\d{4})$/.exec(String(v || '')); return m ? Number(m[2]) * 100 + Number(m[1]) : 0 }
    const porComp = d.porComp && typeof d.porComp === 'object' ? d.porComp : {}
    porCompRef.current = porComp
    // Base legada = o aprendizado que estava no topo do dados (global). Guarda p/ meses sem snapshot.
    const { porComp: _omit, ...legacy } = d
    legacyBaseRef.current = legacy
    const mine = porComp[comp] && typeof porComp[comp] === 'object' ? porComp[comp] : null
    // Um snapshot "tem aprendizado" se carrega os campos de nome (distingue do formato antigo de
    // porComp, que só guardava reabertura/separação — nesse caso o aprendizado vem da herança/legado).
    const temApr = o => o && typeof o === 'object' && ('aliases' in o || 'confiaveis' in o || 'aberturaAjustes' in o || 'acertoNomes' in o || 'parcelamentos' in o || 'unificadosConfirmados' in o || 'isolados' in o)
    // Aprendizado: o próprio mês, senão herda do mês anterior mais recente com snapshot, senão legado.
    let learn = temApr(mine) ? mine : null
    if (!learn) {
      const prior = Object.keys(porComp).filter(k => vnum(k) < vnum(comp) && temApr(porComp[k]))
        .sort((a, b) => vnum(b) - vnum(a))[0]
      learn = prior ? porComp[prior] : legacy
    }
    setNomesConf(new Set((learn.confiaveis || []).map(chaveNome)))
    setNomesIsolados(new Set((learn.isolados || []).map(chaveNome)))
    setNomesAlias(learn.aliases && typeof learn.aliases === 'object' ? learn.aliases : {})
    // PODA os vínculos forçados POLUÍDOS: fornecedores sem nome próximo (aprendizado errado em lote)
    // são descartados. Mantém só os forçados de MESMA entidade.
    const afRaw = learn.aliasesForcados && typeof learn.aliasesForcados === 'object' ? learn.aliasesForcados : {}
    const afLimpo = {}
    for (const [de, para] of Object.entries(afRaw)) if (mesmaEntidadeForcavel(de, para)) afLimpo[de] = para
    setAliasesForcados(afLimpo)
    // Ajustes de SALDO ANTERIOR (nome/NF corrigidos à mão): carrega ÍNTEGRO, SEM poda. REGRA DE
    // OURO: o sistema NUNCA desfaz o que você corrigiu manualmente. Antes havia uma poda que
    // descartava alguns ajustes "suspeitos"; como o salvamento regrava o estado, o ajuste podado
    // sumia do banco ao salvar de novo (parecia "volta quando entro e saio da conta"). Conflitos de
    // nome para o mesmo valor são resolvidos na EXIBIÇÃO (a correção mais recente vence, nunca apaga).
    const abRaw = learn.aberturaAjustes && typeof learn.aberturaAjustes === 'object' ? learn.aberturaAjustes : {}
    setAberturaAj(abRaw)
    setAcertoNomes(learn.acertoNomes && typeof learn.acertoNomes === 'object' ? learn.acertoNomes : {})
    setSugestoesRejeitadas(new Set(Array.isArray(learn.sugestoesRejeitadas) ? learn.sugestoesRejeitadas : []))
    setModoPorNome(learn.modoPorNome && typeof learn.modoPorNome === 'object' ? learn.modoPorNome : {})
    setUnificadosConf(new Set((Array.isArray(learn.unificadosConfirmados) ? learn.unificadosConfirmados : []).map(chaveNome)))
    setParcelamentos(Array.isArray(learn.parcelamentos) ? learn.parcelamentos : [])
    setParcelDesfeitos(new Set(Array.isArray(learn.parcelamentosDesfeitos) ? learn.parcelamentosDesfeitos : []))
    // AÇÕES do próprio mês (reabertura/conciliados reabertos/separação) — SEM herança (fresh).
    const perMo = mine || {}
    setBaixasReabertas(new Set(Array.isArray(perMo.baixasReabertas) ? perMo.baixasReabertas : []))
    setConciliadosReabertos(new Set(Array.isArray(perMo.conciliadosReabertos) ? perMo.conciliadosReabertos : []))
    setSeparados(new Set(Array.isArray(perMo.separados) ? perMo.separados : []))
  }
  useEffect(() => { if (empresaId) carregarNomes() }, [empresaId, competencia]) // eslint-disable-line react-hooks/exhaustive-deps
  async function salvarNomes(conf, iso, aliases = nomesAlias, aberAj = aberturaAj, acNomes = acertoNomes, baixasReab = baixasReabertas, sugRej = sugestoesRejeitadas, modoPN = modoPorNome, sep = separados, aliasF = aliasesForcados, concReab = conciliadosReabertos, unifConf = unificadosConf, parcel = parcelamentos, parcelDesf = parcelDesfeitos) {
    await supabase.from('cargas_cadastro').delete().eq('cliente_id', empresaId).eq('tipo', 'conciliacao_nomes')
    // POR MÊS COM HERANÇA: o snapshot do mês (aprendizado + ações) vai em porComp[competencia].
    // Salvar ESTE mês não mexe nos OUTROS (ficam congelados). O aprendizado salvo aqui é herdado
    // pelos meses SEGUINTES (que começam como cópia deste), mas NÃO volta para os anteriores.
    const comp = competencia || '00/0000'
    const porComp = { ...(porCompRef.current || {}) }
    porComp[comp] = {
      // aprendizado (herdado p/ frente)
      confiaveis: [...conf], isolados: [...iso], aliases: aliases || {}, aberturaAjustes: aberAj || {},
      acertoNomes: acNomes || {}, sugestoesRejeitadas: [...sugRej], modoPorNome: modoPN || {},
      aliasesForcados: aliasF || {}, unificadosConfirmados: [...unifConf], parcelamentos: Array.isArray(parcel) ? parcel : [], parcelamentosDesfeitos: [...(parcelDesf || [])],
      // ações do mês (sem herança)
      baixasReabertas: [...baixasReab], conciliadosReabertos: [...(concReab || [])], separados: [...(sep || [])],
    }
    porCompRef.current = porComp
    // Preserva a base LEGADA no topo (ponto de partida p/ meses ainda sem snapshot) + o porComp.
    // vigencia é NOT NULL — usa a competência atual (registro único por cliente, lido o mais recente).
    const { error } = await supabase.from('cargas_cadastro').insert({ cliente_id: empresaId, tipo: 'conciliacao_nomes', vigencia: comp, dados: { ...(legacyBaseRef.current || {}), porComp }, usuario })
    if (error) { setMsg('Não consegui salvar: ' + error.message); return error }
  }
  // Lê a lista congelada gravada da conta (uma linha de auditoria: item "CONGELADOS·<conta>",
  // detalhe = JSON dos ids). READ-MODIFY-WRITE (o banco é a fonte da verdade) — assim um estado
  // React defasado NUNCA apaga ids já gravados. `mut(setDeIds)` devolve a nova lista a gravar.
  async function reescreverCongelados(mut) {
    const id = await getCompetenciaId(); if (!id) return null
    const item = `CONGELADOS·${conta.conta}`
    const { data } = await supabase.from('auditoria').select('detalhe').eq('competencia_id', id)
      .eq('modulo', 'Conciliação').eq('item', item).maybeSingle()
    let atuais = []; try { atuais = JSON.parse(data?.detalhe || '[]') } catch { atuais = [] }
    const nova = mut(new Set(atuais))
    if (!nova || nova.length === atuais.length && nova.every(x => atuais.includes(x))) return atuais
    await supabase.from('auditoria').delete().eq('competencia_id', id).eq('modulo', 'Conciliação').eq('item', item)
    if (nova.length) {
      const { error } = await supabase.from('auditoria').insert({
        competencia_id: id, modulo: 'Conciliação', tipo: 'Congelado', item, detalhe: JSON.stringify(nova), usuario,
      })
      if (error) { console.warn('congelar:', error.message); return null }
    }
    return nova
  }
  // ADICIONA (união) os ids novos ao congelado da conta — nunca remove.
  async function congelarNovos(ids) {
    const nova = await reescreverCongelados(atual => { for (const x of ids) atual.add(x); return [...atual] })
    if (nova) setCongelados(new Set(nova))
  }
  // DESCONGELA (tira do congelado) as linhas que o usuário mandou REABRIR — é a única forma de
  // uma conciliação sair.
  async function descongelar(lancs) {
    if (!lancs?.length) return
    const rem = new Set(lancs.map(idCongelar))
    const nova = await reescreverCongelados(atual => [...atual].filter(x => !rem.has(x)))
    if (nova) setCongelados(new Set(nova))
  }
  // Chave estável de uma linha (para "separar" determinístico): razão pelo id, abertura pela
  // chave de abertura, acerto pelo uuid.
  const sepKey = l => l?._abertura ? 'ab:' + chaveAberturaAjBase(l) : l?.acerto ? 'ac:' + String(l.id).replace(/^ac_/, '') : 'rz:' + (l?.id ?? '')

  // ===== Parcelamento (nota × parcelas) — MANUAL, só cliente/fornecedor por enquanto =====
  // Grupo (parcelamento) a que uma linha pertence NESTA conta. Casa por:
  //  1) sepKey — as linhas que o usuário marcou no próprio mês; e
  //  2) AUTO ENTRE MESES (regra do usuário): MESMA NF + MESMO GRUPO (cliente/fornecedor). Como o
  //     parcelamento é herdado mês a mês e guarda {nf, entidade}, a MESMA nota que cair no bloco do
  //     mesmo cliente no mês seguinte já entra no parcelamento sozinha — sem refazer à mão. Se
  //     estiver errado, o usuário "Tira do parcelamento" (desfaz dali pra frente). Não baixa nada.
  const parcelDe = l => {
    const k = sepKey(l)
    const nfl = nfKey(l.leitura?.nf)
    const entl = String(l.leitura?.entidade || '').trim()
    const tkl = entl ? tokensNome(entl) : null
    return parcelamentos.find(p => {
      if (p.conta !== conta.conta) return false
      if (Array.isArray(p.membros) && p.membros.includes(k)) return true
      return !!(p.nf && nfl && nfKey(p.nf) === nfl && tkl && p.entidade && mesmoCliente(tkl, tokensNome(p.entidade)))
    }) || null
  }
  // Vincula as linhas SELECIONADAS num parcelamento. NÃO baixa (não depende de zerar). Agrupa PELO
  // NÚMERO da NF: cada nota vira um parcelamento — assim dá para marcar várias notas + suas parcelas
  // de uma vez e o sistema separa por número, sem fazer uma por uma. Sem número de NF, cai no modo
  // antigo (um grupo só, do mesmo fornecedor).
  const nomeCanonicoGrupo = g => { const ns = g.map(l => String(l.leitura?.entidade || '').trim()).filter(Boolean); const reais = ns.filter(n => !ehNomeGenerico(n)); return (reais.length ? reais : ns).sort((a, b) => b.length - a.length)[0] || '' }
  async function vincularParcelamento(alvo) {
    if (bloqueadoFechado()) return
    const linhas = (alvo || []).filter(l => (l.leitura?.entidade || '').trim())
    if (linhas.length < 2) { setMsg('Marque a NOTA + as parcelas (2 linhas ou mais) para vincular o parcelamento.'); return }
    // Agrupa pelo NÚMERO da NF (ignora zeros à esquerda; competência não é NF).
    const porNF = {}
    const semNF = []
    for (const l of linhas) { const k = nfKey(l.leitura?.nf); if (!k) { semNF.push(l); continue } ;(porNF[k] = porNF[k] || []).push(l) }
    const nfsValidas = Object.keys(porNF).filter(k => porNF[k].length >= 2)
    const foraNF = semNF.length + Object.keys(porNF).filter(k => porNF[k].length < 2).reduce((s, k) => s + porNF[k].length, 0)
    let grupos = []
    if (nfsValidas.length) {
      grupos = nfsValidas.map(k => ({ nf: String(porNF[k][0].leitura?.nf || '').trim(), membros: porNF[k], entidade: nomeCanonicoGrupo(porNF[k]) }))
      const totL = grupos.reduce((s, g) => s + g.membros.length, 0)
      if (!window.confirm(`Vincular ${grupos.length} parcelamento(s) pelo NÚMERO da NF (${totL} linha(s))?${foraNF ? `\n\n${foraNF} linha(s) sem número de NF (ou NF única) ficam de fora — vincule à parte se precisar.` : ''}\n\nNÃO baixa — é só a ligação (nota × parcelas) com o saldo a pagar.`)) return
    } else {
      // Nenhuma NF casou (número em branco): modo antigo — um grupo só, do MESMO fornecedor.
      const ents = [...new Set(linhas.map(l => chaveNome(l.leitura?.entidade || '')))]
      if (ents.length > 1) { setMsg('Sem número de NF para casar e são fornecedores diferentes — preencha o número da nota ("Alterar nota fiscal") ou selecione só as parcelas de uma nota.'); return }
      grupos = [{ nf: '', membros: linhas, entidade: linhas[0].leitura?.entidade || '' }]
      if (!window.confirm(`Vincular ${linhas.length} linha(s) como UM parcelamento (sem número de NF para casar)?\n\nNÃO baixa — é só a ligação com o saldo a pagar.`)) return
    }
    // Tira as linhas reaproveitadas de qualquer parcelamento anterior desta conta e cria os novos.
    const todasChaves = new Set(grupos.flatMap(g => g.membros.map(sepKey)))
    const limpo = parcelamentos
      .map(p => p.conta === conta.conta ? { ...p, membros: (p.membros || []).filter(k => !todasChaves.has(k)) } : p)
      .filter(p => !(p.conta === conta.conta && (p.membros || []).length < 2))
    const criados = grupos.map(g => ({ id: (typeof crypto !== 'undefined' && crypto.randomUUID) ? crypto.randomUUID() : 'p' + Date.now() + Math.random().toString(36).slice(2), conta: conta.conta, entidade: g.entidade, nf: g.nf, membros: g.membros.map(sepKey), origem: 'manual' }))
    const novo = [...limpo, ...criados]
    setParcelamentos(novo)
    await salvarNomes(nomesConf, nomesIsolados, nomesAlias, aberturaAj, acertoNomes, baixasReabertas, sugestoesRejeitadas, modoPorNome, separados, aliasesForcados, conciliadosReabertos, unificadosConf, novo)
    setSelLin(new Set())
    setMsg(`${criados.length} parcelamento(s) vinculado(s)${nfsValidas.length ? ' pelo número da NF' : ''} — ${criados.reduce((s, g) => s + g.membros.length, 0)} linha(s) agrupadas. Não baixou (só agrupou).`)
    carregarLanc()
  }
  // Tira do parcelamento — desfaz o grupo inteiro (as linhas voltam soltas). NÃO mexe em baixa.
  // Grupo AUTOMÁTICO (id "auto:<nf>"): registra que aquela NF não deve reagrupar sozinha (desfeito,
  // herdado p/ frente). Grupo MANUAL: remove o registro.
  async function tirarParcelamento(pid) {
    if (bloqueadoFechado()) return
    if (!window.confirm('Tirar este parcelamento? A nota e as parcelas voltam a aparecer soltas na composição. Não mexe em baixa nenhuma.')) return
    if (String(pid).startsWith('auto:')) {
      const nf = String(pid).slice(5)
      const novoDesf = new Set(parcelDesfeitos); novoDesf.add(`${conta.conta}·${nf}`)
      setParcelDesfeitos(novoDesf)
      await salvarNomes(nomesConf, nomesIsolados, nomesAlias, aberturaAj, acertoNomes, baixasReabertas, sugestoesRejeitadas, modoPorNome, separados, aliasesForcados, conciliadosReabertos, unificadosConf, parcelamentos, novoDesf)
    } else {
      const novo = parcelamentos.filter(p => p.id !== pid)
      setParcelamentos(novo)
      await salvarNomes(nomesConf, nomesIsolados, nomesAlias, aberturaAj, acertoNomes, baixasReabertas, sugestoesRejeitadas, modoPorNome, separados, aliasesForcados, conciliadosReabertos, unificadosConf, novo)
    }
    setMsg('Parcelamento desfeito — linhas soltas de novo.')
    carregarLanc()
  }
  // Chave da SELEÇÃO (checkbox / baixa manual): SEMPRE por linha única (_uid). O sepKey agrupa
  // aberturas por valor+nome (para desvincular nomes), o que faz o checkbox marcar duas notas de
  // mesmo valor de uma vez — por isso a seleção usa o _uid, nunca o sepKey.
  const selKeyU = l => l?._uid ?? sepKey(l)
  async function marcarConfiavel(nome) {
    const k = chaveNome(nome); if (!k) return
    const conf = new Set(nomesConf); conf.add(k); setNomesConf(conf)
    await salvarNomes(conf, nomesIsolados)
  }
  async function marcarIsolado(nome) {
    const k = chaveNome(nome); if (!k) return
    const iso = new Set(nomesIsolados); iso.add(k); setNomesIsolados(iso)
    await salvarNomes(nomesConf, iso)
    carregarLanc()
  }
  // CONFIRMAR a unificação de um grupo: pergunta o NOME OFICIAL (sugere o atual), APRENDE os
  // apelidos (variações → oficial, vale p/ os próximos meses) e marca a unificação como confirmada
  // — aí os chips "Unificado de" somem (não precisa mais ficar aparecendo).
  async function confirmarUnificacao(g) {
    if (bloqueadoFechado()) return
    const oficial = window.prompt('Confirmar unificação — qual é o NOME OFICIAL deste fornecedor? (vale para os próximos meses)', g.nome)
    if (oficial == null) return
    const nome = String(oficial).trim(); if (!nome) { setMsg('Nome vazio — cancelado.'); return }
    const ids = (g.lancs || []).map(l => l.id).filter(x => x != null)
    const { aliasForcado } = aplicarLink(g.lancs, ids, aliasesForcados, nome) // aprende variações → oficial (pula genérico)
    // APLICA o nome oficial em TODAS as linhas do grupo — não basta aprender p/ o futuro. Sem isto,
    // as linhas de saldo anterior (aberturaAj) e os acertos mantinham o nome ANTIGO e o grupo
    // continuava mostrando outro nome que não o que o usuário definiu no "Confirmar nome".
    const aberAj = { ...aberturaAj }
    const acMap = { ...acertoNomes }
    const razaoIds = []
    for (const l of (g.lancs || [])) {
      if (l._abertura) { const key = chaveAberturaAj(l); aberAj[key] = { ...(aberAj[key] || {}), entidade: nome } }
      else if (l.acerto) { const rid = String(l.id).replace(/^ac_/, ''); if (rid) acMap[rid] = nome }
      else if (l.id != null) razaoIds.push(l.id)
    }
    if (razaoIds.length) { const cid = await getCompetenciaId(); if (cid) { try { await supabase.from('ajuste_leitura').upsert(razaoIds.map(rid => ({ competencia_id: cid, razao_id: rid, entidade: nome, usuario })), { onConflict: 'razao_id' }) } catch { /* segue */ } } }
    const novoUnif = new Set(unificadosConf); novoUnif.add(chaveNome(nome))
    const novoConf = new Set(nomesConf); novoConf.add(chaveNome(nome))
    setAliasesForcados(aliasForcado); setUnificadosConf(novoUnif); setNomesConf(novoConf); setAberturaAj(aberAj); setAcertoNomes(acMap)
    await salvarNomes(novoConf, nomesIsolados, nomesAlias, aberAj, acMap, baixasReabertas, sugestoesRejeitadas, modoPorNome, separados, aliasForcado, conciliadosReabertos, novoUnif)
    setMsg(`Unificação confirmada como "${nome}" — nome aplicado nas linhas e aprendido para os próximos meses.`)
    carregarLanc()
  }
  // Desvincular UMA linha (este fornecedor é diferente): não basta marcar "isolado" — se a
  // linha foi UNIDA por apelido (rename anterior) a outro nome, ela está no MESMO grupo pela
  // string exata e o isolado (etapa de "nomes parecidos") não separa. Então aqui a gente
  // DESFAZ a união: dá à linha o seu nome PRÓPRIO (o digitado, senão o do histórico), remove o
  // apelido que remapeava esse nome e marca o nome próprio como isolado.
  async function desvincularLinha(alvo, nomeDigitado) {
    if (bloqueadoFechado()) return
    if (!alvo) return
    // O nome EXIBIDO da linha pode ser o nome MESCLADO (apelido do outro fornecedor). Para
    // separar de verdade, o "nome próprio" tem que ser o do HISTÓRICO (pré-apelido). Só usamos
    // o nome digitado se ele for DIFERENTE do exibido (aí o usuário quis mesmo aquele nome).
    const raw = (alvo.historico ? lerHistorico(alvo.historico).entidade : '') || ''
    const exibido = String(alvo.leitura?.entidade || '').trim()
    const digitado = String(nomeDigitado || '').trim()
    const proprio = ((digitado && chaveNome(digitado) !== chaveNome(exibido)) ? digitado : raw) || digitado || exibido
    const k = chaveNome(proprio); if (!k) return
    const aliases = { ...nomesAlias }; delete aliases[k]         // deixa de remapear este nome
    const iso = new Set(nomesIsolados); iso.add(k)               // não unir com parecidos
    // SEPARAÇÃO DETERMINÍSTICA: esta linha fica no seu PRÓPRIO grupo, seja qual for o nome.
    const sep = new Set(separados); sep.add(sepKey(alvo)); setSeparados(sep)
    let aberAj = aberturaAj, acMap = acertoNomes
    if (alvo._abertura) {
      const key = chaveAberturaAj(alvo); aberAj = { ...aberturaAj, [key]: { ...(aberturaAj[key] || {}), entidade: proprio } }
      setAberturaAj(aberAj)
    } else if (alvo.id && !alvo.acerto) {
      const id = await getCompetenciaId()
      await supabase.from('ajuste_leitura').upsert({ competencia_id: id, razao_id: alvo.id, entidade: proprio, usuario }, { onConflict: 'razao_id' })
    } else if (alvo.acerto) {
      const rid = String(alvo._acertoId || alvo.id).replace(/^ac_/, '')
      if (rid) { acMap = { ...acertoNomes, [rid]: proprio }; setAcertoNomes(acMap) }
    }
    setNomesAlias(aliases); setNomesIsolados(iso)
    await salvarNomes(nomesConf, iso, aliases, aberAj, acMap, baixasReabertas, sugestoesRejeitadas, modoPorNome, sep)
    carregarLanc()
  }
  const [filtroSit, setFiltroSit] = useState('') // filtro por situação: ''|devedor|semtitulo|unificados|incerta|confirmaveis
  const [selEnt, setSelEnt] = useState(() => new Set()) // entidades marcadas p/ baixa em lote (por nome)

  async function carregarTratados() {
    // Linhas de razão são tratadas por razao_id (uuid). Linhas de ABERTURA (saldo inicial)
    // não têm razao_id — são tratadas por uma chave estável no campo `item` (prefixo "AB·").
    // CONFIRMADAS em lote (detalhe "Confirmado em lote…") SAEM do em aberto → Conciliados;
    // justificativas individuais continuam na composição (não escondem título aberto).
    const { data } = await supabase.from('auditoria').select('razao_id, item, detalhe, tipo')
      .eq('competencia_id', compId).eq('modulo', 'Conciliação')
    const rz = new Set(), ab = new Set(), conf = new Set(), conx = new Set()
    const cong = new Set()
    for (const a of (data || [])) {
      // Linha CONGELADA (uma por conta): item "CONGELADOS·<conta>", detalhe = JSON dos ids estáveis.
      if (a.tipo === 'Congelado' && String(a.item || '').startsWith('CONGELADOS·')) {
        if (String(a.item) === `CONGELADOS·${conta.conta}`) { try { for (const x of JSON.parse(a.detalhe || '[]')) cong.add(x) } catch { /* ignora JSON inválido */ } }
        continue
      }
      const abItem = String(a.item || '').startsWith('AB·') ? a.item : null
      const chave = a.razao_id || abItem
      if (!chave) continue
      if (a.razao_id) rz.add(a.razao_id); else ab.add(a.item)
      // BAIXA em lote: além do razao_id, guarda a chave ESTÁVEL (conta·data·NF, no `item`)
      // para a conciliação SOBREVIVER à REIMPORTAÇÃO do razão (novos uuid). Sem isso um lado
      // do par (ex.: o pagamento) vira órfão e o "Conciliados" desbalanceia. Só a baixa em
      // lote usa isso — as demais tratativas (ajuste/correção) seguem pelo razao_id, para
      // não mexer nos filtros/leitura incerta.
      const det = String(a.detalhe || '')
      // Baixa de ABERTURA: registra também a forma SEM NOME (conta·data·NF·valor), para reconhecer
      // a baixa mesmo que o nome tenha mudado (unificação/prefixo) desde que foi gravada.
      const abNI = abItem ? chaveAberturaSemNome(abItem) : null
      if (det.startsWith('Confirmado em lote')) { conf.add(chave); if (a.item && !abItem) conf.add(a.item); if (abNI) conf.add(abNI) }
      // CONEXÃO/VÍNCULO manual: o usuário selecionou N linhas que ZERAM entre si e mandou baixar.
      // Esse par explícito SAI SEMPRE do em aberto (vai para Conciliados), mesmo que OUTRAS linhas
      // do mesmo nome sigam abertas — o grupo do nome não precisa zerar inteiro. Ver caso ATTENTIVE.
      if (/conex[aã]o manual|v[ií]nculo manual/.test(det)) { conx.add(chave); if (a.item && !abItem) conx.add(a.item); if (abNI) conx.add(abNI) }
    }
    setTratados(rz); setTratadosAb(ab); setConfirmados(conf); setConexoesManuais(conx); setCongelados(cong)
  }
  // Chave estável de uma linha de abertura (saldo inicial) e testes de "já tratada"/"confirmada".
  // Inclui a DATA do título para NÃO confundir dois títulos iguais em valor/entidade e SEM NF
  // (ex.: duas mensalidades de R$ 154,90 do mesmo fornecedor em datas diferentes): tratar,
  // reclassificar ou conferir UM não pode marcar o outro. Cada linha é sempre individual.
  const dataAb = l => (l.data && l.data !== 'abertura') ? String(l.data) : ''
  // `nome` opcional: força a chave pelo nome FINAL (ex.: após vincular, a abertura passa a se
  // chamar `alvo` na releitura). Sem `nome`, usa o nome atual da linha (comportamento original).
  // NF COMPLETA (com a letra da parcela: 5238A ≠ 5238B). Antes usava nfKey (que tira a letra), então
  // baixar/tratar UMA parcela de abertura marcava a GÊMEA de mesmo valor — baixava linha não
  // selecionada e o bloco ficava com diferença. Cada lançamento é individual: a letra tem que entrar.
  // NF COMPLETA (com a letra da parcela: 5238A ≠ 5238B) — distingue parcelas de mesmo valor sem o
  // índice de ocorrência instável (que quebrava o Reabrir). Gêmeas SEM NF de mesmo valor são
  // idênticas de fato: baixam/reabrem juntas (consistente, sem perna solta).
  const nfAb = l => String(l.leitura?.nf ?? '').trim().toUpperCase()
  const chaveAbertura = (l, nome) => `AB·${conta.conta}·${dataAb(l)}·${nfAb(l)}·${baixaTxt(nome != null ? nome : (l.leitura?.entidade || ''))}·${Math.round(((Number(l.debito) || 0) - (Number(l.credito) || 0)) * 100)}`
  // Formato ANTIGO (sem data) — só para reconhecer conferências gravadas ANTES desta mudança,
  // e apenas quando a linha é ÚNICA por esse formato (senão marcaria o gêmeo de novo).
  const chaveAberturaLegacy = l => `AB·${conta.conta}·${nfKey(l.leitura?.nf)}·${baixaTxt(l.leitura?.entidade || '')}·${Math.round(((Number(l.debito) || 0) - (Number(l.credito) || 0)) * 100)}`
  // Chave da BAIXA de abertura SEM o nome (conta·data·NF·valor). O nome é instável — muda com a
  // unificação do vínculo e com prefixos (ex.: CNPJ "63.977.829" colado no nome do pagamento) —,
  // então uma baixa gravada com o nome canônico não era reconhecida na releitura (a linha voltava
  // pro em aberto). A baixa por chave sem nome não depende disso. `chaveAberturaSemNome` converte
  // um item AB· já gravado (com nome) para essa forma, esvaziando o segmento do nome.
  const chaveAbBaixa = l => chaveAbertura(l, '')
  // Chave da baixa de abertura COM o FORNECEDOR (núcleo do nome — estável, ignora sufixo LTDA/CNPJ).
  // Sem isso, dois fornecedores DIFERENTES com mesma data+valor+sem NF (ex.: FLASH 1.000 × LALAMOVE
  // 1.000, ambos 01.06) tinham a MESMA chave sem-nome e baixar um marcava o outro ("conectados").
  // O núcleo separa. O sem-nome vira só um fallback, e só quando é ÚNICO (não recria a colisão).
  const chaveAbBaixaForn = l => chaveAbertura(l, nucleoNome(l.leitura?.entidade || ''))
  const chaveAberturaSemNome = item => { const p = String(item || '').split('·'); return (p[0] === 'AB' && p.length === 6) ? (p[4] = '', p.join('·')) : null }
  // Chave estável de uma linha de razão pelo `item` (conta·data·NF) — igual à gravada na
  // auditoria por registrar()/baixarConexao(). Casa mesmo após reimportar o razão.
  const itemConc = l => `${conta.conta} · ${l.data || ''} · NF ${l.leitura?.nf || '—'}`
  // A chave `item` (conta·data·NF) só é usada quando é ÚNICA na conta — senão (ex.: vários
  // pagamentos no mesmo dia com NF genérica 062026) casaria linhas demais. Só o razao_id
  // (preciso) trata as ambíguas; a chave estável resgata as de NF específica após reimportar.
  const itemCount = {}
  for (const l of lanc) { if (!l._abertura && !l.acerto) { const k = itemConc(l); itemCount[k] = (itemCount[k] || 0) + 1 } }
  const itemUnico = l => itemCount[itemConc(l)] === 1
  // Conferências no formato ANTIGO (sem data) só valem quando a linha é ÚNICA por esse formato —
  // senão marcar uma marcaria a gêmea. Quando há gêmeas, cada uma passa a valer pela chave NOVA.
  const abLegacyCount = {}
  for (const l of lanc) { if (l._abertura) { const k = chaveAberturaLegacy(l); abLegacyCount[k] = (abLegacyCount[k] || 0) + 1 } }
  const legacyAbUnico = l => abLegacyCount[chaveAberturaLegacy(l)] === 1
  // Quantas aberturas compartilham a chave SEM NOME (conta·data·NF·valor). Só reconhecemos a baixa
  // por essa chave (compat com registros antigos) quando é ÚNICA — senão fornecedores diferentes de
  // mesmo valor/data (FLASH × LALAMOVE) colidiriam de novo.
  const abBaixaSemNomeCount = {}
  for (const l of lanc) { if (l._abertura) { const k = chaveAbBaixa(l); abBaixaSemNomeCount[k] = (abBaixaSemNomeCount[k] || 0) + 1 } }
  const abBaixaUnico = l => abBaixaSemNomeCount[chaveAbBaixa(l)] === 1
  const trataAbLegacy = l => legacyAbUnico(l) && tratadosAb.has(chaveAberturaLegacy(l))
  const chaveTrat = l => l.acerto ? String(l.id).replace(/^ac_/, '') : (l._abertura ? chaveAbertura(l) : l.id)
  const jaTratada = l => l._abertura ? (tratadosAb.has(chaveAbertura(l)) || trataAbLegacy(l)) : tratados.has(l.id)
  // Item de "Saldo anterior" ARRASTADO de um mês anterior (esta NÃO é a competência de abertura do
  // cliente): já veio validado do mês fechado — entra como CONFERIDO ("certo"), sem pedir "revisar"
  // nem exigir confirmação para o grupo resolver/cruzar com o pagamento do mês. O usuário ainda pode
  // abrir e corrigir. Na competência de abertura (saldo inicial digitado da carga), NÃO se aplica.
  const aberturaHerdada = l => !!l?._abertura && !abertura.inicial
  // Item HERDADO e JÁ IDENTIFICADO no mês anterior → congelado (espelho). Ver nota em leituraIncerta.
  const herdadoTratado = l => aberturaHerdada(l) && !!l?.leitura?.ident && String(l?.leitura?.entidade || '').trim().length >= 3 && !ehNomeGenerico(l.leitura.entidade)
  const foiConfirmado = l => confirmados.has(chaveTrat(l)) || (l._abertura && confirmados.has(chaveAbBaixaForn(l))) || (l._abertura && abBaixaUnico(l) && confirmados.has(chaveAbBaixa(l))) || (l._abertura && legacyAbUnico(l) && confirmados.has(chaveAberturaLegacy(l))) || (!l._abertura && !l.acerto && itemUnico(l) && confirmados.has(itemConc(l))) // saiu do em aberto (conciliado)
  // VÍNCULO/CONEXÃO manual: o par explícito que o usuário linkou e mandou baixar (zera entre si).
  // SAI SEMPRE do em aberto — não depende do grupo do nome zerar inteiro (o resto do nome pode
  // seguir aberto). É a régua do usuário: "cliquei e conciliei → tem que baixar". Ver ATTENTIVE.
  const ehConexaoManual = l => conexoesManuais.has(chaveTrat(l)) || (l._abertura && conexoesManuais.has(chaveAbBaixaForn(l))) || (l._abertura && abBaixaUnico(l) && conexoesManuais.has(chaveAbBaixa(l))) || (!l._abertura && !l.acerto && itemUnico(l) && conexoesManuais.has(itemConc(l)))
  // REABERTO pelo usuário: um grupo que ZEROU POR NOME (automático) e o usuário mandou reabrir
  // porque não era um par de verdade (NF/valor diferentes). Chave ÚNICA POR LINHA — razão pelo
  // uuid (NUNCA por conta·data·NF: linhas SEM NF colidem e reabriam o que já estava certo);
  // abertura pela chave AB· (valor+nome+data); acerto pelo uuid do acerto.
  const chaveReabrir = l => l._abertura ? chaveAbertura(l) : (l.acerto ? 'ac:' + String(l.id).replace(/^ac_/, '') : 'rz:' + l.id)
  const reaberto = l => conciliadosReabertos.has(chaveReabrir(l))
  // Identidade ESTÁVEL para CONGELAR uma conciliação: razão pelo uuid, abertura pelo _srcRaz
  // (não muda com leitura/nome/matcher) e, sem ele, pela chave AB·; acerto pelo uuid. É o carimbo
  // de "já conciliado" — imune a mudanças de sistema. Ver `congelados`.
  const idCongelar = l => l?._abertura ? ('abs:' + (l._srcRaz != null ? String(l._srcRaz) : chaveAbertura(l))) : (l?.acerto ? 'ac:' + String(l.id).replace(/^ac_/, '') : 'rz:' + (l?.id ?? ''))
  const ehCongelado = l => !reaberto(l) && congelados.has(idCongelar(l))
  useEffect(() => { carregarTratados() }, [compId, conta.conta]) // eslint-disable-line react-hooks/exhaustive-deps
  // CONGELA (grava) as conciliações NOVAS assim que a conta termina de carregar: uma vez conciliado
  // — manual OU automático — não reabre sozinho, nem quando o sistema muda. Aditivo: só grava ids
  // que ainda não estão no congelado; NUNCA remove aqui (só o "Reabrir" tira). Guarda por conta.
  useEffect(() => {
    if (!compId || carregando || processando || periodoFechado) return
    const novos = (congelaveisRef.current || []).filter(x => x && !congelados.has(x))
    if (!novos.length) return
    congelarNovos(novos)
  }, [compId, conta.conta, lanc, carregando, processando, periodoFechado]) // eslint-disable-line react-hooks/exhaustive-deps

  // Contas cujo razão compõe esta linha: a própria conta e — quando ela é SINTÉTICA — todas
  // as analíticas descendentes (o movimento fica nas filhas, não na conta-mãe; sem isso, a
  // sintética mostra saldo mas "Sem lançamentos"). Analítica → só ela mesma.
  async function contasDoRazao() {
    if (!conta.sintetica || !conta.classifRaw) return [conta.conta]
    const { data: pc } = await supabase.from('cargas_cadastro').select('dados')
      .eq('cliente_id', empresaId).eq('tipo', 'plano').order('created_at', { ascending: false }).limit(1).maybeSingle()
    const pref = String(conta.classifRaw)
    const filhas = parsePlano(pc?.dados)
      .filter(p => p.reduzido && !p.sintetica && String(p.classif || '').startsWith(pref) && String(p.classif).length > pref.length)
      .map(p => String(p.reduzido))
    return [...new Set([conta.conta, ...filhas].filter(Boolean))]
  }
  // Lê o razão das contas (paginado — o Supabase corta em 1000 linhas por página).
  async function lerRazaoContas(cid, contas) {
    if (!contas.length) return []
    const SIZE = 1000; let from = 0; const out = []
    for (;;) {
      const { data, error } = await supabase.from('razao')
        .select('id, data, contrapartida, historico, debito, credito, conta')
        .eq('competencia_id', cid).in('conta', contas).order('data').range(from, from + SIZE - 1)
      if (error) break
      out.push(...(data || []))
      if (!data || data.length < SIZE) break
      from += SIZE
    }
    return out
  }

  async function carregarLanc() {
    // guarda o scroll para restaurar depois (só na MESMA conta — troca de conta abre no topo)
    const _ck = `${compId}·${conta.conta}`
    // Âncora de scroll: guarda o FORNECEDOR que está no topo da tela (e a lista dos seguintes, em
    // ordem) + o offset dele. Depois da recarga a gente reposiciona nesse mesmo fornecedor; se ele
    // sumiu (foi baixado/tratado), cai no PRÓXIMO — assim dá pra continuar de onde parou sem rolar.
    if (_ck === contaKeyRef.current && typeof document !== 'undefined') {
      const els = [...document.querySelectorAll('[data-fornec]')]
      let i = els.findIndex(e => e.getBoundingClientRect().bottom > 80)
      if (i < 0) i = els.length - 1
      scrollRef.current = i >= 0 ? { follow: els.slice(i).map(e => e.dataset.fornec), top: els[i].getBoundingClientRect().top } : null
    } else scrollRef.current = null
    contaKeyRef.current = _ck
    setCarregando(true); setProcessando(true)
    const contasRz = await contasDoRazao()
    const [rz, { data: aj }, { data: acs }, abertura, { data: cn }, { data: compInteg }, { data: regraRow }, { data: dispRow }] = await Promise.all([
      lerRazaoContas(compId, contasRz),
      supabase.from('ajuste_leitura').select('razao_id, nf, entidade, historico').eq('competencia_id', compId),
      supabase.from('lancamentos').select('id, data, conta_debito, conta_credito, valor, historico, razao_id, origem, documento').eq('competencia_id', compId),
      composicaoAbertura(empresaId, compId, conta.conta, conta.classifRaw, conta.nome),
      supabase.from('cargas_cadastro').select('dados').eq('cliente_id', empresaId).eq('tipo', 'conciliacao_nomes').order('created_at', { ascending: false }).limit(1).maybeSingle(),
      supabase.from('competencias').select('integracoes').eq('id', compId).maybeSingle(),
      supabase.from('cargas_cadastro').select('dados').eq('cliente_id', empresaId).eq('tipo', 'depara').eq('obs', 'identifica_entidade').order('created_at', { ascending: false }).limit(1).maybeSingle(),
      supabase.from('cargas_cadastro').select('dados').eq('cliente_id', empresaId).eq('tipo', 'depara').eq('obs', 'ident_dispensados').order('created_at', { ascending: false }).limit(1).maybeSingle(),
    ])
    const dispSet = new Set(Array.isArray(dispRow?.dados) ? dispRow.dados : [])
    setIdentDispensados(dispSet)
    // Regras de IDENTIFICAÇÃO aprendidas (de/para "histórico contém <trecho> → nome"): NÃO aplicam
    // sozinhas — geram PROPOSTAS para o usuário confirmar (ver propIdent, mais abaixo). Aprendidas,
    // valem nos próximos meses (viram proposta a cada abertura, até você confirmar).
    const regrasIdentPad = (Array.isArray(regraRow?.dados) ? regraRow.dados : [])
      .map(r => ({ pad: normNome(r.padrao || ''), padOrig: String(r.padrao || ''), nome: String(r.nome || '').trim(), modo: r.modo === 'apos' ? 'apos' : 'fixo' }))
      .filter(r => r.pad.length >= 3 && r.nome)
    // NOME OFICIAL PELA NF (Fiscal): o acumulador do Fiscal traz o fornecedor/cliente da nota
    // bem definido. Monta índice NF → nome (entradas=fornecedores, saídas/serviços=clientes)
    // para identificar as linhas cujo histórico não deu nome. Padrão do sistema p/ todos.
    // Nomes OFICIAIS do fiscal para acertar cliente/fornecedor. Regra: ENTRADAS = FORNECEDORES;
    // SAÍDAS + SERVIÇOS PRESTADOS = CLIENTES. Mantemos os dois SEPARADOS para uma conta de cliente
    // NÃO pegar nome de fornecedor (e vice-versa) — inclusive quando a mesma NF se repete entre um
    // fornecedor e um cliente. Cada lado: índice por NF e lista {tk,nome} para casar por continência
    // (recupera o nome mesmo sem NF, ex.: saídas, onde o histórico vem "sujo").
    const nfCli = {}, nfForn = {}
    const nomesCli = [], nomesForn = []
    const vistosCli = new Set(), vistosForn = new Set()
    const addFis = (nfMap, lista, vistos, nfn, nome) => {
      if (nfn && nome && !nfMap[nfn]) nfMap[nfn] = nome
      if (nome) { const ch = chaveNome(nome); const tk = tokensNome(nome); if (tk.length >= 2 && !vistos.has(ch)) { vistos.add(ch); lista.push({ tk, nome }) } }
    }
    const nfDe = r => String(r.nf ?? '').replace(/\D/g, '').replace(/^0+/, '')
    const nomeDe = r => limparNomeEntidade(String(r.forn ?? '').trim())
    const tiposFis = compInteg?.integracoes?.fiscal?.tipos
    if (tiposFis) {
      for (const r of (tiposFis.entradas?.rows || [])) addFis(nfForn, nomesForn, vistosForn, nfDe(r), nomeDe(r)) // ENTRADAS → fornecedores
      for (const k of ['saidas', 'servicos']) for (const r of (tiposFis[k]?.rows || [])) addFis(nfCli, nomesCli, vistosCli, nfDe(r), nomeDe(r)) // SAÍDAS + SERVIÇOS → clientes
    }
    // Esta conta é de FORNECEDOR ou de CLIENTE? Pelo NOME (tem prioridade — cobre "adiantamento a
    // fornecedor" no ativo e "adiantamento de clientes" no passivo); senão, pela classificação
    // (1 = ativo → cliente; 2 = passivo → fornecedor). Ambíguo → usa os dois (não perde match).
    const nomeCta = baixaTxt(conta.nome || '')
    const d1cta = String(conta.classifRaw || conta.classif || '').replace(/\D/g, '')[0]
    const ehFornCta = /fornecedor|a pagar/.test(nomeCta), ehCliCta = /client|a receber|duplicata/.test(nomeCta)
    const usaForn = (ehFornCta && !ehCliCta) ? true : (ehCliCta && !ehFornCta) ? false : d1cta === '2' ? true : d1cta === '1' ? false : null
    const nfFiscal = usaForn === true ? nfForn : usaForn === false ? nfCli : { ...nfCli, ...nfForn }
    const fiscalNomes = usaForn === true ? nomesForn : usaForn === false ? nomesCli : [...nomesCli, ...nomesForn]
    // Recupera o nome do cliente/fornecedor pelo fiscal por CONTINÊNCIA de tokens: se todos os
    // tokens de um nome do fiscal (>=2 tokens) estão contidos no nome lido do razão, o lido é o
    // fiscal + lixo na frente/atrás → adota o nome limpo do fiscal. Casa o caso das SAÍDAS (sem NF).
    const nomeDoFiscal = ent => {
      const tkE = tokensNome(ent)
      if (tkE.length < 2) return null
      let melhor = null
      for (const f of fiscalNomes) {
        if (f.nome === ent) return ent // já é exatamente o nome do fiscal
        if (f.tk.length >= tkE.length) continue // só recupera quando o fiscal é MAIS curto (subconjunto real)
        if (f.tk.every(t => tkE.includes(t)) && (!melhor || f.tk.length > melhor.tk.length)) melhor = f
      }
      return melhor ? melhor.nome : null
    }
    // APRENDIZADO POR COMPETÊNCIA (mesmo critério do carregarNomes): o que vale nesta tela é o
    // snapshot do MÊS ATUAL (porComp[comp]) — com herança do mês anterior — e NÃO o legado do topo.
    // BUG CORRIGIDO: antes esta tela lia cn.dados.* (topo/legado congelado), mas as correções manuais
    // (nome, NF, apelidos, confiáveis, acerto) são gravadas em porComp[comp] pelo salvarNomes. Logo,
    // tudo que você corrigia salvava mas NÃO aparecia aqui. Agora lê do snapshot certo da competência.
    const _d = (cn?.dados && typeof cn.dados === 'object') ? cn.dados : {}
    const _comp = competencia || '00/0000'
    const _vnum = v => { const m = /^(\d{1,2})\/(\d{4})$/.exec(String(v || '')); return m ? Number(m[2]) * 100 + Number(m[1]) : 0 }
    const _porComp = (_d.porComp && typeof _d.porComp === 'object') ? _d.porComp : {}
    const { porComp: _omitPC, ..._legacyTopo } = _d
    const _temApr = o => o && typeof o === 'object' && ('aliases' in o || 'confiaveis' in o || 'aberturaAjustes' in o || 'acertoNomes' in o || 'parcelamentos' in o || 'unificadosConfirmados' in o || 'isolados' in o)
    let _learn = _temApr(_porComp[_comp]) ? _porComp[_comp] : null
    if (!_learn) { const _p = Object.keys(_porComp).filter(k => _vnum(k) < _vnum(_comp) && _temApr(_porComp[k])).sort((a, b) => _vnum(b) - _vnum(a))[0]; _learn = _p ? _porComp[_p] : _legacyTopo }
    // APELIDOS: renomeia o nome lido pelo nome correto (vale p/ saldo inicial e razão).
    const aliasMap = (_learn?.aliases && typeof _learn.aliases === 'object') ? _learn.aliases : {}
    // VÍNCULO MANUAL: apelidos que o usuário forçou (botão "Vincular") — aplicados SEM a trava
    // do "mesmo cliente", porque foi uma ordem explícita de juntar dois nomes num grupo só.
    const aliasForcadoMap = (_learn?.aliasesForcados && typeof _learn.aliasesForcados === 'object') ? _learn.aliasesForcados : {}
    // Nomes CONFIÁVEIS do cliente → quem bate sobe para conf 'alta' (não pede revisão).
    const confSet = new Set(((_learn?.confiaveis) || []).map(chaveNome))
    // Ajustes por item de saldo inicial (NF/nome/histórico) — não têm razao_id.
    const aberAjMap = (_learn?.aberturaAjustes && typeof _learn.aberturaAjustes === 'object') ? _learn.aberturaAjustes : {}
    // RESGATE do nome manual do saldo anterior quando o _srcRaz mudou (ex.: o razão do mês ANTERIOR
    // foi reimportado → os ids da origem mudaram → a chave POR LINHA `…·srcRaz` não casa mais e o
    // nome que o usuário escreveu ficava órfão, voltando para "(não identificado)"). Indexa também
    // pela chave-BASE (conta·data·valor·nomeOrig, SEM o srcRaz): o nome manual sobrevive à troca de
    // razão. Regra de ouro: o que foi corrigido à mão sempre prevalece. Prefere entidade não-genérica.
    const aberAjBaseMap = {}
    for (const [k, v] of Object.entries(aberAjMap)) {
      const parts = String(k).split('·')
      const base = parts.length > 4 ? parts.slice(0, 4).join('·') : k
      const atual = aberAjBaseMap[base]
      const entNovo = v && typeof v === 'object' ? String(v.entidade || '').trim() : ''
      const entAtual = atual && typeof atual === 'object' ? String(atual.entidade || '').trim() : ''
      if (!atual || (entNovo && !entAtual) || (entNovo && ehNomeGenerico(entAtual) && !ehNomeGenerico(entNovo))) aberAjBaseMap[base] = v
    }
    // RESGATE mais forte: o nomeOrig na chave vem da LEITURA do histórico, que pode MUDAR (ex.: o
    // mesmo título ora lido "ADIANTAMENTO DE CLIENTES", ora "ADIANTAMENTO CLIENTES TOPLIFE …") — aí
    // nem a chave-base casa e a correção manual some. Indexa também por conta·data·valor (SEM o nome),
    // que é estável. Só aplica quando NÃO há conflito (duas entidades não-genéricas diferentes pro
    // mesmo valor); nesse caso deixa o fluxo normal decidir. Regra de ouro: o manual prevalece.
    // Como a ordem das chaves no objeto é a ordem de GRAVAÇÃO, a última entrada de cada valor é a
    // correção MAIS RECENTE. Regra de ouro: o manual mais recente prevalece. Então, no empate de
    // nomes (mesmo valor, nomes diferentes de tentativas antigas), o ÚLTIMO vence — nunca "desiste".
    // Só não deixa um nome GENÉRICO sobrescrever um nome real já registrado para o mesmo valor.
    const aberAjByValor = {}
    for (const [k, v] of Object.entries(aberAjMap)) {
      const parts = String(k).split('·')
      if (parts.length < 4) continue // legacy sem data não entra (ambíguo demais)
      const vk = parts.slice(0, 3).join('·') // conta·data·valCents
      const ent = v && typeof v === 'object' ? String(v.entidade || '').trim() : ''
      const nf = v && typeof v === 'object' && v.nf != null ? String(v.nf).trim() : ''
      if (!ent && !nf) continue
      const cur = aberAjByValor[vk] || (aberAjByValor[vk] = {})
      if (nf) cur.nf = nf // NF: a mais recente (serve pra correção SÓ de NF)
      if (ent) {
        const curEnt = String(cur.entidade || '').trim()
        // último vence, EXCETO genérico tentando cobrir um nome real já posto.
        if (!curEnt || !(ehNomeGenerico(ent) && !ehNomeGenerico(curEnt))) cur.entidade = ent
      }
    }
    // Nome de fornecedor dado a um lançamento de acerto (por uuid) — "Corrigir fornecedor".
    const acNomesMap = (_learn?.acertoNomes && typeof _learn.acertoNomes === 'object') ? _learn.acertoNomes : {}
    const bump = l => {
      if (!l?.leitura) return l
      let leitura = l.leitura, hist = l.historico
      // Saldo inicial: guarda o nome ORIGINAL (para a chave estável) e aplica o ajuste salvo.
      let manualAbert = false
      if (l._abertura) {
        const orig = l._origEntidade || leitura.entidade
        l = { ...l, _origEntidade: orig }
        const valCents = Math.round(((Number(l.debito) || 0) - (Number(l.credito) || 0)) * 100)
        const dtAb = (l.data && l.data !== 'abertura') ? String(l.data) : ''
        const kNome = chaveNome(orig)
        // Chave NOVA (com data) = individual por linha. Fallback para a chave ANTIGA (sem data) só
        // quando ela é ÚNICA entre as aberturas (não há gêmea de mesmo valor+nome): preserva ajustes
        // salvos antes desta mudança sem reintroduzir a colisão que mexia na linha-gêmea.
        const kNovo = `${conta.conta}·${dtAb}·${valCents}·${kNome}`
        const kAntigo = `${conta.conta}·${valCents}·${kNome}`
        // POR LINHA (com _srcRaz) primeiro — cada título tem sua própria NF; depois cai nas chaves
        // antigas (compat com ajustes salvos antes do _srcRaz).
        const kPorLinha = l._srcRaz ? `${kNovo}·${l._srcRaz}` : null
        const kValor = `${conta.conta}·${dtAb}·${valCents}` // conta·data·valor (sem o nome lido)
        const ovValor = dtAb ? aberAjByValor[kValor] : undefined
        const ov = (kPorLinha && aberAjMap[kPorLinha]) || aberAjMap[kNovo] || aberAjBaseMap[kNovo]
          || (ovValor && (ovValor.entidade || ovValor.nf) ? ovValor : undefined)
          || ((abUndatedCount[kAntigo] || 0) <= 1 ? aberAjMap[kAntigo] : undefined)
        if (ov) {
          // IGNORA override de nome GENÉRICO (ex.: "VALOR REF. TRANSF. CARTÃO", "Saldo anterior ·
          // X", "Reclassificação ·"): esses forçavam o título para um rótulo que embolava vários
          // fornecedores. Nesse caso mantém o nome LIDO de verdade e deixa o fluxo normal (fiscal/
          // apelido) agir. nf/histórico do override continuam valendo.
          const entOk = ov.entidade && !ehNomeGenerico(ov.entidade)
          leitura = { ...leitura, entidade: entOk ? ov.entidade : leitura.entidade, nf: (ov.nf != null && ov.nf !== '') ? semZerosNf(ov.nf) : leitura.nf, ident: entOk ? true : leitura.ident }
          if (ov.historico) hist = ov.historico
          if (entOk) manualAbert = true
        }
        // Saldo anterior cuja ORIGEM é um ACERTO (juros/reclassificação do mês passado — _srcRaz
        // "ac_<uuid>"): a correção de NOME pode ter sido salva em acertoNomes[uuid] (contexto de
        // acerto). Aqui, como saldo anterior, aplica esse nome também — senão a correção manual
        // some. (Só se ainda não veio um nome manual do aberturaAj.)
        if (!manualAbert && String(l._srcRaz || '').startsWith('ac_')) {
          const nomeAc = acNomesMap[String(l._srcRaz).slice(3)]
          if (nomeAc && !ehNomeGenerico(nomeAc)) { leitura = { ...leitura, entidade: nomeAc, ident: true }; manualAbert = true }
        }
      } else if (!l.acerto && !leitura.ajustado) {
        // RAZÃO (não saldo anterior, sem ajuste de leitura próprio): HERDA a correção manual que
        // você fez por conta·data·valor no contexto de SALDO ANTERIOR (mês seguinte). Assim o que
        // você corrige num mês vale no outro — a correção manual prevalece nos dois contextos.
        // Só PREENCHE o que falta: NF vazia e nome ainda não identificado (não sobrescreve leitura boa).
        const valCents = Math.round(((Number(l.debito) || 0) - (Number(l.credito) || 0)) * 100)
        const dtR = (l.data && l.data !== 'abertura') ? String(l.data) : ''
        const ovR = dtR ? aberAjByValor[`${conta.conta}·${dtR}·${valCents}`] : undefined
        if (ovR) {
          if ((!leitura.nf || leitura.nf === '') && ovR.nf) leitura = { ...leitura, nf: semZerosNf(ovR.nf) }
          if (!leitura.ident && ovR.entidade && !ehNomeGenerico(ovR.entidade)) { leitura = { ...leitura, entidade: ovR.entidade, ident: true }; manualAbert = true }
        }
      }
      // Nome OFICIAL do Fiscal pela NF: é o nome da nota, então SOBREPÕE a leitura do histórico
      // (ex.: "COFINS MIRAGE ..." → nome correto do fiscal). Só não sobrepõe um ajuste manual
      // do saldo inicial; apelidos (renomear em todo lugar) ainda vêm depois.
      // NÃO casa por NF quando o valor é COMPETÊNCIA (ex.: "062026" = 06/2026) — não é nota.
      // Sem isto, várias linhas de saldo anterior de clientes DIFERENTES (todas "NF 062026")
      // pegavam o mesmo nome do índice fiscal e viravam UM bloco só.
      if (leitura.nf && !manualAbert && !leitura.ajustado && !ehCompetencia(leitura.nf)) {
        const nfn = String(leitura.nf).replace(/\D/g, '').replace(/^0+/, '')
        const fn = nfn && nfFiscal[nfn]
        if (fn) leitura = { ...leitura, entidade: fn, ident: true }
      }
      // Sem casar por NF (típico das SAÍDAS/clientes, que não têm NF na planilha fiscal):
      // se o nome lido CONTÉM um nome oficial do fiscal, adota o do fiscal (limpo). Assim o
      // "REVENDA DE MERCADORIA – REDES/FACHADEIRO HM 26 …" vira "HM 26 …". Não mexe em ajuste manual.
      if (!manualAbert && !leitura.ajustado && leitura.entidade) {
        const rec = nomeDoFiscal(leitura.entidade)
        if (rec && rec !== leitura.entidade) leitura = { ...leitura, entidade: rec, ident: true }
      }
      // Apelido normal (só MESMO cliente) + vínculo MANUAL forçado (mesmo entre nomes diferentes),
      // com a CORREÇÃO manual da própria linha SOBERANA sobre o forçado (linha corrigida sai da
      // união). Lógica única e provada em conciliacaoCore.resolverEntidade (testes: bug #2 + G).
      if (leitura.entidade) {
        const ent = resolverEntidade(leitura.entidade, { corrigido: manualAbert || !!leitura.ajustado, aliasNormal: aliasMap, aliasForcado: aliasForcadoMap })
        if (ent && ent !== leitura.entidade) leitura = { ...leitura, entidade: ent, ident: true }
      }
      // Rede de segurança: seja qual for a origem do nome (histórico, fiscal, alias), tira
      // prefixo de tipo de conta / imposto colado no começo (ex.: "ADIANTAMENTO DE CLIENTES …").
      if (leitura.entidade) { const limpo = limparNomeEntidade(leitura.entidade); if (limpo && limpo !== leitura.entidade) leitura = { ...leitura, entidade: limpo } }
      // Recalcula a confiança após ajustes (nome + NF = alta).
      if (leitura.ident && leitura.entidade && ((leitura.nf && leitura.entidade.length >= 4) || confSet.has(chaveNome(leitura.entidade))) && leitura.conf !== 'alta') leitura = { ...leitura, conf: 'alta', confiavel: !leitura.nf }
      return (leitura === l.leitura && hist === l.historico) ? l : { ...l, leitura, historico: hist }
    }
    const ajById = {}; for (const a of (aj || [])) ajById[a.razao_id] = a
    // Linhas do razão já processadas (com nome lido) e um mapa razao_id → cliente lido — para
    // um acerto/reclassificação (que aponta para o razão pelo razao_id) HERDAR o cliente da
    // linha original e agrupar junto dela (o par zera; senão cai em "não identificado").
    const rzProc = (rz || []).map(l => bump(aplicarAjuste(l, ajById[l.id])))
    const clientePorRazao = {}
    for (const l of rzProc) { if (l.id != null && l.leitura?.ident && String(l.leitura.entidade || '').trim()) clientePorRazao[l.id] = l.leitura.entidade.trim() }
    // Correções pendentes (estornos/acertos) que tocam ESTA conta entram na composição
    // como lançamentos: o estorno aparece aqui e casa por NF com a baixa original → zera
    // (aparece em "Conciliados") e a contrapartida fica demonstrada nas duas contas.
    const acertoLancs = (acs || [])
      .filter(a => String(a.conta_debito) === String(conta.conta) || String(a.conta_credito) === String(conta.conta))
      .map(a => {
        const ehDeb = String(a.conta_debito) === String(conta.conta)
        const base = aplicarAjuste({
          id: 'ac_' + a.id, data: a.data,
          contrapartida: ehDeb ? a.conta_credito : a.conta_debito,
          historico: a.historico,
          debito: ehDeb ? (Number(a.valor) || 0) : 0,
          credito: ehDeb ? 0 : (Number(a.valor) || 0),
        }, null)
        // NF do acerto: se o histórico não trouxe número, usa o campo `documento` do lançamento
        // (é onde o usuário grava a NF pelo modal "Lançamento já tratado" → Salvar NF). Assim o
        // acerto passa a casar por número (baixa/relatório) mesmo sem NF no texto.
        if (!nfKey(base.leitura?.nf) && a.documento) { const nfDoc = String(a.documento).replace(/^\s*NF\.?\s*/i, '').trim(); if (nfKey(nfDoc)) base.leitura = { ...base.leitura, nf: nfDoc } }
        // Nome atribuído a este acerto ("Corrigir fornecedor") tem prioridade; senão, herda o
        // cliente da linha do razão que a correção estorna (pelo razao_id).
        const nomeAc = acNomesMap[a.id] || (a.razao_id ? clientePorRazao[a.razao_id] : '')
        if (nomeAc) base.leitura = { ...base.leitura, entidade: nomeAc, ident: true, conf: 'alta' }
        return { ...base, acerto: true, origem: a.origem || null, razaoRef: a.razao_id || null }
      })
    // DEDUP de abertura idêntica: duas linhas "Saldo anterior" com a MESMA NF + mesmo cliente +
    // mesmo valor são a MESMA nota duplicada na carga inicial — mantém UMA só (senão o saldo conta
    // a nota duas vezes). Só quando há NF: SEM NF cada linha é individual (títulos distintos de
    // mesmo valor). NF diferente (ex.: 3232 × 3255) NUNCA junta — respeita a regra abaixo.
    // Dedup só de DUPLICATA EXATA (a mesma nota importada 2x): mesma NF **exata** (com a letra da
    // parcela, ex.: 186008A ≠ 186008B) + mesmo fornecedor + mesmo valor + mesma data. NÃO usa nfKey
    // (que tira zeros/letra) — senão colapsava PARCELAS distintas da mesma NF e perdia saldo inicial.
    // NÃO deduplicar a abertura: se o mês anterior tem 3 lançamentos com a MESMA NF (parcelas
    // 16557A/B/C que o parser lê como "16557"), os 3 são títulos REAIS e TODOS têm que arrastar —
    // colapsar por NF·valor·nome·data derrubava parcelas legítimas e o saldo inicial vinha curto
    // (ex.: −192k em julho). O `itensAbertosConta` já entrega 1 item por linha real do razão.
    const aberturaTodos = (abertura || [])
    // Quantas aberturas compartilham cada chave ANTIGA (sem data) — usado pelo `bump` para só
    // aplicar o ajuste no formato antigo quando NÃO há gêmea (senão a colisão voltaria).
    const abUndatedCount = {}
    for (const a of aberturaTodos) {
      const kk = `${conta.conta}·${Math.round(((Number(a.debito) || 0) - (Number(a.credito) || 0)) * 100)}·${chaveNome(a.leitura?.entidade || '')}`
      abUndatedCount[kk] = (abUndatedCount[kk] || 0) + 1
    }
    // Títulos de abertura (saldo anterior) primeiro; depois o movimento do mês; por fim os acertos.
    // `_uid` = identificador ÚNICO por linha (índice). A seleção do checkbox (baixa manual) é
    // por linha, então NUNCA pode agrupar por valor+nome como o sepKey faz — senão marcar uma
    // nota marca outra de mesmo valor (ex.: duas aberturas de R$ 7.385,96, NF 3232 e 3255).
    const _todas = [...aberturaTodos.map(a => bump({ ...a, _abertura: true })), ...rzProc, ...acertoLancs]
    const lancComUid = _todas.map((l, i) => ({ ...l, _uid: `u${i}` }))
    setLanc(lancComUid)
    // PROPOSTAS de identificação (regras aprendidas): as linhas AINDA sem nome cujo histórico
    // CONTÉM o trecho de uma regra viram SUGESTÃO — o usuário revisa e confirma (não aplica sozinho).
    if (regrasIdentPad.length && ehPorEntidade(conta.nome)) {
      const idDisp = l => l._abertura ? 'ab:' + chaveAberturaAj(l) : (l.acerto ? 'ac:' + String(l.id).replace(/^ac_/, '') : 'rz:' + String(l.id))
      const itens = []
      for (const l of lancComUid) {
        if (dispSet.has(idDisp(l))) continue // você já disse "não" para esta linha
        if (herdadoTratado(l)) continue // saldo anterior já identificado no mês passado — não re-sugere
        const jaIdent = l.leitura?.ident && String(l.leitura.entidade || '').trim()
        const hu = normNome(l.historico || '')
        const rg = regrasIdentPad.find(r => hu.includes(r.pad))
        if (!rg) continue
        if (rg.modo === 'apos') {
          // 'apos': o trecho é um PREFIXO — cada linha tem SEU fornecedor (o nome depois do trecho).
          // Propõe corrigir em lote os que caíram agrupados ERRADO (ex.: várias linhas viradas
          // "ISAAC RUBINSTEIN" por apelido antigo, mas o histórico é GUSTAVO/YURI/DOCUSIGN…).
          const nome = nomeAposTrecho(l.historico || '', rg.padOrig)
          if (!nome) continue
          if (jaIdent) {
            const ent = l.leitura.entidade
            // NÃO propõe o que já está no FORNECEDOR CERTO (mesmo com "sujeira" na string) nem o que
            // você já resolveu à MÃO (juntou/confirmou/corrigiu) — "se eu já juntei, não tem o que
            // corrigir". Só propõe quando o nome-após é um fornecedor DIFERENTE do atual.
            if (chaveNome(nome) === chaveNome(ent)) continue
            if (mesmoCliente(tokensNome(nome), tokensNome(ent))) continue
            if (jaTratada(l) || foiConfirmado(l)) continue
          }
          itens.push({ l, nome })
        } else if (!jaIdent) {
          // 'fixo': aplica o nome fixo — só nas linhas AINDA sem nome (não mexe em quem já tem).
          if (rg.nome) itens.push({ l, nome: rg.nome })
        }
      }
      if (itens.length) { setPropIdent({ itens }); setSelPropIdent(new Set(itens.map((_, i) => i))) }
      else setPropIdent(null)
    } else setPropIdent(null)
    setCarregando(false); setProcessando(false)
  }
  useEffect(() => { carregarLanc() }, [compId, conta.conta]) // eslint-disable-line react-hooks/exhaustive-deps

  // Esta competência é a de ABERTURA do cliente? (só nela o "Saldo anterior" vem da carga
  // inicial e pode ser excluído aqui). Guarda também se a abertura está fechada (trava).
  useEffect(() => {
    let ativo = true
    ;(async () => {
      const inicial = await ehCompetenciaInicial(empresaId, compId)
      let fechada = false
      if (inicial) { const ab = await aberturaComp(empresaId, competencia); fechada = !!ab.fechada }
      if (ativo) setAbertura({ inicial, fechada })
    })()
    // Status DESTA competência (o mês conciliado): FECHADO → tela somente leitura.
    ;(async () => {
      const { data } = await supabase.from('competencias').select('status').eq('id', compId).maybeSingle()
      if (ativo) setPeriodoFechado(String(data?.status || '').toLowerCase() === 'fechado')
    })()
    return () => { ativo = false }
  }, [empresaId, compId, competencia])

  // Exclui a linha do saldo inicial (Saldo anterior) da carga inicial — para tirar um
  // duplicado sem ir à Base de Informações. Trava se a abertura estiver fechada.
  async function excluirAbertura(l) {
    if (bloqueadoFechado()) return
    if (abertura.fechada) { setMsg('A competência de abertura está FECHADA — reabra-a para excluir o saldo inicial.'); return }
    const valor = (Number(l.debito) || 0) - (Number(l.credito) || 0)
    const cliente = String(l._origEntidade ?? l.leitura?.entidade ?? '').trim()
    const dataISOalvo = (l.data && l.data !== 'abertura') ? l.data : ''
    if (!window.confirm(`Excluir esta linha do saldo inicial?\n\n${cliente || '(sem nome)'}${dataISOalvo ? ' · ' + dataISOalvo : ''} · ${money(Math.abs(valor))}\n\nA linha sai da carga inicial (você pode subir de novo em Base de Informações).`)) return
    try {
      const r = await excluirLinhaAbertura(empresaId, { conta: conta.conta, classifRaw: conta.classifRaw, valor, cliente, data: dataISOalvo }, usuario)
      if (!r.removidas) { setMsg('Não encontrei essa linha na carga inicial (pode já ter sido removida).'); return }
      setMsg('Linha do saldo inicial excluída.')
      carregarLanc(); onMudou && onMudou()
    } catch (e) { setMsg(e.message) }
  }

  // Razão inteiro da competência, indexado por partida (mesma data + histórico),
  // para descobrir a contrapartida (a(s) conta(s) do lado oposto de cada lançamento).
  useEffect(() => {
    if (!compId) return
    lerTudo(() => supabase.from('razao').select('data, conta, historico, debito, credito').eq('competencia_id', compId))
      .then(data => {
        const idx = {}
        for (const r of (data || [])) { const k = `${r.data || ''}|${r.historico || ''}`; (idx[k] = idx[k] || []).push(r) }
        setPartidas(idx)
      })
  }, [compId])

  useEffect(() => {
    supabase.from('cargas_cadastro').select('dados').eq('cliente_id', empresaId).eq('tipo', 'plano')
      .order('created_at', { ascending: false }).limit(1).maybeSingle()
      .then(({ data }) => setPlano(parsePlano(data?.dados).map(p => ({ cod: p.reduzido, nome: p.nome, classif: p.classif, sintetica: p.sintetica })).filter(p => p.cod)))
  }, [empresaId])

  const planoMap = Object.fromEntries(plano.map(p => [p.cod, p.nome]))
  // Redutora por herança: sintética-mãe redutora (ex.: "(–) Depreciações") → a analítica
  // herda a natureza, então saldo invertido é normal e não vira alerta.
  const digCl = s => String(s ?? '').replace(/\D/g, '')
  const prefixosRedutores = plano.filter(p => p.sintetica && ehRedutora(p.nome)).map(p => digCl(p.classif)).filter(Boolean)
  const herdaRedutoraConta = c => { const cr = digCl(c.classifRaw || c.classif); return !!cr && prefixosRedutores.some(sr => cr.length > sr.length && cr.startsWith(sr)) }

  // Natureza pela classificação: Ativo (1) é devedora (clientes); Passivo (2) credora (fornecedores).
  const natCredito = String(conta.classifRaw || conta.classif || '').replace(/\D/g, '')[0] === '2'
  // Rótulo (cliente/fornecedor) pelo NOME da conta — não pela natureza. "Adiantamento a
  // fornecedor" é ATIVO (devedor), mas é conta de FORNECEDOR; "adiantamento de clientes" é
  // passivo, mas é de CLIENTE. Só cai na natureza quando o nome não deixa claro.
  const nomeCtaLab = baixaTxt(conta.nome || '')
  const ehFornLab = /fornecedor|a pagar/.test(nomeCtaLab), ehCliLab = /client|a receber|duplicata/.test(nomeCtaLab)
  const lab = (ehFornLab && !ehCliLab) ? 'fornecedor' : (ehCliLab && !ehFornLab) ? 'cliente' : (natCredito ? 'fornecedor' : 'cliente')
  const ov = l => natCredito ? ((Number(l.credito) || 0) - (Number(l.debito) || 0)) : ((Number(l.debito) || 0) - (Number(l.credito) || 0))

  // Contrapartida de um lançamento: usa a informada no razão (quando preenchida);
  // senão infere pela partida dobrada (contas do lado oposto na mesma data+histórico).
  function contraDe(l) {
    const imp = String(l.contrapartida ?? '').trim()
    if (imp && !/^0+([.,]0+)?$/.test(imp.replace(/\./g, ''))) return [imp]
    const part = partidas[`${l.data || ''}|${l.historico || ''}`] || []
    const ehDeb = Number(l.debito) > 0.005
    const contras = part.filter(r => (ehDeb ? Number(r.credito) > 0.005 : Number(r.debito) > 0.005) && String(r.conta) !== String(conta.conta))
    return [...new Set(contras.map(r => String(r.conta)))]
  }

  // `somaComp`, `dif` e a amarração da abertura são definidos MAIS ABAIXO (depois de saber se a conta
  // é de ENTIDADE), sobre a composição EM ABERTO de fato exibida/exportada (emAbertoEff) — não sobre
  // TODOS os lançamentos (que somam o saldo trivialmente e diziam "bate" mesmo sem bater).

  // Resíduo da NF do lançamento (D - C de todos os lançamentos da mesma NF) — usado para
  // tratar a diferença como desconto/juros quando NF e cliente batem mas o valor não.
  function residuoNF(l) {
    const k = nfKey(l?.leitura?.nf)
    if (!k) return 0
    const mesmos = lanc.filter(x => nfKey(x.leitura?.nf) === k)
    const temD = mesmos.some(x => Number(x.debito) > 0.005), temC = mesmos.some(x => Number(x.credito) > 0.005)
    if (!temD || !temC) return 0 // só faz sentido quando a NF tem os dois lados
    return mesmos.reduce((s, x) => s + (Number(x.debito) || 0) - (Number(x.credito) || 0), 0)
  }

  // Conciliação por NF + cliente: tira do "em aberto" o que já se baixou (mesma NF, cliente bate).
  // Modo "por nome": automático quando o nome indica cliente/fornecedor/adiantamento, OU forçado
  // pelo usuário nesta conta (modoPorNome). Contas amarradas por saldo (banco) não entram.
  const forcadoPN = modoPorNome[conta.conta]
  // Precedência: config manual da conta (entidadeConf, definida na lista) > botão "Por nome" desta
  // sessão (forcadoPN) > automático pelo nome. Conta de saldo nunca é "por nome".
  const ehEntidadeConta = (entidadeConf != null ? entidadeConf : (forcadoPN != null ? forcadoPN : ehPorEntidade(conta.nome))) && tipoCta !== 'saldo'
  // Conta "Só saldo" (banco/estoque): mostra TUDO que está lançado no mês, SEM confrontar/baixar
  // (sem seleção, sem "Baixar") — o saldo é o que vale; para o mês seguinte arrasta só o saldo.
  const ehSaldoConta = tipoCta === 'saldo'
  async function alternarPorNome() {
    const atual = forcadoPN != null ? forcadoPN : ehPorEntidade(conta.nome)
    const novo = { ...modoPorNome, [conta.conta]: !atual }
    setModoPorNome(novo)
    await salvarNomes(nomesConf, nomesIsolados, nomesAlias, aberturaAj, acertoNomes, baixasReabertas, sugestoesRejeitadas, novo)
    carregarLanc()
  }
  // NFs que o usuário reabriu (puxou de volta para o em aberto) NESTA conta — não baixa de novo.
  const pref = `${conta.conta}·`
  const nfsReabertas = new Set([...baixasReabertas].filter(k => k.startsWith(pref)).map(k => k.slice(pref.length)))
  const { baixados, aproximadas } = ehEntidadeConta ? baixadosPorNF(lanc, nfsReabertas) : { baixados: new Set(), aproximadas: [] }
  // Linha REABERTA pelo usuário não volta a baixar por NENHUM automático (nem por NF): tira do
  // conjunto de baixados. Assim o "Reabrir" cola mesmo quando a linha também casava por NF.
  for (const l of lanc) if (reaberto(l)) baixados.delete(l)
  // AUTO-BAIXA POR BLOCO (regra do usuário): "considere o BLOCO ao validar o fornecedor — se a NF
  // e o valor são iguais e estão no MESMO bloco, pode baixar". `baixadosPorNF` exige que o NOME de
  // CADA linha case por si (mesmoCliente), o que falha quando o pagamento vem com histórico ruidoso.
  // Aqui usamos a MESMA regra que forma os blocos (agruparPorCliente = mesmoFornecedor, inclui
  // núcleo/união): dentro de cada bloco, casa a MESMA NF e baixa o par que ZERA. Assim título e
  // pagamento do mesmo fornecedor/nota conciliam sozinhos mesmo com o nome escrito diferente.
  // Respeita as NFs reabertas à mão (não baixa de novo) e só vale em conta de entidade.
  if (ehEntidadeConta) {
    const cand = lanc.filter(l => !baixados.has(l) && !reaberto(l) && Math.abs(ov(l)) >= 0.005
      && (l.leitura?.ident || l._abertura || l.acerto)
      && nfKey(l.leitura?.nf) && !nfsReabertas.has(nfKey(l.leitura?.nf)))
    for (const bloco of agruparPorCliente(cand)) {
      if (bloco.cliente === '(não identificado)') continue
      const porNFb = {}
      for (const l of bloco.lancs) { const k = nfKey(l.leitura?.nf); (porNFb[k] = porNFb[k] || []).push(l) }
      for (const k in porNFb) {
        const grp = porNFb[k]
        const temD = grp.some(l => Number(l.debito) > 0.005), temC = grp.some(l => Number(l.credito) > 0.005)
        if (temD && temC && Math.abs(grp.reduce((s, l) => s + ov(l), 0)) < 0.005) for (const l of grp) baixados.add(l)
      }
    }
  }

  // Correção que se ANULA com a origem: o lançamento de acerto (estorno/reclassificação)
  // aponta para a linha original que corrige (razaoRef → id). Quando os dois se anulam
  // NESTA conta, o par é conciliado AUTOMATICAMENTE — ambos saem do "em aberto" e vão para
  // os Conciliados (sem baixa manual, sem virar uma linha nova de cliente/fornecedor).
  const porIdLanc = {}; for (const l of lanc) if (l.id != null) porIdLanc[l.id] = l
  const autoConc = new Set()
  for (const l of lanc) {
    if (!l.acerto || !l.razaoRef) continue
    const orig = porIdLanc[l.razaoRef]
    if (!orig || autoConc.has(l)) continue
    const soma = ((Number(l.debito) || 0) - (Number(l.credito) || 0)) + ((Number(orig.debito) || 0) - (Number(orig.credito) || 0))
    if (Math.abs(soma) < 0.005) { autoConc.add(l); autoConc.add(orig) }
  }

  // Reconhece "cartão de crédito" pela expressão no histórico OU no nome da contrapartida —
  // para juntar esses lançamentos num grupo só (em vez de espalhados no "não identificado").
  const semAcento = s => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '')
  const ehCartaoCredito = l => {
    const contras = (contraDe(l) || []).map(c => planoMap[c] || '').join(' ')
    return /cartao\s+de\s+credito/.test(semAcento(`${l.historico || ''} ${contras}`))
  }
  // REGRA DO USUÁRIO: "não deixar baixar/conciliar com diferença", MAS a baixa PARCIAL vale (posso
  // baixar o par NF 28 mesmo com a NF 29 em aberto no mesmo bloco). Numa conta de ENTIDADE, uma
  // conexão manual só CONCILIA a PARTE que realmente ZERA — casa débito × crédito de VALOR igual
  // dentro do bloco do fornecedor: os pares que se anulam ficam conciliados; a SOBRA sem par volta
  // pro em aberto (nada baixa com diferença). Se o bloco INTEIRO já zera (inclui desconto/juros de
  // valores diferentes), honra tudo. Contas NÃO-entidade mantêm o comportamento antigo.
  const manualCand = ehEntidadeConta ? lanc.filter(l => ehConexaoManual(l) && Math.abs(ov(l)) >= 0.005) : []
  const manualHonrado = new Set()
  for (const b of agruparPorCliente(manualCand)) {
    const net = b.lancs.reduce((s, l) => s + ov(l), 0)
    if (Math.abs(net) < 0.005) { for (const l of b.lancs) manualHonrado.add(l); continue }
    // Bloco não zera no total → casa pares D×C de VALOR igual; o que casar é honrado, a sobra fica.
    const credPorValor = new Map()   // centavos -> fila de créditos daquele valor
    for (const l of b.lancs) if (ov(l) < -0.005) { const k = Math.round(Math.abs(ov(l)) * 100); (credPorValor.get(k) || credPorValor.set(k, []).get(k)).push(l) }
    for (const l of b.lancs) {
      if (ov(l) <= 0.005) continue
      const fila = credPorValor.get(Math.round(ov(l) * 100))
      if (fila && fila.length) { manualHonrado.add(l); manualHonrado.add(fila.shift()) }
    }
  }
  // Agrupa só o que está EM ABERTO (não baixado) por nome; incerto cai em "(não identificado)".
  const grupos = {}, nomes = [], nomeExib = {}, sepKeys = new Set()
  for (const l of lanc) {
    // baixado por NF / autoConc → já saiu. O CONFIRMADO em lote: em contas NÃO-entidade sai
    // direto; em contas de ENTIDADE ele ENTRA no agrupamento para reverificar se o grupo do nome
    // REALMENTE zerou (link vira união forçada e zera junto; saldo inicial sem par NÃO zera →
    // volta pro em aberto). Ver conciliacaoCore.classificarGrupos (bug #1) e testes A/F.
    if (ehCongelado(l) || baixados.has(l) || (ehEntidadeConta ? manualHonrado.has(l) : ehConexaoManual(l)) || (foiConfirmado(l) && !ehEntidadeConta) || autoConc.has(l)) continue
    if (Math.abs(ov(l)) < 0.005) continue
    const ent = l.leitura.ident && l.leitura.entidade ? l.leitura.entidade
      : ehCartaoCredito(l) ? 'Cartão de crédito' : '(não identificado)'
    // Linha DESVINCULADA (separada): fica SEMPRE no seu próprio grupo, seja qual for o nome/
    // apelido — chave única (nome + id da linha); o nome exibido é só o nome.
    const sep = ent !== '(não identificado)' && separados.has(sepKey(l))
    const key = sep ? `${ent} · ${sepKey(l)}` : ent
    if (sep) sepKeys.add(key)
    nomeExib[key] = ent
    if (!grupos[key]) { grupos[key] = []; nomes.push(key) }
    grupos[key].push(l)
  }
  // Unifica nomes parecidos (mesmo cliente escrito de formas diferentes) em um cluster.
  const ehSep = k => sepKeys.has(k)
  const idents = nomes.filter(k => nomeExib[k] !== '(não identificado)')
  const tk = Object.fromEntries(idents.map(k => [k, tokensNome(nomeExib[k])]))
  // Agrupa por nome. Em vez de comparar cada nome com TODOS os clusters (O(n²) — travava as
  // contas grandes, tipo os ~1300 clientes da Metroform), indexa os clusters por token distintivo
  // e por núcleo: só compara com os candidatos que compartilham um token/núcleo (mesmoFornecedor
  // exige isso). O resultado é idêntico — a busca é que fica muito mais barata. Os candidatos são
  // visitados em ordem de criação (índice crescente) para casar no MESMO cluster que a busca linear.
  const clusters = []
  const idxTok = new Map()   // token distintivo → Set de índices de cluster (não isolados)
  const idxNuc = new Map()   // núcleo → índice do 1º cluster com aquele núcleo
  const indexar = (ci, k) => {
    for (const t of tk[k]) { let s = idxTok.get(t); if (!s) { s = new Set(); idxTok.set(t, s) } s.add(ci) }
    const nuc = nucleoNome(nomeExib[k]); if (nuc.length >= 3 && !idxNuc.has(nuc)) idxNuc.set(nuc, ci)
  }
  for (const k of idents) {
    // Nome ISOLADO (desvinculou) ou linha SEPARADA: nunca une — fica no seu próprio grupo.
    const isoladoK = ehSep(k) || nomesIsolados.has(chaveNome(nomeExib[k]))
    let alvoIdx = -1
    if (!isoladoK) {
      const nomeK = nomeExib[k], tkK = tk[k]
      const cand = new Set()
      for (const t of tkK) { const s = idxTok.get(t); if (s) for (const ci of s) cand.add(ci) }
      const nuc = nucleoNome(nomeK); if (nuc.length >= 3) { const ci = idxNuc.get(nuc); if (ci != null) cand.add(ci) }
      for (const ci of [...cand].sort((a, b) => a - b)) {
        if (clusters[ci].membros.some(m => mesmoFornecedor(nomeK, tkK, nomeExib[m], tk[m]))) { alvoIdx = ci; break }
      }
    }
    if (alvoIdx >= 0) { clusters[alvoIdx].membros.push(k); indexar(alvoIdx, k) }
    else { const ci = clusters.length; clusters.push({ membros: [k], isolado: isoladoK }); if (!isoladoK) indexar(ci, k) }
  }
  const listaTodas = clusters.map(cl => {
    const membros = cl.membros.slice().sort((a, b) => b.length - a.length)
    const lancs = ordenarPorData(cl.membros.flatMap(m => grupos[m])) // data mais antiga → mais nova
    // "unido" = precisa CONFIRMAR? Só quando as variações são grafias REALMENTE diferentes (núcleos
    // de nome distintos). Se o núcleo é o MESMO — ex.: "52.071.716 ANNE GABRIELE FREITAS DE PAULA"
    // e "ANNE GABRIELE FREITAS DE PAULA" (só muda o CNPJ na frente) — é o MESMO nome: não pede
    // confirmação, cai no bloco direto (regra do usuário: nesse nível de igualdade não confirma; se
    // estiver errado ele desvincula na revisão). O nome do mês anterior já é o padrão corrigido.
    const nucs = new Set(membros.map(m => nucleoNome(nomeExib[m])).filter(n => n && n.length >= 3))
    // NÃO sugere "confirmar união" quando o nome do bloco é GENÉRICO (ex.: "VALOR REF. PGTO…",
    // descrição de pagamento, não é fornecedor) — não faz sentido confirmar como um fornecedor só.
    return { nome: nomeExib[membros[0]], variacoes: membros.map(m => nomeExib[m]), lancs, total: lancs.reduce((s, l) => s + ov(l), 0), unido: membros.length > 1 && nucs.size > 1 && !ehNomeGenerico(nomeExib[membros[0]]) && !lancs.some(herdadoTratado), unk: false }
  })
  if (grupos['(não identificado)']) {
    const lancs = ordenarPorData(grupos['(não identificado)']) // data mais antiga → mais nova
    listaTodas.push({ nome: '(não identificado)', variacoes: [], lancs, total: lancs.reduce((s, l) => s + ov(l), 0), unido: false, unk: true })
  }
  listaTodas.sort((a, b) => (a.unk ? 1 : 0) - (b.unk ? 1 : 0) || a.nome.localeCompare(b.nome, 'pt-BR'))
  // Preenche o mapa linha → bloco (quadrante) do em aberto, para a baixa manual proibir
  // conciliar linhas de blocos DIFERENTES (cada `g` de listaTodas é um bloco distinto).
  { const m = new Map(); listaTodas.forEach((g, gi) => g.lancs.forEach(l => { if (l?._uid != null) m.set(l._uid, gi) })); blocoDeRef.current = m }
  // Entidade RESOLVIDA: zerou e TODAS as linhas já foram tratadas (conferido/corrigido/baixa)
  // → sai do em aberto e vai para os Conciliados (o que zerou). É o caso "bateu e está certo".
  // Régua do usuário: "em aberto = só COMPOSIÇÃO (o que NÃO zera); tudo que zera vai pro relatório
  // de conciliação." Então um grupo identificado que SOMA ZERO já é conciliado (título + baixa se
  // compensam) — sem exigir confirmação linha a linha. Mesma lógica de conciliacaoCore.classificarGrupos.
  // Régua do usuário: a baixa AUTOMÁTICA só acontece por NF+fornecedor+valor (tratada em
  // `baixados`, antes daqui). Um grupo que zera SÓ POR NOME NÃO baixa sozinho: só é "resolvido"
  // (vai para Conciliados) quando NÃO há linha pendente — ou seja, todas já foram tratadas/
  // confirmadas à mão (conferir/confirmar/estornar). Enquanto houver pendente, fica EM ABERTO e
  // aparece o botão "Confirmar" (a sugestão). Abertura (sem id) e acerto não contam como pendente.
  // E um grupo REABERTO pelo usuário também nunca concilia sozinho.
  const semPendente = g => g.lancs.every(l => !l.id || l.acerto || jaTratada(l) || aberturaHerdada(l))
  const ehResolvida = g => !g.unk && Math.abs(g.total) < 0.005 && g.lancs.length > 0 && !g.lancs.some(reaberto) && semPendente(g)
  const resolvidasEnt = listaTodas.filter(ehResolvida)
  const lista = listaTodas.filter(g => !ehResolvida(g))
  // Blocos com nomes UNIDOS ainda NÃO confirmados: a baixa fica travada até "Confirmar nome".
  blocosNaoConfRef.current = new Set(
    listaTodas.filter(g => g.unido && !g.variacoes.some(v => unificadosConf.has(chaveNome(v))))
      .flatMap(g => g.variacoes.map(v => chaveNome(v)))
  )

  // SUGESTÃO "mesma escrita" (regra do usuário): quando você arruma/renomeia um fornecedor, o
  // sistema LÊ os OUTROS lançamentos e sugere os que têm a MESMA ESCRITA no HISTÓRICO — para você
  // APROVAR e trazê-los pro MESMO bloco. NÃO mexe no histórico: aprovar só grava o nome na leitura
  // da linha (ajuste_leitura/aberturaAj/acerto), igual ao "Juntar". Só SUGERE (nunca automático) e
  // só o que combina de verdade: TODOS os tokens distintivos do nome corrigido têm que aparecer no
  // histórico da linha (evita puxar outro "GABRIEL" diferente). Some com "Não" (por bloco) ou "X".
  let sugestoesNome = []
  if (ehEntidadeConta && ultimaCorrecao?.neu) {
    const kNeu = chaveNome(ultimaCorrecao.neu)
    const tkNeu = tokensNome(ultimaCorrecao.neu).filter(t => t.length >= 3)
    if (tkNeu.length) {
      const porAtual = new Map()   // nome atual do bloco -> linhas cujo HISTÓRICO tem a mesma escrita
      for (const g of lista) {
        if (chaveNome(g.nome) === kNeu || sugDismiss.has(chaveNome(g.nome))) continue
        for (const l of g.lancs) {
          if (jaTratada(l) || foiConfirmado(l)) continue
          const hu = normNome(l.historico || '')
          if (tkNeu.every(t => hu.includes(t))) {
            if (!porAtual.has(g.nome)) porAtual.set(g.nome, [])
            porAtual.get(g.nome).push(l)
          }
        }
      }
      sugestoesNome = [...porAtual.entries()].map(([atual, lancs]) => ({ atual, sugerido: ultimaCorrecao.neu, lancs, tipo: 'padrao' }))
    }
  }

  // Para os relatórios: o que está em aberto (compõe o saldo) e o que zerou (baixa/confirmação/resolvida).
  const ehEntidade = ehEntidadeConta
  // Em aberto = o que compõe o saldo. Nas contas normais também tira o que foi CONFIRMADO em
  // lote (conexão manual que zerou) — assim, igual a clientes/fornecedores, some o que zerou e
  // fica só o que compõe o saldo.
  const emAbertoTodos = ehEntidade ? lista.flatMap(g => g.lancs) : lanc.filter(l => Math.abs(ov(l)) >= 0.005 && !autoConc.has(l) && !foiConfirmado(l) && !ehConexaoManual(l) && !ehCongelado(l))
  // Conciliados (saíram do em aberto): confirmados em lote + entidades que zeraram e foram
  // tratadas + pares de correção que se anularam com a origem. Ficam numa seção colapsável.
  // Em contas de ENTIDADE o confirmado é reavaliado pelo agrupamento (resolvida = grupo zerou);
  // o link vira união forçada e cai num grupo que zera. Contas NÃO-entidade mantêm o antigo.
  const confirmadosLancs = ehEntidade ? [] : lanc.filter(l => foiConfirmado(l) && Math.abs(ov(l)) >= 0.005)
  // Pares de conexão/vínculo manual: saem SEMPRE (em qualquer tipo de conta) para os Conciliados,
  // independentemente do grupo do nome zerar — foram baixados explicitamente pelo usuário.
  // Só entram nos Conciliados os manuais HONRADOS (bloco zerou). Numa conta de entidade, um bloco
  // juntado que sobra em aberto NÃO baixa — fica no em aberto (via `lista`), sem diferença escondida.
  const conexaoManualLancs = lanc.filter(l => ehConexaoManual(l) && !baixados.has(l) && Math.abs(ov(l)) >= 0.005 && (!ehEntidadeConta || manualHonrado.has(l)))
  const autoConcLancs = lanc.filter(l => autoConc.has(l) && Math.abs(ov(l)) >= 0.005)
  // Linhas CONGELADAS (já conciliadas antes) que voltariam a aparecer: mantêm-se nos Conciliados.
  const congeladosLancs = lanc.filter(l => ehCongelado(l) && Math.abs(ov(l)) >= 0.005)
  const conferidosLancs = [...new Set([...confirmadosLancs, ...conexaoManualLancs, ...resolvidasEnt.flatMap(g => g.lancs).filter(l => Math.abs(ov(l)) >= 0.005), ...autoConcLancs, ...congeladosLancs])]
  const zerados = [...new Set([...baixados, ...conferidosLancs])] // sem repetir (uma linha pode ser baixada E confirmada)
  // CONGELAR (persistência): carimba a identidade estável de TUDO que está conciliado agora, para
  // NUNCA reabrir sozinho depois (regra do usuário). Só entidade/composição — contas de saldo não
  // têm par a congelar. Guarda os ids num ref; um efeito grava os NOVOS (aditivo, nunca remove).
  congelaveisRef.current = ehEntidade
    ? zerados.filter(l => Math.abs(ov(l)) >= 0.005).map(idCongelar).filter(Boolean)
    : []

  // AMARRAÇÃO sobre a composição EM ABERTO que é REALMENTE exibida/exportada (emAbertoEff = base +
  // setVolta, a MESMA lógica do relatório): se o que fica em aberto não soma o saldo, algo foi
  // conciliado sem zerar. `dif` = líquido dos conciliados que NÃO fecham (a "sobra" escondida).
  const exemptosAmarr = new Set([...conexaoManualLancs, ...autoConcLancs, ...confirmadosLancs, ...congeladosLancs])
  const baixadosAmarr = new Set(baixados)
  const setVoltaAmarr = new Set()
  for (const b of agruparPorCliente(zerados)) {
    const net = b.lancs.reduce((s, l) => s + (Number(l.debito) || 0) - (Number(l.credito) || 0), 0)
    if (Math.abs(net) >= 0.005) for (const l of b.lancs) if (!baixadosAmarr.has(l) && !exemptosAmarr.has(l)) setVoltaAmarr.add(l)
  }
  const emAbertoEff = [...new Set([...emAbertoTodos, ...setVoltaAmarr])]
  const somaComp = emAbertoEff.reduce((s, l) => s + (Number(l.debito) || 0) - (Number(l.credito) || 0), 0)
  // Abertura: numa conta de ENTIDADE (cliente/fornecedor) o saldo inicial JÁ são os títulos "Saldo
  // anterior" na composição — a amarração NÃO completa nada (senão mascara baixas desbalanceadas, ex.:
  // título de abertura baixado sem o pagamento sair junto). Numa conta de SALDO (banco/seguro/despesa)
  // não há título de abertura, então completa o saldo inicial que falta.
  const aberturaSoma = lanc.reduce((s, l) => l._abertura ? s + (Number(l.debito) || 0) - (Number(l.credito) || 0) : s, 0)
  const aberturaFaltante = ehEntidade ? 0 : ((Number(conta.saldo_inicial) || 0) - aberturaSoma)
  const dif = (Number(conta.saldo_final) || 0) + ajNet - somaComp - aberturaFaltante
  // Quebra da diferença (só em conta de ENTIDADE): quanto é SALDO INICIAL que NÃO virou título de
  // "Saldo anterior" (carga de abertura incompleta) × quanto é baixa desbalanceada. Só a segunda
  // é "reabra o par certo"; a primeira é completar a abertura em Base de Informações.
  const difAbertura = ehEntidade ? ((Number(conta.saldo_inicial) || 0) - aberturaSoma) : 0
  const difBaixa = dif - difAbertura

  // Termos de busca (nome / NF / valor) — definidos AQUI (antes das seções de reabrir) para que
  // a busca alcance também os CONCILIADOS e os BAIXADOS por NF, e não só o em aberto.
  const termoBusca = baixaTxt(buscaNome).trim()
  const termoDig = String(buscaNome || '').replace(/\D/g, '')
  const valDig = l => String(Math.round(Math.abs((Number(l.debito) || 0) - (Number(l.credito) || 0)) * 100))
  const casaBusca = g => baixaTxt(g.nome).includes(termoBusca) || g.lancs.some(l => baixaTxt(l.historico).includes(termoBusca))
    || (termoDig && g.lancs.some(l => String(l.leitura?.nf || '').replace(/\D/g, '').includes(termoDig)))
    || (termoDig.length >= 3 && g.lancs.some(l => valDig(l).includes(termoDig)))
  const conferidosPorNome = {}, confExib = {}, confSep = {}
  for (const l of conferidosLancs) {
    const base = autoConc.has(l) ? 'Correções conciliadas (estorno ↔ origem)' : (l.leitura?.entidade || '(sem nome)')
    // Linha desvinculada (separada) fica no seu próprio grupo também nos Conciliados.
    const sep = !autoConc.has(l) && base !== '(sem nome)' && separados.has(sepKey(l))
    const k = sep ? `${base} · ${sepKey(l)}` : base
    confExib[k] = base
    if (sep) confSep[k] = true
    ;(conferidosPorNome[k] = conferidosPorNome[k] || []).push(l)
  }
  // Junta blocos de NOME QUASE IDÊNTICO (mesmo fornecedor — o núcleo ignora o sufixo LTDA/EIRELI
  // e o CNPJ colado), igual ao "em aberto" já faz. Assim "CLARA SOLUTIONS" e "CLARA SOLUTIONS LTDA"
  // viram UM bloco só. NÃO junta linha DESVINCULADA (fica no seu grupo), nem nome marcado como
  // ISOLADO, nem os grupos especiais (correções / sem nome). É só agrupamento VISUAL — reversível
  // pelo Desvincular; nada é gravado nem "arrasta" outras linhas.
  const especialConf = k => confExib[k] === '(sem nome)' || confExib[k] === 'Correções conciliadas (estorno ↔ origem)'
  const chavesConf = Object.keys(conferidosPorNome)
  // CONSERVADOR: junta SÓ quando o NÚCLEO do nome é IDÊNTICO (o núcleo já ignora o sufixo LTDA/
  // EIRELI e o CNPJ colado). NÃO usa a regra frouxa de "mesmo cliente" (sobreposição de tokens),
  // que embolava fornecedores diferentes em blocos gigantes que não zeram. Assim "CLARA SOLUTIONS"
  // e "CLARA SOLUTIONS LTDA" juntam, mas nomes que só compartilham uma palavra NÃO.
  const nucConf = Object.fromEntries(chavesConf.map(k => [k, nucleoNome(confExib[k])]))
  const nucEq = (a, b) => nucConf[a] && nucConf[a].length >= 3 && nucConf[a] === nucConf[b]
  const clustersConf = []
  for (const k of chavesConf) {
    const isoK = confSep[k] || especialConf(k) || nomesIsolados.has(chaveNome(confExib[k]))
    const alvo = isoK ? null : clustersConf.find(cl => !cl.isolado && cl.membros.some(m => nucEq(k, m)))
    if (alvo) alvo.membros.push(k); else clustersConf.push({ membros: [k], isolado: isoK })
  }
  const conferidosGrupos = clustersConf.map(cl => {
    const membros = cl.membros.slice().sort((a, b) => (confExib[b] || '').length - (confExib[a] || '').length)
    const lancs = ordenarPorData(cl.membros.flatMap(m => conferidosPorNome[m]))
    return { nome: confExib[membros[0]] || membros[0], lancs }
  })
  const conferidosVis = termoBusca ? conferidosGrupos.filter(casaBusca) : conferidosGrupos
  // Blocos de conciliados que NÃO fecham em zero (perna quebrada / baixa sem par de verdade) —
  // base do botão "Reabrir os que não zeraram". Cada bloco que zera de verdade (nome+NF+valor)
  // fica; o resto volta para o em aberto. Opera só na competência ATUAL (não mexe em mês fechado).
  const qtdNaoZeram = conferidosGrupos.reduce((s, g) => s + (Math.abs(g.lancs.reduce((a, l) => a + ov(l), 0)) >= 0.005 ? g.lancs.length : 0), 0)
  const btnReabrirNaoZeram = qtdNaoZeram > 0 ? (
    <button className="btn btn-ghost" style={{ fontSize: 12, padding: '4px 10px', color: theme.yellow, borderColor: theme.yellow, marginLeft: 10 }}
      onClick={reabrirNaoZerados} title="Reabre os blocos de conciliados que NÃO fecham em zero (perna quebrada / par que não bate nome+NF+valor). Voltam para o em aberto. Opera só neste mês.">
      <i className="ti ti-rotate-2" /> Reabrir os que não zeraram ({qtdNaoZeram})
    </button>
  ) : null
  // Botão de reabrir as linhas MARCADAS (seleção manual, pode misturar blocos).
  const selReabrirCount = conferidosLancs.filter(l => selReabrir.has(l._uid)).length
  const btnReabrirSel = selReabrirCount > 0 ? (
    <button className="btn btn-ghost" style={{ fontSize: 12, padding: '4px 10px', color: theme.yellow, borderColor: theme.yellow, marginLeft: 10 }}
      onClick={reabrirSelecionados} title="Reabre só as linhas que você marcou (de qualquer bloco). Voltam para o em aberto.">
      <i className="ti ti-rotate-2" /> Reabrir selecionados ({selReabrirCount})
    </button>
  ) : null
  // Saldo TOTAL de uma seção (tem que ser ZERO): mostra na ponta do cabeçalho para bater o olho
  // se fecha. Vermelho quando não fecha (não pode acontecer — algo baixado sem par).
  const ovNet = ls => (ls || []).reduce((s, l) => s + (Number(l.debito) || 0) - (Number(l.credito) || 0), 0)
  const saldoSecao = net => {
    const z = Math.abs(net) < 0.005
    return <span style={{ marginLeft: 'auto', fontSize: 11.5, fontWeight: 700, padding: '2px 9px', borderRadius: 10, whiteSpace: 'nowrap', color: z ? theme.green : theme.red, background: z ? 'rgba(48,164,108,0.12)' : 'rgba(229,72,77,0.14)' }}>{z ? 'saldo R$ 0,00 ✓' : `saldo ${moneyDC(net)} — NÃO FECHA`}</span>
  }
  const netConferidos = ovNet(conferidosLancs)
  const netBaixadosNF = ovNet([...baixados])
  // Baixados AUTOMATICAMENTE por NF (par título + pagamento com a mesma NF). Também podem ser
  // REABERTOS: o usuário puxa a NF de volta para o em aberto para vincular do jeito certo à mão.
  // Agrupa os BAIXADOS por FORNECEDOR (mesmoFornecedor) — igual aos blocos em aberto — e NÃO por
  // nome EXATO: senão o mesmo fornecedor escrito diferente ("AUTONOMO MAYARA…" × "MAYARA… LTDA PJ 2")
  // vira DOIS blocos que "não fecham", quando na verdade o par (mesma NF) zerou junto. Assim eles
  // aparecem no MESMO bloco (com os dois nomes), tenha o usuário confirmado o nome ou não. Respeita
  // os nomes ISOLADOS (desvinculados de propósito não juntam).
  // Indexado por token/núcleo do nome REPRESENTATIVO (evita o O(n²) nas contas grandes). O
  // representativo pode crescer (nome mais longo entra) → adiciona os tokens novos ao índice;
  // entradas antigas viram só candidatos extras, que a checagem rejeita — sem mudar o resultado.
  const baixClusters = []
  const idxTokB = new Map(), idxNucB = new Map()
  const isoPorNome = new Map()   // chaveNome EXATA -> índice do cluster isolado
  const idxAddB = (ci, tkArr, nome) => {
    for (const t of tkArr) { let s = idxTokB.get(t); if (!s) { s = new Set(); idxTokB.set(t, s) } s.add(ci) }
    const nuc = nucleoNome(nome); if (nuc.length >= 3) { let s = idxNucB.get(nuc); if (!s) { s = new Set(); idxNucB.set(nuc, s) } s.add(ci) }
  }
  for (const l of [...baixados]) {
    if (Math.abs(ov(l)) < 0.005) continue
    const nm = l.leitura?.entidade || '(sem nome)'
    const semNome = nm === '(sem nome)'
    const tk = tokensNome(nm)
    const iso = !semNome && nomesIsolados.has(chaveNome(nm))
    let alvoIdx = -1
    if (iso) {
      // ISOLADO ("Não é o mesmo" / o alvo de um Juntar): NÃO funde com nomes PARECIDOS, mas AGRUPA
      // as linhas do MESMO nome EXATO. Sem isto, um fornecedor isolado que baixou junto (título +
      // recebimento + juros da mesma NF) aparecia QUEBRADO em N blocos "não fecha", cada linha
      // sozinha — mesmo tendo zerado. Casa pela chave exata do nome.
      const kn = chaveNome(nm)
      if (isoPorNome.has(kn)) alvoIdx = isoPorNome.get(kn)
    } else if (!semNome) {
      const cand = new Set()
      for (const t of tk) { const s = idxTokB.get(t); if (s) for (const ci of s) cand.add(ci) }
      const nuc = nucleoNome(nm); if (nuc.length >= 3) { const s = idxNucB.get(nuc); if (s) for (const ci of s) cand.add(ci) }
      for (const ci of [...cand].sort((a, b) => a - b)) {
        const c = baixClusters[ci]
        if (!c.iso && !c.semNome && mesmoFornecedor(c.nome, c.tk, nm, tk)) { alvoIdx = ci; break }
      }
    }
    if (alvoIdx >= 0) {
      const alvo = baixClusters[alvoIdx]
      alvo.lancs.push(l)
      if (nm.length > alvo.nome.length) { alvo.nome = nm; alvo.tk = tk; if (!alvo.iso) idxAddB(alvoIdx, tk, nm) }
      if (!alvo.nomes.includes(nm)) alvo.nomes.push(nm)
    } else {
      const ci = baixClusters.length
      baixClusters.push({ nome: nm, tk, iso, semNome, lancs: [l], nomes: [nm] })
      if (iso) isoPorNome.set(chaveNome(nm), ci)
      else if (!semNome) idxAddB(ci, tk, nm)
    }
  }
  const baixadosGrupos = baixClusters.map(c => ({ nome: c.nome, lancs: c.lancs, nomes: c.nomes }))
  const baixadosVis = termoBusca ? baixadosGrupos.filter(casaBusca) : baixadosGrupos
  // Mesma régua do MANUAL, agora também no AUTOMÁTICO: saldo POR conta (tem que zerar), reabrir
  // INDIVIDUAL (só a linha) e reabrir EM LOTE (só o que eu seleciono / só os que não zeraram).
  const qtdNFNaoZeram = baixadosGrupos.reduce((s, g) => s + (Math.abs(g.lancs.reduce((a, l) => a + ov(l), 0)) >= 0.005 ? g.lancs.length : 0), 0)
  const selReabrirNFCount = [...baixados].filter(l => selReabrirNF.has(l._uid)).length
  const btnReabrirNFNaoZeram = qtdNFNaoZeram > 0 ? (
    <button className="btn btn-ghost" style={{ fontSize: 12, padding: '4px 10px', color: theme.yellow, borderColor: theme.yellow, marginLeft: 10 }}
      onClick={() => reabrirBaixaNF(baixadosGrupos.filter(g => Math.abs(g.lancs.reduce((a, l) => a + ov(l), 0)) >= 0.005).flatMap(g => g.lancs))}
      title="Reabre os blocos do automático que NÃO fecham em zero. Voltam para o em aberto para vincular à mão.">
      <i className="ti ti-rotate-2" /> Reabrir os que não zeraram ({qtdNFNaoZeram})
    </button>
  ) : null
  const btnReabrirNFSel = selReabrirNFCount > 0 ? (
    <button className="btn btn-ghost" style={{ fontSize: 12, padding: '4px 10px', color: theme.yellow, borderColor: theme.yellow, marginLeft: 10 }}
      onClick={reabrirBaixaNFSel} title="Reabre SÓ as linhas que você marcou (de qualquer bloco do automático). Voltam para o em aberto.">
      <i className="ti ti-rotate-2" /> Reabrir selecionados ({selReabrirNFCount})
    </button>
  ) : null
  const blocoReabrirBaixados = baixadosGrupos.length > 0 ? (
    <div style={{ marginTop: 6 }}>
      <button onClick={() => setVerBaixados(v => !v)} style={{ background: 'none', border: 'none', color: termoBusca ? theme.accent : theme.sub, cursor: 'pointer', fontSize: 12.5, padding: '6px 2px', display: 'flex', alignItems: 'center', gap: 6 }}>
        <i className={`ti ${(verBaixados || termoBusca) ? 'ti-chevron-down' : 'ti-chevron-right'}`} /> <i className="ti ti-link" style={{ color: theme.accent }} /> Baixados automaticamente por NF ({[...baixados].filter(l => Math.abs(ov(l)) >= 0.005).length}){termoBusca ? ` — ${baixadosVis.length} com “${buscaNome}” (reabra aqui)` : verBaixados ? ' — clique para ocultar' : ' — clique para ver e reabrir (vincular à mão)'}{saldoSecao(netBaixadosNF)}
      </button>
      {btnReabrirNFNaoZeram}{btnReabrirNFSel}
      {(verBaixados || termoBusca) && baixadosVis.map((g, gi) => {
        const netG = g.lancs.reduce((s, l) => s + (Number(l.debito) || 0) - (Number(l.credito) || 0), 0)
        const zerouG = Math.abs(netG) < 0.005
        return (
        <div key={gi} style={{ background: theme.card, border: `1px solid ${zerouG ? theme.cb : theme.red}`, borderRadius: 12, overflow: 'hidden', marginBottom: 10, opacity: 0.95 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '10px 14px', background: theme.input, gap: 8 }}>
            <span style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
              <span style={{ color: theme.text, fontSize: 13, fontWeight: 600, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}><i className="ti ti-link" style={{ color: theme.accent, marginRight: 6 }} />{g.nome}</span>
              {(g.nomes || []).length > 1 && <span title={`Mesmo fornecedor, nomes: ${g.nomes.join(' · ')}`} style={{ fontSize: 10.5, fontWeight: 700, whiteSpace: 'nowrap', padding: '2px 8px', borderRadius: 20, flexShrink: 0, color: theme.accent, background: 'rgba(74,124,255,0.14)', cursor: 'help' }}><i className="ti ti-arrows-join" /> {g.nomes.length} nomes</span>}
              <span style={{ fontSize: 11.5, fontWeight: 700, whiteSpace: 'nowrap', padding: '2px 8px', borderRadius: 10, flexShrink: 0, color: zerouG ? theme.green : theme.red, background: zerouG ? 'rgba(48,164,108,0.12)' : 'rgba(229,72,77,0.12)' }}>{zerouG ? 'zerou · R$ 0,00' : `não fecha · ${moneyDC(netG)}`}</span>
            </span>
            <button className="btn btn-ghost" style={{ fontSize: 12, padding: '4px 10px', color: theme.yellow, borderColor: theme.yellow, flexShrink: 0 }} onClick={() => reabrirBaixaNF(g.lancs)}><i className="ti ti-rotate-2" /> Reabrir bloco ({g.lancs.length})</button>
          </div>
          <div style={{ overflowX: 'auto' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse', minWidth: 680 }}>
              <tbody>
                {g.lancs.map((l, i) => (
                  <tr key={i} style={{ borderTop: `1px solid ${theme.border}`, fontSize: 12 }}>
                    <td style={{ ...td, textAlign: 'center' }} onClick={e => e.stopPropagation()}><input type="checkbox" title="Marcar para reabrir" checked={selReabrirNF.has(l._uid)} onChange={() => toggleSelReabrirNF(l)} style={{ cursor: 'pointer' }} /></td>
                    <td style={{ ...td, color: theme.sub, fontSize: 11, whiteSpace: 'nowrap' }}>{fmtDataBR(l.data) || '—'}</td>
                    <td style={{ ...td, color: theme.sub }}>NF {l.leitura?.nf || '—'}</td>
                    <td style={{ ...td, color: theme.sub, fontFamily: 'monospace', fontSize: 11, maxWidth: 320 }}>{l.historico}</td>
                    <td style={{ ...tdR, color: theme.green }}>{Number(l.debito) ? money(l.debito) : '—'}</td>
                    <td style={{ ...tdR, color: theme.red }}>{Number(l.credito) ? money(l.credito) : '—'}</td>
                    <td style={{ ...td, textAlign: 'center', whiteSpace: 'nowrap' }}>
                      <button title="Reabrir só esta linha" onClick={() => reabrirBaixaNF([l])} style={{ background: 'none', border: `1px solid ${theme.yellow}`, color: theme.yellow, borderRadius: 10, fontSize: 10.5, fontWeight: 700, padding: '2px 8px', cursor: 'pointer' }}><i className="ti ti-rotate-2" /> reabrir</button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
        )
      })}
    </div>
  ) : null
  const algoEmAberto = lista.length > 0 || conferidosGrupos.length > 0

  // HERDADO TRATADO (regra do usuário): item de SALDO ANTERIOR (arrastado de um mês fechado) que já
  // veio IDENTIFICADO do mês passado está CONGELADO — é o espelho do que foi finalizado em agosto.
  // Não re-lê, não re-sugere nome/vínculo, não entra nos avisos (leitura incerta / NF não confere /
  // nomes a confirmar). Só o que NÃO foi identificado no mês anterior (sem nome) e os lançamentos
  // NOVOS do mês é que são lidos/sinalizados. (abertura.inicial = carga de abertura do 1º mês, essa
  // ainda é tratável; herdada = veio de um fechamento anterior.)
  // Leitura incerta = ainda PENDENTE (não conferida/confirmada). O que já foi tratado sai da conta.
  const leituraIncerta = l => Math.abs(ov(l)) >= 0.005 && l.leitura.conf !== 'alta' && !jaTratada(l) && !foiConfirmado(l) && !autoConc.has(l) && !herdadoTratado(l)
  const revs = lanc.filter(leituraIncerta).length

  // Anomalia de natureza: conta de cliente (Ativo) deve ficar devedora; fornecedor (Passivo) credora.
  // Um grupo com total na natureza invertida (total < 0) é estranho e precisa ser verificado.
  const natAnom = natCredito ? 'devedor' : 'credor'   // saldo que é ANÔMALO nesta conta
  const natOk = natCredito ? 'credora' : 'devedora'   // natureza esperada da conta
  const anomalos = lista.filter(x => x.total < -0.005).map(x => x.nome)
  const unificados = lista.filter(x => x.unido).length
  const contaInvertida = ((Number(conta.saldo_final) || 0) + ajNet) * (natCredito ? -1 : 1) < -0.005

  // Casamento por NF: o título nasce de um lado (cliente=débito; fornecedor=crédito) e
  // a baixa vem do outro. Para o saldo zerar, a NF da baixa tem que ser a mesma do título.
  // Uma baixa com NF que não casa com nenhum título do mesmo cliente/fornecedor é um erro.
  const ladoOrigem = natCredito ? 'credito' : 'debito'
  const ladoBaixa = natCredito ? 'debito' : 'credito'
  const baixaSemTitulo = g => {
    const nfsTitulo = new Set(g.lancs.filter(l => Number(l[ladoOrigem]) > 0.005 && l.leitura.nf).map(l => nfKey(l.leitura.nf)))
    // Itens HERDADOS TRATADOS (espelho do mês anterior) não entram no aviso de "NF não confere" —
    // o casamento já foi finalizado antes; só o que é novo/não tratado é sinalizado.
    return new Set(g.lancs.filter(l => Number(l[ladoBaixa]) > 0.005 && l.leitura.nf && !nfsTitulo.has(nfKey(l.leitura.nf)) && !herdadoTratado(l)))
  }
  const totalSemTitulo = lista.reduce((n, g) => n + baixaSemTitulo(g).size, 0)
  // Linhas pendentes (não tratadas) de uma entidade e se ela pode ser confirmada em lote:
  // composição já ZERADA, nome identificado, sem erro de NF/natureza e com pendências.
  // Pendentes de uma entidade que já ZEROU: TODAS as pernas ainda não baixadas — inclusive as de
  // "Saldo anterior" (abertura, que NÃO têm id) e os acertos. Antes exigia `l.id`, então a perna de
  // abertura ficava de fora e o "Confirmar" baixava só a de razão, deixando a outra em aberto.
  const pendentesEnt = g => g.lancs.filter(l => (l.id != null || l._abertura) && !l.acerto && !jaTratada(l) && !foiConfirmado(l))
  // Pode confirmar em lote quando o grupo ZEROU, é identificado e tem pendências. NÃO exige mais
  // que a NF da baixa case com a do título: um pagamento pode referenciar OUTRO documento (ex.:
  // adiantamento "003872" pagando a nota "213") — o par é do mesmo fornecedor e zera. A NF diferente
  // vira só um AVISO no diálogo de confirmação (o flag vermelho "NF s/ título" continua na linha).
  const podeConfirmarEnt = g => Math.abs(g.total) < 0.005 && g.total >= -0.005 && !g.unk && pendentesEnt(g).length > 0
  const confirmaveis = lista.filter(podeConfirmarEnt)
  // SUGESTÕES DE VÍNCULO: pares EM ABERTO do MESMO cliente e MESMO valor em lados opostos
  // (um título/débito, um pagamento/crédito) que NÃO casaram por NF — a NF veio diferente ou
  // ausente (ex.: histórico traz o nº do documento no lugar da nota). Cliente + valor batem,
  // mas a NF não → NÃO baixa no automático (regra do usuário); vira SUGESTÃO para aprovar.
  // Cada linha entra em no máximo um par; ignora acertos e o que já é confirmável em lote.
  // REMOVIDO a pedido do usuário: o sistema NÃO sugere mais vínculos de NF (pares título↔pagamento
  // do mesmo cliente/valor com NF diferente). A conciliação por NF continua só no idêntico
  // (automático) e o resto é vínculo MANUAL (selecionar + baixar). Mantido como lista vazia para
  // não renderizar as sugestões nem o banner. `sugestoesRejeitadas` fica só por compatibilidade.
  const sugeridosVinculo = []
  // Filtro por situação — mesma definição de cada faixa de aviso. Só filtra a lista
  // (não confirma nada); a única situação que também baixa em lote é "confirmaveis".
  const sitPred = {
    devedor: g => g.total < -0.005,
    semtitulo: g => baixaSemTitulo(g).size > 0,
    unificados: g => g.unido,
    incerta: g => g.lancs.some(leituraIncerta),
    confirmaveis: podeConfirmarEnt,
  }
  const listaBase = (filtroSit && sitPred[filtroSit]) ? lista.filter(sitPred[filtroSit]) : lista
  // Busca por nome/NF/valor (termos definidos acima). Também alcança Conciliados e Baixados por NF.
  const listaVis = termoBusca
    ? listaBase.filter(g => baixaTxt(g.nome).includes(termoBusca) || (g.variacoes || []).some(v => baixaTxt(v).includes(termoBusca)) || g.lancs.some(l => baixaTxt(l.historico).includes(termoBusca))
        || (termoDig && g.lancs.some(l => String(l.leitura?.nf || '').replace(/\D/g, '').includes(termoDig)))
        || (termoDig.length >= 3 && g.lancs.some(l => valDig(l).includes(termoDig))))
    : listaBase

  async function registrar(tipo, payload) {
    if (bloqueadoFechado()) return
    const id = await getCompetenciaId()
    // Linha de ABERTURA (saldo inicial) não tem razao_id: é identificada pela chave estável
    // "AB·…" no campo item; a razão vai pelo razao_id (uuid).
    const ehAb = !!acao?._abertura
    const razaoIdLinha = ehAb ? null : (acao?.id || null)
    // Trava: um lançamento só pode ter UMA correção/estorno por vez. Se já houver,
    // bloqueia — para refazer, o usuário abre a linha (já tratada) e clica em Desfazer.
    if (payload.lancamento && acao?.id && !ehAb) {
      const { count } = await supabase.from('lancamentos').select('id', { count: 'exact', head: true })
        .eq('competencia_id', id).eq('razao_id', acao.id)
      if (count) {
        setAcao(null)
        setMsg('Este lançamento já foi corrigido/estornado. Abra a linha (marcada como "corrigido") e clique em "Desfazer" antes de refazer.')
        return
      }
    }
    const item = ehAb ? chaveAbertura(acao) : `${conta.conta} · ${acao?.data || ''} · NF ${acao?.leitura.nf || '—'}`
    // IDENTIFICAÇÃO não grava linha de auditoria por razao_id — senão a linha viraria "tratada"
    // (trava "já tratado"). O rastro fica no ajuste_leitura (com usuário) e na regra aprendida.
    if (tipo !== 'Identificação') {
      await supabase.from('auditoria').insert({ competencia_id: id, modulo: 'Conciliação', item, tipo, detalhe: payload.detalhe || null, razao_id: razaoIdLinha, usuario })
    }
    let virouLancamento = false
    if (tipo === 'Correção' && payload.lancamento && (payload.lancamento.conta_debito || payload.lancamento.conta_credito)) {
      const L = payload.lancamento
      const eSint = erroContaSintetica(plano, L.conta_debito, L.conta_credito)
      if (eSint) { setMsg(eSint); return }
      const { data: lanIns } = await supabase.from('lancamentos').insert({
        competencia_id: id, data: dataNaCompetencia(L.data, competencia) || null,
        conta_debito: L.conta_debito || null, conta_credito: L.conta_credito || null,
        valor: Number(L.valor) || 0, historico: L.historico || null,
        documento: acao?.leitura.nf ? `NF ${acao.leitura.nf}` : null,
        origem: 'correcao', razao_id: razaoIdLinha, usuario,
      }).select('id').single()
      virouLancamento = true
      // A correção (estorno) HERDA o cliente/fornecedor do lançamento reclassificado, para
      // agrupar junto dele e o par ZERAR — senão a correção cai em "não identificado" e
      // desbalanceia os totais (débito ≠ crédito).
      // Herda o MELHOR nome disponível da linha corrigida: o nome lido (mesmo sem "ident"
      // firme) e, se não houver, o nome extraído do próprio histórico. Assim o estorno cai no
      // GRUPO do fornecedor/cliente em vez de "(não identificado)" (o par zera junto).
      const nomeHerda = String(acao?.leitura?.entidade || '').trim()
        || (acao?.historico ? String(lerHistorico(acao.historico).entidade || '').trim() : '')
      if (lanIns?.id && nomeHerda) {
        const acMap = { ...acertoNomes, [lanIns.id]: nomeHerda }
        setAcertoNomes(acMap)
        await salvarNomes(nomesConf, nomesIsolados, nomesAlias, aberturaAj, acMap)
      }
      // LALUR: reclassificou para uma DESPESA → registra dedutível/indedutível (aparece no
      // relatório de Despesas indedutíveis). Sem NF, o padrão sugerido é indedutível.
      if (payload.dedut?.tipo) {
        await supabase.from('auditoria').insert({
          competencia_id: id, modulo: 'Conciliação', tipo: 'Justificativa',
          item: `${payload.dedut.conta} · dedutibilidade`,
          detalhe: `${payload.dedut.tipo} — reclassificado de ${conta.conta} · ${money(payload.dedut.valor)} · ${acao?.historico || ''}`,
          dedutibilidade: payload.dedut.tipo, razao_id: razaoIdLinha, usuario,
        })
      }
      // A reclassificação também MOVIMENTA a conta de DESTINO. Se ela for de RESULTADO
      // (3/4/5), o valor recebido gera variação no mês — e essa variação já está justificada
      // (foi você quem a criou). Registra a justificativa (modulo Comparativo) na conta de
      // destino para a variação não voltar como pendência "sem justificativa" no Comparativo/Status.
      const classifDeCod = cod => (plano || []).find(p => String(p.cod) === String(cod))?.classif || ''
      const ehResultadoCod = cod => ['3', '4', '5'].includes(String(classifDeCod(cod)).replace(/\D/g, '')[0])
      const destino = [L.conta_debito, L.conta_credito].find(c => c && String(c) !== String(conta.conta) && ehResultadoCod(c))
      if (destino) {
        await supabase.from('auditoria').insert({
          competencia_id: id, modulo: 'Comparativo', tipo: 'Justificativa',
          item: `${destino} · ${competencia}`,
          detalhe: `Recebido por reclassificação de ${conta.conta} · ${money(Number(L.valor) || 0)}${L.historico ? ' · ' + L.historico : ''}`,
          razao_id: razaoIdLinha, usuario,
        })
      }
    }
    // Ajuste de leitura (nome/NF/histórico) — ajuda o sistema a cruzar; reaplicado sempre.
    // Não se aplica à abertura (a leitura dela vem da carga inicial, não do razão).
    let ajustouLeitura = false
    const aj = payload.ajuste
    if (aj && ehAb && (aj.nf || aj.entidade || aj.historico)) {
      // Saldo inicial não tem razao_id → guarda o ajuste (NF/nome/histórico) por item, com
      // chave estável (conta+valor+nome original). Vale para todos os meses.
      const key = chaveAberturaAj(acao)
      const novo = { ...(aberturaAj[key] || {}) }
      if (aj.entidade) novo.entidade = String(aj.entidade).trim()
      if (aj.nf != null && aj.nf !== '') novo.nf = String(aj.nf).trim()
      delete novo.historico // NUNCA muda o histórico (regra do usuário)
      const map = { ...aberturaAj, [key]: novo }
      setAberturaAj(map)
      // Renomear o NOME de um saldo inicial vale como APELIDO do fornecedor: passa a valer
      // para TODOS os títulos daquele nome (qualquer valor) e nos próximos meses — é o que
      // permite JUNTAR num grupo só os vários saldos iniciais do mesmo fornecedor. (O ajuste
      // por item continua cuidando de NF/histórico, que são específicos de cada título.)
      let aliasNovo = nomesAlias
      const antigoNome = String(acao?._origEntidade || acao?.leitura?.entidade || '').trim()
      if (aj.entidade && antigoNome && chaveNome(antigoNome) !== chaveNome(aj.entidade)) {
        aliasNovo = { ...nomesAlias, [chaveNome(antigoNome)]: String(aj.entidade).trim() }
        setNomesAlias(aliasNovo)
      }
      await salvarNomes(nomesConf, nomesIsolados, aliasNovo, map)
      ajustouLeitura = true
    } else if (aj && acao?.id && !ehAb && (aj.nf || aj.entidade || aj.historico)) {
      // MERGE com o ajuste existente (não zera o outro campo) e NUNCA grava histórico:
      // alterar a NF mantém o nome, identificar o nome mantém a NF, e o histórico fica intacto.
      const { data: exAj } = await supabase.from('ajuste_leitura').select('nf, entidade').eq('razao_id', acao.id).maybeSingle()
      await supabase.from('ajuste_leitura').upsert({
        competencia_id: id, razao_id: acao.id,
        nf: (aj.nf != null && aj.nf !== '') ? String(aj.nf).trim() : (exAj?.nf ?? null),
        entidade: (aj.entidade != null && aj.entidade !== '') ? String(aj.entidade).trim() : (exAj?.entidade ?? null),
        historico: null, usuario,
      }, { onConflict: 'razao_id' })
      // Renomear CARREGA o desvínculo: se o nome antigo estava desvinculado (não unir com
      // parecidos), o novo herda — mantém separados dois fornecedores parecidos ao renomear.
      if (aj.entidade) {
        const kAnt = chaveNome(acao?._origEntidade || acao?.leitura?.entidade || '')
        if (kAnt && nomesIsolados.has(kAnt) && chaveNome(aj.entidade) !== kAnt) {
          const iso = new Set(nomesIsolados); iso.add(chaveNome(aj.entidade))
          setNomesIsolados(iso)
          await salvarNomes(nomesConf, iso, nomesAlias, aberturaAj, acertoNomes)
        }
      }
      ajustouLeitura = true
    }
    // Corrigiu o NOME de uma linha? Guarda (antigo → novo) para SUGERIR o mesmo padrão nos outros.
    if (ajustouLeitura && aj?.entidade) {
      const antigo = String(acao?._origEntidade || acao?.leitura?.entidade || '').trim()
      const novoNome = String(aj.entidade).trim()
      if (antigo && novoNome && chaveNome(antigo) !== chaveNome(novoNome)) { setUltimaCorrecao({ old: antigo, neu: novoNome }); setSugDismiss(new Set()) }
    }
    // REGRA de identificação (de/para "histórico contém <trecho> → nome"): aprende para identificar
    // os PARECIDOS agora e nos próximos meses. Guarda por cliente em cargas_cadastro (tipo='depara',
    // obs='identifica_entidade') — scope por obs para NÃO tocar as cargas de "não contabiliza".
    if (payload.regra?.padrao && payload.regra?.nome) {
      const { data: rr } = await supabase.from('cargas_cadastro').select('dados')
        .eq('cliente_id', empresaId).eq('tipo', 'depara').eq('obs', 'identifica_entidade')
        .order('created_at', { ascending: false }).limit(1).maybeSingle()
      const lista = Array.isArray(rr?.dados) ? rr.dados.slice() : []
      const pad = String(payload.regra.padrao).trim(), nm = String(payload.regra.nome).trim()
      const modo = payload.regra.modo === 'apos' ? 'apos' : 'fixo'
      const j = lista.findIndex(r => String(r.padrao || '').trim().toUpperCase() === pad.toUpperCase())
      if (j >= 0) lista[j] = { padrao: pad, nome: nm, modo }; else lista.push({ padrao: pad, nome: nm, modo })
      await supabase.from('cargas_cadastro').delete().eq('cliente_id', empresaId).eq('tipo', 'depara').eq('obs', 'identifica_entidade')
      await supabase.from('cargas_cadastro').insert({ cliente_id: empresaId, tipo: 'depara', obs: 'identifica_entidade', vigencia: competencia || '00/0000', dados: lista, usuario })
    }
    setMsg(ajustouLeitura ? 'Leitura ajustada — o sistema vai recruzar.' : virouLancamento ? `✓ Lançamento FEITO no mês de fechamento ${competencia} — enviado ao painel Contabilizar. (Um estorno de item de mês anterior entra sempre nesta competência, nunca na data do mês fechado.)` : `${tipo} registrada na auditoria.`)
    // IDENTIFICAÇÃO não marca a linha como "tratada" (não trava): pode reidentificar quantas
    // vezes quiser. As demais tratativas (correção/estorno/ajuste) seguem marcando normalmente.
    if (tipo !== 'Identificação') {
      if (ehAb) setTratadosAb(prev => new Set(prev).add(chaveAbertura(acao))) // abertura: marca pela chave
      else if (acao?.id) setTratados(prev => new Set(prev).add(acao.id)) // marca a linha como tratada na hora
    }
    // Ajustar a leitura (nome/NF) de uma linha de ABERTURA já conferida MUDA a chave estável.
    // Migra as conferências (auditoria + estado) da chave antiga para a nova — a linha CONTINUA
    // conferida mesmo depois de corrigir o nome/NF (não volta para "revisar").
    if (ehAb && ajustouLeitura && tipo !== 'Identificação') {
      const lNovo = { ...acao, leitura: { ...(acao.leitura || {}),
        entidade: aj?.entidade ? String(aj.entidade).trim() : acao.leitura?.entidade,
        nf: (aj?.nf != null && aj?.nf !== '') ? String(aj.nf).trim() : acao.leitura?.nf } }
      const chaveAntiga = chaveAbertura(acao), chaveNova = chaveAbertura(lNovo)
      if (chaveAntiga !== chaveNova) {
        await supabase.from('auditoria').update({ item: chaveNova })
          .eq('competencia_id', id).eq('modulo', 'Conciliação').eq('item', chaveAntiga)
        setTratadosAb(prev => { const s = new Set(prev); s.delete(chaveAntiga); s.add(chaveNova); return s })
      }
    }
    // REGRA DO USUÁRIO: alterar a NF muda SÓ o lançamento selecionado — nunca "arrasta"/propõe a
    // mesma NF para outros lançamentos (mesmo idênticos). Por isso NÃO há mais proposta de NF por
    // exemplo aqui: cada NF é da sua própria linha (razão via razao_id; saldo anterior por item).
    setAcao(null)
    carregarTratados()
    if (virouLancamento) { onMudou && onMudou(); carregarLanc() } // atualiza saldo e mostra o acerto na composição
    else if (ajustouLeitura) carregarLanc()
  }
  // Aplica as propostas de NF SELECIONADAS: grava a NF em cada lançamento sem NF (razão via
  // ajuste_leitura, saldo anterior via aberturaAj), preservando nome/histórico já ajustados.
  async function aplicarPropostasNF(indices) {
    if (bloqueadoFechado()) return
    const escolhidos = (propNF?.itens || []).filter((_, i) => indices.has(i))
    if (!escolhidos.length) { setPropNF(null); return }
    const id = await getCompetenciaId()
    // Razão: preserva entidade/histórico já existentes no ajuste; só acrescenta a NF.
    const razaoItens = escolhidos.filter(x => x.l.id != null && !x.l._abertura && !x.l.acerto)
    const ids = razaoItens.map(x => x.l.id)
    const existentes = {}
    if (ids.length) {
      const { data } = await supabase.from('ajuste_leitura').select('razao_id, entidade, historico').in('razao_id', ids)
      for (const a of (data || [])) existentes[a.razao_id] = a
    }
    if (razaoItens.length) {
      const rows = razaoItens.map(x => ({
        competencia_id: id, razao_id: x.l.id, nf: String(x.nf).trim(),
        entidade: existentes[x.l.id]?.entidade ?? null, historico: existentes[x.l.id]?.historico ?? null, usuario,
      }))
      const { error } = await supabase.from('ajuste_leitura').upsert(rows, { onConflict: 'razao_id' })
      if (error) { setMsg('Não consegui gravar as NFs: ' + error.message); return }
    }
    // Saldo anterior (abertura): grava a NF no aberturaAj (por item), preservando o resto.
    const abItens = escolhidos.filter(x => x.l._abertura)
    if (abItens.length) {
      let map = { ...aberturaAj }
      for (const x of abItens) { const key = chaveAberturaAj(x.l); map = { ...map, [key]: { ...(map[key] || {}), nf: String(x.nf).trim() } } }
      setAberturaAj(map)
      await salvarNomes(nomesConf, nomesIsolados, nomesAlias, map, acertoNomes)
    }
    setPropNF(null); setSelPropNF(new Set())
    setMsg(`${escolhidos.length} NF(s) preenchida(s) pelo mesmo padrão. Confira a composição — agora casam por número.`)
    carregarLanc()
  }
  // Aplica as identificações SELECIONADAS: grava o NOME em cada linha proposta (razão via
  // ajuste_leitura; saldo anterior via aberturaAj), preservando NF/histórico já existentes.
  // Chave ESTÁVEL de uma linha para "dispensar" a sugestão (não propor de novo).
  const idDispensa = l => l._abertura ? 'ab:' + chaveAberturaAj(l) : (l.acerto ? 'ac:' + String(l.id).replace(/^ac_/, '') : 'rz:' + String(l.id))
  async function salvarDispensados(set) {
    await supabase.from('cargas_cadastro').delete().eq('cliente_id', empresaId).eq('tipo', 'depara').eq('obs', 'ident_dispensados')
    await supabase.from('cargas_cadastro').insert({ cliente_id: empresaId, tipo: 'depara', obs: 'ident_dispensados', vigencia: competencia || '00/0000', dados: [...set], usuario })
  }
  // "Agora não" (ou linhas desmarcadas na confirmação): NÃO propor essas de novo.
  async function dispensarIdent(itens, fechar = true) {
    const lista = itens || []
    if (lista.length) {
      const novo = new Set(identDispensados)
      for (const x of lista) novo.add(idDispensa(x.l))
      setIdentDispensados(novo)
      await salvarDispensados(novo)
    }
    if (fechar) { setPropIdent(null); setSelPropIdent(new Set()) }
  }
  async function aplicarPropostasIdent(indices) {
    if (bloqueadoFechado()) return
    const escolhidos = (propIdent?.itens || []).filter((_, i) => indices.has(i))
    // Só aplica o que você MARCOU. Os desmarcados NÃO são dispensados aqui — ficam onde estão e
    // voltam a ser sugeridos depois (você confirma quando quiser). Para não ver mais, use o botão
    // "Não, não sugerir de novo" (esse sim dispensa). Regra do usuário: "não confirmei → mantém".
    if (!escolhidos.length) { setPropIdent(null); return }
    const id = await getCompetenciaId()
    const razaoItens = escolhidos.filter(x => x.l.id != null && !x.l._abertura && !x.l.acerto)
    const ids = razaoItens.map(x => x.l.id)
    const existentes = {}
    if (ids.length) {
      const { data } = await supabase.from('ajuste_leitura').select('razao_id, nf, historico').in('razao_id', ids)
      for (const a of (data || [])) existentes[a.razao_id] = a
    }
    if (razaoItens.length) {
      const rows = razaoItens.map(x => ({
        competencia_id: id, razao_id: x.l.id, entidade: String(x.nome).trim(),
        nf: existentes[x.l.id]?.nf ?? null, historico: existentes[x.l.id]?.historico ?? null, usuario,
      }))
      const { error } = await supabase.from('ajuste_leitura').upsert(rows, { onConflict: 'razao_id' })
      if (error) { setMsg('Não consegui gravar os nomes: ' + error.message); return }
    }
    const abItens = escolhidos.filter(x => x.l._abertura)
    if (abItens.length) {
      let map = { ...aberturaAj }
      for (const x of abItens) { const key = chaveAberturaAj(x.l); map = { ...map, [key]: { ...(map[key] || {}), entidade: String(x.nome).trim() } } }
      setAberturaAj(map)
      await salvarNomes(nomesConf, nomesIsolados, nomesAlias, map, acertoNomes)
    }
    const acItens = escolhidos.filter(x => x.l.acerto)
    if (acItens.length) {
      const acMap = { ...acertoNomes }
      for (const x of acItens) { const rid = String(x.l.id).replace(/^ac_/, ''); if (rid) acMap[rid] = String(x.nome).trim() }
      setAcertoNomes(acMap)
      await salvarNomes(nomesConf, nomesIsolados, nomesAlias, aberturaAj, acMap)
    }
    setPropIdent(null); setSelPropIdent(new Set())
    setMsg(`${escolhidos.length} lançamento(s) identificado(s) pela regra. Confira a composição.`)
    carregarLanc()
  }

  // Confirma EM LOTE uma entidade (cliente/fornecedor) cuja composição já está ZERADA:
  // registra uma justificativa por linha (com usuário e data) e marca as linhas como
  // conferidas — evita abrir uma a uma quando o nome está identificado e falta só a NF.
  // Monta a linha de auditoria de um lançamento — abertura (saldo inicial) vai sem razao_id,
  // identificada pela chave estável "AB·…" no campo item; razão vai pelo razao_id (uuid).
  const linhaAuditoria = (l, id, nome, grp) => ({
    competencia_id: id, modulo: 'Conciliação',
    // Abertura (saldo anterior): chave com o FORNECEDOR (núcleo do nome) — distingue fornecedores
    // diferentes de mesmo valor/data/sem NF (FLASH × LALAMOVE). O núcleo é estável (ignora sufixo
    // LTDA/CNPJ, e o nome já vem limpo do prefixo de tipo pelo limparNomeEntidade).
    item: l._abertura ? chaveAbBaixaForn(l) : `${conta.conta} · ${l.data || ''} · NF ${l.leitura.nf || '—'}`,
    tipo: 'Justificativa',
    // grp: liga as linhas confirmadas JUNTAS (regra do usuário + arrasto por grupo): no mês seguinte
    // a baixa só é "herdada" se o grupo fechar em zero — um grupo quebrado não derruba os outros.
    detalhe: `Confirmado em lote — ${nome}: composição identificada e zerada no mês (título e baixa se compensam).${grp ? ' grp:' + grp : ''}`,
    razao_id: l._abertura ? null : (l.acerto ? String(l.id).replace(/^ac_/, '') : l.id), usuario,
  })
  const marcarTratadas = linhas => {
    setTratados(prev => { const s = new Set(prev); linhas.filter(l => !l._abertura).forEach(l => s.add(l.id)); return s })
    setTratadosAb(prev => { const s = new Set(prev); linhas.filter(l => l._abertura).forEach(l => s.add(chaveAbertura(l))); return s })
  }
  async function confirmarEntidade(grupo, nome) {
    if (bloqueadoFechado()) return
    const alvo = (grupo || []).filter(l => (l.id != null || l._abertura) && !l.acerto && !jaTratada(l) && !foiConfirmado(l))
    if (!alvo.length) return
    // Aviso quando a NF do pagamento NÃO bate com a do título (ex.: adiantamento 003872 pagando a
    // nota 213): o par é do mesmo fornecedor e zera, mas deixa claro que os números diferem.
    const semTit = baixaSemTitulo({ lancs: grupo })
    const avisoNF = semTit.size ? `\n\nATENÇÃO: ${semTit.size} pagamento(s) têm NF que NÃO bate com a dos títulos (ex.: adiantamento/outro documento). Só confirme se for o mesmo fornecedor e valor.` : ''
    if (!window.confirm(`Confirmar ${alvo.length} lançamento(s) de "${nome}" como conferidos? A composição já está zerada (título e baixa se compensam) — isso marca as linhas como revisadas com justificativa, sem abrir uma a uma.${avisoNF}`)) return
    setProcessando(true)
    const id = await getCompetenciaId()
    // Um grupo por confirmação (toda a entidade baixa junta e já está zerada).
    const grpId = (typeof crypto !== 'undefined' && crypto.randomUUID) ? crypto.randomUUID() : ('g' + Date.now() + Math.random().toString(36).slice(2))
    const { error } = await supabase.from('auditoria').insert(alvo.map(l => linhaAuditoria(l, id, nome, grpId)))
    if (error) { setProcessando(false); setMsg('Não consegui confirmar em lote: ' + error.message); return }
    marcarTratadas(alvo)
    setMsg(`${alvo.length} lançamento(s) de "${nome}" confirmado(s).`)
    await carregarTratados()
    setProcessando(false)
  }

  // Confirma que o NOME do fornecedor/cliente está certo numa linha "revisar" (mesmo sem
  // zerar): tira o "revisar", marca conferido (com usuário e data). NÃO tira do em aberto
  // (o saldo pode seguir aberto) — é uma justificativa individual, não baixa em lote.
  async function confirmarNome(l) {
    if (bloqueadoFechado()) return
    if (!l?.id || l.acerto || jaTratada(l)) return
    const id = await getCompetenciaId()
    const nome = l.leitura?.entidade || ''
    const row = {
      competencia_id: id, modulo: 'Conciliação',
      item: l._abertura ? chaveAbertura(l) : `${conta.conta} · ${l.data || ''} · NF ${l.leitura?.nf || '—'}`,
      tipo: 'Justificativa', detalhe: `Nome conferido — ${nome} (${lab} correto).`,
      razao_id: l._abertura ? null : l.id, usuario,
    }
    const { error } = await supabase.from('auditoria').insert(row)
    if (error) { setMsg('Não consegui confirmar: ' + error.message); return }
    marcarTratadas([l])
    // APRENDE: o nome vira confiável do cliente — não pede revisão dele nos próximos meses.
    if (nome) await marcarConfiavel(nome)
    setMsg(`Nome conferido e aprendido — ${nome}. Não vou mais pedir revisão dele.`)
    carregarTratados(); carregarLanc()
  }

  // Conecta (baixa manual) os lançamentos SELECIONADOS — nota + pagamento que o sistema
  // não casou sozinho (NF diferente, sem NF, ou nomes separados). Vão para Conciliados.
  // Seleção para conectar/baixar: a chave é sepKey(l) (não l.id), porque o SALDO ANTERIOR
  // (abertura) NÃO tem id — e ele precisa ser selecionável para linkar com o pagamento do mês.
  const toggleSelLin = l => setSelLin(prev => { const s = new Set(prev); const k = selKeyU(l); s.has(k) ? s.delete(k) : s.add(k); return s })
  // Selecionar tudo / desmarcar tudo (as linhas passadas): se todas já estão marcadas, limpa;
  // senão, marca todas (inclui abertura, via sepKey).
  const selecionarTodos = linhas => setSelLin(prev => {
    const ks = (linhas || []).map(l => selKeyU(l))
    const todos = ks.length > 0 && ks.every(k => prev.has(k))
    const s = new Set(prev)
    if (todos) ks.forEach(k => s.delete(k)); else ks.forEach(k => s.add(k))
    return s
  })
  // Bloqueia a baixa quando o bloco tem nomes UNIDOS ainda NÃO confirmados: primeiro é preciso
  // confirmar o nome (botão "Confirmar nome" no bloco). Vale para fornecedores E clientes.
  function precisaConfirmarNome(alvo) {
    const naoConf = blocosNaoConfRef.current
    if (!naoConf || !naoConf.size) return false
    return (alvo || []).some(l => naoConf.has(chaveNome(l.leitura?.entidade || '')))
  }
  function avisaConfirmarNome() {
    window.alert(`Antes de baixar, confirme o nome do ${String(lab || 'fornecedor').toLowerCase()}.\n\nEste bloco tem nomes UNIDOS ainda não confirmados. Clique em "Confirmar nome" no bloco (para dizer qual é o nome oficial) e depois baixe.`)
  }
  async function conectarSelecionados() {
    const alvo = lanc.filter(l => selLin.has(selKeyU(l)))
    if (alvo.length < 2) { window.alert('Não dá para baixar: selecione ao menos 2 lançamentos (a nota e o pagamento).'); return }
    // NÃO exige "Confirmar nome" antes de baixar: a baixa só ZERA o par (não mexe no nome/fornecedor),
    // então um bloco com nomes unidos ("GUSTAVO LERNER HARTMANN" × "GUSTAVO HARTMANN") pode baixar
    // direto. Antes isso disparava um alert de "confirme o nome" — que, se o navegador suprime os
    // diálogos, fazia o clique em Baixar "não acontecer nada".
    const net = alvo.reduce((s, l) => s + (Number(l.debito) || 0) - (Number(l.credito) || 0), 0)
    // Baixa SÓ quando ZERA. Se sobra diferença, não baixa (o botão já fica desabilitado).
    if (Math.abs(net) >= 0.005) { window.alert(`Não dá para baixar: o líquido NÃO ZERA — ainda sobra ${money(Math.abs(net))} ${net < 0 ? 'C' : 'D'}. Ajuste a seleção para o total dar zero.`); return }
    // MANUAL (regra do usuário): só impede em DOIS casos — não zera (acima) ou não está no MESMO
    // QUADRANTE (o bloco do fornecedor na tela). CONTA é outra coisa: os lançamentos podem cair em
    // contas diferentes (custo, 204, banco) — isso NÃO trava, o quadrante é por FORNECEDOR, não por
    // conta. Se está no mesmo quadrante e zera, baixa (mesmo com NF diferente).
    const blocosSel = [...new Set(alvo.map(l => blocoDeRef.current.get(l._uid)).filter(b => b != null))]
    if (blocosSel.length > 1) {
      const l = String(lab || 'fornecedor').toLowerCase()
      window.alert(`Não dá para baixar: os selecionados estão em QUADRANTES diferentes.\n\nA baixa só acontece DENTRO de um quadrante (o mesmo ${l}). Se são o MESMO, clique primeiro em "Juntar ${l}" para deixá-los no mesmo quadrante e depois baixe.`)
      return
    }
    const nomesSel = [...new Set(alvo.map(l => String(l.leitura?.entidade || '').trim()).filter(Boolean))]
    const blocosDiferentes = nomesSel.length > 1 && !nomesSel.every(n => mesmoFornecedor(nomesSel[0], tokensNome(nomesSel[0]), n, tokensNome(n)))
    if (blocosDiferentes) {
      const l = String(lab || 'fornecedor').toLowerCase()
      window.alert(`Não dá para baixar juntos: são ${l}s DIFERENTES (${nomesSel.join(' × ')}).\n\nO valor até zera, mas cada um é de um ${l}. Se são o MESMO, clique primeiro em "Juntar ${l}" (deixa no mesmo bloco) e depois baixe. Se são diferentes de verdade, baixe cada um com o seu par.`)
      return
    }
    // Sem window.confirm: o botão já garante que o líquido ZERA e que é o MESMO fornecedor. Baixa
    // direto e avisa por mensagem na tela (setMsg em baixarConexao).
    // Baixar à mão DESFAZ a marca de "reaberta" das NFs envolvidas: se você reabriu uma NF e agora
    // está baixando de novo, a baixa cola (e o automático volta a valer para ela). Sem isso, a NF
    // ficava presa como "reaberta" e não baixava.
    const nfsAlvo = new Set(alvo.map(l => nfKey(l.leitura?.nf)).filter(Boolean).map(nf => `${conta.conta}·${nf}`))
    if (nfsAlvo.size && [...baixasReabertas].some(k => nfsAlvo.has(k))) {
      const nova = new Set([...baixasReabertas].filter(k => !nfsAlvo.has(k)))
      setBaixasReabertas(nova)
      await salvarNomes(nomesConf, nomesIsolados, nomesAlias, aberturaAj, acertoNomes, nova, sugestoesRejeitadas, modoPorNome, separados, aliasesForcados)
    }
    await baixarConexao(alvo, undefined, '')
  }
  // Ao CONECTAR, dá o mesmo nome às linhas do vínculo — mas SÓ NAS LINHAS SELECIONADAS. NÃO cria
  // apelido GLOBAL (que arrastava todo o resto do fornecedor para o bloco, ex.: SILVIA/GMMG/IGOR
  // caindo dentro de "BARBARA"). Aplica por linha: razão via ajuste_leitura (razao_id), abertura
  // via aberAj (por título), acerto via acertoNomes (uuid). Aprendizado global fica só no botão
  // "Confirmar nome" (ação explícita), nunca no simples conectar.
  async function unificarNomesConectados(alvo, nomeAlvo = '') {
    const sel = alvo || []
    // Canônico: o nome confirmado, ou o nome REAL (não genérico) mais longo entre os selecionados.
    let canonical = String(nomeAlvo || '').trim()
    if (!canonical) {
      const nomes = sel.map(l => String(l.leitura?.entidade || '').trim()).filter(Boolean)
      const reais = nomes.filter(n => !ehNomeGenerico(n))
      canonical = (reais.length ? reais : nomes).sort((a, b) => b.length - a.length)[0] || ''
    }
    if (!canonical) return null
    const id = await getCompetenciaId()
    let aberAj = aberturaAj, mudouAb = false
    const acMap = { ...acertoNomes }
    const razaoIds = []
    for (const l of sel) {
      if (l._abertura) {
        const key = chaveAberturaAj(l)
        if (chaveNome(aberAj[key]?.entidade || '') !== chaveNome(canonical)) { aberAj = { ...aberAj, [key]: { ...(aberAj[key] || {}), entidade: canonical } }; mudouAb = true }
      } else if (l.acerto) {
        const rid = String(l.id).replace(/^ac_/, ''); if (rid) acMap[rid] = canonical
      } else if (l.id != null) {
        razaoIds.push(l.id)
      }
    }
    if (razaoIds.length) {
      try { await supabase.from('ajuste_leitura').upsert(razaoIds.map(rid => ({ competencia_id: id, razao_id: rid, entidade: canonical, usuario })), { onConflict: 'razao_id' }) } catch { /* segue */ }
    }
    if (mudouAb) setAberturaAj(aberAj)
    setAcertoNomes(acMap)
    await salvarNomes(nomesConf, nomesIsolados, nomesAlias, aberAj, acMap)
    return canonical
  }
  // Marca as linhas da conexão como confirmadas (saem para Conciliados). `extraRazaoId` é o
  // lançamento de acerto da diferença (desconto/juros), que também deve sair do em aberto.
  async function baixarConexao(alvo, extraRazaoId, nomeAlvo = '') {
    if (bloqueadoFechado()) return false
    setProcessando(true) // indicador VISÍVEL já no clique
    const id = await getCompetenciaId()
    // GRUPO da baixa: as linhas baixadas juntas ficam VINCULADAS por um `grp:` único (regra do
    // usuário). Reabrir UMA reabre TODAS do grupo — nunca fica perna sem contrapartida.
    const grpId = (typeof crypto !== 'undefined' && crypto.randomUUID) ? crypto.randomUUID() : ('g' + Date.now() + Math.random().toString(36).slice(2))
    // DEDUP: apaga a baixa ANTERIOR das MESMAS linhas antes de gravar (senão baixar de novo empilha
    // duplicatas — foi o que deixou o RENAN com 5-10 registros e "não fecha" ao reabrir só parte).
    const itemsAb = [...new Set(alvo.filter(l => l._abertura).map(l => chaveAbBaixaForn(l)).filter(Boolean))]
    const ridsRz = [...new Set(alvo.filter(l => !l._abertura).map(l => l.acerto ? String(l.id).replace(/^ac_/, '') : l.id).filter(Boolean))]
    if (itemsAb.length) await supabase.from('auditoria').delete().eq('competencia_id', id).eq('modulo', 'Conciliação').in('item', itemsAb)
    if (ridsRz.length) await supabase.from('auditoria').delete().eq('competencia_id', id).eq('modulo', 'Conciliação').in('razao_id', ridsRz)
    // A baixa da ABERTURA é gravada pela chave SEM NOME (conta·data·NF·valor) — o nome é instável
    // (unificação do vínculo, CNPJ colado no pagamento), e chavear pelo nome fazia a perna do
    // "Saldo anterior" NÃO ser reconhecida como baixada e voltar pro em aberto (só o pagamento
    // baixava). Sem nome, as DUAS pernas baixam sempre.
    const rows = alvo.map(l => ({
      competencia_id: id, modulo: 'Conciliação',
      item: l._abertura ? chaveAbBaixaForn(l) : `${conta.conta} · ${l.data || ''} · NF ${l.leitura?.nf || '—'}`,
      tipo: 'Justificativa',
      detalhe: `Confirmado em lote — conexão manual (nota + pagamento). grp:${grpId}`,
      // Acerto (estorno/lançamento) é identificado pelo uuid do próprio lançamento (sem "ac_").
      razao_id: l._abertura ? null : (l.acerto ? String(l.id).replace(/^ac_/, '') : l.id), usuario,
    }))
    if (extraRazaoId) rows.push({ competencia_id: id, modulo: 'Conciliação', item: `${conta.conta} · acerto`, tipo: 'Justificativa', detalhe: 'Confirmado em lote — conexão manual (diferença).', razao_id: extraRazaoId, usuario })
    const { error } = await supabase.from('auditoria').insert(rows)
    if (error) { setMsg('Não consegui conectar: ' + error.message); return false }
    marcarTratadas(alvo)
    // A BAIXA NÃO MEXE NO NOME/FORNECEDOR (regra do usuário): baixar é só o ZERAMENTO entre os
    // selecionados. Antes, baixar UNIFICAVA os nomes (o crédito de um fornecedor virava o nome do
    // outro ao baixar juntos) e esse "nome-link" sobrevivia ao reabrir — por isso "mexia num e mexia
    // no outro". Quem diz o fornecedor é o "Vincular" (explícito) ou a correção; a baixa não.
    setSelLin(new Set()); setConectarDif(null)
    carregarTratados(); carregarLanc(); onMudou && onMudou()
    if (!extraRazaoId) setMsg(`${alvo.length} lançamento(s) baixado(s) — foram para Conciliados.`)
    return true
  }
  // Aprova SUGESTÕES DE VÍNCULO (cliente + valor batem, NF diferente): baixa os pares como
  // conexão manual — vão para Conciliados. Unifica o nome DENTRO de cada par (nunca entre pares
  // diferentes, para não fundir clientes distintos).
  async function aprovarVinculos(pares) {
    if (bloqueadoFechado()) return
    if (!pares || !pares.length) return
    if (!window.confirm(`Vincular ${pares.length} par(es) sugerido(s)? Cliente e valor batem — os lançamentos vão para Conciliados.`)) return
    const id = await getCompetenciaId()
    const alvo = pares.flatMap(p => [p.a, p.b])
    // Um grupo por PAR (cada par é uma baixa independente): no arrasto do mês seguinte a baixa só é
    // herdada se o par fechar em zero — um par quebrado não derruba os outros.
    const novoGrp = () => (typeof crypto !== 'undefined' && crypto.randomUUID) ? crypto.randomUUID() : ('g' + Date.now() + Math.random().toString(36).slice(2))
    const rows = pares.flatMap(p => { const g = novoGrp(); return [p.a, p.b].map(l => ({
      competencia_id: id, modulo: 'Conciliação',
      item: l._abertura ? chaveAbertura(l) : `${conta.conta} · ${l.data || ''} · NF ${l.leitura?.nf || '—'}`,
      tipo: 'Justificativa',
      detalhe: `Vínculo aprovado — cliente e valor batem (NF diferente/ausente). grp:${g}`,
      razao_id: l._abertura ? null : (l.acerto ? String(l.id).replace(/^ac_/, '') : l.id), usuario,
    })) })
    const { error } = await supabase.from('auditoria').insert(rows)
    if (error) { setMsg('Não consegui vincular: ' + error.message); return }
    marcarTratadas(alvo)
    for (const p of pares) await unificarNomesConectados([p.a, p.b])
    carregarTratados(); carregarLanc(); onMudou && onMudou()
    setMsg(`${pares.length} par(es) vinculado(s) — foram para Conciliados.`)
  }
  // NÃO APROVAR uma sugestão de vínculo: registra a chave (persistido) para não sugerir de novo.
  // Não mexe nos lançamentos — eles continuam em aberto para você tratar de outro jeito.
  async function rejeitarVinculo(pares) {
    const lista = Array.isArray(pares) ? pares : [pares]
    const chaves = lista.map(p => p.chave).filter(Boolean)
    if (!chaves.length) return
    const s = new Set(sugestoesRejeitadas)
    chaves.forEach(k => s.add(k))
    setSugestoesRejeitadas(s)
    await salvarNomes(nomesConf, nomesIsolados, nomesAlias, aberturaAj, acertoNomes, baixasReabertas, s)
    setMsg(`${chaves.length} sugestão(ões) descartada(s) — não vou sugerir de novo. As linhas seguem em aberto.`)
  }
  // Aplica a diferença como desconto/juros: gera o lançamento de acerto que ZERA a conta e
  // conecta tudo (par + acerto) para Conciliados.
  async function aplicarConexaoDif(alvo, net, kind, contaDif) {
    if (precisaConfirmarNome(alvo)) { avisaConfirmarNome(); return }
    if (!contaDif) { setMsg('Escolha a conta do desconto/juros.'); return }
    const eSint = erroContaSintetica(plano, net > 0 ? contaDif : conta.conta, net > 0 ? conta.conta : contaDif)
    if (eSint) { setMsg(eSint); return }
    const dif = Math.abs(net)
    const id = await getCompetenciaId()
    // net>0 (débito residual na conta) → credita a conta p/ zerar; net<0 → debita a conta.
    const { data: lan, error: e1 } = await supabase.from('lancamentos').insert({
      competencia_id: id, data: dataNaCompetencia(null, competencia),
      conta_debito: net > 0 ? contaDif : conta.conta,
      conta_credito: net > 0 ? conta.conta : contaDif,
      valor: dif, historico: `${kind === 'juros' ? 'Juros/multa' : 'Desconto financeiro'} — conexão manual · ${conta.nome}`,
      origem: 'correcao', razao_id: null, usuario,
    }).select('id').single()
    if (e1) { setMsg('Não consegui gerar o acerto: ' + e1.message); return }
    await baixarConexao(alvo, lan.id)
    setMsg(`Conectado com ${kind === 'juros' ? 'juros/multa' : 'desconto'} de ${money(dif)} — foi para Conciliados e o acerto para o Contabilizar.`)
  }

  // Reclassifica VÁRIOS lançamentos de uma vez: para cada linha, gera a correção que move o
  // valor desta conta para a conta de destino escolhida (mesma partida da reclassificação
  // individual). `mapa` = { [razao_id]: contaDestino }. Aceita uma conta por linha (o usuário
  // preenche cada uma) OU a mesma conta para todos (o modal preenche o mapa inteiro).
  async function reclassificarLote(mapa) {
    if (bloqueadoFechado()) return
    const id = await getCompetenciaId()
    if (!id) { setMsg('Selecione uma empresa/competência.'); return }
    // Só lançamentos do razão (têm razao_id = id da linha); abertura e acertos ficam de fora.
    const alvo = lanc.filter(l => l.id != null && !l._abertura && !l.acerto && String(mapa[l.id] || '').trim())
    const classifDeCod = cod => (plano || []).find(p => String(p.cod) === String(cod))?.classif || ''
    const digito1 = cod => String(classifDeCod(cod)).replace(/\D/g, '')[0]
    let feitos = 0, pulados = 0; const erros = []
    const acMap = { ...acertoNomes }
    for (const l of alvo) {
      const destino = String(mapa[l.id]).trim()
      if (!destino || destino === String(conta.conta)) { pulados++; continue }
      // Um lançamento só pode ter UMA correção. Se já tem, pula (desfazer na linha para refazer).
      const { count } = await supabase.from('lancamentos').select('id', { count: 'exact', head: true }).eq('competencia_id', id).eq('razao_id', l.id)
      if (count) { pulados++; continue }
      const ehDeb = Number(l.debito) > 0
      const valor = Number(l.debito) || Number(l.credito) || 0
      if (!valor) { pulados++; continue }
      // Estorna o lado original na conta atual e joga o valor no destino (mesma lógica do individual).
      const conta_debito = ehDeb ? destino : String(conta.conta)
      const conta_credito = ehDeb ? String(conta.conta) : destino
      const eSint = erroContaSintetica(plano, conta_debito, conta_credito)
      if (eSint) { erros.push(`${l.historico || l.id}: ${eSint}`); continue }
      const historico = (l.historico || '').trim() ? `Reclassificação · ${l.historico.trim()}` : `Reclassificação · ${conta.nome}`
      const item = `${conta.conta} · ${l.data || ''} · NF ${l.leitura?.nf || '—'}`
      await supabase.from('auditoria').insert({ competencia_id: id, modulo: 'Conciliação', item, tipo: 'Correção', detalhe: `Reclassificado para ${destino} (em lote)`, razao_id: l.id, usuario })
      const { data: lanIns } = await supabase.from('lancamentos').insert({
        competencia_id: id, data: l.data || null, conta_debito, conta_credito,
        valor, historico, documento: l.leitura?.nf ? `NF ${l.leitura.nf}` : null,
        origem: 'correcao', razao_id: l.id, usuario,
      }).select('id').single()
      // A correção herda o cliente/fornecedor do lançamento (para agrupar junto e zerar o par).
      const nomeHerda = (l.leitura?.ident && String(l.leitura.entidade || '').trim()) ? l.leitura.entidade.trim() : ''
      if (lanIns?.id && nomeHerda) acMap[lanIns.id] = nomeHerda
      // LALUR: destino é DESPESA (classif 4) → registra dedutível/indedutível (sem NF → indedutível).
      if (digito1(destino) === '4') {
        const tipoDedut = l.leitura?.nf ? 'Dedutível' : 'Indedutível'
        await supabase.from('auditoria').insert({ competencia_id: id, modulo: 'Conciliação', tipo: 'Justificativa', item: `${destino} · dedutibilidade`, detalhe: `${tipoDedut} — reclassificado de ${conta.conta} · ${money(valor)} · ${l.historico || ''}`, dedutibilidade: tipoDedut, razao_id: l.id, usuario })
      }
      // Destino de RESULTADO (3/4/5): a variação que ele recebe já está justificada (você criou).
      if (['3', '4', '5'].includes(digito1(destino))) {
        await supabase.from('auditoria').insert({ competencia_id: id, modulo: 'Comparativo', tipo: 'Justificativa', item: `${destino} · ${competencia}`, detalhe: `Recebido por reclassificação de ${conta.conta} · ${money(valor)}${l.historico ? ' · ' + l.historico : ''}`, razao_id: l.id, usuario })
      }
      feitos++
    }
    setAcertoNomes(acMap)
    await salvarNomes(nomesConf, nomesIsolados, nomesAlias, aberturaAj, acMap)
    setReclassLote(null); setSelLin(new Set())
    carregarTratados(); carregarLanc(); onMudou && onMudou()
    const partes = [`${feitos} lançamento(s) reclassificado(s)`]
    if (pulados) partes.push(`${pulados} pulado(s) (já corrigidos, sem conta ou destino igual à origem)`)
    if (erros.length) partes.push(`${erros.length} com erro de conta sintética`)
    setMsg(partes.join(' · '))
  }

  // Cria um lançamento novo DENTRO desta conta (ex.: uma tarifa/ajuste que faltou no razão).
  // Uma das pernas já vem preenchida com a conta atual. Entra em Lançamentos (Status → Domínio),
  // aparece na composição como acerto e atualiza o saldo. Fica na tela para lançar outro.
  async function criarLancamento(form) {
    if (bloqueadoFechado()) return
    const deb = String(form.conta_debito || '').trim(), cred = String(form.conta_credito || '').trim()
    if (!deb || !cred) { setMsg('Informe a conta de débito e a de crédito.'); return }
    if (deb === cred) { setMsg('Débito e crédito precisam ser contas diferentes.'); return }
    const val = Number(form.valor) || 0
    if (!(val > 0)) { setMsg('Informe um valor maior que zero.'); return }
    const eSint = erroContaSintetica(plano, deb, cred)
    if (eSint) { setMsg(eSint); return }
    // A data TEM QUE SER do mês de fechamento (aberto). Se o usuário digitou uma data de OUTRO
    // mês (ex.: julho, já fechado), NÃO lança calado nem move em silêncio — BLOQUEIA e avisa,
    // para ele corrigir a data. (Se o campo vier vazio, usa o último dia desta competência.)
    const md = String(form.data || '').match(/^(\d{4})-(\d{2})/)
    const mc = String(competencia || '').match(/^(\d{1,2})\/(\d{4})$/)
    if (md && mc && (Number(md[1]) !== Number(mc[2]) || Number(md[2]) !== Number(mc[1]))) {
      setMsg(`Não lancei: a data ${fmtDataBR(form.data)} é de OUTRO mês, não do fechamento aberto (${competencia}). Não é permitido lançar com data de outro mês (ex.: um mês já fechado) — ajuste a data para ${competencia}.`)
      return
    }
    // CONFIRMA O PERÍODO: o lançamento entra na competência ABERTA em que você está. Confirmar o
    // mês evita lançar sem querer no período errado (ex.: fazendo agosto e caindo em outro mês).
    if (!window.confirm(`Lançar em ${competencia}?\n\nEste lançamento manual entra no fechamento de ${competencia} (que está ABERTO). Confirme que é o período certo.`)) return
    const id = await getCompetenciaId()
    if (!id) { setMsg('Abra um fechamento para esta competência.'); return }
    const dataLanc = dataNaCompetencia(form.data, competencia) || null
    const { error } = await supabase.from('lancamentos').insert({
      competencia_id: id, data: dataLanc, conta_debito: deb, conta_credito: cred,
      valor: val, historico: form.historico || null, origem: 'manual', razao_id: null, usuario,
    })
    if (error) { setMsg('Não consegui gerar o lançamento: ' + error.message); return }
    setNovoLanc(false)
    setMsg(`✓ Lançamento de ${money(val)} FEITO no mês de fechamento ${competencia} — entrou no Contabilizar e atualizou o saldo.`)
    carregarLanc()
  }

  // Desvincula EM LOTE os nomes dos lançamentos selecionados (não unir com parecidos) —
  // vale para todos os meses. Útil quando o sistema juntou vários nomes distintos por engano.
  async function desvincularLote(lines) {
    if (bloqueadoFechado()) return
    const alvos = (lines || []).filter(l => !l.acerto && (l.leitura?.entidade || '').trim())
    if (!alvos.length) { setMsg('Marque linhas com nome identificado para desvincular.'); return }
    const iso = new Set(nomesIsolados)
    const aliases = { ...nomesAlias }
    let aberAj = { ...aberturaAj }
    const sep = new Set(separados)
    const ajustes = []
    const id = await getCompetenciaId()
    for (const l of alvos) {
      // Nome PRÓPRIO da linha (o do histórico, pré-apelido) — desfaz uma união por apelido.
      const proprio = String((l.historico ? lerHistorico(l.historico).entidade : '') || l.leitura?.entidade || '').trim()
      const k = chaveNome(proprio); if (!k) continue
      delete aliases[k]; iso.add(k); sep.add(sepKey(l)) // separação determinística por linha
      if (l._abertura) { const key = chaveAberturaAj(l); aberAj[key] = { ...(aberAj[key] || {}), entidade: proprio } }
      else if (l.id && id) ajustes.push({ competencia_id: id, razao_id: l.id, entidade: proprio, usuario })
      // ÚLTIMA ORDEM VENCE (inverso do Juntar): se a linha estava BAIXADA junto com outra (par),
      // desvincular DESFAZ a baixa DE FORMA PRECISA (chave exata) — ela volta separada pro em aberto.
      if (jaTratada(l) && id) {
        if (l._abertura) {
          const chaves = [...new Set([chaveAbertura(l), chaveAbBaixaForn(l)].filter(Boolean))]
          if (chaves.length) await supabase.from('auditoria').delete().eq('competencia_id', id).eq('modulo', 'Conciliação').in('item', chaves)
        } else if (l.id) {
          await supabase.from('auditoria').delete().eq('competencia_id', id).eq('modulo', 'Conciliação').eq('razao_id', l.id)
        }
      }
    }
    setNomesIsolados(iso); setNomesAlias(aliases); setAberturaAj(aberAj); setSeparados(sep)
    await salvarNomes(nomesConf, iso, aliases, aberAj, acertoNomes, baixasReabertas, sugestoesRejeitadas, modoPorNome, sep)
    if (ajustes.length) await supabase.from('ajuste_leitura').upsert(ajustes, { onConflict: 'razao_id' })
    setSelLin(new Set())
    setMsg(`${alvos.length} ${lab}(s) desvinculado(s) — separados dos nomes parecidos.`)
    carregarLanc()
  }

  // VINCULAR EM LOTE (inverso do desvincular): junta os lançamentos selecionados num
  // cliente/fornecedor SÓ, mesmo que os nomes estejam escritos diferentes ou tenham sido
  // separados antes. Desfaz o desvínculo (separados/isolados), dá a TODOS o mesmo nome (o
  // escolhido, senão o mais completo) por linha/item e grava um APELIDO FORÇADO — aplicado sem
  // a trava do "mesmo cliente" — para continuar unido nos próximos meses.
  async function vincularLote(lines, nomeAlvo) {
    if (bloqueadoFechado()) return
    const comNome = (lines || []).filter(l => (l.leitura?.entidade || '').trim() || l.acerto)
    if (comNome.length < 2) { setLoteForn(null); setMsg('Marque ao menos 2 linhas para vincular.'); return }
    // Nome alvo: o digitado; senão o MAIS COMPLETO (mais longo) entre os selecionados.
    let alvo = String(nomeAlvo || '').trim()
    if (!alvo) alvo = (comNome.map(l => String(l.leitura?.entidade || '').trim()).filter(Boolean).sort((a, b) => b.length - a.length)[0]) || ''
    if (!alvo) { setLoteForn(null); setMsg('Nenhum nome para usar como destino do vínculo.'); return }
    const kAlvo = chaveNome(alvo)
    const razaoLinhas = comNome.filter(l => !l.acerto)   // razão + saldo anterior
    const acertoLinhas = comNome.filter(l => l.acerto)   // lançamentos gerados
    // IMPORTANTE (regra do usuário): "Vincular" age SÓ nas linhas SELECIONADAS — NÃO cria apelido
    // GLOBAL (nem normal, nem forçado). O apelido forçado juntava, sem trava de "mesmo cliente",
    // TODAS as linhas daquele nome no grupo alvo (ex.: VICTOR/L&M/MJSJ caindo dentro de LENON =
    // "traz tudo"). Aqui cada linha é renomeada individualmente: razão via ajuste_leitura (razao_id),
    // abertura via aberturaAj (por título), acerto via acertoNomes (uuid). O aprendizado GLOBAL para
    // os próximos meses fica só no botão "Confirmar nome" (ação explícita), nunca no Vincular.
    const aliases = { ...nomesAlias }
    const aliasF = { ...aliasesForcados }
    const aberAjNovo = { ...aberturaAj }
    const iso = new Set(nomesIsolados)
    const sep = new Set(separados)
    for (const l of razaoLinhas) {
      const k = chaveNome(l.leitura?.entidade || '')
      // ÚLTIMA ORDEM VENCE (regra do usuário): mesmo que você tenha marcado "Não é o mesmo" antes,
      // ao mandar JUNTAR agora, tira TODOS os nomes selecionados do "isolado" — inclusive o alvo —
      // para o "é o mesmo" de agora ganhar do "não era" de antes.
      if (k) iso.delete(k)
      // VÍNCULO FORÇADO (regra do usuário: JUNTAR tem que FUNDIR e FICAR fundido): o nome de cada
      // linha selecionada passa a apontar para o ALVO, mesmo escrito diferente (ex.: "BRW VIAGENS
      // TURISMO" → "BRW VIAGENS TURISMO LTDA"). Assim os blocos do MESMO fornecedor se unem e NÃO
      // voltam a separar sozinhos nos próximos meses.
      if (k && k !== kAlvo) aliasF[k] = alvo
      // Desfaz o desvínculo determinístico desta linha, para ela poder voltar ao grupo.
      sep.delete(sepKey(l))
      // Saldo inicial: fixa o nome no próprio item (garante o mesmo grupo).
      if (l._abertura) { const key = chaveAberturaAj(l); aberAjNovo[key] = { ...(aberAjNovo[key] || {}), entidade: alvo } }
    }
    for (const l of acertoLinhas) { const k = chaveNome(l.leitura?.entidade || ''); if (k && k !== kAlvo) aliasF[k] = alvo; sep.delete(sepKey(l)) }
    // O ALVO NÃO fica isolado: ele PODE absorver os outros blocos do mesmo fornecedor (é essa a
    // intenção de "Juntar"). Tira o alvo do isolado, caso um "Não é o mesmo" antigo o tivesse posto.
    iso.delete(kAlvo)
    // Acerto (lançamento gerado): guarda o nome por uuid.
    const acMap = { ...acertoNomes }
    for (const l of acertoLinhas) { const rid = String(l.id).replace(/^ac_/, ''); if (rid) acMap[rid] = alvo }
    setNomesAlias(aliases); setAliasesForcados(aliasF); setAberturaAj(aberAjNovo); setAcertoNomes(acMap); setNomesIsolados(iso); setSeparados(sep)
    await salvarNomes(nomesConf, iso, aliases, aberAjNovo, acMap, baixasReabertas, sugestoesRejeitadas, modoPorNome, sep, aliasF)
    // Razão: também grava ajuste_leitura (força o nome na linha, mesmo "não identificada").
    const razaoIds = razaoLinhas.filter(l => !l._abertura && l.id).map(l => l.id)
    if (razaoIds.length) {
      const id = await getCompetenciaId()
      if (id) await supabase.from('ajuste_leitura').upsert(razaoIds.map(rid => ({ competencia_id: id, razao_id: rid, entidade: alvo, usuario })), { onConflict: 'razao_id' })
    }
    // REGRA DO USUÁRIO: Juntar SÓ AGRUPA — NUNCA baixa. A baixa acontece só de dois jeitos: (1)
    // AUTOMÁTICA, quando bate mesmo BLOCO + MESMA NF + valor zera; (2) MANUAL, quando você seleciona
    // e clica em Baixar (aí pode zerar com NF diferente). Juntar disparando baixa por valor (NF
    // diferente) deixava um bloco "não fecha" — não faz sentido. Então aqui só grava o vínculo.
    setSelLin(new Set()); setLoteForn(null)
    setMsg(`${comNome.length} lançamento(s) juntados em "${alvo}" — no mesmo bloco. (A baixa é pelo automático com NF igual, ou selecionando e clicando em Baixar.)`)
    carregarLanc(); onMudou && onMudou()
  }

  // Corrige o FORNECEDOR/CLIENTE de vários lançamentos de uma vez (ajuste de leitura em
  // lote): útil quando o sistema leu o nome errado em várias linhas do mesmo fornecedor.
  async function aplicarFornecedorLote(lines, nome, aprender) {
    if (bloqueadoFechado()) return
    const nm = String(nome || '').trim()
    // Nome que estava antes (p/ detectar o padrão da correção): do card (pincel) ou, no lote da
    // barra, o nome mais frequente entre as linhas selecionadas.
    let nomeAtual = loteForn?.nomeAtual || ''
    if (!nomeAtual) { const cnt = {}; for (const l of (lines || [])) { const e = String(l.leitura?.entidade || '').trim(); if (e) cnt[e] = (cnt[e] || 0) + 1 }; nomeAtual = Object.keys(cnt).sort((a, b) => cnt[b] - cnt[a])[0] || '' }
    if (!nm) { setLoteForn(null); return }
    // BLINDAGEM (regra do usuário): não varrer para dentro do alvo linhas que o HISTÓRICO
    // identifica como OUTRO fornecedor. A leitura automática já sabe o nome real de cada linha, então
    // um "Corrigir em lote" errado não pode juntar 15 pessoas num nome só (o bug do WGTECH). PULA a
    // linha quando ela é um fornecedor IDENTIFICADO DIFERENTE — salvo se o nome-alvo APARECE no
    // histórico dela (aí é correção de verdade). Sem nome / não identificado / mesmo fornecedor
    // (mesmo CNPJ ou nome próximo) → aplica normalmente.
    const tkNm = tokensNome(nm).filter(t => t.length >= 3)
    const alvoNoHistorico = l => { const hu = normNome(l.historico || ''); return tkNm.length > 0 && tkNm.every(t => hu.includes(t)) }
    const ehOutroForn = l => {
      const e = String(l.leitura?.entidade || '').trim()
      if (!e || !l.leitura?.ident) return false
      if (mesmaEntidadeForcavel(e, nm)) return false
      if (alvoNoHistorico(l)) return false
      return true
    }
    // A blindagem protege o "Corrigir em lote" da BARRA (multi-seleção) de varrer linhas de outro
    // fornecedor. Mas quando o rename vem do LÁPIS de um bloco específico (loteForn.nomeAtual setado),
    // é uma correção DELIBERADA daquele bloco — inclusive de um saldo anterior herdado/congelado:
    // a regra é o que o usuário deixou à MÃO, então aplica sempre (não barra). Ver regra do usuário.
    // DELIBERADO quando o rename vem do LÁPIS de um bloco (nomeAtual) OU da BARRA com linhas que
    // VOCÊ selecionou de propósito (deliberado). Regra do usuário: se eu marquei e mandei corrigir,
    // tem que aplicar no que marquei — SEM blindagem. A blindagem fica só para o caso sem seleção.
    const deliberadoBloco = !!loteForn?.nomeAtual || !!loteForn?.deliberado
    const pulados = deliberadoBloco ? [] : (lines || []).filter(ehOutroForn)
    const aplicar = deliberadoBloco ? (lines || []) : (lines || []).filter(l => !ehOutroForn(l))
    if (!aplicar.length) { setLoteForn(null); setMsg(`Não apliquei "${nm}": as linhas são de OUTRO fornecedor (o histórico identifica outro nome). Se for o caso, corrija pela própria linha.`); return }
    const razaoLinhas = aplicar.filter(l => !l.acerto) // razão + saldo anterior
    const acertoLinhas = aplicar.filter(l => l.acerto)  // lançamentos gerados (sem nome de origem)
    // Renomeia por APELIDO: cada nome atual dos selecionados vira o nome correto — vale para
    // saldo inicial E razão, e em todos os meses. Precisão por linha (razão) via ajuste_leitura.
    const aliases = { ...nomesAlias }
    const aberAjNovo = { ...aberturaAj }
    const iso = new Set(nomesIsolados)
    for (const l of razaoLinhas) {
      const k = chaveNome(l.leitura?.entidade || '')
      // Renomear CARREGA o desvínculo: se o nome antigo estava desvinculado (não unir com
      // parecidos), o nome novo herda esse desvínculo — assim renomear para diferenciar dois
      // fornecedores parecidos mantém eles SEPARADOS. (No merge, todos recebem o MESMO nome →
      // caem no mesmo grupo pela string exata, então continuar desvinculado não atrapalha.)
      if (k && k !== chaveNome(nm)) { aliases[k] = nm; if (iso.has(k)) iso.add(chaveNome(nm)) }
      // Saldo inicial: além do apelido, fixa o nome no PRÓPRIO título (por item) — garante que
      // todos os saldos iniciais do grupo caiam num grupo só (mesmo desvinculados/escrita diferente).
      if (l._abertura) { const key = chaveAberturaAj(l); aberAjNovo[key] = { ...(aberAjNovo[key] || {}), entidade: nm } }
    }
    // Acerto (lançamento gerado): não tem nome de origem para apelido → guarda o nome por
    // uuid do lançamento (aplicado ao recarregar). Assim a linha "não identificada" passa a
    // aparecer com o fornecedor.
    const acMap = { ...acertoNomes }
    for (const l of acertoLinhas) { const rid = String(l.id).replace(/^ac_/, ''); if (rid) acMap[rid] = nm }
    const conf = new Set(nomesConf); if (aprender) conf.add(chaveNome(nm))
    await salvarNomes(conf, iso, aliases, aberAjNovo, acMap)
    // Razão: também grava ajuste_leitura (força o nome na linha, mesmo "não identificada").
    const razaoIds = razaoLinhas.filter(l => !l._abertura && l.id).map(l => l.id)
    if (razaoIds.length) {
      const id = await getCompetenciaId()
      await supabase.from('ajuste_leitura').upsert(razaoIds.map(rid => ({ competencia_id: id, razao_id: rid, entidade: nm, usuario })), { onConflict: 'razao_id' })
    }
    setNomesConf(conf); setNomesIsolados(iso); setNomesAlias(aliases); setAberturaAj(aberAjNovo); setAcertoNomes(acMap); setSelLin(new Set()); setLoteForn(null)
    // Guarda a correção (nome antigo → novo) para SUGERIR o mesmo padrão nos outros grupos.
    if (nomeAtual && chaveNome(nomeAtual) !== chaveNome(nm)) { setUltimaCorrecao({ old: nomeAtual, neu: nm }); setSugDismiss(new Set()) }
    setMsg(`Nome "${nm}" aplicado a ${aplicar.length} lançamento(s)${aprender ? ' e aprendido' : ''}${pulados.length ? ` · ${pulados.length} pulado(s) (histórico é outro fornecedor)` : ''}.`)
    carregarLanc()
  }

  // Aprova sugestões de nome (mesmo padrão da última correção): aplica o(s) nome(s) sugerido(s)
  // em lote, num único salvamento (evita apelidos se sobrescreverem). aprender = vira confiável.
  async function aprovarSugestoesNome(sugs, fecharPainel) {
    if (!sugs || !sugs.length) return
    const aliases = { ...nomesAlias }
    const acMap = { ...acertoNomes }
    const aberAjNovo = { ...aberturaAj }
    const iso = new Set(nomesIsolados)
    const conf = new Set(nomesConf)
    const ajustes = []
    const id = await getCompetenciaId()
    for (const s of sugs) {
      const nm = String(s.sugerido || '').trim(); if (!nm) continue
      for (const l of (s.lancs || [])) {
        if (l.acerto) { const rid = String(l.id).replace(/^ac_/, ''); if (rid) acMap[rid] = nm }
        else {
          // Renomear carrega o desvínculo (ver aplicarFornecedorLote): o nome novo herda o
          // desvínculo do antigo, mantendo separados os fornecedores parecidos.
          const k = chaveNome(l.leitura?.entidade || ''); if (k && k !== chaveNome(nm)) { aliases[k] = nm; if (iso.has(k)) iso.add(chaveNome(nm)) }
          // Saldo inicial: além do apelido, fixa o nome no PRÓPRIO título (por item) — garante
          // que todos os saldos iniciais do grupo fiquem com o MESMO nome e caiam num grupo só,
          // mesmo se estiverem desvinculados ou com pequenas diferenças de escrita.
          if (l._abertura) { const key = chaveAberturaAj(l); aberAjNovo[key] = { ...(aberAjNovo[key] || {}), entidade: nm } }
          else if (l.id) ajustes.push({ competencia_id: id, razao_id: l.id, entidade: nm, usuario })
        }
      }
      conf.add(chaveNome(nm))
    }
    await salvarNomes(conf, iso, aliases, aberAjNovo, acMap)
    if (ajustes.length) await supabase.from('ajuste_leitura').upsert(ajustes, { onConflict: 'razao_id' })
    setNomesConf(conf); setNomesIsolados(iso); setNomesAlias(aliases); setAberturaAj(aberAjNovo); setAcertoNomes(acMap)
    if (fecharPainel) setUltimaCorrecao(null)
    setMsg(`${sugs.length} nome(s) corrigido(s) pelo mesmo padrão.`)
    carregarLanc()
  }

  // Confirma DE UMA VEZ todas as entidades zeradas/identificadas (uma pergunta só).
  async function confirmarTodos(grupos) {
    const items = []
    for (const g of (grupos || [])) for (const l of g.lancs) { if (l.id && !l.acerto && !jaTratada(l)) items.push({ nome: g.nome, l }) }
    if (!items.length) return
    if (!window.confirm(`Confirmar ${items.length} lançamento(s) de ${grupos.length} ${lab}(s) que já zeraram e estão identificados (sem NF)? Marca todas as linhas como conferidas, com justificativa (usuário e data). Você pode desfazer linha a linha depois.`)) return
    const id = await getCompetenciaId()
    const rows = items.map(({ nome, l }) => linhaAuditoria(l, id, nome))
    for (let i = 0; i < rows.length; i += 500) {
      const { error } = await supabase.from('auditoria').insert(rows.slice(i, i + 500))
      if (error) { setMsg('Não consegui confirmar em lote: ' + error.message); return }
    }
    marcarTratadas(items.map(x => x.l))
    setSelEnt(prev => { const s = new Set(prev); grupos.forEach(g => s.delete(g.nome)); return s })
    setFiltroSit('')
    setMsg(`${items.length} lançamento(s) de ${grupos.length} ${lab}(s) confirmado(s).`)
    carregarTratados()
  }

  // Reabre lançamentos CONFIRMADOS em lote: apaga só o registro de confirmação (mantém
  // qualquer justificativa individual) e devolve as linhas para "em aberto".
  // Reabre EM LOTE só os blocos de conciliados que NÃO fecham em zero (perna quebrada). Usa o
  // mesmo agrupamento da tela (nome+NF+valor), então reabre exatamente o que não bate — sem tocar
  // no que zerou de verdade. Opera na competência atual (não mexe em mês fechado, que nem é editado
  // aqui). É o "reabrir o que não zerou" pedido: cada par válido fica, o resto volta pro em aberto.
  async function reabrirNaoZerados() {
    const lancs = conferidosGrupos
      .filter(g => Math.abs(g.lancs.reduce((a, l) => a + ov(l), 0)) >= 0.005)
      .flatMap(g => g.lancs)
    if (!lancs.length) { setMsg('Nada a reabrir — todos os blocos conciliados já fecham em zero.'); return }
    await reabrirConferidos(lancs)
  }
  // Marca/desmarca uma linha de Conciliados para reabrir em lote (seleção manual).
  const toggleSelReabrir = l => setSelReabrir(prev => { const s = new Set(prev); s.has(l._uid) ? s.delete(l._uid) : s.add(l._uid); return s })
  // Reabre SÓ as linhas de Conciliados que o usuário marcou (pode ser de blocos diferentes).
  async function reabrirSelecionados() {
    const alvo = conferidosLancs.filter(l => selReabrir.has(l._uid))
    if (!alvo.length) return
    await reabrirConferidos(alvo)
    setSelReabrir(new Set())
  }
  // GRUPO da baixa (regra do usuário: "reabrir um reabre todos que estão ligados"): dadas as linhas
  // que o usuário mandou reabrir, acha o(s) grupo(s) `grp:` a que pertencem e DELETA a baixa de TODAS
  // as linhas desses grupos — nunca deixa perna sem contrapartida. Devolve as NFs do grupo (para
  // marcar como reabertas e não re-baixar sozinho). Baixa sem grupo (confirmação individual antiga)
  // não acha grupo → cai no fluxo linha-a-linha normal.
  async function reabrirGrupoBaixa(lancs) {
    const grps = new Set()
    const items = [...new Set((lancs || []).filter(l => l._abertura).map(l => chaveAbBaixaForn(l)).filter(Boolean))]
    const rids = [...new Set((lancs || []).filter(l => !l._abertura && l.id).map(l => l.acerto ? String(l.id).replace(/^ac_/, '') : l.id))]
    const coletar = data => { for (const r of (data || [])) { const m = /\bgrp:([\w-]+)/.exec(r.detalhe || ''); if (m) grps.add(m[1]) } }
    if (items.length) { const { data } = await supabase.from('auditoria').select('detalhe').eq('competencia_id', compId).eq('modulo', 'Conciliação').in('item', items); coletar(data) }
    if (rids.length) { const { data } = await supabase.from('auditoria').select('detalhe').eq('competencia_id', compId).eq('modulo', 'Conciliação').in('razao_id', rids); coletar(data) }
    const nfs = new Set()
    for (const g of grps) {
      const { data: sib } = await supabase.from('auditoria').select('item').eq('competencia_id', compId).eq('modulo', 'Conciliação').like('detalhe', `%grp:${g}%`)
      for (const r of (sib || [])) { const m = /·(\d+)·[^·]*·-?\d+$/.exec(r.item || '') || /·\s*NF\s*(\d+)/i.exec(r.item || ''); if (m) nfs.add(m[1]) }
      await supabase.from('auditoria').delete().eq('competencia_id', compId).eq('modulo', 'Conciliação').like('detalhe', `%grp:${g}%`)
    }
    return nfs
  }
  async function reabrirConferidos(lancs) {
    if (bloqueadoFechado()) return
    if (!lancs?.length) return
    if (!window.confirm(`Reabrir ${lancs.length} lançamento(s)? Eles voltam para "em aberto" (sem a baixa) para você revisar/corrigir de novo. O fornecedor continua o mesmo — só sai se você Corrigir/Desvincular.`)) return
    setProcessando(true) // indicador VISÍVEL já no clique (os deletes demoram)
    // GRUPO: reabrir UMA linha reabre TODAS as ligadas na mesma baixa (nunca fica perna sem par).
    const grpNfs = await reabrirGrupoBaixa(lancs)
    // Deletes em PARALELO (antes era um a um — lento para 50+ linhas).
    await Promise.all(lancs.map(async l => {
      // Par de correção auto-conciliado (estorno ↔ origem): reabrir = DESFAZER a correção —
      // remove o lançamento de acerto, a auditoria e o ajuste de leitura (pela origem).
      if (autoConc.has(l)) {
        const rid = l.acerto ? (l.razaoRef || String(l.id).replace(/^ac_/, '')) : l.id
        await supabase.from('lancamentos').delete().eq('competencia_id', compId).eq('razao_id', rid)
        await supabase.from('auditoria').delete().eq('competencia_id', compId).eq('modulo', 'Conciliação').eq('razao_id', rid)
        await supabase.from('ajuste_leitura').delete().eq('competencia_id', compId).eq('razao_id', rid)
        return
      }
      // Remove o registro que fez a linha sair (confirmação em lote OU conferência individual).
      if (l._abertura) {
        const chaves = [chaveAbertura(l)]
        if (legacyAbUnico(l)) chaves.push(chaveAberturaLegacy(l)) // limpa também o registro no formato antigo
        await supabase.from('auditoria').delete().eq('competencia_id', compId).eq('modulo', 'Conciliação').in('item', chaves)
        // A baixa pode ter sido gravada com OUTRO nome embutido (unificação do vínculo, CNPJ colado
        // no nome do pagamento). Apaga TODA baixa desta abertura pela chave SEM NOME (conta·data·NF·
        // valor), senão o registro sobrevive e a linha não reabre.
        const cents = Math.round(((Number(l.debito) || 0) - (Number(l.credito) || 0)) * 100)
        const nf = nfAb(l)
        // Apaga por conta·data·NF·valor com o NOME curinga (a baixa pode ter gravado outro nome
        // embutido). Duas formas: a NF completa atual, e o formato antigo com índice "~N" (revertido)
        // — senão o registro "~1" sobrevive e a linha não reabre.
        await supabase.from('auditoria').delete().eq('competencia_id', compId).eq('modulo', 'Conciliação').like('item', `AB·${conta.conta}·${dataAb(l)}·${nf}·%·${cents}`)
        await supabase.from('auditoria').delete().eq('competencia_id', compId).eq('modulo', 'Conciliação').like('item', `AB·${conta.conta}·${dataAb(l)}·${nf}~%·%·${cents}`)
      } else {
        let q = supabase.from('auditoria').delete().eq('competencia_id', compId).eq('modulo', 'Conciliação')
        q = l.acerto ? q.eq('razao_id', String(l.id).replace(/^ac_/, '')) : q.eq('razao_id', l.id)
        await q
        // A confirmação em lote SOBREVIVE à reimportação do razão pela chave ESTÁVEL (conta·data·NF,
        // no campo `item`) — o razao_id novo não acha o registro antigo. Para razão com item ÚNICO,
        // apaga também por essa chave; senão o "Reabrir" não surtia efeito.
        if (!l.acerto && itemUnico(l)) {
          await supabase.from('auditoria').delete().eq('competencia_id', compId).eq('modulo', 'Conciliação').eq('item', itemConc(l))
        }
      }
    }))
    // PERSISTE o reabrir: os que zeraram POR NOME (automático, sem par de verdade — NF/valor
    // diferentes) voltam pro em aberto e NÃO conciliam sozinhos de novo. Ficam compondo o saldo
    // até você baixar à mão (que aí vira conexão manual). autoConc (estorno↔origem) já foi
    // desfeito acima, não precisa marcar. A marca some quando a linha some do razão.
    // NFs do GRUPO reaberto: marca como "manter em aberto" para o automático NÃO re-baixar sozinho
    // (você reabriu de propósito). Ao baixar de novo à mão, o conectarSelecionados limpa essa marca.
    const nrb = new Set(baixasReabertas)
    for (const nf of grpNfs) nrb.add(`${conta.conta}·${nf}`)
    const paraMarcar = lancs.filter(l => !autoConc.has(l))
    if (paraMarcar.length || nrb.size !== baixasReabertas.size) {
      const s = new Set(conciliadosReabertos)
      for (const l of paraMarcar) s.add(chaveReabrir(l))
      setConciliadosReabertos(s); setBaixasReabertas(nrb)
      await salvarNomes(nomesConf, nomesIsolados, nomesAlias, aberturaAj, acertoNomes, nrb, sugestoesRejeitadas, modoPorNome, separados, aliasesForcados, s)
    }
    await descongelar(lancs) // tira do congelado — foi o usuário que pediu para reabrir
    setMsg(`${lancs.length} lançamento(s) reaberto(s) — voltaram para o em aberto.`)
    carregarTratados(); carregarLanc(); onMudou && onMudou()
  }
  // Reabre uma baixa AUTOMÁTICA por NF: registra a NF como "manter em aberto" (persistido) para
  // NÃO baixar de novo no automático — os lançamentos voltam para o em aberto para vincular à mão.
  async function reabrirBaixaNF(lancs) {
    if (bloqueadoFechado()) return
    if (!lancs?.length) return
    if (!window.confirm(`Reabrir ${lancs.length} lançamento(s) que o sistema baixou por NF? Voltam para "em aberto" para você vincular manualmente (não baixam mais sozinhos).`)) return
    setProcessando(true) // indicador VISÍVEL já no clique
    // GRUPO: se essas linhas foram baixadas à mão em conjunto (têm `grp:`), reabre o GRUPO INTEIRO
    // (deleta a baixa de todas as ligadas) — nunca deixa perna sem contrapartida.
    const grpNfs = await reabrirGrupoBaixa(lancs)
    const s = new Set(baixasReabertas)
    for (const l of lancs) { const nf = nfKey(l.leitura?.nf); if (nf) s.add(`${conta.conta}·${nf}`) }
    for (const nf of grpNfs) s.add(`${conta.conta}·${nf}`)
    setBaixasReabertas(s)
    await salvarNomes(nomesConf, nomesIsolados, nomesAlias, aberturaAj, acertoNomes, s)
    await descongelar(lancs) // tira do congelado — foi o usuário que pediu para reabrir
    setMsg(`${lancs.length} lançamento(s) reaberto(s) — voltaram para o em aberto para vincular à mão.`)
    carregarLanc(); onMudou && onMudou()
  }
  // Marca/desmarca uma linha de BAIXADOS POR NF (automático) para reabrir em lote.
  const toggleSelReabrirNF = l => setSelReabrirNF(prev => { const s = new Set(prev); s.has(l._uid) ? s.delete(l._uid) : s.add(l._uid); return s })
  // Reabre SÓ as linhas do automático que o usuário marcou (mesma regra do manual: só o que eu seleciono).
  async function reabrirBaixaNFSel() {
    const alvo = [...baixados].filter(l => selReabrirNF.has(l._uid))
    if (!alvo.length) return
    await reabrirBaixaNF(alvo)
    setSelReabrirNF(new Set())
  }

  // Desfazer uma correção/estorno: remove o lançamento de acerto e o registro de
  // auditoria daquela linha; a linha volta a ficar pendente e o saldo se reverte.
  async function desfazerCorrecao(alvo) {
    if (bloqueadoFechado()) return
    const linha = (alvo && typeof alvo === 'object') ? alvo : null
    // Linha de ABERTURA: a conferência está na auditoria pela chave "AB·…" (sem razao_id).
    if (linha && linha._abertura) {
      const chaves = [chaveAbertura(linha)]
      if (legacyAbUnico(linha)) chaves.push(chaveAberturaLegacy(linha)) // limpa também o formato antigo
      await supabase.from('auditoria').delete().eq('competencia_id', compId).eq('modulo', 'Conciliação').in('item', chaves)
      setTratadosAb(prev => { const s = new Set(prev); chaves.forEach(c => s.delete(c)); return s })
      setVerCorr(null); setMsg('Conferência desfeita — a linha voltou a ficar pendente.')
      carregarTratados(); carregarLanc(); return
    }
    const razaoId = linha ? linha.id : alvo
    await supabase.from('lancamentos').delete().eq('competencia_id', compId).eq('razao_id', razaoId)
    await supabase.from('auditoria').delete().eq('competencia_id', compId).eq('modulo', 'Conciliação').eq('razao_id', razaoId)
    await supabase.from('ajuste_leitura').delete().eq('competencia_id', compId).eq('razao_id', razaoId)
    setTratados(prev => { const s = new Set(prev); s.delete(razaoId); return s })
    setVerCorr(null)
    setMsg('Correção desfeita — a linha voltou a ficar pendente.')
    carregarLanc()
    onMudou && onMudou()
  }

  // Clique numa linha: acerto → ver/desfazer (pelo lançamento de origem); linha já
  // tratada → ver/desfazer; senão → tela de justificar/corrigir.
  function abrirLinha(l) {
    setMsg('')
    // Acerto (estorno/reclassificação): abre o modal para VER/DESFAZER e também CORRIGIR o
    // nome do fornecedor/cliente — guarda o uuid do próprio acerto (_acertoId) para salvar o
    // nome por lançamento, mesmo quando não há origem no razão (razaoRef) para herdar o nome.
    if (l.acerto) { setVerCorr({ ...l, id: l.razaoRef || String(l.id).replace(/^ac_/, ''), _acertoId: String(l.id).replace(/^ac_/, '') }); return }
    jaTratada(l) ? setVerCorr(l) : setAcao(l)
  }
  // Define o nome do fornecedor/cliente de um lançamento de ACERTO (estorno/reclassificação),
  // salvo por uuid (acertoNomes) — assim ele passa a agrupar pelo fornecedor certo na conta
  // de destino, mesmo sem razão de origem nesta conta para herdar o nome.
  async function corrigirNomeAcerto(linha, nome) {
    const rid = linha?._acertoId || String(linha?.id || '').replace(/^ac_/, '')
    if (!rid) return
    const nm = String(nome || '').trim()
    const acMap = { ...acertoNomes, [rid]: nm }
    setAcertoNomes(acMap)
    await salvarNomes(nomesConf, nomesIsolados, nomesAlias, aberturaAj, acMap)
    setVerCorr(null)
    setMsg(nm ? `Fornecedor "${nm}" definido para o lançamento de acerto.` : 'Nome do acerto removido.')
    carregarLanc()
  }
  // Informa/arruma a NF de um lançamento de ACERTO já tratado — é só INFORMAÇÃO (não é correção de
  // partida). Grava no campo `documento` do lançamento; o loader lê de lá para casar por número.
  async function salvarNFAcerto(linha, nf) {
    if (bloqueadoFechado()) return
    const rid = linha?._acertoId || String(linha?.id || '').replace(/^ac_/, '')
    if (!rid) return
    const id = await getCompetenciaId()
    const nfLimpa = String(nf || '').trim()
    const { error } = await supabase.from('lancamentos').update({ documento: nfLimpa ? ('NF ' + nfLimpa) : null }).eq('id', rid).eq('competencia_id', id)
    if (error) { setMsg('Não consegui salvar a NF: ' + error.message); return }
    setVerCorr(null)
    setMsg(nfLimpa ? `NF ${nfLimpa} salva no lançamento.` : 'NF removida do lançamento.')
    carregarLanc()
  }

  return (
    <Wrapper>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 10, marginBottom: 16 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <span onClick={onVoltar} style={{ color: '#8FB0FF', fontSize: 13, cursor: 'pointer' }}><i className="ti ti-chevron-left" /> Conciliação</span>
          <span style={{ color: theme.sub }}>/</span>
          <span style={{ fontSize: 13, fontWeight: 600 }}>{conta.conta} · {conta.nome}</span>
          <span style={{ fontSize: 11.5, fontWeight: 700, padding: '2px 9px', borderRadius: 10, whiteSpace: 'nowrap', color: periodoFechado ? theme.red : theme.green, background: periodoFechado ? 'rgba(229,72,77,0.14)' : 'rgba(48,164,108,0.12)' }} title={periodoFechado ? 'Este mês está FECHADO — somente leitura. Reabra o fechamento para editar.' : 'Este mês está aberto para edição.'}>
            <i className={`ti ${periodoFechado ? 'ti-lock' : 'ti-lock-open'}`} /> {competencia} · {periodoFechado ? 'FECHADO (só leitura)' : 'aberto'}
          </span>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
          <span style={{ color: theme.sub, fontSize: 12 }}><i className="ti ti-click" /> Clique num lançamento para justificar ou corrigir.</span>
          {tipoCta !== 'saldo' && (
            <button className="btn btn-ghost" style={{ fontSize: 12.5, padding: '6px 12px', borderColor: ehEntidadeConta ? theme.accent : theme.cb, color: ehEntidadeConta ? theme.accent : undefined }}
              onClick={alternarPorNome}
              title={ehEntidadeConta ? 'Está agrupando por nome (cliente/fornecedor). Clique para desligar.' : 'Agrupar esta conta por nome (cliente/fornecedor/adiantamento): casa débito × crédito do mesmo nome e o que zera some.'}>
              <i className={`ti ${ehEntidadeConta ? 'ti-users' : 'ti-users-plus'}`} /> Por nome: {ehEntidadeConta ? 'ligado' : 'desligado'}
            </button>
          )}
          <button className="btn btn-ghost" style={{ fontSize: 12.5, padding: '6px 12px' }}
            onClick={async () => { await forcarReleituraFoto(empresaId, compId, conta.conta); carregarLanc() }}
            title="Reler a composição desta conta do zero (descarta a foto em cache e recalcula a cadeia). Use se desconfiar que a abertura ficou desatualizada. NÃO apaga baixas, junções nem correções — só reencaixa a leitura.">
            <i className="ti ti-refresh" /> Forçar releitura
          </button>
          <button className="btn" style={{ fontSize: 12.5, padding: '6px 12px' }} onClick={() => setNovoLanc(true)}
            title="Incluir um lançamento novo nesta conta (ex.: tarifa/ajuste que faltou no razão)">
            <i className="ti ti-file-plus" /> Novo lançamento
          </button>
        </div>
      </div>

      {msg && <p style={{ color: theme.green, fontSize: 13, marginBottom: 12 }}><i className="ti ti-circle-check" /> {msg}</p>}
      {/* Indicador VISÍVEL de processamento — fica fixo no topo enquanto o sistema recalcula/grava,
          para não parecer que "não está acontecendo nada". */}
      {processando && (
        <div style={{ position: 'fixed', top: 14, left: '50%', transform: 'translateX(-50%)', zIndex: 200, display: 'flex', alignItems: 'center', gap: 10, padding: '9px 18px', background: theme.accent, color: '#fff', borderRadius: 24, boxShadow: '0 8px 30px rgba(0,0,0,0.35)', fontSize: 13, fontWeight: 700 }}>
          <i className="ti ti-loader-2" style={{ display: 'inline-block', animation: 'girar 0.8s linear infinite' }} /> Processando…
          <style>{'@keyframes girar{from{transform:rotate(0)}to{transform:rotate(360deg)}}'}</style>
        </div>
      )}

      {/* Resumo + amarração — débito/crédito/saldo já incluem as correções pendentes. */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill,minmax(150px,1fr))', gap: 12, marginBottom: Math.abs(ajNet) > 0.005 ? 6 : 16 }}>
        <Tile label="Saldo inicial" v={moneyDC(conta.saldo_inicial)} hint="Ver a composição de abertura (arrastada do mês anterior)"
          onClick={() => setVerComposic({ titulo: `Composição do saldo inicial · ${conta.conta} ${conta.nome}`, itens: lanc.filter(l => l._abertura) })} />
        <Tile label="Débito" v={money((Number(conta.debito) || 0) + ajDeb)} cor={theme.green} />
        <Tile label="Crédito" v={money((Number(conta.credito) || 0) + ajCred)} cor={theme.red} />
        <Tile label="Saldo atual" v={moneyDC((Number(conta.saldo_final) || 0) + ajNet)} hint="Ver a composição do saldo final (o que segue em aberto — arrasta para o próximo mês)"
          onClick={() => setVerComposic({ titulo: `Composição do saldo final · ${conta.conta} ${conta.nome}`, itens: emAbertoEff })} />
        <Tile label="Diferença (amarração)" v={money(dif)} cor={Math.abs(dif) < 0.01 ? theme.green : theme.yellow}
          hint={`O que fica EM ABERTO tem que somar exatamente o Saldo atual (o do Painel). Verde = bate. Diferente de zero = tem baixa errada (quase sempre uma baixa automática que não era par).`} />
      </div>
      {Math.abs(ajNet) > 0.005 && <p style={{ color: theme.accent, fontSize: 11.5, margin: '0 0 16px' }}>
        <i className="ti ti-adjustments-alt" /> Débito, crédito e saldo já incluem {moneyDC(ajNet)} de correções pendentes de contabilização (balancete: débito {money(conta.debito)} · crédito {money(conta.credito)} · saldo {moneyDC(conta.saldo_final)}).
      </p>}
      {/* Amarração explícita nos termos do usuário: a soma do que está EM ABERTO tem que bater com o
          saldo do Painel. Se não bate, quase sempre é uma baixa automática que não era par de verdade. */}
      {tipoCta !== 'saldo' && (Math.abs(dif) < 0.01 ? (
        <p style={{ color: theme.green, fontSize: 11.5, margin: '0 0 16px', display: 'flex', alignItems: 'center', gap: 6 }}>
          <i className="ti ti-circle-check" /> <span>Em aberto <b>bate</b> com o Painel: a composição soma <b>{moneyDC((Number(conta.saldo_final) || 0) + ajNet)}</b> — igual ao saldo final.</span>
        </p>
      ) : (
        <p style={{ color: theme.yellow, fontSize: 12, margin: '0 0 16px', display: 'flex', alignItems: 'flex-start', gap: 6 }}>
          <i className="ti ti-alert-triangle" style={{ marginTop: 2 }} /> <span>Em aberto <b>NÃO bate</b> com o Painel: a composição soma <b>{moneyDC((Number(conta.saldo_final) || 0) + ajNet - dif)}</b>, mas o saldo é <b>{moneyDC((Number(conta.saldo_final) || 0) + ajNet)}</b> — <b>diferença de {money(dif)}</b>.
          {Math.abs(difAbertura) >= 0.01 && <> <b>{money(difAbertura)}</b> é <b>saldo inicial não detalhado</b> em títulos de “Saldo anterior” (a <b>carga de abertura</b> desta conta está incompleta nesse valor) — complete a abertura em <b>Base de Informações → saldo inicial</b> (lance o título do fornecedor certo).</>}
          {Math.abs(difBaixa) >= 0.01 && <> <b>{money(difBaixa)}</b> é <b>baixa desbalanceada</b> (par que não fecha): abra <b>“Conferidos neste mês”</b> e <b>Reabra</b> o item, depois baixe à mão o par certo.</>}</span>
        </p>
      ))}

      {/* Natureza do saldo: Ativo credor / Passivo devedor (sem ser redutora) */}
      {(() => {
        const inv = saldoInvertido(conta.classifRaw, conta.nome, (Number(conta.saldo_final) || 0) + ajNet, herdaRedutoraConta(conta))
        if (!inv) return null
        const classe = inv === 'credor' ? 'Ativo' : 'Passivo'
        return (
          <div style={{ background: 'rgba(229,72,77,0.10)', border: `1px solid ${theme.red}`, borderRadius: 12, display: 'flex', alignItems: 'flex-start', gap: 10, padding: '12px 14px', marginBottom: 14 }}>
            <i className="ti ti-alert-octagon" style={{ color: theme.red, fontSize: 18, marginTop: 1 }} />
            <span style={{ color: theme.text, fontSize: 13 }}>Esta conta do <b>{classe}</b> está com <b>saldo {inv}</b> e não é redutora — confira os lançamentos abaixo e corrija o que estiver invertido.</span>
          </div>
        )
      })()}

      {/* Conferência (documento → verde; confirmar + justificar → amarelo) */}
      <CardConferencia conta={conta} reg={reg} compId={compId} usuario={usuario} saldoAjuste={ajNet} composicao={tipoCta !== 'saldo'} onSalvo={onSalvarConf} />

      {tipoCta !== 'saldo' && (
        <RelatoriosComposicao conta={conta} emAberto={emAbertoTodos} zerados={zerados} contraDe={contraDe}
          auto={baixados} exemptos={new Set([...conexaoManualLancs, ...autoConcLancs, ...confirmadosLancs])} />
      )}

      {/* Impostos: baixa do mês anterior + memória de cálculo */}
      {tipoConta(conta.nome) === 'Imposto' && <ImpostoCards conta={conta} />}

      {ehEntidadeConta ? (
      <>
      {/* Composição agrupada por cliente/fornecedor */}
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, flexWrap: 'wrap', margin: '4px 0 10px' }}>
        <p style={{ color: theme.sub, fontSize: 11, fontWeight: 600, textTransform: 'uppercase', letterSpacing: .5, margin: 0 }}>
          O que compõe o saldo — por {lab}
        </p>
        <div style={{ position: 'relative', minWidth: 240 }}>
          <i className="ti ti-search" style={{ position: 'absolute', left: 9, top: '50%', transform: 'translateY(-50%)', color: theme.sub, fontSize: 14 }} />
          <input className="input" value={buscaNome} onChange={e => setBuscaNome(e.target.value)}
            placeholder={`Buscar por nome, NF ou valor…`} style={{ fontSize: 12.5, padding: '6px 28px 6px 30px', width: '100%' }} />
          {buscaNome && <i className="ti ti-x" onClick={() => setBuscaNome('')} style={{ position: 'absolute', right: 8, top: '50%', transform: 'translateY(-50%)', color: theme.sub, cursor: 'pointer', fontSize: 14 }} />}
        </div>
      </div>
      {termoBusca && <p style={{ color: theme.sub, fontSize: 12, margin: '0 0 10px' }}><i className="ti ti-filter" style={{ color: theme.accent }} /> {listaVis.length} {lab}(s) com “{buscaNome}”. <span onClick={() => setBuscaNome('')} style={{ color: theme.accent, cursor: 'pointer' }}>limpar</span></p>}

      {/* Avisos da composição em CHIPS compactos (uma linha), agrupados por prioridade.
          Clicar num chip mostra o detalhe e filtra a lista (aproximada é só informativa). */}
      {(() => {
        const avisos = [
          anomalos.length > 0 && { key: 'devedor', sev: 'red', grupo: 'acao', n: anomalos.length, rot: `Saldo ${natAnom}`, filtra: true,
            full: <>{anomalos.length} {lab}(s) com saldo <b>{natAnom}</b> (natureza invertida) — verifique{anomalos.length <= 4 ? `: ${anomalos.join(', ')}` : ''}.</> },
          totalSemTitulo > 0 && { key: 'semtitulo', sev: 'red', grupo: 'acao', n: totalSemTitulo, rot: 'NF não confere', filtra: true,
            full: <>{totalSemTitulo} baixa(s) com NF que não confere com nenhum título deste {lab} — para o saldo zerar, a NF do recebimento tem que ser a mesma do faturamento.</> },
          revs > 0 && { key: 'incerta', sev: 'yellow', grupo: 'acao', n: revs, rot: 'Leitura incerta', filtra: true,
            full: <>{revs} lançamento(s) com leitura incerta — corrija o {lab} para o sistema aprender.</> },
          aproximadas.length > 0 && { key: 'aproximadas', sev: 'blue', grupo: 'conferir', n: aproximadas.length, rot: 'NF aproximada', filtra: false,
            full: <>{aproximadas.length} par(es) conciliado(s) por <b>NF</b> ignorando <b>zeros à esquerda</b> (mesmo número, só formatação do Domínio — ex.: {aproximadas.slice(0, 4).join('; ')}). É o <b>mesmo título</b>; confira em “Conciliados”.</> },
          unificados > 0 && { key: 'unificados', sev: 'blue', grupo: 'conferir', n: unificados, rot: 'Nomes unificados', filtra: true,
            full: <>{unificados} {lab}(s) com nomes parecidos foram <b>unificados</b> — confira se é mesmo o mesmo {lab} (veja “nomes unidos” em cada card).</> },
        ].filter(Boolean)
        if (!avisos.length) return null
        const cor = { red: theme.red, yellow: theme.yellow, blue: theme.accent }
        const bgA = { red: 'rgba(229,72,77,0.13)', yellow: 'rgba(245,166,35,0.14)', blue: 'rgba(74,124,255,0.14)' }
        const grupos = [{ g: 'acao', label: 'Precisa de ação' }, { g: 'conferir', label: 'Conferir' }]
        const ativoAviso = avisos.find(a => a.key === filtroSit)
        const chip = a => {
          const on = filtroSit === a.key
          return (
            <button key={a.key} onClick={() => setFiltroSit(f => f === a.key ? '' : a.key)}
              title={on ? 'Clique para limpar' : 'Ver detalhe e filtrar'}
              style={{ display: 'inline-flex', alignItems: 'center', gap: 7, padding: '6px 12px 6px 10px', borderRadius: 22, border: `1px solid ${on ? cor[a.sev] : theme.cb}`, background: on ? bgA[a.sev] : theme.input, color: theme.text, cursor: 'pointer', fontSize: 12.5, whiteSpace: 'nowrap', boxShadow: on ? `0 0 0 1px ${cor[a.sev]} inset` : 'none' }}>
              <span style={{ width: 8, height: 8, borderRadius: '50%', background: cor[a.sev], flexShrink: 0 }} />
              <b style={{ color: cor[a.sev], fontVariantNumeric: 'tabular-nums' }}>{a.n}</b> {a.rot}
            </button>
          )
        }
        return (
          <div style={{ marginBottom: 14 }}>
            <div style={{ display: 'flex', gap: 14, alignItems: 'flex-start', flexWrap: 'wrap' }}>
              {grupos.map((grp, gi) => {
                const items = avisos.filter(a => a.grupo === grp.g)
                if (!items.length) return null
                return (
                  <div key={grp.g} style={{ display: 'flex', gap: 12, alignItems: 'flex-start' }}>
                    {gi > 0 && <div style={{ width: 1, alignSelf: 'stretch', background: theme.border, marginTop: 4 }} />}
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                      <span style={{ fontSize: 10, fontWeight: 700, letterSpacing: .6, textTransform: 'uppercase', color: theme.sub, paddingLeft: 2 }}>{grp.label}</span>
                      <div style={{ display: 'flex', gap: 7, flexWrap: 'wrap' }}>{items.map(chip)}</div>
                    </div>
                  </div>
                )
              })}
            </div>
            {ativoAviso && (
              <div style={{ display: 'flex', alignItems: 'flex-start', gap: 9, marginTop: 12, padding: '10px 13px', background: theme.input, borderRadius: 10, borderLeft: `3px solid ${cor[ativoAviso.sev]}` }}>
                <i className="ti ti-info-circle" style={{ color: cor[ativoAviso.sev], fontSize: 16, marginTop: 1, flexShrink: 0 }} />
                <span style={{ color: theme.text, fontSize: 12.5, flex: 1 }}>
                  {ativoAviso.full}
                  {ativoAviso.filtra && <span style={{ color: theme.sub }}> · mostrando <b>{listaVis.length}</b> de {lista.length} {lab}(s).</span>}
                </span>
                <button className="btn btn-ghost" style={{ fontSize: 12, padding: '3px 10px', flexShrink: 0 }} onClick={() => setFiltroSit('')}><i className="ti ti-x" /> limpar</button>
              </div>
            )}
          </div>
        )
      })()}

      {carregando && lanc.length === 0 ? (
        <p style={{ color: theme.sub, fontSize: 13 }}>Carregando…</p>
      ) : lanc.length === 0 ? (
        <Aviso icon="ti-inbox" texto="Sem lançamentos nesta conta." />
      ) : !algoEmAberto ? (
        <>
        <div style={{ background: theme.card, border: `0.5px solid ${theme.cb}`, borderRadius: 12, padding: '20px 22px', display: 'flex', alignItems: 'center', gap: 14 }}>
          <i className="ti ti-circle-check" style={{ fontSize: 22, color: theme.green }} />
          <p style={{ fontSize: 13.5, color: theme.text, margin: 0 }}>Nada em aberto — débitos e créditos se conciliaram por NF (saldo zerado). Anexe o relatório de {natCredito ? 'contas a pagar' : 'contas a receber'} ou justifique no card acima.</p>
        </div>
        {blocoReabrirBaixados}
        </>
      ) : (<>
      {confirmaveis.length > 0 && (() => {
        const selConf = confirmaveis.filter(g => selEnt.has(g.nome))
        const todosSel = selConf.length === confirmaveis.length && confirmaveis.length > 0
        return (
        <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap', padding: '10px 14px', marginBottom: 12, background: 'rgba(48,164,108,0.10)', border: `1px solid ${theme.green}`, borderRadius: 12 }}>
          <i className="ti ti-checks" style={{ color: theme.green, fontSize: 18 }} />
          <span style={{ color: theme.text, fontSize: 13, flex: 1, minWidth: 200 }}><b>{confirmaveis.length}</b> {lab}(s) identificado(s) e <b>zerado(s) sem NF</b> — <b>sugestão</b>: marque quais quer aprovar e baixar em lote. Com NF + valor batendo, a baixa é automática.</span>
          <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12.5, color: theme.sub, cursor: 'pointer' }}>
            <input type="checkbox" checked={todosSel} ref={el => { if (el) el.indeterminate = selConf.length > 0 && !todosSel }}
              onChange={e => setSelEnt(e.target.checked ? new Set(confirmaveis.map(g => g.nome)) : new Set())} /> Selecionar todos
          </label>
          <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12.5, color: theme.sub, cursor: 'pointer' }}>
            <input type="checkbox" checked={filtroSit === 'confirmaveis'} onChange={e => setFiltroSit(e.target.checked ? 'confirmaveis' : '')} /> Mostrar só esses
          </label>
          <button className="btn" disabled={!selConf.length} style={{ fontSize: 12.5, background: selConf.length ? theme.green : undefined, borderColor: selConf.length ? theme.green : undefined, opacity: selConf.length ? 1 : 0.5 }}
            onClick={() => confirmarTodos(selConf)}>
            <i className="ti ti-checks" /> Confirmar selecionados ({selConf.length})
          </button>
        </div>
        )
      })()}
      {sugestoesNome.length > 0 && (
        <div style={{ padding: '10px 14px', marginBottom: 12, background: 'rgba(74,124,255,0.10)', border: `1px solid ${theme.accent}`, borderRadius: 12 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap', marginBottom: 8 }}>
            <i className="ti ti-wand" style={{ color: theme.accent, fontSize: 18 }} />
            <span style={{ color: theme.text, fontSize: 13, flex: 1, minWidth: 200 }}>Você arrumou <b>{ultimaCorrecao.neu}</b>. Achei <b>{sugestoesNome.reduce((s, x) => s + x.lancs.length, 0)}</b> lançamento(s) com a <b>mesma escrita</b> no histórico — aprove para trazer pro <b>mesmo bloco</b> (o histórico não muda):</span>
            <button className="btn" style={{ fontSize: 12.5, background: theme.accent, borderColor: theme.accent }} onClick={() => aprovarSugestoesNome(sugestoesNome, true)}><i className="ti ti-checks" /> Aprovar todos ({sugestoesNome.reduce((s, x) => s + x.lancs.length, 0)})</button>
            <button className="btn btn-ghost" style={{ fontSize: 12.5, color: theme.sub }} onClick={() => setUltimaCorrecao(null)} title="Fechar — não corrigir agora"><i className="ti ti-x" /></button>
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            {sugestoesNome.map((s, si) => (
              <div key={si} style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', padding: '7px 10px', background: theme.card, border: `1px solid ${theme.border}`, borderRadius: 8 }}>
                <span style={{ flex: 1, minWidth: 220, fontSize: 12.5, color: theme.text }}>
                  <span style={{ color: theme.sub, textDecoration: 'line-through' }}>{s.atual}</span>
                  <i className="ti ti-arrow-right" style={{ margin: '0 7px', color: theme.accent }} />
                  <b>{s.sugerido}</b>
                  <span style={{ marginLeft: 8, fontSize: 10.5, fontWeight: 700, color: theme.sub, background: theme.input, borderRadius: 20, padding: '1px 7px', textTransform: 'uppercase', letterSpacing: .3 }}>{s.tipo === 'cliente' ? `mesmo ${lab}` : s.tipo === 'padrao' ? `mesma escrita · ${s.lancs.length}` : 'mesmo padrão'}</span>
                </span>
                <button className="btn" style={{ fontSize: 12, padding: '4px 12px', background: theme.green, borderColor: theme.green }} onClick={() => aprovarSugestoesNome([s], false)}><i className="ti ti-check" /> Aprovar</button>
                <button className="btn btn-ghost" style={{ fontSize: 12, padding: '4px 12px', color: theme.sub }} onClick={() => setSugDismiss(prev => new Set(prev).add(chaveNome(s.atual)))} title="Não é o mesmo — descartar esta sugestão"><i className="ti ti-x" /> Não</button>
              </div>
            ))}
          </div>
        </div>
      )}
      {sugeridosVinculo.length > 0 && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap', padding: '10px 14px', marginBottom: 12, background: 'rgba(74,124,255,0.10)', border: `1px solid ${theme.accent}`, borderRadius: 12 }}>
          <i className="ti ti-link" style={{ color: theme.accent, fontSize: 18 }} />
          <span style={{ color: theme.text, fontSize: 13, flex: 1, minWidth: 200 }}><b>{sugeridosVinculo.length}</b> sugestão(ões) de <b>vínculo</b> (cliente e valor batem, NF diferente) — aparecem <b>no card de cada cliente</b> abaixo, com <b>Aprovar</b> / <b>Não aprovar</b>. No automático só baixa com NF idêntica.</span>
          <button className="btn btn-ghost" style={{ fontSize: 12.5 }} onClick={() => aprovarVinculos(sugeridosVinculo)}><i className="ti ti-checks" /> Aprovar todas ({sugeridosVinculo.length})</button>
        </div>
      )}
      {filtroSit === 'confirmaveis' && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', padding: '8px 12px', marginBottom: 12, background: theme.input, borderRadius: 10, fontSize: 12.5, color: theme.sub }}>
          <i className="ti ti-filter" style={{ color: theme.accent }} />
          <span>Filtrando por <b style={{ color: theme.text }}>identificado e zerado sem NF</b> · mostrando <b style={{ color: theme.text }}>{listaVis.length}</b> de {lista.length} {lab}(s).</span>
          <button className="btn btn-ghost" style={{ fontSize: 12, padding: '3px 10px', marginLeft: 'auto' }} onClick={() => setFiltroSit('')}><i className="ti ti-x" /> Limpar filtro</button>
        </div>
      )}
      {listaVis.map((g, gi) => {
        const grp = g.lancs
        const gt = g.total
        const unk = g.unk
        const semTit = baixaSemTitulo(g) // baixas com NF que não casa com título
        const hasRev = grp.some(l => l.leitura.conf !== 'alta' && !jaTratada(l))
        const anom = gt < -0.005 // natureza invertida (cliente credor / fornecedor devedor)
        const borda = (anom || semTit.size > 0) ? theme.red : hasRev ? theme.yellow : theme.cb
        // Confirmar em lote: só quando a composição já ZEROU, o nome está identificado e não
        // há erro de NF/natureza — e ainda restam linhas pendentes (não tratadas).
        const podeConfirmar = podeConfirmarEnt(g)
        // Sugestões de vínculo DESTE cliente (par título ↔ pagamento, cliente + valor batem,
        // NF diferente): mostradas dentro do card, no contexto, para revisar e aprovar aqui.
        const sugsCard = sugeridosVinculo.filter(p => grp.includes(p.a) && grp.includes(p.b))
        // PARCELAMENTO: monta a sequência de render intercalando um CABEÇALHO (nota + saldo a
        // pagar) antes das linhas de cada grupo de parcelamento, e mantém as demais soltas.
        const valAbs = x => Math.abs((Number(x.debito) || 0) - (Number(x.credito) || 0))
        // AUTO-PARCELAMENTO (regra do usuário: mesma NF + mesmo quadro): dentro deste bloco, uma
        // MESMA NF com 2+ linhas em aberto vira um parcelamento SOZINHA — sem precisar marcar. Pula
        // as NFs que o usuário já "tirou" (parcelDesfeitos). Soma-se aos manuais/herdados (que têm
        // prioridade por linha). Não baixa nada — só a ligação visual.
        const nfCount = {}
        for (const x of grp) { const raw = x.leitura?.nf; if (ehCompetencia(raw)) continue; const k = nfKey(raw); if (k) nfCount[k] = (nfCount[k] || 0) + 1 }
        const autoNf = k => !!k && nfCount[k] >= 2 && !parcelDesfeitos.has(`${conta.conta}·${k}`)
        const parcelDeEf = l => {
          const m = parcelDe(l); if (m) return m
          const raw = l.leitura?.nf
          if (ehCompetencia(raw)) return null
          const k = nfKey(raw)
          return autoNf(k) ? { id: `auto:${k}`, conta: conta.conta, nf: raw, entidade: l.leitura?.entidade || '', origem: 'auto' } : null
        }
        const vistosPar = new Set()
        const renderSeq = []
        for (const l of grp) {
          const pg = parcelDeEf(l)
          if (!pg) { renderSeq.push({ kind: 'linha', l, parcel: false }); continue }
          if (vistosPar.has(pg.id)) continue
          vistosPar.add(pg.id)
          const membros = grp.filter(x => parcelDeEf(x)?.id === pg.id)
          const valorNota = membros.filter(x => Number(x[ladoOrigem]) > 0.005).reduce((s, x) => s + valAbs(x), 0)
          const pago = membros.filter(x => Number(x[ladoBaixa]) > 0.005).reduce((s, x) => s + valAbs(x), 0)
          let totalP = 0
          for (const x of membros) { const m = String(x.historico || '').match(/\b(\d{1,2})\s*\/\s*(\d{1,2})\b/); if (m) totalP = Math.max(totalP, Number(m[2]) || 0) }
          renderSeq.push({ kind: 'header', pg, valorNota, pago, falta: valorNota - pago, npag: membros.filter(x => Number(x[ladoBaixa]) > 0.005).length, totalP })
          membros.forEach((x, mi) => renderSeq.push({ kind: 'linha', l: x, parcel: true, fimParcel: mi === membros.length - 1 }))
        }
        return (
          <div key={gi} data-fornec={chaveNome(g.nome)} style={{ background: theme.card, border: `1px solid ${borda}`, borderRadius: 12, overflow: 'hidden', marginBottom: 12 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '13px 16px', background: theme.input, flexWrap: 'wrap', gap: 8 }}>
              <span style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                {podeConfirmar && (
                  <input type="checkbox" title="Marcar para baixar em lote" checked={selEnt.has(g.nome)}
                    onClick={e => e.stopPropagation()}
                    onChange={e => setSelEnt(prev => { const s = new Set(prev); e.target.checked ? s.add(g.nome) : s.delete(g.nome); return s })}
                    style={{ cursor: 'pointer', width: 16, height: 16 }} />
                )}
                <span style={{ color: unk ? theme.yellow : theme.text, fontSize: 14, fontWeight: 600, fontStyle: unk ? 'italic' : 'normal' }}>{g.nome}</span>
                {!unk && (
                  <button title="Corrigir/renomear este nome — vale para o cliente todo e é aprendido para os próximos meses. Para JUNTAR com outro grupo, digite exatamente o nome dele."
                    onClick={e => { e.stopPropagation(); setLoteForn({ lines: grp, nomeAtual: g.nome }) }}
                    style={{ background: 'none', border: 'none', cursor: 'pointer', color: theme.sub, padding: 2, display: 'inline-flex' }}>
                    <i className="ti ti-pencil" style={{ fontSize: 14 }} />
                  </button>
                )}
                {g.unido && !g.variacoes.some(v => unificadosConf.has(chaveNome(v))) && <span title={`Nomes unidos: ${g.variacoes.join(' · ')}`} style={{ background: 'rgba(74,124,255,0.18)', color: theme.accent, fontSize: 10.5, fontWeight: 700, padding: '2px 8px', borderRadius: 20, textTransform: 'uppercase', letterSpacing: .3, cursor: 'help' }}><i className="ti ti-arrows-join" /> {g.variacoes.length} nomes unidos</span>}
                {anom && <span style={{ background: 'rgba(229,72,77,0.18)', color: theme.red, fontSize: 10.5, fontWeight: 700, padding: '2px 8px', borderRadius: 20, textTransform: 'uppercase', letterSpacing: .3 }}><i className="ti ti-alert-octagon" /> saldo {natAnom}</span>}
              </span>
              <span style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                {podeConfirmar && (
                  <button className="btn" style={{ fontSize: 12, padding: '5px 11px', background: theme.green, borderColor: theme.green }}
                    title="A composição já zerou — confirma todas as linhas de uma vez (justificativa de compensação sem NF), sem abrir uma a uma."
                    onClick={e => { e.stopPropagation(); confirmarEntidade(grp, g.nome) }}>
                    <i className="ti ti-checks" /> Confirmar ({pendentesEnt(g).length})
                  </button>
                )}
                <span style={{ color: anom ? theme.red : theme.text, fontSize: 14, fontWeight: 600 }}>{money(gt)}</span>
              </span>
            </div>
            {g.unido && !g.variacoes.some(v => unificadosConf.has(chaveNome(v))) && (
              <div style={{ padding: '8px 16px', borderTop: `1px solid ${theme.border}`, background: 'rgba(74,124,255,0.05)', fontSize: 11.5, color: theme.sub, display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <span style={{ whiteSpace: 'nowrap' }}><i className="ti ti-arrows-join" style={{ color: theme.accent, marginRight: 6 }} />Unificado de:</span>
                {g.variacoes.map((v, vi) => (
                  <span key={vi} style={{ display: 'inline-flex', alignItems: 'center', gap: 4, background: theme.card, border: `1px solid ${theme.border}`, borderRadius: 20, padding: '2px 4px 2px 10px' }}>
                    {v}
                    <button title={`Separar "${v}" deste grupo — deixa de unir com os outros (vale para todos os meses)`}
                      onClick={e => { e.stopPropagation(); marcarIsolado(v) }}
                      style={{ background: 'none', border: 'none', cursor: 'pointer', color: theme.yellow, padding: 2, display: 'inline-flex' }}>
                      <i className="ti ti-unlink" style={{ fontSize: 13 }} />
                    </button>
                  </span>
                ))}
                <button title="Confirmar que é o mesmo fornecedor — fixa o nome oficial, aprende para os próximos meses e some com este aviso."
                  onClick={e => { e.stopPropagation(); confirmarUnificacao(g) }}
                  style={{ marginLeft: 'auto', background: 'none', border: `1px solid ${theme.green}`, color: theme.green, borderRadius: 12, fontSize: 11, fontWeight: 700, padding: '3px 11px', cursor: 'pointer', whiteSpace: 'nowrap' }}>
                  <i className="ti ti-check" /> Confirmar nome
                </button>
              </div>
            )}
            {sugsCard.map((p, pi) => (
              <div key={`sug${pi}`} style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', padding: '9px 16px', borderTop: `1px solid ${theme.border}`, background: 'rgba(74,124,255,0.07)' }}>
                <i className="ti ti-link" style={{ color: theme.accent }} />
                <span style={{ flex: 1, minWidth: 220, fontSize: 12.5, color: theme.text }}>
                  <b>Sugestão de vínculo</b> · {money(p.valor)} — <span title={p.a.historico}>Título NF {p.a.leitura?.nf || '—'} ({fmtDataBR(p.a.data) || '—'})</span> ↔ <span title={p.b.historico}>Pagto NF {p.b.leitura?.nf || '—'} ({fmtDataBR(p.b.data) || '—'})</span>
                </span>
                <button className="btn" style={{ fontSize: 12, padding: '4px 12px', background: theme.accent, borderColor: theme.accent }} onClick={() => aprovarVinculos([p])}><i className="ti ti-link" /> Aprovar</button>
                <button className="btn btn-ghost" title="Não é o mesmo par — descartar (não sugere de novo)" style={{ fontSize: 12, padding: '4px 12px', color: theme.sub }} onClick={() => rejeitarVinculo(p)}><i className="ti ti-x" /> Não aprovar</button>
              </div>
            ))}
            <div style={{ overflowX: 'auto' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse', minWidth: 720 }}>
              <thead>
                <tr style={{ borderTop: `1px solid ${theme.border}` }}>
                  <th style={{ ...th, width: 26 }} title={grp.every(l => selLin.has(selKeyU(l))) ? 'Desmarcar todos deste' : 'Selecionar tudo deste'}>
                    {grp.length > 0 && <input type="checkbox" checked={grp.every(l => selLin.has(selKeyU(l)))} onChange={() => selecionarTodos(grp)} style={{ cursor: 'pointer', width: 15, height: 15 }} />}
                  </th>
                  <th style={th}>Data</th><th style={th}>NF</th><th style={th}>Histórico</th><th style={th}>Contrapartida</th>
                  <th style={thR}>Débito</th><th style={thR}>Crédito</th><th style={{ ...th, textAlign: 'center' }}>Conf.</th>
                </tr>
              </thead>
              <tbody>
                {renderSeq.map((it, i) => {
                  if (it.kind === 'header') {
                    const pg = it.pg
                    return (
                      <tr key={'ph' + i} style={{ borderTop: `1px solid ${theme.accent}`, background: 'rgba(74,124,255,0.08)' }}>
                        <td colSpan={8} style={{ padding: '7px 12px' }}>
                          <span style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', fontSize: 12 }}>
                            <span style={{ fontWeight: 800, color: theme.accent, whiteSpace: 'nowrap' }}><i className="ti ti-receipt-2" /> NF {semZerosNf(pg.nf) || '—'} · Parcelamento</span>
                            <span style={{ fontWeight: 700, whiteSpace: 'nowrap' }}>nota {money(it.valorNota)}</span>
                            <span style={{ color: theme.green, whiteSpace: 'nowrap' }}>pago {money(it.pago)}</span>
                            <span style={{ fontWeight: 800, whiteSpace: 'nowrap', color: Math.abs(it.falta) < 0.005 ? theme.green : theme.red }}>{Math.abs(it.falta) < 0.005 ? '✓ quitado' : 'falta ' + money(Math.abs(it.falta))}</span>
                            <span style={{ color: theme.sub, whiteSpace: 'nowrap' }}>{it.totalP ? `${it.npag}/${it.totalP} pagas` : `${it.npag} pagamento(s)`}</span>
                            <button title="Tirar do parcelamento — a nota e as parcelas voltam soltas (não mexe em baixa nenhuma)" onClick={e => { e.stopPropagation(); tirarParcelamento(pg.id) }} style={{ marginLeft: 'auto', background: 'none', border: `1px solid ${theme.yellow}`, color: theme.yellow, borderRadius: 10, fontSize: 10.5, fontWeight: 700, padding: '2px 8px', cursor: 'pointer', whiteSpace: 'nowrap' }}><i className="ti ti-arrows-split" /> Tirar do parcelamento</button>
                          </span>
                        </td>
                      </tr>
                    )
                  }
                  const l = it.l
                  const herdada = aberturaHerdada(l)
                  const rev = l.leitura.conf !== 'alta' && !herdada
                  const semNF = semTit.has(l)
                  const tratado = jaTratada(l) || herdada
                  const contras = contraDe(l)
                  return (
                    <tr key={i} onClick={() => abrirLinha(l)}
                      style={{ borderTop: `1px solid ${theme.border}`, borderLeft: it.parcel ? '3px solid rgba(74,124,255,0.55)' : undefined, borderBottom: it.fimParcel ? '2px solid rgba(74,124,255,0.55)' : undefined, cursor: 'pointer', opacity: (l.acerto || tratado) ? 0.7 : 1, background: semNF ? 'rgba(229,72,77,0.08)' : it.parcel ? 'rgba(74,124,255,0.03)' : 'transparent' }}
                      title={l.acerto ? `${tagAcertoLanc(l).titulo} — clique para ver ou desfazer` : herdada ? 'Veio validado do mês anterior — clique para corrigir se precisar' : jaTratada(l) ? 'Já conferido — clique para ver ou desfazer' : semNF ? 'Baixa com NF que não confere com o título — justifique ou corrija' : 'Justificar ou corrigir este lançamento'}>
                      <td style={{ ...td, textAlign: 'center' }} onClick={e => e.stopPropagation()}>
                        <input type="checkbox" title="Selecionar para baixar (baixa manual)" checked={selLin.has(selKeyU(l))} onChange={() => toggleSelLin(l)} style={{ cursor: 'pointer', width: 15, height: 15 }} />
                      </td>
                      <td style={{ ...td, color: theme.sub, fontSize: 11, whiteSpace: 'nowrap' }}>{fmtDataBR(l.data) || '—'}</td>
                      <td style={{ ...td, color: semNF ? theme.red : theme.sub, fontWeight: 600 }}>NF {l.leitura.nf || '—'}</td>
                      <td style={{ ...td, color: theme.sub, fontFamily: 'monospace', fontSize: 11, maxWidth: 280 }}>{l.historico}</td>
                      <td style={{ ...td, fontSize: 11.5, whiteSpace: 'nowrap' }} title={contras.map(c => `${c}${planoMap[c] ? ' · ' + planoMap[c] : ''}`).join('\n')}>
                        {contras.length === 0 ? <span style={{ color: theme.sub }}>—</span>
                          : contras.length === 1 ? <span><b>{contras[0]}</b>{planoMap[contras[0]] && <span style={{ color: theme.sub }}> · {planoMap[contras[0]]}</span>}</span>
                          : <span><b>{contras[0]}</b><span style={{ color: theme.sub }}> +{contras.length - 1}</span></span>}
                      </td>
                      <td style={{ ...tdR, color: theme.green }}>{Number(l.debito) ? money(l.debito) : '—'}</td>
                      <td style={{ ...tdR, color: theme.red }}>{Number(l.credito) ? money(l.credito) : '—'}</td>
                      <td style={{ ...td, textAlign: 'center' }}>
                        {l.acerto
                          ? <span title={tagAcertoLanc(l).titulo} style={{ color: theme.accent, fontSize: 10.5, fontWeight: 700, whiteSpace: 'nowrap' }}><i className={`ti ${tagAcertoLanc(l).icon}`} /> {tagAcertoLanc(l).txt}</span>
                          : tratado
                            ? <span title={herdada ? 'Veio validado do mês anterior' : 'Já conferido'} style={{ color: theme.green, fontSize: 10.5, fontWeight: 700, whiteSpace: 'nowrap' }}><i className="ti ti-circle-check" /> {l._abertura ? 'conferido' : 'corrigido'}</span>
                            : semNF
                              ? <span title="NF não confere com nenhum título" style={{ color: theme.red, fontSize: 10.5, fontWeight: 700 }}>NF s/ título</span>
                              : rev
                                ? <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, whiteSpace: 'nowrap' }}>
                                    <span style={{ color: theme.yellow, fontSize: 11, fontWeight: 600 }}>revisar</span>
                                    {l.leitura.ident && l.leitura.entidade && (
                                      <button title="O nome está certo — confirmar (tira o 'revisar' e registra a conferência)" onClick={e => { e.stopPropagation(); confirmarNome(l) }}
                                        style={{ background: 'none', border: `1px solid ${theme.green}`, color: theme.green, borderRadius: 12, fontSize: 10, fontWeight: 700, padding: '1px 7px', cursor: 'pointer', whiteSpace: 'nowrap' }}>
                                        <i className="ti ti-check" /> está certo
                                      </button>
                                    )}
                                  </span>
                                : <span style={{ color: theme.green, fontSize: 14 }}><i className="ti ti-circle-check" /></span>}
                        {l._abertura && abertura.inicial && (
                          <button title={abertura.fechada ? 'Abertura fechada — reabra para excluir' : 'Excluir esta linha do saldo inicial'}
                            disabled={abertura.fechada} onClick={e => { e.stopPropagation(); excluirAbertura(l) }}
                            style={{ marginLeft: 8, background: 'none', border: 'none', color: abertura.fechada ? theme.sub : theme.red, cursor: abertura.fechada ? 'not-allowed' : 'pointer', fontSize: 14, verticalAlign: 'middle' }}>
                            <i className="ti ti-trash" />
                          </button>
                        )}
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
            </div>
          </div>
        )
      })}
      {conferidosGrupos.length > 0 && (
        <div style={{ marginTop: 6 }}>
          <button onClick={() => setVerConferidos(v => !v)} style={{ background: 'none', border: 'none', color: termoBusca ? theme.accent : theme.sub, cursor: 'pointer', fontSize: 12.5, padding: '6px 2px', display: 'flex', alignItems: 'center', gap: 6 }}>
            <i className={`ti ${(verConferidos || termoBusca) ? 'ti-chevron-down' : 'ti-chevron-right'}`} /> <i className="ti ti-circle-check" style={{ color: theme.green }} /> Conciliados / conferidos neste mês ({conferidosLancs.length}){termoBusca ? ` — ${conferidosVis.length} com “${buscaNome}” (reabra aqui)` : verConferidos ? ' — clique para ocultar' : ' — clique para ver e reabrir'}{saldoSecao(netConferidos)}
          </button>
          {btnReabrirNaoZeram}{btnReabrirSel}
          {(verConferidos || termoBusca) && conferidosVis.map((g, gi) => {
            const netG = g.lancs.reduce((s, l) => s + (Number(l.debito) || 0) - (Number(l.credito) || 0), 0)
            const zerouG = Math.abs(netG) < 0.005
            return (
            <div key={gi} style={{ background: theme.card, border: `1px solid ${zerouG ? theme.cb : theme.red}`, borderRadius: 12, overflow: 'hidden', marginBottom: 10, opacity: 0.95 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '10px 14px', background: theme.input, gap: 8 }}>
                <span style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
                  <span style={{ color: theme.text, fontSize: 13, fontWeight: 600, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}><i className="ti ti-circle-check" style={{ color: theme.green, marginRight: 6 }} />{g.nome}</span>
                  <span style={{ fontSize: 11.5, fontWeight: 700, whiteSpace: 'nowrap', padding: '2px 8px', borderRadius: 10, flexShrink: 0, color: zerouG ? theme.green : theme.red, background: zerouG ? 'rgba(48,164,108,0.12)' : 'rgba(229,72,77,0.12)' }}>{zerouG ? 'zerou · R$ 0,00' : `não fecha · ${moneyDC(netG)}`}</span>
                </span>
                <button className="btn btn-ghost" style={{ fontSize: 12, padding: '4px 10px', color: theme.yellow, borderColor: theme.yellow, flexShrink: 0 }} onClick={() => reabrirConferidos(g.lancs)}><i className="ti ti-rotate-2" /> Reabrir bloco ({g.lancs.length})</button>
              </div>
              <div style={{ overflowX: 'auto' }}>
                <table style={{ width: '100%', borderCollapse: 'collapse', minWidth: 680 }}>
                  <tbody>
                    {g.lancs.map((l, i) => (
                      <tr key={i} style={{ borderTop: `1px solid ${theme.border}`, fontSize: 12 }}>
                        <td style={{ ...td, textAlign: 'center' }} onClick={e => e.stopPropagation()}><input type="checkbox" title="Marcar para reabrir" checked={selReabrir.has(l._uid)} onChange={() => toggleSelReabrir(l)} style={{ cursor: 'pointer' }} /></td>
                        <td style={{ ...td, color: theme.sub, fontSize: 11, whiteSpace: 'nowrap' }}>{fmtDataBR(l.data) || '—'}</td>
                        <td style={{ ...td, color: theme.sub }}>NF {l.leitura?.nf || '—'}</td>
                        <td style={{ ...td, color: theme.sub, fontFamily: 'monospace', fontSize: 11, maxWidth: 320 }}>{l.historico}</td>
                        <td style={{ ...tdR, color: theme.green }}>{Number(l.debito) ? money(l.debito) : '—'}</td>
                        <td style={{ ...tdR, color: theme.red }}>{Number(l.credito) ? money(l.credito) : '—'}</td>
                        <td style={{ ...td, textAlign: 'center', whiteSpace: 'nowrap' }}>
                          <button title="Reabrir só esta linha" onClick={() => reabrirConferidos([l])} style={{ background: 'none', border: `1px solid ${theme.yellow}`, color: theme.yellow, borderRadius: 10, fontSize: 10.5, fontWeight: 700, padding: '2px 8px', cursor: 'pointer' }}><i className="ti ti-rotate-2" /> reabrir</button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
            )
          })}
        </div>
      )}
      {blocoReabrirBaixados}
      </>
      )}
      </>
      ) : ehSaldoConta ? (
        // Só saldo: lista TUDO que está lançado no mês (sem seleção/baixa — não se confronta).
        <ListaLancamentos lanc={lanc} carregando={carregando} contraDe={contraDe} planoMap={planoMap} tratados={tratados} onTratar={abrirLinha}
          onExcluirAbertura={excluirAbertura} podeExcluirAbertura={abertura.inicial} aberturaFechada={abertura.fechada} />
      ) : (
        <>
        <ListaLancamentos lanc={emAbertoTodos} carregando={carregando} contraDe={contraDe} planoMap={planoMap} tratados={tratados} onTratar={abrirLinha}
          selLin={selLin} selKey={selKeyU} onToggleSel={toggleSelLin} onSelTodos={selecionarTodos} onExcluirAbertura={excluirAbertura} podeExcluirAbertura={abertura.inicial} aberturaFechada={abertura.fechada} />
        {conferidosGrupos.length > 0 && (
          <div style={{ marginTop: 6 }}>
            <button onClick={() => setVerConferidos(v => !v)} style={{ background: 'none', border: 'none', color: termoBusca ? theme.accent : theme.sub, cursor: 'pointer', fontSize: 12.5, padding: '6px 2px', display: 'flex', alignItems: 'center', gap: 6 }}>
              <i className={`ti ${(verConferidos || termoBusca) ? 'ti-chevron-down' : 'ti-chevron-right'}`} /> <i className="ti ti-circle-check" style={{ color: theme.green }} /> Conciliados / conferidos neste mês ({conferidosLancs.length}){termoBusca ? ` — ${conferidosVis.length} com “${buscaNome}” (reabra aqui)` : verConferidos ? ' — clique para ocultar' : ' — clique para ver e reabrir'}{saldoSecao(netConferidos)}
            </button>
            {btnReabrirNaoZeram}{btnReabrirSel}
            {(verConferidos || termoBusca) && conferidosVis.map((g, gi) => {
              const netG = g.lancs.reduce((s, l) => s + (Number(l.debito) || 0) - (Number(l.credito) || 0), 0)
              const zerouG = Math.abs(netG) < 0.005
              return (
              <div key={gi} style={{ background: theme.card, border: `1px solid ${zerouG ? theme.cb : theme.red}`, borderRadius: 12, overflow: 'hidden', marginBottom: 10, opacity: 0.95 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '10px 14px', background: theme.input, gap: 8 }}>
                  <span style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
                    <span style={{ color: theme.text, fontSize: 13, fontWeight: 600, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}><i className="ti ti-circle-check" style={{ color: theme.green, marginRight: 6 }} />{g.nome}</span>
                    <span style={{ fontSize: 11.5, fontWeight: 700, whiteSpace: 'nowrap', padding: '2px 8px', borderRadius: 10, flexShrink: 0, color: zerouG ? theme.green : theme.red, background: zerouG ? 'rgba(48,164,108,0.12)' : 'rgba(229,72,77,0.12)' }}>{zerouG ? 'zerou · R$ 0,00' : `não fecha · ${moneyDC(netG)}`}</span>
                  </span>
                  <button className="btn btn-ghost" style={{ fontSize: 12, padding: '4px 10px', color: theme.yellow, borderColor: theme.yellow, flexShrink: 0 }} onClick={() => reabrirConferidos(g.lancs)}><i className="ti ti-rotate-2" /> Reabrir bloco ({g.lancs.length})</button>
                </div>
                <div style={{ overflowX: 'auto' }}>
                  <table style={{ width: '100%', borderCollapse: 'collapse', minWidth: 680 }}>
                    <tbody>
                      {g.lancs.map((l, i) => (
                        <tr key={i} style={{ borderTop: `1px solid ${theme.border}`, fontSize: 12 }}>
                          <td style={{ ...td, textAlign: 'center' }} onClick={e => e.stopPropagation()}><input type="checkbox" title="Marcar para reabrir" checked={selReabrir.has(l._uid)} onChange={() => toggleSelReabrir(l)} style={{ cursor: 'pointer' }} /></td>
                          <td style={{ ...td, color: theme.sub, fontSize: 11, whiteSpace: 'nowrap' }}>{fmtDataBR(l.data) || '—'}</td>
                          <td style={{ ...td, color: theme.sub, fontFamily: 'monospace', fontSize: 11, maxWidth: 320 }}>{l.historico}</td>
                          <td style={{ ...tdR, color: theme.green }}>{Number(l.debito) ? money(l.debito) : '—'}</td>
                          <td style={{ ...tdR, color: theme.red }}>{Number(l.credito) ? money(l.credito) : '—'}</td>
                          <td style={{ ...td, textAlign: 'center', whiteSpace: 'nowrap' }}>
                            <button title="Reabrir só esta linha" onClick={() => reabrirConferidos([l])} style={{ background: 'none', border: `1px solid ${theme.yellow}`, color: theme.yellow, borderRadius: 10, fontSize: 10.5, fontWeight: 700, padding: '2px 8px', cursor: 'pointer' }}><i className="ti ti-rotate-2" /> reabrir</button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
              )
            })}
          </div>
        )}
        </>
      )}

      {(() => {
        const selLancs = lanc.filter(l => selLin.has(selKeyU(l)))
        if (!selLancs.length) return null
        const net = selLancs.reduce((s, l) => s + (Number(l.debito) || 0) - (Number(l.credito) || 0), 0)
        const zera = Math.abs(net) < 0.005
        // Corrigir fornecedor vale para QUALQUER linha (título, saldo anterior e também os
        // lançamentos gerados/"não identificados" — nesses o nome fica salvo por lançamento).
        // Desvincular só faz sentido em quem já tem nome (título/saldo anterior).
        const desvincaveis = selLancs.filter(l => !l.acerto && (l.leitura?.entidade || '').trim())
        // Vinculáveis: linhas com nome (ou lançamento gerado) — precisa de 2+ para juntar num grupo só.
        const vincaveis = selLancs.filter(l => (l.leitura?.entidade || '').trim() || l.acerto)
        // Reclassificáveis: lançamentos do razão (não abertura, não acerto) — têm razao_id.
        const reclassificaveis = selLancs.filter(l => !l._abertura && !l.acerto && l.id != null)
        return (
          <div style={{ position: 'fixed', left: '50%', bottom: 20, transform: 'translateX(-50%)', zIndex: 60, display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap', padding: '10px 16px', background: theme.card, border: `1px solid ${theme.accent}`, borderRadius: 12, boxShadow: '0 8px 30px rgba(0,0,0,0.4)' }}>
            <span style={{ color: theme.text, fontSize: 13 }}><b>{selLancs.length}</b> selecionado(s) · líquido <b style={{ color: zera ? theme.green : theme.yellow }}>{money(Math.abs(net))} {net < 0 ? 'C' : net > 0 ? 'D' : ''}</b> {zera ? '(zera)' : '(não zera)'}</span>
            {/* ——— Grupo NOME (fornecedor/cliente) ——— */}
            <button className="btn btn-ghost" style={{ fontSize: 12.5 }} onClick={() => setLoteForn({ lines: selLancs, deliberado: true })}>
              <i className="ti ti-user-edit" /> Corrigir {lab}
            </button>
            <button className="btn btn-ghost" disabled={vincaveis.length < 2} title={vincaveis.length < 2 ? `Marque 2+ linhas (com nome) para dizer que são o mesmo ${lab}.` : `É o MESMO ${lab}: deixa os selecionados no mesmo bloco (mesmo nome). NÃO baixa nada — a baixa é só o que zera. O nome oficial aparece para você confirmar. Vale para todos os meses.`} style={{ fontSize: 12.5, color: theme.accent, borderColor: theme.accent, opacity: vincaveis.length >= 2 ? 1 : 0.5, cursor: vincaveis.length >= 2 ? 'pointer' : 'not-allowed' }} onClick={() => vincaveis.length >= 2 && setLoteForn({ lines: vincaveis, vincular: true })}>
              <i className="ti ti-user-check" /> Juntar {lab}
            </button>
            <button className="btn btn-ghost" disabled={!desvincaveis.length} title={!desvincaveis.length ? 'Selecione um título ou o saldo anterior (com nome).' : `NÃO é o mesmo ${lab}: mantém estes nomes separados (não une com os parecidos) — vale para todos os meses.`} style={{ fontSize: 12.5, color: theme.yellow, borderColor: theme.yellow, opacity: desvincaveis.length ? 1 : 0.5, cursor: desvincaveis.length ? 'pointer' : 'not-allowed' }} onClick={() => desvincaveis.length && desvincularLote(desvincaveis)}>
              <i className="ti ti-arrows-split" /> Não é o mesmo {lab}
            </button>
            <span aria-hidden style={{ width: 1, alignSelf: 'stretch', background: theme.border, margin: '2px 4px' }} />
            <button className="btn btn-ghost" disabled={!reclassificaveis.length} title={!reclassificaveis.length ? 'Selecione lançamentos do razão para reclassificar.' : 'Trocar a conta destes lançamentos (uma conta por linha ou a mesma para todos)'} style={{ fontSize: 12.5, opacity: reclassificaveis.length ? 1 : 0.5, cursor: reclassificaveis.length ? 'pointer' : 'not-allowed' }} onClick={() => reclassificaveis.length && setReclassLote({ lines: reclassificaveis })}>
              <i className="ti ti-arrows-exchange" /> Reclassificar conta
            </button>
            <span aria-hidden style={{ width: 1, alignSelf: 'stretch', background: theme.border, margin: '2px 4px' }} />
            {/* ——— Grupo NOTA FISCAL / baixa (longe do "Vincular fornecedor" de propósito) ——— */}
            {(() => {
              // Conectar (baixar) só quando ZERA (2+ linhas cujo líquido é 0). Se não zera,
              // o botão fica desabilitado — não dá nem para apertar.
              const podeConectar = selLancs.length >= 2 && zera
              const motivo = selLancs.length < 2 ? 'Selecione ao menos 2 lançamentos (nota + pagamento).' : !zera ? `Só dá para baixar quando o líquido ZERA — aqui sobra ${money(Math.abs(net))} ${net < 0 ? 'C' : 'D'}.` : 'Baixar ESTA seleção (o líquido tem que zerar) — vão para Conciliados'
              return (
                <button className="btn" disabled={!podeConectar} title={motivo} style={{ fontSize: 12.5, background: podeConectar ? theme.green : undefined, borderColor: podeConectar ? theme.green : undefined, opacity: podeConectar ? 1 : 0.5, cursor: podeConectar ? 'pointer' : 'not-allowed' }} onClick={conectarSelecionados}>
                  <i className="ti ti-link" /> Baixar
                </button>
              )
            })()}
            {ehEntidadeConta && (
              <button className="btn btn-ghost" disabled={vincaveis.length < 2} title={vincaveis.length < 2 ? 'Marque a NOTA + as parcelas (2+ linhas) para vincular o parcelamento.' : 'Agrupar nota + parcelas em parcelamento(s), casando PELO NÚMERO da NF — cada nota vira um grupo, não precisa fazer uma por uma. NÃO baixa (não depende de zerar) — é só a ligação visual com o saldo a pagar.'} style={{ fontSize: 12.5, color: theme.accent, borderColor: theme.accent, opacity: vincaveis.length >= 2 ? 1 : 0.5, cursor: vincaveis.length >= 2 ? 'pointer' : 'not-allowed' }} onClick={() => vincaveis.length >= 2 && vincularParcelamento(vincaveis)}>
                <i className="ti ti-stack-2" /> Vincular parcelamento
              </button>
            )}
            <span aria-hidden style={{ width: 1, alignSelf: 'stretch', background: theme.border, margin: '2px 4px' }} />
            <button className="btn btn-ghost" style={{ fontSize: 12.5 }} onClick={() => setSelLin(new Set())}><i className="ti ti-x" /> Limpar</button>
          </div>
        )
      })()}

      {/* Barra flutuante das linhas JÁ BAIXADAS marcadas (Conciliados manuais + Baixados por NF):
          além de REABRIR, dá para VINCULAR/CORRIGIR o fornecedor sem reabrir — para juntar blocos
          separados do mesmo fornecedor e arrumar o nome, igual ao "em aberto". */}
      {(selReabrirCount + selReabrirNFCount) > 0 && (() => {
        const selConf = conferidosLancs.filter(l => selReabrir.has(l._uid))
        const selNF = [...baixados].filter(l => selReabrirNF.has(l._uid))
        const todas = [...selConf, ...selNF]
        const comNome = todas.filter(l => (l.leitura?.entidade || '').trim() || l.acerto)
        const limpar = () => { setSelReabrir(new Set()); setSelReabrirNF(new Set()) }
        return (
          <div style={{ position: 'fixed', left: '50%', bottom: 20, transform: 'translateX(-50%)', zIndex: 61, display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap', padding: '10px 16px', background: theme.card, border: `1px solid ${theme.yellow}`, borderRadius: 12, boxShadow: '0 8px 30px rgba(0,0,0,0.4)' }}>
            <span style={{ color: theme.text, fontSize: 13 }}><b>{todas.length}</b> baixada(s) marcada(s){selConf.length && selNF.length ? ' (manual + automático)' : ''}</span>
            <button className="btn" style={{ fontSize: 12.5, background: theme.yellow, borderColor: theme.yellow, color: '#1a1a1a' }} title="Reabrir as marcadas — voltam para o em aberto (de qualquer bloco)." onClick={() => { const c = selConf.slice(), n = selNF.slice(); limpar(); if (c.length) reabrirConferidos(c); if (n.length) reabrirBaixaNF(n) }}><i className="ti ti-rotate-2" /> Reabrir ({todas.length})</button>
            <span aria-hidden style={{ width: 1, alignSelf: 'stretch', background: theme.border, margin: '2px 4px' }} />
            <button className="btn btn-ghost" disabled={!comNome.length} title={comNome.length ? 'Arrumar o nome do fornecedor destas linhas JÁ BAIXADAS — SEM reabrir. Junta blocos separados do mesmo fornecedor.' : 'Marque linhas com nome (título/pagamento/saldo anterior).'} style={{ fontSize: 12.5, opacity: comNome.length ? 1 : 0.5, cursor: comNome.length ? 'pointer' : 'not-allowed' }} onClick={() => { if (!comNome.length) return; const ls = comNome.slice(); limpar(); setLoteForn({ lines: ls, deliberado: true }) }}><i className="ti ti-user-edit" /> Corrigir fornecedor</button>
            <button className="btn btn-ghost" disabled={comNome.length < 2} title={comNome.length >= 2 ? 'Juntar estas linhas JÁ BAIXADAS num fornecedor só (mesmo nome) — SEM reabrir. Para unir dois blocos do mesmo fornecedor escritos diferente.' : 'Marque 2+ linhas (com nome) para juntar num fornecedor só.'} style={{ fontSize: 12.5, color: theme.accent, borderColor: theme.accent, opacity: comNome.length >= 2 ? 1 : 0.5, cursor: comNome.length >= 2 ? 'pointer' : 'not-allowed' }} onClick={() => { if (comNome.length < 2) return; const ls = comNome.slice(); limpar(); setLoteForn({ lines: ls, vincular: true }) }}><i className="ti ti-users" /> Juntar {lab}</button>
            <button className="btn btn-ghost" style={{ fontSize: 12.5 }} onClick={limpar}><i className="ti ti-x" /> Limpar</button>
          </div>
        )
      })()}

      {novoLanc && (
        <ModalNovoLancamento conta={conta} competencia={competencia} plano={plano} onClose={() => setNovoLanc(false)} onCriar={criarLancamento} />
      )}

      {loteForn && (
        <ModalLoteForn lines={loteForn.lines} lab={lab} vincular={loteForn.vincular} onClose={() => setLoteForn(null)} onAplicar={loteForn.vincular ? ((lines, nome) => vincularLote(lines, nome)) : aplicarFornecedorLote} />
      )}

      {reclassLote && (
        <ModalReclassLote lines={reclassLote.lines} conta={conta} plano={plano} onClose={() => setReclassLote(null)} onAplicar={reclassificarLote} />
      )}

      {conectarDif && (
        <ModalConectarDif net={conectarDif.net} plano={plano} onClose={() => setConectarDif(null)}
          onAplicar={(kind, contaDif) => aplicarConexaoDif(conectarDif.alvo, conectarDif.net, kind, contaDif)} />
      )}

      {acao && (
        <ModalLancamento lanc={acao} conta={conta} lab={lab} plano={plano} natCredito={natCredito}
          residuo={ehEntidadeConta ? residuoNF(acao) : 0}
          onClose={() => setAcao(null)} onRegistrar={registrar}
          onDesvincular={async nome => { const alvo = acao; setAcao(null); await desvincularLinha(alvo, nome); setMsg(`"${String(nome || '').trim()}" desvinculado — separado dos nomes parecidos.`) }} />
      )}
      {propNF && (() => {
        const itens = propNF.itens || []
        const todos = itens.length > 0 && itens.every((_, i) => selPropNF.has(i))
        const toggle = i => setSelPropNF(prev => { const s = new Set(prev); s.has(i) ? s.delete(i) : s.add(i); return s })
        return (
          <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.55)', zIndex: 90, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 16 }} onClick={() => setPropNF(null)}>
            <div onClick={e => e.stopPropagation()} style={{ background: theme.card, border: `1px solid ${theme.accent}`, borderRadius: 14, width: 'min(820px, 96vw)', maxHeight: '86vh', display: 'flex', flexDirection: 'column', boxShadow: '0 10px 40px rgba(0,0,0,0.5)' }}>
              <div style={{ padding: '14px 18px', borderBottom: `1px solid ${theme.border}` }}>
                <div style={{ fontSize: 15, fontWeight: 700, color: theme.text, display: 'flex', alignItems: 'center', gap: 8 }}><i className="ti ti-receipt-2" style={{ color: theme.accent }} /> Puxar a NF pelo mesmo critério</div>
                <div style={{ fontSize: 12.5, color: theme.sub, marginTop: 4 }}>Encontrei <b style={{ color: theme.text }}>{itens.length}</b> lançamento(s) <b>sem NF</b> nesta conta que seguem o padrão que você acabou de informar. Revise e aprove os que estiverem certos — só grava o que você marcar.</div>
              </div>
              <div style={{ overflow: 'auto', padding: '4px 0' }}>
                <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12.5 }}>
                  <thead>
                    <tr style={{ position: 'sticky', top: 0, background: theme.input }}>
                      <th style={{ ...th, width: 34, textAlign: 'center' }}><input type="checkbox" checked={todos} onChange={() => setSelPropNF(todos ? new Set() : new Set(itens.map((_, i) => i)))} style={{ cursor: 'pointer', width: 15, height: 15 }} /></th>
                      <th style={th}>Data</th><th style={th}>Histórico</th><th style={{ ...th, textAlign: 'right' }}>NF a puxar</th>
                    </tr>
                  </thead>
                  <tbody>
                    {itens.map((x, i) => (
                      <tr key={i} onClick={() => toggle(i)} style={{ borderTop: `1px solid ${theme.border}`, cursor: 'pointer', background: selPropNF.has(i) ? 'rgba(74,124,255,0.06)' : 'transparent' }}>
                        <td style={{ ...td, textAlign: 'center' }} onClick={e => e.stopPropagation()}><input type="checkbox" checked={selPropNF.has(i)} onChange={() => toggle(i)} style={{ cursor: 'pointer', width: 15, height: 15 }} /></td>
                        <td style={{ ...td, color: theme.sub, whiteSpace: 'nowrap' }}>{fmtDataBR(x.l.data) || '—'}</td>
                        <td style={{ ...td, color: theme.sub, fontFamily: 'monospace', fontSize: 11, maxWidth: 460 }}>{x.l.historico}</td>
                        <td style={{ ...tdR, fontWeight: 700, color: theme.accent }}>NF {x.nf}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <div style={{ padding: '12px 18px', borderTop: `1px solid ${theme.border}`, display: 'flex', gap: 10, justifyContent: 'flex-end', flexWrap: 'wrap' }}>
                <button className="btn btn-ghost" style={{ fontSize: 12.5 }} onClick={() => setPropNF(null)}><i className="ti ti-x" /> Cancelar</button>
                <button className="btn" disabled={selPropNF.size === 0} style={{ fontSize: 12.5, background: selPropNF.size ? theme.accent : undefined, borderColor: selPropNF.size ? theme.accent : undefined, opacity: selPropNF.size ? 1 : 0.5, cursor: selPropNF.size ? 'pointer' : 'not-allowed' }} onClick={() => aplicarPropostasNF(selPropNF)}><i className="ti ti-checks" /> Aprovar selecionados ({selPropNF.size})</button>
              </div>
            </div>
          </div>
        )
      })()}
      {propIdent && (() => {
        const itens = propIdent.itens || []
        const todos = itens.length > 0 && itens.every((_, i) => selPropIdent.has(i))
        const toggle = i => setSelPropIdent(prev => { const s = new Set(prev); s.has(i) ? s.delete(i) : s.add(i); return s })
        return (
          <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.55)', zIndex: 90, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 16 }} onClick={() => dispensarIdent(itens)}>
            <div onClick={e => e.stopPropagation()} style={{ background: theme.card, border: `1px solid ${theme.accent}`, borderRadius: 14, width: 'min(880px, 96vw)', maxHeight: '86vh', display: 'flex', flexDirection: 'column', boxShadow: '0 10px 40px rgba(0,0,0,0.5)' }}>
              <div style={{ padding: '14px 18px', borderBottom: `1px solid ${theme.border}` }}>
                <div style={{ fontSize: 15, fontWeight: 700, color: theme.text, display: 'flex', alignItems: 'center', gap: 8 }}><i className="ti ti-user-check" style={{ color: theme.accent }} /> Identificar {lab} pelas regras</div>
                <div style={{ fontSize: 12.5, color: theme.sub, marginTop: 4 }}>Encontrei <b style={{ color: theme.text }}>{itens.length}</b> lançamento(s) que batem com as regras cadastradas — os <b>sem nome</b> e também os que <b>caíram com o nome errado no lote</b> (a regra “após …” lê o {lab} de <b>cada</b> linha). A coluna mostra <b>o que vai ficar</b>. Revise e aprove — <b>só aplica o que você marcar</b>. O que você <b>deixar sem marcar fica onde está</b> e volta a ser sugerido depois (você confirma quando quiser). Para não ver mais uma linha, use <b>“Não, não sugerir de novo”</b>.</div>
              </div>
              <div style={{ overflow: 'auto', padding: '4px 0' }}>
                <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12.5 }}>
                  <thead>
                    <tr style={{ position: 'sticky', top: 0, background: theme.input }}>
                      <th style={{ ...th, width: 34, textAlign: 'center' }}><input type="checkbox" checked={todos} onChange={() => setSelPropIdent(todos ? new Set() : new Set(itens.map((_, i) => i)))} style={{ cursor: 'pointer', width: 15, height: 15 }} /></th>
                      <th style={th}>Data</th><th style={th}>Histórico</th><th style={{ ...th, textAlign: 'right' }}>{lab === 'cliente' ? 'Cliente' : 'Fornecedor'}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {itens.map((x, i) => (
                      <tr key={i} onClick={() => toggle(i)} style={{ borderTop: `1px solid ${theme.border}`, cursor: 'pointer', background: selPropIdent.has(i) ? 'rgba(74,124,255,0.06)' : 'transparent' }}>
                        <td style={{ ...td, textAlign: 'center' }} onClick={e => e.stopPropagation()}><input type="checkbox" checked={selPropIdent.has(i)} onChange={() => toggle(i)} style={{ cursor: 'pointer', width: 15, height: 15 }} /></td>
                        <td style={{ ...td, color: theme.sub, whiteSpace: 'nowrap' }}>{fmtDataBR(x.l.data) || '—'}</td>
                        <td style={{ ...td, color: theme.sub, fontFamily: 'monospace', fontSize: 11, maxWidth: 480 }}>{x.l.historico}</td>
                        <td style={{ ...tdR, fontWeight: 700, color: theme.accent }}>{x.nome}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <div style={{ padding: '12px 18px', borderTop: `1px solid ${theme.border}`, display: 'flex', gap: 10, justifyContent: 'flex-end', flexWrap: 'wrap' }}>
                <button className="btn btn-ghost" style={{ fontSize: 12.5 }} onClick={() => dispensarIdent(itens)}><i className="ti ti-x" /> Não, não sugerir de novo</button>
                <button className="btn" disabled={selPropIdent.size === 0} style={{ fontSize: 12.5, background: selPropIdent.size ? theme.accent : undefined, borderColor: selPropIdent.size ? theme.accent : undefined, opacity: selPropIdent.size ? 1 : 0.5, cursor: selPropIdent.size ? 'pointer' : 'not-allowed' }} onClick={() => aplicarPropostasIdent(selPropIdent)}><i className="ti ti-checks" /> Confirmar selecionados ({selPropIdent.size})</button>
              </div>
            </div>
          </div>
        )
      })()}
      {verCorr && (
        <ModalCorrigido linha={verCorr} conta={conta} compId={compId} planoMap={planoMap} lab={lab}
          onClose={() => setVerCorr(null)} onDesfazer={() => desfazerCorrecao(verCorr)}
          onCorrigir={() => { const alvo = verCorr; setVerCorr(null); setAcao(alvo) }}
          onCorrigirNome={corrigirNomeAcerto}
          onSalvarNF={salvarNFAcerto}
          onDesvincular={async () => { const alvo = verCorr; setVerCorr(null); await desvincularLinha(alvo); setMsg(`Desvinculado — separado dos nomes parecidos.`) }} />
      )}
      {verComposic && (
        <ModalComposicao titulo={verComposic.titulo} itens={verComposic.itens} onClose={() => setVerComposic(null)} />
      )}
    </Wrapper>
  )
}

// Composição de um saldo (inicial ou final): lista os títulos/lançamentos que o compõem,
// com saldo acumulado. O saldo inicial traz a abertura (arrastada do mês anterior); o saldo
// final, o que segue em aberto (arrasta para o próximo mês). Sem movimento no mês, são iguais.
function ModalComposicao({ titulo, itens, onClose }) {
  let saldo = 0
  const totD = itens.reduce((s, l) => s + (Number(l.debito) || 0), 0)
  const totC = itens.reduce((s, l) => s + (Number(l.credito) || 0), 0)
  return (
    <div onClick={onClose} style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.55)', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 24, zIndex: 70 }}>
      <div onClick={e => e.stopPropagation()} style={{ background: theme.card, border: `0.5px solid ${theme.cb}`, borderRadius: 12, width: 'min(840px, 96vw)', maxHeight: '86vh', display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '16px 20px', borderBottom: `0.5px solid ${theme.cb}` }}>
          <h3 style={{ fontSize: 14, margin: 0 }}>{titulo}</h3>
          <button className="btn-ghost" onClick={onClose} style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}><i className="ti ti-x" /> Fechar</button>
        </div>
        <div style={{ overflow: 'auto' }}>
          {itens.length === 0 ? (
            <p style={{ color: theme.sub, fontSize: 13, padding: '18px 20px' }}>Sem composição de títulos em aberto (conta de saldo, sem itens a compor).</p>
          ) : (
            <table style={{ width: '100%', borderCollapse: 'collapse', minWidth: 680 }}>
              <thead>
                <tr style={{ background: theme.input }}>
                  <th style={th}>Data</th><th style={th}>Histórico / NF</th>
                  <th style={thR}>Débito</th><th style={thR}>Crédito</th><th style={thR}>Saldo</th>
                </tr>
              </thead>
              <tbody>
                {itens.map((l, i) => {
                  saldo += (Number(l.debito) || 0) - (Number(l.credito) || 0)
                  const nf = l.leitura?.nf
                  return (
                    <tr key={i} style={{ borderTop: `1px solid ${theme.border}`, background: l._abertura ? 'rgba(74,124,255,0.06)' : undefined }}>
                      <td style={{ ...td, whiteSpace: 'nowrap' }}>{fmtDataBR(l.data) || ''}</td>
                      <td style={{ ...td, maxWidth: 400, whiteSpace: 'normal' }}>
                        {l._abertura && <span style={{ color: theme.accent, fontSize: 10, fontWeight: 700, marginRight: 6 }}>SALDO ANT.</span>}
                        {l.historico || ''}
                        {nf && !String(l.historico || '').replace(/\D/g, '').includes(String(nf).replace(/\D/g, '')) ? <span style={{ color: theme.sub }}> · NF {nf}</span> : null}
                      </td>
                      <td style={{ ...tdR }}>{Number(l.debito) ? money(l.debito) : ''}</td>
                      <td style={{ ...tdR }}>{Number(l.credito) ? money(l.credito) : ''}</td>
                      <td style={{ ...tdR, color: saldo < 0 ? theme.red : theme.text }}>{money(saldo)}</td>
                    </tr>
                  )
                })}
              </tbody>
              <tfoot>
                <tr style={{ borderTop: `1px solid ${theme.border}`, background: theme.input }}>
                  <td style={{ ...td, fontWeight: 700 }} colSpan={2}>Total</td>
                  <td style={{ ...tdR, fontWeight: 700 }}>{money(totD)}</td>
                  <td style={{ ...tdR, fontWeight: 700 }}>{money(totC)}</td>
                  <td style={{ ...tdR, fontWeight: 700 }}>{money(totD - totC)}</td>
                </tr>
              </tfoot>
            </table>
          )}
        </div>
      </div>
    </div>
  )
}

// Lista simples dos lançamentos de uma conta de composição que NÃO é por entidade
// (ex.: IRRF s/ aplicação): sem nome/NF/agrupamento; cada lançamento é clicável.
function ListaLancamentos({ lanc, carregando, contraDe, planoMap, tratados = new Set(), onTratar, selLin, selKey = (l => l.id), onToggleSel, onSelTodos, onExcluirAbertura, podeExcluirAbertura, aberturaFechada }) {
  const selectable = !!onToggleSel // permite marcar linhas p/ conectar (baixa manual)
  const nCols = selectable ? 7 : 6
  // Filtro/busca (em TODA conta, como clientes/fornecedores): casa por histórico,
  // contrapartida (código + nome), valor ou data — sem acento.
  const [q, setQ] = useState('')
  const norm = s => String(s ?? '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '')
  const termo = norm(q.trim())
  const filtr = ordenarPorData(!termo ? lanc : lanc.filter(l => {
    const contras = contraDe(l)
    const contraTxt = contras.map(c => `${c} ${planoMap[c] || ''}`).join(' ')
    const valTxt = `${Number(l.debito) ? money(l.debito) : ''} ${Number(l.credito) ? money(l.credito) : ''}`
    return norm(`${l.data || ''} ${l.historico || ''} ${contraTxt} ${valTxt}`).includes(termo)
  }))
  const selecionaveis = filtr   // inclui o saldo anterior (abertura), que também pode ser linkado
  const todosMarcados = selecionaveis.length > 0 && selecionaveis.every(l => selLin?.has(selKey(l)))
  return (
    <>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', margin: '4px 0 10px' }}>
        <p style={{ color: theme.sub, fontSize: 11, fontWeight: 600, textTransform: 'uppercase', letterSpacing: .5, margin: 0 }}>Lançamentos da conta</p>
        <div style={{ position: 'relative', flex: 1, minWidth: 200, maxWidth: 420 }}>
          <i className="ti ti-search" style={{ position: 'absolute', left: 10, top: '50%', transform: 'translateY(-50%)', color: theme.sub, fontSize: 13 }} />
          <input className="input" value={q} onChange={e => setQ(e.target.value)} placeholder="Filtrar por histórico, contrapartida, valor ou data…" style={{ paddingLeft: 30, fontSize: 12.5, height: 34, width: '100%' }} />
          {q && <button onClick={() => setQ('')} title="Limpar filtro" style={{ position: 'absolute', right: 6, top: '50%', transform: 'translateY(-50%)', background: 'none', border: 'none', color: theme.sub, cursor: 'pointer', fontSize: 14 }}><i className="ti ti-x" /></button>}
        </div>
        {termo && <span style={{ color: theme.sub, fontSize: 11.5 }}>{filtr.length} de {lanc.length}</span>}
      </div>
      <div style={{ background: theme.card, border: `0.5px solid ${theme.cb}`, borderRadius: 12, overflow: 'auto' }}>
        <table style={{ width: '100%', borderCollapse: 'collapse', minWidth: 680 }}>
          <thead>
            <tr style={{ background: theme.input }}>
              {selectable && <th style={{ ...th, width: 26 }} title={todosMarcados ? 'Desmarcar todos' : 'Selecionar tudo'}>{selecionaveis.length > 0 && onSelTodos && <input type="checkbox" checked={todosMarcados} onChange={() => onSelTodos(selecionaveis)} style={{ cursor: 'pointer', width: 15, height: 15 }} />}</th>}
              <th style={th}>Data</th><th style={th}>Histórico</th><th style={th}>Contrapartida</th>
              <th style={thR}>Débito</th><th style={thR}>Crédito</th><th style={{ ...th, textAlign: 'center' }}>Ação</th>
            </tr>
          </thead>
          <tbody>
            {carregando && lanc.length === 0 ? (
              <tr><td colSpan={nCols} style={{ ...td, color: theme.sub }}>Carregando…</td></tr>
            ) : lanc.length === 0 ? (
              <tr><td colSpan={nCols} style={{ ...td, color: theme.sub }}>Sem lançamentos nesta conta.</td></tr>
            ) : filtr.length === 0 ? (
              <tr><td colSpan={nCols} style={{ ...td, color: theme.sub }}>Nenhum lançamento corresponde ao filtro.</td></tr>
            ) : filtr.map((l, i) => {
              const contras = contraDe(l)
              return (
                <tr key={i} onClick={() => onTratar(l)} style={{ borderTop: `1px solid ${theme.border}`, cursor: 'pointer', opacity: (l.acerto || tratados.has(l.id)) ? 0.7 : 1, background: 'transparent' }} title={l.acerto ? `${tagAcertoLanc(l).titulo} — clique para ver ou desfazer` : tratados.has(l.id) ? 'Já tratado — clique para ver ou desfazer' : 'Justificar ou corrigir este lançamento'}>
                  {selectable && (
                    <td style={{ ...td, textAlign: 'center' }} onClick={e => e.stopPropagation()}>
                      <input type="checkbox" title="Selecionar para baixar (baixa manual)" checked={selLin?.has(selKey(l))} onChange={() => onToggleSel(l)} style={{ cursor: 'pointer', width: 15, height: 15 }} />
                    </td>
                  )}
                  <td style={{ ...td, color: theme.sub, fontSize: 11, whiteSpace: 'nowrap' }}>{fmtDataBR(l.data) || '—'}</td>
                  <td style={{ ...td, color: theme.sub, fontFamily: 'monospace', fontSize: 11, maxWidth: 320 }}>{l.historico}</td>
                  <td style={{ ...td, fontSize: 11.5, whiteSpace: 'nowrap' }} title={contras.map(c => `${c}${planoMap[c] ? ' · ' + planoMap[c] : ''}`).join('\n')}>
                    {contras.length === 0 ? <span style={{ color: theme.sub }}>—</span>
                      : contras.length === 1 ? <span><b>{contras[0]}</b>{planoMap[contras[0]] && <span style={{ color: theme.sub }}> · {planoMap[contras[0]]}</span>}</span>
                      : <span><b>{contras[0]}</b><span style={{ color: theme.sub }}> +{contras.length - 1}</span></span>}
                  </td>
                  <td style={{ ...tdR, color: theme.green }}>{Number(l.debito) ? money(l.debito) : '—'}</td>
                  <td style={{ ...tdR, color: theme.red }}>{Number(l.credito) ? money(l.credito) : '—'}</td>
                  <td style={{ ...td, textAlign: 'center' }}>{l.acerto
                    ? <span title={tagAcertoLanc(l).titulo} style={{ color: theme.accent, fontSize: 10.5, fontWeight: 700, whiteSpace: 'nowrap' }}><i className={`ti ${tagAcertoLanc(l).icon}`} /> {tagAcertoLanc(l).txt}</span>
                    : tratados.has(l.id)
                      ? <span title="Já tratado" style={{ color: theme.green, fontSize: 10.5, fontWeight: 700, whiteSpace: 'nowrap' }}><i className="ti ti-arrow-back-up" /> corrigido</span>
                      : l._abertura && podeExcluirAbertura
                        ? <button title={aberturaFechada ? 'Abertura fechada — reabra para excluir' : 'Excluir esta linha do saldo inicial'}
                            disabled={aberturaFechada} onClick={e => { e.stopPropagation(); onExcluirAbertura(l) }}
                            style={{ background: 'none', border: 'none', color: aberturaFechada ? theme.sub : theme.red, cursor: aberturaFechada ? 'not-allowed' : 'pointer', fontSize: 14 }}>
                            <i className="ti ti-trash" />
                          </button>
                        : <i className="ti ti-dots" style={{ color: theme.sub }} />}</td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
    </>
  )
}

// Quando o extrato NÃO bate com o saldo contábil, sugere o que no razão do banco
// pode explicar a diferença: lançamentos com valor igual à diferença, ou pares
// que somam a diferença. Ancorado no razão (dado confiável, já importado).
function SugestoesDiferenca({ conta, compId, dif }) {
  const [lancs, setLancs] = useState(null)
  const [aberto, setAberto] = useState(false)
  const [carregando, setCarregando] = useState(false)
  const alvo = Math.round(Math.abs(dif) * 100) / 100

  async function abrir() {
    setAberto(a => !a)
    if (lancs != null) return
    setCarregando(true)
    const { data } = await supabase.from('razao')
      .select('id, data, historico, contrapartida, debito, credito')
      .eq('competencia_id', compId).eq('conta', conta.conta).order('data')
    setLancs(data || [])
    setCarregando(false)
  }

  const val = l => Math.round(((Number(l.debito) || 0) - (Number(l.credito) || 0)) * 100) / 100
  // Agrupa por valor (em módulo) para detectar VALORES REPETIDOS (duplicidade).
  const grupos = {}
  for (const l of (lancs || [])) { const k = Math.abs(val(l)).toFixed(2); (grupos[k] = grupos[k] || []).push(l) }
  const exatos = grupos[alvo.toFixed(2)] || []   // lançamentos com valor == diferença
  const duplicado = exatos.length >= 2           // 2+ com esse valor → provável duplicidade
  // Se nenhum lançamento sozinho bate, procura PARES que somam a diferença.
  const pares = []
  if (lancs && exatos.length === 0 && alvo > 0.005) {
    const arr = lancs.map(l => ({ l, v: Math.abs(val(l)) })).filter(o => o.v > 0.005)
    for (let i = 0; i < arr.length && pares.length < 6; i++)
      for (let j = i + 1; j < arr.length && pares.length < 6; j++)
        if (Math.abs(arr[i].v + arr[j].v - alvo) < 0.005) pares.push([arr[i].l, arr[j].l])
  }

  const Linha = ({ l }) => (
    <div style={{ display: 'flex', gap: 10, fontSize: 12.5, padding: '4px 0', borderTop: `0.5px solid ${theme.cb}` }}>
      <span style={{ color: theme.sub, minWidth: 78 }}>{fmtDataBR(l.data) || '—'}</span>
      <span style={{ flex: 1, minWidth: 0 }}>{l.historico || '(sem histórico)'}{l.contrapartida ? ` · contra ${l.contrapartida}` : ''}</span>
      <span style={{ fontWeight: 600, whiteSpace: 'nowrap', color: val(l) < 0 ? theme.red : theme.text }}>{money(Math.abs(val(l)))} {val(l) < 0 ? 'C' : 'D'}</span>
    </div>
  )

  return (
    <div style={{ marginTop: 12 }}>
      <button className="btn btn-ghost" style={{ padding: '5px 11px', fontSize: 12.5 }} onClick={abrir}>
        <i className={`ti ti-${aberto ? 'chevron-down' : 'search'}`} /> Lançamentos que podem explicar a diferença
      </button>
      {aberto && <div style={{ background: theme.card, border: `0.5px solid ${theme.cb}`, borderRadius: 10, padding: 12, marginTop: 10 }}>
        {carregando ? <p style={{ color: theme.sub, fontSize: 12.5, margin: 0 }}>Buscando no razão…</p> : <>
          {duplicado && <>
            <div style={{ background: 'rgba(245,166,35,0.10)', border: `1px solid ${theme.yellow}`, borderRadius: 8, padding: '8px 10px', marginBottom: 8 }}>
              <p style={{ fontSize: 12.5, margin: 0, color: theme.text }}>
                <i className="ti ti-copy" style={{ color: theme.yellow, marginRight: 6 }} />
                <b>Provável duplicidade.</b> No razão há <b>{exatos.length} lançamentos de {money(alvo)}</b>, e a diferença é exatamente esse valor. Se no extrato o valor aparece só <b>uma vez</b>, um deles está a mais — <b>estorne o excedente</b>.
              </p>
            </div>
            {exatos.map(l => <Linha key={l.id} l={l} />)}
            <p style={{ color: theme.sub, fontSize: 11.5, margin: '8px 0 0' }}>Confira no extrato quantas vezes o valor aparece; para tirar o excedente, clique no lançamento e use “Estornar”.</p>
          </>}
          {!duplicado && exatos.length === 1 && <>
            <p style={{ fontSize: 12.5, fontWeight: 600, margin: '0 0 4px' }}>Lançamento com valor igual à diferença ({money(alvo)}):</p>
            {exatos.map(l => <Linha key={l.id} l={l} />)}
            <p style={{ color: theme.sub, fontSize: 11.5, margin: '8px 0 0' }}>Provável causa — confira se ele consta no extrato e, se preciso, estorne/corrija.</p>
          </>}
          {exatos.length === 0 && pares.length > 0 && <>
            <p style={{ fontSize: 12.5, fontWeight: 600, margin: '0 0 4px' }}>Pares de lançamentos que somam a diferença ({money(alvo)}):</p>
            {pares.map((par, i) => <div key={i} style={{ marginBottom: 8 }}>{par.map(l => <Linha key={l.id} l={l} />)}</div>)}
          </>}
          {exatos.length === 0 && pares.length === 0 && <p style={{ color: theme.sub, fontSize: 12.5, margin: 0 }}>
            Nenhum lançamento (nem par) do razão bate exatamente com a diferença de {money(alvo)}. A diferença pode estar diluída em vários lançamentos, em transações do extrato ainda não contabilizadas, ou no saldo lido do extrato.
          </p>}
        </>}
      </div>}
    </div>
  )
}

// Card de conferência da conta (toda conta começa VERMELHA):
// - Verde:   documento suporte importado que BATE com o saldo.
// - Amarelo: confirmada ("está certo") + justificativa da falta de documento
//            (marcando "pendência do cliente", entra no Relatório de Pendências).
// Lançamento JÁ TRATADO: mostra o que foi feito (correção/estorno/justificativa)
// e o lançamento de acerto gerado — e permite DESFAZER. Não reabre a tela de tratar.
function ModalCorrigido({ linha, compId, planoMap = {}, lab = 'fornecedor', onClose, onDesfazer, onCorrigir, onCorrigirNome, onSalvarNF, onDesvincular }) {
  const [dados, setDados] = useState(null)
  const [busy, setBusy] = useState(false)
  const [nomeAcerto, setNomeAcerto] = useState(String(linha.leitura?.entidade || '').trim())
  const [nfAcerto, setNfAcerto] = useState(String(linha.leitura?.nf || '').trim())
  useEffect(() => {
    let vivo = true
    ;(async () => {
      const [{ data: aud }, { data: lan }] = await Promise.all([
        supabase.from('auditoria').select('tipo, detalhe, usuario, created_at').eq('competencia_id', compId).eq('modulo', 'Conciliação').eq('razao_id', linha.id).order('created_at'),
        supabase.from('lancamentos').select('id, conta_debito, conta_credito, valor, historico').eq('competencia_id', compId).eq('razao_id', linha.id),
      ])
      if (vivo) setDados({ aud: aud || [], lan: lan || [] })
    })()
    return () => { vivo = false }
  }, [linha.id, compId])

  const valor = Number(linha.debito) ? `D ${money(linha.debito)}` : Number(linha.credito) ? `C ${money(linha.credito)}` : ''
  const nomeConta = c => c ? `${c}${planoMap[c] ? ' · ' + planoMap[c] : ''}` : '—'

  return (
    <div onClick={onClose} style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.55)', display: 'grid', placeItems: 'center', padding: 20, zIndex: 60 }}>
      <div onClick={e => e.stopPropagation()} style={{ width: 'min(560px,96vw)', maxHeight: '90vh', overflow: 'auto', background: theme.card, border: `0.5px solid ${theme.cb}`, borderRadius: 16, padding: 24 }}>
        <h2 style={{ fontSize: 17, marginBottom: 4 }}>Lançamento já tratado</h2>
        <div style={{ background: theme.input, borderRadius: 10, padding: '10px 12px', margin: '8px 0 14px', fontSize: 12.5 }}>
          <span style={{ color: theme.sub }}>{fmtDataBR(linha.data) || '—'} · NF {linha.leitura?.nf || '—'} · {valor}</span>
          <div style={{ color: theme.sub, fontFamily: 'monospace', fontSize: 11, marginTop: 4 }}>{linha.historico}</div>
        </div>

        {!dados ? <p style={{ color: theme.sub, fontSize: 12.5 }}>Carregando…</p> : <>
          {dados.aud.map((a, i) => (
            <div key={i} style={{ marginBottom: 10 }}>
              <span style={{ display: 'inline-block', background: 'rgba(48,164,108,0.15)', color: theme.green, fontSize: 11, fontWeight: 700, padding: '2px 8px', borderRadius: 20 }}>{a.tipo}</span>
              {a.detalhe && <p style={{ fontSize: 12.5, margin: '6px 0 0' }}>{a.detalhe}</p>}
              <p style={{ color: theme.sub, fontSize: 11, margin: '2px 0 0' }}>{a.usuario || '—'}{a.created_at ? ` · ${new Date(a.created_at).toLocaleString('pt-BR')}` : ''}</p>
            </div>
          ))}
          {dados.lan.length > 0 && <div style={{ borderTop: `1px solid ${theme.border}`, paddingTop: 10, marginTop: 6 }}>
            <p style={{ fontSize: 12, color: theme.sub, margin: '0 0 6px' }}>Lançamento de acerto gerado (no painel Contabilizar):</p>
            {dados.lan.map(l => (
              <div key={l.id} style={{ fontSize: 12.5, marginBottom: 8 }}>
                <div><b>D</b> {nomeConta(l.conta_debito)}</div>
                <div><b>C</b> {nomeConta(l.conta_credito)}</div>
                <div style={{ color: theme.sub }}>{money(l.valor)}{l.historico ? ` · ${l.historico}` : ''}</div>
              </div>
            ))}
          </div>}
          {dados.aud.length === 0 && dados.lan.length === 0 && <p style={{ color: theme.sub, fontSize: 12.5 }}>Sem detalhes registrados para esta linha.</p>}
        </>}

        {/* Acerto (estorno/reclassificação): corrigir o NOME do fornecedor/cliente para ele
            agrupar certo na conta de destino (ex.: reclassificado para adiantamento). */}
        {onCorrigirNome && linha.acerto && (
          <div style={{ borderTop: `1px solid ${theme.border}`, paddingTop: 12, marginTop: 12 }}>
            <label style={{ fontSize: 12, color: theme.sub }}>Nome do {lab} deste acerto</label>
            <div style={{ display: 'flex', gap: 8, marginTop: 4 }}>
              <input className="input" value={nomeAcerto} onChange={e => setNomeAcerto(e.target.value)} placeholder={`Nome do ${lab}`} style={{ flex: 1 }} />
              <button className="btn" disabled={busy} onClick={async () => { setBusy(true); await onCorrigirNome(linha, nomeAcerto) }}><i className="ti ti-user-check" /> Salvar nome</button>
            </div>
            <p style={{ color: theme.sub, fontSize: 11, margin: '6px 0 0' }}>Define o {lab} deste lançamento de acerto — ele passa a agrupar por esse nome na conta.</p>
          </div>
        )}

        {/* NF do lançamento já tratado: é só INFORMAÇÃO (não é correção). Sempre dá para incluir/
            arrumar o número da nota, mesmo já tratado e sem NF. */}
        {onSalvarNF && linha.acerto && (
          <div style={{ borderTop: `1px solid ${theme.border}`, paddingTop: 12, marginTop: 12 }}>
            <label style={{ fontSize: 12, color: theme.sub }}>Número da NF deste lançamento</label>
            <div style={{ display: 'flex', gap: 8, marginTop: 4 }}>
              <input className="input" value={nfAcerto} onChange={e => setNfAcerto(e.target.value)} placeholder="Ex.: 71576883" style={{ flex: 1 }} />
              <button className="btn" disabled={busy} onClick={async () => { setBusy(true); await onSalvarNF(linha, nfAcerto) }}><i className="ti ti-receipt-2" /> Salvar NF</button>
            </div>
            <p style={{ color: theme.sub, fontSize: 11, margin: '6px 0 0' }}>Só acrescenta a informação da nota (não mexe no débito/crédito) — ajuda a casar por número.</p>
          </div>
        )}

        <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, marginTop: 18, flexWrap: 'wrap' }}>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            {onCorrigir && !linha.acerto && (
              <button className="btn btn-ghost" style={{ color: theme.accent, borderColor: theme.accent }} disabled={busy} onClick={() => onCorrigir()} title="Corrigir a leitura desta linha — nome do fornecedor/cliente, número da NF, histórico — mesmo já estando tratada. A conferência é mantida."><i className="ti ti-wand" /> Ajustar leitura (nome / NF)</button>
            )}
            <button className="btn btn-ghost" style={{ color: theme.red, borderColor: theme.red }} disabled={busy} onClick={async () => { setBusy(true); await onDesfazer() }}><i className="ti ti-rotate-2" /> Desfazer correção</button>
            {onDesvincular && (linha.leitura?.entidade || linha.historico) && (
              <button className="btn btn-ghost" style={{ color: theme.yellow, borderColor: theme.yellow }} disabled={busy} onClick={async () => { setBusy(true); await onDesvincular() }} title="Este fornecedor/cliente é diferente — separar dos nomes parecidos (e desfazer união por apelido, se houver)"><i className="ti ti-arrows-split" /> Desvincular</button>
            )}
          </div>
          <button className="btn" onClick={onClose}>Fechar</button>
        </div>
      </div>
    </div>
  )
}

function CardConferencia({ conta, reg, compId, usuario, saldoAjuste = 0, composicao, onSalvo }) {
  const { empresaId } = useAppData()
  const [doc, setDoc] = useState(reg?.documento || '')
  const [saldoDoc, setSaldoDoc] = useState(reg?.saldo_documento != null ? String(reg.saldo_documento) : '')
  const [conciliada, setConciliada] = useState(!!reg?.conciliada)
  const [just, setJust] = useState(reg?.justificativa || '')
  const [pend, setPend] = useState(!!reg?.pendencia_cliente)
  const [erro, setErro] = useState('')
  const [msg, setMsg] = useState('')
  const [salvando, setSalvando] = useState(false)
  const [arquivo, setArquivo] = useState(null)          // arquivo selecionado, pendente de upload
  const [path, setPath] = useState(reg?.documento_path || '') // caminho no Storage (arquivo armazenado)
  const [savedId, setSavedId] = useState(reg?.id || null)     // id da linha de conciliação (evita duplicar)
  const [ocr, setOcr] = useState({ ativo: false, pct: 0 })    // progresso do OCR (PDF-imagem)

  // Saldo efetivo = balancete + correções pendentes (estornos/acertos). Assim, ao
  // corrigir, o saldo já reconfere com o extrato e a conta fica verde na hora.
  const saldo = (Number(conta.saldo_final) || 0) + (Number(saldoAjuste) || 0)
  const validadoPatrimonio = /patrim/i.test(doc || '') // validada pela integração de Patrimônio
  const temDoc = doc && saldoDoc !== ''
  const temSaldoDoc = saldoDoc !== ''
  // Diferença pela NATUREZA da conta: o documento vem positivo; numa devedora é
  // saldo − documento, numa credora é saldo + documento. Se |saldo| == |documento|,
  // fecha em zero. Ex.: FGTS a pagar 1.600 C com guia de 1.600 → zero.
  const dif = difConciliacao(saldo, Number(saldoDoc) || 0)
  const bateSaldo = temDoc && Math.abs(dif) < 0.05 // até 5 centavos é irrelevante (arredondamento)
  // VERDE só quando o arquivo está armazenado E o saldo bate. Se o arquivo for
  // excluído (path some), volta ao vermelho mesmo que o saldo continue batendo.
  const bate = bateSaldo && !!path
  const cor = bate ? theme.green : (conciliada && just.trim()) ? theme.yellow : theme.red
  const statusTxt = bate ? 'Verde — documento armazenado e bate com o saldo' : (conciliada && just.trim()) ? 'Amarelo — conferida e justificada (sem documento)' : 'Vermelho — pendente'
  // Recolhível para a tela ficar limpa: começa ABERTO quando está pendente (vermelho, precisa
  // de ação) e RECOLHIDO quando a conta já está conferida (verde/amarelo).
  const [aberto, setAberto] = useState(cor === theme.red)

  // Saldo conforme o documento DIGITADO À MÃO manda: a leitura automática do documento
  // (upload/reler) NÃO sobrescreve um valor que a pessoa digitou. Um valor já salvo também
  // é tratado como manual (não é clobberado ao reler). Limpar o campo reabilita a leitura.
  const [saldoDocManual, setSaldoDocManual] = useState(reg?.saldo_documento != null && String(reg?.saldo_documento).trim() !== '')
  const manualRef = useRef(saldoDocManual); useEffect(() => { manualRef.current = saldoDocManual }, [saldoDocManual])
  const saldoDocRef = useRef(saldoDoc); useEffect(() => { saldoDocRef.current = saldoDoc }, [saldoDoc])
  const setSaldoDocManualInput = v => { setSaldoDoc(v); setSaldoDocManual(String(v).trim() !== '') }
  // Aplica o saldo LIDO do documento só quando não há valor digitado à mão.
  const aplicaSaldoLido = (v, msgLido) => {
    if (manualRef.current) { setMsg('Mantive o saldo digitado à mão. Para ler o do documento, limpe o campo e reimporte/releia.'); return }
    setSaldoDoc(String(v)); if (msgLido) setMsg(msgLido)
  }

  async function lerArquivo(file) {
    if (!file) return; setErro(''); setMsg('')
    const ehPdf = /\.pdf$/i.test(file.name) || file.type === 'application/pdf'
    let saldoLido = null
    try {
      if (ehPdf) {
        // Extrato/guia em PDF (ex.: extrato bancário, guia do INSS).
        const { extrairTextoPdf, palpiteSaldo, ocrPdf, somaDestaquesPdf } = await import('../lib/pdfText')
        setDoc(file.name)
        // 1º) Valores destacados em AMARELO (anotação Highlight): o cliente pinta tudo o
        //     que compõe o saldo (ex.: guia com vários valores). O saldo = a SOMA deles.
        let destaque = null
        try { destaque = await somaDestaquesPdf(file) } catch { destaque = null }
        let s = null
        if (destaque && destaque.valores.length) {
          s = destaque.soma
          aplicaSaldoLido(s, destaque.valores.length > 1
            ? `Saldo = soma de ${destaque.valores.length} valores destacados em amarelo = ${money(s)}. Confira.`
            : 'Saldo lido do valor destacado em amarelo — confira se está correto.')
        } else {
          const texto = await extrairTextoPdf(file)
          s = palpiteSaldo(texto, saldo)
          if (s != null) { aplicaSaldoLido(s) }
          else if (texto.replace(/\s/g, '').length < 20) {
            // PDF sem texto (imagem/print) → tenta ler por OCR (reconhecimento de imagem).
            setOcr({ ativo: true, pct: 0 })
            try {
              const textoOcr = await ocrPdf(file, pct => setOcr({ ativo: true, pct }))
              s = palpiteSaldo(textoOcr, saldo)
              if (s != null) { aplicaSaldoLido(s, 'Saldo lido por reconhecimento de imagem (OCR) — confira se está correto.') }
              else setErro('Este PDF é uma imagem e o reconhecimento (OCR) não achou o saldo. Baixe o extrato digital direto do banco — ou digite o saldo abaixo.')
            } catch (eo) {
              setErro('Não consegui ler a imagem por OCR (' + eo.message + '). Baixe o extrato digital do banco ou digite o saldo abaixo.')
            } finally { setOcr({ ativo: false, pct: 0 }) }
          }
          else
            setErro('Li o PDF, mas não identifiquei o saldo automaticamente — se for uma guia com vários valores, pinte-os de amarelo (destaque) para eu somar; senão digite o saldo abaixo.')
        }
        saldoLido = s
      } else {
        const XLSX = await import('xlsx')
        const wb = XLSX.read(await file.arrayBuffer(), { type: 'array', cellStyles: true })
        const ws = wb.Sheets[wb.SheetNames[0]]
        const arr = XLSX.utils.sheet_to_json(ws, { header: 1, defval: '' })
        setDoc(file.name)
        const amarelo = saldoCelulaAmarela(ws, XLSX)
        const comentario = amarelo == null ? saldoCelulaComentario(ws, XLSX) : null
        if (amarelo != null) { aplicaSaldoLido(amarelo, 'Saldo lido da célula destacada em amarelo — confira se está correto.'); saldoLido = amarelo }
        else if (comentario != null) { aplicaSaldoLido(comentario, 'Saldo lido da célula com comentário — confira se está correto.'); saldoLido = comentario }
        else {
          const r = lerSaldoDocumento(arr, saldo)
          if (r) { aplicaSaldoLido(r.valor, `Saldo lido: ${r.via} — confira se está correto.`); saldoLido = r.valor }
          else setErro('Não identifiquei o saldo. Destaque a célula do saldo em amarelo, coloque um comentário nela, use uma célula escrita "SALDO", ou digite o saldo abaixo.')
        }
      }
      setArquivo(file)
      // Grava na hora. Se há saldo DIGITADO à mão, é ele que vai para o banco (não o lido) —
      // assim o valor digitado nunca é trocado pela leitura automática.
      const saldoGravar = manualRef.current ? Number(saldoDocRef.current) : saldoLido
      await armazenar(file, Number.isFinite(saldoGravar) ? saldoGravar : saldoLido)
    } catch (e) { setErro('Não consegui ler: ' + e.message) }
  }

  // Armazena o arquivo no Storage e grava a linha de conciliação NA HORA (ao escolher),
  // para não perder o anexo se a página for atualizada sem clicar em Salvar.
  async function armazenar(file, saldoValor) {
    if (!file || !compId) return
    setSalvando(true)
    try {
      const ext = (file.name.match(/\.[a-z0-9]+$/i) || [''])[0].toLowerCase()
      const base = `${compId}/${conta.conta}`.replace(/[^a-zA-Z0-9/_-]/g, '_')
      const novoPath = `${base}/extrato${ext}`
      const { error: eUp } = await supabase.storage.from('extratos').upload(novoPath, file, { upsert: true, contentType: file.type || undefined })
      if (eUp) { setErro('Não consegui armazenar o arquivo: ' + eUp.message); return }
      if (path && path !== novoPath) await supabase.storage.from('extratos').remove([path])
      const campos = { competencia_id: compId, conta: conta.conta, documento: file.name, documento_path: novoPath, usuario }
      if (saldoValor != null) campos.saldo_documento = saldoValor
      const id = reg?.id || savedId
      let error, novo
      if (id) ({ error } = await supabase.from('conciliacao_conta').update(campos).eq('id', id))
      else ({ data: novo, error } = await supabase.from('conciliacao_conta').insert(campos).select('id').single())
      if (error) { setErro('Não consegui salvar: ' + error.message); return }
      if (novo?.id) setSavedId(novo.id)
      setPath(novoPath); setArquivo(null); setMsg('Arquivo anexado e salvo — fica guardado mesmo atualizando a página.')
      onSalvo && onSalvo()
    } finally { setSalvando(false) }
  }

  // Abre o arquivo armazenado (link assinado, válido por 5 min).
  async function verArquivo() {
    setErro('')
    if (path) {
      const { data, error } = await supabase.storage.from('extratos').createSignedUrl(path, 300)
      if (error) { setErro('Não consegui abrir o arquivo: ' + error.message); return }
      window.open(data.signedUrl, '_blank', 'noopener')
    } else if (arquivo) {
      // Arquivo recém-escolhido, ainda não salvo — abre a cópia local.
      window.open(URL.createObjectURL(arquivo), '_blank', 'noopener')
    }
  }

  // Relê o documento JÁ ARMAZENADO com a lógica atual (sem precisar subir de novo).
  // Útil para corrigir saldos lidos por versões antigas do leitor.
  async function relerDocumento() {
    if (!path) return
    setErro(''); setMsg('')
    const { data, error } = await supabase.storage.from('extratos').download(path)
    if (error) { setErro('Não consegui baixar o arquivo salvo: ' + error.message); return }
    const nome = doc || path.split('/').pop() || 'documento'
    const ehPdf = /\.pdf$/i.test(nome)
    const file = new File([data], nome, { type: data.type || (ehPdf ? 'application/pdf' : '') })
    await lerArquivo(file) // relê e regrava o saldo (armazenar no fim)
  }

  // Exclui o arquivo armazenado → a conta volta ao vermelho.
  async function excluirArquivo() {
    if (!path) return
    if (!window.confirm('Excluir o arquivo armazenado? A conta volta a ficar vermelha até você subir um novo.')) return
    setSalvando(true); setErro(''); setMsg('')
    const { error: eRm } = await supabase.storage.from('extratos').remove([path])
    if (eRm) { setSalvando(false); setErro('Não consegui excluir o arquivo: ' + eRm.message); return }
    let error
    const id = reg?.id || savedId
    if (id) ({ error } = await supabase.from('conciliacao_conta').update({ documento_path: null, documento: null, usuario }).eq('id', id))
    setSalvando(false)
    if (error) { setErro(error.message); return }
    setPath(''); setArquivo(null); setDoc('')
    setMsg('Arquivo excluído — a conta voltou ao vermelho.'); onSalvo && onSalvo()
  }

  async function salvar() {
    // AVISO: marcou "conciliada" mas não subiu documento NEM escreveu a justificativa → a conta
    // continua VERMELHA (a cor exige documento que bate = verde, ou conciliada + justificativa =
    // amarela). Sem isso a pessoa salva e não entende por que segue vermelha.
    if (conciliada && !just.trim() && !bate) {
      if (!window.confirm('Você marcou "conciliada", mas NÃO escreveu a justificativa (e não há documento que bate).\n\nAssim a conta continua VERMELHA (pendente). Escreva o motivo (ex.: "aguardando extrato do cliente") para ela ficar AMARELA.\n\nSalvar mesmo assim (segue vermelha)?')) return
    }
    setSalvando(true); setErro(''); setMsg('')
    let novoPath = path
    // Se há um arquivo novo selecionado, armazena no Storage (bucket privado).
    if (arquivo) {
      const ext = (arquivo.name.match(/\.[a-z0-9]+$/i) || [''])[0].toLowerCase()
      const base = `${compId}/${conta.conta}`.replace(/[^a-zA-Z0-9/_-]/g, '_')
      novoPath = `${base}/extrato${ext}`
      const { error: eUp } = await supabase.storage.from('extratos')
        .upload(novoPath, arquivo, { upsert: true, contentType: arquivo.type || undefined })
      if (eUp) { setSalvando(false); setErro('Não consegui armazenar o arquivo: ' + eUp.message); return }
      // Remove um arquivo anterior de nome diferente (garante só um ativo).
      if (path && path !== novoPath) await supabase.storage.from('extratos').remove([path])
    }
    const payload = {
      competencia_id: compId, conta: conta.conta,
      documento: doc || null, saldo_documento: saldoDoc === '' ? null : Number(saldoDoc),
      documento_path: novoPath || null,
      conciliada, justificativa: just || null, pendencia_cliente: pend, usuario,
    }
    const id = reg?.id || savedId
    let error, novo
    if (id) ({ error } = await supabase.from('conciliacao_conta').update(payload).eq('id', id))
    else ({ data: novo, error } = await supabase.from('conciliacao_conta').insert(payload).select('id').single())
    setSalvando(false)
    if (error) { setErro(error.message); return }
    if (novo?.id) setSavedId(novo.id)
    setPath(novoPath); setArquivo(null)
    setMsg('Conferência salva.'); onSalvo && onSalvo()
  }

  return (
    <div style={{ marginBottom: 16 }}>
      {/* Cabeçalho recolhível: quando fechado, mostra só o status (tela limpa). */}
      <div onClick={() => setAberto(a => !a)} title={aberto ? 'Recolher a conferência' : 'Expandir a conferência'}
        style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer', userSelect: 'none', background: theme.card, border: `1px solid ${cor}`, borderRadius: 12, padding: '11px 14px', marginBottom: aberto ? 12 : 0 }}>
        <Dot c={cor} /><p style={{ fontSize: 14, fontWeight: 600, margin: 0 }}>Conferência da conta</p>
        <span style={{ color: cor, fontSize: 12, fontWeight: 600 }}>· {statusTxt}</span>
        <span className="btn-ghost" style={{ marginLeft: 'auto', flexShrink: 0, display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12, padding: '4px 10px' }}>
          <i className={`ti ${aberto ? 'ti-chevrons-up' : 'ti-chevrons-down'}`} /> {aberto ? 'Recolher' : 'Expandir'}
        </span>
      </div>
      {aberto && <>
      <div style={{ background: theme.card, border: `1px solid ${cor}`, borderRadius: 12, padding: 16, marginBottom: 12 }}>
        <p style={{ color: theme.sub, fontSize: 12.5, margin: '0 0 14px' }}>{composicao
          ? 'Importe o documento suporte (ex.: relatório de aberto) e confira com o saldo. Sem documento, confirme que está certo e justifique.'
          : 'Conta de saldo (sem composição). Importe o extrato e confira com o saldo. Sem documento, confirme que está certo e justifique.'}</p>
        <div style={{ display: 'flex', gap: 28, flexWrap: 'wrap', marginBottom: Math.abs(Number(saldoAjuste) || 0) > 0.005 ? 4 : 12 }}>
          <Mini label="Saldo da conta" v={moneyDC(saldo)} />
          <Mini label="Saldo do documento" v={saldoDoc === '' ? '—' : money(Number(saldoDoc))} />
          <Mini label="Diferença" v={temSaldoDoc ? money(dif) : '—'} cor={!temSaldoDoc ? theme.sub : Math.abs(dif) < 0.05 ? theme.green : theme.red} />
        </div>
        {Math.abs(Number(saldoAjuste) || 0) > 0.005 && <p style={{ color: theme.accent, fontSize: 11.5, margin: '0 0 12px' }}>
          <i className="ti ti-adjustments-alt" /> Inclui {moneyDC(saldoAjuste)} de correções pendentes (balancete: {moneyDC(conta.saldo_final)}).
        </p>}
        {validadoPatrimonio && <p style={{ color: theme.green, fontSize: 12.5, margin: '0 0 10px', fontWeight: 500 }}>
          <i className="ti ti-shield-check" /> Validado pela <b>Integração de Patrimônio</b> (Resumo da Depreciação). O arquivo que valida está lá, na aba <b>Patrimônio</b> — não precisa importar aqui.
        </p>}
        <div style={{ display: 'flex', gap: 12, alignItems: 'flex-end', flexWrap: 'wrap' }}>
          <div><label>Documento suporte <span style={{ color: theme.sub, fontWeight: 400 }}>{validadoPatrimonio ? '(ou troque pelo extrato próprio)' : '(Excel ou PDF do extrato)'}</span></label><input type="file" accept=".xlsx,.xls,.csv,.pdf" onChange={e => lerArquivo(e.target.files?.[0])} style={{ fontSize: 13, color: theme.sub, display: 'block' }} /></div>
          <div><label>Saldo conforme o documento</label><input className="input" type="number" step="0.01" style={{ maxWidth: 200 }} value={saldoDoc} onChange={e => setSaldoDocManualInput(e.target.value)} placeholder="0,00" title="Se você digitar aqui, este valor é mantido — a leitura do documento não sobrescreve. Limpe o campo para voltar a ler do documento." /></div>
        </div>
        {ocr.ativo && <p style={{ color: theme.sub, fontSize: 12.5, margin: '10px 0 0', fontWeight: 500 }}>
          <i className="ti ti-scan" /> Lendo a imagem do extrato (OCR){ocr.pct ? ` — ${Math.round(ocr.pct * 100)}%` : '…'} — pode levar alguns segundos.
        </p>}
        {doc && <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', margin: '10px 0 0' }}>
          <span style={{ color: theme.sub, fontSize: 12 }}><i className="ti ti-file" /> {doc}{path ? '' : arquivo ? ' (será armazenado ao salvar)' : ''}</span>
          {(path || arquivo) && <button className="btn btn-ghost" style={{ padding: '4px 10px', fontSize: 12 }} onClick={verArquivo}><i className="ti ti-eye" /> Ver arquivo</button>}
          {path && <button className="btn btn-ghost" style={{ padding: '4px 10px', fontSize: 12 }} disabled={salvando || ocr.ativo} onClick={relerDocumento} title="Relê o arquivo já salvo com a leitura atual (sem precisar subir de novo)"><i className="ti ti-refresh" /> Reler documento</button>}
          {path && <button className="btn btn-ghost" style={{ padding: '4px 10px', fontSize: 12, color: theme.red, borderColor: theme.red }} disabled={salvando} onClick={excluirArquivo}><i className="ti ti-trash" /> Excluir arquivo</button>}
        </div>}
        {temSaldoDoc && <p style={{ color: bate ? theme.green : bateSaldo ? theme.sub : theme.red, fontSize: 12.5, margin: '10px 0 0', fontWeight: 500 }}>
          <i className={`ti ${bate ? 'ti-circle-check' : bateSaldo ? 'ti-cloud-upload' : 'ti-alert-triangle'}`} /> {bate ? 'Arquivo armazenado e bate com o saldo — fica verde.' : bateSaldo ? 'Bate com o saldo — salve para armazenar o arquivo e ficar verde.' : `Diferença de ${money(Math.abs(dif))} entre o saldo da conta e o documento.`}
        </p>}
        {temSaldoDoc && !bateSaldo && Math.abs(dif) > 0.005 && <SugestoesDiferenca conta={conta} compId={compId} dif={dif} />}
      </div>

      <div style={{ background: theme.card, border: `0.5px solid ${theme.cb}`, borderRadius: 12, padding: 16 }}>
        <p style={{ fontSize: 14, fontWeight: 600, margin: '0 0 8px' }}>Sem o documento? Confirme e justifique (fica amarela)</p>
        <label style={{ display: 'flex', alignItems: 'center', gap: 8, margin: '0 0 10px', fontSize: 13, cursor: 'pointer' }}>
          <input type="checkbox" checked={conciliada} onChange={e => setConciliada(e.target.checked)} /> Confirmo que esta conta está conciliada (está certo)
        </label>
        <textarea className="input" rows={2} value={just} onChange={e => setJust(e.target.value)} placeholder="Justifique a falta do documento (ex.: aguardando extrato / cliente não enviou)…" />
        <label style={{ display: 'flex', alignItems: 'center', gap: 8, margin: '10px 0', fontSize: 13, cursor: 'pointer' }}>
          <input type="checkbox" checked={pend} onChange={e => setPend(e.target.checked)} /> É pendência do cliente (cobrar — vai para o Relatório de Pendências)
        </label>
        <button className="btn" disabled={salvando} onClick={salvar}><i className="ti ti-device-floppy" /> Salvar conferência</button>
        {msg && <p style={{ color: theme.green, fontSize: 12.5, margin: '10px 0 0' }}><i className="ti ti-circle-check" /> {msg}</p>}
        {erro && <p style={{ color: theme.red, fontSize: 12.5, margin: '10px 0 0' }}>{erro}</p>}
      </div>

      <ComentariosConta clienteId={empresaId} conta={conta.conta} usuario={usuario} />
      </>}
    </div>
  )
}

// Relatórios da composição (em aberto / conciliados) em Excel ou PDF.
function RelatoriosComposicao({ conta, emAberto, zerados, contraDe, auto = new Set(), exemptos = new Set() }) {
  // Linhas com uma coluna SALDO (D−C) no fim: por lançamento fica em branco (o valor está em
  // Débito/Crédito); o saldo aparece no Subtotal de cada grupo e no Total — R$ 0,00 quando o
  // grupo zerou (título e baixa se compensam) e o saldo em aberto no que sobrou.
  const linhaArr = l => [l.data || '', l.leitura?.nf || '', l.historico || '', contraDe(l).join(', '), Number(l.debito) || 0, Number(l.credito) || 0, '']
  const linhaTxt = l => [l.data || '', l.leitura?.nf || '', l.historico || '', contraDe(l).join(', '), Number(l.debito) ? money(l.debito) : '', Number(l.credito) ? money(l.credito) : '', '']
  const titulo = sub => `Conciliação · ${conta.conta} · ${conta.nome} — ${sub}`
  const somaDeb = ls => ls.reduce((s, l) => s + (Number(l.debito) || 0), 0)
  const somaCred = ls => ls.reduce((s, l) => s + (Number(l.credito) || 0), 0)
  const netDe = ls => somaDeb(ls) - somaCred(ls) // saldo do grupo (0 quando zerou)

  // RÉGUA DO USUÁRIO: em "Conciliados" tem que aparecer TUDO que zerou — INCLUSIVE a baixa
  // AUTOMÁTICA por NF e os LINKS/CONEXÕES manuais (o usuário baixou explicitamente). Essas
  // conciliações REAIS (auto + exemptos) ficam SEMPRE, mesmo que o bloco do fornecedor não feche
  // em zero (ex.: a outra perna caiu em outro grupo porque o nome do pagamento veio diferente do
  // saldo anterior). O que NÃO é conciliação real (ex.: saldo anterior resolvido só "por nome") é
  // que volta para "Em aberto" quando o fornecedor não zera.
  const setVolta = new Set()
  for (const b of agruparPorCliente(zerados || [])) {
    if (Math.abs(netDe(b.lancs)) >= 0.005) for (const l of b.lancs) if (!auto.has(l) && !exemptos.has(l)) setVolta.add(l)
  }
  const emAbertoEff = [...new Set([...(emAberto || []), ...setVolta])]
  const zeradosEff = (zerados || []).filter(l => !setVolta.has(l))
  // Separa o que zerou por BAIXA AUTOMÁTICA (por NF) do que zerou MANUALMENTE (link/confirmação/
  // estorno/por nome) — para o usuário medir quanto foi automático × quanto foi na mão.
  const zeradosAuto = zeradosEff.filter(l => auto.has(l))
  const zeradosManual = zeradosEff.filter(l => !auto.has(l))

  // Em blocos por cliente/fornecedor, no papel timbrado da Attentive.
  async function excel(linhas, sub) {
    const blocos = agruparPorCliente(linhas)
    // Nome da ABA do Excel: sem caracteres proibidos (\ / ? * : [ ]) e no máximo 31 caracteres —
    // senão o ExcelJS estoura e o arquivo não baixa (ex.: "Conciliados manual (link / confirmação
    // / estorno)" tem barras e passa de 31). O nome do ARQUIVO também não pode ter "/".
    const abaLimpa = sub.replace(/[\\/?*:[\]]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 31)
    const arqLimpo = sub.replace(/[\\/?*:[\]]/g, '-').replace(/[()]/g, '').replace(/\s+/g, '-').toLowerCase()
    await gerarExcelTimbrado({
      titulo: titulo(sub),
      sub: `${blocos.length} ${blocos.length === 1 ? 'cliente/fornecedor' : 'clientes/fornecedores'} · ${linhas.length} lançamento(s)`,
      colunas: [
        { nome: 'Data', largura: 12 }, { nome: 'NF', largura: 12 }, { nome: 'Histórico', largura: 60, wrap: true },
        { nome: 'Contrapartida', largura: 26 }, { nome: 'Débito', alinhar: 'right', moeda: true }, { nome: 'Crédito', alinhar: 'right', moeda: true },
        { nome: 'Saldo', largura: 16, alinhar: 'right' },
      ],
      secoes: blocos.map(b => ({
        titulo: b.cliente,
        linhas: b.lancs.map(linhaArr),
        totais: ['', '', '', 'Subtotal', somaDeb(b.lancs), somaCred(b.lancs), moneyDC(netDe(b.lancs))],
      })),
      totais: ['', '', '', 'TOTAL GERAL', somaDeb(linhas), somaCred(linhas), moneyDC(netDe(linhas))],
      arquivo: `conciliacao_${conta.conta}_${arqLimpo}.xlsx`,
      aba: abaLimpa,
    })
  }

  function pdf(linhas, sub) {
    const blocos = agruparPorCliente(linhas)
    abrePdfTimbrado({
      titulo: titulo(sub),
      sub: `${blocos.length} ${blocos.length === 1 ? 'cliente/fornecedor' : 'clientes/fornecedores'} · ${linhas.length} lançamento(s)`,
      colunas: [{ nome: 'Data' }, { nome: 'NF' }, { nome: 'Histórico' }, { nome: 'Contrapartida' }, { nome: 'Débito', alinhar: 'right' }, { nome: 'Crédito', alinhar: 'right' }, { nome: 'Saldo', alinhar: 'right' }],
      secoes: blocos.map(b => ({
        titulo: b.cliente,
        linhas: b.lancs.map(linhaTxt),
        totais: ['Subtotal', '', '', '', money(somaDeb(b.lancs)), money(somaCred(b.lancs)), moneyDC(netDe(b.lancs))],
      })),
      totais: ['TOTAL GERAL', '', '', '', money(somaDeb(linhas)), money(somaCred(linhas)), moneyDC(netDe(linhas))],
    })
  }

  const Grupo = ({ rotulo, linhas, icon, cor }) => (
    <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
      <span style={{ fontSize: 12.5, color: theme.text, flex: 1, minWidth: 0, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}><i className={`ti ${icon}`} style={{ color: cor, marginRight: 6 }} />{rotulo} <span style={{ color: theme.sub }}>({linhas.length})</span></span>
      <button className="btn btn-ghost" style={{ fontSize: 12, padding: '5px 10px', flexShrink: 0 }} disabled={!linhas.length} onClick={() => excel(linhas, rotulo)}><i className="ti ti-file-spreadsheet" /> Excel</button>
      <button className="btn btn-ghost" style={{ fontSize: 12, padding: '5px 10px', flexShrink: 0 }} disabled={!linhas.length} onClick={() => pdf(linhas, rotulo)}><i className="ti ti-file-type-pdf" /> PDF</button>
    </div>
  )

  return (
    <div style={{ background: theme.card, border: `0.5px solid ${theme.cb}`, borderRadius: 12, padding: 16, marginBottom: 16 }}>
      <p style={{ fontSize: 14, fontWeight: 600, margin: '0 0 12px' }}><i className="ti ti-report" style={{ color: theme.accent, marginRight: 6 }} />Relatórios da composição</p>
      <div style={{ display: 'grid', gap: 10 }}>
        <Grupo rotulo="Composição atual (em aberto)" linhas={emAbertoEff} icon="ti-folder-open" cor={theme.accent} />
        <Grupo rotulo="Conciliados (o que zerou)" linhas={zeradosEff} icon="ti-circle-check" cor={theme.green} />
        <div style={{ paddingLeft: 18, display: 'grid', gap: 10 }}>
          <Grupo rotulo="Conciliados automático (baixa por NF)" linhas={zeradosAuto} icon="ti-bolt" cor={theme.accent} />
          <Grupo rotulo="Conciliados manual (link / confirmação / estorno)" linhas={zeradosManual} icon="ti-hand-finger" cor={theme.yellow} />
        </div>
      </div>
    </div>
  )
}

// Menu de ação de um lançamento: Justificar (texto) ou Corrigir (já informa a partida
// contábil de acerto, que vai para o painel Contabilizar gerar o arquivo do Domínio).
// Ao conectar com diferença: apontar se é DESCONTO ou JUROS/MULTA e a conta. Obrigatório.
// Novo lançamento manual DENTRO de uma conta da conciliação. A conta atual já vem em um
// dos lados (D por padrão) — dá para trocar. Ao criar, entra no Contabilizar e atualiza o saldo.
function ModalNovoLancamento({ conta, competencia, plano, onClose, onCriar }) {
  const dataPadrao = (() => {
    const [m, a] = String(competencia || '').split('/').map(Number)
    if (!m || !a) return ''
    const d = new Date(a, m, 0).getDate()
    return `${a}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`
  })()
  const [f, setF] = useState({ data: dataPadrao, conta_debito: String(conta.conta || ''), conta_credito: '', valor: '', historico: '' })
  const [busy, setBusy] = useState(false)
  const set = (k, v) => setF(x => ({ ...x, [k]: v }))
  const estaNesta = f.conta_debito === String(conta.conta) ? 'D' : f.conta_credito === String(conta.conta) ? 'C' : ''
  const trocarLado = () => setF(x => ({ ...x, conta_debito: x.conta_credito, conta_credito: x.conta_debito }))
  return (
    <div onClick={onClose} style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.55)', display: 'grid', placeItems: 'center', padding: 20, zIndex: 95 }}>
      <div onClick={e => e.stopPropagation()} style={{ width: 'min(560px,96vw)', background: theme.card, border: `0.5px solid ${theme.cb}`, borderRadius: 14, padding: 20 }}>
        <h3 style={{ fontSize: 15, margin: '0 0 4px' }}><i className="ti ti-file-plus" style={{ color: theme.accent, marginRight: 6 }} />Novo lançamento — {conta.conta} · {conta.nome}</h3>
        <p style={{ color: theme.sub, fontSize: 12.5, margin: '0 0 14px' }}>Inclua um lançamento nesta conta (ex.: tarifa, IOF ou ajuste que faltou no razão). Entra no <b style={{ color: theme.text }}>Contabilizar</b> e atualiza o saldo. A conta atual já vem preenchida{estaNesta ? ` no ${estaNesta === 'D' ? 'débito' : 'crédito'}` : ''}.</p>
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
          <div style={{ minWidth: 0 }}><label style={{ fontSize: 12, color: theme.sub }}>Data</label><input className="input" type="date" value={f.data} onChange={e => set('data', e.target.value)} style={{ width: '100%', boxSizing: 'border-box' }} /></div>
          <div style={{ minWidth: 0 }}><label style={{ fontSize: 12, color: theme.sub }}>Valor</label><input className="input" type="number" step="0.01" value={f.valor} onChange={e => set('valor', e.target.value)} placeholder="0,00" style={{ width: '100%', boxSizing: 'border-box' }} /></div>
          <div style={{ minWidth: 0 }}><label style={{ fontSize: 12, color: theme.sub }}>Conta débito (F4)</label><CampoConta value={f.conta_debito} onChange={v => set('conta_debito', v)} plano={plano} /></div>
          <div style={{ minWidth: 0 }}><label style={{ fontSize: 12, color: theme.sub }}>Conta crédito (F4)</label><CampoConta value={f.conta_credito} onChange={v => set('conta_credito', v)} plano={plano} /></div>
          <div style={{ gridColumn: 'span 2', minWidth: 0 }}><label style={{ fontSize: 12, color: theme.sub }}>Histórico</label><input className="input" value={f.historico} onChange={e => set('historico', e.target.value)} placeholder="Descrição do lançamento" style={{ width: '100%', boxSizing: 'border-box' }} /></div>
        </div>
        <button type="button" onClick={trocarLado} style={{ background: 'none', border: 'none', color: theme.accent, fontSize: 12, cursor: 'pointer', padding: '8px 0 0' }}><i className="ti ti-arrows-exchange" /> Trocar débito ↔ crédito</button>
        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 14 }}>
          <button className="btn btn-ghost" onClick={onClose}>Cancelar</button>
          <button className="btn" disabled={busy} onClick={async () => { setBusy(true); await onCriar(f); setBusy(false) }}><i className="ti ti-check" /> Gerar lançamento</button>
        </div>
      </div>
    </div>
  )
}

function ModalConectarDif({ net, plano, onClose, onAplicar }) {
  const baixa = s => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '')
  const achaConta = re => (plano || []).find(p => re.test(baixa(p.nome)))?.cod || ''
  const [kind, setKind] = useState('')     // 'desconto' | 'juros'
  const [contaDif, setContaDif] = useState('')
  const [busy, setBusy] = useState(false)
  const dif = Math.abs(net)
  const escolher = k => { setKind(k); setContaDif(k === 'juros' ? achaConta(/juros|encargo|multa/) : achaConta(/desconto/)) }
  return (
    <div onClick={onClose} style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.55)', display: 'grid', placeItems: 'center', padding: 20, zIndex: 95 }}>
      <div onClick={e => e.stopPropagation()} style={{ width: 'min(500px,96vw)', background: theme.card, border: `0.5px solid ${theme.cb}`, borderRadius: 14, padding: 20 }}>
        <h3 style={{ fontSize: 15, margin: '0 0 6px' }}><i className="ti ti-arrows-diff" style={{ color: theme.yellow, marginRight: 6 }} />Os selecionados não zeram</h3>
        <p style={{ color: theme.sub, fontSize: 13, margin: '0 0 4px' }}>Diferença de <b style={{ color: theme.text }}>{money(dif)}</b>. Aponte o que é para gerar a contabilização — <b>não dá para conectar sem classificar</b>.</p>
        <div style={{ display: 'flex', gap: 8, margin: '12px 0' }}>
          <button className={kind === 'desconto' ? 'btn' : 'btn btn-ghost'} style={{ flex: 1, fontSize: 13 }} onClick={() => escolher('desconto')}><i className="ti ti-discount" /> Desconto</button>
          <button className={kind === 'juros' ? 'btn' : 'btn btn-ghost'} style={{ flex: 1, fontSize: 13 }} onClick={() => escolher('juros')}><i className="ti ti-percentage" /> Juros / multa</button>
        </div>
        {kind && (
          <div style={{ marginBottom: 14 }}>
            <label style={{ fontSize: 12, color: theme.sub }}>Conta do {kind === 'juros' ? 'juros/multa' : 'desconto'} (F4)</label>
            <CampoConta value={contaDif} onChange={setContaDif} plano={plano} />
          </div>
        )}
        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
          <button className="btn btn-ghost" onClick={onClose}>Cancelar</button>
          <button className="btn" disabled={!kind || !contaDif || busy} onClick={async () => { setBusy(true); await onAplicar(kind, contaDif) }}><i className="ti ti-check" /> Conectar com {kind === 'juros' ? 'juros/multa' : 'desconto'}</button>
        </div>
      </div>
    </div>
  )
}

// Corrigir o fornecedor/cliente de vários lançamentos de uma vez — ou VINCULAR (juntar num
// cliente só) quando `vincular` está ligado.
function ModalLoteForn({ lines, lab, vincular, onClose, onAplicar }) {
  // Aplica a TODAS as linhas selecionadas: título e saldo anterior (por apelido/ajuste) e
  // também os lançamentos gerados/"não identificados" (nome salvo por lançamento).
  const total = (lines || []).length
  const comAcerto = (lines || []).filter(l => l.acerto).length
  // Prefill: no corrigir, o nome mais frequente; no vincular, o MAIS COMPLETO (mais longo).
  const cont = {}
  for (const l of (lines || [])) { const n = (l.leitura?.entidade || '').trim(); if (n) cont[n] = (cont[n] || 0) + 1 }
  const sugestao = vincular
    ? (Object.keys(cont).sort((a, b) => b.length - a.length)[0] || '')
    : (Object.entries(cont).sort((a, b) => b[1] - a[1])[0]?.[0] || '')
  const nomesDistintos = Object.keys(cont).length
  const [nome, setNome] = useState(sugestao)
  const [aprender, setAprender] = useState(true)
  const [busy, setBusy] = useState(false)
  return (
    <div onClick={onClose} style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.55)', display: 'grid', placeItems: 'center', padding: 20, zIndex: 95 }}>
      <div onClick={e => e.stopPropagation()} style={{ width: 'min(480px,96vw)', background: theme.card, border: `0.5px solid ${theme.cb}`, borderRadius: 14, padding: 20 }}>
        {vincular ? (
          <>
            <h3 style={{ fontSize: 15, margin: '0 0 8px' }}><i className="ti ti-arrows-join" style={{ color: theme.accent, marginRight: 6 }} />Juntar num {lab} só</h3>
            <p style={{ color: theme.sub, fontSize: 12.5, margin: '0 0 12px' }}>Junta os <b style={{ color: theme.text }}>{total}</b> lançamento(s) selecionado(s){nomesDistintos > 1 ? ` (${nomesDistintos} nomes diferentes)` : ''} num {lab} só — <b>mesmo que estivessem separados antes</b>. Escolha o nome que fica (por padrão, o mais completo). Vale para todos os meses.</p>
          </>
        ) : (
          <>
            <h3 style={{ fontSize: 15, margin: '0 0 8px' }}><i className="ti ti-user-edit" style={{ color: theme.accent, marginRight: 6 }} />Corrigir {lab} em lote</h3>
            <p style={{ color: theme.sub, fontSize: 12.5, margin: '0 0 12px' }}>Aplica o nome a <b style={{ color: theme.text }}>{total}</b> lançamento(s) selecionado(s){comAcerto > 0 ? ` (${comAcerto} lançamento(s) gerado(s) — o nome fica salvo por lançamento)` : ''}. Renomeia esse {lab} em todos os meses.</p>
          </>
        )}
        <label style={{ fontSize: 12, color: theme.sub }}>Nome do {lab}{vincular ? ' que fica' : ' correto'}</label>
        <input className="input" autoFocus value={nome} onChange={e => setNome(e.target.value)} placeholder={`Nome do ${lab}`} style={{ marginBottom: 12 }} />
        {!vincular && (
          <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12.5, color: theme.sub, cursor: 'pointer', marginBottom: 16 }}>
            <input type="checkbox" checked={aprender} onChange={e => setAprender(e.target.checked)} /> Aprender — não pedir revisão desse {lab} nos próximos meses
          </label>
        )}
        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: vincular ? 4 : 0 }}>
          <button className="btn btn-ghost" onClick={onClose}>Cancelar</button>
          <button className="btn" disabled={!nome.trim() || !total || busy} onClick={async () => { setBusy(true); await onAplicar(lines, nome, aprender) }}><i className={`ti ${vincular ? 'ti-arrows-join' : 'ti-check'}`} /> {vincular ? 'Juntar' : 'Aplicar'}</button>
        </div>
      </div>
    </div>
  )
}

// Reclassificar VÁRIOS lançamentos de uma vez: escolhe a conta de destino de cada um — ou
// define UMA conta e aplica a todos. Ao confirmar, cada lançamento vira uma correção que
// move o valor desta conta para a de destino (aparece no Contabilizar e some do em aberto).
function ModalReclassLote({ lines, conta, plano, onClose, onAplicar }) {
  const [contas, setContas] = useState({})   // { [razao_id]: contaDestino }
  const [todas, setTodas] = useState('')      // conta única p/ aplicar a todos
  const [busy, setBusy] = useState(false)
  const setLinha = (id, v) => setContas(c => ({ ...c, [id]: v }))
  const aplicarTodas = () => { if (!String(todas).trim()) return; const m = {}; for (const l of lines) m[l.id] = todas; setContas(m) }
  const preenchidas = lines.filter(l => String(contas[l.id] || '').trim() && String(contas[l.id]).trim() !== String(conta.conta)).length
  return (
    <div onClick={onClose} style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.55)', display: 'grid', placeItems: 'center', padding: 20, zIndex: 95 }}>
      <div onClick={e => e.stopPropagation()} style={{ width: 'min(720px,96vw)', maxHeight: '88vh', display: 'flex', flexDirection: 'column', background: theme.card, border: `0.5px solid ${theme.cb}`, borderRadius: 14, padding: 20 }}>
        <h3 style={{ fontSize: 15, margin: '0 0 6px' }}><i className="ti ti-arrows-exchange" style={{ color: theme.accent, marginRight: 6 }} />Reclassificar {lines.length} lançamento(s) em lote</h3>
        <p style={{ color: theme.sub, fontSize: 12.5, margin: '0 0 12px' }}>Origem: <b style={{ color: theme.text }}>{conta.conta} · {conta.nome}</b>. Escolha a conta de destino de <b>cada</b> lançamento — ou defina <b>uma conta</b> e aplique a todos.</p>
        <div style={{ display: 'flex', gap: 8, alignItems: 'flex-end', flexWrap: 'wrap', background: theme.input, border: `1px solid ${theme.border}`, borderRadius: 10, padding: 12, marginBottom: 12 }}>
          <div style={{ flex: 1, minWidth: 220 }}>
            <label style={{ fontSize: 12, color: theme.sub }}>Mesma conta para todos (F4)</label>
            <CampoConta value={todas} onChange={setTodas} plano={plano} />
          </div>
          <button className="btn btn-ghost" style={{ fontSize: 12.5 }} disabled={!String(todas).trim()} onClick={aplicarTodas}><i className="ti ti-arrow-down" /> Aplicar a todos</button>
        </div>
        <div style={{ overflow: 'auto', flex: 1, border: `1px solid ${theme.border}`, borderRadius: 10 }}>
          <table style={{ width: '100%', borderCollapse: 'collapse', minWidth: 560 }}>
            <thead><tr style={{ background: theme.input, position: 'sticky', top: 0 }}>
              <th style={{ ...th, fontSize: 10.5 }}>Data</th><th style={{ ...th, fontSize: 10.5 }}>Histórico</th><th style={{ ...tdR, ...th, fontSize: 10.5, textAlign: 'right' }}>Valor</th><th style={{ ...th, fontSize: 10.5, minWidth: 200 }}>Conta destino</th>
            </tr></thead>
            <tbody>
              {lines.map(l => {
                const ehDeb = Number(l.debito) > 0
                const valor = Number(l.debito) || Number(l.credito) || 0
                return (
                  <tr key={l.id} style={{ borderTop: `1px solid ${theme.border}` }}>
                    <td style={{ ...td, fontSize: 11, color: theme.sub, whiteSpace: 'nowrap' }}>{fmtDataBR(l.data) || '—'}</td>
                    <td style={{ ...td, fontSize: 11, fontFamily: 'monospace', maxWidth: 260, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={l.historico}>{l.historico || '—'}</td>
                    <td style={{ ...tdR, fontSize: 11.5, color: ehDeb ? theme.green : theme.red, whiteSpace: 'nowrap' }}>{money(valor)} {ehDeb ? 'D' : 'C'}</td>
                    <td style={{ ...td, minWidth: 200 }}><CampoConta value={contas[l.id] || ''} onChange={v => setLinha(l.id, v)} plano={plano} /></td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, marginTop: 14, flexWrap: 'wrap' }}>
          <span style={{ fontSize: 12, color: theme.sub }}><b style={{ color: theme.text }}>{preenchidas}</b> de {lines.length} com conta de destino</span>
          <div style={{ display: 'flex', gap: 8 }}>
            <button className="btn btn-ghost" onClick={onClose}>Cancelar</button>
            <button className="btn" disabled={!preenchidas || busy} onClick={async () => { setBusy(true); await onAplicar(contas) }}><i className="ti ti-check" /> Reclassificar {preenchidas}</button>
          </div>
        </div>
      </div>
    </div>
  )
}

function ModalLancamento({ lanc, conta, lab, plano, natCredito, residuo = 0, onClose, onRegistrar, onDesvincular }) {
  const [tipo, setTipo] = useState(null) // 'Justificativa' | 'Correção'
  const [txt, setTxt] = useState('')
  const valorLan = Number(lanc.debito) || Number(lanc.credito) || 0
  const valor = Number(lanc.debito) ? `D ${money(lanc.debito)}` : Number(lanc.credito) ? `C ${money(lanc.credito)}` : ''
  // Sugestão de partida de acerto: a conta sendo conciliada entra como estorno do lado oposto ao original.
  const ehDeb = Number(lanc.debito) > 0
  const [form, setForm] = useState({
    data: lanc.data || '', valor: valorLan,
    conta_debito: ehDeb ? '' : conta.conta,
    conta_credito: ehDeb ? conta.conta : '',
    historico: contaComNF(conta.nome)
      ? `Reclassificação · NF ${lanc.leitura.nf || '—'} · ${conta.nome}`
      : `Reclassificação · ${conta.nome}`,
  })
  // Ajuste de leitura (ajuda o sistema a cruzar): nome do cliente/fornecedor, NF e histórico.
  const [ajuste, setAjuste] = useState({ entidade: lanc.leitura.entidade || '', nf: lanc.leitura.nf || '', historico: lanc.historico || '' })
  const set = k => e => setForm(f => ({ ...f, [k]: e.target.value }))
  const setAj = k => e => setAjuste(a => ({ ...a, [k]: e.target.value }))
  // REGRA de identificação: "todo lançamento cujo histórico CONTÉM <trecho> é este {lab}".
  // Prefixa o trecho com a palavra mais distintiva do histórico (>=4 letras) — o usuário ajusta.
  const [padraoTexto, setPadraoTexto] = useState(() => {
    const toks = String(lanc.historico || '').toUpperCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^A-Z0-9 ]/g, ' ').split(/\s+/).filter(w => w.length >= 4)
    return toks.slice().sort((a, b) => b.length - a.length)[0] || ''
  })

  // Reclassificar para DESPESA (classif 4) → pergunta dedutível/indedutível (LALUR). A conta
  // de destino é o lado da partida que NÃO é a conta conciliada. Sem NF, sugere indedutível.
  const ehDesp = cod => String((plano || []).find(p => String(p.cod) === String(cod))?.classif || '').replace(/\D/g, '')[0] === '4'
  const destinoConta = String(form.conta_debito) === String(conta.conta) ? form.conta_credito : (String(form.conta_credito) === String(conta.conta) ? form.conta_debito : '')
  const destinoEhDespesa = ehDesp(destinoConta)
  const [dedutDest, setDedutDest] = useState('')
  useEffect(() => {
    if (destinoEhDespesa) setDedutDest(d => d || (lanc.leitura?.nf ? 'Dedutível' : 'Indedutível'))
    else setDedutDest('')
  }, [destinoEhDespesa]) // eslint-disable-line react-hooks/exhaustive-deps

  // Diferença da NF tratada como Desconto financeiro ou Juros — pré-preenche a partida de acerto.
  const baixa = s => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '')
  const achaConta = re => (plano || []).find(p => re.test(baixa(p.nome)))?.cod || ''
  const temResiduo = Math.abs(Number(residuo) || 0) >= 0.005
  function tratarDiferenca(kind) {
    const v = Math.abs(Number(residuo) || 0)
    const contraConta = kind === 'juros' ? achaConta(/juros|encargo|multa/) : achaConta(/desconto/)
    // resíduo > 0: a conta (cliente/fornecedor) ainda está devedora → credita a conta para zerar.
    const creditaConta = residuo > 0
    setForm(f => ({
      ...f, valor: v,
      conta_credito: creditaConta ? conta.conta : contraConta,
      conta_debito: creditaConta ? contraConta : conta.conta,
      historico: `${kind === 'juros' ? 'Juros' : 'Desconto financeiro'} · NF ${lanc.leitura.nf || '—'} · ${conta.nome}`,
    }))
    setTipo('Correção')
  }

  // Estorno do lançamento clicado: inverte a partida (D↔C, mesmo valor). O lado
  // que era a conta conciliada troca; a contrapartida vem do razão (quando houver).
  function estornarLanc() {
    const contra = String(lanc.contrapartida || '').trim()
    const contraOk = contra && !/^0+([.,]0+)?$/.test(contra.replace(/\./g, ''))
    setForm(f => ({
      ...f,
      valor: valorLan,
      // original tocou a conta no lado 'ehDeb' → estorno inverte esse lado.
      conta_debito: ehDeb ? (contraOk ? contra : '') : conta.conta,
      conta_credito: ehDeb ? conta.conta : (contraOk ? contra : ''),
      // Histórico = "ESTORNO REF." + histórico do lançamento original.
      historico: (lanc.historico || '').trim() ? `ESTORNO REF. ${lanc.historico.trim()}` : `ESTORNO REF. ${conta.nome}`,
    }))
    setTipo('Correção')
  }

  const ajusteMudou = ajuste.entidade.trim() !== (lanc.leitura.entidade || '') || ajuste.nf.trim() !== (lanc.leitura.nf || '') || ajuste.historico.trim() !== (lanc.historico || '')
  const partidaOk = form.conta_debito && form.conta_credito && Number(form.valor) > 0
  const podeRegistrar = tipo === 'Justificativa' ? txt.trim() : tipo === 'Nome' ? ajuste.entidade.trim() : (ajusteMudou || partidaOk || txt.trim())

  // Trava anti-duplo-clique: enquanto grava, o botão fica desabilitado e uma 2ª chamada é
  // ignorada. Sem isso, clicar várias vezes (ou clicar de novo achando que travou) inseria o
  // MESMO estorno/correção repetidas vezes (ex.: 11 lançamentos idênticos de R$ 99,60).
  const [salvando, setSalvando] = useState(false)
  async function registrar() {
    if (salvando) return
    setSalvando(true)
    try {
      if (tipo === 'Justificativa') { await onRegistrar('Justificativa', { detalhe: txt.trim() }); return }
      if (tipo === 'Nome') {
        const modo = modoRegraIdent(lanc.historico || '', padraoTexto, ajuste.entidade)
        // IDENTIFICAÇÃO ≠ correção: só informa o NOME e aprende a regra. NÃO trava o lançamento
        // ("já tratado") — dá para reidentificar quantas vezes quiser, igual ao "Alterar NF".
        await onRegistrar('Identificação', {
          detalhe: `Identificação de ${lab}` + (padraoTexto.trim() ? ` — regra "${modo === 'apos' ? 'após' : 'contém'} ${padraoTexto.trim()}"` : ''),
          ajuste: { entidade: ajuste.entidade.trim(), nf: ajuste.nf.trim(), historico: ajuste.historico.trim() },
          regra: (padraoTexto.trim() && ajuste.entidade.trim()) ? { padrao: padraoTexto.trim(), nome: ajuste.entidade.trim(), modo } : null,
        })
        return
      }
      // Ajuste de leitura puro (mudou NF/nome/histórico, sem partida): resolve-se aqui na
      // Conciliação e NÃO vira sugestão de lançamento — só entra no relatório de correções.
      // Por isso o detalhe começa sempre com "Ajuste de leitura" (marcador estável).
      const soAjuste = ajusteMudou && !partidaOk
      await onRegistrar('Correção', {
        detalhe: soAjuste
          ? 'Ajuste de leitura' + (txt.trim() ? ` — ${txt.trim()}` : '')
          : (txt.trim() || form.historico),
        ajuste: ajusteMudou ? { entidade: ajuste.entidade.trim(), nf: ajuste.nf.trim(), historico: ajuste.historico.trim() } : null,
        lancamento: partidaOk ? form : null,
        dedut: (partidaOk && destinoEhDespesa) ? { conta: String(destinoConta), valor: Number(form.valor) || 0, tipo: dedutDest } : null,
      })
    } finally { setSalvando(false) }
  }

  return (
    <div onClick={onClose} style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.55)', display: 'grid', placeItems: 'center', padding: 20, zIndex: 60 }}>
      <div onClick={e => e.stopPropagation()} style={{ width: 'min(560px,96vw)', maxHeight: '90vh', overflow: 'auto', background: theme.card, border: `0.5px solid ${theme.cb}`, borderRadius: 16, padding: 24 }}>
        <h2 style={{ fontSize: 17, marginBottom: 4 }}>{tipo === 'Nome' ? `Identificar ${lab}` : tipo === 'NF' ? 'Alterar nota fiscal' : tipo || 'Tratar lançamento'}</h2>
        <div style={{ background: theme.input, borderRadius: 10, padding: '10px 12px', margin: '8px 0 14px', fontSize: 12.5 }}>
          <span style={{ color: theme.sub }}>{fmtDataBR(lanc.data) || '—'} · NF {lanc.leitura.nf || '—'} · {valor}</span>
          <div style={{ color: theme.sub, fontFamily: 'monospace', fontSize: 11, marginTop: 4 }}>{lanc.historico}</div>
        </div>

        {!tipo ? (
          <>
            {temResiduo && (
              <div style={{ background: 'rgba(245,166,35,0.10)', border: `1px solid ${theme.yellow}`, borderRadius: 10, padding: '10px 12px', marginBottom: 14 }}>
                <p style={{ fontSize: 12.5, color: theme.text, margin: '0 0 8px' }}><b>Diferença na NF: {money(Math.abs(residuo))}</b> — a NF casa, mas o valor não fecha. Tratar a diferença como:</p>
                <div style={{ display: 'flex', gap: 8 }}>
                  <button className="btn btn-ghost" style={{ flex: 1, fontSize: 13 }} onClick={() => tratarDiferenca('desconto')}><i className="ti ti-discount" /> Desconto financeiro</button>
                  <button className="btn btn-ghost" style={{ flex: 1, fontSize: 13 }} onClick={() => tratarDiferenca('juros')}><i className="ti ti-percentage" /> Juros / encargos</button>
                </div>
              </div>
            )}
            <p style={{ color: theme.sub, fontSize: 12.5, marginBottom: 12 }}>O que você quer fazer com este lançamento?</p>
            <div style={{ display: 'flex', gap: 10 }}>
              <button className="btn btn-ghost" style={{ flex: 1 }} onClick={() => setTipo('Justificativa')}><i className="ti ti-flag" /> Justificar</button>
              <button className="btn" style={{ flex: 1 }} onClick={() => setTipo('Correção')}><i className="ti ti-pencil-bolt" /> Corrigir</button>
            </div>
            <button className="btn btn-ghost" style={{ width: '100%', marginTop: 10, fontSize: 13 }} onClick={() => setTipo('NF')}><i className="ti ti-receipt" /> Alterar nota fiscal (só a NF — não mexe no lançamento)</button>
            <button className="btn btn-ghost" style={{ width: '100%', marginTop: 10, fontSize: 13 }} onClick={() => setTipo('Nome')}><i className="ti ti-user-check" /> Identificar {lab} (só o nome — não mexe no lançamento)</button>
            <button className="btn btn-ghost" style={{ width: '100%', marginTop: 10, fontSize: 13 }} onClick={estornarLanc}><i className="ti ti-arrow-back-up" /> Estornar este lançamento (partida inversa)</button>
          </>
        ) : tipo === 'Justificativa' ? (
          <>
            <p style={{ color: theme.sub, fontSize: 12.5, marginBottom: 10 }}>Fica registrada na auditoria com seu usuário e a data.</p>
            <textarea className="input" rows={3} value={txt} onChange={e => setTxt(e.target.value)} autoFocus placeholder="Por que este lançamento está assim (variação esperada, etc.)…" />
          </>
        ) : tipo === 'NF' ? (
          <>
            <p style={{ color: theme.sub, fontSize: 12.5, marginBottom: 10 }}><i className="ti ti-receipt" style={{ color: theme.accent, marginRight: 6 }} /><b style={{ color: theme.text }}>Alterar nota fiscal</b> — só informa/corrige o <b>número da NF</b> desta linha. <b>Não</b> cria lançamento e <b>não</b> mexe no débito/crédito. Fica salvo e é reaplicado (ajuste de leitura).</p>
            <div style={{ maxWidth: 260 }}><label>Número da NF</label><input className="input" value={ajuste.nf} onChange={setAj('nf')} autoFocus placeholder="Nº da nota fiscal" /></div>
            <div style={{ marginTop: 12 }}><label>Observação na auditoria (opcional)</label><input className="input" value={txt} onChange={e => setTxt(e.target.value)} placeholder="Ex.: NF não veio no razão — informada à mão" /></div>
          </>
        ) : tipo === 'Nome' ? (
          <>
            <p style={{ color: theme.sub, fontSize: 12.5, marginBottom: 10 }}><i className="ti ti-user-check" style={{ color: theme.accent, marginRight: 6 }} /><b style={{ color: theme.text }}>Identificar {lab}</b> — informa o <b>nome</b> desta linha. <b>Não</b> cria lançamento e <b>não</b> mexe no débito/crédito. Com o <b>trecho</b> abaixo, o sistema <b>identifica sozinho os parecidos</b> (todo lançamento cujo histórico contém esse trecho) — agora e nos próximos meses.</p>
            <div style={{ marginBottom: 12 }}><label>Nome do {lab}</label><input className="input" value={ajuste.entidade} onChange={setAj('entidade')} autoFocus placeholder={`Nome do ${lab}`} /></div>
            <div><label>Regra — trecho do histórico que identifica:</label><input className="input" value={padraoTexto} onChange={e => setPadraoTexto(e.target.value)} placeholder="Ex.: DELL, OPENAI, OBTIDOS…" /></div>
            {padraoTexto.trim() && ajuste.entidade.trim() && (() => {
              const modo = modoRegraIdent(lanc.historico || '', padraoTexto, ajuste.entidade)
              return <p style={{ fontSize: 11.5, margin: '6px 2px 0', color: theme.accent }}>{modo === 'apos'
                ? <>✓ O nome vem <b>depois de "{padraoTexto.trim()}"</b> — vou ler o {lab} <b>de cada linha parecida</b> (cada uma traz o seu, não repito este nome).</>
                : <>Toda linha cujo histórico <b>contém "{padraoTexto.trim()}"</b> vira <b>{ajuste.entidade.trim()}</b>.</>}</p>
            })()}
            <p style={{ color: theme.sub, fontSize: 11.5, margin: '6px 2px 0' }}>Se o fornecedor <b>vem depois</b> de um texto fixo (ex.: “DESCONTOS <b>OBTIDOS</b> …”), ponha esse texto no trecho — o sistema lê o nome que vem depois em cada linha. Para <b>só esta linha</b>, apague o trecho.</p>
          </>
        ) : (
          <>
            <p style={{ color: theme.sub, fontSize: 12.5, marginBottom: 10 }}><i className="ti ti-wand" style={{ color: theme.accent, marginRight: 6 }} /><b style={{ color: theme.text }}>Ajustar leitura</b> — arrume o que ajuda o sistema a cruzar (nome, NF, histórico). Fica salvo e é reaplicado.</p>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12, marginBottom: 8 }}>
              <div style={{ gridColumn: '1 / -1' }}><label>Nome do {lab}</label><input className="input" value={ajuste.entidade} onChange={setAj('entidade')} placeholder={`Nome correto do ${lab}`} /></div>
              <div><label>Número da NF</label><input className="input" value={ajuste.nf} onChange={setAj('nf')} placeholder="Nº da nota" /></div>
              <div />
              <div style={{ gridColumn: '1 / -1' }}><label>Histórico</label><textarea className="input" rows={2} value={ajuste.historico} onChange={setAj('historico')} /></div>
            </div>
            {(ajuste.entidade || lanc.leitura?.entidade) && onDesvincular && (
              <button className="btn btn-ghost" style={{ fontSize: 12, color: theme.yellow, borderColor: theme.yellow, marginBottom: 10 }}
                title="O sistema uniu este nome com outro parecido por engano. Desvincular mantém este separado — vale para todos os meses."
                onClick={() => onDesvincular(ajuste.entidade || lanc.leitura?.entidade)}>
                <i className="ti ti-arrows-split" /> Desvincular — este {lab} é diferente (não unir com nomes parecidos)
              </button>
            )}

            <div style={{ borderTop: `1px solid ${theme.border}`, paddingTop: 12, marginTop: 6 }}>
              <p style={{ fontSize: 12.5, color: theme.sub, margin: '0 0 8px' }}>Partida de acerto (opcional) — vai para o Contabilizar. Atalhos:</p>
              <div style={{ display: 'flex', gap: 8, marginBottom: 12, flexWrap: 'wrap' }}>
                <button className="btn btn-ghost" style={{ fontSize: 12.5 }} onClick={estornarLanc}><i className="ti ti-arrow-back-up" /> Estornar lançamento</button>
                <button className="btn btn-ghost" style={{ fontSize: 12.5 }} onClick={() => tratarDiferenca('desconto')}><i className="ti ti-discount" /> Desconto financeiro</button>
                <button className="btn btn-ghost" style={{ fontSize: 12.5 }} onClick={() => tratarDiferenca('juros')}><i className="ti ti-percentage" /> Juros / encargos</button>
              </div>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
                <div><label>Data</label><input className="input" type="date" value={form.data} onChange={set('data')} /></div>
                <div><label>Valor</label><input className="input" type="number" step="0.01" value={form.valor} onChange={set('valor')} /></div>
                <div><label>Conta débito</label><CampoConta value={form.conta_debito} onChange={v => setForm(f => ({ ...f, conta_debito: v }))} /></div>
                <div><label>Conta crédito</label><CampoConta value={form.conta_credito} onChange={v => setForm(f => ({ ...f, conta_credito: v }))} /></div>
                <div style={{ gridColumn: '1 / -1' }}><label>Histórico da partida</label><textarea className="input" rows={2} value={form.historico} onChange={set('historico')} /></div>
              </div>
              {destinoEhDespesa && (
                <div style={{ marginTop: 12, background: 'rgba(245,166,35,0.08)', border: '1px solid rgba(245,166,35,0.4)', borderRadius: 10, padding: '10px 14px' }}>
                  <label style={{ display: 'block', marginBottom: 6, color: theme.text }}>A conta de destino <b>{destinoConta}</b> é <b>despesa</b> — classifique para o LALUR{!lanc.leitura?.nf && <span style={{ color: theme.yellow }}> · sem nota fiscal</span>}</label>
                  <div style={{ display: 'flex', gap: 8 }}>
                    {['Dedutível', 'Indedutível'].map(op => (
                      <button key={op} type="button" className={dedutDest === op ? 'btn' : 'btn btn-ghost'}
                        style={{ fontSize: 12.5, padding: '6px 12px', flex: 1, ...(op === 'Indedutível' && dedutDest === op ? { background: theme.yellow, borderColor: theme.yellow } : {}) }}
                        onClick={() => setDedutDest(op)}>{op}</button>
                    ))}
                  </div>
                  <p style={{ color: theme.sub, fontSize: 11.5, margin: '8px 0 0' }}><b style={{ color: theme.yellow }}>Indedutível</b> entra como <b>adição</b> no LALUR. Sem nota fiscal, o padrão é indedutível.</p>
                </div>
              )}
            </div>

            <div style={{ marginTop: 12 }}><label>Observação na auditoria (opcional)</label><input className="input" value={txt} onChange={e => setTxt(e.target.value)} placeholder="O que estava errado / o que foi corrigido…" /></div>
          </>
        )}

        {tipo && (
          <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, marginTop: 18 }}>
            <button className="btn btn-ghost" onClick={() => setTipo(null)}><i className="ti ti-chevron-left" /> Voltar</button>
            <div style={{ display: 'flex', gap: 8 }}>
              <button className="btn btn-ghost" onClick={onClose}>Cancelar</button>
              <button className="btn" disabled={!podeRegistrar || salvando} onClick={registrar}>{salvando ? 'Registrando…' : 'Registrar'}</button>
            </div>
          </div>
        )}
      </div>
    </div>
  )
}

function ContaSelect({ value, onChange, plano }) {
  if (plano?.length) return (
    <select className="input" value={value} onChange={onChange}>
      <option value="">— conta —</option>
      {plano.map(p => <option key={p.cod} value={p.cod}>{p.cod} · {p.nome}</option>)}
    </select>
  )
  return <input className="input" value={value} onChange={onChange} placeholder="Código da conta" />
}

const numCell = v => { if (typeof v === 'number') return v; const s = String(v ?? '').trim(); if (/^-?[\d.]+,\d{2}$/.test(s)) return parseFloat(s.replace(/\./g, '').replace(',', '.')); const n = parseFloat(s.replace(/[^\d.-]/g, '')); return isNaN(n) ? 0 : n }

// Lê o saldo do documento suporte (Excel) de forma PREVISÍVEL, em ordem:
// 1) uma célula rotulada SALDO / TOTAL (não "anterior") → valor ao lado ou abaixo;
// 2) senão, a SOMA de uma coluna de valor (cabeçalho Valor/Saldo/Total/Em aberto…);
// 3) senão, o último número do arquivo (palpite — o comportamento antigo).
// Se o usuário destacou uma célula em AMARELO no extrato, lê o número dela (é o
// jeito mais direto de apontar o saldo). Precisa de cellStyles ao ler o arquivo.
// Etiqueta do lançamento gerado pela plataforma (linha "acerto" na conciliação).
// Antes tudo virava "estorno"; agora reflete a ORIGEM: apropriação de seguro/despesa
// não é estorno — só correção/estorno de fato leva essa etiqueta.
function tagAcertoLanc(l) {
  const o = String(l?.origem || '')
  if (o === 'seguro' || o === 'despesa') return { txt: 'apropriação', icon: 'ti-calendar-repeat', titulo: 'Apropriação gerada pela plataforma' }
  if (o === 'correcao' || o === 'estorno') return { txt: 'estorno', icon: 'ti-arrow-back-up', titulo: 'Lançamento de acerto (estorno/correção)' }
  return { txt: 'lançamento', icon: 'ti-file-plus', titulo: 'Lançamento gerado pela plataforma' }
}

function saldoCelulaAmarela(ws, XLSX) {
  if (!ws || !ws['!ref']) return null
  const range = XLSX.utils.decode_range(ws['!ref'])
  for (let r = range.s.r; r <= range.e.r; r++) {
    for (let c = range.s.c; c <= range.e.c; c++) {
      const cell = ws[XLSX.utils.encode_cell({ r, c })]
      const s = cell && cell.s
      if (!s || !s.patternType || s.patternType === 'none') continue
      const rgb = s.fgColor && s.fgColor.rgb
      if (!rgb) continue
      const hex = String(rgb).replace(/[^0-9a-fA-F]/g, '').slice(-6).padStart(6, '0')
      const R = parseInt(hex.slice(0, 2), 16), G = parseInt(hex.slice(2, 4), 16), B = parseInt(hex.slice(4, 6), 16)
      // "Amarelo" no sentido amplo: destaque quente (amarelo/tan/laranja) — o azul fica
      // bem abaixo do vermelho e do verde. Cobre desde amarelo puro (FFFF00) até o
      // amarelo-claro do Google Sheets (F9E79F). Ignora branco e cinzas.
      const quente = R > 150 && G > 130 && B < Math.min(R, G) * 0.85 && (R + G) / 2 - B > 35
      if (quente) { const n = numCell(cell.v); if (n) return n } // célula destacada em amarelo
    }
  }
  return null
}

// Se o usuário colocou um COMENTÁRIO numa célula (ex.: "saldo do extrato"), usa isso
// como sinal de onde está o saldo. Preferência: o número da PRÓPRIA célula comentada;
// se ela não for número, tenta ler um número do texto do comentário. Precisa de
// cellStyles ao ler o arquivo (o SheetJS popula cell.c com os comentários).
function saldoCelulaComentario(ws, XLSX) {
  if (!ws || !ws['!ref']) return null
  const range = XLSX.utils.decode_range(ws['!ref'])
  let doTexto = null
  for (let r = range.s.r; r <= range.e.r; r++) {
    for (let c = range.s.c; c <= range.e.c; c++) {
      const cell = ws[XLSX.utils.encode_cell({ r, c })]
      if (!cell || !cell.c || !cell.c.length) continue
      const n = numCell(cell.v)
      if (n) return n // a própria célula comentada é número → é o saldo
      // guarda um palpite pelo texto do comentário (usa só se nenhuma célula comentada for número)
      if (doTexto == null) { const t = cell.c.map(x => x && x.t).join(' '); const m = numCell(t); if (m) doTexto = m }
    }
  }
  return doTexto
}

function lerSaldoDocumento(arr, alvo) {
  const norm = s => String(s ?? '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').trim()
  // 0) O saldo do balancete (alvo) aparece no extrato? Procura o número MAIS PRÓXIMO
  //    do saldo da conta. Se bater (diferença ≤ 5 centavos), é o saldo do documento.
  if (alvo != null && Math.abs(alvo) > 0.005) {
    let best = null
    for (const row of (arr || [])) for (const cel of (row || [])) {
      const n = numCell(cel); if (!n) continue
      const d = Math.min(Math.abs(n - alvo), Math.abs(-n - alvo))
      if (best == null || d < best.d) best = { valor: Math.abs(Math.abs(n) - Math.abs(alvo)) <= 0.05 ? (alvo < 0 ? -Math.abs(n) : Math.abs(n)) : n, d }
    }
    if (best && best.d <= 0.05) return { valor: best.valor, via: 'valor do extrato que bate com o saldo da conta (≤ 5 centavos)' }
  }
  // 1) célula rotulada
  for (let i = 0; i < arr.length; i++) {
    const row = arr[i] || []
    for (let j = 0; j < row.length; j++) {
      const t = norm(row[j])
      if (!t || /anterior/.test(t) || t.length > 26) continue
      if (/\b(saldo|total|montante)\b/.test(t)) {
        for (let k = j + 1; k < row.length; k++) { const n = numCell(row[k]); if (n) return { valor: n, via: `célula "${String(row[j]).trim()}"` } }
        const ab = arr[i + 1] ? numCell(arr[i + 1][j]) : 0; if (ab) return { valor: ab, via: `célula "${String(row[j]).trim()}"` }
      }
    }
  }
  // 2) soma de uma coluna de valor
  let hi = -1, col = -1
  for (let i = 0; i < Math.min(arr.length, 15); i++) {
    const j = (arr[i] || []).findIndex(c => /valor|saldo|total|aberto|liquido|montante/i.test(String(c ?? '')))
    if (j >= 0) { hi = i; col = j; break }
  }
  if (col >= 0) {
    let soma = 0, n = 0
    for (let i = hi + 1; i < arr.length; i++) { const v = numCell(arr[i]?.[col]); if (v) { soma += v; n++ } }
    if (n) return { valor: Math.round(soma * 100) / 100, via: `soma da coluna "${String(arr[hi][col]).trim()}" (${n} linha(s))` }
  }
  // 3) fallback: último número
  let ultimo = null
  for (const row of arr) for (const cel of row) { const x = numCell(cel); if (x) ultimo = x }
  return ultimo != null ? { valor: ultimo, via: 'último número do arquivo (palpite)' } : null
}
function Mini({ label, v, cor }) {
  return <div><p style={{ color: theme.sub, fontSize: 10.5, textTransform: 'uppercase', margin: 0 }}>{label}</p><p style={{ color: cor || theme.text, fontSize: 15, fontWeight: 600, margin: '2px 0 0' }}>{v}</p></div>
}

function ImpostoCards({ conta }) {
  const [mem, setMem] = useState(null)
  const [erro, setErro] = useState('')
  const baixaAnterior = Number(conta.saldo_inicial) || 0
  const recolhido = Number(conta.debito) || 0
  // Saldo anterior vem em D−C: imposto a recolher é CRÉDITO (negativo). O recolhido é um
  // DÉBITO que ABATE esse saldo — então a diferença é saldo + recolhido (resíduo do mês
  // anterior). Antes era saldo − recolhido, que somava as duas grandezas (parecia dobrado).
  const baixaDif = baixaAnterior + recolhido
  const baixaOk = Math.abs(baixaDif) < 0.01
  const aRecolher = Number(conta.saldo_final) || 0

  async function aoEscolher(e) {
    const f = e.target.files?.[0]; if (!f) return; setErro('')
    try {
      const XLSX = await import('xlsx')
      const wb = XLSX.read(await f.arrayBuffer(), { type: 'array' })
      const arr = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { header: 1, defval: '' })
      let tot = 0
      for (const r of arr) for (const c of r) { const n = numCell(c); if (n) { tot += n; break } }
      setMem({ nome: f.name, total: tot })
    } catch (err) { setErro('Não consegui ler: ' + err.message) }
  }

  const memDif = mem ? mem.total - aRecolher : 0
  const memOk = mem && Math.abs(memDif) < 0.01

  return (
    <div style={{ display: 'grid', gap: 12, marginBottom: 16 }}>
      <div style={{ background: theme.card, border: `1px solid ${baixaOk ? 'rgba(48,164,108,0.4)' : 'rgba(229,72,77,0.4)'}`, borderRadius: 12, padding: 16 }}>
        <p style={{ fontSize: 14, fontWeight: 600, margin: '0 0 10px' }}>Baixa do imposto do mês anterior</p>
        <div style={{ display: 'flex', gap: 28, flexWrap: 'wrap' }}>
          <Mini label="Saldo anterior (a recolher)" v={money(baixaAnterior)} />
          <Mini label="Recolhido no mês (débito)" v={money(recolhido)} />
          <Mini label="Diferença" v={money(baixaDif)} cor={baixaOk ? theme.green : theme.red} />
        </div>
        <p style={{ fontSize: 12.5, color: baixaOk ? theme.green : theme.red, margin: '10px 0 0' }}>
          <i className={`ti ${baixaOk ? 'ti-circle-check' : 'ti-alert-triangle'}`} /> {baixaOk ? 'Baixa conferida — o imposto do mês anterior foi recolhido e zerou.' : 'Divergência na baixa — justifique ou corrija (gera D imposto / C banco).'}
        </p>
      </div>

      <div style={{ background: theme.card, border: `0.5px solid ${theme.cb}`, borderRadius: 12, padding: 16 }}>
        <p style={{ fontSize: 14, fontWeight: 600, margin: '0 0 6px' }}>Memória de cálculo</p>
        <p style={{ color: theme.sub, fontSize: 12.5, margin: '0 0 10px' }}>Importe a memória e compare com o balancete (imposto a recolher: {money(aRecolher)}).</p>
        <input type="file" accept=".xlsx,.xls,.csv" onChange={aoEscolher} style={{ fontSize: 13, color: theme.sub }} />
        {erro && <p style={{ color: theme.red, fontSize: 12.5, marginTop: 8 }}>{erro}</p>}
        {mem && (
          <div style={{ marginTop: 12 }}>
            <p style={{ color: theme.sub, fontSize: 12, margin: '0 0 8px' }}><i className="ti ti-file-spreadsheet" /> {mem.nome}</p>
            <div style={{ display: 'flex', gap: 28, flexWrap: 'wrap' }}>
              <Mini label="Memória" v={money(mem.total)} />
              <Mini label="Balancete" v={money(aRecolher)} />
              <Mini label="Diferença" v={money(memDif)} cor={memOk ? theme.green : theme.yellow} />
            </div>
            {memOk
              ? <p style={{ color: theme.green, fontSize: 12.5, margin: '10px 0 0' }}><i className="ti ti-circle-check" /> Memória bate com o balancete.</p>
              : <p style={{ color: theme.yellow, fontSize: 12.5, margin: '10px 0 0' }}><i className="ti ti-alert-triangle" /> Divergência: houve recolhimento no mês? houve PER/DCOMP? Justifique ou corrija acima.</p>}
          </div>
        )}
      </div>
    </div>
  )
}

const th ={ textAlign: 'left', padding: '11px 14px', fontSize: 11, color: theme.sub, textTransform: 'uppercase', letterSpacing: .3, whiteSpace: 'nowrap' }
const thR = { ...th, textAlign: 'right' }
const td = { padding: '11px 14px', fontSize: 12.5, color: theme.text, verticalAlign: 'top' }
const tdR = { ...td, textAlign: 'right', whiteSpace: 'nowrap' }

function Dot({ c }) { return <span style={{ display: 'inline-block', width: 11, height: 11, borderRadius: '50%', background: c }} /> }
function Tile({ label, v, cor, onClick, hint }) {
  return (
    <div onClick={onClick} title={onClick ? (hint || 'Ver composição') : undefined}
      style={{ background: theme.input, borderRadius: 10, padding: 14, cursor: onClick ? 'pointer' : 'default', border: `1px solid ${onClick ? theme.cb : 'transparent'}` }}>
      <p style={{ color: theme.sub, fontSize: 10.5, textTransform: 'uppercase', letterSpacing: .4, margin: 0, display: 'flex', alignItems: 'center', gap: 5 }}>
        {label}{onClick && <i className="ti ti-eye" style={{ fontSize: 12, color: theme.accent }} />}
      </p>
      <p style={{ color: cor || theme.text, fontSize: 15, fontWeight: 600, margin: '4px 0 0' }}>{v}</p>
    </div>
  )
}
function Wrapper({ children, nome, comp }) {
  return (
    <div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 4 }}>
        <h1 style={{ fontSize: 22, fontWeight: 500, margin: 0 }}>Conciliação de Contas</h1>
        <InfoTela titulo="Conciliação de Contas">Fecha banco, clientes/fornecedores e impostos: casa cada lançamento com seu documento e aponta o que diverge. Justifique ou corrija — a correção vira <b>lançamento</b> (razão vivo) e reflete em todo o sistema.</InfoTela>
      </div>
      <p style={{ color: theme.sub, fontSize: 13, marginBottom: 16 }}>
        {nome ? <>Estrutura de balancete (Ativo e Passivo) com contas sintéticas e analíticas. <b style={{ color: theme.text }}>{nome}</b> · {comp}. Clique numa conta analítica para ver a composição.</> : 'Estrutura de balancete (Ativo e Passivo).'}
      </p>
      {children}
    </div>
  )
}
function Aviso({ texto, icon = 'ti-building' }) {
  return (
    <div style={{ background: theme.card, border: `0.5px solid ${theme.cb}`, borderRadius: 12, padding: '28px 24px', display: 'flex', alignItems: 'center', gap: 14, maxWidth: 580 }}>
      <i className={`ti ${icon}`} style={{ fontSize: 24, color: theme.accent }} />
      <p style={{ fontSize: 14, color: theme.text }}>{texto}</p>
    </div>
  )
}
