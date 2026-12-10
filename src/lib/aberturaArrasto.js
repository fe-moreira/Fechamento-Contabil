import { supabase } from './supabase'
import { extrairNfHistorico } from './lerNota'
import { lerTudo } from './lerTudo'
import { descartarBaixadasManuais } from './arrastoManual'
import { GENERICAS } from './genericas'

// Arrasto da COMPOSIÇÃO de saldo: computa os títulos/lançamentos ainda EM ABERTO de uma
// conta (cliente/fornecedor) ao FIM de uma competência, para virarem a composição de
// abertura ("saldo anterior") do mês seguinte. O casamento é por NF + entidade — a mesma
// regra da Conciliação. Os helpers abaixo são cópia fiel dos da tela Conciliacao.jsx:
// se aquela regra mudar, atualize aqui também (fonte compartilhada intencionalmente
// isolada para não arriscar a tela de conciliação, que já funciona).

const RUIDO = /\b(VENDA|VENDAS|COMPRA|COMPRAS|PAGTO|PAGAMENTO|RECEBIMENTO|RECEBTO|REF|REFERENTE|NOTA|FISCAL|DUPLICATA|DUPL|BOLETO|TITULO|TÍTULO|VLR|VALOR|PARCELA|PARC|CONF|S\/|A|DE|DA|DO|DOS|DAS|E|NO|NA|EM)\b/ig
const tiraSufixo = e => e.replace(/\s+(S[./]?\s?A\.?|LTDA\.?|EIRELI|EPP|ME)\b.*$/i, '').replace(/\s+/g, ' ').trim()

const normNome = s => String(s || '').toUpperCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^A-Z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim()
export function tokensNome(nome) {
  const todos = normNome(nome).split(' ').filter(Boolean)
  const dist = todos.filter(t => t.length >= 3 && !GENERICAS.has(t))
  if (dist.length) return dist
  const naoGen = todos.filter(t => !GENERICAS.has(t)) // iniciais "C K", "A S" — melhor que todos com genéricas
  return naoGen.length ? naoGen : todos
}
export function mesmoCliente(a, b) {
  const inter = a.filter(t => b.includes(t))
  if (!inter.length) return false
  const menor = Math.min(a.length, b.length)
  // Conjuntos idênticos → mesmo cliente. Subconjunto com UM só token distintivo só casa se
  // esse token for FORTE (>=5) — senão "NOVA" uniria "NOVA CONTABILIDADE" e "NOVA ALIANCA".
  if (a.length === b.length && inter.length === menor) return true
  if (menor === 1) return inter.length === 1 && inter[0].length >= 5
  if (inter.length === menor) return true
  return inter.length / menor >= 0.6 && inter.some(t => t.length >= 4)
}

function lerHistorico(h) {
  const s = String(h || '').trim()
  // NF pela regra ÚNICA (ignora competência "07/2026", CNPJ/CPF e ACUM.). `nfm` só recorta o
  // marcador do nome abaixo.
  const nfm = s.match(/\bNF\.?\s*(?:N[ºo°.]*\s*)?(\d{1,9})/i) || s.match(/\bNOTA\s*(?:FISCAL)?\s*N?[ºo°.]*\s*(\d{1,9})/i) || s.match(/\bN[ºo°]\.?\s*(\d{1,9})/i)
  const nf = extrairNfHistorico(s)
  const corpo = s.split(/\s(?:CF\b|NF\b|NOTA\s+FISCAL|RPS\b)/i)[0].trim()
  let entidade = '', ident = false
  const mRec = corpo.match(/\b(?:RECEBIMENTO|RECEBTO|RCTO|PAGAMENTO|PAGTO)\.?\s+(?:A\s+|DE\s+|AO\s+)?(.+)$/i)
  // Fiscal integrado (SAÍDAS/serviços): cliente vem DEPOIS do "ACUM. N —" (qualquer traço).
  const mAcum = corpo.match(/\bACUM(?:ULADOR)?\.?\s*\d+[\s|\-–—−]+(.+)$/i)
  // "VALOR REF. <TIPO DE CONTA> NF <num> <CLIENTE>": quando o texto ANTES da NF é só o TIPO DE
  // CONTA (adiantamento de cliente/fornecedor, duplicatas, clientes/fornecedores), o CLIENTE real
  // vem DEPOIS do número da nota. Sem isto, "ADIANTAMENTO DE CLIENTES" (o tipo) virava o nome e
  // escondia o cliente (ex.: "… ADIANTAMENTO DE CLIENTES NF 003477 TOPLIFE TAQUARAL" → TOPLIFE …).
  const corpoSoTipoConta = /^(?:VALOR\s+REF(?:ERENTE)?\.?\s*(?:A\s+)?)?(?:ADIANTAMENTOS?\s+(?:DE\s+|A\s+|AO\s+|AOS\s+)?(?:FORNECEDOR(?:ES)?|CLIENTE(?:S)?)|DUPLICATAS?(?:\s+A\s+(?:PAGAR|RECEBER))?|CLIENTE(?:S)?|FORNECEDOR(?:ES)?)\s*$/i.test(corpo)
  const mPosNf = s.match(/\bNF\.?\s*(?:N[ºo°.]*\s*)?\d{1,9}[\s.\-–—]+(.+)$/i)
  const posNfNome = mPosNf ? mPosNf[1].trim() : ''
  const posNfOk = posNfNome.replace(/[^A-Za-zÀ-ÿ]/g, '').length >= 3 && !/^(?:RECLASSIFICA|ESTORNO|JUROS|MULTA|DESCONTO|TRANSFER|APLICA|RESGATE|BAIXA|ENCERRAMENTO|APURA)/i.test(posNfNome)
  // Sem NOME antes da NF: o Conta Azul manda o cliente DEPOIS do número ("VALOR REF. NF NF 339 -
  // UNIDAS LOCADORA S.A."); como o corpo é cortado no primeiro " NF", sobra só "VALOR REF." (sem
  // nome). Nesse caso o cliente real vem no mPosNf, igual ao caso de "tipo de conta".
  const semNomeAntesNf = corpo.replace(/^\s*VALOR\s+REF(?:ERENTE)?\.?\s*(?:A\s+)?/i, '').replace(/[^A-Za-zÀ-ÿ]/g, ' ').trim().length < 3
  if ((corpoSoTipoConta || semNomeAntesNf) && posNfOk) {
    entidade = tiraSufixo(posNfNome); ident = true
  } else if (mRec) {
    entidade = tiraSufixo(mRec[1].trim()); ident = true
  } else if (mAcum && mAcum[1].trim().length >= 3) {
    entidade = tiraSufixo(mAcum[1].trim()); ident = true
  } else if (/\s[-–—−]\s/.test(corpo)) {
    const segs = corpo.split(/\s[-–—−]\s/).map(x => x.trim()).filter(Boolean)
    entidade = tiraSufixo(segs[segs.length - 1]); ident = true
  } else if (corpo.includes('|')) {
    // Domínio às vezes separa a natureza do cliente com "|" (ex.: "VALOR REF.| INCORPORADORA MF
    // URBAN ESMERALDAS SPE LTDA"). O cliente é o que vem DEPOIS do último "|".
    const seg = corpo.split('|').map(x => x.trim()).filter(Boolean).pop() || ''
    if (seg.length >= 3) { entidade = tiraSufixo(seg); ident = true }
  } else if (/^\s*VALOR\s+REF(?:ERENTE)?\b/i.test(corpo)) {
    // "VALOR REF. <cliente>" (sem traço/pipe) — o cliente vem logo depois do "VALOR REF(ERENTE)?".
    // Só NÃO identifica quando o que vem é uma OPERAÇÃO pura, sem nome (reclassificação, estorno,
    // juros/multa/desconto, transferência). Prefixos de imposto/pagamento colados ("PGTO. ISS …",
    // "ADIANTAMENTO DE CLIENTES …") são limpos depois pelo limparNomeEntidade.
    const seg = corpo.replace(/^\s*VALOR\s+REF(?:ERENTE)?\.?\s*(?:A\s+)?/i, '').trim()
    if (seg.length >= 3 && !/^(?:RECLASSIFICA|ESTORNO|JUROS|MULTA|DESCONTO|TRANSFER|APLICA|RESGATE|BAIXA|ENCERRAMENTO|APURA)/i.test(seg)) {
      entidade = tiraSufixo(seg); ident = true
    }
  }
  if (!entidade || entidade.length < 3) {
    entidade = s.replace(nfm ? nfm[0] : '', ' ').replace(/\b\d+\b/g, ' ').replace(RUIDO, ' ').replace(/[.\-/]+/g, ' ').replace(/\s+/g, ' ').trim()
    ident = false
  }
  let conf = 'baixa'
  if (ident && entidade.length >= 4 && nf) conf = 'alta'
  else if (ident && entidade.length >= 4) conf = 'media'
  return { nf, entidade: entidade || '', ident, conf }
}

export function lerHistoricoLanc(h) { return lerHistorico(h) }
export function aplicarAjuste(l, aj) {
  const historico = l.historico // NUNCA muda o histórico (regra do usuário): o texto do
  // lançamento se mantém; ajustes só trazem NF/entidade. `aj.historico` está descontinuado.
  let leitura = lerHistorico(historico)
  if (aj) {
    if (aj.nf) leitura = { ...leitura, nf: String(aj.nf).trim() }
    if (aj.entidade) leitura = { ...leitura, entidade: String(aj.entidade).trim(), ident: true }
    const ent = (leitura.entidade || '')
    leitura = { ...leitura, ajustado: true, conf: (leitura.ident && ent.length >= 4 && leitura.nf) ? 'alta' : (leitura.ident && ent.length >= 4) ? 'media' : leitura.conf }
  }
  return { ...l, historico, leitura }
}

const baixaTxt = s => String(s ?? '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '')
export function ehPorEntidade(nome) {
  const n = baixaTxt(nome)
  return /client|fornecedor|duplicat|adiantament|contas? a pagar|a receber/.test(n)
}

export const nfKey = nf => String(nf ?? '').replace(/\D/g, '').replace(/^0+/, '')
function baixadosPorNF(lancs) {
  const porNF = {}
  for (const l of lancs) { const nf = nfKey(l.leitura?.nf); if (nf) (porNF[nf] = porNF[nf] || []).push(l) }
  const baixados = new Set()
  for (const nf in porNF) {
    const grp = porNF[nf]
    const temD = grp.some(l => Number(l.debito) > 0.005)
    const temC = grp.some(l => Number(l.credito) > 0.005)
    if (!temD || !temC) continue
    if (Math.abs(grp.reduce((s, l) => s + (Number(l.debito) || 0) - (Number(l.credito) || 0), 0)) >= 0.005) continue
    const nomes = [...new Set(grp.map(l => (l.leitura?.ident && l.leitura.entidade) ? l.leitura.entidade : null).filter(Boolean))]
    let mesmoCli = true
    for (let i = 1; i < nomes.length; i++) if (!mesmoCliente(tokensNome(nomes[0]), tokensNome(nomes[i]))) { mesmoCli = false; break }
    if (!mesmoCli) continue
    for (const l of grp) baixados.add(l)
  }
  return baixados
}

// Itens ainda EM ABERTO de uma conta ao fim da competência `compId`, para arrastar como
// composição de abertura do mês seguinte. `aberturaPrevia` = composição de abertura DA
// PRÓPRIA competência (recursiva) — junto com o razão e as correções do mês forma o total,
// e o que casa por NF (título × baixa) sai; o que sobra é o saldo que segue em aberto.
// - Contas de ENTIDADE (cliente/fornecedor): o que sobra vira vários "saldo anterior" por
//   título (casamento por NF).
// - Contas de SALDO (ex.: seguro/despesa a apropriar): não há NF a casar; o saldo que resta
//   (abertura anterior + movimento + acertos) arrasta como UMA linha de "saldo anterior" —
//   é o saldo inicial do mês seguinte, para aparecer também no razão da Conciliação.
export async function itensAbertosConta(compId, contaCod, contaNome, classifRaw, aberturaPrevia, tipoOverride = null) {
  // tipoOverride (da CONFIG): 'entidade' (Cliente/Fornecedor) · 'composicao' (sem nome) · 'saldo'.
  // Sem override, infere pelo nome (ehPorEntidade → entidade; senão saldo), preservando o antigo.
  const tipo = (tipoOverride === 'entidade' || tipoOverride === 'composicao' || tipoOverride === 'saldo')
    ? tipoOverride : (ehPorEntidade(contaNome) ? 'entidade' : 'saldo')
  const itemiza = tipo === 'entidade' || tipo === 'composicao' // saldo arrasta uma linha só
  const porEntidade = itemiza
  // PAGINA TUDO (corte de 1.000 do Supabase): a razão de uma conta pode passar de 1.000 linhas
  // (ex.: 214 fornecedores) — sem paginar, o arrasto lia SÓ as 1.000 primeiras e o "saldo
  // anterior" saía truncado/errado. lançamentos/ajustes/auditoria idem. Ver CLAUDE.md regra 7.
  const [rz, aj, acs, audit] = await Promise.all([
    lerTudo(() => supabase.from('razao').select('id, data, contrapartida, historico, debito, credito').eq('competencia_id', compId).eq('conta', contaCod).order('data')),
    lerTudo(() => supabase.from('ajuste_leitura').select('razao_id, nf, entidade, historico').eq('competencia_id', compId)),
    lerTudo(() => supabase.from('lancamentos').select('id, data, conta_debito, conta_credito, valor, historico, razao_id, origem').eq('competencia_id', compId)),
    lerTudo(() => supabase.from('auditoria').select('razao_id, item, detalhe').eq('competencia_id', compId).eq('modulo', 'Conciliação')),
  ])
  const ajById = {}; for (const a of (aj || [])) ajById[a.razao_id] = a
  const acertoLancs = (acs || [])
    .filter(a => String(a.conta_debito) === String(contaCod) || String(a.conta_credito) === String(contaCod))
    .map(a => {
      const ehDeb = String(a.conta_debito) === String(contaCod)
      return aplicarAjuste({
        id: 'ac_' + a.id, data: a.data,
        contrapartida: ehDeb ? a.conta_credito : a.conta_debito, historico: a.historico,
        debito: ehDeb ? (Number(a.valor) || 0) : 0, credito: ehDeb ? 0 : (Number(a.valor) || 0),
      }, null)
    })
  const lanc = [...(aberturaPrevia || []), ...(rz || []).map(l => aplicarAjuste(l, ajById[l.id])), ...acertoLancs]
  // Conta de saldo (não é cliente/fornecedor): arrasta o SALDO líquido como uma única linha.
  if (!porEntidade) {
    const net = lanc.reduce((s, l) => s + (Number(l.debito) || 0) - (Number(l.credito) || 0), 0)
    if (Math.abs(net) < 0.005) return []
    const rotulo = String(contaNome || '').trim()
    return [{
      id: `arr-${compId}-saldo`,
      data: 'abertura',
      contrapartida: '',
      historico: `Saldo anterior${rotulo ? ' · ' + rotulo : ''}`,
      debito: net > 0 ? net : 0,
      credito: net < 0 ? -net : 0,
      abertura: true,
      leitura: { nf: '', entidade: '', ident: false, conf: 'baixa', abertura: true },
    }]
  }
  // Cruzamento AUTOMÁTICO por NF só em Cliente/Fornecedor (regra do usuário). Composição sem nome
  // NÃO cruza sozinha — só sai o que foi baixado À MÃO (descartarBaixadasManuais, pela auditoria).
  const baixados = tipo === 'entidade' ? baixadosPorNF(lanc) : new Set()
  // Sai do em aberto o que foi conciliado (automático por NF+valor+bloco; manual pela auditoria).
  const abertos = descartarBaixadasManuais(lanc, baixados, audit, contaCod)
  // Vira "saldo anterior" para o mês seguinte, preservando NF/entidade p/ casar as baixas.
  return abertos.map((l, i) => ({
    id: `arr-${compId}-${i}`,
    // Identidade ESTÁVEL da linha (a razão-origem mais profunda). Duas linhas idênticas
    // (mesmo valor/data/nome) têm _srcRaz DIFERENTE — é o que permite alterar a NF de UMA só.
    _srcRaz: l._srcRaz || (l.id != null ? String(l.id) : `arr-${compId}-${i}`),
    data: l.data || 'abertura',
    contrapartida: '',
    // Histórico ORIGINAL do lançamento — NUNCA reescrever ao arrastar (regra do usuário: o saldo
    // que se arrasta mantém o MESMO histórico do mês anterior, para cliente, fornecedor e todas
    // as contas; só o número da NF pode entrar). Antes trocávamos pelo nome do fornecedor.
    // Fallback só quando a linha realmente não tem histórico de origem.
    historico: (l.historico != null && String(l.historico).trim() !== '')
      ? l.historico
      : ((String(l.leitura?.entidade || '').replace(/[\s·\-]+$/, '').trim()) || 'Saldo anterior'),
    debito: Number(l.debito) || 0,
    credito: Number(l.credito) || 0,
    abertura: true,
    leitura: { ...(l.leitura || {}), abertura: true },
  }))
}
