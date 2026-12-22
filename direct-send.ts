// Direct Send: mensagem de utilidade iniciada pela gráfica sem modelo criado à
// mão (a Meta cria o modelo a partir do texto). Aqui ficam só as regras, sem
// rede nem disco; o envio está em relay.ts.
// https://developers.facebook.com/documentation/business-messaging/whatsapp/direct-send
//
// NUNCA usar para promoção, desconto ou pedido de avaliação: a Meta detecta,
// limita a conta e pode tirar o Direct Send para sempre.

const DIA_MS = 24 * 60 * 60 * 1000

export interface Botao { id: string; title: string }
export function corpoDirectSend(to: string, texto: string, modelo?: string, botoes?: Botao[]): Record<string, unknown> {
  const body = texto.trim()
  if (!body) throw new Error('texto vazio')
  if (body.length > 1024) throw new Error('texto passa de 1024 caracteres')
  if (modelo !== undefined && !/^[a-z0-9_]{1,512}$/.test(modelo)) throw new Error(`nome de modelo inválido: ${modelo}`)
  return {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to,
    ...(botoes?.length
      ? { type: 'interactive', interactive: { type: 'button', body: { text: body }, action: { buttons: botoes.map((b) => ({ type: 'reply', reply: { id: b.id, title: b.title } })) } } }
      : { type: 'text', text: { body } }),
    category: 'utility',
    ...(modelo ? { direct_send_config: { template_name: modelo } } : {}),
  }
}

export type TipoAviso = 'pronto' | 'transporte'

// "Forma de entrega" do site → como dizer ao cliente. Nome interno (Frete
// Grátis, Shopping Oiapoque BH, Retirada…) não entra no texto.
export function nomeEntrega(frete?: string): string {
  const f = (frete ?? '').trim()
  if (/^correios/i.test(f)) {
    const servico = /sedex/i.test(f) ? ' (SEDEX)' : /\bpac\b/i.test(f) ? ' (PAC)' : ''
    return `Correios${servico}`
  }
  if (/loggi/i.test(f)) return 'Loggi'
  if (/j&t/i.test(f)) return 'J&T Express'
  if (/jadlog/i.test(f)) return 'Jadlog'
  if (/motoboy/i.test(f)) return 'motoboy'
  return ''
}

// Sem o nome ou sem a forma de entrega o texto tem outro formato: vai sem nome
// de modelo, para um mesmo modelo nunca receber dois textos diferentes.
export function textoAvisoPedido(tipo: TipoAviso, pedido: string, nome?: string, frete?: string, rastreio?: string): { texto: string; modelo?: string } {
  const p = (nome ?? '').trim().split(/\s+/)[0]
  const primeiro = p ? p[0].toUpperCase() + p.slice(1).toLowerCase() : ''
  const oi = primeiro ? `Oi, ${primeiro}!` : 'Oi!'
  if (tipo === 'pronto') {
    return {
      texto: `${oi} Seu pedido nº ${pedido} já está disponível para retirada na Quick Gráfica. Atendemos de segunda a sexta, das 8h30 às 18h30.`,
      ...(primeiro ? { modelo: 'qg_pedido_retirada' } : {}),
    }
  }
  const por = nomeEntrega(frete)
  const codigo = (rastreio ?? '').trim()
  return {
    texto:
      `${oi} Seu pedido nº ${pedido} da Quick Gráfica saiu para entrega${por ? ` por ${por}` : ''}.` +
      `${codigo ? ` O código de rastreio é ${codigo}.` : ''} Qualquer dúvida, é só responder esta mensagem.`,
    ...(primeiro && por ? { modelo: codigo ? 'qg_pedido_entrega_rastreio' : 'qg_pedido_entrega' } : {}),
  }
}

// Telefone do cadastro do site → número do WhatsApp com 55. Fixo não recebe.
export function telefoneBR(bruto: string): string | null {
  let d = bruto.replace(/\D/g, '').replace(/^0+/, '')
  if ((d.length === 12 || d.length === 13) && d.startsWith('55')) d = d.slice(2)
  if (d.length === 11 && d[2] === '9') return `55${d}`
  if (d.length === 10 && /[6-9]/.test(d[2])) return `55${d}`
  return null
}

export interface FalhaEnvio { wamid: string; codigo: number; motivo: string }
export function falhasDeEnvio(value: unknown): FalhaEnvio[] {
  const st = (value as { statuses?: unknown } | null | undefined)?.statuses
  if (!Array.isArray(st)) return []
  return st
    .filter((s) => s?.status === 'failed' && typeof s.id === 'string')
    .map((s) => {
      const e = Array.isArray(s.errors) ? s.errors[0] : undefined
      return { wamid: s.id, codigo: Number(e?.code) || 0, motivo: String(e?.error_data?.details ?? e?.title ?? e?.message ?? 'sem detalhe') }
    })
}

export type Restricao = { tipo: 'bloqueio'; ate: number; motivo: string } | { tipo: 'aviso' | 'liberado'; ate?: undefined; motivo: string }
export function lerRestricao(value: unknown, agora: number): Restricao | null {
  const v = value as { event?: string; violation_info?: { violation_type?: string }; restriction_info?: Array<{ expiration?: unknown }> } | null | undefined
  const motivo = String(v?.violation_info?.violation_type ?? '')
  if (v?.event !== 'ACCOUNT_RESTRICTION' || !motivo.startsWith('DIRECT_SEND')) return null
  if (/UNBAN|RECOVERY/.test(motivo)) return { tipo: 'liberado', motivo }
  if (/OFFBOARD/.test(motivo)) return { tipo: 'bloqueio', ate: Number.MAX_SAFE_INTEGER, motivo }
  if (!/RATE_LIMIT|STRIKE/.test(motivo) && !v.restriction_info?.length) return { tipo: 'aviso', motivo }
  const datas = (v.restriction_info ?? [])
    .map((r) => Number(r?.expiration))
    .map((n) => (n > 0 && n < 1e11 ? n * 1000 : n)) // segundos ou milissegundos
    .filter((n) => Number.isFinite(n) && n > agora)
  const padrao = agora + (/STRIKE_2/.test(motivo) ? 30 : /STRIKE/.test(motivo) ? 7 : 1) * DIA_MS
  return { tipo: 'bloqueio', ate: datas.length ? Math.max(...datas) : padrao, motivo }
}

// Erros que valem para a conta inteira: para por um dia e tenta de novo depois
// (a data exata, quando existe, chega pelo webhook account_update).
export function bloqueioPorErro(codigo: number, detalhe: string, agora: number): number | undefined {
  if (codigo === 139200 || codigo === 131064) return agora + DIA_MS
  if (codigo === 100 && /requires Direct Send|Direct Send isn.t enabled/i.test(detalhe)) return agora + DIA_MS
  return undefined
}

// Ao ligar os avisos: o que o pedido já passou não é avisado; o que ainda vem,
// sim. (Marcar tudo deixava sem aviso quem estava em produção naquele dia.)
export function avisosJaPassados(fase: string): Partial<Record<TipoAviso, number>> {
  if (fase === 'andamento') return {}
  return fase === 'pronto' ? { pronto: 1 } : { pronto: 1, transporte: 1 }
}

// O WhatsApp do cliente e o telefone do cadastro são o mesmo? DDD e os 8 dígitos
// finais; o nono dígito pode faltar em qualquer um. Sem DDD não confirma.
export function mesmoNumeroBR(a: string, b: string): boolean {
  const chave = (x: string) => {
    let d = x.replace(/\D/g, '').replace(/^0+/, '')
    if ((d.length === 12 || d.length === 13) && d.startsWith('55')) d = d.slice(2)
    return d.length === 10 || d.length === 11 ? d.slice(0, 2) + d.slice(-8) : ''
  }
  return !!chave(a) && chave(a) === chave(b)
}

// "Meu pedido está pronto?", "cadê meu material?", "tem rastreio?". Reclamação,
// cancelamento, preço, prazo e pedido novo não entram: seguem com a Sophia.
const COISA = '(?:pedidos?|encomendas?|materia(?:l|is)|servicos?|impress(?:ao|oes|os?)|cart(?:ao|oes)|panfletos?|adesivos?|banners?|convites?|blocos?|revistas?|compra)'
const ESTADO = '(?:pront[oa]s?|cheg(?:ou|aram|a|am)|sai(?:u|ram)|enviad[oa]s?|postad[oa]s?|andamento|status|situacao|posicao|previsao|retirar|buscar|acompanhar|rastre\\w*|como (?:esta|ta|anda)|cade|onde)'
const PERGUNTAS_DE_SITUACAO = [
  new RegExp(`\\b(?:meus?|minhas?|nossos?|nossas?|do|da)\\s+${COISA}\\b.*\\b${ESTADO}\\b`),
  new RegExp(`\\b${ESTADO}\\b.{0,25}\\b(?:meus?|minhas?|nossos?|nossas?|do|da)\\s+${COISA}\\b`),
  /\b(?:pedido|status|situacao|andamento)\s*(?:d[eo]\s+)?(?:n[ro.]*\s*)?#?\d{4,8}\b/,
  /\bja (?:foi |foram |esta |ta )?(?:enviad[oa]s?|postad[oa]s?|saiu)\b/,
  /\b(?:codigo|numero|link) de rastre\w*/,
  // 22/12: "Fiz pedido pelo site, queria saber o status dele".
  new RegExp(`\\b(?:fiz|fizemos|tenho|comprei|compramos)\\b.{0,20}\\b(?:um |o |uma )?(?:pedidos?|compra)\\b.{0,40}\\b${ESTADO}\\b`),
]
const RECLAMACAO = /errad|atras|absurd|reclam|cancel|devol|reembols|defeito|problema|rasgad|falt(?:ou|ando)/
export function perguntaDeSituacao(texto: string): boolean {
  const t = texto.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/\s+/g, ' ').trim()
  if (!t || t.length > 200) return false
  if (RECLAMACAO.test(t) || /quanto|preco|valor|orcamento|prazo|\barte\b|fazer (?:um|outro|novo)|novo pedido|fechar|repetir/.test(t)) return false
  return PERGUNTAS_DE_SITUACAO.some((re) => re.test(t))
}

export function resumoSituacao(nomes: string[]): string {
  const por = new Map<string, number>()
  for (const n of nomes) por.set(n, (por.get(n) ?? 0) + 1)
  if (por.size <= 1) return [...por.keys()][0] ?? ''
  return [...por].map(([n, q]) => `${q} ${q === 1 ? 'item' : 'itens'}: ${n}`).join(' · ')
}

// Quem avisa o cliente (22/12, combinado com o dono). A Frenet já manda pelo
// WhatsApp dela "postado", "saiu para entrega" e "entregue" de toda etiqueta;
// a Sophia avisa retirada e motoboy. "Frete Grátis" e "Personalizado" podem ir
// com etiqueta, então o envio deles também não é avisado aqui.
const comTransportadora = (frete?: string) => !['', 'motoboy'].includes(nomeEntrega(frete))
export function sophiaAvisa(tipo: TipoAviso, frete?: string): boolean {
  return tipo === 'pronto' || nomeEntrega(frete) === 'motoboy'
}

// "AA123456785BR": a mensagem da Frenet chama o código de rastreio de "pedido".
// Reclamação com o código junto segue com o atendimento.
export function codigoCorreios(texto: string): string {
  if (texto.length > 300 || RECLAMACAO.test(texto.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, ''))) return ''
  const m = texto.match(/\b([A-Za-z]{2})\s?(\d{3})\s?(\d{3})\s?(\d{3})\s?(BR)\b/i)
  return m ? m.slice(1).join('').toUpperCase() : ''
}
export function linkCorreios(codigo: string): string {
  return `https://rastreio.frenet.com.br/COR/${codigo}`
}
export function linhaRastreio(fase: string, frete: string, rastreio: string): string {
  if (fase !== 'transporte' && fase !== 'finalizado') return ''
  const r = rastreio.trim()
  const correios = codigoCorreios(r)
  if (correios) return `Rastreio: ${correios}\n${linkCorreios(correios)}`
  if (r) return `Rastreio: ${r}`
  return fase === 'transporte' && comTransportadora(frete) ? 'O link de rastreio chega no seu WhatsApp pela *Frenet by Skydropx*, que cuida do nosso envio.' : ''
}

// ── Resumo diário da equipe e lembrete de retirada (22/12) ──
export type Grupo = 'aprovacao' | 'producao' | 'pronto'
// Um item em produção já põe o pedido em produção; "aprovação" só quando nada
// começou. 2 produção, 3 impressão, 9 aguardando envio; 0 e 17 são pagamento
// pendente (22/12, confirmado pelo dono).
export function grupoDoPedido(codigos: string[], fase: string): Grupo | '' {
  if (fase === 'pronto') return 'pronto'
  if (fase !== 'andamento') return ''
  if (codigos.some((c) => ['2', '3', '9'].includes(c))) return 'producao'
  return codigos.some((c) => c === '0' || c === '17') ? 'aprovacao' : ''
}
// Dias úteis que começaram depois de `desde`, até hoje.
export function diasUteis(desde: number, agora: number, util: (d: Date) => boolean): number {
  let n = 0
  for (let t = desde + DIA_MS; t <= agora && n < 400; t += DIA_MS) if (util(new Date(t))) n++
  return n
}
export function textoResumo(dia: string, g: Record<Grupo, string[]>): string {
  const lista = (l: string[]) => `(${l.length}): ${l.length ? l.slice(0, 15).join(', ') + (l.length > 15 ? ` e mais ${l.length - 15}` : '') : 'nenhum'}`
  return (
    `Resumo dos pedidos da Quick Gráfica em ${dia}\n\n` +
    `Aguardando pagamento ou aprovação há mais de 1 dia útil ${lista(g.aprovacao)}\n\n` +
    `Em produção ou aguardando envio há 3 dias úteis ou mais ${lista(g.producao)}\n\n` +
    `Prontos e não retirados há 3 dias úteis ou mais ${lista(g.pronto)}\n\n` +
    'Aviso automático da Sophia.'
  )
}
export function textoLembrete(pedido: string, nome?: string): { texto: string; modelo?: string } {
  const p = (nome ?? '').trim().split(/\s+/)[0]
  const n = p ? p[0].toUpperCase() + p.slice(1).toLowerCase() : ''
  return {
    texto: `Oi${n ? `, ${n}` : ''}! Seu pedido nº ${pedido} continua disponível para retirada na Quick Gráfica. Atendemos de segunda a sexta, das 8h30 às 18h30. Se já retirou, pode desconsiderar esta mensagem.`,
    ...(n ? { modelo: 'qg_lembrete_retirada' } : {}),
  }
}
export function textoPagamento(pedido: string, nome?: string): { texto: string; modelo?: string } {
  const p = (nome ?? '').trim().split(/\s+/)[0]
  const n = p ? p[0].toUpperCase() + p.slice(1).toLowerCase() : ''
  return {
    texto: `Oi${n ? `, ${n}` : ''}! Ainda não consta a confirmação do pagamento do seu pedido nº ${pedido} na Quick Gráfica. A produção começa depois dela. Se já pagou, envie o comprovante por aqui. Se precisar de ajuda para pagar, é só responder esta mensagem.`,
    ...(n ? { modelo: 'qg_pagamento_pendente' } : {}),
  }
}

// Botão ("cob|sim|14599") ou texto da equipe ("pode cobrar 14599").
export function lerRespostaCobranca(texto: string): { sim: boolean; pedido: string } | null {
  const b = texto.match(/^cob\|(sim|nao)\|(\d+)$/)
  if (b) return { sim: b[1] === 'sim', pedido: b[2] }
  const t = texto.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim()
  const m = t.match(/^(nao )?(?:pode )?cobrar (?:o )?(?:pedido )?(?:n[^\d\s]* ?)?(\d{4,8})[.!]?$/)
  return m ? { sim: !m[1], pedido: m[2] } : null
}
