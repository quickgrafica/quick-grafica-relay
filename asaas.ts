// 22/12 (pedido do dono): link de pagamento do Asaas na Sophia.
// Aqui só o que dá para testar sem rede: o corpo do link, a leitura do
// webhook, a resposta da equipe e os textos. As chamadas ficam no relay.ts.
import { timingSafeEqual } from 'node:crypto'

export type AmbienteAsaas = 'sandbox' | 'producao'

// Sandbox é o padrão: só vira produção com ASAAS_AMBIENTE=producao escrito.
export function lerAmbiente(v: string): AmbienteAsaas {
  return v.trim().toLowerCase() === 'producao' ? 'producao' : 'sandbox'
}
export function baseAsaas(amb: AmbienteAsaas): string {
  return amb === 'producao' ? 'https://api.asaas.com/v3' : 'https://api-sandbox.asaas.com/v3'
}

// "pix", "pix com 4% de desconto (...)", "cartão", "cartao" → tipo do Asaas.
// Pelo site, boleto ou dinheiro não geram link.
export function tipoCobranca(pgto: string | undefined): 'PIX' | 'CREDIT_CARD' | null {
  const t = (pgto ?? '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  if (/^pix\b/.test(t)) return 'PIX'
  if (/^cartao\b/.test(t)) return 'CREDIT_CARD'
  return null
}

function diaMais(agora: number, dias: number): string {
  // Data de Brasília (UTC-3), no formato que o Asaas pede.
  return new Date(agora - 3 * 3600_000 + dias * 86400_000).toISOString().slice(0, 10)
}

export interface PedidoLink {
  ref: string
  valor: number
  produto?: string
  tipo: 'PIX' | 'CREDIT_CARD'
}
// Parcelas sem juros no cartão (regra do dono): abaixo de R$ 1.000,00 até 3x,
// a partir de R$ 1.000,00 até 6x (01/01/2027). Cada parcela fica com pelo
// menos R$ 5,00, por cautela com o mínimo do cartão. Pix é sempre 1.
export function parcelasMax(valor: number, tipo: 'PIX' | 'CREDIT_CARD'): number {
  if (tipo !== 'CREDIT_CARD') return 1
  const faixa = valor >= 1000 ? 6 : 3
  return Math.max(1, Math.min(faixa, Math.floor(valor / 5)))
}

// Link sem aviso do Asaas por e-mail/SMS (quem fala com o cliente é a Sophia),
// válido por 7 dias. Cartão com parcelas vira INSTALLMENT: o cliente escolhe
// de 1 até maxInstallmentCount na hora de pagar. O resto fica DETACHED (à vista).
export function corpoLink(p: PedidoLink, agora: number): Record<string, unknown> {
  const parcelas = parcelasMax(p.valor, p.tipo)
  return {
    name: 'Pedido Quick Gráfica',
    description: (p.produto ? `${p.produto} · ` : '') + `ref. ${p.ref}`,
    value: Math.round(p.valor * 100) / 100,
    billingType: p.tipo,
    chargeType: parcelas > 1 ? 'INSTALLMENT' : 'DETACHED',
    ...(p.tipo === 'CREDIT_CARD' ? { maxInstallmentCount: parcelas } : {}),
    // O Asaas exige os dias úteis de vencimento também no Pix e no cartão (erro 400 sem eles, 22/12).
    dueDateLimitDays: 3,
    endDate: diaMais(agora, 7),
    notificationEnabled: false,
    externalReference: p.ref,
  }
}

export interface EventoAsaas {
  id: string
  evento: string
  link?: string
  pagamento?: string
  valor?: number
  tipo?: string
}
export function lerEvento(body: unknown): EventoAsaas | null {
  const b = body as { id?: unknown; event?: unknown; payment?: Record<string, unknown> } | null
  if (!b || typeof b.id !== 'string' || typeof b.event !== 'string') return null
  const p = b.payment ?? {}
  return {
    id: b.id,
    evento: b.event,
    link: typeof p.paymentLink === 'string' ? p.paymentLink : undefined,
    pagamento: typeof p.id === 'string' ? p.id : undefined,
    valor: typeof p.value === 'number' ? p.value : undefined,
    tipo: typeof p.billingType === 'string' ? p.billingType : undefined,
  }
}
// CONFIRMED = pago (o dinheiro ainda não caiu); RECEIVED = caiu na conta.
// O primeiro dos dois que chegar conta como pago.
export function ehPago(evento: string): boolean {
  return evento === 'PAYMENT_CONFIRMED' || evento === 'PAYMENT_RECEIVED'
}

// O Asaas manda o authToken do webhook no cabeçalho asaas-access-token.
export function tokenConfere(recebido: string | undefined, esperado: string): boolean {
  if (!esperado || !recebido) return false
  const a = Buffer.from(recebido)
  const b = Buffer.from(esperado)
  return a.length === b.length && timingSafeEqual(a, b)
}

// Botões da equipe: "asl|sim|<ref>" / "asl|nao|<ref>".
export function lerRespostaLink(texto: string): { sim: boolean; ref: string } | null {
  const m = texto.trim().match(/^asl\|(sim|nao)\|([a-z0-9]{6,20})$/)
  return m ? { sim: m[1] === 'sim', ref: m[2] } : null
}

const nomeTipo = (t: string): string => (t === 'PIX' ? 'Pix' : t === 'CREDIT_CARD' ? 'cartão' : t.toLowerCase())

export function textoPerguntaEquipe(o: { cliente: string; produto?: string; valor: string; tipo: string; teste: boolean }): string {
  return (
    `${o.teste ? '[Teste do Asaas, sandbox] ' : ''}Posso mandar o link de pagamento?\n\n` +
    `Cliente: ${o.cliente}\n${o.produto ? `Pedido: ${o.produto}\n` : ''}Valor: ${o.valor}\nForma: ${nomeTipo(o.tipo)}\n\n` +
    'Se for boleto, sinal ou pagamento combinado, toque em Não mandar.'
  )
}
export function textoLinkCliente(o: { nome?: string; valor: string; tipo: string; url: string; parcelas?: number }): string {
  const forma = o.parcelas && o.parcelas > 1 ? `${nomeTipo(o.tipo)}, em até ${o.parcelas}x sem juros` : nomeTipo(o.tipo)
  return (
    `${o.nome ? `${o.nome}, a` : 'A'}qui está o link para pagar o seu pedido, no valor de *${o.valor}* (${forma}):\n${o.url}\n\n` +
    'Assim que o pagamento for confirmado, eu te aviso por aqui. 🙂'
  )
}
export function textoPagoCliente(o: { nome?: string; valor: string }): string {
  return `${o.nome ? `${o.nome}, r` : 'R'}ecebemos o seu pagamento de *${o.valor}*. Obrigada! ✅ A equipe já segue com o seu pedido.`
}
export function textoPagoEquipe(o: { cliente: string; produto?: string; valor: string; tipo?: string; teste: boolean }): string {
  return `${o.teste ? '[Teste do Asaas, sandbox] ' : ''}Pagamento confirmado no Asaas ✅\n\nCliente: ${o.cliente}\n${o.produto ? `Pedido: ${o.produto}\n` : ''}Valor: ${o.valor}${o.tipo ? ` (${nomeTipo(o.tipo)})` : ''}`
}
