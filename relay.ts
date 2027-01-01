import { Hono } from 'hono'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import { serve } from '@hono/node-server'
import { createHmac, createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { readFileSync, writeFileSync, renameSync, mkdirSync, existsSync } from 'node:fs'
import Anthropic from '@anthropic-ai/sdk'
import { avisosJaPassados, bloqueioPorErro, codigoCorreios, diasUteis, grupoDoPedido, lerRespostaCobranca, textoLembrete, textoPagamento, textoResumo, linhaRastreio, linkCorreios, sophiaAvisa, corpoDirectSend, falhasDeEnvio, lerRestricao, mesmoNumeroBR, nomeEntrega, perguntaDeSituacao, resumoSituacao, telefoneBR, textoAvisoPedido, type TipoAviso } from './direct-send.js'
import { baseAsaas, corpoLink, ehPago, parcelasMax, lerAmbiente, lerEvento, lerRespostaLink, textoLinkCliente, textoPagoCliente, textoPagoEquipe, textoPerguntaEquipe, tipoCobranca, tokenConfere, type EventoAsaas } from './asaas.js'
import { FICHA_SOB_CONSULTA, isSobConsulta, pedeCartaoDuplo, tirarPrecoSobConsulta } from './sob-consulta.js'

// Load .env — real env wins.
try {
  for (const line of readFileSync('.env', 'utf8').split(/\r?\n/)) {
    const m = line.match(/^(\w+)=(.*)$/)
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2]
  }
} catch {}

// --- Env validation ---

const required = [
  'WHATSAPP_ACCESS_TOKEN',
  'WHATSAPP_PHONE_NUMBER_ID',
  'WHATSAPP_VERIFY_TOKEN',
  'WHATSAPP_APP_SECRET',
  'RELAY_SECRET',
  'ANTHROPIC_API_KEY',
] as const

for (const key of required) {
  if (!process.env[key]?.trim()) {
    console.error(`missing required env var: ${key}`)
    process.exit(1)
  }
}

// Trimmed on the way in. A value pasted into Railway with a trailing space or
// newline is invisible in the UI but breaks an exact comparison — and the one
// that matters, WHATSAPP_PHONE_NUMBER_ID, makes the bot ignore every incoming
// message while /health still reports ok.
const env = (key: string): string => (process.env[key] ?? '').trim()

const ACCESS_TOKEN = env('WHATSAPP_ACCESS_TOKEN')
const PHONE_NUMBER_ID = env('WHATSAPP_PHONE_NUMBER_ID')
const VERIFY_TOKEN = env('WHATSAPP_VERIFY_TOKEN')
const APP_SECRET = env('WHATSAPP_APP_SECRET')
const RELAY_SECRET = env('RELAY_SECRET')
const DASHBOARD_TOKEN = env('DASHBOARD_TOKEN') || RELAY_SECRET
const ANTHROPIC_API_KEY = env('ANTHROPIC_API_KEY')
// Number("") is 0 and Number("abc") is NaN; either binds a random port and
// Railway's health check then fails with nothing in the logs to explain it.
const parsedPort = Number(env('PORT'))
const PORT = Number.isInteger(parsedPort) && parsedPort > 0 && parsedPort < 65536 ? parsedPort : 3000
if (process.env.PORT && PORT !== parsedPort) {
  console.error(`PORT inválido ("${process.env.PORT}"), usando 3000`)
}
const GRAPH = 'https://graph.facebook.com/v21.0'
const START = Date.now()

// --- Several WhatsApp numbers on one relay ---
//
// WHATSAPP_PHONE_NUMBER_ID is the main number: its chats are keyed by the
// customer's plain phone number, exactly as before, so nothing already stored
// changes meaning.
//
// Every other number gets a chat key of "<customer>@<phone_number_id>". That
// keeps two conversations apart when the same person writes to two of our
// numbers (the history, the customer notes and the pending buttons of one
// must never leak into the other), and it tells every send which number to
// send from — waApi reads the suffix, so no call site has to know.
//
// WHATSAPP_NUMEROS_SOMBRA: "shadow" numbers. Sophia reads every message and
// works out her full answer (searches, prices, buttons), but NOTHING is sent
// to the customer — whatever she would have sent is stored for /sombra, next
// to what the customer actually got from whoever answers that number today
// (the Meta agent or the team, via the app's message echoes). A number goes
// live by moving its id from WHATSAPP_NUMEROS_SOMBRA to WHATSAPP_NUMEROS_ATIVOS.
const idList = (key: string): Set<string> =>
  new Set(
    env(key)
      .split(/[\s,;]+/)
      .map((s) => s.trim())
      .filter((s) => /^\d+$/.test(s) && s !== PHONE_NUMBER_ID),
  )
const NUMEROS_SOMBRA = idList('WHATSAPP_NUMEROS_SOMBRA')
const NUMEROS_ATIVOS = idList('WHATSAPP_NUMEROS_ATIVOS')
for (const id of NUMEROS_SOMBRA) {
  // A number listed as both would answer customers while "in shadow" — the one
  // thing shadow mode promises never to do. Shadow wins.
  if (NUMEROS_ATIVOS.delete(id)) console.error(`números: ${id} está em SOMBRA e ATIVOS — fica só em sombra`)
}
if (NUMEROS_SOMBRA.size) console.log(`números: em modo sombra (não respondem): ${[...NUMEROS_SOMBRA].join(', ')}`)
if (NUMEROS_ATIVOS.size) console.log(`números: ativos além do principal: ${[...NUMEROS_ATIVOS].join(', ')}`)

// 20/12 (pedido do dono): números em que a própria equipe lê as conversas no
// app do WhatsApp Business (coexistência), como o 0011. Ali a Sophia não manda
// resumo pra outro WhatsApp: a conversa inteira já está no aparelho da equipe.
// Quando ela chamaria a equipe, diz ao cliente que alguém continua ali mesmo, e
// a resposta de alguém da equipe pelo app pausa a Sophia nesse chat
// (PAUSA_HUMANO_HORAS). Aceita qualquer id, o principal também.
const NUMEROS_SEM_RESUMO = new Set(
  env('WHATSAPP_NUMEROS_SEM_RESUMO')
    .split(/[\s,;]+/)
    .map((s) => s.trim())
    .filter((s) => /^\d+$/.test(s)),
)
if (NUMEROS_SEM_RESUMO.size) console.log(`números: sem resumo pra equipe (equipe lê no próprio número): ${[...NUMEROS_SEM_RESUMO].join(', ')}`)
function semResumo(chatId: string): boolean {
  return NUMEROS_SEM_RESUMO.has(splitChat(chatId).phoneId)
}
// Os números de WhatsApp da própria Sophia (preenchido na inicialização). Um
// aviso que um número da Sophia manda pro outro (o 4442 avisa o 0011) chega como
// mensagem comum: não é cliente e não pode ser respondido, senão as duas Sophias
// conversam entre si.
const numerosProprios = new Set<string>()
// 21/12 (pedido do dono): números que a Sophia nunca responde, em qualquer
// número dela — ex.: o robô de atendimento de um fornecedor, que ficou
// conversando com ela sem parar. A mensagem continua chegando no app da equipe.
const NAO_RESPONDER = new Set(
  env('WHATSAPP_NAO_RESPONDER')
    .split(/[\s,;]+/)
    .map((s) => s.replace(/\D/g, ''))
    .filter(Boolean),
)
if (NAO_RESPONDER.size) console.log(`números: a Sophia não responde: ${[...NAO_RESPONDER].join(', ')}`)

function numeroConhecido(phoneId: string | undefined): boolean {
  return !!phoneId && (phoneId === PHONE_NUMBER_ID || NUMEROS_SOMBRA.has(phoneId) || NUMEROS_ATIVOS.has(phoneId))
}

// Chat key for a customer writing to one of our numbers (see above).
function chatKey(customer: string, phoneId: string | undefined): string {
  return !phoneId || phoneId === PHONE_NUMBER_ID ? customer : `${customer}@${phoneId}`
}

// Inverse of chatKey: who to send to, and from which of our numbers.
function splitChat(chatId: string): { to: string; phoneId: string } {
  const at = chatId.indexOf('@')
  if (at < 0) return { to: chatId, phoneId: PHONE_NUMBER_ID }
  return { to: chatId.slice(0, at), phoneId: chatId.slice(at + 1) }
}

function emSombra(chatId: string): boolean {
  return NUMEROS_SOMBRA.has(splitChat(chatId).phoneId)
}

// WABA of each number, learned from the webhook (entry.id) — the Conversions
// API needs the WABA of the number the conversation happened on.
const wabaPorNumero = new Map<string, string>()

// --- Meta Conversions API (CAPI) ---
// Optional: when configured, server-side events (LeadSubmitted, Purchase) are
// sent to Meta so ad campaigns can optimise for real WhatsApp conversions.
const META_CAPI_TOKEN = env('META_CAPI_TOKEN')
const META_DATASET_ID = env('META_DATASET_ID')
const CAPI_ENABLED = !!(META_CAPI_TOKEN && META_DATASET_ID)
if (CAPI_ENABLED) console.log('capi: Meta Conversions API habilitada')
else console.log('capi: Meta Conversions API desabilitada (META_CAPI_TOKEN ou META_DATASET_ID não configurados)')

// SHA256 hash normalised and lowercased, as the Conversions API requires.
function sha256(value: string): string {
  return createHash('sha256').update(value.trim().toLowerCase()).digest('hex')
}

// WhatsApp Business Account that owns the Sophia number. Required by the
// Conversions API for Business Messaging. Optional env var; otherwise learned
// from the webhook itself (entry.id is the WABA id), which always arrives
// before any event is fired, since every event is triggered by a message.
let WABA_ID = process.env.WHATSAPP_BUSINESS_ACCOUNT_ID?.trim() || ''

// Events already sent, so a retried webhook or a double tap never reports the
// same conversion twice — Meta does NOT deduplicate business-messaging events.
const capiSent = new Map<string, number>()
const CAPI_DEDUP_MS = 24 * 60 * 60 * 1000

// Fires an event to the Conversions API for Business Messaging (Click-to-
// WhatsApp). Never throws — a failed CAPI call must never break the chat.
//
// Per Meta's integration guide, a WhatsApp event is:
//   action_source "business_messaging", messaging_channel "whatsapp",
//   user_data { whatsapp_business_account_id, ctwa_clid }
// and ctwa_clid is mandatory — it is what ties the conversion to the ad click.
// The first version sent action_source "messaging" with a hashed phone, and
// Meta rejected every event with 400 "Parâmetro da fonte da ação inválido".
// Conversations that did not start from an ad have no ctwa_clid, so there is
// nothing to attribute: those events are skipped, not sent half-formed.
async function sendCapiEvent(
  eventName: 'LeadSubmitted' | 'QualifiedLead' | 'Purchase',
  opts: {
    phone?: string       // only for logs and the dedup key
    ctwaClid?: string    // Click-to-WhatsApp click ID (required)
    value?: number       // in BRL
    contentName?: string
    dedupKey?: string    // what makes this event unique (defaults to name+click)
  },
): Promise<void> {
  if (!CAPI_ENABLED) return
  // In shadow mode Sophia never really talked to the customer: her quote and
  // her close buttons were never seen, so reporting them would feed the ad
  // optimiser conversions that did not happen.
  if (opts.phone && emSombra(opts.phone)) return
  if (!opts.ctwaClid) {
    console.log(`capi: ${eventName} não enviado — conversa de ${opts.phone ?? '?'} não veio de anúncio (sem ctwa_clid)`)
    return
  }
  const wabaId = (opts.phone && wabaPorNumero.get(splitChat(opts.phone).phoneId)) || WABA_ID
  if (!wabaId) {
    console.error(`capi: ${eventName} não enviado — WABA id ainda desconhecido`)
    return
  }
  const key = `${eventName}|${opts.dedupKey ?? opts.ctwaClid}`
  const now = Date.now()
  for (const [k, t] of capiSent) if (now - t > CAPI_DEDUP_MS) capiSent.delete(k)
  if (capiSent.has(key)) return
  capiSent.set(key, now)
  try {
    const eventData: Record<string, unknown> = {
      event_name: eventName,
      event_time: Math.floor(now / 1000),
      event_id: sha256(key).slice(0, 32),
      action_source: 'business_messaging',
      messaging_channel: 'whatsapp',
      user_data: {
        whatsapp_business_account_id: wabaId,
        ctwa_clid: opts.ctwaClid,
      },
    }
    if (opts.value != null && Number.isFinite(opts.value) && opts.value > 0) {
      eventData.custom_data = {
        currency: 'BRL',
        value: Math.round(opts.value * 100) / 100, // numeric, as Meta requires
        ...(opts.contentName ? { content_name: opts.contentName } : {}),
      }
    }

    const url = `https://graph.facebook.com/v26.0/${META_DATASET_ID}/events?access_token=${META_CAPI_TOKEN}`
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ data: [eventData] }),
      signal: AbortSignal.timeout(10_000),
    })
    const text = await res.text()
    if (!res.ok) {
      capiSent.delete(key) // let a later retry through
      // Decoded so the reason is readable in the Railway logs.
      let motivo = text.slice(0, 400)
      try {
        const e = (JSON.parse(text) as { error?: { error_user_title?: string; error_user_msg?: string; message?: string } }).error
        if (e) motivo = [e.error_user_title, e.error_user_msg, e.message].filter(Boolean).join(' — ')
      } catch {}
      console.error(`capi: ${eventName} falhou (${res.status}): ${motivo}`)
    } else {
      console.log(
        `capi: ${eventName} enviado — ${opts.phone ?? '?'}${opts.value ? ` — R$ ${opts.value.toFixed(2)}` : ''}`,
      )
    }
  } catch (err) {
    capiSent.delete(key)
    console.error(`capi: ${eventName} erro:`, err)
  }
}

// --- AI assistant setup ---

// Sonnet 5.5 costs the same as Sonnet 5 per token, but half on cache hits —
// and cache hits (the instructions, re-read on every call) were the largest
// line of the bill in the 09/11 test. AI_MODEL in Railway overrides it, so
// going back (AI_MODEL=claude-sonnet-5) or trying another model needs no upload.
const AI_MODEL = env('AI_MODEL') || 'claude-sonnet-5-5'
console.log(`ai: modelo ${AI_MODEL}`)
// The opening of a conversation — understanding what the customer wants and
// showing the models in a carousel — is where the small model slipped most
// (28/11: no carousel, text instead of buttons). Asked for on 28/11: Sonnet
// opens, Haiku carries on. AI_MODEL_INICIO / AI_TURNOS_INICIO in Railway
// change it; AI_MODEL_INICIO=nenhum turns it off.
// 13/12: opt-in only. It used to switch itself on whenever AI_MODEL was a
// Haiku, so a missing AI_MODEL_INICIO brought Sonnet back silently — on 09/12
// the two Sonnet opening calls were 92% of that conversation's cost, and the
// model switch also paid a second cold cache write of the ~21k-token prefix.
const AI_MODEL_INICIO = ['', 'nenhum'].includes(env('AI_MODEL_INICIO')) ? '' : env('AI_MODEL_INICIO')
const AI_TURNOS_INICIO = Math.max(0, Number(env('AI_TURNOS_INICIO') || 2))
const SESSAO_NOVA_MS = 2 * 60 * 60 * 1000
if (AI_MODEL_INICIO && AI_MODEL_INICIO !== AI_MODEL) console.log(`ai: abertura com ${AI_MODEL_INICIO} (${AI_TURNOS_INICIO} turnos), depois ${AI_MODEL}`)
const turnosSessao = new Map<string, { n: number; at: number }>()
function modeloDoTurno(chatId: string): string {
  const agora = Date.now()
  const t = turnosSessao.get(chatId)
  const n = t && agora - t.at < SESSAO_NOVA_MS ? t.n : 0
  turnosSessao.set(chatId, { n: n + 1, at: agora })
  return AI_MODEL_INICIO && n < AI_TURNOS_INICIO ? AI_MODEL_INICIO : AI_MODEL
}
// Thinking mode, off by default (the model's own default applies). On 09/11
// "between_tools" (no up-front thinking) cut output tokens but the replies got
// worse within the hour: long lists of every version with prices, no questions
// before the price, two questions per message. Kept as an option only:
// AI_THINKING=between_tools in Railway turns it back on. If the API ever
// refuses a mode, the first refusal turns it off (see criarResposta).
let AI_THINKING: string | undefined = env('AI_THINKING') && env('AI_THINKING') !== 'padrao' ? env('AI_THINKING') : undefined
if (AI_THINKING) console.log(`ai: thinking ${AI_THINKING}`)
const AI_EFFORT = (['low', 'medium', 'high'].includes(env('AI_EFFORT')) ? env('AI_EFFORT') : 'low') as 'low' | 'medium' | 'high'
// The webhook handler awaits the whole reply before responding (see the comment
// there), so the SDK's 10-minute default would hold Meta's webhook open far
// past its own timeout and block the chat queue behind it. Two minutes is well
// beyond a normal reply and still fails fast enough to apologise properly.
const anthropic = new Anthropic({ apiKey: ANTHROPIC_API_KEY, timeout: 120_000, maxRetries: 2 })

const AI_INSTRUCTIONS = readFileSync(new URL('./instrucoes.md', import.meta.url), 'utf8')
const AI_CATALOG = readFileSync(new URL('./catalogo.md', import.meta.url), 'utf8')

// --- Catalog parsing & search ---
//
// Sending the full ~275KB catalog as context on every single message is what
// was driving the API cost up — even with caching, sporadic WhatsApp traffic
// means the cache keeps expiring between customer messages, so most messages
// were re-paying to reprocess all 703 products. Instead we parse the catalog
// once at startup and give the AI a search tool: it only pays for the few
// products actually relevant to each question.

// The API prices products in two different shapes, and they mean different
// things — reading one as the other is the difference between R$ 10,90 and
// R$ 109,00 on a five-unit order:
//
//   { qtde: 500, preco_atual: 89.90 }        -> 500 units cost R$ 89,90 IN TOTAL
//   { de: 1, ate: 5, preco_unit: 10.90 }     -> from 1 to 5 units, R$ 10,90 EACH
//
// Only the first was understood. Every product priced the second way came
// through with no price at all — and, if it also had no options, was dropped
// from the catalog entirely by the "usable" filter.
interface ApiPrice {
  qtde?: number
  preco_atual?: number
  de?: number
  ate?: number
  preco_unit?: number
}

interface PriceTier {
  min: number
  max: number
  price: number
  // true  -> `price` is charged per unit across the min..max range
  // false -> `price` is the total for exactly `min` units
  perUnit: boolean
}

interface ApiVariation {
  opcao: string
  nome: string
  valor: number
  // How `valor` is charged. Observed: 0 = per unit (R$ 0,06 each for rounded
  // corners), 2 = one flat charge on the order (R$ 180,00 for a custom cutting
  // die). Reading 180 as per-unit would turn a R$ 99,70 order of 1000 cards
  // into R$ 180.000, so an unrecognised code is never assumed to be per unit.
  cobranca?: number
}

// Accepts the number the API normally sends, but also "0,06" / "1.234,50" if it
// ever sends the value pre-formatted — Number("0,06") is NaN, which used to
// reach the model as a surcharge of "R$ NaN,undefined".
function toNumber(v: unknown): number {
  if (typeof v === 'number') return v
  if (typeof v !== 'string') return NaN
  const clean = v
    .trim()
    .replace(/[R$\s]/g, '')
    .replace(/\.(?=\d{3}\b)/g, '')
    .replace(',', '.')
  return clean ? Number(clean) : NaN
}

function surchargeLabel(v: ApiVariation): string {
  const valor = toNumber(v.valor)
  if (!Number.isFinite(valor) || valor === 0) return ''
  const money = brl(valor)
  if (v.cobranca === 0 || v.cobranca === undefined) return ` (+${money}/un)`
  // 1 = per m², as the site's own price script reads it (custoVariacoes in
  // Imprimastore's carrinho.js: 0 unidade, 1 metro, 2 fixo, 3 a cada qtde).
  // Ilhós on the Backdrop is +R$ 5,00/m²; calcular_metro_quadrado adds it.
  if (v.cobranca === 1) return ` (+${money}/m²)`
  if (v.cobranca === 2) return ` (+${money} FIXO)`
  return ` (+${money} A CONFIRMAR)`
}

// The fields of the live product API that matter here. It returns ~75 per
// product (tax codes, SEO, stock, shipping dimensions); these are the ones an
// assistant quoting a price actually needs.
interface ApiProduct {
  id: number
  // The parent product this variant belongs to. Variants of one product (the
  // same sticker in ten sizes) share it, and it is usually where a price table
  // is edited in the shop's admin — so /precos-suspeitos reports both.
  pai?: number
  titulo: string
  material?: string
  revestimento?: string
  acabamento?: string
  extras?: string
  formato?: string
  prazo?: string
  cores?: string
  categoria?: string
  subcategoria?: string
  secao?: string
  descricao_curta?: string
  preco?: ApiPrice[]
  variacoes?: ApiVariation[]
  // Shop-side flags. `arquivado` filters the catalog (isArchived); the rest
  // are shown by the /produtos diagnostic.
  visivel?: unknown
  mostrar?: unknown
  arquivado?: unknown
  url?: unknown
}

interface CatalogEntry {
  category: string
  subcategory: string
  heading: string
  body: string
  // Present when this entry came from the live API. Then the spec fields and
  // the option groups are stated by the source, so nothing has to be inferred
  // by comparing sibling entries.
  api?: ApiProduct
}

function parseCatalog(text: string): CatalogEntry[] {
  const entries: CatalogEntry[] = []
  let category = ''
  let subcategory = ''
  let current: CatalogEntry | null = null

  for (const line of text.split('\n')) {
    if (line.startsWith('#### Subcategoria:')) {
      subcategory = line.replace('#### Subcategoria:', '').trim()
      current = null
    } else if (line.startsWith('### ')) {
      current = { category, subcategory, heading: line.replace(/^###\s*/, '').trim(), body: '' }
      entries.push(current)
    } else if (line.startsWith('## ')) {
      category = line.replace(/^##\s*/, '').trim()
      // Reset: a category with no subcategory headers of its own (cartões de
      // visita, impressão foto) was inheriting the last one seen, which filed
      // every business card under "wind-banner" and broke the grouping of a
      // product with its own variations.
      subcategory = ''
      current = null
    } else if (line.startsWith('#')) {
      current = null
    } else if (current) {
      current.body += (current.body ? '\n' : '') + line
    }
  }

  return entries
}

// The static snapshot. Kept as the fallback: if the live API is unreachable at
// boot, the assistant still answers from this instead of going blind.
const STATIC_ENTRIES = parseCatalog(AI_CATALOG)

// Mutable because the live catalog replaces it once the API responds, and again
// on each refresh. Everything downstream (search, siblings, facts) reads this.
let CATALOG_ENTRIES = STATIC_ENTRIES

// Compact overview (categories + subcategories only) so the AI knows what
// exists without paying for the full product list.
function buildOverview(entries: CatalogEntry[]): string {
  const byCategory = new Map<string, Set<string>>()
  for (const e of entries) {
    if (!byCategory.has(e.category)) byCategory.set(e.category, new Set())
    if (e.subcategory) byCategory.get(e.category)!.add(e.subcategory)
  }
  const lines: string[] = []
  for (const [cat, subs] of byCategory) {
    lines.push(`- ${cat}: ${[...subs].join(', ')}`)
  }
  return lines.join('\n')
}

let CATALOG_OVERVIEW = buildOverview(CATALOG_ENTRIES)

function normalize(s: string): string {
  return s
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    // Hyphens split words for search purposes ("roll-up" vs the catalog's
    // "Roll Up") without this \u2014 a real gap found in testing: instrucoes.md
    // tells the assistant to search exactly the term "roll-up", which matched
    // nothing because the catalog spells it with a space. Folding hyphens into
    // spaces makes both spellings equivalent everywhere normalize() is used.
    .replace(/-/g, ' ')
}

// --- What is a real choice, and what already comes fixed ---
//
// The recurring bug in production was always the same shape: the assistant
// offering as a choice something that is simply how the product is made. It
// asked "4x0 ou 4x4?" for a Backdrop that only exists in 4x0; "frente ou frente
// e verso?" for a sticker printed on one side; "quer bast\u00e3o e cordinha?" for a
// Banner that always ships with it. Prompt rules only reduced how often it
// guessed wrong, because the raw catalog text gives it nothing to tell the two
// apart. So the search result now states it outright, per product: these fields
// are FIXED, and these are the only real choices \u2014 the ones on the "Op\u00e7\u00f5es:"
// line, plus whatever genuinely differs between sibling entries of the same
// product (Banner's eight sizes, for instance).

const SPEC_KEYS = ['Formato', 'Material', 'Acabamento', 'Cores/Impress\u00e3o', 'Prazo']

interface EntryFacts {
  specs: Map<string, string>
  options: string
  priceLines: string[]
  simplePrice: string
}

function parseFacts(e: CatalogEntry): EntryFacts {
  const specs = new Map<string, string>()
  const priceLines: string[] = []
  let options = ''
  let simplePrice = ''

  for (const rawLine of e.body.split('\n')) {
    const line = rawLine.replace(/^\s*-\s*/, '').trim()
    if (!line) continue
    if (line.startsWith('Op\u00e7\u00f5es:')) {
      options = line.replace('Op\u00e7\u00f5es:', '').trim()
    } else if (/^(Pre\u00e7o|Desconto|Limites)/i.test(line)) {
      priceLines.push(line)
      const m = line.match(/^Pre\u00e7o:\s*(R\$\s*[\d.,]+)/i)
      if (m) simplePrice = m[1]
    } else if (line.includes(':')) {
      for (const part of line.split('|')) {
        const idx = part.indexOf(':')
        if (idx === -1) continue
        const key = part.slice(0, idx).trim()
        const value = part.slice(idx + 1).trim()
        if (SPEC_KEYS.includes(key) && value) specs.set(key, value)
      }
    }
  }
  return { specs, options, priceLines, simplePrice }
}

let FACTS = new Map<CatalogEntry, EntryFacts>()

// Sibling entries = the same product under different codes/sizes. A spec that
// changes across them is a genuine choice the customer gets to make; one that
// holds steady across all of them is just how the product is.
const productBaseName = (h: string) =>
  h
    .replace(/\s*\([0-9A-Za-z]+\)\s*$/, '')
    .replace(/\s*[-\u2013]?\s*\d+([.,]\d+)?\s*x\s*\d+([.,]\d+)?\s*(mm|cm|m)?\s*$/i, '')
    .replace(/\s*[-\u2013]?\s*\d+([.,]\d+)?\s*(mm|cm|m)\s*$/i, '')
    .trim()

let SIBLINGS = new Map<string, CatalogEntry[]>()
// Live-API registrations grouped by identical spec sheet (see apiSpecKey).
let API_TWINS = new Map<string, ApiProduct[]>()

function siblingsOf(e: CatalogEntry): CatalogEntry[] {
  return SIBLINGS.get(`${e.category}/${e.subcategory}/${normalize(productBaseName(e.heading))}`) ?? [e]
}

// Rebuilds the derived indexes whenever the catalog is replaced.
//
// Everything is built into locals first and only then published, all four at
// once. The previous version assigned CATALOG_ENTRIES before building the
// indexes, so a throw partway through (a product whose `titulo` is not a
// string, say) left the new products live against an empty SIBLINGS map and a
// stale overview — and every later search threw until the next refresh, six
// hours away. Now a throw leaves the previous catalog completely untouched.
function indexCatalog(entries: CatalogEntry[]): void {
  const facts = new Map<CatalogEntry, EntryFacts>()
  for (const e of entries) facts.set(e, parseFacts(e))

  const siblings = new Map<string, CatalogEntry[]>()
  for (const e of entries) {
    const key = `${e.category}/${e.subcategory}/${normalize(productBaseName(e.heading))}`
    if (!siblings.has(key)) siblings.set(key, [])
    siblings.get(key)!.push(e)
  }

  const twins = new Map<string, ApiProduct[]>()
  for (const e of entries) {
    if (!e.api) continue
    const key = apiSpecKey(e.api)
    if (!twins.has(key)) twins.set(key, [])
    twins.get(key)!.push(e.api)
  }

  const overview = buildOverview(entries)

  CATALOG_ENTRIES = entries
  FACTS = facts
  SIBLINGS = siblings
  API_TWINS = twins
  CATALOG_OVERVIEW = overview
}

indexCatalog(STATIC_ENTRIES)

// Only collapses values that are literally the same thing typed differently
// ("8 x8 cm" vs "8 x 8 cm"). Deliberately NOT fuzzy: an earlier version scored
// word overlap and merged 4x0, 4x1 and 4x4 into one value, because all three
// phrasings share "colorido frente verso" — erasing a real choice. The
// different-wording case (Banner's two ways of saying bastão e cordinha) is
// handled below by checking whether the field is decided by another one.
function sameValue(a: string, b: string): boolean {
  const clean = (s: string) =>
    normalize(s).replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim().replace(/ /g, '')
  return clean(a) === clean(b)
}

// Which spec keys actually vary between siblings, and the values on offer.
function realVariations(e: CatalogEntry): Array<{ key: string; values: string[] }> {
  const group = siblingsOf(e)
  if (group.length < 2) return []
  const out: Array<{ key: string; values: string[] }> = []
  for (const key of SPEC_KEYS) {
    if (key === 'Prazo') continue // production time isn't something the customer picks
    const distinct: Array<{ value: string; price: string }> = []
    for (const sib of group) {
      const v = FACTS.get(sib)?.specs.get(key)
      if (!v) continue
      if (distinct.some((d) => sameValue(d.value, v))) continue
      distinct.push({ value: v, price: FACTS.get(sib)?.simplePrice ?? '' })
    }
    if (distinct.length > 1) {
      out.push({ key, values: distinct.map((d) => (d.price ? `${d.value} (${d.price})` : d.value)) })
    }
  }

  // Drop keys the customer doesn't actually get to pick. Every Banner size
  // carries its own wording of the same finish, so "Acabamento" looks like it
  // varies — but pick the size and the finish is already decided. When one key
  // is fully determined by another, it is a description of that version, not a
  // separate question to ask.
  const determined = (key: string, by: string): boolean => {
    const map = new Map<string, string>()
    for (const sib of group) {
      const k = FACTS.get(sib)?.specs.get(key)
      const b = FACTS.get(sib)?.specs.get(by)
      if (!k || !b) continue
      const prev = map.get(b)
      if (prev && !sameValue(prev, k)) return false
      if (!prev) map.set(b, k)
    }
    return map.size > 1
  }
  return out.filter((v) => !out.some((other) => other.key !== v.key && determined(v.key, other.key)))
}

// The snapshot holds entries with an identical spec sheet but different price
// tables — "Cartão de visita Promocional 9x5cm Couchê 300g 4x1" exists at both
// R$ 104,90 and R$ 114,90 for 1000un. The export dropped whatever column told
// them apart (the site also asks for revestimento and acabamento), so from here
// they are indistinguishable and picking one would be a coin flip on the
// customer's money. Say so instead.
function conflictingPrices(e: CatalogEntry): string[] {
  const f = FACTS.get(e)
  if (!f) return []
  const sig = (x: CatalogEntry) =>
    SPEC_KEYS.map((k) => normalize(FACTS.get(x)?.specs.get(k) ?? '')).join('|')
  const mine = sig(e)
  const others = siblingsOf(e).filter((s) => s !== e && sig(s) === mine)
  const priceOf = (x: CatalogEntry) => (FACTS.get(x)?.priceLines ?? []).join(' ')
  const distinct = new Set<string>()
  for (const o of others) {
    const p = priceOf(o)
    if (p && p !== priceOf(e)) distinct.add(p)
  }
  return [...distinct]
}

// --- Live catalog from the Quick Gráfica API ---
//
// The static snapshot was the root of the worst bugs: prices months out of date
// (1000 business cards quoted at R$ 104,90–149,90 when the real price is
// R$ 99,70), six indistinguishable copies of the same product with conflicting
// price tables, and no revestimento/acabamento columns at all — the very fields
// that told those copies apart. The API has all of it, first-hand: spec fields
// separate, quantity tiers as data, and option groups stated explicitly instead
// of inferred. 730 products over 8 pages of 100.

const API_PAGE_LIMIT = 20 // generous stop; the API reports 8

// Products still registered in the shop's API that the business does not sell
// any more. "Banner Padrão" (Lona 280g) competed with the real Banner (Lona
// 380g, one product with nine formatos) and the assistant quoted its old
// prices. Compared after normalize(), so accents and case don't matter.
const PRODUTOS_DESCARTADOS = new Set(['banner padrao', 'banner metro quadrado', 'lona impressa / backdrop'])

// Archived in the shop's admin (arquivado = 1): off the site, so off the
// assistant too. Checked against live data — the old Faixa, PVC / PS and
// Rótulo m² entries all carry it; every active product has 0.
function isArchived(p: ApiProduct): boolean {
  const a = p.arquivado
  return a === 1 || a === '1' || a === true
}

// Ticked "Oculto" under "Onde o produto ficará visível?" in the shop's admin,
// which the API reports as 5 in `visivel` (checked against the admin on
// 04/10/2026: product 677, a Mother's Day mug, has only Oculto ticked and
// carries exactly [5]; a product with every other box ticked carries 0-4).
// Hidden means the shop took it off sale without deleting it — eleven seasonal
// products at the time — and the assistant was still offering them, because
// only `arquivado` was checked. The value arrives as an array from the API and
// as "2,3" in the shop's CSV export, so both are read.
function isHidden(p: ApiProduct): boolean {
  const v = p.visivel
  const list: unknown[] = Array.isArray(v) ? v : typeof v === 'string' ? v.split(',') : v == null ? [] : [v]
  return list.some((x) => String(x).trim() === '5')
}

// Two registrations with an identical spec sheet and different price tables.
// "Cartão de visita Premium" 9x5cm, Couchê 300g, laminação fosca frente e
// verso, 4x4 exists as id 60 (1000un R$ 189,90 — the one the site sells) and as
// id 526 (1000un R$ 105,00). The assistant quoted R$ 105,00 and, asked by the
// customer to double-check, confirmed it: from where it stood the number really
// was in the system. Nothing in the data says which registration is the right
// one, so neither is quoted and the price goes to the team — the same rule the
// snapshot path already applies through conflictingPrices().
//
// Every spec field takes part in the key, including acabamento and extras:
// "Folhas soltas" vs "Blocado" or "Sem Enchimento" vs "Com Enchimento" are
// different products with rightly different prices, not conflicts.
function apiSpecKey(p: ApiProduct): string {
  return [p.titulo, p.formato, p.material, p.revestimento, p.cores, p.acabamento, p.extras]
    .map((v) => normalize(String(v ?? '')).replace(/\s+/g, ' ').trim())
    .join('|')
}

function apiPriceText(p: ApiProduct): string {
  return priceTiers(p).map(tierLabel).join('; ') || priceRules(p)
}

// The other registrations of this exact product that carry a different price.
// (API_TWINS is declared up with SIBLINGS: indexCatalog() runs at module load,
// before execution reaches this point, and assigns it.)
function apiPriceConflicts(p: ApiProduct): ApiProduct[] {
  const mine = apiPriceText(p)
  return (API_TWINS.get(apiSpecKey(p)) ?? []).filter((o) => o !== p && apiPriceText(o) !== mine)
}

function apiConflictWarning(p: ApiProduct): string {
  const outros = apiPriceConflicts(p)
  if (!outros.length) return ''
  return (
    `⚠️ PREÇO EM CONFLITO: o catálogo tem outra(s) tabela(s) de preço para exatamente esta mesma ficha — ${outros.map((o) => apiPriceText(o) || 'sem preço').join(' | ')}. ` +
    'NÃO escolha uma delas e NÃO dê valor fechado. Diga ao cliente que confirma o preço exato desse item com a equipe antes de fechar.'
  )
}
const CATALOG_REFRESH_MS = 6 * 60 * 60 * 1000

// `preco` and `variacoes` are arrays for most products but not all — some come
// back as an object keyed by id, and some as an empty string. Blindly calling
// .filter on those crashed the whole import, so every read goes through here.
function asArray<T>(v: unknown): T[] {
  if (Array.isArray(v)) return v as T[]
  if (v && typeof v === 'object') return Object.values(v as Record<string, T>)
  return []
}

// Records the odd shapes seen during an import, so the next look at
// /catalogo-status says what they actually were instead of guessing again.
let shapeNotes: string[] = []

function noteShape(field: string, value: unknown): void {
  if (Array.isArray(value) || value == null || value === '') return
  const desc = `${field}: ${typeof value}${typeof value === 'object' ? ` com chaves ${Object.keys(value as object).slice(0, 5).join(',')}` : ` = ${String(value).slice(0, 40)}`}`
  if (shapeNotes.length < 10 && !shapeNotes.includes(desc)) shapeNotes.push(desc)
}

// --- m²-priced products ---
//
// Products sold by area (Banner Personalizado, Backdrop / Lona, Adesivo Vinil
// Metro Quadrado, Tecido, Faixa, Placa PVC...) arrive as
//   preco = { "0": { preco_metro, preco_min, largura_max, altura_max, ... },
//             "regras": [ {produto, apartir, desconto_tipo, desconto_valor}, ... ] }
// The numbered entry IS the live price per m². `regras` is the shop's WHOLE
// volume-discount table — ~290 rows covering ~60 products — repeated on every
// m² product. The previous reading had it backwards: it threw away the entry
// with preco_metro, then handed the assistant the first 300 characters of the
// discount table, which belonged to other products. So no m² product ever had
// a usable price (Banner 90x120cm: "o valor base por m² não veio").

interface M2Discount {
  apartir: number
  tipo: number
  valor: number
}

interface M2Config {
  precoMetro: number
  precoMin: number
  larguraMaxCm: number
  alturaMaxCm: number
  descontos: M2Discount[]
  // "individual": 1 = minimum charge and discount step per piece (Backdrop),
  // 0 = per order. "tipo": 1 = priced by linear metre (height only).
  // Both read the way the site's carrinho.js reads them; absent = 1 and 0.
  individual: boolean
  linear: boolean
}

function m2Config(p: ApiProduct): M2Config | null {
  const raw = p.preco as unknown
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const obj = raw as Record<string, unknown>
  for (const [k, v] of Object.entries(obj)) {
    if (k === 'regras' || !v || typeof v !== 'object') continue
    const t = v as Record<string, unknown>
    const precoMetro = toNumber(t.preco_metro)
    if (!Number.isFinite(precoMetro) || precoMetro <= 0) continue
    const regras = Array.isArray(obj.regras) ? (obj.regras as Array<Record<string, unknown>>) : []
    const descontos = regras
      .filter((r) => Number(r?.produto) === Number(p.id))
      .map((r) => ({ apartir: toNumber(r.apartir), tipo: toNumber(r.desconto_tipo), valor: toNumber(r.desconto_valor) }))
      .filter((d) => Number.isFinite(d.apartir) && Number.isFinite(d.valor) && d.valor > 0)
      .sort((a, b) => a.apartir - b.apartir)
    const precoMin = toNumber(t.preco_min)
    const larguraMax = toNumber(t.largura_max)
    const alturaMax = toNumber(t.altura_max)
    return {
      precoMetro,
      precoMin: Number.isFinite(precoMin) && precoMin > 0 ? precoMin : 0,
      larguraMaxCm: Number.isFinite(larguraMax) && larguraMax > 0 ? larguraMax : 0,
      alturaMaxCm: Number.isFinite(alturaMax) && alturaMax > 0 ? alturaMax : 0,
      descontos,
      individual: t.individual == null || String(t.individual) !== '0',
      linear: String(t.tipo ?? '0') === '1',
    }
  }
  return null
}

// desconto_tipo as the site applies it (descontoMt in carrinho.js): 1 = that
// many reais off each m², anything else = a percentage off the m² price. The
// relay read 1 as a percentage until 09/11 — Backdrop from 10 m² is R$ 4,00
// off the m² (R$ 64 → R$ 60), not 4%.
function m2DiscountLabel(d: M2Discount): string {
  const v = String(d.valor).replace('.', ',')
  return d.tipo === 1 ? `a partir de ${d.apartir} m²: R$ ${v} a menos por m²` : `a partir de ${d.apartir} m²: ${v}% no m²`
}

// The m² price after the discount step reached by `area` (last step wins).
function m2Descontado(cfg: M2Config, valMetro: number, area: number): { valor: number; faixa?: M2Discount } {
  let faixa: M2Discount | undefined
  for (const d of cfg.descontos) if (area >= d.apartir) faixa = d
  if (!faixa) return { valor: valMetro }
  const desconto = faixa.tipo === 1 ? faixa.valor : valMetro * (faixa.valor / 100)
  const valor = valMetro - desconto
  return valor > 0 ? { valor, faixa } : { valor: valMetro }
}

// Surcharges of the options the customer picked, split by how each is charged.
interface M2Extras {
  metro: number
  unidade: number
  fixo: number
  linhas: string[]
  aConfirmar: string[]
}

// One area quote, computed here rather than by the model: the arithmetic
// (cm → m², minimum charge, width limit, options, discount) is exactly what an
// LLM gets wrong. Follows the site's own calculation (Imprimastore carrinho.js)
// step by step, so the quote matches what the customer sees at checkout.
function quoteM2(
  cfg: M2Config,
  larguraCm: number,
  alturaCm: number,
  quantidade: number,
  extras: M2Extras = { metro: 0, unidade: 0, fixo: 0, linhas: [], aConfirmar: [] },
): { ok: boolean; texto: string } {
  if (![larguraCm, alturaCm, quantidade].every((n) => Number.isFinite(n) && n > 0)) {
    return { ok: false, texto: 'Medidas ou quantidade inválidas — confirme largura, altura (em cm) e quantidade com o cliente.' }
  }
  const menor = Math.min(larguraCm, alturaCm)
  if (cfg.larguraMaxCm && menor > cfg.larguraMaxCm) {
    return {
      ok: false,
      texto: `Esse produto tem largura máxima de ${cfg.larguraMaxCm}cm e as duas medidas pedidas (${larguraCm}x${alturaCm}cm) passam disso. Não cote: explique o limite e ofereça dividir em partes ou encaminhar pra equipe.`,
    }
  }
  const L = larguraCm / 100
  const A = alturaCm / 100
  const area = L * A
  const fmtM2 = (n: number) => n.toFixed(4).replace(/0+$/, '').replace(/\.$/, '').replace('.', ',')
  const r2 = (n: number) => Math.round(n * 100) / 100

  const valMetroCheio = cfg.precoMetro + extras.metro
  const areaDesconto = cfg.individual ? area : area * quantidade
  const { valor: valMetro, faixa } = m2Descontado(cfg, valMetroCheio, areaDesconto)
  const medida = cfg.linear ? A : area

  let pecas: number
  let porPeca: number | undefined
  let usouMinimo = false
  if (cfg.individual) {
    const calc = medida * valMetro
    usouMinimo = calc < cfg.precoMin
    porPeca = Math.max(calc, cfg.precoMin)
    pecas = porPeca * quantidade
  } else {
    pecas = medida * quantidade * valMetro
    usouMinimo = pecas < cfg.precoMin
    if (usouMinimo) pecas = cfg.precoMin
  }
  const total = r2(pecas + extras.unidade * quantidade + extras.fixo)

  const linhas = [
    cfg.linear ? `Medida: ${larguraCm}x${alturaCm}cm — cobrado por metro linear (${fmtM2(A)} m de altura)` : `Medida: ${larguraCm}x${alturaCm}cm = ${fmtM2(area)} m² por peça`,
    `Preço por m²: ${brl(cfg.precoMetro)}${cfg.precoMin ? ` (mínimo ${cfg.individual ? 'por peça' : 'por pedido'}: ${brl(cfg.precoMin)})` : ''}`,
    ...extras.linhas,
  ]
  if (faixa) linhas.push(`Desconto progressivo (${m2DiscountLabel(faixa)}): m² sai a ${brl(valMetro)}`)
  if (porPeca !== undefined) {
    linhas.push(usouMinimo ? `Valor por peça: ${brl(r2(porPeca))} (abaixo do mínimo — vale o mínimo)` : `Valor por peça: ${brl(r2(porPeca))}`)
  } else if (usouMinimo) {
    linhas.push(`O pedido ficou abaixo do mínimo — vale o mínimo de ${brl(cfg.precoMin)}`)
  }
  if (quantidade > 1) linhas.push(`Quantidade: ${quantidade}`)
  linhas.push(`TOTAL: ${brl(total)}`)
  if (extras.aConfirmar.length) {
    linhas.push(`⚠️ Estas opções têm acréscimo que a equipe confirma (não some você): ${extras.aConfirmar.join('; ')}. Dê o TOTAL acima como valor sem elas.`)
  }
  linhas.push('Ao cliente, dê só o produto, a medida, as opções e o valor — não mostre a conta de m².')
  return { ok: true, texto: linhas.join('\n') }
}

// Finds the options the customer chose among the product's variations and
// sums their surcharges by charge type. Names are matched loosely ("ilhos",
// "Ilhós nas extremidades"); an option name the product doesn't have is said
// so instead of silently priced at zero.
function m2Opcoes(p: ApiProduct, escolhidas: string[]): M2Extras & { naoAchei: string[] } {
  const out = { metro: 0, unidade: 0, fixo: 0, linhas: [] as string[], aConfirmar: [] as string[], naoAchei: [] as string[] }
  const variacoes = asArray<ApiVariation>(p.variacoes).filter((v) => v?.nome)
  for (const pedida of escolhidas) {
    const alvo = normalize(pedida).replace(/[^a-z0-9]+/g, ' ').trim()
    if (!alvo) continue
    const palavras = alvo.split(' ').filter((w) => w.length > 2)
    const v =
      variacoes.find((x) => normalize(x.nome).replace(/[^a-z0-9]+/g, ' ').trim() === alvo) ??
      variacoes.find((x) => {
        const nome = normalize(x.nome).replace(/[^a-z0-9]+/g, ' ')
        return palavras.length > 0 && palavras.every((w) => nome.includes(w))
      })
    if (!v) {
      out.naoAchei.push(pedida)
      continue
    }
    const valor = toNumber(v.valor)
    if (!Number.isFinite(valor) || valor === 0) {
      out.linhas.push(`Opção ${v.nome}: sem acréscimo`)
    } else if (v.cobranca === 1) {
      out.metro += valor
      out.linhas.push(`Opção ${v.nome}: +${brl(valor)} por m²`)
    } else if (v.cobranca === 0 || v.cobranca === undefined) {
      out.unidade += valor
      out.linhas.push(`Opção ${v.nome}: +${brl(valor)} por peça`)
    } else if (v.cobranca === 2) {
      out.fixo += valor
      out.linhas.push(`Opção ${v.nome}: +${brl(valor)} uma vez no pedido`)
    } else {
      out.aConfirmar.push(`${v.nome} (+${brl(valor)})`)
    }
  }
  return out
}

// --- Price comparison across a whole product family ---
//
// A search returns a handful of entries ranked by word match, not by price, so
// "o mais em conta" was answered from whatever came first: 1000 panfletos
// 10x15cm quoted at R$ 400,00 when the same size exists at R$ 198,00, and
// 10x14cm — practically the same flyer — at R$ 139,90. This looks at every
// entry of the family, prices each one at the customer's exact quantity, and
// returns the cheapest in the requested size plus cheaper sizes close to it.

function priceAtQty(tiers: PriceTier[], q: number): number | null {
  for (const t of tiers) if (!t.perUnit && t.min === q) return t.price
  for (const t of tiers) if (t.perUnit && q >= t.min && q <= t.max) return Math.round(t.price * q * 100) / 100
  return null
}

function dimsOf(formato: string): [number, number] | null {
  const d = extractDimsCm(formato)[0]
  const m = d?.match(/^([\d.]+)x([\d.]+)cm$/)
  if (!m) return null
  const a = Number(m[1])
  const b = Number(m[2])
  return a <= b ? [a, b] : [b, a]
}

function compararPrecos(termo: string, larguraCm: number, alturaCm: number, quantidade: number): string {
  if (![larguraCm, alturaCm, quantidade].every((n) => Number.isFinite(n) && n > 0)) {
    return 'Informe largura, altura (cm) e quantidade válidas.'
  }
  const stems = normalize(termo)
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length > 2 && !['de', 'para', 'com'].includes(w))
    .map((w) => w.replace(/s$/, ''))
  if (!stems.length) return 'Informe o tipo de produto, ex: "panfleto", "cartao de visita".'

  const family = CATALOG_ENTRIES.filter(
    (e) => e.api?.formato && stems.every((s) => normalize(e.heading).includes(s)),
  )
  if (!family.length) return `Nenhum produto com formato encontrado para "${termo}". Use buscar_catalogo.`

  // Keep the family's main category only. That drops seasonal copies (a Dia
  // das Mães flyer at promotional price, filed under another category) while
  // keeping real products whose subcategory was left blank in the shop — the
  // 10x15cm Promocional is one, and it is the only 10x15 sold in 500un.
  const count = new Map<string, number>()
  for (const e of family) count.set(e.category, (count.get(e.category) ?? 0) + 1)
  const mainCat = [...count].sort((a, b) => b[1] - a[1])[0]?.[0]
  const pool = family.filter((e) => e.category === mainCat)

  const want: [number, number] = larguraCm <= alturaCm ? [larguraCm, alturaCm] : [alturaCm, larguraCm]
  const tam = `${want[0]}x${want[1]}cm`
  const near = (d: [number, number]) =>
    Math.abs(d[0] - want[0]) / want[0] <= 0.15 && Math.abs(d[1] - want[1]) / want[1] <= 0.15

  type Cand = { e: CatalogEntry; dims: [number, number]; exact: boolean; tiers: PriceTier[] }
  const cands: Cand[] = []
  for (const e of pool) {
    const dims = dimsOf(e.api!.formato!)
    if (!dims) continue
    const exact = dims[0] === want[0] && dims[1] === want[1]
    if (!exact && !near(dims)) continue
    cands.push({ e, dims, exact, tiers: priceTiers(e.api!) })
  }
  if (!cands.length) return `Nenhum ${termo} em ${tam} ou tamanho próximo. Use buscar_catalogo.`

  const lados = (e: CatalogEntry) => (e.api?.cores ?? '').match(/\b\dx\d\b/)?.[0] ?? ''
  const desc = (e: CatalogEntry, preco: number, suspeito: boolean) => {
    const p = e.api!
    return `${brl(preco)} — ${e.heading} | ${p.material ?? ''} | ${p.cores ?? ''}${suspeito ? ' | ⚠️ preço suspeito, não use' : ''}`
  }

  // Everything priced at one quantity: the requested size ranked by price,
  // and nearby sizes that beat the requested size with the same print sides.
  const bloco = (q: number, titulo: string): string[] => {
    type Row = { e: CatalogEntry; dims: [number, number]; preco: number; suspeito: boolean }
    const exatos: Row[] = []
    const proximos: Row[] = []
    for (const c of cands) {
      const preco = priceAtQty(c.tiers, q)
      if (preco == null) continue
      const suspeito = tierWarning(c.tiers).includes(`${q}un`) || apiPriceConflicts(c.e.api!).length > 0
      ;(c.exact ? exatos : proximos).push({ e: c.e, dims: c.dims, preco, suspeito })
    }
    exatos.sort((a, b) => a.preco - b.preco)
    const out: string[] = [titulo]
    if (exatos.length) {
      out.push(`No tamanho pedido (${tam}), do mais barato pro mais caro:`)
      for (const r of exatos.slice(0, 5)) out.push(`- ${desc(r.e, r.preco, r.suspeito)}`)
    } else {
      out.push(`Nenhum ${tam} vendido em ${q}un.`)
    }
    const ref = new Map<string, number>()
    for (const r of exatos) if (!r.suspeito && !ref.has(lados(r.e))) ref.set(lados(r.e), r.preco)
    const porTam = new Map<string, Row>()
    for (const r of proximos.filter((r) => !r.suspeito).sort((a, b) => a.preco - b.preco)) {
      const base = ref.get(lados(r.e))
      // Cheaper than the same print sides in the requested size — or the only
      // way to get these print sides at this quantity at all.
      if (base !== undefined && r.preco >= base) continue
      // With no same-sides reference, only offer it when the print sides are
      // actually known — otherwise a PVC card (no 4x0/4x4 info) shows up as
      // the "alternative" to a paper one.
      if (base === undefined && exatos.length) {
        // Only a genuine same-product alternative: standard print sides, and
        // not a different kind of product priced several times higher (a PVC
        // card at R$ 349,90 is not an "option" next to a R$ 79,90 paper one).
        if (!/^[14]x[014]$/.test(lados(r.e))) continue
        if (r.preco > exatos[0].preco * 2) continue
      }
      const k = `${r.dims[0]}x${r.dims[1]}|${lados(r.e)}`
      if (!porTam.has(k)) porTam.set(k, r)
    }
    if (porTam.size) {
      out.push(
        exatos.length
          ? 'Tamanhos próximos que valem oferecer (comparados com o mesmo tipo de impressão):'
          : `Tamanhos próximos vendidos em ${q}un:`,
      )
      for (const r of [...porTam.values()].slice(0, 5)) {
        const base = ref.get(lados(r.e))
        const eco =
          base !== undefined
            ? ` — economia de ${brl(base - r.preco)} (${Math.round((1 - r.preco / base) * 100)}% a menos que ${tam} ${lados(r.e)} por ${brl(base)})`
            : exatos.length
              ? ` — não existe ${tam} ${lados(r.e)} em ${q}un; esta é a alternativa com essa impressão`
              : ''
        out.push(`- ${r.dims[0]}x${r.dims[1]}cm: ${desc(r.e, r.preco, false)}${eco}`)
      }
    }
    return out
  }

  // Which quantities the requested size (or, failing that, the nearby ones)
  // is actually sold in — the tiers that exist around the customer's number.
  const qtdsDe = (cs: Cand[]) => {
    const qs = new Set<number>()
    for (const c of cs) for (const t of c.tiers) if (!t.perUnit) qs.add(t.min)
    return [...qs].sort((a, b) => a - b)
  }
  const temPreco = (q: number, cs: Cand[]) => cs.some((c) => priceAtQty(c.tiers, q) != null)
  const exatosCands = cands.filter((c) => c.exact)

  const out: string[] = [`Comparação para ${quantidade}un de ${tam} (${termo}):`]
  if (temPreco(quantidade, exatosCands)) {
    out.push(...bloco(quantidade, `QUANTIDADE PEDIDA (${quantidade}un):`))
  } else {
    const base = exatosCands.length ? exatosCands : cands
    const qs = qtdsDe(base)
    const abaixo = qs.filter((q) => q < quantidade).pop()
    const acima = qs.find((q) => q > quantidade)
    out.push(
      `${quantidade}un NÃO É UMA FAIXA vendida${exatosCands.length ? ` no ${tam}` : ''}. Não calcule proporcional: ofereça as faixas mais próximas listadas a seguir${
        temPreco(quantidade, cands) ? ', e os tamanhos próximos que existem nessa quantidade' : ''
      }.`,
    )
    if (temPreco(quantidade, cands)) out.push('', ...bloco(quantidade, `EM ${quantidade}un (só tamanhos próximos):`))
    if (abaixo) out.push('', ...bloco(abaixo, `FAIXA MAIS PRÓXIMA ABAIXO: ${abaixo}un`))
    if (acima) out.push('', ...bloco(acima, `FAIXA MAIS PRÓXIMA ACIMA: ${acima}un`))
    if (!abaixo && !acima) out.push('Nenhuma faixa encontrada. Use buscar_catalogo.')
  }

  // A seller's nudge: when the next tier up costs little more, say so. The
  // next quantity comes from the option actually being quoted (its own table),
  // not from whichever line happens to sell an odd quantity like 1035un; the
  // price there is the cheapest the requested size has at that quantity.
  if (temPreco(quantidade, exatosCands)) {
    const precoEm = (c: Cand, q: number) => priceAtQty(c.tiers, q) ?? Infinity
    const principal = [...exatosCands].sort((a, b) => precoEm(a, quantidade) - precoEm(b, quantidade))[0]
    const prox = principal.tiers
      .filter((t) => !t.perUnit && t.min > quantidade)
      .map((t) => t.min)
      .sort((a, b) => a - b)[0]
    if (prox) {
      const agora = precoEm(principal, quantidade)
      const depois = Math.min(...exatosCands.map((c) => precoEm(c, prox)))
      if (Number.isFinite(agora) && Number.isFinite(depois) && depois <= agora * 1.35) {
        out.push(
          '',
          depois <= agora
            ? `PRÓXIMA FAIXA: ${prox}un do ${tam} a partir de ${brl(depois)} — MAIS BARATO que ${quantidade}un (${brl(agora)}), levando ${prox - quantidade} unidades a mais. Mencione isso ao cliente.`
            : `PRÓXIMA FAIXA: ${prox}un do ${tam} a partir de ${brl(depois)} — só ${brl(depois - agora)} a mais que ${quantidade}un, por ${prox - quantidade} unidades a mais. Vale mencionar em uma frase.`,
        )
      }
    }
  }

  out.push(
    '',
    'Compare só opções com os mesmos lados de impressão (4x0, 4x1, 4x4) se o cliente já disse o que quer. Os valores são o preço base, sem acabamentos extras.',
  )
  return out.join('\n')
}

// Every m²-priced product in the live catalog, with its config.
function m2Products(): Array<{ e: CatalogEntry; p: ApiProduct; cfg: M2Config }> {
  const out: Array<{ e: CatalogEntry; p: ApiProduct; cfg: M2Config }> = []
  for (const e of CATALOG_ENTRIES) {
    if (!e.api) continue
    const cfg = m2Config(e.api)
    if (cfg) out.push({ e, p: e.api, cfg })
  }
  return out
}

// Picks the m² product the model named. Tolerant of wording ("banner
// personalizado", "lona backdrop"), but never guesses between two equally
// good matches — it lists them instead.
// 14/12 16h27: a magazine the site doesn't have (other page count, other cover
// paper), up to 30 copies, is priced from loose couchê sheets: the closed size
// takes the sheet twice its size (21x30 → A3, 15x21 → A4), each folded sheet
// is 4 pages, and each magazine adds R$ 8,00 (fold R$ 3,00 + staple and trim
// R$ 5,00). The sheet price follows the site's tier for the total sheets.
function faixasDoCorpo(body: string): Array<{ min: number; max: number; price: number; perUnit: boolean }> {
  const line = body.split('\n').find((l) => l.includes('Preço por quantidade')) ?? ''
  const out: Array<{ min: number; max: number; price: number; perUnit: boolean }> = []
  for (const m of line.matchAll(/(\d+)(?:\s*-\s*(\d+)|(\+))?un:\s*R\$\s*([\d.,]+)(\/un)?/g)) {
    const min = Number(m[1])
    const max = m[2] ? Number(m[2]) : m[3] ? Number.MAX_SAFE_INTEGER : min
    out.push({ min, max, price: parseBRL(m[4]), perUnit: !!m[5] })
  }
  return out
}
function folhaAvulsaCouche(folha: 'A3' | 'A4', gramas: number, cores: '4x4' | '4x0'): CatalogEntry | undefined {
  const fontes = [CATALOG_ENTRIES, STATIC_ENTRIES]
  for (const lista of fontes) {
    const e = lista.find((x) =>
      /folhas? avulsas?/i.test(x.heading) && /couch/i.test(x.heading) &&
      new RegExp(`Formato:\\s*${folha}\\b`, 'i').test(x.body) &&
      new RegExp(`Couch[eê]\\s*${gramas}\\s*g`, 'i').test(x.body) &&
      new RegExp(`Impress[aã]o:\\s*${cores}`, 'i').test(x.body))
    if (e) return e
  }
  return undefined
}
function precoFolha(e: CatalogEntry, folhas: number): number {
  const faixas = faixasDoCorpo(e.body).filter((f) => f.perUnit && f.min <= folhas && folhas <= f.max)
  // The 4x4 table mixes two series (30-75 R$ 5,90 next to 30-50 R$ 9,25);
  // the low one is cheaper than front-only, a likely data error. Take the
  // higher one (picked on 14/12 17h12: R$ 9,25).
  if (!faixas.length) {
    const acima = faixasDoCorpo(e.body).filter((f) => f.perUnit && f.min <= folhas).sort((a, b) => b.min - a.min)
    return acima[0]?.price ?? NaN
  }
  return Math.max(...faixas.map((f) => f.price))
}
function calcularRevistaFolha(larguraCm: number, alturaCm: number, paginas: number, quantidade: number, gramasMiolo: number, gramasCapa: number | undefined, cores: string): string {
  if (!(quantidade > 0) || !(paginas > 0)) return 'Faltam páginas ou quantidade. Pergunte ao cliente antes de calcular.'
  // 15/12: livro só sai como revista, com dobra e grampo; a capa pode ser
  // mais grossa, no máximo couchê 170g.
  if (gramasCapa && gramasCapa > 170) {
    return 'A capa mais grossa que a gente faz é couchê 170g. Ofereça a capa em 170g e calcule com ela.'
  }
  if (quantidade > 30) {
    return 'Acima de 30 revistas a Quick terceiriza. Não calcule por folha avulsa: diga que vai passar para o atendente fazer o orçamento e use chamar_equipe.'
  }
  const [menor, maior] = [Math.min(larguraCm, alturaCm), Math.max(larguraCm, alturaCm)]
  let folha: 'A3' | 'A4'
  if (menor <= 21.5 && maior <= 30.5 && menor > 15.5) folha = 'A3'
  else if (menor <= 15.5 && maior <= 21.5) folha = 'A4'
  else return `O formato ${larguraCm}x${alturaCm}cm fechado não cabe em folha A3 dobrada. Passe para o atendente com chamar_equipe.`
  // Magazines are always printed front and back (14/12 16h41).
  const cor: '4x4' = '4x4'
  void cores
  const folhasPorRevista = Math.ceil(paginas / 4)
  const capaSeparada = gramasCapa && gramasCapa !== gramasMiolo ? 1 : 0
  const folhasMiolo = (folhasPorRevista - capaSeparada) * quantidade
  const folhasCapa = capaSeparada * quantidade
  const eMiolo = folhaAvulsaCouche(folha, gramasMiolo, cor)
  const eCapa = capaSeparada ? folhaAvulsaCouche(folha, gramasCapa!, cor) : undefined
  if (!eMiolo || (capaSeparada && !eCapa)) {
    return `Não achei folha avulsa ${folha} couchê ${!eMiolo ? gramasMiolo : gramasCapa}g ${cor} no site. Passe para o atendente com chamar_equipe.`
  }
  const totalFolhas = folhasMiolo + folhasCapa
  const pMiolo = precoFolha(eMiolo, totalFolhas)
  const pCapa = eCapa ? precoFolha(eCapa, totalFolhas) : 0
  if (!Number.isFinite(pMiolo) || !Number.isFinite(pCapa)) return 'Não consegui ler o preço da folha avulsa. Passe para o atendente com chamar_equipe.'
  const acabamento = quantidade * 8
  const total = folhasMiolo * pMiolo + folhasCapa * pCapa + acabamento
  const paginasFinais = folhasPorRevista * 4
  console.log(`revista-folha: ${quantidade} × ${paginasFinais}p ${folha} ${gramasMiolo}g${capaSeparada ? ` capa ${gramasCapa}g` : ''} ${cor} — ${totalFolhas} folhas — ${brl(total)}`)
  return [
    `REVISTA POR FOLHA AVULSA (base de cálculo rápida, valor negociável):`,
    `- ${quantidade} revista(s) de ${paginasFinais} páginas, ${larguraCm}x${alturaCm}cm fechada, ${cor}, montada em folha ${folha} dobrada (4 páginas por folha).`,
    paginasFinais !== paginas ? `- ${paginas} páginas não fecham em múltiplo de 4: ficam ${paginasFinais}, com ${paginasFinais - paginas} página(s) em branco onde o cliente preferir.` : '',
    `- Miolo: ${folhasMiolo} folhas couchê ${gramasMiolo}g a ${brl(pMiolo)} = ${brl(folhasMiolo * pMiolo)}.`,
    capaSeparada ? `- Capa: ${folhasCapa} folhas couchê ${gramasCapa}g a ${brl(pCapa)} = ${brl(folhasCapa * pCapa)}.` : '',
    `- Dobra (R$ 3,00) e grampo e corte (R$ 5,00): ${quantidade} revista(s) × R$ 8,00 = ${brl(acabamento)}.`,
    `- TOTAL: ${brl(total)} (${brl(total / quantidade)} por revista).`,
    `Ao passar o valor, diga que é uma base de cálculo feita rapidamente para agilizar o atendimento e que o valor é negociável.`,
  ].filter(Boolean).join('\n')
}

function calcularMetroQuadrado(produto: string, larguraCm: number, alturaCm: number, quantidade: number, opcoes: string[] = []): string {
  const lista = m2Products()
  if (!lista.length) return 'Nenhum produto por m² disponível no catálogo agora. Não estime: diga que a equipe confirma o valor.'
  // The title decides, not the extras. Plain word counting over title +
  // formato + material picked the wrong product on 09/11: "Backdrop Lona Fosca
  // 380g" (fosca is a choice inside the plain "Backdrop / Lona") matched
  // "backdrop", "lona" AND "380g" on "Backdrop / Lona Backlight", whose
  // material is "Lona Back Light 380g" — so the plain lona lost, the model got
  // a Backlight quote, called again with the same name, and the customer got
  // "a equipe confirma" for a product with a price. Now a title word the
  // customer did not say ("backlight", "perfurada") counts against.
  const words = normalize(produto).split(/[^a-z0-9]+/).filter((w) => w.length > 1)
  const pedido = new Set(words)
  const scored = lista
    .map((x) => {
      const tituloWords = normalize(x.p.titulo).split(/[^a-z0-9]+/).filter((w) => w.length > 1)
      const resto = normalize(`${x.p.formato ?? ''} ${x.p.material ?? ''}`)
      const noTitulo = words.filter((w) => tituloWords.includes(w)).length
      const noResto = words.filter((w) => !tituloWords.includes(w) && resto.includes(w)).length
      const sobra = tituloWords.filter((w) => !pedido.has(w)).length
      const score = noTitulo * 2 + noResto - sobra * 2
      return { ...x, score, noTitulo }
    })
    .filter((x) => x.noTitulo > 0)
    // Tie on score: more of the customer's words in the title wins.
    .sort((a, b) => b.score - a.score || b.noTitulo - a.noTitulo)
  const nomes = lista.map((x) => `"${x.p.titulo}${x.p.formato ? ` ${x.p.formato}` : ''}"`).join(', ')
  if (!scored.length) return `Não achei "${produto}" entre os produtos por m². Os disponíveis são: ${nomes}. Chame de novo com um desses nomes.`
  const top = scored.filter((x) => x.score === scored[0].score && x.noTitulo === scored[0].noTitulo)
  if (top.length > 1) {
    const opts = top.map((x) => `"${x.p.titulo}${x.p.formato ? ` ${x.p.formato}` : ''}" (${brl(x.cfg.precoMetro)}/m²)`).join(', ')
    return `"${produto}" bate com mais de um produto: ${opts}. Chame de novo com o nome exato do que o cliente quer (se não souber qual, pergunte a ele).`
  }
  const alvo = top[0]
  const conflito = apiConflictWarning(alvo.p)
  if (conflito) return `Produto: ${alvo.p.titulo}${alvo.p.formato ? ` (${alvo.p.formato})` : ''}\n${conflito}`
  const extras = m2Opcoes(alvo.p, opcoes)
  const q = quoteM2(alvo.cfg, larguraCm, alturaCm, quantidade, extras)
  const opcoesFicha = asArray<ApiVariation>(alvo.p.variacoes).filter((v) => v?.nome).map((v) => v.nome)
  const aviso = extras.naoAchei.length
    ? `\n⚠️ Não achei nesta ficha a(s) opção(ões): ${extras.naoAchei.join('; ')}. As opções dela são: ${opcoesFicha.join('; ') || 'nenhuma'}. Se o cliente escolheu uma delas, chame de novo com o nome exato.`
    : ''
  const semOpcao =
    !opcoes.length && opcoesFicha.length
      ? `\nEsta ficha tem opções (${opcoesFicha.join('; ')}): se o cliente ainda não escolheu, pergunte antes de dar o valor final e chame de novo com \`opcoes\`.`
      : ''
  return `Produto: ${alvo.p.titulo}${alvo.p.formato ? ` (${alvo.p.formato})` : ''}\n${q.texto}${aviso}${semOpcao}`
}

// Quantity discounts of a per-unit product (Apostila, Etiqueta Escolar) sit in
// the same shop-wide `regras` table as the m² ones, keyed by product id. Until
// 13/12 the live path ignored them: Apostila was R$ 0,30/un at any quantity,
// while the site (and the old snapshot) give R$ 0,15/un from 500un — Sophia
// quoted 500 apostilas at double. The steps become per-unit bands here, so
// search, comparar_precos and the anomaly check all see the real price.
// desconto_tipo as in m2Descontado: 1 = reais off each unit, else percent.
function faixasComDesconto(p: ApiProduct, base: number): PriceTier[] {
  const regras = (p.preco as unknown as Record<string, unknown>)?.regras
  const linhas = Array.isArray(regras) ? (regras as Array<Record<string, unknown>>) : []
  const doProduto = (id: number | undefined) =>
    id == null
      ? []
      : linhas
          .filter((r) => Number(r?.produto) === Number(id))
          .map((r) => ({ apartir: toNumber(r.apartir), tipo: toNumber(r.desconto_tipo), valor: toNumber(r.desconto_valor) }))
          .filter((d) => Number.isFinite(d.apartir) && d.apartir > 1 && Number.isFinite(d.valor) && d.valor > 0)
  let descontos = doProduto(p.id)
  if (!descontos.length) descontos = doProduto(p.pai)
  descontos.sort((a, b) => a.apartir - b.apartir)
  const out: PriceTier[] = []
  let inicio = 1
  let preco = base
  for (const d of descontos) {
    const novo = d.tipo === 1 ? base - d.valor : base * (1 - d.valor / 100)
    if (!(novo > 0) || d.apartir <= inicio) continue
    out.push({ min: inicio, max: Math.ceil(d.apartir) - 1, price: preco, perUnit: true })
    inicio = Math.ceil(d.apartir)
    preco = Math.round(novo * 10000) / 10000
  }
  out.push({ min: inicio, max: Number.MAX_SAFE_INTEGER, price: preco, perUnit: true })
  return out
}

// The quantity tiers, cleaned and ordered, whatever container they arrived in.
// m²-priced products have no quantity tiers — their price is m2Config().
function priceTiers(p: ApiProduct): PriceTier[] {
  if (m2Config(p)) return []
  const raw = p.preco as unknown
  const isRuleObject = raw && typeof raw === 'object' && !Array.isArray(raw) && 'regras' in (raw as object)
  const out: PriceTier[] = []
  for (const t of asArray<ApiPrice>(p.preco)) {
    if (!t || typeof t !== 'object' || Array.isArray(t)) continue

    // A single unit price sitting next to the discount table (Apostila,
    // Etiqueta Escolar): preco_atual with no qtde means "per unit".
    if (isRuleObject && t.qtde == null && Number.isFinite(toNumber(t.preco_atual)) && toNumber(t.preco_atual) > 0) {
      out.push(...faixasComDesconto(p, toNumber(t.preco_atual)))
      continue
    }

    // Range shape: de / ate / preco_unit — a per-unit price across a band.
    const de = toNumber(t.de)
    const unit = toNumber(t.preco_unit)
    if (Number.isFinite(de) && Number.isFinite(unit)) {
      const ate = toNumber(t.ate)
      out.push({
        min: de,
        max: Number.isFinite(ate) && ate >= de ? ate : Number.MAX_SAFE_INTEGER,
        price: unit,
        perUnit: true,
      })
      continue
    }

    // Quantity shape: qtde / preco_atual — a total for exactly that quantity.
    const qtde = toNumber(t.qtde)
    const total = toNumber(t.preco_atual)
    if (Number.isFinite(qtde) && Number.isFinite(total)) {
      out.push({ min: qtde, max: qtde, price: total, perUnit: false })
    }
  }
  return out.sort((a, b) => a.min - b.min)
}

// Looks for tier tables that cannot be right, and says which entry is wrong.
//
// Two real cases found in the live data: a panfleto whose 5000-unit price is
// R$ 119.090,00, sitting between R$ 829,90 at 2500 and R$ 2.290,00 at 10000
// (a misplaced separator — it should be about R$ 1.190,90); and a sticker whose
// 2450-unit price is R$ 1,39 between R$ 79,90 and R$ 258,00. Quoted as-is, the
// first overcharges by fifty times and the second sells at a loss. A third case
// is overlapping bands — "30-75un: R$ 3,50/un" next to "30-50un: R$ 6,00/un" —
// where two different prices both claim the same quantity.
//
// None of this can be fixed here; the fix is in the shop's own registration.
// What this does is stop the assistant repeating a wrong number confidently.
// Reads the snapshot's price text back into tiers, so the same anomaly check
// runs on both catalog sources. Handles both of its formats:
//   "1-5un: R$ 10,90/un"  (per-unit band)   and   "500un: R$ 89,90"  (total)
function tiersFromText(text: string): PriceTier[] {
  const out: PriceTier[] = []
  for (const m of text.matchAll(/(\d+)\s*-\s*(\d+)un:\s*R\$\s*([\d.,]+)\s*\/un/g)) {
    out.push({ min: Number(m[1]), max: Number(m[2]), price: parseBRL(m[3]), perUnit: true })
  }
  for (const m of text.matchAll(/(?<![\d-])(\d+)un:\s*R\$\s*([\d.,]+)(?!\s*\/un)/g)) {
    out.push({ min: Number(m[1]), max: Number(m[1]), price: parseBRL(m[2]), perUnit: false })
  }
  return out.sort((a, b) => a.min - b.min)
}

function tierWarning(tiers: PriceTier[]): string {
  if (tiers.length < 2) return ''
  const problems: string[] = []

  for (let i = 0; i < tiers.length; i++) {
    for (let j = i + 1; j < tiers.length; j++) {
      const a = tiers[i]
      const b = tiers[j]
      if (a.perUnit && b.perUnit && a.min <= b.max && b.min <= a.max && a.price !== b.price) {
        problems.push(
          `as faixas ${a.min}-${a.max}un (${brl(a.price)}/un) e ${b.min}-${b.max}un (${brl(b.price)}/un) se sobrepõem — para uma quantidade nessa sobreposição há dois preços diferentes`,
        )
      }
    }
  }

  // Hard invariant on quantity rows: ordering MORE can never cost LESS in
  // total. This is a separate check from the per-unit one below, and it catches
  // a different half of the problem — the per-unit rule only fires when a price
  // is too HIGH, so a tier typed absurdly LOW slipped through it entirely
  // (2450 stickers for R$ 1,39 between R$ 79,90 and R$ 258,00). Seventeen
  // products in the catalog fail this one.
  const totals = tiers.filter((t) => !t.perUnit)
  for (let i = 1; i < totals.length; i++) {
    if (totals[i].price < totals[i - 1].price) {
      problems.push(
        `${totals[i].min}un (${brl(totals[i].price)}) custa MENOS que ${totals[i - 1].min}un (${brl(totals[i - 1].price)}) — pedir mais sairia mais barato no total, o que é impossível e indica erro de cadastro numa dessas duas faixas`,
      )
    }
  }

  // Per-unit cost should fall as quantity rises. A jump means a typo — but it
  // does not say WHICH of the two entries is the wrong one: a 5000-unit price
  // typed too high and a 2500-unit price typed too low look identical from
  // here. So both are named, and both are held back.
  const unitCost = (t: PriceTier) => (t.perUnit ? t.price : t.price / Math.max(t.min, 1))
  // Sub-centavo unit prices are normal on large runs, and brl() would render
  // them all as "R$ 0,00" — which reads as free and hides the anomaly.
  const perUnit = (v: number) => (v >= 0.01 ? brl(v) : `R$ ${v.toFixed(4).replace('.', ',')}`)
  for (let i = 1; i < tiers.length; i++) {
    const prev = unitCost(tiers[i - 1])
    const cur = unitCost(tiers[i])
    if (prev > 0 && cur > prev * 1.6) {
      problems.push(
        `comparando as faixas de ${tiers[i - 1].min}un (${brl(tiers[i - 1].price)}, ou ${perUnit(prev)} por unidade) e ${tiers[i].min}un (${brl(tiers[i].price)}, ou ${perUnit(cur)} por unidade), o preço por unidade SOBE quando a quantidade aumenta — uma dessas duas está cadastrada errada, e não dá pra saber qual`,
      )
    }
  }

  if (problems.length === 0) return ''
  return (
    `⚠️ PREÇO SUSPEITO: ${problems.slice(0, 2).join('; ')}. ` +
    'NÃO dê valor fechado nas faixas citadas aqui — nem a mais cara nem a mais barata. As demais faixas dessa tabela continuam válidas e podem ser usadas normalmente. Se o cliente quiser justamente uma das quantidades problemáticas, monte o pedido e diga que a equipe confirma o valor exato antes de fechar.'
  )
}

// One tier as the assistant reads it. Deliberately identical to how the static
// snapshot writes them, because instrucoes.md documents that vocabulary: a
// bare "500un: R$ 89,90" is a total, and a "/un" suffix means multiply.
// Quantity the current search is about (set by searchCatalog for the length of
// one call). A product with 10+ price tiers used to be printed in full on every
// search even after the customer had said "500" — the model read them all and
// used one. With a quantity, only the tier that covers it, its neighbour below
// and the next one up (the "levando mais sai mais barato" argument) go out.
let quantidadeFoco: number | undefined
function faixasPerto(tiers: PriceTier[], q: number | undefined): PriceTier[] {
  if (!q || !Number.isFinite(q) || q <= 0 || tiers.length <= 3) return tiers
  const ordenadas = [...tiers].sort((a, b) => a.min - b.min)
  let i = ordenadas.findIndex((t) => (t.perUnit ? q >= t.min && q <= t.max : t.min === q))
  if (i < 0) {
    // No exact tier: the last one below and the first one above, so the model
    // can offer the real neighbours instead of stretching a tier.
    const abaixo = ordenadas.filter((t) => t.min < q).length - 1
    return ordenadas.slice(Math.max(0, abaixo), abaixo + 2)
  }
  return ordenadas.slice(Math.max(0, i - 1), i + 2)
}

function tierLabel(t: PriceTier): string {
  if (!t.perUnit) return `${t.min}un: ${brl(t.price)}`
  const ate = t.max === Number.MAX_SAFE_INTEGER ? '+' : `-${t.max}`
  return `${t.min}${ate}un: ${brl(t.price)}/un`
}

// Some products price by rule rather than by tier — the per-m² lines with a
// minimum charge and volume discounts arrive as a `regras` key sitting next to
// the tiers. Whatever it holds changes the price, so it is never dropped in
// silence: it is surfaced verbatim and the final value goes to the team.
function priceRules(p: ApiProduct): string {
  const cfg = m2Config(p)
  if (!cfg) return ''
  const partes = [`${brl(cfg.precoMetro)} por m²`]
  if (cfg.precoMin) partes.push(`mínimo ${brl(cfg.precoMin)} por peça`)
  if (cfg.larguraMaxCm) partes.push(`largura máxima ${cfg.larguraMaxCm}cm`)
  if (cfg.alturaMaxCm) partes.push(`altura máxima ${cfg.alturaMaxCm}cm`)
  let txt = partes.join(', ')
  if (cfg.descontos.length) txt += `. Desconto progressivo: ${cfg.descontos.map(m2DiscountLabel).join('; ')}`
  return txt
}

// Turns one API product into the entry shape search and rendering expect. The
// body carries the searchable text; `api` carries the structured truth.
function entryFromApi(p: ApiProduct): CatalogEntry {
  const specs = [
    p.formato && `Formato: ${p.formato}`,
    p.material && `Material: ${p.material}`,
    p.revestimento && `Revestimento: ${p.revestimento}`,
    p.acabamento && `Acabamento: ${p.acabamento}`,
    p.cores && `Cores/Impressão: ${p.cores}`,
    p.prazo && `Prazo: ${p.prazo}`,
  ]
    .filter(Boolean)
    .join(' | ')

  noteShape('preco', p.preco)
  noteShape('variacoes', p.variacoes)

  const precos = priceTiers(p).map(tierLabel).join('; ')
  const regras = priceRules(p)

  const vars = asArray<ApiVariation>(p.variacoes)
    .filter((v) => v?.nome)
    .map((v) => `[${v.opcao}] ${v.nome}${surchargeLabel(v)}`)
    .join('; ')

  const body = [
    specs && `- ${specs}`,
    precos && `- Preço por quantidade: ${precos}`,
    !precos && regras && `- Preço por m²: ${regras}`,
    vars && `- Opções: ${vars}`,
    p.descricao_curta && `- ${String(p.descricao_curta).replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim()}`,
  ]
    .filter(Boolean)
    .join('\n')

  return {
    category: p.categoria ?? 'sem-categoria',
    // The API splits the tree three ways; `secao` is the product-level one
    // ("cartoes-de-visita"), which is what customers and search actually use.
    subcategory: p.secao || p.subcategoria || '',
    heading: p.titulo,
    body,
    api: p,
  }
}

const API_TIMEOUT_MS = 30_000

async function fetchApiPage(
  pagina: number,
): Promise<{ produtos: ApiProduct[]; totalPaginas: number; totalConhecido: boolean }> {
  const base = process.env.QUICK_API_URL!
  const url = `${base}${base.includes('?') ? '&' : '?'}pagina=${pagina}`
  const res = await fetch(url, {
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${process.env.QUICK_API_TOKEN}` },
    // Without this, a stalled connection hangs the whole refresh for minutes.
    signal: AbortSignal.timeout(API_TIMEOUT_MS),
  })
  if (!res.ok) throw new Error(`HTTP ${res.status} na página ${pagina}`)
  const data = (await res.json()) as {
    registros?: unknown
    paginacao?: { total_paginas?: unknown }
  }
  // A 200 whose shape drifted is the dangerous case. This used to fall back to
  // an empty array, which read as "this page has no products" and quietly
  // shrank the catalog while the load still reported success.
  if (!Array.isArray(data.registros)) {
    throw new Error(`página ${pagina} veio sem a lista "registros" (recebido: ${typeof data.registros})`)
  }
  const total = Number(data.paginacao?.total_paginas)
  const totalConhecido = Number.isFinite(total) && total >= 1
  return {
    produtos: data.registros as ApiProduct[],
    totalPaginas: totalConhecido ? Math.floor(total) : 1,
    totalConhecido,
  }
}

// 21/12: the owner says each product's weight and size are filled in on the
// site (that is what its own Frenet quote uses). Which fields hold them, and
// in which unit, is not known yet: logged once per load — names, how many
// products have a value, and three examples — so the freight can switch to the
// site's numbers instead of the estimate. Product data only, nothing personal.
let camposDeFreteLogados = false
let pacotesDeExemploLogados = false
// The panel's export shows them inside the price block
// (preco[demanda][medidas][largura|altura|comprimento|peso]), so the search
// goes into nested objects too, not only the top-level fields.
function camposDeFrete(v: unknown, caminho = '', fundo = 0, saida: Record<string, unknown> = {}): Record<string, unknown> {
  if (!v || typeof v !== 'object' || fundo > 4) return saida
  for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
    const aqui = caminho ? `${caminho}.${k}` : k
    if (x && typeof x === 'object') camposDeFrete(x, aqui, fundo + 1, saida)
    else if (/peso|altura|largura|comprimento|profund|dimens|medida|frete|embal|entrega|cubag/i.test(aqui) && !/^variacoes/.test(aqui)) saida[aqui] = x
  }
  return saida
}
function logCamposDeFrete(produtos: ApiProduct[]): void {
  if (camposDeFreteLogados) return
  camposDeFreteLogados = true
  const contagem = new Map<string, number>()
  const exemplos: Record<string, unknown>[] = []
  for (const p of produtos) {
    const campos = Object.entries(camposDeFrete(p)).map(([k, v]) => [k.replace(/\.\d+\./g, '.N.'), v] as const)
    const comValor = campos.filter(([, v]) => v !== null && v !== '' && v !== 0 && v !== '0' && v !== '0.00')
    for (const [k] of comValor) contagem.set(k, (contagem.get(k) ?? 0) + 1)
    if (comValor.length && exemplos.length < 4) exemplos.push({ id: p.id, titulo: p.titulo, formato: p.formato, ...Object.fromEntries(comValor) })
  }
  console.log(`frete-campos: com valor ${JSON.stringify(Object.fromEntries(contagem))} de ${produtos.length} produtos; exemplos ${JSON.stringify(exemplos).slice(0, 2000)}`)
  // 21/12: peso sits on each price tier and "medidas" on some products. One
  // line per family with the tiers whole (quantity and weight side by side),
  // so the unit and what the weight covers can be read.
  const familias = [/cart(a|ã)o de visita promocional/i, /panfleto/i, /^banner$/i, /backdrop|lona/i, /adesivo por folha|adesivo cartela/i, /caneca/i, /placa|pvc/i]
  for (const re of familias) {
    const p = produtos.find((x) => re.test(x.titulo ?? ''))
    if (!p) continue
    const bruto = p as unknown as Record<string, unknown>
    const faixas = (Array.isArray(bruto.preco) ? bruto.preco : Object.values((bruto.preco as Record<string, unknown>) ?? {}))
      .slice(0, 8)
      .map((t) => {
        const f = (t ?? {}) as Record<string, unknown>
        return { qtde: f.qtde, de: f.de, ate: f.ate, preco: f.preco_atual ?? f.preco_unit ?? f.preco_metro, peso: f.peso, embalagem: f.embalagem }
      })
    console.log(`frete-campos: ${p.id} "${p.titulo}" ${p.formato ?? ''} faixas ${JSON.stringify(faixas)} medidas ${JSON.stringify(bruto.medidas ?? null)}`)
  }
}

// After a load, a few packages worked out from the site, so the rules can be
// checked in the log before the Frenet token goes in (no quote is made here).
function logPacotesDeExemplo(): void {
  const casos: ItemFrete[] = [
    { produto: 'Cartão de visita Promocional', formato: '9x5cm', quantidade: 1000 },
    { produto: 'Adesivo por Folha - A3', quantidade: 3 },
    { produto: 'Banner', formato: '40x60cm', quantidade: 2 },
    { produto: 'Backdrop / Lona', quantidade: 1, largura_cm: 300, altura_cm: 200 },
    { produto: 'Caneca de Porcelana Personalizada', quantidade: 10 },
  ]
  for (const c of casos) {
    try {
      const site = pacoteDoSite(c)
      console.log(`frete-exemplo: ${c.produto} x${c.quantidade} → ${JSON.stringify(site === 'm2' ? estimarPacote(c) : site)}`)
    } catch (err) {
      console.error(`frete-exemplo: ${c.produto} falhou:`, err)
    }
  }
}

let catalogSource = 'estático (catalogo.md)'
let catalogLoadedAt = 0
let catalogLastError = ''
// Size of the last successful load, used to reject a suspiciously small one.
let lastGoodCount = 0
// How many times in a row a load was rejected for shrinking too much.
let shrinkRejections = 0
const SHRINK_GRACE = 3
// Products the last load left out for being marked "Oculto" in the shop.
let hiddenSkipped = 0
// In-flight refresh, so two callers never load concurrently.
let refreshInFlight: Promise<{ ok: boolean; produtos: number; erro?: string }> | null = null

async function loadCatalogFromApi(forcar = false): Promise<{ ok: boolean; produtos: number; erro?: string }> {
  try {
    shapeNotes = []
    const first = await fetchApiPage(1)
    // Without a page count there is no way to know whether page 1 is the whole
    // catalog or the first 100 of 730. Loading it anyway used to look like a
    // clean success while 86% of the products silently vanished.
    if (!first.totalConhecido) {
      throw new Error('a API não informou total_paginas — recusando carregar um catálogo possivelmente parcial')
    }

    const all = [...first.produtos]
    const pages = Math.min(first.totalPaginas, API_PAGE_LIMIT)
    for (let p = 2; p <= pages; p++) {
      const next = await fetchApiPage(p)
      all.push(...next.produtos)
    }

    const usable = all.map(tirarPrecoSobConsulta).filter(
      (p) =>
        p &&
        typeof p.titulo === 'string' &&
        p.titulo.trim() &&
        !PRODUTOS_DESCARTADOS.has(normalize(p.titulo.trim())) &&
        !isArchived(p) &&
        !isHidden(p) &&
        (isSobConsulta(p.titulo) ||
          priceTiers(p).length > 0 ||
          m2Config(p) !== null ||
          asArray<ApiVariation>(p.variacoes).length > 0),
    )
    if (usable.length === 0) throw new Error('a API respondeu, mas sem produtos utilizáveis')
    hiddenSkipped = all.filter((p) => p && !isArchived(p) && isHidden(p)).length

    // A load that comes back drastically smaller than the last good one is
    // almost certainly a truncated response, not hundreds of products being
    // deleted overnight. Serving it would make the bot tell customers that real
    // products don't exist, so the previous catalog is kept instead.
    // Rejected at most SHRINK_GRACE times in a row. Without that ceiling this is
    // a one-way ratchet: if the shop genuinely retires a third of its catalog,
    // every refresh from then on fails the same check, prices freeze at the old
    // snapshot, and nothing short of a redeploy recovers it.
    if (!forcar && lastGoodCount > 0 && usable.length < lastGoodCount * 0.7) {
      shrinkRejections++
      if (shrinkRejections <= SHRINK_GRACE) {
        throw new Error(
          `a API devolveu ${usable.length} produtos, muito abaixo dos ${lastGoodCount} da última carga boa ` +
            `(rejeição ${shrinkRejections}/${SHRINK_GRACE}) — mantendo o catálogo anterior`,
        )
      }
      console.error(
        `catálogo: ${usable.length} produtos rejeitados ${SHRINK_GRACE}x seguidas; aceitando como o novo tamanho real`,
      )
    }
    shrinkRejections = 0

    indexCatalog(usable.map(entryFromApi))
    lastGoodCount = usable.length
    catalogSource = `API ao vivo (${usable.length} produtos, ${pages} páginas)`
    catalogLoadedAt = Date.now()
    catalogLastError = ''
    console.log(`catálogo: carregado da API — ${usable.length} produtos de ${all.length} registros`)
    logCamposDeFrete(usable)
    if (!pacotesDeExemploLogados) {
      pacotesDeExemploLogados = true
      logPacotesDeExemplo()
    }
    return { ok: true, produtos: usable.length }
  } catch (err) {
    // Keep whatever catalog is already loaded rather than leaving the assistant
    // with nothing to answer from.
    catalogLastError = String(err)
    console.error('catálogo: falha ao carregar da API, mantendo o anterior:', err)
    return { ok: false, produtos: 0, erro: String(err) }
  }
}

async function refreshCatalogFromApi(forcar = false): Promise<{ ok: boolean; produtos: number; erro?: string }> {
  if (!process.env.QUICK_API_URL || !process.env.QUICK_API_TOKEN) {
    return { ok: false, produtos: 0, erro: 'QUICK_API_URL ou QUICK_API_TOKEN não configurados' }
  }
  // Two refreshes at once (the 6h timer firing while someone hits
  // /catalogo-status?recarregar=1) would interleave and wipe each other's
  // shape diagnostics, so the second caller just waits for the first.
  if (refreshInFlight) return refreshInFlight
  refreshInFlight = loadCatalogFromApi(forcar)
  try {
    return await refreshInFlight
  } finally {
    refreshInFlight = null
  }
}

// Renders an API product. Nothing is inferred here: the source states which
// fields are the product's own spec and which are selectable options, so the
// fixed-versus-choice line the assistant relies on is simply reported.
// The other formatos of the same product (same title, same subcategory), with
// the price that decides between them.
function formatSiblings(e: CatalogEntry, p: ApiProduct): string[] {
  if (!p.formato) return []
  const titulo = normalize(p.titulo)
  const out: string[] = []
  for (const o of CATALOG_ENTRIES) {
    if (o === e || !o.api?.formato || o.subcategory !== e.subcategory || normalize(o.api.titulo) !== titulo) continue
    if (sameValue(o.api.formato, p.formato)) continue
    const tiers = priceTiers(o.api)
    const cfg = m2Config(o.api)
    const preco = cfg
      ? `por m², ${brl(cfg.precoMetro)}/m²`
      : tiers.length
        ? tiers.length === 1 && tiers[0].perUnit
          ? `${brl(tiers[0].price)}/un`
          : `a partir de ${brl(tiers[0].price)}${tiers[0].perUnit ? '/un' : ''}`
        : 'preço na ficha'
    out.push(`${o.api.formato} (${preco})`)
  }
  return out
}

// The same product in the same size, sold in other materials / colours /
// finishes: on the site these are options of one product page; in the API each
// is its own record. Without this the assistant saw only the record the search
// ranked first and quoted it — on 17/11 "100 adesivos 5x5cm redondo" came back
// priced in Papel Adesivo Brilho without asking which model the customer
// wanted. Listed per attribute, so each becomes one question before the price.
const ATRIBUTOS_IRMAOS: Array<[keyof ApiProduct, string]> = [
  ['material', 'Material/modelo'],
  ['cores', 'Cores'],
  ['acabamento', 'Acabamento'],
  ['revestimento', 'Revestimento'],
]
function opcoesIrmas(e: CatalogEntry, p: ApiProduct): string[] {
  const titulo = normalize(p.titulo)
  const irmaos = CATALOG_ENTRIES.filter(
    (o) =>
      o.api &&
      o.subcategory === e.subcategory &&
      normalize(o.api.titulo) === titulo &&
      (!p.formato || !o.api.formato || sameValue(o.api.formato, p.formato)),
  )
  if (irmaos.length < 2) return []
  const out: string[] = []
  for (const [campo, rotulo] of ATRIBUTOS_IRMAOS) {
    const valores = new Map<string, string>()
    for (const o of irmaos) {
      const v = String(o.api![campo] ?? '').trim()
      if (!v || valores.has(normalize(v))) continue
      // No prices here: a list of every model with its price is exactly the
      // "despejar opções" the customer gets asked about first.
      valores.set(normalize(v), v)
    }
    if (valores.size > 1) out.push(`[${rotulo}] ${[...valores.values()].join('; ')}`)
  }
  return out
}

function describeApiEntry(e: CatalogEntry, p: ApiProduct): string {
  const fixed = [
    p.formato && `Formato: ${p.formato}`,
    p.material && `Material: ${p.material}`,
    p.revestimento && `Revestimento: ${p.revestimento}`,
    p.acabamento && `Acabamento: ${p.acabamento}`,
    p.cores && `Cores/Impressão: ${p.cores}`,
  ]
    .filter(Boolean)
    .join(' | ')

  const lines = [`### ${p.titulo} [${e.category} / ${e.subcategory}]`]
  if (fixed) lines.push(`FIXO: ${fixed}`)
  if (p.prazo) lines.push(`Prazo: ${p.prazo}`)

  const tiers = priceTiers(p)
  const regras = priceRules(p)
  if (isSobConsulta(p.titulo)) {
    lines.push(FICHA_SOB_CONSULTA)
  } else if (tiers.length) {
    const foco = faixasPerto(tiers, quantidadeFoco)
    lines.push(
      foco.length < tiers.length
        ? `PREÇO (só as faixas perto de ${quantidadeFoco}un — há outras; busque sem quantidade pra ver todas): ${foco.map(tierLabel).join('; ')}`
        : `PREÇO: ${tiers.map(tierLabel).join('; ')}`,
    )
    const aviso = tierWarning(tiers)
    if (aviso) lines.push(aviso)
    // 22/12 (Catarina): 50 ventarolas, e a Sophia só disse "o mínimo é 500",
    // sem preço e sem a Ventarola Express. Abaixo da menor faixa, a ficha diz o
    // que fazer.
    const menor = Math.min(...tiers.map((t) => t.min))
    if (quantidadeFoco && quantidadeFoco < menor) {
      lines.push(
        `⚠️ ${quantidadeFoco}un ESTÁ ABAIXO DO MÍNIMO DESTE PRODUTO (${menor}un): na mesma resposta, dê o valor de ${menor}un e ofereça a versão que atende ${quantidadeFoco}un (veja "Quantidade mínima" nas instruções e busque por ela). Nunca responda só que o mínimo é ${menor}.`,
      )
    }
    // 22/12 (Thiago): pediu placa 50x50 e a Sophia disse "não temos placa
    // 50x50", sem lembrar da Placa de PVC Personalizada, de medida livre.
    if (/placa|cobre placa|pirulito/i.test(p.titulo) && !/personalizad/i.test(p.titulo)) {
      lines.push(
        'MEDIDA FIXA: se o cliente quiser outra medida, ofereça a "Placa de PVC - Personalizada" (medida livre, por m²): calcule com `calcular_metro_quadrado` e dê o valor na mesma resposta. Nunca diga que não temos a medida.',
      )
    }
    // 22/12 (Anne): "Os valores por unidade são:" seguido só das faixas.
    if (tiers.some((t) => t.perUnit)) {
      lines.push('Ao passar valores: cada quantidade com o preço ao lado (ex.: "10 un — R$ 39,90 cada"), nunca a faixa sem o preço.')
    }
    // 18/10: "Folha com corte especial em Vinil Adesivo, SRA3" at R$ 9,90/un was
    // quoted as 100 stickers x R$ 9,90 = R$ 990 — the "un" is a sheet holding
    // ~50 stickers (the right total was R$ 25,80). Said here, on the product.
    if (/folha|sra3/i.test(`${p.titulo} ${p.formato ?? ''}`) && /adesiv|etiqueta|corte|r[óo]tulo/i.test(p.titulo)) {
      lines.push(
        '⚠️ VENDIDO POR FOLHA: o "un" deste preço é uma FOLHA inteira, não um adesivo. Nunca multiplique pela quantidade de adesivos — converta com `calcular_folha_adesivo` (se for um dos produtos dela) ou deixe o total com a equipe.',
      )
    }
    if (regras) {
      lines.push(`⚠️ REGRA DE PREÇO (mínimo/m²/desconto): ${regras}`)
    }
  } else if (regras) {
    // Sold by area — the customer picks width and height.
    lines.push(`PREÇO POR m²: ${regras}`)
    lines.push(
      `⚠️ Produto cobrado por área: pergunte largura e altura (cm) e quantidade, e calcule SEMPRE com a ferramenta calcular_metro_quadrado (produto: "${p.titulo}${p.formato ? ` ${p.formato}` : ''}") — nunca faça a conta de cabeça.`,
    )
  } else {
    lines.push('PREÇO: não veio — confirme com a equipe, não estime.')
  }

  const conflito = apiConflictWarning(p)
  if (conflito) lines.push(conflito)

  // Group the options by what they're choosing, so each group becomes one
  // question instead of a mixed list.
  const groups = new Map<string, string[]>()
  for (const v of asArray<ApiVariation>(p.variacoes)) {
    if (!v?.nome) continue
    const g = v.opcao || 'opção'
    if (!groups.has(g)) groups.set(g, [])
    groups.get(g)!.push(`${v.nome}${surchargeLabel(v)}`)
  }
  lines.push(
    groups.size
      ? `ESCOLHAS: ${[...groups].map(([g, vals]) => `[${g}] ${vals.join('; ')}`).join(' || ')}`
      : 'ESCOLHAS: NENHUMA',
  )

  // One product on the site, several entries in the API: the Banner is nine
  // records titled "Banner", one per Formato. Search shows at most two of them,
  // so without this line the assistant concluded the other sizes didn't exist
  // ("tamanhos fixos 40x60 e 60x90") and sent 90x120 to the per-m² route.
  const irmas = opcoesIrmas(e, p)
  if (irmas.length) {
    lines.push(
      `OUTRAS OPÇÕES DESTE MESMO PRODUTO NESTE TAMANHO (cada uma é uma ficha com preço próprio — pergunte ao cliente antes do preço, a menos que ele já tenha dito ou seja um padrão das instruções; depois busque a escolhida): ${irmas.join(' || ')}`,
    )
  }
  const outros = formatSiblings(e, p)
  if (outros.length) {
    lines.push(
      `OUTROS FORMATOS DESTE MESMO PRODUTO (cada um com seu preço próprio — busque "${p.titulo} <formato>" pra ver a ficha): ${outros.join('; ')}`,
    )
  }

  // The short description is often just the production time restated, which the
  // Prazo line already carries — repeating it costs tokens on every search and
  // tells the assistant nothing new. Only genuinely new text is worth carrying.
  if (p.descricao_curta) {
    const txt = String(p.descricao_curta).replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim()
    const redundant = !txt || /^tempo de produ|^prazo/i.test(txt) || (p.prazo && txt.includes(p.prazo))
    if (!redundant) lines.push(`Sobre: ${txt.slice(0, 200)}`)
  }
  return lines.join('\n') + '\n\n'
}

// Renders one product the way the assistant should reason about it.
function describeEntry(e: CatalogEntry): string {
  if (e.api) {
    // 17/12: a cliente pediu o link do calendário e recebeu a página inicial,
    // porque a ficha não trazia o endereço do produto. Agora traz.
    const bloco = describeApiEntry(e, e.api)
    const url = urlDoProduto(e.api)
    if (!url) return bloco
    const fim = bloco.match(/\s*$/)?.[0] ?? ''
    return `${bloco.trimEnd()}\nLINK DO PRODUTO NO SITE: ${url}${fim || '\n'}`
  }
  const f = FACTS.get(e) ?? parseFacts(e)
  const variations = realVariations(e)
  const varyingKeys = new Set(variations.map((v) => v.key))

  const fixed = SPEC_KEYS.filter((k) => f.specs.has(k) && !varyingKeys.has(k))
    .map((k) => `${k}: ${f.specs.get(k)}`)
    .join(' | ')
  const thisOne = SPEC_KEYS.filter((k) => varyingKeys.has(k) && f.specs.has(k))
    .map((k) => `${k}: ${f.specs.get(k)}`)
    .join(' | ')

  // Same marker vocabulary as the API path. They were different for a while \u2014
  // this path still said "J\u00c1 VEM ASSIM (fixo \u2014 nunca pergunte\u2026)" while the
  // instructions taught "FIXO:" \u2014 so whenever the API was down and this
  // fallback took over, the assistant met labels nothing had told it about.
  // (Two markers are still path-specific by nature: ESTA VERS\u00c3O can only be
  // derived from the snapshot's sibling entries, and the per-unit vs one-off
  // surcharge split only exists in the API's data. Both are documented as such
  // in instrucoes.md. \u26a0\ufe0f PRE\u00c7O EM CONFLITO is raised on both paths.)
  const lines = [`### ${e.heading} [${e.category} / ${e.subcategory}]`]
  if (fixed) lines.push(`FIXO: ${fixed}`)
  if (thisOne) lines.push(`ESTA VERS\u00c3O: ${thisOne}`)
  const priceText: string[] = []
  // A cópia estática (usada quando a API está fora) ainda tem o preço antigo.
  const sobConsulta = isSobConsulta(e.heading)
  if (sobConsulta) lines.push(FICHA_SOB_CONSULTA)
  for (const p of sobConsulta ? [] : f.priceLines) {
    const line = p
      .replace(/^Pre\u00e7o por quantidade:/i, 'PRE\u00c7O:')
      .replace(/^Pre\u00e7o:/i, 'PRE\u00c7O:')
      // "(de R$ 0,00)" is an empty was-price field, not a discount. Left in,
      // it reads as a markdown and invites announcing a sale that isn't one.
      .replace(/\s*\(de R\$ 0,00\)/gi, '')
    priceText.push(line)
    lines.push(line)
  }

  // Same anomaly check as the API path, run over the snapshot's own text.
  const avisoFaixas = tierWarning(tiersFromText(priceText.join(' ')))
  if (avisoFaixas) lines.push(avisoFaixas)

  // The API path warns about products priced by rule (per m\u00b2, with a minimum
  // charge and quantity discounts) because the source hands it a `regras` blob.
  // This path had no equivalent, so in fallback mode the assistant saw a bare
  // "R$ 69,00/m\u00b2" and \u2014 per its own instructions, which only hold back when
  // this marker appears \u2014 worked out and quoted the total itself, from a
  // snapshot that may be months old. The rules are detectable in the text, so
  // the same brake is applied here.
  const joined = priceText.join(' ')
  if (/\/m\u00b2|\bm\u00ednimo\b|Desconto por quantidade|a partir de/i.test(joined)) {
    lines.push(
      '\u26a0\ufe0f REGRA DE PRE\u00c7O: esse produto \u00e9 cobrado por regra (pre\u00e7o por m\u00b2, valor m\u00ednimo e/ou desconto por faixa). ' +
        'D\u00ea o valor de refer\u00eancia por m\u00b2 e o m\u00ednimo, mas N\u00c3O feche o total sozinha: diga que a equipe confirma o valor final.',
    )
  }

  // The snapshot writes every option in one flat run, repeating the tag on each
  // item: "[modelo] FACA; [modelo] GOTA; [tamanho] 65x190cm; ...". Read as one
  // group — which is what the "||" convention implies — the assistant would ask
  // the customer to choose between a model and a size in the same list. Group
  // them here so both catalog sources present options the same way.
  const choices: string[] = []
  if (f.options) {
    const byTag = new Map<string, string[]>()
    for (const part of f.options.split(';')) {
      const m = part.trim().match(/^\[([^\]]+)\]\s*(.+)$/)
      if (!m) continue
      if (!byTag.has(m[1])) byTag.set(m[1], [])
      // Unlike the API, the snapshot never says whether an add-on is per unit
      // or a one-off charge. Saying so is the difference between R$ 180 and
      // R$ 180.000, so an unmarked value is flagged rather than assumed.
      byTag.get(m[1])!.push(m[2].replace(/\(\+(R\$\s*[\d.,]+)\)/, '(+$1 A CONFIRMAR)'))
    }
    for (const [tag, vals] of byTag) choices.push(`[${tag}] ${vals.join('; ')}`)
  }
  for (const v of variations) choices.push(`[${v.key}] ${v.values.join('; ')}`)
  lines.push(choices.length ? `ESCOLHAS: ${choices.join(' || ')}` : 'ESCOLHAS: NENHUMA')

  const conflicts = sobConsulta ? [] : conflictingPrices(e)
  if (conflicts.length) {
    lines.push(
      `\u26a0\ufe0f PRE\u00c7O EM CONFLITO: o cat\u00e1logo tem outra(s) tabela(s) de pre\u00e7o para exatamente esta mesma ficha \u2014 ${conflicts.join(' | ')}. ` +
        'N\u00c3O escolha uma delas e N\u00c3O d\u00ea valor fechado. Diga ao cliente que confirma o pre\u00e7o exato desse item com a equipe antes de fechar.',
    )
  }
  return lines.join('\n') + '\n\n'
}

const MAX_SEARCH_RESULTS = 6
// 6000 → 4000 on 28/11: each search used to add 3.5–4.7k tokens to the
// turn; a specific search (size or quantity given) rarely needs more than 3 fichas.
const MAX_SEARCH_CHARS = 4000
// Same product in several sizes/codes shouldn't eat every result slot.
const MAX_PER_HEADING = 2

// Words that sit in hundreds of product names ("personalizada") or in every
// sentence ("para", "quero"). Scoring them buries the real answer: before this
// list, "algo para colocar na camiseta" returned Bloco / Caderno Personalizado,
// because "personalizado" is in ~200 headings and "camiseta" is in none.
const SEARCH_STOPWORDS = new Set(
  ('a o as os e de da do das dos para pra por com em na no nas nos um uma uns umas que qual quais ' +
    'meu minha meus minhas seu sua eu voce voces vcs quero queria preciso precisava gostaria ' +
    'fazer faz tem tenho ter algo alguma alguns coisa sobre mais menos muito pouco bem ser vai vou ' +
    'esta este isso aqui ali la ai colocar usar comprar orcamento valor ' +
    'personalizado personalizada personalizados personalizadas impresso impressa impressos impressas ' +
    // Field labels that appear in every single entry ("Material:", "Formato:"),
    // so they rank nothing — they just add noise to whatever else was asked.
    'material formato acabamento prazo cores impressao preco precos opcoes opcao quantidade ' +
    'unidade unidades produto produtos').split(' '),
)

// Bridges what the customer says to what this catalog calls things. "Camiseta"
// appears nowhere in the catalog — the product is "Adesivo DTF TÊXTIL". Each
// rule that matches the customer's phrase adds its catalog terms to the query,
// so intent finds the product with no word in common. Every term here was
// checked against real headings in catalogo.md.
const SEARCH_INTENTS: Array<{ when: RegExp; add: string; weight?: number }> = [
  { when: /camiset|camisa|blusa|roupa|uniforme|tecido|estampa|moletom|bone/, add: 'dtf textil' },
  { when: /carro|veiculo|moto|frota|van|caminhao|adesivar o carro|envelopamento/, add: 'vinil metro quadrado plotter recorte' },
  { when: /feira|stand|estande|exposicao|congresso|palestra|convencao/, add: 'roll up wind banner totem backdrop' },
  // "credencias" (sic) is how the catalog spells it — the real product names are
  // "Credencias Papel Cartão" and "Credencias PVC". Searching the customer's
  // word, "credencial", scored zero against both, so the term used here is the
  // catalog's spelling, not the correct Portuguese one.
  { when: /identific|credencia|cracha|acesso|participante|convidado|inscrit/, add: 'pulseira cracha credencias cordao' },
  { when: /vitrine|porta de vidro|janela|vidro da loja/, add: 'adesivo vitrine' },
  { when: /fachada|frente da loja|muro|tapume/, add: 'lona perfurada adesivo vitrine faixa banner' },
  { when: /divulg|propagand|anunci|publicidade|chamar atencao|na rua|marketing/, add: 'banner faixa panfleto cartaz wind banner' },
  { when: /chao|piso|pisar/, add: 'adesivo de piso' },
  { when: /parede/, add: 'papel de parede adesivo vitrine' },
  { when: /quadro|decorar|decoracao|sala|quarto|ambiente/, add: 'quadro decorativo canvas' },
  { when: /cardapio|restaurante|lanchonete|bar |pizzaria|menu do/, add: 'cardapio' },
  // Customers write it every way but the catalog's: "button", "boton", "botom".
  { when: /butto|boton|botom|bottom|buton/, add: 'botton' },
  { when: /brinde|lembranc|souvenir|mimo|presente|sorteio/, add: 'caneca caneta squeeze copo termico botton mouse pad' },
  { when: /caixa de luz|luminoso|iluminad|backlight/, add: 'lona backlight' },
  { when: /embalagem|rotulo|pote|frasco|garrafa|sache|produto meu/, add: 'adesivo rotulo etiqueta embalagens' },
  { when: /lacre|violac|seguranc|inviolavel/, add: 'lacre de seguranca' },
  { when: /panfleto|folheto|flyer|volante|encarte/, add: 'panfletos flyers folhetos' },
  // "Cartão que dobra" é o Cartão de visita Duplo (30/12).
  { when: /\bcart(ao|oes)\b.*\b(dobra(do|dos|vel|r)?|que abre|vinco)\b/, add: 'duplo', weight: 1 },
  { when: /cartaz|poster/, add: 'cartaz' },
  { when: /calendario/, add: 'calendario' },
  { when: /ima |imã|geladeira/, add: 'ima geladeira calendario com ima' },
  { when: /bloco|comanda|pedido de mesa|via |vias/, add: 'blocos comandas vias' },
  { when: /receituario|timbrado|medic|clinica|consultorio/, add: 'papel timbrado receituario' },
  { when: /apostila|revista|livro|encaderna|curso/, add: 'apostila revista' },
  { when: /certificado|diploma|formatura/, add: 'certificado' },
  { when: /pasta/, add: 'pasta bolsa orelha' },
  { when: /tatuagem/, add: 'tatuagem temporaria' },
  { when: /foto|fotografia|revelar/, add: 'impressao foto quadro canvas' },
  { when: /bandeira/, add: 'bandeira wind banner' },
  { when: /placa|sinaliza|imobiliaria|corretor|aluga|vende-se/, add: 'placa pvc placa imobiliaria totem' },
  { when: /viseira|ventarola|leque|abanador/, add: 'viseira ventarola' },
  { when: /marcador de pagina|marca pagina/, add: 'marcador de pagina' },
  { when: /festa|casamento|aniversario|batizado|noiv/, add: 'painel de festa tag cartao agradecimento adesivo rotulo' },
  { when: /rifa/, add: 'rifa' },
  { when: /wobbler|pdv|gondola|supermercado/, add: 'wobbler' },
  { when: /troca de oleo|oficina|mecanic/, add: 'adesivo troca de oleo' },
  { when: /escolar|volta as aulas|material escolar|caderno do/, add: 'etiqueta escolar' },
  { when: /plotagem|planta|projeto|arquitet|engenhar/, add: 'plotagem' },
  { when: /postal|post card/, add: 'postais' },
  { when: /almofada/, add: 'capa de almofada' },
  { when: /mouse ?pad/, add: 'mouse pad' },
  // Products the site sells under names customers rarely use (checked against
  // the live product pages, 17/11/2026).
  { when: /cobre.?placa|capa (de|da|pra) placa|placa d[ao] (carro|moto)/, add: 'cobre placa' },
  { when: /pirulito|placa de mao|plaquinha|placa com cabo/, add: 'placa pirulito' },
  { when: /polaroid|fotinh|foto revelad/, add: 'foto polaroid ima' },
  // weight 1: the generic crachá/acesso rule also fires here and its cordões
  // otherwise tie with the one product that actually does RFID.
  { when: /aproxima|rfid|nfc|cartao de acesso|controle de acesso/, add: 'aproximacao', weight: 1 },
  { when: /xerox|copias?\b|folhas? solt|folhas? avuls|imprimir (um |o )?(documento|arquivo)/, add: 'folhas avulsas' },
  // 15/12: "impressão em papel couchê 300g frente e verso" virou cardápio, e o
  // cliente teve que dizer "não quero um cardápio". Impressão em papel, sem
  // nome de produto, é folha avulsa.
  { when: /^(?!.*cardapio).*(impress(ao|oes) (em|no|de) (papel|couche|offset|sulfite)|(so|apenas) (uma |a )?impress(ao|oes)|impress(ao|oes) (simples|frente e verso))/, add: 'folhas avulsas', weight: 1 },
  { when: /display|totem de mesa/, add: 'display' },
  { when: /porta.?banner|suporte (de|para|pra) banner|cavalete|tripe/, add: 'porta banner' },
  { when: /estrutura|trelica|box truss/, add: 'estrutura modular backdrop' },
  { when: /\bmapa\b/, add: 'papel de parede mapa' },
  { when: /post.?it|bloquinho adesivo|autoadesivo/, add: 'post it' },
  { when: /caderno|anotac|agenda/, add: 'caderno bloco' },
  { when: /palco|fundo de|backdrop|painel/, add: 'backdrop lona painel' },
  { when: /pendurar|parede externa|muro|tapume/, add: 'banner lona faixa' },
]

// ---------------------------------------------------------------------------
// Dimension normalizer — customers say "80x120cm", "0,80x1,20m",
// "80cm de largura por 120cm de altura", "80 por 120 cm", etc. This extracts
// every WxH pair and normalizes it to canonical "WxHcm" so all forms compare
// equal when matching against the catalog's formato field.
// ---------------------------------------------------------------------------
function dimToCm(v: number, unit: string): number {
  if (unit === 'm') return v * 100
  if (unit === 'mm') return v / 10
  return v
}
function fmtDimCm(n: number): string {
  n = Math.round(n * 10) / 10        // avoid float drift (0.80*100→80.0…01)
  return n % 1 === 0 ? String(n) : n.toFixed(1)
}
function extractDimsCm(text: string): string[] {
  const dims: string[] = []
  const s = text.toLowerCase().replace(/,/g, '.')   // comma decimals → dots

  // 1) "80x120cm", "0.80x1.20m", "80 x 120 cm"
  for (const m of s.matchAll(/(\d+(?:\.\d+)?)\s*x\s*(\d+(?:\.\d+)?)\s*(mm|cm|m)\b/g)) {
    const w = dimToCm(parseFloat(m[1]), m[3])
    const h = dimToCm(parseFloat(m[2]), m[3])
    dims.push(`${fmtDimCm(w)}x${fmtDimCm(h)}cm`)
  }

  // 2) "80cm de largura por 120cm de altura", "80cm por 120cm"
  for (const m of s.matchAll(/(\d+(?:\.\d+)?)\s*(mm|cm|m)\b.{0,40}?por\s+(\d+(?:\.\d+)?)\s*(mm|cm|m)\b/g)) {
    const w = dimToCm(parseFloat(m[1]), m[2])
    const h = dimToCm(parseFloat(m[3]), m[4])
    dims.push(`${fmtDimCm(w)}x${fmtDimCm(h)}cm`)
  }

  // 3) "80 por 120 cm" (unit only at the end)
  for (const m of s.matchAll(/(\d+(?:\.\d+)?)\s+por\s+(\d+(?:\.\d+)?)\s*(mm|cm|m)\b/g)) {
    const w = dimToCm(parseFloat(m[1]), m[3])
    const h = dimToCm(parseFloat(m[2]), m[3])
    dims.push(`${fmtDimCm(w)}x${fmtDimCm(h)}cm`)
  }

  return [...new Set(dims)]
}

function searchCatalog(query: string, quantidade?: number): string {
  quantidadeFoco = quantidade
  try {
    return buscaNoCatalogo(query)
  } finally {
    quantidadeFoco = undefined
  }
}

// "bottons", "cartoes", "adesivos": customers ask in the plural while the
// product names are singular, and a plain substring test misses "bottons" vs
// "Botton 44mm". Returns the word and its singular so either can match.
function formasDaPalavra(w: string): string[] {
  const out = [w]
  if (w.length > 4) {
    if (w.endsWith('oes') || w.endsWith('aes')) out.push(w.slice(0, -3) + 'ao')
    else if (w.endsWith('ais')) out.push(w.slice(0, -3) + 'al')
    else if (w.endsWith('eis')) out.push(w.slice(0, -3) + 'el')
    else if (w.endsWith('ns')) out.push(w.slice(0, -2) + 'm')
    else if (/[rz]es$/.test(w)) out.push(w.slice(0, -2))
    // Plain "-s" is always tried too: "bottons" must reach "botton", not only
    // the "-ns → -m" form ("bottom") that a word like "homens" needs.
    if (w.endsWith('s') && !w.endsWith('ss')) out.push(w.slice(0, -1))
  }
  return [...new Set(out)]
}

function buscaNoCatalogo(query: string): string {
  const raw = normalize(query)
  if (!raw.trim()) return 'Termo de busca vazio.'

  // Customer's own words, minus the ones that match everything.
  const kept = raw.split(/\s+/).filter((w) => w && !SEARCH_STOPWORDS.has(w))
  // Plus whatever this catalog calls the thing they described.
  const intents = SEARCH_INTENTS.filter((r) => r.when.test(raw)).flatMap((r) =>
    r.add.split(' ').map((w) => ({ w, weight: r.weight ?? 0.5 })),
  )
  // If the phrase was nothing but stopwords, fall back to the raw words so we
  // still search something instead of returning "nada encontrado".
  const own = kept.length ? kept : raw.split(/\s+/).filter(Boolean)
  // What the customer actually typed outranks what we inferred they meant, so a
  // literal search for "crachá" still leads with Crachá de PVC even though the
  // intent rule also pulls in cordão, pulseira and credencial.
  const words: Array<{ w: string; weight: number }> = [
    ...new Set(own),
  ].map((w) => ({ w, weight: 1 }))
  for (const it of intents) {
    const prev = words.find((x) => x.w === it.w)
    if (!prev) words.push({ ...it })
    else if (it.weight > prev.weight) prev.weight = it.weight
  }
  if (words.length === 0) return 'Termo de busca vazio.'

  // Canonical dimensions from the customer's query, so "0,80x1,20m" and
  // "80cm de largura por 120cm de altura" both resolve to "80x120cm".
  const queryDims = extractDimsCm(raw)

  const scored = CATALOG_ENTRIES.map((e) => {
    // Weight matches in the product name / category much higher than a
    // stray mention buried in some other product's options list — otherwise
    // e.g. searching "botton" surfaces unrelated products that happen to
    // list "+2 bottons" as an accessory add-on, burying the actual Botton
    // products under ties.
    const name = normalize(e.heading)
    const section = normalize(`${e.category} ${e.subcategory}`)
    const body = normalize(e.body)
    let score = 0
    for (const { w, weight } of words) {
      let hit = 0
      // The product's own name is the strongest signal. Its category is a much
      // weaker one: the category "banners-e-faixas" contains the words "banner"
      // and "faixa", so without this gap every product in it — a Placa
      // Imobiliária included — tied with the actual Banner.
      const formas = formasDaPalavra(w)
      if (formas.some((f) => name.includes(f))) {
        hit += 8
        // A product whose name *starts* with the word usually IS the thing
        // asked for, rather than something that merely mentions it: "Crachá de
        // PVC" should beat "Cordão para crachá" on a search for "crachá".
        if (formas.some((f) => name.startsWith(f))) hit += 4
      } else if (formas.some((f) => section.includes(f))) hit += 3
      // Count repeated body mentions too (relevant products tend to repeat
      // the term across variations/tiers), but cap so one huge options list
      // can't out-rank a real name match.
      const bodyHits = Math.max(...formas.map((f) => body.split(f).length - 1))
      hit += Math.min(bodyHits, 3)
      score += hit * weight
    }
    // Dimension bonus: when the customer asked for a specific size, the entry
    // whose formato matches that exact size should rank above its siblings.
    // Without this, "banner 80x120cm" scored the same as "banner 40x60cm"
    // because the size lives in the formato field (body), not the heading,
    // and "80x120cm" (no space) didn't match "80x120 cm" (with space).
    if (queryDims.length > 0 && e.api?.formato) {
      const entryDims = extractDimsCm(e.api.formato)
      if (queryDims.some((qd) => entryDims.includes(qd))) score += 10
    }
    return { e, score }
  })
    .filter((r) => r.score > 0)
    .sort((a, b) => b.score - a.score)

  if (scored.length === 0) {
    return `Nenhum produto encontrado para "${query}". Tente outra palavra-chave (nome do produto, categoria ou material).`
  }

  // The same product often has a dozen entries (one per size or code). Showing
  // all of them spends the whole budget on one product, so cap the repeats and
  // let other products through.
  // Group by the product name with its code stripped: the same product shows up
  // both as "Quadro ... - Envie sua Foto" and "Quadro ... - Envie sua Foto
  // (4FAB496E)", which would otherwise slip past the cap as different names.
  // ...and also with the trailing size stripped, so "Cordão para crachá - 9mm"
  // through "- 20mm" count as one product instead of filling every slot with
  // the same item in four widths.
  const baseName = (h: string) =>
    h
      .replace(/\s*\([0-9A-Za-z]+\)\s*$/, '')
      .replace(/\s*[-–]?\s*\d+([.,]\d+)?\s*x\s*\d+([.,]\d+)?\s*(mm|cm|m)?\s*$/i, '')
      .replace(/\s*[-–]?\s*\d+([.,]\d+)?\s*(mm|cm|m)\s*$/i, '')
      .trim()
  // A precise search shouldn't cost as much as a vague one. When the best match
  // stands well clear of the rest — "cartão de visita promocional" — the tail is
  // noise the assistant pays for and then ignores, so it's cut. A broad,
  // exploratory search ("algo pra divulgar") has a flat score curve and keeps
  // its full spread, which is exactly when seeing the range helps.
  const best = scored[0].score
  const relevant = scored.filter((r) => r.score >= best * 0.4)

  // A query word that's a bare measurement ("20mm", "15x20cm", "300g") names
  // one specific variant in a family, not the family in general. Real bug
  // found in testing: a family with 3+ size variants (e.g. Cordão para
  // crachá: 12mm/15mm/20mm) only lets MAX_PER_HEADING through per search, so
  // a customer asking generically ("cordão personalizado") got 12mm and
  // 15mm and the assistant told them 20mm "doesn't exist" — even though it's
  // a real, priced product, just excluded by the cap and, because
  // MAX_PER_HEADING's own baseName grouping had already claimed that
  // family's slots, also dropped from the "outros produtos" fallback list.
  // When the customer (or the assistant's own search term) is specific
  // enough to name a variant, that variant must never be the one the cap
  // silently drops.
  const measurementWords = own.filter((w) => /^\d+(?:[.,]\d+)?(?:x\d+(?:[.,]\d+)?)?(?:mm|cm|m|g|kg)$/i.test(w))
  // The API formats sizes with a space before the unit ("80x120 cm") while
  // customers type them without ("80x120cm"). Collapse the space so both forms
  // match — without this, the measurement bypass never fires for products whose
  // size lives in the formato field instead of the heading, and MAX_PER_HEADING
  // silently drops the exact size the customer asked for.
  const collapseMeasure = (s: string) => s.replace(/(\d)\s+(mm|cm|m|g|kg)/gi, '$1$2')

  const seen = new Map<string, number>()
  const top: CatalogEntry[] = []
  const rest: CatalogEntry[] = []
  for (const { e } of relevant) {
    const key = baseName(e.heading)
    const n = seen.get(key) ?? 0
    const normalizedHeading = normalize(e.heading)
    // Check heading AND the formato field (where sizes actually live for
    // API-sourced products like Banner Padrão whose titulo is size-less).
    const normalizedFormato = e.api?.formato ? collapseMeasure(normalize(e.api.formato)) : ''
    // Two-tier check: first try canonical dimension match (handles m↔cm
    // conversion, comma decimals, separated forms like "80cm por 120cm"),
    // then fall back to the simpler word-in-heading/formato check for
    // weight-only measurements like "300g".
    const entryDims = e.api?.formato ? extractDimsCm(e.api.formato) : []
    const dimMatch = queryDims.length > 0 && entryDims.length > 0
      && queryDims.some((qd) => entryDims.includes(qd))
    const wordMatch = measurementWords.some((w) => {
      const collapsed = collapseMeasure(w)
      return normalizedHeading.includes(collapsed) || normalizedFormato.includes(collapsed)
    })
    const exactMeasurementMatch = dimMatch || wordMatch
    if ((n < MAX_PER_HEADING || exactMeasurementMatch) && top.length < MAX_SEARCH_RESULTS) {
      seen.set(key, n + 1)
      top.push(e)
    } else {
      rest.push(e)
    }
  }
  // Names only for everything that scored below the cut, so nothing is hidden —
  // the assistant still knows these exist and can search one by name.
  for (const { e } of scored.slice(relevant.length)) rest.push(e)

  let out = ''
  for (const e of top) {
    const block = describeEntry(e)
    // `continue`, not `break`: one oversized product (a huge ESCOLHAS list)
    // used to discard every smaller product behind it as well.
    if (out.length + block.length > MAX_SEARCH_CHARS) continue
    out += block
  }

  // A single product whose own block already blows the budget left `out` empty,
  // and an empty tool result tells the model nothing at all — it then loops or
  // escalates for a product that was, in fact, found. Send it truncated instead.
  if (!out && top.length > 0) {
    out = `${describeEntry(top[0]).slice(0, MAX_SEARCH_CHARS)}\n[ficha cortada por tamanho — se precisar de um detalhe que não apareceu, pergunte à equipe em vez de supor]\n`
  }

  // Real bug (Botton, 17/11): the family has 32/37/44/58mm, MAX_PER_HEADING let
  // two through, and the other two were dropped from the "outros" list below
  // because their family name was already shown — so the assistant told the
  // customer there were only two sizes. Every size the cap hid is named here.
  const ocultos = new Map<string, string[]>()
  for (const e of rest) {
    const key = baseName(e.heading)
    if (!seen.has(key)) continue
    const semEspaco = (t: string) => normalize(t).replace(/\s+/g, '')
    const label = e.api?.formato && !semEspaco(e.heading).includes(semEspaco(e.api.formato))
      ? `${e.heading} (${e.api.formato})`
      : e.heading
    const list = ocultos.get(key) ?? []
    if (!list.includes(label) && list.length < 10) list.push(label)
    ocultos.set(key, list)
  }
  for (const [key, list] of ocultos) {
    out += `MAIS TAMANHOS/VERSÕES DE "${key}" ALÉM DOS MOSTRADOS ACIMA (existem e têm preço — busque pelo nome exato se o cliente quiser): ${list.join('; ')}\n`
  }

  // Names only (cheap) of other products that also matched, so the assistant
  // knows what else exists and can search one of them specifically.
  const others = [...new Set(rest.map((e) => baseName(e.heading)))].filter((h) => !seen.has(h)).slice(0, 12)
  if (others.length) {
    out += `Outros produtos que também combinam com essa busca (busque pelo nome pra ver preço e detalhes): ${others.join('; ')}\n`
  }

  const final = out.trim()
  // Belt and braces: never hand the model an empty tool result.
  return final || `Encontrei produtos para "${query}", mas não consegui ler as fichas deles. Não estime preço nem características: diga que a equipe confirma.`
}

// --- Sheet-sticker pricing (deterministic) ---
//
// "Folha Adesivo Personalizado" is priced BY SHEET, but customers ask in
// stickers ("100 adesivos 6x6cm"). Getting from one to the other means: how many
// fit on a 30x45cm sheet, how many sheets that needs, then the price tier for
// THAT sheet count. The model got this wrong repeatedly — charging per sticker
// (30x the real price), and quoting the 100-499 tier for a 5-sheet order — so
// the arithmetic lives here instead of in the prompt.

const SHEET_PRODUCT_CODE = 'A69E2B83'
const SHEET_W_CM = 30
const SHEET_H_CM = 45

function parseBRL(s: string): number {
  return Number(s.replace(/\./g, '').replace(',', '.'))
}

function brl(n: number): string {
  // Guard first: NaN.toFixed(2) is "NaN", which contains no ".", so `dec` came
  // out undefined and this returned the literal string "R$ NaN,undefined" —
  // which then reached the model's context as if it were a real price.
  if (!Number.isFinite(n)) return 'valor a confirmar'
  const [int, dec] = n.toFixed(2).split('.')
  return `R$ ${int.replace(/\B(?=(\d{3})+(?!\d))/g, '.')},${dec}`
}

// Looked up on every call rather than frozen at boot. These were consts built
// from the static snapshot, so after the live catalog loaded the calculator
// kept quoting the old sheet price while every other answer used the current
// one — the same product, two prices, in one conversation.
// Matched by name, tolerantly. The old lookup led with a product code that only
// exists in the static snapshot's headings — the live API's heading is just the
// bare title — so on the live catalog it always fell through to an exact-phrase
// match, and any difference in wording left the calculator with no product at
// all.
function isSheetHeading(heading: string): boolean {
  const h = normalize(heading)
  return h.includes('folha') && h.includes('adesivo')
}

function sheetEntry(): CatalogEntry | undefined {
  return (
    CATALOG_ENTRIES.find((e) => e.heading.includes(SHEET_PRODUCT_CODE)) ??
    CATALOG_ENTRIES.find((e) => normalize(e.heading).includes('folha adesivo personalizado')) ??
    CATALOG_ENTRIES.find((e) => isSheetHeading(e.heading))
  )
}

// The same product in the bundled snapshot, used as the fallback price table.
function staticSheetEntry(): CatalogEntry | undefined {
  return (
    STATIC_ENTRIES.find((e) => e.heading.includes(SHEET_PRODUCT_CODE)) ??
    STATIC_ENTRIES.find((e) => isSheetHeading(e.heading))
  )
}

function tiersFromStaticBody(e: CatalogEntry | undefined): Array<{ min: number; max: number; price: number }> {
  if (!e) return []
  const line = e.body.split('\n').find((l) => l.includes('Preço por quantidade')) ?? ''
  return [...line.matchAll(/(\d+)\s*-\s*(\d+)un:\s*R\$\s*([\d.,]+)/g)]
    .map((m) => ({ min: Number(m[1]), max: Number(m[2]), price: parseBRL(m[3]) }))
    .sort((a, b) => a.min - b.min)
}

// Where the tier table in use came from, for /folha-check.
let sheetTiersSource = 'indefinido'

function sheetTiers(): Array<{ min: number; max: number; price: number }> {
  const e = sheetEntry()
  if (!e) {
    sheetTiersSource = 'nenhum produto encontrado'
    return []
  }

  // From the API the tiers are exact quantities (100un, 250un, 500un…); the
  // static snapshot writes them as ranges (1-5un, 6-9un…). Both describe the
  // same thing: how much one sheet costs at that order size.
  if (e.api) {
    const tiers = priceTiers(e.api)
    if (tiers.length > 0) {
      // A per-unit range (de/ate/preco_unit) already IS a sheet band: "1 to 5
      // sheets at R$ 10,90 each". A quantity row (qtde/preco_atual) is a total
      // for one quantity, so the band runs up to the next quantity.
      sheetTiersSource = `API (${tiers.length} faixas, ${tiers[0].perUnit ? 'por unidade' : 'por quantidade'})`
      return tiers.map((t, i) => ({
        min: t.min,
        max: t.perUnit
          ? t.max
          : i + 1 < tiers.length
            ? tiers[i + 1].min - 1
            : Number.MAX_SAFE_INTEGER,
        price: t.price,
      }))
    }
    // This product is priced by rule, so the live API carries its materials but
    // no tier rows at all. That used to leave the calculator dead — the single
    // most-asked product answered with "não consegui ler a tabela" on every
    // request. The bundled snapshot does have the tiers, and they are the same
    // table the site prices from, so fall back to it rather than give up.
    const fallback = tiersFromStaticBody(staticSheetEntry())
    sheetTiersSource = fallback.length
      ? `snapshot (API sem faixas; ${fallback.length} faixas)`
      : 'API sem faixas e snapshot sem faixas'
    return fallback
  }

  const own = tiersFromStaticBody(e)
  sheetTiersSource = own.length ? `snapshot (${own.length} faixas)` : 'snapshot sem faixas'
  return own
}

function materialsFromStaticBody(e: CatalogEntry | undefined): Array<{ name: string; extra: number }> {
  if (!e) return []
  const line = e.body.split('\n').find((l) => l.includes('Opções:')) ?? ''
  const out: Array<{ name: string; extra: number }> = []
  for (const part of line.split(';')) {
    const m = part.match(/\[material\]\s*([^(]+?)\s*(?:\(\+R\$\s*([\d.,]+)\))?\s*$/)
    if (m) out.push({ name: m[1].trim(), extra: m[2] ? parseBRL(m[2]) : 0 })
  }
  return out
}

function sheetLaminations(): Array<{ name: string; extra: number }> {
  const e = sheetEntry()
  const daApi = e?.api
    ? asArray<ApiVariation>(e.api.variacoes)
        .filter((v) => v?.nome && /revestimento|lamina/i.test(`${v.opcao ?? ''} ${v.nome}`) && !/material/i.test(v.opcao ?? ''))
        .map((v) => ({ name: v.nome, extra: Number.isFinite(toNumber(v.valor)) ? toNumber(v.valor) : 0 }))
    : []
  if (daApi.length > 0) return daApi
  const body = staticSheetEntry()?.body ?? ''
  return [...body.matchAll(/\[revestimento\]\s*([^;(\n]+?)\s*(?:\(\+R\$\s*([\d.,]+)\))?(?=;|\n|$)/gi)].map((m) => ({
    name: m[1].trim(),
    extra: m[2] ? parseBRL(m[2]) : 0,
  }))
}

function sheetMaterials(): Array<{ name: string; extra: number }> {
  const e = sheetEntry()
  if (!e) return []

  if (e.api) {
    const fromApi = asArray<ApiVariation>(e.api.variacoes)
      .filter((v) => v?.nome && /material/i.test(v.opcao ?? ''))
      // toNumber, not Number: a value arriving as "4,00" became NaN, and
      // `|| 0` then silently turned a real surcharge into zero.
      .map((v) => ({ name: v.nome, extra: Number.isFinite(toNumber(v.valor)) ? toNumber(v.valor) : 0 }))
    if (fromApi.length > 0) return fromApi
    // Same fallback as the tiers: never leave the calculator without materials.
    return materialsFromStaticBody(staticSheetEntry())
  }

  return materialsFromStaticBody(e)
}

// Matches what the customer tapped against the catalog's own material names.
//
// The old matcher was exact-or-substring, and that broke on the most ordinary
// case there is: WhatsApp cuts a button title at 20 characters, so the
// assistant shortens "Vinil Adesivo Brilho" to "Vinil Brilho" to fit — and
// neither string contains the other, so the calculator rejected a material the
// customer had just picked from a list it produced itself.
//
// Word-based instead: every word the customer said must appear in the
// candidate. "vinil brilho" matches "Vinil Adesivo Brilho" and nothing else,
// while a genuinely ambiguous "vinil" matches four and is reported as such
// rather than silently resolving to the first (and cheapest) one.
function matchMaterial(
  material: string,
  materiais: Array<{ name: string; extra: number }>,
): { name: string; extra: number } | 'ambiguo' | undefined {
  const want = normalize(material)
  if (!want) return undefined

  const exact = materiais.find((m) => normalize(m.name) === want)
  if (exact) return exact

  const wantWords = want.split(/\s+/).filter((w) => w.length > 1)
  if (wantWords.length === 0) return undefined

  const hits = materiais.filter((m) => {
    const name = normalize(m.name)
    const nameWords = new Set(name.split(/\s+/))
    return wantWords.every((w) => nameWords.has(w) || name.includes(w))
  })
  if (hits.length === 1) return hits[0]
  if (hits.length > 1) return narrowMaterialHits(wantWords, hits) ?? 'ambiguo'

  // Last resort, the original substring behaviour — kept so nothing that used
  // to resolve stops resolving.
  const loose = materiais.filter((m) => normalize(m.name).includes(want) || want.includes(normalize(m.name)))
  if (loose.length === 1) return loose[0]
  if (loose.length > 1) return 'ambiguo'
  return undefined
}

// On 13/12 "Vinil Brilho" (the button title the assistant itself wrote) also
// matched other vinyl variants, so the calculator answered 'ambiguo' and the
// assistant asked the material a second time. A candidate carrying a word that
// changes what the product IS (transparente, metalizado…) that the customer
// never said is not what they meant; among the rest, the one with the fewest
// extra words wins. Filler like "adesivo"/"papel" doesn't count as extra.
const MATERIAL_QUALIFICADORES = ['transparente', 'metalizado', 'prata', 'dourado', 'tinta', 'branca', 'holografico', 'hotstamping', 'semi']
const MATERIAL_NEUTRAS = new Set(['adesivo', 'papel', 'de', 'com', 'em'])
function narrowMaterialHits(
  wantWords: string[],
  hits: Array<{ name: string; extra: number }>,
): { name: string; extra: number } | undefined {
  const pedidas = new Set(wantWords)
  const semQualificador = hits.filter((m) => {
    const words = normalize(m.name).split(/\s+/)
    return !words.some((w) => MATERIAL_QUALIFICADORES.includes(w) && !pedidas.has(w))
  })
  if (semQualificador.length === 1) return semQualificador[0]
  if (semQualificador.length === 0) return undefined
  const extras = (m: { name: string }) =>
    normalize(m.name).split(/\s+/).filter((w) => !pedidas.has(w) && !MATERIAL_NEUTRAS.has(w)).length
  const min = Math.min(...semQualificador.map(extras))
  const melhores = semQualificador.filter((m) => extras(m) === min)
  return melhores.length === 1 ? melhores[0] : undefined
}

function materialList(): string {
  return sheetMaterials().map((m) => (m.extra ? `${m.name} (+${brl(m.extra)})` : m.name)).join('; ')
}

// --- Sheet stickers sold as their own product ---
//
// "Adesivo Transparente com Tinta Branca" and "Adesivo Transparente com
// Hotstamping" are sold by the 30x45cm sheet too, but each has its OWN price
// table — they are separate products, not a material of the common sheet. On
// 04/10 the assistant read their "100-499un" band as stickers and quoted
// R$ 1.250,00 for 100 stickers (2 sheets). The first fix was a rule in
// instrucoes.md telling the model to take the fit from this calculator and
// ignore its total; the calculator kept answering "use exactly these numbers"
// for the common product, and the model went back and forth between the two
// until the round limit, on every message of that conversation. So the
// arithmetic for these two lives here as well, and there is nothing to ignore.
interface SheetVariant {
  chave: 'tinta-branca' | 'hotstamping' | 'metalizado-tinta-branca'
  nome: string
  titulo: (t: string) => boolean
}
const SHEET_VARIANTS: SheetVariant[] = [
  {
    chave: 'tinta-branca',
    nome: 'Adesivo Transparente com Tinta Branca',
    titulo: (t) => t.includes('adesivo') && t.includes('transparente') && t.includes('tinta branca'),
  },
  {
    chave: 'hotstamping',
    nome: 'Adesivo Transparente com Hotstamping',
    titulo: (t) => t.includes('adesivo') && t.includes('transparente') && /hot ?stamping/.test(t),
  },
  // 15/12: o metalizado com tinta branca também é produto próprio, por folha,
  // com tabela dele. Antes caía na folha comum com o material metalizado.
  {
    chave: 'metalizado-tinta-branca',
    nome: 'Adesivo Metalizado com Tinta Branca',
    titulo: (t) => t.includes('adesivo') && t.includes('metalizado') && t.includes('tinta branca'),
  },
]

// Which of them the model means, whether it said so in `produto` or — as it
// tends to — in `material`.
function sheetVariantFor(produto?: string, material?: string): SheetVariant | undefined {
  const t = normalize(`${produto ?? ''} ${material ?? ''}`)
  if (/hot ?stamping/.test(t)) return SHEET_VARIANTS[1]
  if (t.includes('tinta branca') && /metaliz|prata/.test(t)) return SHEET_VARIANTS[2]
  if (t.includes('tinta branca') && !/metaliz|prata|dourad|ouro/.test(t)) return SHEET_VARIANTS[0]
  return undefined
}

// 15/12: pedido grande de adesivo (mais de 1.000) recebe o preço do site, mas
// a equipe vê se outro processo de produção sai mais em conta.
const ADESIVO_PEDIDO_GRANDE = 1000
function fechamentoAdesivo(quantidade: number): string {
  if (quantidade <= ADESIVO_PEDIDO_GRANDE)
    // Inside the table there is no "big order" to confirm (09/11: only a
    // quantity above the last price tier goes to the team, handled above).
    return '- Pode fechar esse valor normalmente.'
  return (
    `- PEDIDO GRANDE (mais de ${ADESIVO_PEDIDO_GRANDE.toLocaleString('pt-BR')} adesivos): passe o TOTAL acima como o preço do site, ` +
    'e diga numa frase que vai ver com a equipe se consegue um processo de produção mais em conta pra essa quantidade ' +
    '(ex.: "No site fica R$ X, mas vou ver com a equipe o que a gente consegue de preço pra essa quantidade."). ' +
    'Em seguida chame chamar_equipe (motivo: "orçamento de adesivo em grande quantidade: <produto, material, tamanho, quantidade, total do site>"). Não prometa desconto.'
  )
}

function sheetVariantEntry(v: SheetVariant): CatalogEntry | undefined {
  const alvo = normalize(v.nome)
  const api = CATALOG_ENTRIES.filter((e) => e.api)
  return (
    api.find((e) => normalize(String(e.api!.titulo ?? '')).trim() === alvo) ??
    api.find((e) => v.titulo(normalize(String(e.api!.titulo ?? ''))))
  )
}

function quoteSheetVariant(v: SheetVariant, larguraCm: number, alturaCm: number, quantidade: number): string {
  const semTabela = `Não consegui ler a tabela de "${v.nome}" no catálogo. Não estime o valor nem use a tabela de outro adesivo, e não chame esta ferramenta de novo — diga ao cliente que a equipe confirma o preço.`
  const e = sheetVariantEntry(v)
  if (!e?.api) {
    console.error(`calcular_folha_adesivo: produto "${v.nome}" não encontrado no catálogo`)
    return semTabela
  }
  const conflito = apiConflictWarning(e.api)
  if (conflito) return `Produto: ${v.nome}\n${conflito}`
  const tiers = priceTiers(e.api).filter((t) => t.perUnit)
  if (tiers.length === 0) {
    console.error(`calcular_folha_adesivo: "${v.nome}" sem faixas por folha na API`)
    return semTabela
  }

  const perSheet = Math.max(
    Math.floor(SHEET_W_CM / larguraCm) * Math.floor(SHEET_H_CM / alturaCm),
    Math.floor(SHEET_W_CM / alturaCm) * Math.floor(SHEET_H_CM / larguraCm),
  )
  if (perSheet < 1) {
    return `Um adesivo de ${larguraCm}x${alturaCm}cm NÃO cabe na folha de ${SHEET_W_CM}x${SHEET_H_CM}cm de "${v.nome}". Não estime — diga que a equipe confirma se dá pra produzir nesse tamanho.`
  }
  const folhas = Math.ceil(quantidade / perSheet)
  const first = tiers[0]
  const last = tiers[tiers.length - 1]
  const tier = tiers.find((t) => folhas >= t.min && folhas <= t.max) ?? (folhas < first.min ? first : undefined)
  if (!tier) {
    return `Esse pedido daria ${folhas} folhas de "${v.nome}", fora das faixas de preço do catálogo (vão até ${last.max === Number.MAX_SAFE_INTEGER ? last.min : last.max} folhas). Não estime nem faça regra de três — diga que a equipe confirma o preço dessa quantidade.`
  }

  // Options that add to the sheet price (laminação). Totals come ready, so the
  // model never has to add anything by hand.
  const opcionais = asArray<ApiVariation>(e.api.variacoes)
    .filter((o) => o?.nome && Number.isFinite(toNumber(o.valor)) && toNumber(o.valor) > 0)
    .map((o) => `${o.nome} ${brl((tier.price + toNumber(o.valor)) * folhas)}`)
  const ate = tier.max === Number.MAX_SAFE_INTEGER ? `${tier.min}+` : `${tier.min}-${tier.max}`

  return [
    'CÁLCULO OFICIAL DO SISTEMA — use exatamente estes números, não recalcule:',
    `- Produto: ${v.nome} (produto próprio, vendido por folha de ${SHEET_W_CM}x${SHEET_H_CM}cm)`,
    `- Cabem ${perSheet} adesivos de ${larguraCm}x${alturaCm}cm na folha de ${SHEET_W_CM}x${SHEET_H_CM}cm`,
    `- ${quantidade} adesivos ÷ ${perSheet} por folha = ${folhas} folha(s), arredondando pra cima`,
    `- Faixa para ${folhas} folha(s): ${ate} folhas a ${brl(tier.price)}/folha`,
    `- TOTAL: ${brl(tier.price * folhas)}`,
    `- O material já é o deste produto: não pergunte material nem troque pela Folha Adesivo Personalizado, a não ser que o cliente peça outro material.`,
    opcionais.length ? `- Se o cliente pedir um opcional, o total passa a ser: ${opcionais.join('; ')}` : '',
    fechamentoAdesivo(quantidade),
  ]
    .filter(Boolean)
    .join('\n')
}

// O produto próprio de folha (metalizado/transparente com tinta branca,
// hotstamping) escolhido na conversa, pra um recálculo sem ele não cair na
// folha comum.
const produtoFolhaPorChat = new Map<string, { produto: string; at: number }>()
function quoteSheetStickers(
  larguraCm: number,
  alturaCm: number,
  quantidade: number,
  material?: string,
  produto?: string,
): string {
  // Number.isFinite rejects NaN and Infinity as well as 0 and negatives. Without
  // the finite check, an absurd value came back to the customer echoed verbatim
  // ("Um adesivo de Infinityx5cm..."). The upper bounds are sanity limits: a
  // sticker wider than the sheet is handled below, and a million-unit order is
  // a team conversation, not a calculation.
  const valido = (n: number, max: number) => Number.isFinite(n) && n > 0 && n <= max
  if (!valido(larguraCm, 1000) || !valido(alturaCm, 1000) || !valido(quantidade, 1_000_000)) {
    return 'Medidas ou quantidade inválidas. Peça ao cliente a largura e a altura em cm e a quantidade de adesivos.'
  }

  // The two sheet products with a table of their own never touch the common
  // product's table, so they are settled before it is even looked up.
  const variante = sheetVariantFor(produto, material)
  if (variante) return quoteSheetVariant(variante, larguraCm, alturaCm, quantidade)

  const tiers = sheetTiers()
  const materiais = sheetMaterials()
  if (!sheetEntry() || tiers.length === 0) {
    // Names the actual cause, so the Railway log says which half failed instead
    // of only that something did.
    console.error(
      `calcular_folha_adesivo: sem tabela de preço — produto=${sheetEntry()?.heading ?? 'NÃO ENCONTRADO'}, origem=${sheetTiersSource}`,
    )
    return 'Não consegui ler a tabela desse produto no catálogo. Não estime o valor — diga que a equipe confirma o preço.'
  }
  // Try the art both ways round on the sheet and keep whichever fits more.
  const perSheet = Math.max(
    Math.floor(SHEET_W_CM / larguraCm) * Math.floor(SHEET_H_CM / alturaCm),
    Math.floor(SHEET_W_CM / alturaCm) * Math.floor(SHEET_H_CM / larguraCm),
  )
  if (perSheet < 1) {
    return `Um adesivo de ${larguraCm}x${alturaCm}cm NÃO cabe na folha de ${SHEET_W_CM}x${SHEET_H_CM}cm, então esse pedido não é "Folha Adesivo Personalizado". É adesivo grande formato, cobrado por m²: busque "adesivo vinil metro quadrado" e cote por área.`
  }

  const folhas = Math.ceil(quantidade / perSheet)
  // Below the first tier is not an error: whether the source lists tiers from 1
  // or from 100, the smallest-quantity tier is the right (and most expensive
  // per unit) price for a small order. Only going past the largest tier is a
  // real gap, and that one goes to the team.
  const first = tiers[0]
  const last = tiers[tiers.length - 1]
  const tier = tiers.find((t) => folhas >= t.min && folhas <= t.max) ?? (folhas < first.min ? first : undefined)
  if (!tier) {
    return `Esse pedido daria ${folhas} folhas, acima da maior faixa de preço do catálogo (${last.max === Number.MAX_SAFE_INTEGER ? last.min : last.max} folhas). Não estime nem faça regra de três — diga que a equipe confirma o preço dessa quantidade.`
  }

  let extra = 0
  let materialName = materiais[0]?.name ?? 'material padrão'
  if (material) {
    const found = matchMaterial(material, materiais)
    if (found === 'ambiguo') {
      return `"${material}" pode ser mais de um material desse produto. Os reais são: ${materialList()}. Pergunte ao cliente qual exatamente (com mostrar_opcoes) antes de calcular.`
    }
    if (!found) {
      return `O material "${material}" não existe nesse produto. Os reais são: ${materialList()}. Pergunte ao cliente qual desses ele quer (com mostrar_opcoes) antes de calcular.`
    }
    extra = found.extra
    materialName = found.name
  }

  const unit = tier.price + extra
  // 15/12: a folha comum também tem revestimento (sem, laminação brilho ou
  // fosca). Os totais vêm prontos, mas só valem se o cliente pedir.
  const laminacoes = sheetLaminations()
    .filter((l) => l.extra > 0)
    .map((l) => `${l.name} ${brl((unit + l.extra) * folhas)}`)
  return [
    'CÁLCULO OFICIAL DO SISTEMA — use exatamente estes números, não recalcule:',
    `- Produto: Folha Adesivo Personalizado (${SHEET_PRODUCT_CODE}) — ${materialName}`,
    `- Cabem ${perSheet} adesivos de ${larguraCm}x${alturaCm}cm na folha de ${SHEET_W_CM}x${SHEET_H_CM}cm`,
    `- ${quantidade} adesivos ÷ ${perSheet} por folha = ${folhas} folha(s), arredondando pra cima`,
    `- Faixa para ${folhas} folha(s): ${tier.min}-${tier.max} folhas a ${brl(tier.price)}/folha` +
      (extra ? ` + ${brl(extra)} de ${materialName} = ${brl(unit)}/folha` : ''),
    `- TOTAL: ${brl(unit * folhas)} (sem laminação)`,
    // 15/12: laminação só se o cliente pedir (é trabalhosa de fazer).
    laminacoes.length ? `- Só se o CLIENTE PEDIR laminação (não ofereça nem pergunte): ${laminacoes.join('; ')}` : '',
    fechamentoAdesivo(quantidade),
    material ? '' : `- O cliente ainda não escolheu material; este total usa "${materialName}". Materiais reais: ${materialList()}`,
  ]
    .filter(Boolean)
    .join('\n')
}

// --- Tattoo-cartela pricing (deterministic) ---
//
// Same shape of problem as the adhesive sheet above, found in real testing:
// "Cartela Tatuagem Temporária Personalizado" is priced BY CARTELA (a sheet
// of designs), but a customer orders by individual tattoo size ("200
// tatuagens de 3x3cm"). Without a calculator, the assistant — correctly,
// per the instructions at the time — refused to guess the fit and punted the
// whole order to the team instead of closing it on the spot. The fit math is
// identical to the sticker sheet (try both orientations, keep the better
// one); what differs is that this product has two cartela sizes to choose
// from (14x20cm standard, 20x28cm for +R$10,00/un) instead of one fixed
// sheet, and if the art doesn't fit the standard size the calculator should
// try the larger one automatically rather than just giving up.

const CARTELA_PRODUCT_CODE = 'CED11D5E'

function isCartelaHeading(heading: string): boolean {
  const h = normalize(heading)
  return h.includes('cartela') && h.includes('tatuagem')
}

function cartelaEntry(): CatalogEntry | undefined {
  return (
    CATALOG_ENTRIES.find((e) => e.heading.includes(CARTELA_PRODUCT_CODE)) ??
    CATALOG_ENTRIES.find((e) => normalize(e.heading).includes('cartela tatuagem temporaria personalizado')) ??
    CATALOG_ENTRIES.find((e) => isCartelaHeading(e.heading))
  )
}

function staticCartelaEntry(): CatalogEntry | undefined {
  return (
    STATIC_ENTRIES.find((e) => e.heading.includes(CARTELA_PRODUCT_CODE)) ??
    STATIC_ENTRIES.find((e) => isCartelaHeading(e.heading))
  )
}

let cartelaTiersSource = 'indefinido'

function cartelaTiers(): Array<{ min: number; max: number; price: number }> {
  const e = cartelaEntry()
  if (!e) {
    cartelaTiersSource = 'nenhum produto encontrado'
    return []
  }
  if (e.api) {
    const tiers = priceTiers(e.api)
    if (tiers.length > 0) {
      cartelaTiersSource = `API (${tiers.length} faixas, ${tiers[0].perUnit ? 'por unidade' : 'por quantidade'})`
      return tiers.map((t, i) => ({
        min: t.min,
        max: t.perUnit ? t.max : i + 1 < tiers.length ? tiers[i + 1].min - 1 : Number.MAX_SAFE_INTEGER,
        price: t.price,
      }))
    }
    const fallback = tiersFromStaticBody(staticCartelaEntry())
    cartelaTiersSource = fallback.length
      ? `snapshot (API sem faixas; ${fallback.length} faixas)`
      : 'API sem faixas e snapshot sem faixas'
    return fallback
  }
  const own = tiersFromStaticBody(e)
  cartelaTiersSource = own.length ? `snapshot (${own.length} faixas)` : 'snapshot sem faixas'
  return own
}

// Parses "[tamanho-da-cartela] 14x20cm; [tamanho-da-cartela] 20x28cm (+R$
// 10,00)" the same way materialsFromStaticBody parses [material] options.
function cartelaSizesFromStaticBody(
  e: CatalogEntry | undefined,
): Array<{ wCm: number; hCm: number; extra: number }> {
  if (!e) return []
  const line = e.body.split('\n').find((l) => l.includes('Opções:')) ?? ''
  const out: Array<{ wCm: number; hCm: number; extra: number }> = []
  for (const part of line.split(';')) {
    const m = part.match(
      /\[tamanho-da-cartela\]\s*(\d+(?:[.,]\d+)?)\s*x\s*(\d+(?:[.,]\d+)?)\s*cm\s*(?:\(\+R\$\s*([\d.,]+)\))?/i,
    )
    if (m) {
      out.push({
        wCm: Number(m[1].replace(',', '.')),
        hCm: Number(m[2].replace(',', '.')),
        extra: m[3] ? parseBRL(m[3]) : 0,
      })
    }
  }
  return out
}

function cartelaSizes(): Array<{ wCm: number; hCm: number; extra: number }> {
  const e = cartelaEntry()
  if (!e) return []
  if (e.api) {
    const fromApi = asArray<ApiVariation>(e.api.variacoes)
      .filter((v) => v?.nome && /tamanho/i.test(v.opcao ?? ''))
      .map((v) => {
        const m = /(\d+(?:[.,]\d+)?)\s*x\s*(\d+(?:[.,]\d+)?)/.exec(v.nome)
        if (!m) return undefined
        return {
          wCm: Number(m[1].replace(',', '.')),
          hCm: Number(m[2].replace(',', '.')),
          extra: Number.isFinite(toNumber(v.valor)) ? toNumber(v.valor) : 0,
        }
      })
      .filter((x): x is { wCm: number; hCm: number; extra: number } => !!x)
    if (fromApi.length > 0) return fromApi
    return cartelaSizesFromStaticBody(staticCartelaEntry())
  }
  return cartelaSizesFromStaticBody(e)
}

function quoteTattooCartela(
  larguraCm: number,
  alturaCm: number,
  quantidade: number,
  tamanhoCartela?: string,
): string {
  const tiers = cartelaTiers()
  const tamanhos = cartelaSizes()
  if (!cartelaEntry() || tiers.length === 0 || tamanhos.length === 0) {
    console.error(
      `calcular_cartela_tatuagem: dados insuficientes — produto=${cartelaEntry()?.heading ?? 'NÃO ENCONTRADO'}, ` +
        `tiers=${cartelaTiersSource}, tamanhos=${tamanhos.length}`,
    )
    return 'Não consegui ler os tamanhos de cartela ou a tabela de preço desse produto no catálogo. Não estime o valor — diga que a equipe confirma.'
  }
  const valido = (n: number, max: number) => Number.isFinite(n) && n > 0 && n <= max
  if (!valido(larguraCm, 200) || !valido(alturaCm, 200) || !valido(quantidade, 1_000_000)) {
    return 'Medidas ou quantidade inválidas. Peça ao cliente a largura e a altura de UMA tatuagem em cm, e a quantidade de tatuagens.'
  }

  const fitsCount = (t: { wCm: number; hCm: number }) =>
    Math.max(
      Math.floor(t.wCm / larguraCm) * Math.floor(t.hCm / alturaCm),
      Math.floor(t.wCm / alturaCm) * Math.floor(t.hCm / larguraCm),
    )

  let tamanho = tamanhos.find((t) => t.extra === 0) ?? tamanhos[0]
  if (tamanhoCartela) {
    const norm = normalize(tamanhoCartela)
    const found = tamanhos.find((t) => norm.includes(String(t.wCm)) && norm.includes(String(t.hCm)))
    if (found) tamanho = found
  }

  let perCartela = fitsCount(tamanho)
  let avisoTamanho = ''
  if (perCartela < 1) {
    // Doesn't fit the chosen/default cartela — try the largest one available
    // before giving up, same instinct as the sheet calculator's m² fallback.
    const maior = [...tamanhos].sort((a, b) => b.wCm * b.hCm - a.wCm * a.hCm).find((t) => fitsCount(t) >= 1)
    if (!maior) {
      return (
        `Uma arte de ${larguraCm}x${alturaCm}cm não cabe em nenhum tamanho de cartela que a gente tem ` +
        `(${tamanhos.map((t) => `${t.wCm}x${t.hCm}cm`).join('; ')}). Não é esse produto — encaminhe pra equipe confirmar uma alternativa.`
      )
    }
    const padrao = tamanhos.find((t) => t.extra === 0)
    avisoTamanho = `- A arte só coube na cartela maior (${maior.wCm}x${maior.hCm}cm)${padrao ? ` — a de ${padrao.wCm}x${padrao.hCm}cm não comporta esse tamanho` : ''}.`
    tamanho = maior
    perCartela = fitsCount(tamanho)
  }

  const cartelas = Math.ceil(quantidade / perCartela)
  const first = tiers[0]
  const last = tiers[tiers.length - 1]
  const tier = tiers.find((t) => cartelas >= t.min && cartelas <= t.max) ?? (cartelas < first.min ? first : undefined)
  if (!tier) {
    return `Esse pedido daria ${cartelas} cartelas, acima da maior faixa de preço do catálogo (${last.max === Number.MAX_SAFE_INTEGER ? last.min : last.max} cartelas). Não estime nem faça regra de três — diga que a equipe confirma o preço dessa quantidade.`
  }

  const unit = tier.price + tamanho.extra
  return [
    'CÁLCULO OFICIAL DO SISTEMA — use exatamente estes números, não recalcule:',
    `- Produto: Cartela Tatuagem Temporária Personalizado — cartela de ${tamanho.wCm}x${tamanho.hCm}cm` +
      (tamanho.extra ? ` (+${brl(tamanho.extra)}/un)` : ' (tamanho padrão, sem acréscimo)'),
    avisoTamanho,
    `- Cabem ${perCartela} tatuagem(ns) de ${larguraCm}x${alturaCm}cm por cartela`,
    `- ${quantidade} tatuagens ÷ ${perCartela} por cartela = ${cartelas} cartela(s), arredondando pra cima`,
    `- Faixa para ${cartelas} cartela(s): ${tier.min}-${tier.max === Number.MAX_SAFE_INTEGER ? `${tier.min}+` : tier.max} cartelas a ${brl(tier.price)}/cartela` +
      (tamanho.extra ? ` + ${brl(tamanho.extra)} do tamanho maior = ${brl(unit)}/cartela` : ''),
    `- TOTAL: ${brl(unit * cartelas)}`,
    // Inside the table there is no "big order" to confirm (09/11: only a
    // quantity above the last price tier goes to the team, handled above).
    '- Pode fechar esse valor normalmente.',
    `- Tamanhos de cartela disponíveis: ${tamanhos.map((t) => `${t.wCm}x${t.hCm}cm${t.extra ? ` (+${brl(t.extra)})` : ''}`).join('; ')}`,
  ]
    .filter(Boolean)
    .join('\n')
}

// DTF UV stickers (asked on 15/12): the customer gives the size of one
// sticker and how many; we fit them on each format, like the site does, and
// recommend the cheapest. Few units land on A4, a few more on A3, and big
// runs on the half-metre roll, because that is how the price tables fall.
// Print areas: A4 and A3 come from the site's product pages; the roll's
// 56x48cm is an estimate (58x50cm material minus 1cm margin each side).
const DTF_UV_FORMATOS = [
  { code: '0CCEBBDB', nome: 'Cartela A4 (21x30cm)', unidade: 'cartela', wCm: 19, hCm: 27 },
  { code: '9297BB28', nome: 'Cartela A3 (30x42cm)', unidade: 'cartela', wCm: 27, hCm: 40 },
  { code: '80FB7C59', nome: 'Meio metro linear (58x50cm)', unidade: 'meio metro', wCm: 56, hCm: 48 },
]

function entradaPorCodigo(code: string): { live?: CatalogEntry; stat?: CatalogEntry } {
  return {
    live: CATALOG_ENTRIES.find((e) => e.heading.includes(code)),
    stat: STATIC_ENTRIES.find((e) => e.heading.includes(code)),
  }
}

function faixasPorCodigo(code: string): Array<{ min: number; max: number; price: number }> {
  const { live, stat } = entradaPorCodigo(code)
  if (live?.api) {
    const tiers = priceTiers(live.api)
    if (tiers.length > 0) {
      return tiers.map((t, i) => ({
        min: t.min,
        max: t.perUnit ? t.max : i + 1 < tiers.length ? tiers[i + 1].min - 1 : Number.MAX_SAFE_INTEGER,
        price: t.price,
      }))
    }
  }
  const own = live && !live.api ? tiersFromStaticBody(live) : []
  return own.length ? own : tiersFromStaticBody(stat)
}

function quoteDtfUv(larguraCm: number, alturaCm: number, quantidade: number): string {
  const valido = (n: number, max: number) => Number.isFinite(n) && n > 0 && n <= max
  if (!valido(larguraCm, 200) || !valido(alturaCm, 200) || !valido(quantidade, 1_000_000)) {
    return 'Medidas ou quantidade inválidas. Pergunte a largura e a altura de UM adesivo em cm, e quantos adesivos ele precisa.'
  }
  const opcoes: Array<{ nome: string; unidade: string; porFolha: number; folhas: number; preco: number; total: number }> = []
  const linhas: string[] = []
  for (const f of DTF_UV_FORMATOS) {
    const porFolha = Math.max(
      Math.floor(f.wCm / larguraCm) * Math.floor(f.hCm / alturaCm),
      Math.floor(f.wCm / alturaCm) * Math.floor(f.hCm / larguraCm),
    )
    if (porFolha < 1) {
      linhas.push(`- ${f.nome}: não cabe um adesivo de ${larguraCm}x${alturaCm}cm`)
      continue
    }
    const folhas = Math.ceil(quantidade / porFolha)
    const tiers = faixasPorCodigo(f.code)
    const tier = tiers.find((t) => folhas >= t.min && folhas <= t.max) ?? (tiers.length && folhas < tiers[0].min ? tiers[0] : undefined)
    if (!tier) {
      linhas.push(`- ${f.nome}: cabem ${porFolha} por ${f.unidade}; seriam ${folhas}, fora da tabela de preço — a equipe confirma`)
      continue
    }
    const total = tier.price * folhas
    opcoes.push({ nome: f.nome, unidade: f.unidade, porFolha, folhas, preco: tier.price, total })
    linhas.push(`- ${f.nome}: cabem ${porFolha} por ${f.unidade} → ${folhas} × ${brl(tier.price)} = ${brl(total)}`)
  }
  if (opcoes.length === 0) {
    console.error(`calcular_adesivo_dtf: sem preço para ${larguraCm}x${alturaCm} x${quantidade}`)
    return [
      `Nenhum formato de DTF UV deu preço para ${quantidade} adesivo(s) de ${larguraCm}x${alturaCm}cm:`,
      ...linhas,
      'Não estime o valor — diga que a equipe confirma.',
    ].join('\n')
  }
  const melhor = [...opcoes].sort((a, b) => a.total - b.total)[0]
  return [
    'CÁLCULO OFICIAL DO SISTEMA — use exatamente estes números, não recalcule:',
    `- ${quantidade} adesivo(s) DTF UV de ${larguraCm}x${alturaCm}cm, em cada formato:`,
    ...linhas,
    `- MAIS EM CONTA: ${melhor.nome} — ${melhor.folhas} ${melhor.unidade}(s) com ${melhor.porFolha} cada, total ${brl(melhor.total)}. Indique esse.`,
    '- Mostre a indicação e o total. Cite outro formato só se ficar perto no preço.',
    '- O encaixe é uma conta pelo tamanho; a equipe confere na arte quantos cabem de fato.',
  ].join('\n')
}

// --- Frete pela Frenet (21/12, pedido do dono) ---
// The site already quotes freight through Frenet; Sophia now does the same for
// WhatsApp, with the customer's CEP. Only the quote: labels are still bought in
// the Frenet panel (the order integration does not exist for Imprimastore).
// The token lives only in the Railway variable FRENET_TOKEN. Without it the
// tool is not offered and the old rule holds (the team quotes the freight).
// API as the official SDK (github.com/FrenetGatewaydeFretes/frenet-php) calls
// it: POST https://api.frenet.com.br/shipping/quote, header "token", weight in
// kg and sizes in cm.
const FRENET_TOKEN = env('FRENET_TOKEN')
const FRENET_CEP_ORIGEM = (env('FRENET_CEP_ORIGEM') || '31070020').replace(/\D/g, '')
const FRENET_URL = 'https://api.frenet.com.br/shipping/quote'
const FRENET_CACHE_MS = 60 * 60 * 1000
const freteCache = new Map<string, { at: number; texto: string }>()

interface ItemFrete {
  produto: string
  quantidade: number
  largura_cm?: number
  altura_cm?: number
  gramatura?: number
  folhas_por_peca?: number
  formato?: string
  cores?: string
}
interface Pacote { pesoKg: number; comprimento: number; largura: number; altura: number; como: string }

// The API's products carry no weight the relay knows how to read, so the
// package is worked out from what Sophia already has: size, quantity and the
// paper's or material's weight per m². Paper is a flat stack; lona, tecido and
// vinil go rolled in a tube; rigid plates go flat. Anything else (caneca,
// botton, roll-up, camiseta...) has no rule and goes to the team, so a freight
// price is never made up.
const ROLO_RE = /\b(lona|banner|backdrop|tecido|faixa|wind ?banner|adesivo (de )?vinil (m2|m²|metro)|adesivo m2|adesivo m²|adesivo por metro|perfurad|backlight|front ?light)\b/
const RIGIDO_RE = /\b(pvc|acm|placa|ps\b|poliestireno|mdf|acrilico|acrílico|quadro|canvas|foam|polionda)\b/
const PAPEL_RE = /\b(cart(a|ã)o|cartoes|cartões|panfleto|flyer|folder|adesivo|etiqueta|tag|cartaz|poster|pôster|revista|bloco|caderno|envelope|papel|convite|certificado|calendario|calendário|folha|imp(ressao|ressão)|cardapio|cardápio|marca ?pagina|lacre|tatuagem|seda|timbrado|receituario|receituário|comanda)\b/

function gramaturaPadrao(t: string): number {
  if (/cart(a|ã)o|cartoes|cartões|convite|tag|marca ?pagina/.test(t)) return 300
  if (/adesivo|etiqueta|lacre/.test(t)) return 180
  if (/seda/.test(t)) return 25
  if (/cartaz|poster|pôster|certificado|calendario|calendário/.test(t)) return 150
  return 115
}

function estimarPacote(it: ItemFrete): Pacote | string {
  const t = normalize(it.produto ?? '')
  const q = Math.max(1, Math.round(Number(it.quantidade) || 0))
  const a = Number(it.largura_cm)
  const b = Number(it.altura_cm)
  if (!(a > 0 && b > 0)) return `sem a medida de "${it.produto}"`
  const maior = Math.max(a, b)
  const menor = Math.min(a, b)
  const areaM2 = (a / 100) * (b / 100)
  const gInformada = Number(it.gramatura) > 0 ? Number(it.gramatura) : Number((t.match(/(\d{2,3})\s*g\b/) ?? [])[1]) || 0
  if (ROLO_RE.test(t)) {
    const g = gInformada || (/tecido/.test(t) ? 200 : /adesivo|vinil|perfurad/.test(t) ? 250 : 380)
    const total = areaM2 * q
    const bastao = /bastao|bastão|madeira/.test(t) ? 0.25 * q : 0
    const diam = total > 15 ? 20 : total > 5 ? 15 : 10
    return {
      pesoKg: total * g / 1000 * 1.1 + bastao + 0.3,
      comprimento: menor + 10,
      largura: diam,
      altura: diam,
      como: `rolo: ${total.toFixed(2)} m² x ${g} g/m²${bastao ? ' + bastão' : ''}, tubo de ${Math.round(menor + 10)} cm`,
    }
  }
  if (RIGIDO_RE.test(t)) {
    const mm = Number(((t.match(/(\d+(?:[.,]\d+)?)\s*mm/) ?? [])[1] ?? '').replace(',', '.')) || (/acm/.test(t) ? 3 : 2)
    const densidade = /acm/.test(t) ? 1300 : /mdf/.test(t) ? 750 : /acrilico|acrílico/.test(t) ? 1200 : /polionda/.test(t) ? 200 : /foam/.test(t) ? 500 : 1400
    return {
      pesoKg: areaM2 * q * mm * densidade / 1000 * 1.1 + 0.3,
      comprimento: maior + 4,
      largura: menor + 4,
      altura: Math.max(2, (q * mm) / 10 + 2),
      como: `placa: ${q} x ${a}x${b} cm de ${mm} mm`,
    }
  }
  if (PAPEL_RE.test(t)) {
    const g = gInformada || gramaturaPadrao(t)
    const folhas = q * Math.max(1, Number(it.folhas_por_peca) || 1)
    // A stack taller than 20 cm goes as several stacks side by side, the way
    // the box is actually packed (1000 cards of 300g are ~30 cm high).
    const pilha = (folhas * g) / 10000
    const colunas = Math.max(1, Math.ceil(pilha / 20))
    return {
      pesoKg: areaM2 * folhas * g / 1000 * 1.1 + 0.1,
      comprimento: maior + 2,
      largura: (menor + 2) * colunas,
      altura: Math.max(2, pilha / colunas + 1),
      como: `papel: ${folhas} folha(s) ${a}x${b} cm de ${g} g`,
    }
  }
  return `sem regra de embalagem para "${it.produto}"`
}

// 21/12 (regras do dono): o peso vem do cadastro do site sempre que der.
// - Produto de quantidade fixa (50, 100, 500, 1000...): o peso da faixa é o
//   do pacote inteiro, como está lá — não multiplica.
// - Produto por unidade (folha, cartela: 1, 3, 4 folhas): as medidas e o peso
//   do cadastro são de uma unidade e somam pela quantidade.
// - Faixa e banner (por m²): calcula cada peça (estimarPacote) e soma.
// - Na dúvida (produto não achado, faixa sem peso, quantidade fora das
//   faixas, versões com pesos muito diferentes), não calcula: vai pra equipe.
// Peso em kg e medidas em cm, como no export do painel (folha de adesivo:
// 25 x 0,02 x 35 cm, 0,055 kg).
interface MedidasSite { l: number; a: number; c: number; peso: number }
function medidasDoSite(p: ApiProduct): MedidasSite | undefined {
  const m = (p as unknown as { medidas?: Record<string, unknown> }).medidas
  if (!m || typeof m !== 'object') return undefined
  const r = { l: toNumber(m.l), a: toNumber(m.a), c: toNumber(m.c), peso: toNumber(m.peso) }
  return r.peso > 0 ? r : undefined
}

function pacoteDoSite(it: ItemFrete): Pacote | string | 'm2' {
  const nome = normalize(it.produto ?? '').trim()
  if (!nome) return 'sem o nome do produto'
  let achados = CATALOG_ENTRIES.filter((e) => e.api && normalize(e.heading).trim() === nome)
  if (!achados.length) return `não achei "${it.produto}" no cadastro do site`
  const filtra = (campo: 'formato' | 'cores', valor?: string) => {
    const v = normalize(valor ?? '').replace(/\s+/g, '')
    if (!v) return
    const f = achados.filter((e) => normalize(String(e.api?.[campo] ?? '')).replace(/\s+/g, '').includes(v))
    if (f.length) achados = f
  }
  filtra('formato', it.formato)
  filtra('cores', it.cores)
  // 21/12 teste: "Banner" sem formato pegou o peso do 40x60 pra dois 90x120.
  // Vários tamanhos com o mesmo título: acha pela medida da peça, senão pede o
  // formato em vez de usar o peso de outro tamanho.
  const formatos = new Set(achados.map((e) => normalize(String(e.api?.formato ?? '')).replace(/\s+/g, '')))
  if (formatos.size > 1) {
    const [l, a] = [Number(it.largura_cm), Number(it.altura_cm)]
    const pelaMedida = l > 0 && a > 0
      ? achados.filter((e) => {
          const m = String(e.api?.formato ?? '').match(/(\d+(?:[.,]\d+)?)\s*x\s*(\d+(?:[.,]\d+)?)/)
          if (!m) return false
          const [x, y] = [Number(m[1].replace(',', '.')), Number(m[2].replace(',', '.'))]
          return (x === l && y === a) || (x === a && y === l)
        })
      : []
    if (pelaMedida.length) achados = pelaMedida
    else return `PEDIR_FORMATO: "${it.produto}" tem vários tamanhos (${[...new Set(achados.map((e) => e.api?.formato).filter(Boolean))].slice(0, 8).join(', ')})`
  }
  const q = Math.max(1, Math.round(Number(it.quantidade) || 0))
  const p0 = achados[0].api!
  if (m2Config(p0)) return 'm2' // por m²: cada peça pela conta da embalagem
  // Peça avulsa com preço único (Banner 40x60: R$ 39,00 e 0,258 kg cada): o
  // peso é de uma peça e soma pela quantidade; a caixa vem do formato.
  const unica = asArray<Record<string, unknown>>((p0 as unknown as { preco?: unknown }).preco).filter((t) => t && typeof t === 'object' && Object.keys(t).length)
  if (unica.length === 1 && unica[0].qtde == null && unica[0].de == null) {
    const peso = toNumber(unica[0].peso)
    if (!(peso > 0)) return `"${it.produto}" sem peso no cadastro`
    const fmt = (String(p0.formato ?? '').match(/(\d+(?:[.,]\d+)?)\s*x\s*(\d+(?:[.,]\d+)?)/) ?? []).slice(1).map((x) => Number(x.replace(',', '.')))
    const caixa = estimarPacote({ ...it, largura_cm: fmt[0] || it.largura_cm, altura_cm: fmt[1] || it.altura_cm })
    if (typeof caixa === 'string') return caixa
    return { ...caixa, pesoKg: peso * q, como: `site: ${q} peça(s) de ${peso} kg; ${caixa.como}` }
  }
  const tiers = priceTiers(p0)
  if (!tiers.length) return `"${it.produto}" sem tabela de preço pra ler o peso`
  if (tiers[0].perUnit) {
    // Por unidade: medidas de uma unidade, somadas. Só folha/cartela: o
    // cadastro usa a mesma medida padrão de folha (25x35, 0,055 kg) também em
    // caneca e outros, o que não serve — esses vão pra equipe.
    if (!/folha|cartela|adesivo|dtf|metro linear|tatuagem/i.test(normalize(`${p0.titulo} ${p0.formato ?? ''}`))) return `"${it.produto}" sem peso próprio no cadastro`
    const ms = achados.map((e) => medidasDoSite(e.api!)).filter((m): m is MedidasSite => !!m)
    if (!ms.length) return `"${it.produto}" sem peso no cadastro`
    const m = ms.reduce((x, y) => (y.peso > x.peso ? y : x))
    const [maior, menor] = [Math.max(m.l, m.c), Math.min(m.l, m.c)]
    const h = m.a * q
    const colunas = Math.max(1, Math.ceil(h / 30))
    return {
      pesoKg: m.peso * q,
      comprimento: maior,
      largura: menor * colunas,
      altura: Math.max(2, h / colunas),
      como: `site: ${q} un de ${m.peso} kg (${m.l}x${m.c}x${m.a} cm)`,
    }
  }
  // Quantidade fixa: o peso da faixa daquela quantidade, sem multiplicar.
  const pesos: number[] = []
  for (const e of achados) {
    const faixa = asArray<Record<string, unknown>>((e.api as unknown as { preco?: unknown }).preco).find(
      (t) => t && typeof t === 'object' && toNumber(t.qtde) === q,
    )
    const peso = faixa ? toNumber(faixa.peso) : NaN
    if (Number.isFinite(peso) && peso > 0) pesos.push(peso)
  }
  if (!pesos.length) return `"${it.produto}" sem peso cadastrado pra ${q} un (ou ${q} não é uma faixa da tabela)`
  const maxP = Math.max(...pesos)
  if (Math.min(...pesos) < maxP * 0.75) return `"${it.produto}" tem versões com pesos diferentes pra ${q} un`
  // The site gives the weight only; the box comes from the format and the
  // weight (paper density), or from the product's medidas when it has them.
  const m = medidasDoSite(p0)
  const fmt = (String(p0.formato ?? '').match(/(\d+(?:[.,]\d+)?)\s*x\s*(\d+(?:[.,]\d+)?)/) ?? []).slice(1).map((x) => Number(x.replace(',', '.')))
  const [fa, fb] = fmt.length === 2 ? fmt : [Number(it.largura_cm), Number(it.altura_cm)]
  if (!m && !(fa > 0 && fb > 0)) return `"${it.produto}" sem medida pra montar a caixa`
  // Stack height in cm from the weight, paper at about 1 g/cm³.
  const pilha = (maxP * 1000) / (Math.max(fa, 1) * Math.max(fb, 1))
  const colunas = Math.max(1, Math.ceil(pilha / 20))
  return m
    ? { pesoKg: maxP, comprimento: Math.max(m.l, m.c), largura: Math.min(m.l, m.c), altura: Math.max(2, m.a), como: `site: faixa de ${q} un, ${maxP} kg, caixa do cadastro` }
    : { pesoKg: maxP, comprimento: Math.max(fa, fb) + 2, largura: (Math.min(fa, fb) + 2) * colunas, altura: Math.max(2, pilha / colunas + 1), como: `site: faixa de ${q} un, ${maxP} kg, caixa pelo formato ${fa}x${fb}` }
}

function juntarPacotes(ps: Pacote[]): Pacote {
  // One box: the longest side and widest footprint of all, heights stacked.
  return {
    pesoKg: ps.reduce((s, p) => s + p.pesoKg, 0),
    comprimento: Math.max(16, ...ps.map((p) => p.comprimento)),
    largura: Math.max(11, ...ps.map((p) => p.largura)),
    altura: Math.max(2, ps.reduce((s, p) => s + p.altura, 0)),
    como: ps.map((p) => p.como).join('; '),
  }
}

const FRETE_SEM_COTACAO =
  'Não invente frete nem prazo de envio: diga numa frase que a equipe calcula a entrega e confirma por aqui, chame chamar_equipe com quando="no_pedido" (motivo: "frete: <CEP> — <itens>") e siga o pedido.'

async function cotarFrete(cepBruto: string, valorPedido: number, itens: ItemFrete[]): Promise<string> {
  const cep = String(cepBruto ?? '').replace(/\D/g, '')
  if (cep.length !== 8) return `CEP "${cepBruto}" inválido (precisa de 8 números). Peça o CEP de novo ao cliente.`
  if (!FRENET_TOKEN) return `Cálculo de frete desligado. ${FRETE_SEM_COTACAO}`
  const lista = Array.isArray(itens) ? itens.filter((i) => i && typeof i === 'object') : []
  if (!lista.length) return 'Informe os itens do pedido (produto, quantidade e medida de cada peça) pra calcular o frete.'
  const pacotes: Pacote[] = []
  for (const it of lista) {
    const site = pacoteDoSite(it)
    const p = site === 'm2' ? estimarPacote(it) : site
    if (typeof p === 'string' && p.startsWith('PEDIR_FORMATO: ')) {
      return `${p.slice(15)}. Chame calcular_frete de novo com o formato de cada item (ex.: formato "90x120cm").`
    }
    if (typeof p === 'string') {
      console.log(`frete: ${p} — vai pra equipe`)
      return `Não dá pra calcular o frete automático deste pedido (${p}). ${FRETE_SEM_COTACAO}`
    }
    pacotes.push(p)
  }
  const pk = juntarPacotes(pacotes)
  const valor = Number.isFinite(valorPedido) && valorPedido > 0 ? Math.round(valorPedido * 100) / 100 : 0
  const corpo = {
    SellerCEP: FRENET_CEP_ORIGEM,
    RecipientCEP: cep,
    ShipmentInvoiceValue: valor,
    RecipientCountry: 'BR',
    ShippingItemArray: [
      {
        SKU: 'pedido-whatsapp',
        Category: 'Impressos',
        isFragile: false,
        Quantity: 1,
        Weight: Math.round(Math.max(0.1, pk.pesoKg) * 1000) / 1000,
        Length: Math.ceil(pk.comprimento),
        Width: Math.ceil(pk.largura),
        Height: Math.ceil(pk.altura),
      },
    ],
  }
  const chave = JSON.stringify(corpo)
  const guardado = freteCache.get(chave)
  if (guardado && Date.now() - guardado.at < FRENET_CACHE_MS) return guardado.texto
  const cepFmt = `${cep.slice(0, 5)}-${cep.slice(5)}`
  let data: { ShippingSevicesArray?: unknown; Message?: unknown } = {}
  try {
    const res = await fetch(FRENET_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', token: FRENET_TOKEN },
      body: chave,
      signal: AbortSignal.timeout(15_000),
    })
    const bruto = await res.text()
    if (!res.ok) {
      console.error(`frete: Frenet HTTP ${res.status} (CEP ${cep.slice(0, 5)}xxx): ${bruto.slice(0, 200)}`)
      return `A cotação de frete falhou agora. ${FRETE_SEM_COTACAO}`
    }
    data = JSON.parse(bruto) as typeof data
  } catch (err) {
    console.error(`frete: Frenet sem resposta (CEP ${cep.slice(0, 5)}xxx):`, err)
    return `A cotação de frete falhou agora. ${FRETE_SEM_COTACAO}`
  }
  const servicos = (Array.isArray(data.ShippingSevicesArray) ? data.ShippingSevicesArray : []) as Record<string, unknown>[]
  const ok = servicos
    .map((s) => ({
      nome: String(s.ServiceDescription ?? '').trim(),
      transportadora: String(s.Carrier ?? '').trim(),
      preco: toNumber(s.ShippingPrice),
      dias: Math.round(toNumber(s.DeliveryTime)),
      erro: s.Error === true || s.Error === 'true',
    }))
    .filter((s) => !s.erro && s.nome && Number.isFinite(s.preco) && s.preco > 0)
    .sort((x, y) => x.preco - y.preco)
    .slice(0, 4)
  console.log(
    `frete: CEP ${cep.slice(0, 5)}xxx, ${corpo.ShippingItemArray[0].Weight} kg ${corpo.ShippingItemArray[0].Length}x${corpo.ShippingItemArray[0].Width}x${corpo.ShippingItemArray[0].Height} cm (${pk.como}) → ${ok.length} opção(ões)${ok.length ? `: ${ok.map((s) => `${s.nome} ${brl(s.preco)} ${s.dias}d`).join(', ')}` : ` — ${JSON.stringify(data).slice(0, 200)}`}`,
  )
  if (!ok.length) return `A Frenet não trouxe nenhuma opção de envio pro CEP ${cepFmt}. ${FRETE_SEM_COTACAO}`
  const texto = [
    `FRETE CALCULADO (Frenet) pro CEP ${cepFmt} — use exatamente estes valores:`,
    ...ok.map((s) => `- ${s.nome}${s.transportadora && !normalize(s.nome).includes(normalize(s.transportadora)) ? ` (${s.transportadora})` : ''}: ${brl(s.preco)}${s.dias > 0 ? `, ${s.dias} dia(s) útil(eis) de envio` : ''}`),
    '- O prazo de envio começa depois da produção: some os dois quando falar de prazo.',
    ok.length > 1
      ? '- Pergunte qual ele prefere com mostrar_opcoes: título = nome do serviço; descrição = valor e dias de envio (ex.: "R$ 23,40 · 5 dias úteis"); valor = nome e preço (ex.: "PAC R$ 23,40").'
      : '- Só tem essa opção: diga o valor e o prazo de envio numa frase.',
    '- Escolhido o envio, o frete entra como linha da entrega no resumo e soma no total. Não explique como o frete é calculado.',
  ].join('\n')
  freteCache.set(chave, { at: Date.now(), texto })
  return texto
}

// --- Motoboy pela Uber Direct (21/12, pedido do dono) ---
// When the customer picks Motoboy/Uber, Sophia quotes the ride from the office
// to the customer's address and gives the value and the trip time. Only the
// quote (POST /v1/customers/{id}/delivery_quotes): this code never creates a
// delivery — calling the courier stays with the team, on the day the order is
// ready. Credentials live only in the Railway variables UBER_CUSTOMER_ID,
// UBER_CLIENT_ID and UBER_CLIENT_SECRET; without them the tool is not offered
// and motoboy goes to the team as before.
// API as developer.uber.com/docs/deliveries describes it: OAuth token from
// https://auth.uber.com/oauth/v2/token (client_credentials, scope
// eats.deliveries, valid 30 days, 100 per hour — so it is cached); addresses
// go as JSON-encoded strings; fee comes in centavos, duration in minutes, and
// a quote is valid for 15 minutes.
const UBER_CUSTOMER_ID = env('UBER_CUSTOMER_ID')
const UBER_CLIENT_ID = env('UBER_CLIENT_ID')
const UBER_CLIENT_SECRET = env('UBER_CLIENT_SECRET')
const UBER_ATIVO = !!(UBER_CUSTOMER_ID && UBER_CLIENT_ID && UBER_CLIENT_SECRET)
const UBER_RETIRADA = {
  street_address: ['Rua São Fidélis, 701'],
  city: 'Belo Horizonte',
  state: 'MG',
  zip_code: '31070-020',
  country: 'BR',
}
const UBER_CACHE_MS = 10 * 60 * 1000
const motoboyCache = new Map<string, { at: number; texto: string }>()
let uberToken: { valor: string; expira: number } | undefined

async function tokenUber(renovar = false): Promise<string> {
  if (!renovar && uberToken && Date.now() < uberToken.expira) return uberToken.valor
  const corpo = new URLSearchParams({
    client_id: UBER_CLIENT_ID,
    client_secret: UBER_CLIENT_SECRET,
    grant_type: 'client_credentials',
    scope: 'eats.deliveries',
  })
  const res = await fetch('https://auth.uber.com/oauth/v2/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: corpo.toString(),
    signal: AbortSignal.timeout(15_000),
  })
  const bruto = await res.text()
  if (!res.ok) throw new Error(`token HTTP ${res.status}: ${bruto.slice(0, 200)}`)
  const d = JSON.parse(bruto) as { access_token?: string; expires_in?: number }
  if (!d.access_token) throw new Error(`token sem access_token: ${bruto.slice(0, 200)}`)
  // Renewed a day before it runs out.
  const vida = (Number(d.expires_in) || 2_592_000) * 1000
  uberToken = { valor: d.access_token, expira: Date.now() + Math.max(60_000, vida - 24 * 60 * 60 * 1000) }
  return uberToken.valor
}

// The form has no state field; the CEP tells it.
function ufDoCep(cep: string): string {
  const n = Number(cep.slice(0, 5))
  const faixas: [number, number, string][] = [
    [1000, 19999, 'SP'], [20000, 28999, 'RJ'], [29000, 29999, 'ES'], [30000, 39999, 'MG'], [40000, 48999, 'BA'],
    [49000, 49999, 'SE'], [50000, 56999, 'PE'], [57000, 57999, 'AL'], [58000, 58999, 'PB'], [59000, 59999, 'RN'],
    [60000, 63999, 'CE'], [64000, 64999, 'PI'], [65000, 65999, 'MA'], [66000, 68899, 'PA'], [68900, 68999, 'AP'],
    [69000, 69299, 'AM'], [69300, 69399, 'RR'], [69400, 69899, 'AM'], [69900, 69999, 'AC'], [70000, 72799, 'DF'],
    [72800, 72999, 'GO'], [73000, 73699, 'DF'], [73700, 76799, 'GO'], [76800, 76999, 'RO'], [77000, 77999, 'TO'],
    [78000, 78899, 'MT'], [79000, 79999, 'MS'], [80000, 87999, 'PR'], [88000, 89999, 'SC'], [90000, 99999, 'RS'],
  ]
  return faixas.find(([a, b]) => n >= a && n <= b)?.[2] ?? ''
}

interface EnderecoMotoboy {
  rua?: string
  numero?: string
  bairro?: string
  cidade?: string
  cep?: string
}

const MOTOBOY_SEM_COTACAO =
  'Não invente valor nem tempo do motoboy: diga numa frase que a equipe calcula a entrega e confirma por aqui, chame chamar_equipe com quando="no_pedido" (motivo: "motoboy: <endereço>") e siga o pedido.'

// The address the model passed, completed with the form when it is the same
// CEP (or when the model passed nothing).
function enderecoParaMotoboy(dado: EnderecoMotoboy, ficha?: FichaCadastro): EnderecoMotoboy {
  const s = (x: unknown) => (typeof x === 'string' || typeof x === 'number' ? String(x).trim() : '')
  const e = { rua: s(dado.rua), numero: s(dado.numero), bairro: s(dado.bairro), cidade: s(dado.cidade), cep: s(dado.cep).replace(/\D/g, '') }
  const cepFicha = (ficha?.cep ?? '').replace(/\D/g, '')
  const vazio = !e.rua && !e.numero && !e.bairro && !e.cep
  if (ficha && (vazio || (e.cep && e.cep === cepFicha))) {
    return {
      rua: e.rua || ficha.rua || (ficha.rua ? '' : ficha.endereco),
      numero: e.numero || ficha.numero || '',
      bairro: e.bairro || ficha.bairro || '',
      cidade: e.cidade || ficha.cidade || '',
      cep: e.cep || cepFicha,
    }
  }
  return e
}

async function cotarMotoboy(dado: EnderecoMotoboy, ficha?: FichaCadastro): Promise<string> {
  if (!UBER_ATIVO) return `Cotação de motoboy desligada. ${MOTOBOY_SEM_COTACAO}`
  const e = enderecoParaMotoboy(dado, ficha)
  const cep = e.cep ?? ''
  if (cep.length !== 8 || !e.rua) {
    return 'Falta o endereço de entrega (rua, número e CEP). Se a ficha ainda não voltou, diga numa frase que, com a ficha preenchida, você já calcula o motoboy; não peça o endereço por escrito.'
  }
  const cepFmt = `${cep.slice(0, 5)}-${cep.slice(5)}`
  const linha1 = [e.rua, e.numero].filter(Boolean).join(', ')
  const entrega = {
    street_address: [e.bairro ? `${linha1} - ${e.bairro}` : linha1],
    city: e.cidade || 'Belo Horizonte',
    state: ufDoCep(cep) || 'MG',
    zip_code: cepFmt,
    country: 'BR',
  }
  const corpo = JSON.stringify({ pickup_address: JSON.stringify(UBER_RETIRADA), dropoff_address: JSON.stringify(entrega) })
  const guardado = motoboyCache.get(corpo)
  if (guardado && Date.now() - guardado.at < UBER_CACHE_MS) return guardado.texto
  const url = `https://api.uber.com/v1/customers/${encodeURIComponent(UBER_CUSTOMER_ID)}/delivery_quotes`
  let data: Record<string, unknown> = {}
  try {
    let tentativa = 0
    for (;;) {
      const token = await tokenUber(tentativa > 0)
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: corpo,
        signal: AbortSignal.timeout(15_000),
      })
      const bruto = await res.text()
      // An expired or revoked token: one new token, one more try.
      if (res.status === 401 && tentativa === 0) { tentativa++; continue }
      try { data = JSON.parse(bruto) as Record<string, unknown> } catch { data = {} }
      if (!res.ok) {
        const codigo = String(data.code ?? '')
        console.error(`uber: cotação HTTP ${res.status} (CEP ${cep.slice(0, 5)}xxx) ${codigo}: ${bruto.slice(0, 300)}`)
        if (/undeliverable|unknown_location|address|invalid_params/i.test(codigo)) {
          return `A Uber não atende esse endereço pelo motoboy agora (CEP ${cepFmt}). ${MOTOBOY_SEM_COTACAO}`
        }
        return `A cotação do motoboy falhou agora. ${MOTOBOY_SEM_COTACAO}`
      }
      break
    }
  } catch (err) {
    console.error(`uber: cotação sem resposta (CEP ${cep.slice(0, 5)}xxx):`, err)
    return `A cotação do motoboy falhou agora. ${MOTOBOY_SEM_COTACAO}`
  }
  const taxa = toNumber(data.fee) / 100
  const moeda = String(data.currency_type ?? data.currency ?? '').toUpperCase()
  const total = Math.round(toNumber(data.duration))
  const ateColeta = Math.round(toNumber(data.pickup_duration))
  const trajeto = Number.isFinite(total) && Number.isFinite(ateColeta) && total > ateColeta ? total - ateColeta : total
  console.log(`uber: CEP ${cep.slice(0, 5)}xxx → ${Number.isFinite(taxa) ? brl(taxa) : '?'} ${moeda}, ${total} min no total (${ateColeta} até a coleta), cotação ${String(data.id ?? '').slice(0, 12)}`)
  if (!Number.isFinite(taxa) || taxa <= 0 || (moeda && moeda !== 'BRL')) {
    return `A Uber não trouxe um valor válido pro motoboy (CEP ${cepFmt}). ${MOTOBOY_SEM_COTACAO}`
  }
  const texto = [
    `MOTOBOY CALCULADO (Uber) pro CEP ${cepFmt} — use exatamente este valor:`,
    `- Entrega por motoboy: ${brl(taxa)}${Number.isFinite(trajeto) && trajeto > 0 ? `, cerca de ${trajeto} min de trajeto depois que o motoboy pega o pedido no escritório` : ''}.`,
    '- É o valor de agora: a equipe chama o motoboy quando o pedido fica pronto e confirma o valor do dia. Diga isso numa frase curta.',
    '- O motoboy sai depois da produção: o prazo é o da produção, com a entrega no mesmo dia em que fica pronto.',
    '- Peça grande (lona, backdrop ou placa com mais de 1 m) ou muitas caixas: diga que a equipe confirma o veículo e chame chamar_equipe com quando="no_pedido".',
    '- Escolhido, o motoboy entra como linha da entrega no resumo e soma no total. Não explique como o valor é calculado.',
  ].join('\n')
  motoboyCache.set(corpo, { at: Date.now(), texto })
  return texto
}

// At start, with the credentials in place, one quote to a fixed address on
// the office's own street (the account's radius is about 5 km; the Prefeitura,
// at 5.7 km, came back undeliverable on 22/12) so the log shows whether the
// account answers with a price. No delivery is created.
async function testarUberNoInicio(): Promise<void> {
  if (!UBER_ATIVO) {
    console.log('uber: credenciais faltando (UBER_CUSTOMER_ID, UBER_CLIENT_ID, UBER_CLIENT_SECRET) — motoboy segue com a equipe')
    return
  }
  try {
    const t = await cotarMotoboy({ rua: 'Rua São Fidélis', numero: '300', bairro: 'Nova Vista', cidade: 'Belo Horizonte', cep: '31070020' })
    console.log(`uber-teste: ${t.split('\n').slice(0, 2).join(' | ')}`)
  } catch (err) {
    console.error('uber-teste: falhou:', err)
  }
}

const AI_TOOLS: Anthropic.Messages.Tool[] = [
  {
    name: 'buscar_catalogo',
    description: 'Busca produtos do catálogo (preço, formato, material, opções). Use antes de falar de qualquer produto ou preço.',
    input_schema: {
      type: 'object',
      properties: {
        termo: { type: 'string', description: 'Ex.: "cartao de visita", "adesivo redondo 5x5cm", "banner lona".' },
        quantidade: { type: 'number', description: 'Quantidade que o cliente já disse; mostra só as faixas perto dela. Omita se ele não disse.' },
      },
      required: ['termo'],
    },
  },
  {
    name: 'mostrar_opcoes',
    description:
      'Envia a pergunta com opções clicáveis (até 3 = botões, 4 a 10 = lista). Depois dela, não escreva mais nada. Opções de produto vêm literalmente da busca (as listas fixas das instruções, como entrega, valem como estão). Até 20 opções (acima de 10 vira duas listas): mostre TODAS as que a busca trouxe; mais de 20, estreite antes. Uma opção só não é escolha: responda em texto.',
    input_schema: {
      type: 'object',
      properties: {
        pergunta: { type: 'string', description: 'Pergunta curta, ex.: "Qual tamanho você prefere?"' },
        opcoes: {
          type: 'array',
          minItems: 2,
          maxItems: 20,
          items: {
            type: 'object',
            properties: {
              titulo: { type: 'string', description: 'Até 20 caracteres, o essencial primeiro. Ex.: "10x15cm".' },
              descricao: { type: 'string', description: 'Opcional, até 72 caracteres: uso ou benefício. Nunca preço ou acréscimo, exceto na lista de quantidade: ali vai o preço daquela linha igual ao site (ex.: "R$ 2,50 cada").' },
              valor: { type: 'string', description: 'A escolha por extenso, sem preço — volta pra você quando ele tocar.' },
              produto: { type: 'string', description: 'Só quando as opções são modelos/produtos diferentes: título exato da busca (vira carrossel com foto). Vazio nas demais perguntas.' },
            },
            required: ['titulo', 'valor'],
          },
        },
        foto_produto: {
          type: 'string',
          description:
            'Título exato da busca do produto que ele já escolheu pelo nome (ex.: pediu "botton 44mm" → "Botton 44mm"): o sistema manda a foto só desse produto antes da pergunta, no lugar do carrossel. Vazio nas demais.',
        },
      },
      required: ['pergunta', 'opcoes'],
    },
  },
  {
    name: 'calcular_folha_adesivo',
    description:
      'Preço oficial de adesivo cortado em folha 30x45cm (e dos produtos "transparente com tinta branca", "metalizado com tinta branca" e "hotstamping"): quantos cabem, quantas folhas, faixa, total com e sem laminação. Use sempre que pedirem adesivo personalizado por tamanho e quantidade; nunca calcule de cabeça.',
    input_schema: {
      type: 'object',
      properties: {
        largura_cm: { type: 'number', description: 'Da mensagem mais recente do cliente.' },
        altura_cm: { type: 'number', description: 'Da mensagem mais recente do cliente.' },
        quantidade: { type: 'number', description: 'Quantidade de ADESIVOS (não folhas).' },
        material: { type: 'string', description: 'Ex.: "Vinil Adesivo Brilho". Vazio se ele não escolheu.' },
        produto: { type: 'string', description: 'Vazio = adesivo comum (Folha Adesivo Personalizado); "transparente tinta branca", "metalizado tinta branca" ou "hotstamping" para esses produtos.' },
      },
      required: ['largura_cm', 'altura_cm', 'quantidade'],
    },
  },
  {
    name: 'calcular_adesivo_dtf',
    description:
      'Preço oficial de adesivo DTF UV (copo, garrafa, objeto) pelo tamanho de cada adesivo e a quantidade: quantos cabem na cartela A4, na A3 e no meio metro linear, quantas vão e o total de cada, indicando o mais em conta. Use assim que tiver tamanho e quantidade, ANTES de mostrar os formatos; nunca calcule de cabeça.',
    input_schema: {
      type: 'object',
      properties: {
        largura_cm: { type: 'number', description: 'De UM adesivo.' },
        altura_cm: { type: 'number', description: 'De UM adesivo.' },
        quantidade: { type: 'number', description: 'Quantidade de ADESIVOS (não cartelas).' },
      },
      required: ['largura_cm', 'altura_cm', 'quantidade'],
    },
  },
  {
    name: 'calcular_cartela_tatuagem',
    description:
      'Preço oficial de tatuagem temporária (vendida por cartela): quantas cabem, quantas cartelas e total, trocando de cartela se precisar. Use sempre para tatuagem por tamanho e quantidade.',
    input_schema: {
      type: 'object',
      properties: {
        largura_cm: { type: 'number', description: 'De UMA tatuagem.' },
        altura_cm: { type: 'number', description: 'De UMA tatuagem.' },
        quantidade: { type: 'number', description: 'Quantidade de TATUAGENS (não cartelas).' },
        tamanho_cartela: { type: 'string', description: 'Só se ele escolheu, ex.: "20x28cm".' },
      },
      required: ['largura_cm', 'altura_cm', 'quantidade'],
    },
  },
  {
    name: 'comparar_precos',
    description:
      'Compara todas as versões de um produto de formato fixo (panfleto, cartão, adesivo, cartaz...) na quantidade do cliente: mais baratas no tamanho pedido e tamanhos próximos que saem mais em conta; quantidade fora da tabela traz as faixas vizinhas. Use antes do primeiro preço. Repita os valores como vieram.',
    input_schema: {
      type: 'object',
      properties: {
        produto: { type: 'string', description: 'Ex.: "panfleto", "cartao pvc", "adesivo vinil".' },
        largura_cm: { type: 'number' },
        altura_cm: { type: 'number' },
        quantidade: { type: 'number' },
      },
      required: ['produto', 'largura_cm', 'altura_cm', 'quantidade'],
    },
  },
  {
    name: 'calcular_revista_folha',
    description:
      'Revista que NÃO existe pronta no site (outro número de páginas, capa em outro papel), até 30 unidades: calcula pela folha avulsa couchê (21x30 fechada → A3, 15x21 → A4; 4 páginas por folha, sempre frente e verso; +R$ 3,00 de dobra e R$ 5,00 de grampo e corte por revista). Use sempre nesse caso; nunca calcule de cabeça. Acima de 30 revistas: chamar_equipe.',
    input_schema: {
      type: 'object',
      properties: {
        largura_cm: { type: 'number', description: 'Largura da revista fechada, em cm.' },
        altura_cm: { type: 'number', description: 'Altura da revista fechada, em cm.' },
        paginas: { type: 'number', description: 'Total de páginas, contando capa.' },
        quantidade: { type: 'number' },
        gramas_miolo: { type: 'number', description: 'Gramatura do couchê do miolo (90, 115, 150, 170, 250 ou 300).' },
        gramas_capa: { type: 'number', description: 'Só se a capa for de outra gramatura. No máximo 170.' },
        cores: { type: 'string', description: 'Sempre "4x4": revista é impressa frente e verso.' },
      },
      required: ['largura_cm', 'altura_cm', 'paginas', 'quantidade', 'gramas_miolo'],
    },
  },
  {
    name: 'calcular_metro_quadrado',
    description:
      'Preço oficial de produto por m² (Banner Personalizado, Backdrop/Lona, Adesivo m², Tecido, Faixa, Placa PVC e o que a busca mostrar "PREÇO POR m²"), com mínimo por peça e acréscimos. Use sempre; nunca calcule de cabeça.',
    input_schema: {
      type: 'object',
      properties: {
        produto: { type: 'string', description: 'Título da ficha como veio na busca, sem as opções.' },
        largura_cm: { type: 'number', description: 'Em cm (1,5m = 150).' },
        altura_cm: { type: 'number', description: 'Em cm.' },
        quantidade: { type: 'number', description: '1 se ele não disse.' },
        opcoes: { type: 'array', items: { type: 'string' }, description: 'Escolhas dele com o nome das ESCOLHAS, ex.: ["Lona Fosca 380g", "Ilhós nas extremidades"].' },
      },
      required: ['produto', 'largura_cm', 'altura_cm', 'quantidade'],
    },
  },
  {
    name: 'oferecer_fechamento',
    description:
      'Manda os botões "✅ Fechar pedido / ✏️ Ajustar pedido / Falar com atendente" depois da sua mensagem. Só quando o orçamento está completo e ele já disse que não precisa de mais nada; nunca junto de uma pergunta de verdade.',
    input_schema: {
      type: 'object',
      properties: {
        valor_total: { type: 'number', description: 'Total informado, todos os itens, ex.: 198.00.' },
        produto: { type: 'string', description: 'Ex.: "Panfleto 10x15cm 1000un".' },
      },
      required: ['valor_total'],
    },
  },
  {
    name: 'salvar_nota_cliente',
    description:
      'Guarda uma frase sobre preferência de compra do cliente para a próxima vez (ex.: "retira no Oiapoque"). Raramente; nunca dado sensível; sem avisar o cliente.',
    input_schema: {
      type: 'object',
      properties: { nota: { type: 'string', description: 'Até ~200 caracteres.' } },
      required: ['nota'],
    },
  },
  {
    name: 'chamar_equipe',
    description:
      'Registra algo para a equipe. quando="no_pedido" (o normal): dúvida que você não sabe responder, orçamento sem preço no site (quantidade acima da tabela, medida ou material que não tem), arte a criar, frete, prazo curto, boleto, parcelamento, 50% na entrega. Fica anotado e vai num relatório só pro atendente no fim (quando ele fecha o pedido ou toca em falar com o atendente); você diz que anotou pra equipe confirmar e segue com "Quer mais alguma coisa?". quando="agora": só quando o cliente pede pessoa ou atendente, reclama, cancela, quer saber de um pedido já feito, ou quando ele diz que é só isso e o que ficou anotado não tem preço pra fechar. Uma vez por assunto.',
    input_schema: {
      type: 'object',
      properties: {
        quando: { type: 'string', enum: ['no_pedido', 'agora'], description: 'no_pedido = vai no aviso do fechamento; agora = avisa já.' },
        setor: { type: 'string', description: 'Setor que ele pediu, se pediu.' },
        motivo: { type: 'string', description: 'O que resolver, ex.: "confirmar 10 roll-ups 80x200".' },
      },
      required: ['motivo', 'quando'],
    },
  },
  {
    name: 'calcular_frete',
    description:
      'Frete oficial pela Frenet (Correios e transportadoras) pro CEP do cliente: opções com valor e dias de envio. Use quando ele escolher Correios/envio ou perguntar o frete e você tiver o CEP; nunca estime frete de cabeça.',
    input_schema: {
      type: 'object',
      properties: {
        cep: { type: 'string', description: 'CEP de entrega, 8 números.' },
        valor_pedido: { type: 'number', description: 'Total dos itens, sem a entrega.' },
        itens: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              produto: { type: 'string', description: 'Título exato da busca, ex.: "Cartão de visita Promocional".' },
              formato: { type: 'string', description: 'Da versão escolhida, sempre que tiver, ex.: "9x5cm", "90x120cm".' },
              cores: { type: 'string', description: 'Da versão escolhida, ex.: "4x4".' },
              quantidade: { type: 'number', description: 'A quantidade da faixa (ex.: 1000). Folha/cartela: o número de folhas.' },
              largura_cm: { type: 'number', description: 'Só produto por m² (banner, faixa, lona): de UMA peça.' },
              altura_cm: { type: 'number', description: 'Só produto por m²: de UMA peça.' },
            },
            required: ['produto', 'quantidade'],
          },
        },
      },
      required: ['cep', 'valor_pedido', 'itens'],
    },
  },
  {
    name: 'calcular_motoboy',
    description:
      'Valor e tempo do motoboy pela Uber, do escritório até o endereço do cliente. Use quando ele escolher Motoboy/Uber e você tiver o endereço; sem campos, usa o endereço da ficha. Endereço que ele digitou na conversa também vale: chame com os campos, sem esperar a ficha. Nunca estime o motoboy de cabeça.',
    input_schema: {
      type: 'object',
      properties: {
        rua: { type: 'string', description: 'Só se ele disse um endereço diferente do da ficha.' },
        numero: { type: 'string' },
        bairro: { type: 'string' },
        cidade: { type: 'string' },
        cep: { type: 'string', description: 'CEP de entrega, 8 números.' },
      },
    },
  },
]
// Without the token the freight tool is not offered at all, so the model keeps
// the old rule (the team quotes the delivery) instead of promising a number.
const AI_TOOLS_ATIVAS = AI_TOOLS.filter((t) => (t.name !== 'calcular_frete' || FRENET_TOKEN) && (t.name !== 'calcular_motoboy' || UBER_ATIVO))

// Built per request rather than once at startup: the catalog is reloaded from
// the API every few hours and its category list changes with it. Frozen at
// boot, this block would keep describing the static snapshot's categories while
// the search tool answered from the live one. Rebuilding identical text still
// hits the prompt cache — it only misses when the catalog genuinely changed,
// which is exactly when it should.
function buildSystem(ttl: '5m' | '1h' = '1h'): Anthropic.Messages.TextBlockParam[] {
  // Where today's prices come from. The instructions say prices are current and
  // need no caveat — true while the live API is loaded, and false the moment it
  // isn't, since the static snapshot is months behind. Without this line the
  // assistant would state stale prices with full confidence in exactly the
  // situation where it should hedge.
  // Age-based, not just "did it ever load". This used to be set once on the
  // first success and never cleared, so after one good load at boot the
  // assistant kept telling customers the prices were current even if every
  // refresh since had failed for days.
  const catalogoFresco = catalogLoadedAt > 0 && Date.now() - catalogLoadedAt < 2 * CATALOG_REFRESH_MS
  const freshness = catalogoFresco
    ? 'Os preços que a busca devolve vieram do sistema da Quick Gráfica e estão atualizados. Pode usá-los com confiança.'
    : 'ATENÇÃO: a consulta ao sistema da Quick Gráfica falhou ou está desatualizada, e você pode estar com uma cópia antiga do catálogo. Os preços podem estar defasados — dê o valor como referência e diga que a equipe confirma o valor atual antes de fechar.'

  return [
    {
      type: 'text',
      text: AI_INSTRUCTIONS,
      cache_control: { type: 'ephemeral', ttl },
    },
    {
      type: 'text',
      text: `Categorias e subcategorias disponíveis no catálogo:\n${CATALOG_OVERVIEW}\n\n${freshness}`,
      cache_control: { type: 'ephemeral', ttl },
    },
  ]
}

// --- Queue ---

interface InboundMessage {
  id: number
  timestamp: number
  wamid: string
  from: string
  pushName: string
  type: string
  text?: string
  mediaId?: string
  mimeType?: string
  filename?: string
  latitude?: number
  longitude?: number
  reactionEmoji?: string
  reactionTargetWamid?: string
}

let queue: InboundMessage[] = []
let nextId = 1
const MAX_QUEUE = 1000

function enqueue(msg: Omit<InboundMessage, 'id' | 'timestamp'>): void {
  queue.push({ ...msg, id: nextId++, timestamp: Date.now() })
  if (queue.length > MAX_QUEUE) {
    queue = queue.slice(queue.length - MAX_QUEUE)
  }
}

// --- Conversation log (persisted to disk, for the /dashboard viewer) ---

interface LogEntry {
  direction: 'in' | 'out'
  chatId: string
  pushName?: string
  text: string
  timestamp: number
  wamid?: string
  // Strictly increasing write order. Timestamps cannot do this job: two messages
  // in one webhook batch routinely land on the same millisecond, and a reply is
  // logged after the next message was already stamped — both of which made
  // buildHistory silently drop turns. Absent on entries written before this
  // field existed, which sort as oldest and is correct for them.
  seq?: number
  // 'eco': a message the business sent from the WhatsApp Business app on a
  // number that also runs on the API (a person on the phone, or Meta's own
  // agent) — Meta reports those as smb_message_echoes. Absent = sent by us.
  origem?: 'eco' | 'sombra'
}

const DATA_DIR = process.env.DATA_DIR ?? '.'
const LOG_FILE = `${DATA_DIR}/conversas.json`
const LOG_TMP = `${LOG_FILE}.tmp`
const MAX_LOG = 2000

// Without this, a DATA_DIR pointing at a volume path that doesn't exist yet
// makes every write fail with ENOENT and persistence is silently off forever.
try {
  mkdirSync(DATA_DIR, { recursive: true })
} catch (err) {
  console.error(`log: não consegui criar ${DATA_DIR}:`, err)
}

let log: LogEntry[] = []
try {
  const parsed: unknown = JSON.parse(readFileSync(LOG_FILE, 'utf8'))
  // Shape check: a file that parsed to a non-array used to be assigned anyway,
  // and the first log.push threw TypeError inside the webhook handler — which
  // still answered 200, so Meta never retried and the message was simply lost.
  if (Array.isArray(parsed)) {
    // Validate every field buildHistory actually consumes, not just the ones
    // the dashboard shows. An entry missing `text` produced a message with no
    // content at all, and one missing `direction` was silently attributed to
    // the bot — both make the Anthropic call 400 for that customer on every
    // message until the entry ages out of the window.
    log = parsed.filter(
      (e): e is LogEntry =>
        !!e &&
        typeof e === 'object' &&
        typeof (e as LogEntry).chatId === 'string' &&
        typeof (e as LogEntry).timestamp === 'number' &&
        typeof (e as LogEntry).text === 'string' &&
        ((e as LogEntry).direction === 'in' || (e as LogEntry).direction === 'out'),
    )
    if (log.length !== parsed.length) {
      console.error(`log: ${parsed.length - log.length} entradas inválidas descartadas de conversas.json`)
    }
  } else {
    console.error('log: conversas.json não é uma lista — começando vazio')
  }
} catch (err) {
  // A missing file on first boot is normal; anything else means history was
  // lost, and that must not pass unnoticed — buildHistory reads this, so every
  // in-flight conversation loses its context.
  if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
    console.error('log: conversas.json ilegível, começando vazio:', err)
  }
}

// Resumes above whatever the persisted file already used, so sequence numbers
// stay strictly increasing across restarts.
let logSeq = log.reduce((max, e) => (typeof e.seq === 'number' && e.seq > max ? e.seq : max), 0)

// Copy of each message in the deploy logs, so a conversation can be reviewed
// from Railway without prints. CPF/CNPJ, e-mail and phone numbers are masked,
// and the chat is shown as a short code instead of the customer's number.
function mascararDados(texto: string): string {
  return texto
    .replace(/[\w.+-]+@[\w-]+(\.[\w-]+)+/g, '[e-mail]')
    .replace(/wa\.me\/\d+/g, 'wa.me/[telefone]')
    .replace(/\b\d{2}\.?\d{3}\.?\d{3}\/?\d{4}-?\d{2}\b/g, '[CNPJ]')
    .replace(/\b\d{3}\.\d{3}\.\d{3}-\d{2}\b/g, '[CPF]')
    .replace(/\b\d{10,13}\b/g, '[número]')
    .replace(/\+?\(?\d{2,3}\)?[\s.-]?\d{4,5}[\s.-]?\d{4}\b/g, '[telefone]')
}

function codigoDaConversa(chatId: string): string {
  return createHash('sha256').update(chatId).digest('hex').slice(0, 6)
}

function registrarNoLog(entry: LogEntry): void {
  try {
    const quem = entry.direction === 'in' ? 'cliente' : entry.origem === 'eco' ? 'equipe' : entry.origem === 'sombra' ? 'sophia(sombra)' : 'sophia'
    const texto = mascararDados(String(entry.text ?? '')).replace(/\s*\n\s*/g, ' ⏎ ').slice(0, 1500)
    console.log(`conversa #${codigoDaConversa(entry.chatId)} ${quem}: ${texto}`)
  } catch {
    // nunca deixa o registro atrapalhar o atendimento
  }
}

// Returns the entry's sequence number, which callers pass to buildHistory as
// "everything written before this message".
function logMessage(entry: LogEntry): number {
  // On a shadow number, what Sophia "sent" never reached the customer (waApi
  // stored it for /sombra instead). It is still logged, tagged 'sombra', so
  // her next suggestion continues her own conversation (see LogEntry.origem).
  if (entry.direction === 'out' && entry.origem !== 'eco' && emSombra(entry.chatId)) entry.origem = 'sombra'
  entry.seq = ++logSeq
  log.push(entry)
  registrarNoLog(entry)
  if (log.length > MAX_LOG) {
    log = log.slice(log.length - MAX_LOG)
  }
  try {
    // Write to a temp file and rename. writeFileSync truncates before writing,
    // so a SIGTERM mid-write (Railway sends one on every redeploy) used to
    // leave a truncated file — which then failed to parse on the next boot and
    // wiped the entire history. rename is atomic on the same filesystem.
    writeFileSync(LOG_TMP, JSON.stringify(log))
    renameSync(LOG_TMP, LOG_FILE)
  } catch (err) {
    console.error('log: failed to persist conversas.json:', err)
  }
  return entry.seq
}

// 22/12: o áudio entra no log como "[áudio]" e, transcrito, vira o texto falado,
// pra que o histórico das próximas respostas tenha o que o cliente disse.
function trocarTextoDoLog(chatId: string, seq: number, texto: string): void {
  const e = log.find((x) => x.chatId === chatId && x.seq === seq)
  if (!e) return
  e.text = texto
  registrarNoLog(e)
  try {
    writeFileSync(LOG_TMP, JSON.stringify(log))
    renameSync(LOG_TMP, LOG_FILE)
  } catch (err) {
    console.error('log: failed to persist conversas.json:', err)
  }
}

// --- Shadow mode: what Sophia would have sent (see WHATSAPP_NUMEROS_SOMBRA) ---

interface SombraEntry {
  chatId: string
  texto: string
  timestamp: number
}

const SOMBRA_FILE = `${DATA_DIR}/sombra.json`
const SOMBRA_TMP = `${SOMBRA_FILE}.tmp`
const MAX_SOMBRA = 3000

let sombra: SombraEntry[] = []
try {
  const parsed: unknown = JSON.parse(readFileSync(SOMBRA_FILE, 'utf8'))
  if (Array.isArray(parsed)) {
    sombra = parsed.filter(
      (e): e is SombraEntry =>
        !!e &&
        typeof e === 'object' &&
        typeof (e as SombraEntry).chatId === 'string' &&
        typeof (e as SombraEntry).texto === 'string' &&
        typeof (e as SombraEntry).timestamp === 'number',
    )
  }
} catch (err) {
  if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') console.error('sombra: sombra.json ilegível, começando vazio:', err)
}

function saveSombra(): void {
  try {
    writeFileSync(SOMBRA_TMP, JSON.stringify(sombra))
    renameSync(SOMBRA_TMP, SOMBRA_FILE)
  } catch (err) {
    console.error('sombra: falha ao salvar sombra.json:', err)
  }
}

// Turns the WhatsApp payload Sophia would have sent into readable text, so the
// comparison page shows the buttons and list options too, not only the prose.
function resumoEnvio(body: Record<string, unknown>): string {
  const b = body as {
    type?: string
    text?: { body?: string }
    interactive?: {
      type?: string
      body?: { text?: string }
      action?: {
        buttons?: Array<{ reply?: { title?: string } }>
        sections?: Array<{ rows?: Array<{ title?: string; description?: string }> }>
      }
    }
    image?: { caption?: string; link?: string }
    document?: { caption?: string; filename?: string }
  }
  if (b.type === 'text') return b.text?.body ?? ''
  if (b.type === 'interactive') {
    const corpo = b.interactive?.body?.text ?? ''
    const botoes = (b.interactive?.action?.buttons ?? []).map((x) => `[${x.reply?.title ?? ''}]`).join(' ')
    const linhas = (b.interactive?.action?.sections ?? [])
      .flatMap((s) => s.rows ?? [])
      .map((r) => `• ${r.title ?? ''}${r.description ? ` — ${r.description}` : ''}`)
      .join('\n')
    return [corpo, botoes, linhas].filter(Boolean).join('\n')
  }
  if (b.type === 'image') return `[imagem] ${b.image?.caption ?? ''}`.trim()
  if (b.type === 'document') return `[documento] ${b.document?.filename ?? ''} ${b.document?.caption ?? ''}`.trim()
  return `[${b.type ?? 'mensagem'}]`
}

function registrarSombra(chatId: string, body: Record<string, unknown>): void {
  const texto = resumoEnvio(body).trim()
  if (!texto) return
  sombra.push({ chatId, texto, timestamp: Date.now() })
  if (sombra.length > MAX_SOMBRA) sombra = sombra.slice(sombra.length - MAX_SOMBRA)
  saveSombra()
}

// --- A person took over the chat from the phone ---
//
// On a number that runs on the API and on the WhatsApp Business app at the
// same time, anything the team types on the phone reaches us as an echo. When
// that happens on a live number, Sophia steps back from that chat for a while
// instead of talking over the person who is handling it. Every new message
// from the team restarts the clock. PAUSA_HUMANO_HORAS=0 turns this off.
const pausaHorasEnv = Number(env('PAUSA_HUMANO_HORAS'))
const PAUSA_HUMANO_MS =
  (Number.isFinite(pausaHorasEnv) && pausaHorasEnv >= 0 && env('PAUSA_HUMANO_HORAS') !== '' ? pausaHorasEnv : 2) *
  60 * 60 * 1000
const pausaHumano = new Map<string, number>()
// 21/12 (pedido do dono): com a equipe no chat, a Sophia fica quieta. O cliente
// escreveu e ninguém da equipe respondeu em ~2 h (PAUSA_HUMANO_MS): ela avisa
// o cliente, uma vez, que chamou o atendente de novo e continua esperando a
// equipe. Só volta a responder sozinha quando o cliente escreve depois de ~2 h
// sem conversa nenhuma — cada mensagem dele, ou da equipe, empurra a pausa.
const esperaEquipe = new Map<string, ReturnType<typeof setTimeout>>()
const avisoEsperaEm = new Map<string, number>()
function esperarEquipeDepoisDoCliente(chatId: string, pushName?: string): void {
  if (PAUSA_HUMANO_MS <= 0) return
  pausaHumano.set(chatId, Math.max(pausaHumano.get(chatId) ?? 0, Date.now() + PAUSA_HUMANO_MS))
  if (esperaEquipe.has(chatId)) return // já tem uma espera contando desde a 1ª mensagem sem resposta
  const desde = Date.now()
  const timer = setTimeout(() => {
    esperaEquipe.delete(chatId)
    void avisarClienteQueChamouDeNovo(chatId, desde, pushName)
  }, PAUSA_HUMANO_MS)
  timer.unref?.()
  esperaEquipe.set(chatId, timer)
}
async function avisarClienteQueChamouDeNovo(chatId: string, desde: number, pushName?: string): Promise<void> {
  const equipeRespondeu = log.some((e) => e.chatId === chatId && e.direction === 'out' && e.origem === 'eco' && e.timestamp >= desde)
  if (equipeRespondeu || emSombra(chatId)) return
  if (Date.now() - (avisoEsperaEm.get(chatId) ?? 0) < PAUSA_HUMANO_MS) return
  avisoEsperaEm.set(chatId, Date.now())
  const nome = nomeDoCliente(chatId)
  const oi = nome ? `${nome}, ` : ''
  const texto = !horarioDeAtendimento()
    ? emRecesso()
      ? `${oi}já chamei o atendente de novo. Estamos em férias coletivas e a equipe volta ${proximaAbertura()}; eles te respondem por aqui.${plantaoRecesso(chatId)} 🙂`
      : `${oi}já chamei o atendente de novo. A equipe atende de segunda a sexta, das 8h30 às 18h30, e volta ${proximaAbertura()}; eles te respondem por aqui. 🙂`
    : `${oi}já chamei o atendente de novo, ele te responde por aqui. 🙂`
  const r = await sendText(chatId, texto)
  if (r.ok) console.log(`humano: ${chatId} sem resposta da equipe em ${Math.round(PAUSA_HUMANO_MS / 60000)} min — cliente avisado, Sophia segue esperando`)
  else console.error('humano: aviso de espera falhou:', r.data)
  if (!semResumo(chatId)) void avisarEquipe(chatId, pushName, `Cliente esperando resposta do atendente há ${Math.round(PAUSA_HUMANO_MS / 60000)} min`, 'atendimento')
  // Segue esperando a equipe por mais um período.
  pausaHumano.set(chatId, Date.now() + PAUSA_HUMANO_MS)
}

// 22/12: sinal da equipe para a Sophia voltar a atender num chat pausado
// (ver registrarEcos). O sinal é "---". O teclado do iPhone troca "--" por
// "—", então "—-" e "–-" também valem.
const SINAL_RETOMAR = { test: (t: string): boolean => t.replace(/[—–]/g, '--') === '---' }
const sinaisRetomar = new Set<string>()
function retomarSophia(chatId: string): void {
  const estava = sophiaPausada(chatId)
  pausaHumano.delete(chatId)
  const espera = esperaEquipe.get(chatId)
  if (espera) {
    clearTimeout(espera)
    esperaEquipe.delete(chatId)
  }
  avisoEsperaEm.delete(chatId)
  const lembrete = lembretesEquipe.get(chatId)
  if (lembrete) {
    clearTimeout(lembrete)
    lembretesEquipe.delete(chatId)
  }
  console.log(`humano: equipe mandou "---" em ${chatId} (#${codigoDaConversa(chatId)}) — ${estava ? 'Sophia volta a atender nesse chat' : 'Sophia já não estava pausada'}`)
}

function sophiaPausada(chatId: string): boolean {
  const ate = pausaHumano.get(chatId)
  if (!ate) return false
  if (Date.now() > ate) {
    pausaHumano.delete(chatId)
    return false
  }
  return true
}

// --- Customer memory (persisted, so a returning customer gets recognised) ---
//
// Small per-phone-number record: how many times they've talked to us, and a
// short list of notes the assistant chose to keep (a preference, a recurring
// order, something worth remembering for a warmer, more useful chat next
// time). This is deliberately thin — it is NOT a CRM and never stores
// anything sensitive; see the `salvar_nota_cliente` tool description and
// instrucoes.md for what belongs here.

interface ClienteInfo {
  nome?: string
  // 15/12: o nome que o próprio cliente disse quando a Sophia perguntou.
  nomeDito?: string
  primeiraInteracao: number
  ultimaInteracao: number
  totalConversas: number
  notas: string[]
  // Click-to-WhatsApp click ID from ad referral — used for CAPI attribution.
  ctwaClid?: string
  // The last ad the customer clicked to open this chat (Click-to-WhatsApp):
  // what the ad said, so the assistant starts on that product instead of
  // asking "o que você procura?" to someone who just told us with a click.
  anuncio?: AnuncioInfo
  // The customer's own registration form (WhatsApp Flow), sent at the end of
  // the first closed order. Kept only here and sent to the team's number.
  ficha?: FichaCadastro
  fichaEnviadaEm?: number
  // Which form was sent: a customer who got v1 and didn't fill it gets v2
  // on the next order without waiting the 30 days.
  fichaEnviadaV?: string
}

interface FichaCadastro {
  nome: string
  empresa?: string
  documento: string
  telefone: string
  email: string
  // v1 had one address field; v2 (14/12) asks street, number, district and
  // city apart, plus optional notes. `endereco` stays as the joined line.
  endereco: string
  rua?: string
  numero?: string
  bairro?: string
  cidade?: string
  cep: string
  observacoes?: string
  em: number
}

interface AnuncioInfo {
  titulo?: string
  texto?: string
  url?: string
  tipo?: string
  em: number
}

// How long an ad click keeps framing the conversation. After this the chat is
// about whatever the customer says now, not an ad they tapped yesterday.
const ANUNCIO_VALIDO_MS = 24 * 60 * 60 * 1000

const CLIENTES_FILE = `${DATA_DIR}/clientes.json`
const CLIENTES_TMP = `${CLIENTES_FILE}.tmp`
const MAX_NOTAS_POR_CLIENTE = 12
// A gap longer than this counts as a new conversation for the "já falamos N
// vezes" counter — it's just a courtesy number for tone, nothing depends on
// it being exact.
const NOVA_CONVERSA_GAP_MS = 6 * 60 * 60 * 1000
// 03/12: a Sophia se apresenta como assistente virtual no primeiro contato e
// quando o cliente volta depois de 30 dias — não em toda conversa.
const APRESENTAR_DE_NOVO_MS = 30 * 24 * 60 * 60 * 1000
const apresentarSophia = new Set<string>()

function fraseApresentacao(nome: string): string {
  return `Oi${nome ? `, ${nome}` : ''}! Eu sou a Sophia, assistente virtual da Quick Gráfica. Se em algum momento quiser falar com alguém da nossa equipe, é só pedir.`
}

let clientes: Record<string, ClienteInfo> = {}
try {
  const parsed: unknown = JSON.parse(readFileSync(CLIENTES_FILE, 'utf8'))
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    for (const [chatId, v] of Object.entries(parsed as Record<string, unknown>)) {
      const c = (v ?? {}) as Partial<ClienteInfo>
      if (typeof c.primeiraInteracao === 'number' && typeof c.ultimaInteracao === 'number') {
        clientes[chatId] = {
          nome: typeof c.nome === 'string' ? c.nome : undefined,
          nomeDito: typeof c.nomeDito === 'string' ? c.nomeDito : undefined,
          primeiraInteracao: c.primeiraInteracao,
          ultimaInteracao: c.ultimaInteracao,
          totalConversas: typeof c.totalConversas === 'number' ? c.totalConversas : 1,
          notas: Array.isArray(c.notas)
            ? c.notas.filter((n): n is string => typeof n === 'string').slice(-MAX_NOTAS_POR_CLIENTE)
            : [],
          ctwaClid: typeof (c as Record<string, unknown>).ctwaClid === 'string' ? (c as Record<string, unknown>).ctwaClid as string : undefined,
          anuncio: lerAnuncio((c as Record<string, unknown>).anuncio),
          ficha: lerFicha((c as Record<string, unknown>).ficha),
          fichaEnviadaEm: typeof (c as Record<string, unknown>).fichaEnviadaEm === 'number' ? (c as Record<string, unknown>).fichaEnviadaEm as number : undefined,
          fichaEnviadaV: typeof (c as Record<string, unknown>).fichaEnviadaV === 'string' ? (c as Record<string, unknown>).fichaEnviadaV as string : undefined,
        }
      }
    }
  } else {
    console.error('clientes: clientes.json não é um objeto — começando vazio')
  }
} catch (err) {
  if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
    console.error('clientes: clientes.json ilegível, começando vazio:', err)
  }
}

function saveClientes(): void {
  try {
    writeFileSync(CLIENTES_TMP, JSON.stringify(clientes))
    renameSync(CLIENTES_TMP, CLIENTES_FILE)
  } catch (err) {
    console.error('clientes: failed to persist clientes.json:', err)
  }
}

function lerFicha(v: unknown): FichaCadastro | undefined {
  if (!v || typeof v !== 'object') return undefined
  const f = v as Record<string, unknown>
  const str = (x: unknown) => (typeof x === 'string' && x.trim() ? x.trim().slice(0, 200) : '')
  const rua = str(f.rua), numero = str(f.numero), bairro = str(f.bairro), cidade = str(f.cidade)
  const ficha: FichaCadastro = {
    nome: str(f.nome),
    empresa: str(f.empresa) || undefined,
    documento: str(f.documento),
    telefone: str(f.telefone),
    email: str(f.email),
    endereco: str(f.endereco) || [[rua, numero].filter(Boolean).join(', '), bairro, cidade].filter(Boolean).join(' - '),
    rua: rua || undefined,
    numero: numero || undefined,
    bairro: bairro || undefined,
    cidade: cidade || undefined,
    cep: str(f.cep),
    observacoes: str(f.observacoes) || undefined,
    em: Number(f.em) || Date.now(),
  }
  return ficha.nome || ficha.documento || ficha.email ? ficha : undefined
}
function fichaCompleta(f: FichaCadastro | undefined): boolean {
  return !!f && !!(f.nome && f.documento && f.telefone && f.email && f.endereco && f.cep)
}

function lerAnuncio(v: unknown): AnuncioInfo | undefined {
  if (!v || typeof v !== 'object') return undefined
  const a = v as Record<string, unknown>
  const em = Number(a.em)
  if (!Number.isFinite(em)) return undefined
  const str = (x: unknown) => (typeof x === 'string' && x.trim() ? x.trim().slice(0, 300) : undefined)
  return { titulo: str(a.titulo), texto: str(a.texto), url: str(a.url), tipo: str(a.tipo), em }
}

type WaReferral = { source_url?: string; source_type?: string; headline?: string; body?: string; ctwa_clid?: string }

function anuncioDe(ref: WaReferral | undefined): AnuncioInfo | undefined {
  if (!ref) return undefined
  const a = lerAnuncio({ titulo: ref.headline, texto: ref.body, url: ref.source_url, tipo: ref.source_type, em: Date.now() })
  return a && (a.titulo || a.texto || a.url) ? a : undefined
}

// Called once per inbound message. Never overwrites a name with an empty one,
// and never lets a WhatsApp profile nickname clobber something already saved.
function tocarCliente(chatId: string, pushName?: string, ctwaClid?: string, referral?: WaReferral): ClienteInfo {
  const now = Date.now()
  const existing = clientes[chatId]
  const anuncio = anuncioDe(referral)
  if (anuncio) console.log(`anúncio: ${chatId} veio de "${anuncio.titulo ?? anuncio.url ?? '?'}"`)
  if (!existing) {
    const novo: ClienteInfo = {
      nome: pushName || undefined,
      primeiraInteracao: now,
      ultimaInteracao: now,
      totalConversas: 1,
      notas: [],
      ctwaClid: ctwaClid || undefined,
      anuncio,
    }
    clientes[chatId] = novo
    apresentarSophia.add(chatId)
    saveClientes()
    // A conversation started from an ad click — that is the lead the ad
    // produced. Organic contacts carry no ctwa_clid and send nothing.
    if (ctwaClid) sendCapiEvent('LeadSubmitted', { phone: chatId, ctwaClid })
    return novo
  }
  // A new ad click from a returning customer is a new lead for that ad, and
  // the conversions that follow belong to *this* click, not the first one.
  if (ctwaClid && ctwaClid !== existing.ctwaClid) {
    existing.ctwaClid = ctwaClid
    sendCapiEvent('LeadSubmitted', { phone: chatId, ctwaClid })
  }
  // A new ad click replaces the old one — it says what they want *now*.
  if (anuncio) existing.anuncio = anuncio
  if (now - existing.ultimaInteracao > APRESENTAR_DE_NOVO_MS) apresentarSophia.add(chatId)
  if (now - existing.ultimaInteracao > NOVA_CONVERSA_GAP_MS) existing.totalConversas += 1
  existing.ultimaInteracao = now
  if (pushName && !existing.nome) existing.nome = pushName
  saveClientes()
  return existing
}

// Backing the `salvar_nota_cliente` tool. Capped in length and count so one
// odd note (or a model that gets chatty) can't grow this file unbounded.
function salvarNotaCliente(chatId: string, nota: string): string {
  const texto = nota.trim().slice(0, 200)
  if (!texto) return 'Nota vazia — nada foi salvo.'
  const info = clientes[chatId] ?? tocarCliente(chatId)
  info.notas.push(texto)
  if (info.notas.length > MAX_NOTAS_POR_CLIENTE) info.notas = info.notas.slice(-MAX_NOTAS_POR_CLIENTE)
  saveClientes()
  return 'Nota salva.'
}

// Rendered straight into the system prompt (see handleWithAI) so the assistant
// can personalise without an extra tool round trip. Returns undefined for a
// first-time chat — there's nothing to say yet, and saying "first time here!"
// out loud would be stranger than saying nothing.
function clienteContext(chatId: string): string | undefined {
  const info = clientes[chatId]
  if (!info) return undefined
  // 14/12 21h44: com o cadastro completo, a Sophia disse "ainda não tenho seu
  // cadastro" e que não havia ficha. Agora ela sabe como está o cadastro.
  const cadastro = info.ficha
    ? fichaCompleta(info.ficha)
      ? `Cadastro do cliente: completo (nome, CPF/CNPJ, e-mail, endereço e CEP já registrados). Se ele perguntar, confirme que já tem; se quiser atualizar, o sistema manda a ficha.`
      : 'Cadastro do cliente: incompleto. Se ele perguntar, o sistema manda a ficha pra completar.'
    : 'Cadastro do cliente: não tem. Se ele perguntar, o sistema manda a ficha de cadastro (um formulário no próprio WhatsApp).'
  // 21/12: with the CEP the assistant quotes Correios at once (calcular_frete).
  const cepFicha = (info.ficha?.cep ?? '').replace(/\D/g, '')
  const comCep = FRENET_TOKEN && cepFicha.length === 8
    ? `${cadastro} CEP de entrega da ficha: ${cepFicha.slice(0, 5)}-${cepFicha.slice(5)}${info.ficha?.cidade ? ` (${info.ficha.cidade})` : ''} — use no calcular_frete quando ele escolher Correios, a não ser que diga outro endereço.`
    : cadastro
  // 21/12: with the address the assistant quotes the motoboy (calcular_motoboy).
  const comEndereco = UBER_ATIVO && cepFicha.length === 8 && (info.ficha?.rua || info.ficha?.endereco)
    ? `${comCep} Endereço da ficha: ${info.ficha?.endereco} — use no calcular_motoboy (sem campos) quando ele escolher Motoboy/Uber, a não ser que diga outro endereço.`
    : comCep
  if (info.totalConversas <= 1) return comEndereco
  const partes = [`Cliente já falou com a Quick Gráfica antes (${info.totalConversas}x ao todo).`, comEndereco]
  if (info.notas.length) {
    // On 17/11 an "Oi" after a week was answered with the old order ("pra
    // seguir com os 100 adesivos...") because these notes read like an open
    // task. They are background only; the customer decides what we talk about.
    partes.push(
      // 28/12 (Talita): a Sophia puxou "o orçamento das 25 folhas A4" no
      // cumprimento e, na mensagem seguinte, disse que não tinha esse registro.
      // As notas são fatos reais das conversas anteriores, não suposições.
      `Notas de atendimentos anteriores, feitas por você com este cliente (são registros reais). Não puxe esses assuntos sozinha; fale de pedido antigo só se o cliente falar. Quando ele falar (retomar, um valor, um pedido), use estas notas e nunca diga que não tem esse registro: ${info.notas.join(' | ')}`,
    )
  }
  return partes.join(' ')
}

// 28/12 (Nana): em 22/12 a equipe passou R$ 59,90 por tripé no próprio chat.
// Seis dias depois a cliente voltou falando "são os de 59 cada", e a Sophia
// respondeu "não achei R$ 59" — o histórico recomeça depois de 6 h de silêncio
// (buildHistory) e ela não via nada da conversa anterior. As últimas linhas da
// conversa anterior entram agora como registro, para ela não negar o que a
// própria Quick já disse.
const CONVERSA_ANTERIOR_MAX_DIAS = 14
const CONVERSA_ANTERIOR_LINHAS = 14
function conversaAnteriorContext(chatId: string, beforeSeq: number): string | undefined {
  const entries = log.filter((e) => e.chatId === chatId && (e.seq ?? 0) < beforeSeq)
  let ini = -1
  for (let i = entries.length - 1; i > 0; i--) {
    if (entries[i].timestamp - entries[i - 1].timestamp > NOVA_CONVERSA_GAP_MS) {
      ini = i
      break
    }
  }
  if (ini <= 0) return undefined
  const anterior = entries.slice(0, ini)
  const ultima = anterior[anterior.length - 1]
  if (!ultima || Date.now() - ultima.timestamp > CONVERSA_ANTERIOR_MAX_DIAS * 24 * 60 * 60 * 1000) return undefined
  const fmt = new Intl.DateTimeFormat('pt-BR', { timeZone: 'America/Sao_Paulo', day: '2-digit', month: '2-digit' })
  const linhas = anterior.slice(-CONVERSA_ANTERIOR_LINHAS).map((e) => {
    const quem = e.direction === 'in' ? 'cliente' : e.origem === 'eco' ? 'equipe' : 'Sophia'
    const texto = e.text.replace(/\s+/g, ' ').trim()
    return `${quem}: ${texto.length > 180 ? `${texto.slice(0, 180)}…` : texto}`
  })
  return (
    `Final da conversa anterior com este cliente (${fmt.format(ultima.timestamp)}), só como registro — é passado, não puxe o assunto sozinha:\n${linhas.join('\n')}\n` +
    'Se o cliente falar dessa conversa (retomar, um valor, um combinado), use este registro e nunca diga que não tem o histórico ou que não achou o valor. ' +
    'Valor ou combinado que a equipe passou (linhas "equipe") é o que a equipe ofereceu a ele: confirme o que ela disse, não troque pela tabela, e chame a equipe pra fechar.'
  )
}

// The ad that brought this customer in, if it was recent. Framed as a hint,
// not a script: the customer's own words always win over what the ad said.
function anuncioContext(chatId: string): string | undefined {
  const a = clientes[chatId]?.anuncio
  if (!a || Date.now() - a.em > ANUNCIO_VALIDO_MS) return undefined
  const partes = [
    a.titulo && `título "${a.titulo}"`,
    a.texto && `texto "${a.texto}"`,
    a.url && `link ${a.url}`,
  ].filter(Boolean)
  return (
    `Este cliente chegou clicando num anúncio da Quick Gráfica (${partes.join('; ')}). ` +
    'Use isso pra saber o que ele provavelmente quer: se a mensagem dele for vaga ("oi", "quero saber mais", "preço?"), já comece pelo produto do anúncio — busque esse produto e faça a primeira pergunta útil sobre ele, em vez de perguntar do zero o que ele procura. ' +
    'Não recite o anúncio nem diga que "viu que ele veio do anúncio" de um jeito robótico; uma menção natural basta ("Oi! É sobre os banners, né?"). ' +
    'Se o que ele escrever apontar pra outro produto, siga o que ele disse.'
  )
}

// --- Token usage (so "why is this costing so much" has real numbers to answer
// it, instead of guesswork) ---
//
// The app never logged a single token count before this — the only place to
// see cost was Anthropic's own console, with no way to tie a spike back to a
// specific conversation or day. This keeps a running per-day total of what
// every `messages.create` call actually reported, cheap enough to write on
// every response.

interface UsoModelo {
  chamadas: number
  input: number
  output: number
  cacheWrite5m: number
  cacheWrite1h: number
  cacheRead: number
}

interface UsoDia {
  turnos: number
  chamadas: number
  inputTokens: number
  outputTokens: number
  cacheWriteTokens: number
  cacheReadTokens: number
  conversas?: number
  porModelo?: Record<string, UsoModelo>
}

// US$ por milhão de tokens (platform.claude.com/docs/en/about-claude/pricing, 02/12/2026).
// Haiku 5.5 até 100 mil tokens por chamada; acima disso o preço é 5x.
const PRECO_MODELO: Record<string, { input: number; output: number; write5m: number; write1h: number; read: number }> = {
  'claude-haiku-5-5': { input: 0.1, output: 0.5, write5m: 0.125, write1h: 0.2, read: 0.01 },
  'claude-sonnet-5-5': { input: 2, output: 10, write5m: 2.5, write1h: 4, read: 0.1 },
}
const DOLAR_REAIS = Number(env('DOLAR_REAIS') || 5.4)
const conversasDoDia = new Map<string, Set<string>>()

const USO_FILE = `${DATA_DIR}/uso.json`
const USO_TMP = `${USO_FILE}.tmp`
const MAX_DIAS_USO = 90

let uso: Record<string, UsoDia> = {}
try {
  const parsed: unknown = JSON.parse(readFileSync(USO_FILE, 'utf8'))
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    uso = parsed as Record<string, UsoDia>
  }
} catch (err) {
  if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
    console.error('uso: uso.json ilegível, começando vazio:', err)
  }
}

function saveUso(): void {
  try {
    // Keep only the most recent days — a print shop doesn't need per-day
    // history going back forever, and an unbounded file is exactly the kind
    // of slow leak that's hard to notice until DATA_DIR fills up.
    const dias = Object.keys(uso).sort()
    if (dias.length > MAX_DIAS_USO) {
      for (const d of dias.slice(0, dias.length - MAX_DIAS_USO)) delete uso[d]
    }
    writeFileSync(USO_TMP, JSON.stringify(uso))
    renameSync(USO_TMP, USO_FILE)
  } catch (err) {
    console.error('uso: failed to persist uso.json:', err)
  }
}

// Called once per `messages.create` response. Logs to stdout (so it shows up
// in Railway logs immediately, searchable by chatId) and accumulates into the
// daily total. `cacheReadTokens` high relative to `inputTokens` is the sign
// prompt caching is doing its job. `round` is 0 for the first API call of a
// customer message and counts up from there if the model needs more tool
// rounds — `chamadas / turnos` in the daily total is the average number of
// rounds per customer message, the thing that multiplies every other number
// here when it climbs (see MAX_TOOL_ROUNDS).
function registrarUso(chatId: string, round: number, usage: Anthropic.Messages.Usage | undefined, modelo = AI_MODEL): void {
  if (!usage) return
  const inputTokens = usage.input_tokens ?? 0
  const outputTokens = usage.output_tokens ?? 0
  const cacheWriteTokens = usage.cache_creation_input_tokens ?? 0
  const cacheReadTokens = usage.cache_read_input_tokens ?? 0
  console.log(
    `uso: chatId=${chatId} rodada=${round + 1} input=${inputTokens} output=${outputTokens} ` +
      `cache_write=${cacheWriteTokens} cache_read=${cacheReadTokens}${modelo !== AI_MODEL ? ` modelo=${modelo}` : ''}`,
  )
  const dia = new Date().toISOString().slice(0, 10)
  const atual = uso[dia] ?? {
    turnos: 0,
    chamadas: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheWriteTokens: 0,
    cacheReadTokens: 0,
  }
  if (round === 0) atual.turnos += 1
  if (round === 0) {
    const chats = conversasDoDia.get(dia) ?? new Set<string>()
    if (!chats.has(chatId)) {
      chats.add(chatId)
      conversasDoDia.set(dia, chats)
      atual.conversas = (atual.conversas ?? 0) + 1
    }
  }
  const pm = (atual.porModelo ??= {})
  const m = (pm[modelo] ??= { chamadas: 0, input: 0, output: 0, cacheWrite5m: 0, cacheWrite1h: 0, cacheRead: 0 })
  const w1h = usage.cache_creation?.ephemeral_1h_input_tokens ?? 0
  m.chamadas += 1
  m.input += inputTokens
  m.output += outputTokens
  m.cacheWrite1h += w1h
  m.cacheWrite5m += Math.max(0, cacheWriteTokens - w1h)
  m.cacheRead += cacheReadTokens
  atual.chamadas += 1
  atual.inputTokens += inputTokens
  atual.outputTokens += outputTokens
  atual.cacheWriteTokens += cacheWriteTokens
  atual.cacheReadTokens += cacheReadTokens
  uso[dia] = atual
  saveUso()
}

// --- Conversation review (which chats deserve a human's attention) ---
//
// Problems were being found by scrolling screenshots one conversation at a time.
// These flags surface the chats worth reading: where Sophia escalated, where the
// customer corrected her, where they had to repeat themselves, where she said
// the product doesn't exist, or where a reply took so long the customer gave up.
// Each flag points at a knowledge gap or a bug — which is the list that makes
// the assistant better week over week.

interface ReviewFlag {
  code: string
  label: string
  detail?: string
}

interface ReviewItem {
  chatId: string
  name: string
  lastAt: number
  messages: number
  flags: ReviewFlag[]
}

// A reply this slow means the customer sat waiting — the app asleep, the API
// stalling, or an error swallowed somewhere. It is how the sleeping-container
// bug showed up in real conversations.
const SLOW_REPLY_MS = 3 * 60 * 1000
// A quote nobody answered for this long counts as a conversation that died.
const ABANDONED_AFTER_MS = 2 * 60 * 60 * 1000

const RE_CORRECTION = /nao e isso|nao eh isso|esta errado|ta errado|nao tem |nao existe|na verdade|nao foi isso|nao seria|voce errou|errou o|nao e bem/
const RE_ESCALATED = /confirmar com a equipe|confirmo com a equipe|equipe vai confirmar|vou confirmar com|passar pra equipe|passo pra equipe|falar com a equipe|equipe confirma/
const RE_NOT_FOUND = /nao temos|nao trabalhamos|nao encontrei|nao consegui localizar|nao faz parte do nosso|nao esta no catalogo/
const RE_HUMAN_BUTTON = /falar com equipe/

function reviewConversations(entries: LogEntry[]): ReviewItem[] {
  const byChat = new Map<string, LogEntry[]>()
  for (const e of entries) {
    if (!byChat.has(e.chatId)) byChat.set(e.chatId, [])
    byChat.get(e.chatId)!.push(e)
  }

  const items: ReviewItem[] = []
  const now = Date.now()

  for (const [chatId, msgs] of byChat) {
    msgs.sort((a, b) => a.timestamp - b.timestamp)
    const flags: ReviewFlag[] = []
    const add = (code: string, label: string, detail?: string) => {
      if (!flags.some((f) => f.code === code)) flags.push({ code, label, detail })
    }

    let lastInboundText = ''
    for (let i = 0; i < msgs.length; i++) {
      const m = msgs[i]
      const text = normalize(m.text ?? '')

      if (m.direction === 'in') {
        if (RE_HUMAN_BUTTON.test(text)) {
          add('humano', 'Cliente pediu atendimento humano')
        } else if (RE_CORRECTION.test(text)) {
          add('correcao', 'Cliente corrigiu a Sophia', m.text)
        }
        // "?" alone, or the same message sent twice, means the previous answer
        // didn't land.
        const bare = text.replace(/[^a-z0-9]/g, '')
        if (!bare && /\?/.test(text)) add('repeticao', 'Cliente mandou só "?" — não foi entendido')
        else if (bare && bare === lastInboundText) add('repeticao', 'Cliente repetiu a mesma mensagem', m.text)
        if (bare) lastInboundText = bare

        // How long the customer waited for the next reply.
        const reply = msgs.slice(i + 1).find((x) => x.direction === 'out')
        if (reply && reply.timestamp - m.timestamp > SLOW_REPLY_MS) {
          const mins = Math.round((reply.timestamp - m.timestamp) / 60000)
          add('demora', `Resposta demorou ${mins} min`)
        }
      } else {
        if (RE_ESCALATED.test(text)) add('escalou', 'Sophia mandou confirmar com a equipe')
        if (RE_NOT_FOUND.test(text)) add('sem_produto', 'Sophia disse que não tem o produto', m.text)
      }
    }

    // Quoted a price and the customer never came back.
    const last = msgs[msgs.length - 1]
    if (
      last.direction === 'out' &&
      /r\$\s?\d/.test(normalize(last.text ?? '')) &&
      now - last.timestamp > ABANDONED_AFTER_MS
    ) {
      add('sem_retorno', 'Orçamento enviado e o cliente não respondeu')
    }

    if (flags.length) {
      items.push({
        chatId,
        name: msgs.find((m) => m.pushName)?.pushName ?? chatId,
        lastAt: last.timestamp,
        messages: msgs.length,
        flags,
      })
    }
  }

  return items.sort((a, b) => b.lastAt - a.lastAt)
}

// --- Signature validation ---

function verifySignature(rawBody: string, header: string | undefined): boolean {
  try {
    if (!header) return false
    // Anchored: an unanchored replace would strip the marker from anywhere in
    // the string, so "<hex>sha256=<hex>" was accepted as if it were clean.
    const sig = header.trim().replace(/^sha256=/i, '')
    // Only lowercase hex of the exact SHA-256 length is a candidate. This guard
    // matters: Buffer.from(sig) on a multi-byte character would produce a buffer
    // whose byte length differs from its string length, and timingSafeEqual
    // throws RangeError on mismatched buffers -> 500 -> Meta retries forever.
    if (!/^[0-9a-f]{64}$/.test(sig.toLowerCase())) return false
    const expected = createHmac('sha256', APP_SECRET).update(rawBody).digest('hex')
    const a = Buffer.from(sig.toLowerCase(), 'hex')
    const b = Buffer.from(expected, 'hex')
    if (a.length !== b.length) return false
    return timingSafeEqual(a, b)
  } catch (err) {
    console.error('webhook: signature check failed:', err)
    return false
  }
}

// --- WhatsApp API helper ---

const WA_TIMEOUT_MS = 25_000

// sendText returns status 0 when it refuses to send empty text, and constructing
// a Response with a status outside 200-599 throws RangeError — which surfaced to
// the caller as an opaque 500 instead of the real reason.
function httpStatus(status: number): ContentfulStatusCode {
  // 0 is sendText's "I refused to send that" — a caller error, not an upstream
  // failure, so it must not look like "WhatsApp is down".
  if (status === 0) return 400 as ContentfulStatusCode
  return (Number.isInteger(status) && status >= 400 && status <= 599 ? status : 502) as ContentfulStatusCode
}

// Required once "Require App Secret" is enabled in the Meta App Dashboard
// (Settings > Advanced > Security) — without it, every Graph API call made
// with an access token gets rejected once that toggle is on.
function appsecretProof(token: string): string {
  return createHmac('sha256', APP_SECRET).update(token).digest('hex')
}

async function waApi(
  path: string,
  body: Record<string, unknown>,
  graph: string = GRAPH,
): Promise<{ ok: boolean; status: number; data: unknown }> {
  // Every outbound message goes through here. A throw used to propagate all the
  // way out: `handleWithAI` would catch it, try to apologise through this same
  // function, throw again, and the customer would get nothing. Failures are
  // returned as values instead, so callers can fall back.
  //
  // `to` may be a chat key ("<customer>@<phone_number_id>"): that picks the
  // number to send from, and the customer part is what goes to WhatsApp.
  let phoneId = PHONE_NUMBER_ID
  if (typeof body.to === 'string') {
    const alvo = splitChat(body.to)
    phoneId = alvo.phoneId
    if (NUMEROS_SOMBRA.has(phoneId)) {
      // Shadow number: never reaches the customer. Kept for /sombra, and
      // answered with a success so the calling flow runs exactly as it would
      // for real (which is the whole point of the comparison).
      registrarSombra(body.to, body)
      return { ok: true, status: 200, data: { messages: [{ id: `sombra.${Date.now()}` }] } }
    }
    body = { ...body, to: alvo.to }
  }
  // 22/12 (pedido do dono): a conexão com o WhatsApp caiu (ECONNRESET) e a
  // resposta ao cliente se perdeu. Falha de rede antes da resposta da Meta
  // ganha uma segunda tentativa, 1,5 s depois. Tempo esgotado não repete, porque
  // aí a Meta provavelmente já recebeu e o cliente veria a mensagem em dobro.
  for (let tentativa = 1; ; tentativa++) {
    const r = await waApiUmaVez(path, body, graph, phoneId)
    if (r.ok || !r.redeCaiu || tentativa >= 2) return r.resposta
    console.error(`waApi ${path}: tentando de novo depois da falha de rede`)
    await new Promise((res) => setTimeout(res, 1500))
  }
}

async function waApiUmaVez(
  path: string,
  body: Record<string, unknown>,
  graph: string,
  phoneId: string,
): Promise<{ ok: boolean; redeCaiu: boolean; resposta: { ok: boolean; status: number; data: unknown } }> {
  try {
    const sep = path.includes('?') ? '&' : '?'
    const res = await fetch(`${graph}/${phoneId}${path}${sep}appsecret_proof=${appsecretProof(ACCESS_TOKEN)}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${ACCESS_TOKEN}`,
      },
      body: JSON.stringify(body),
      // Without a timeout a stalled Graph API connection holds the webhook
      // response open for minutes (undici's default is 300s) and blocks the
      // whole chat queue behind it.
      signal: AbortSignal.timeout(WA_TIMEOUT_MS),
    })
    // A 502 from an edge proxy, a Cloudflare interstitial or an empty body are
    // all non-JSON, and res.json() throws SyntaxError on each.
    const text = await res.text()
    let data: unknown = text
    try {
      data = text ? JSON.parse(text) : {}
    } catch {
      data = { error: 'resposta não-JSON da API do WhatsApp', body: text.slice(0, 300) }
    }
    if (!res.ok) console.error(`waApi ${path}: HTTP ${res.status}`, JSON.stringify(data).slice(0, 500))
    return { ok: res.ok, redeCaiu: false, resposta: { ok: res.ok, status: res.status, data } }
  } catch (err) {
    console.error(`waApi ${path}: falha de rede:`, err)
    const nome = (err as { name?: string })?.name ?? ''
    const codigo = String((err as { cause?: { code?: string } })?.cause?.code ?? '')
    const tempoEsgotado = nome === 'TimeoutError' || nome === 'AbortError'
    const redeCaiu = !tempoEsgotado && /ECONNRESET|ECONNREFUSED|EPIPE|ENOTFOUND|EAI_AGAIN|UND_ERR_SOCKET|UND_ERR_CONNECT/.test(codigo)
    return { ok: false, redeCaiu, resposta: { ok: false, status: 503, data: { error: String(err) } } }
  }
}

// --- Outbound send helper (shared by /send and the AI auto-reply) ---

// WhatsApp hard-rejects a text message over 4096 characters and rejects an
// empty one. Either way the customer would receive absolutely nothing, which
// reads exactly like "the bot stopped answering". So split long replies into
// chunks on paragraph -> line -> sentence -> hard-cut boundaries, in order.
const WA_TEXT_LIMIT = 4000

function splitForWhatsApp(text: string, limit = WA_TEXT_LIMIT): string[] {
  if (text.length <= limit) return [text]
  const chunks: string[] = []
  let rest = text
  while (rest.length > limit) {
    const window = rest.slice(0, limit)
    let cut = window.lastIndexOf('\n\n')
    if (cut < limit * 0.5) cut = window.lastIndexOf('\n')
    if (cut < limit * 0.5) cut = window.lastIndexOf('. ')
    if (cut > 0 && window[cut] === '.') cut += 1
    if (cut < limit * 0.5) cut = window.lastIndexOf(' ')
    if (cut <= 0) cut = limit
    // Only the hard cut above can land in the middle of a surrogate pair, which
    // would split an emoji into two broken halves. Step back one unit if it did.
    if (cut > 0 && cut < rest.length) {
      const prev = rest.charCodeAt(cut - 1)
      if (prev >= 0xd800 && prev <= 0xdbff) cut -= 1
    }
    if (cut <= 0) cut = limit
    chunks.push(rest.slice(0, cut).trim())
    rest = rest.slice(cut).trim()
  }
  if (rest) chunks.push(rest)
  return chunks.filter((c) => c.length > 0)
}

// Asked on 13/12: "quero que ela quebre mais linhas, tá muito embolado". The
// model writes the summary as one block and long answers as one paragraph;
// spacing them out here costs no tokens and holds whatever the model writes.
// Summaries: a blank line after the header, before each item title, before
// the delivery/deadline/payment lines and before the total. Long single
// paragraphs: one paragraph per sentence (very short ones stay together).
const LINHA_EMOJI = /^\p{Extended_Pictographic}/u
function tipoDaLinha(l: string): 'vazia' | 'titulo' | 'item' | 'preco' | 'emoji' | 'total' | 'texto' {
  const t = l.trim()
  if (!t) return 'vazia'
  if (/^(💰\s*)?\*?total\b/i.test(t)) return 'total'
  // An item's own price stays with its lines.
  if (/^💰/.test(t)) return 'preco'
  if (/^[•\-–▪]\s/.test(t)) return 'item'
  if (/^\*[^*]+\*:?$/.test(t)) return 'titulo'
  if (LINHA_EMOJI.test(t)) return 'emoji'
  return 'texto'
}
function organizarResumo(texto: string): string {
  const out: string[] = []
  let anterior: ReturnType<typeof tipoDaLinha> = 'vazia'
  for (const linha of texto.split('\n')) {
    const tipo = tipoDaLinha(linha)
    if (tipo === 'vazia') {
      if (out.length && out[out.length - 1] !== '') out.push('')
      anterior = 'vazia'
      continue
    }
    const separa =
      anterior !== 'vazia' &&
      ((tipo === 'titulo') ||
        (tipo === 'total') ||
        (tipo === 'emoji' && anterior !== 'emoji') ||
        (tipo === 'texto' && (anterior === 'item' || anterior === 'preco' || anterior === 'emoji' || anterior === 'total')) ||
        (anterior === 'titulo' && /resumo/i.test(out[out.length - 1])))
    if (separa && out.length && out[out.length - 1] !== '') out.push('')
    out.push(linha.trimEnd())
    anterior = tipo
  }
  return out.join('\n').trim()
}
function organizarParagrafo(texto: string): string {
  // "R$ 940,00." keeps its decimals: only a sentence end followed by a space
  // and a capital letter, an emoji or bold starts a new paragraph.
  const frases = texto.split(/(?<=[.!?])\s+(?=[A-ZÀ-Ú*]|\p{Extended_Pictographic})/u)
  if (frases.length < 3) return texto
  const blocos: string[] = []
  for (const f of frases) {
    const ult = blocos[blocos.length - 1]
    if (ult !== undefined && ult.length < 60 && !ult.endsWith('?')) blocos[blocos.length - 1] = `${ult} ${f}`
    else blocos.push(f)
  }
  return blocos.join('\n\n')
}
function organizarTexto(texto: string): string {
  const t = texto.replace(/\r/g, '').replace(/\n{3,}/g, '\n\n')
  if (/resumo do pedido/i.test(t) || (/R\$\s*\d/.test(t) && /total/i.test(t) && t.split('\n').length >= 4)) return organizarResumo(t)
  if (!t.includes('\n') && t.length > 220) return organizarParagrafo(t)
  return t
}

// 14/12 22h07: a summary went out with R$ 1.289,80 for items that add up to
// R$ 1.279,80. The total of a summary is the sum of its item values and its
// delivery fees, worked out here. Left alone when a discount is in the text.
function corrigirTotal(texto: string): string {
  if (!/total/i.test(texto) || /desconto/i.test(texto)) return texto
  let soma = 0
  let itens = 0
  for (const l of texto.split('\n')) {
    if (/total/i.test(l)) continue
    const v = l.match(/valor:?\s*\*?\s*R\$\s*([\d.]+,\d{2})/i)
    if (v) {
      soma += toNumber(v[1])
      itens++
    }
    for (const a of l.matchAll(/\(\+\s*R\$\s*([\d.]+,\d{2})\)/g)) soma += toNumber(a[1])
  }
  if (!itens || !Number.isFinite(soma)) return texto
  return texto.replace(/(total:?\s*\*?\s*)R\$\s*([\d.]+,\d{2})/i, (m, pre: string, val: string) => {
    if (Math.abs(toNumber(val) - soma) < 0.01) return m
    console.log(`total: corrigido de R$ ${val} para ${brl(soma)}`)
    return `${pre}${brl(arredondarTotal(soma))}`
  })
}
function arredondarTotal(n: number): number {
  return Math.round(n * 100) / 100
}

async function sendText(
  to: string,
  text: string,
  replyTo?: string,
): Promise<{ ok: boolean; status: number; data: unknown }> {
  const clean = typeof text === 'string' ? text.trim() : ''
  if (!clean) {
    console.error(`sendText: refusing to send empty text to ${to}`)
    return { ok: false, status: 0, data: { error: 'empty text' } }
  }

  const parts = splitForWhatsApp(organizarTexto(corrigirTotal(clean)))
  let last: { ok: boolean; status: number; data: unknown } = { ok: false, status: 0, data: null }

  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]
    const body: Record<string, unknown> = {
      messaging_product: 'whatsapp',
      to,
      type: 'text',
      text: { body: part },
    }
    // Only the first chunk quotes the customer's message.
    if (replyTo && i === 0) body.context = { message_id: replyTo }

    last = await waApi('/messages', body)
    if (last.ok) {
      const wamid = (last.data as { messages?: Array<{ id: string }> }).messages?.[0]?.id
      logMessage({ direction: 'out', chatId: to, text: part, timestamp: Date.now(), wamid })
    } else {
      console.error(`sendText: WhatsApp rejected part ${i + 1}/${parts.length} to ${to}:`, JSON.stringify(last.data))
      break
    }
  }
  return last
}

// WhatsApp rejects an interactive message whose body exceeds 1024 characters,
// and rejects a button/list whose visible titles are not unique. Both produce a
// total silence for the customer, so both are normalised here rather than
// trusted to whatever the model wrote.
// Cuts at a word boundary with "…" instead of mid-word: a plain slice once
// showed customers "a partir de R$ 159,9" and "R$ 98,00 (" in a list.
function cortarNaPalavra(text: string, max: number): string {
  const t = text.trim()
  if (t.length <= max) return t
  const corte = t.slice(0, max - 1)
  const espaco = corte.lastIndexOf(' ')
  return `${(espaco > max / 2 ? corte.slice(0, espaco) : corte).replace(/[\s,;:—–(-]+$/, '')}…`
}

function clampBody(text: string): string {
  const clean = (typeof text === 'string' ? text : '').trim()
  if (!clean) return 'Escolha uma opção:'
  return clean.length <= 1024 ? clean : `${clean.slice(0, 1021)}...`
}

// Truncating to the WhatsApp title limit can collapse two distinct options into
// the same string ("Cartão 4x0 frente" / "Cartão 4x0 verso" -> "Cartão 4x0 ").
// Duplicated titles make WhatsApp reject the whole message, so disambiguate
// them with a numeric suffix that still fits inside the limit.
function uniqueTitles(titles: string[], limit: number): string[] {
  const seen = new Set<string>()
  return titles.map((raw) => {
    const base = (typeof raw === 'string' && raw.trim() ? raw.trim() : 'Opção').slice(0, limit)
    if (!seen.has(base)) {
      seen.add(base)
      return base
    }
    for (let n = 2; n < 100; n++) {
      const suffix = ` ${n}`
      const candidate = `${base.slice(0, limit - suffix.length).trimEnd()}${suffix}`
      if (!seen.has(candidate)) {
        seen.add(candidate)
        return candidate
      }
    }
    return base
  })
}

// Sends up to 3 quick-reply buttons attached to a message.
async function sendButtons(
  to: string,
  body: string,
  buttons: Array<{ id: string; title: string }>,
  replyTo?: string,
): Promise<{ ok: boolean; status: number; data: unknown }> {
  const titles = uniqueTitles(buttons.slice(0, 3).map((b) => b.title), 20)
  const waButtons = buttons
    .slice(0, 3)
    .map((b, i) => ({ type: 'reply' as const, reply: { id: b.id, title: titles[i] } }))

  if (waButtons.length === 0) {
    console.error(`sendButtons: no buttons to send to ${to}`)
    return { ok: false, status: 0, data: { error: 'no buttons' } }
  }

  const msgBody: Record<string, unknown> = {
    messaging_product: 'whatsapp',
    to,
    type: 'interactive',
    interactive: {
      type: 'button',
      body: { text: clampBody(organizarTexto(body)) },
      action: { buttons: waButtons },
    },
  }
  if (replyTo) msgBody.context = { message_id: replyTo }

  const result = await waApi('/messages', msgBody)
  if (result.ok) {
    const wamid = (result.data as { messages?: Array<{ id: string }> }).messages?.[0]?.id
    const summary = `${body}\n${waButtons.map((b) => `[${b.reply.title}]`).join(' ')}`
    logMessage({ direction: 'out', chatId: to, text: summary, timestamp: Date.now(), wamid })
  }
  return result
}

interface ListRow {
  id: string
  title: string
  description?: string
}
interface ListSection {
  title: string
  rows: ListRow[]
}

// Sends a WhatsApp list message (tap the button to open up to 10 rows total).
async function sendList(
  to: string,
  opts: { header?: string; body: string; footer?: string; buttonText: string; sections: ListSection[] },
  replyTo?: string,
): Promise<{ ok: boolean; status: number; data: unknown }> {
  const msgBody: Record<string, unknown> = {
    messaging_product: 'whatsapp',
    to,
    type: 'interactive',
    interactive: {
      type: 'list',
      ...(opts.header ? { header: { type: 'text', text: opts.header.slice(0, 60) } } : {}),
      body: { text: clampBody(organizarTexto(opts.body)) },
      ...(opts.footer ? { footer: { text: opts.footer.slice(0, 60) } } : {}),
      action: {
        button: opts.buttonText.slice(0, 20),
        sections: opts.sections.map((s) => {
          const rowTitles = uniqueTitles(s.rows.map((r) => r.title), 24)
          return {
            title: s.title.slice(0, 24),
            rows: s.rows.map((r, i) => ({
              id: r.id,
              title: rowTitles[i],
              ...(r.description ? { description: cortarNaPalavra(r.description, 72) } : {}),
            })),
          }
        }),
      },
    },
  }
  if (replyTo) msgBody.context = { message_id: replyTo }

  const result = await waApi('/messages', msgBody)
  if (result.ok) {
    const wamid = (result.data as { messages?: Array<{ id: string }> }).messages?.[0]?.id
    const summary = `${opts.body}\n${opts.sections.flatMap((s) => s.rows.map((r) => `• ${r.title}${r.description ? ` — ${r.description}` : ''}`)).join('\n')}`
    logMessage({ direction: 'out', chatId: to, text: summary, timestamp: Date.now(), wamid })
  }
  return result
}

// --- Order wizard (order-closing buttons + AI option taps) ---
//
// Category/subcategory/product browsing used to live here as a button-driven menu,
// but that meant customers picked from a flat list instead of the assistant actually
// figuring out what they need. It's gone — a customer typing "pedido"/"menu"/etc. now
// falls through to the normal AI flow like any other message, and `instrucoes.md`
// guides the AI through a short discovery conversation (finalidade → quantidade →
// tamanho → arte) before it searches the catalog and quotes. What's left here is just
// the order-closing buttons (`offersOrderButtons`) and resolving a tap on the AI's own
// `mostrar_opcoes` buttons/list back to text (`wiz|opt|`).

// Holds the last set of AI-generated options offered to each chat (see the
// `mostrar_opcoes` tool below), so a tap on one can be resolved back to its
// full text and fed into the AI flow as if the customer had typed it.
// Keyed by a per-question id, not just by chat. Button ids used to carry only a
// position ("wiz|opt|1"), and each new question overwrote the chat's option
// list — so a customer who scrolled up and tapped "20x30cm" on an EARLIER
// question got whatever now sat at index 1 of the CURRENT one ("Kraft"), and
// the bot quoted that instead, confidently and invisibly. The id now carries
// which question it belongs to, so a stale tap is recognised as stale.
const pendingOptions = new Map<string, string[]>()
// When each chat's pending options were stored, so they can be expired (see pruneChatState).
const pendingOptionsAt = new Map<string, number>()
// Which option set each chat is currently being asked about.
const pendingSetId = new Map<string, string>()
// The last few option sets per chat. A tap on one that is no longer current
// (28/11: "Só frente", then "Frente e verso" on the same buttons) is the
// customer changing their mind, not a mistake — it goes to Sophia as that.
const historicoOpcoes = new Map<string, Map<string, string[]>>()
function guardarOpcoes(chatId: string, setId: string, valores: string[]): void {
  const h = historicoOpcoes.get(chatId) ?? new Map<string, string[]>()
  h.set(setId, valores)
  while (h.size > 6) h.delete(h.keys().next().value as string)
  historicoOpcoes.set(chatId, h)
}
let optionSetSeq = 0

// Old buttons stay tappable forever in the WhatsApp history, and each tap
// arrives with a fresh id, so nothing upstream dedupes them. Without this, a
// customer re-tapping "Fechar pedido" starts the closing conversation again —
// and the assistant, seeing a closing request, can re-quote and re-offer the
// same buttons in a circle.
const recentlyClosed = new Map<string, number>()
// The quote the close buttons were offered for — its total goes into the
// Purchase event when the customer taps "Fechar pedido". Meta rejects Purchase
// events with no value/currency (Events Manager flagged exactly that).
const pendingOrder = new Map<string, { valor: number; produto?: string; at: number }>()
const CLOSE_COOLDOWN_MS = 10 * 60 * 1000
// 28/11 17:54: a second order closed 10 minutes after the first one and was
// taken for "the order that just closed" — Sophia said "Pedido fechado" and no
// alert went out. A price quoted after the close (past the confirmation that
// follows the tap) means a new order is open.
function fechouAgora(chatId: string): boolean {
  const fechado = recentlyClosed.get(chatId)
  if (!fechado || Date.now() - fechado >= CLOSE_COOLDOWN_MS) return false
  return !log.some((e) => e.chatId === chatId && e.direction === 'out' && e.timestamp > fechado + 20_000 && /R\$\s*\d/.test(e.text))
}

// --- "Falar com equipe": a real alert to the team's own WhatsApp ---
//
// The button used to answer "Já avisei a equipe" while all it did was mark the
// chat in /dashboard — nobody was told unless someone happened to be looking.
// Now the team's number gets a message with who asked, the last quote and a
// wa.me link that opens the customer's chat.
//
// A business can only send free text to someone who wrote to it in the last
// 24 hours, so the alert goes as an approved template (category UTILITY,
// R$ 0,035 per message in Brazil since 01/10/2026; free inside an open 24h
// window). The template is created through the API on first use — no manual
// step in WhatsApp Manager — and, until Meta approves it, the alert falls
// back to free text, which is delivered only inside that window.
const EQUIPE_WHATSAPP = env('EQUIPE_WHATSAPP').replace(/\D/g, '')
// Asked on 13/12: "Falar com atendente" takes the customer straight to the
// attendant's own WhatsApp. For now that is the number that gets the reports;
// ATENDENTE_WHATSAPP, when set, points it somewhere else.
const ATENDENTE_WHATSAPP = (env('ATENDENTE_WHATSAPP') || EQUIPE_WHATSAPP).replace(/\D/g, '')
const EQUIPE_MODELO = env('EQUIPE_MODELO') || 'aviso_equipe'
const EQUIPE_MODELO_TEXTO =
  'Atendimento solicitado no WhatsApp da Quick Gráfica.\n\n' +
  'Cliente: {{1}}\nTelefone: {{2}}\nPedido: {{3}}\n\n' +
  'Para responder ao cliente, abra: {{4}}\n\n' +
  'Aviso automático da Sophia.'
// One tap is one alert; tapping again a few minutes later is the same request.
const AVISO_INTERVALO_MS = 30 * 60 * 1000
const ultimoAviso = new Map<string, number>()

// --- Waiting on the team: one "still on it" message (asked for on 17/11) ---
//
// After Sophia hands something to the team (urgent deadline, art creation,
// "falar com equipe", a closed order), the customer waits. If nobody from the
// team has written in that chat from the app after LEMBRETE_EQUIPE_MS, Sophia
// sends one short message so the customer knows they were not forgotten.
// Outside business hours it says when the team is back instead. One per
// alert; a team reply, a Sophia pause or a newer alert cancels it.
// LEMBRETE_EQUIPE_MIN in Railway changes the wait (0 turns it off).
const lembreteMinEnv = Number(env('LEMBRETE_EQUIPE_MIN'))
const LEMBRETE_EQUIPE_MS =
  (env('LEMBRETE_EQUIPE_MIN') !== '' && Number.isFinite(lembreteMinEnv) && lembreteMinEnv >= 0 ? lembreteMinEnv : 10) * 60 * 1000
const lembretesEquipe = new Map<string, ReturnType<typeof setTimeout>>()

// Seg-sex, 8h30-18h30 em Brasília — o horário de atendimento do site — fora
// das férias coletivas. RECESSO no Railway troca as datas (primeiro e último
// dia parado): 03/12 — para a partir de 18/12 e volta em 04/01.
const [RECESSO_INICIO, RECESSO_FIM] = (env('RECESSO') || '2026-12-18..2027-01-03').split('..').map((x) => x.trim())
const NOMES_DIA: Record<string, string> = { Mon: 'segunda', Tue: 'terça', Wed: 'quarta', Thu: 'quinta', Fri: 'sexta' }

function partesBrasilia(agora = new Date()): { dia: string; semana: string; minutos: number } {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit',
      weekday: 'short', hour: 'numeric', minute: 'numeric', hour12: false,
    })
      .formatToParts(agora)
      .map((x) => [x.type, x.value]),
  )
  return { dia: `${p.year}-${p.month}-${p.day}`, semana: p.weekday, minutos: (Number(p.hour) % 24) * 60 + Number(p.minute) }
}

function emRecesso(dia = partesBrasilia().dia): boolean {
  return !!RECESSO_INICIO && !!RECESSO_FIM && dia >= RECESSO_INICIO && dia <= RECESSO_FIM
}

function diaUtil(agora: Date): boolean {
  const { dia, semana } = partesBrasilia(agora)
  return semana !== 'Sat' && semana !== 'Sun' && !emRecesso(dia)
}

function horarioDeAtendimento(agora = new Date()): boolean {
  const { minutos } = partesBrasilia(agora)
  return diaUtil(agora) && minutos >= 8 * 60 + 30 && minutos < 18 * 60 + 30
}

// Quando a equipe volta: "amanhã às 8h30", "segunda às 8h30", "dia 04/01 às 8h30".
function proximaAbertura(agora = new Date()): string {
  const hoje = partesBrasilia(agora)
  for (let d = 0; d < 60; d++) {
    const t = new Date(agora.getTime() + d * 24 * 60 * 60 * 1000)
    if (!diaUtil(t)) continue
    if (d === 0 && hoje.minutos >= 8 * 60 + 30) continue
    const p = partesBrasilia(t)
    if (d === 0) return 'hoje às 8h30'
    if (d === 1) return 'amanhã às 8h30'
    if (d < 7) return `${NOMES_DIA[p.semana] ?? 'no próximo dia útil'} às 8h30`
    const [, mes, dd] = p.dia.split('-')
    return `dia ${dd}/${mes} às 8h30`
  }
  return 'no próximo dia útil'
}

// Linha do dia pra Sophia, de 45 dias antes das férias até o fim delas. Muda
// só de um dia pro outro, então não atrapalha o cache da conversa.
// As datas do recesso em dd/mm, quando faltam até `diasAntes` dias pra ele
// começar (ou ele já começou e não acabou). Usado pela linha da Sophia e pelo
// aviso que o relay põe acima dos botões de fechar.
function datasRecesso(
  diasAntes: number,
  agora = new Date(),
): { inicio: string; fim: string; ultimoDiaUtil: string; volta: string; emCurso: boolean } | undefined {
  if (!RECESSO_INICIO || !RECESSO_FIM) return undefined
  const { dia } = partesBrasilia(agora)
  const inicio = new Date(`${RECESSO_INICIO}T12:00:00-03:00`)
  const fim = new Date(`${RECESSO_FIM}T12:00:00-03:00`)
  if (dia > RECESSO_FIM || inicio.getTime() - agora.getTime() > diasAntes * 24 * 60 * 60 * 1000) return undefined
  const ddmm = (d: Date) => partesBrasilia(d).dia.split('-').reverse().slice(0, 2).join('/')
  let ultimoDiaUtil = new Date(inicio.getTime() - 24 * 60 * 60 * 1000)
  while (!diaUtil(ultimoDiaUtil)) ultimoDiaUtil = new Date(ultimoDiaUtil.getTime() - 24 * 60 * 60 * 1000)
  let volta = new Date(fim.getTime() + 24 * 60 * 60 * 1000)
  while (!diaUtil(volta)) volta = new Date(volta.getTime() + 24 * 60 * 60 * 1000)
  return { inicio: ddmm(inicio), fim: ddmm(fim), ultimoDiaUtil: ddmm(ultimoDiaUtil), volta: ddmm(volta), emCurso: emRecesso(dia) }
}

// 16/12 (pedido do dono): a partir de 16/12 a Quick não pega pedido novo;
// quinta e sexta são só pra fechar os que já entraram. A Sophia passa valores,
// quantidades e o link do site, e não fecha pedido até a volta.
const SEM_PEDIDOS_DESDE = env('SEM_PEDIDOS_DESDE') || '2026-12-16'
// 22/12 (pedido do dono): "libere a sophia das férias, deixe ela trabalhar".
// A partir desta data ela volta a fechar pedido; o recesso segue valendo pro
// prazo (a produção volta em 04/01) e pra resposta da equipe.
const PEDIDOS_LIBERADOS_DESDE = env('PEDIDOS_LIBERADOS_DESDE') || '2026-12-22'
function semPedidos(agora = new Date()): boolean {
  const { dia } = partesBrasilia(agora)
  if (PEDIDOS_LIBERADOS_DESDE && dia >= PEDIDOS_LIBERADOS_DESDE) return false
  return !!SEM_PEDIDOS_DESDE && !!RECESSO_FIM && dia >= SEM_PEDIDOS_DESDE && dia <= RECESSO_FIM
}
function voltaDosPedidos(agora = new Date()): string {
  return datasRecesso(60, agora)?.volta ?? '04/01'
}
function avisoSemPedidos(agora = new Date()): string {
  return (
    `Estamos em férias coletivas e não estamos pegando pedidos novos agora. A produção volta no dia ${voltaDosPedidos(agora)}. ` +
    'Se quiser, te passo aqui os valores e as quantidades que temos, ou o link do site pra você olhar por lá. 😊'
  )
}

function avisoRecesso(agora = new Date()): string | undefined {
  if (semPedidos(agora)) {
    return (
      `A Quick NÃO está pegando pedidos novos: férias coletivas, a produção volta em ${voltaDosPedidos(agora)}. ` +
      'Você continua tirando dúvidas e passando valores e quantidades (busque no catálogo como sempre) e, se o cliente quiser, o link do produto no site. ' +
        'A lista de quantidade usa as quantidades da busca, cada uma com o total na descrição; quando ele escolher uma quantidade, responda com o valor dela (ex.: "50 un saem por R$ 150,00") antes de falar das férias. ' +
        'O link é sempre o da linha LINK DO PRODUTO NO SITE da busca; se a busca não trouxer link, diga o nome do produto pra ele procurar no site, nunca mande a página inicial como se fosse o link do produto. ' +
        'Não prometa que o valor de hoje vale na volta: diga que é o valor de hoje pela tabela do site e que ele é confirmado quando o pedido for feito, a partir da volta. ' +
      'Não feche pedido: não pergunte prazo, arte, entrega nem pagamento, não peça ficha e não chame `oferecer_fechamento`. ' +
      `Se ele quiser fazer o pedido, diga com gentileza que os pedidos voltam a partir de ${voltaDosPedidos(agora)} e que é só chamar a partir desse dia. ` +
      'Pedido que já foi feito (status, retirada, pagamento): chame a equipe como sempre.'
    )
  }
  const r = datasRecesso(45, agora)
  if (!r) return undefined
  if (r.emCurso) {
    return (
      `Férias coletivas em curso: a produção, a retirada e a equipe voltam em ${r.volta}. ` +
      'Você atende, cota e fecha pedidos normalmente, com os botões de fechar e o pagamento como sempre. ' +
      `O prazo de produção conta em dias úteis a partir de ${r.volta}: ao passar o prazo, diga que a produção começa em ${r.volta} e conte os dias úteis dali (ex.: 2 a 5 dias úteis = pronto entre o 2º e o 5º dia útil a partir de ${r.volta}). ` +
      `Nunca prometa nada pronto, retirado ou enviado antes de ${r.volta}. Diga isso numa frase clara e gentil, uma vez na conversa. ` +
      `Quando passar o cliente pra equipe, a equipe responde a partir de ${r.volta}, às 8h30. Se ele disse que é urgente, tem data até a primeira semana depois de ${r.volta} ou pergunta se alguém responde nas férias, diga numa frase que, como estamos em férias coletivas, você vai ver se tem algum atendente disponível. Nunca prometa que alguém responde antes, nem diga que ninguém vai atender.`
    )
  }
  return (
    `Férias coletivas: a Quick para de ${r.inicio} a ${r.fim} e volta em ${r.volta}. ` +
    `Nesse período não há produção, retirada nem resposta da equipe — você continua atendendo, cotando e fechando. ` +
    `O prazo de produção só conta dias úteis fora das férias: o último dia de produção é ${r.ultimoDiaUtil}; ` +
    `o que não ficar pronto até lá sai depois da volta. O que ficar pronto até ${r.ultimoDiaUtil} pode ser retirado ou enviado até esse dia. ` +
    `Ao passar o prazo: se a produção cabe até ${r.ultimoDiaUtil}, diga só a data em que fica pronto (ex.: "até qui, 17/12"), sem falar das férias; ` +
    `fale das férias só quando não couber, numa frase clara, dizendo que fica pronto a partir de ${r.volta}.`
  )
}

// 13/12: no teste só com o Haiku a Sophia passou "fica pronto em 2 a 5 dias
// úteis" a 5 dias das férias sem falar delas. Não depende mais dela: a partir
// de 21 dias antes, o relay põe esta linha acima dos botões de fechar.
function linhaRecessoCliente(agora = new Date()): string | undefined {
  const r = datasRecesso(21, agora)
  if (!r) return undefined
  if (r.emCurso) return `🗓️ Estamos em férias coletivas: a produção volta em ${r.volta}, e o prazo conta a partir daí.`
  return (
    `🗓️ Atenção: teremos férias coletivas de ${r.inicio} a ${r.fim}. O prazo conta a partir do pagamento e da aprovação da arte. ` +
    `O último dia de produção é ${r.ultimoDiaUtil}; o que não ficar pronto até lá sai a partir de ${r.volta}.`
  )
}

// 15/12 (pedido do dono): dúvida, boleto, prazo, orçamento sem preço, tudo
// fica anotado e vai num relatório só no fim. Na hora, só quem pediu pessoa,
// reclamou, cancelou ou quer saber de um pedido já feito.
const AVISO_IMEDIATO = /pessoa|atendente|humano|falar com|conversar com|status|reclama|cancel/i
// 15/12 16h: o texto pronto do anúncio termina com "Gostaria de conversar com
// alguém" — não é pedido de atendente, é o cliente chegando pelo anúncio.
function semFraseDoAnuncio(texto: string): string {
  return /tenho interesse/i.test(texto) ? texto.replace(/[.!]?\s*gostaria de conversar com algu[eé]m[.!]?\s*$/i, '') : texto
}
// O fim do pedido: aí, o que ficou anotado sem preço vai pro atendente.
const FIM_DO_PEDIDO = /s[oó] isso|nada mais|mais nada|aguardo|pode (passar|mandar|fechar|encaminhar)|\bfecha(r)?\b/i
function mensagensDoCliente(chatId: string, horas = 12): string[] {
  const desde = Date.now() - horas * 60 * 60 * 1000
  return log.filter((e) => e.chatId === chatId && e.direction === 'in' && e.timestamp >= desde).map((e) => e.text)
}
// O que fica pra equipe confirmar vai junto no aviso do pedido fechado. Se o
// cliente some sem fechar, sai um aviso "orçamento em aberto" depois de
// PENDENCIAS_ESPERA_MS sem ele escrever. Guardado em disco (14/12: um deploy
// no meio da espera apagou as pendências de um cliente e a equipe nunca soube).
const PENDENCIAS_ESPERA_MS = 40 * 60 * 1000
const pendencias = new Map<string, { itens: string[]; pushName?: string; desde: number }>()
// Pedido fechado esperando a ficha de cadastro, pra sair num aviso só.
const pedidoEsperandoFicha = new Map<string, { motivo: string; pushName?: string; ate: number }>()
// 14/12: no celular a equipe lê o número 0011 pelo app Meta Business Suite,
// que não mostra mensagem de modelo ("Message can't be displayed"). Texto
// comum ele mostra — e texto comum só pode ir nas 24 h depois de a equipe
// escrever pra este número. Por número da Sophia: quando a equipe escreveu e
// os avisos que foram de modelo desde então, pra reenviar em texto.
const equipeEscreveuEm = new Map<string, number>()
const avisosEmModelo = new Map<string, Array<{ texto: string; at: number; chatId?: string }>>()
const JANELA_EQUIPE_MS = 23 * 60 * 60 * 1000
const ESPERA_FICHA_MS = 20 * 60 * 1000
// O texto do último aviso de pedido fechado de cada cliente (pra não repetir
// a arte ou o frete numa resposta logo depois).
const avisoPedidoEnviado = new Map<string, string>()
const ESPERA_FILE = `${DATA_DIR}/avisos-espera.json`
try {
  if (existsSync(ESPERA_FILE)) {
    const d = JSON.parse(readFileSync(ESPERA_FILE, 'utf8')) as {
      pendencias?: Record<string, { itens: string[]; pushName?: string; desde: number }>
      pedidos?: Record<string, { motivo: string; pushName?: string; ate: number }>
      equipeEscreveuEm?: Record<string, number>
      avisosEmModelo?: Record<string, Array<{ texto: string; at: number; chatId?: string }>>
    }
    for (const [k, v] of Object.entries(d.equipeEscreveuEm ?? {})) if (typeof v === 'number') equipeEscreveuEm.set(k, v)
    for (const [k, v] of Object.entries(d.avisosEmModelo ?? {})) if (Array.isArray(v)) avisosEmModelo.set(k, v)
    for (const [k, v] of Object.entries(d.pendencias ?? {})) if (Array.isArray(v?.itens)) pendencias.set(k, v)
    for (const [k, v] of Object.entries(d.pedidos ?? {})) if (typeof v?.motivo === 'string') pedidoEsperandoFicha.set(k, v)
  }
} catch (err) {
  console.error('aviso-equipe: não consegui ler os avisos em espera:', err)
}
function janelaEquipeAberta(phoneId: string): boolean {
  return Date.now() - (equipeEscreveuEm.get(phoneId) ?? 0) < JANELA_EQUIPE_MS
}
// O aviso em texto, quando a janela está aberta. Senão, false, e vai de modelo.
// 01/01 (pedido do dono): a equipe responde o aviso de um cliente no número
// da equipe ("Valor fica em 288,00. Envie para ela") e a Sophia manda a
// informação ao cliente, no chat dele. Cada aviso guarda de qual cliente é,
// pelo id da mensagem; a resposta da equipe que cita o aviso acha o cliente.
const AVISOS_CLIENTE_FILE = `${DATA_DIR}/avisos-cliente.json`
const AVISO_CLIENTE_VALIDO_MS = 3 * 24 * 60 * 60 * 1000
const avisoDoCliente = new Map<string, { chatId: string; at: number }>()
try {
  const salvo = JSON.parse(readFileSync(AVISOS_CLIENTE_FILE, 'utf8')) as Record<string, { chatId: string; at: number }>
  for (const [id, v] of Object.entries(salvo ?? {})) {
    if (v && typeof v.chatId === 'string' && typeof v.at === 'number' && Date.now() - v.at < AVISO_CLIENTE_VALIDO_MS) avisoDoCliente.set(id, v)
  }
} catch (err) {
  if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') console.error('aviso-equipe: avisos-cliente.json ilegível:', err)
}
function wamidDe(data: unknown): string | undefined {
  return (data as { messages?: Array<{ id?: string }> } | null)?.messages?.[0]?.id
}
function lembrarAvisoDoCliente(wamid: string | undefined, chatId: string): void {
  if (!wamid) return
  for (const [id, v] of avisoDoCliente) if (Date.now() - v.at > AVISO_CLIENTE_VALIDO_MS) avisoDoCliente.delete(id)
  avisoDoCliente.set(wamid, { chatId, at: Date.now() })
  try {
    writeFileSync(AVISOS_CLIENTE_FILE, JSON.stringify(Object.fromEntries(avisoDoCliente)))
  } catch (err) {
    console.error('aviso-equipe: não salvei avisos-cliente.json:', err)
  }
}
// Cliente do aviso que a equipe respondeu: o aviso citado ("responder" no
// WhatsApp) ou, sem citação, o único cliente avisado nas últimas 3 horas.
function clienteDoAvisoRespondido(citado: string | undefined): { chatId?: string; motivo?: string } {
  if (citado) {
    const v = avisoDoCliente.get(citado)
    return v ? { chatId: v.chatId } : { motivo: 'citado-desconhecido' }
  }
  const recentes = new Set([...avisoDoCliente.values()].filter((v) => Date.now() - v.at < 3 * 60 * 60 * 1000).map((v) => v.chatId))
  if (recentes.size === 1) return { chatId: [...recentes][0] }
  return { motivo: recentes.size ? 'varios' : 'nenhum' }
}
let dicaRepasseEm = 0
const REPASSE_SYSTEM =
  'Você é a Sophia, assistente da Quick Gráfica no WhatsApp. A equipe da Quick escreveu pra você, no número interno, uma informação sobre o pedido de um cliente. ' +
  'Escreva a mensagem que você manda agora pro cliente, no seu tom de sempre: curta, gentil, em português do Brasil, com a informação da equipe (valor, prazo, resposta) dita como da Quick. ' +
  'Nunca copie as instruções internas da equipe (como "envie para ela" ou "passa pro cliente"), nunca invente valor, prazo ou condição que a equipe não disse, e termine com o próximo passo natural do pedido (ex.: "Posso fechar o pedido?"). ' +
  'Se a mensagem da equipe não tem nada pra passar ao cliente (ex.: "ok", "bom dia", uma pergunta pra você), responda só: NADA'
async function repassarDaEquipe(clienteChat: string, textoEquipe: string, numeroEquipe: string): Promise<void> {
  const destinoEquipe = chatKey(EQUIPE_WHATSAPP, numeroEquipe)
  const nome = clientes[clienteChat]?.nome || 'o cliente'
  const historico = log
    .filter((e) => e.chatId === clienteChat)
    .slice(-12)
    .map((e) => `${e.direction === 'in' ? 'cliente' : e.origem === 'eco' ? 'equipe' : 'Sophia'}: ${e.text.replace(/\s+/g, ' ').slice(0, 300)}`)
    .join('\n')
  let texto = ''
  try {
    const resp = await anthropic.messages.create({
      model: AI_MODEL,
      max_tokens: 600,
      system: REPASSE_SYSTEM,
      messages: [{ role: 'user', content: `Conversa recente com ${nome}:\n${historico || '(sem histórico)'}\n\nMensagem da equipe:\n${textoEquipe}` }],
    })
    registrarUso(clienteChat, 0, resp.usage)
    texto = textOf(resp.content)
  } catch (err) {
    console.error('repasse: IA falhou:', err)
    await sendText(destinoEquipe, `⚠️ Não consegui montar a mensagem pra ${nome}. Responda pelo app, na conversa do cliente.`)
    return
  }
  if (!texto || /^NADA\.?$/i.test(texto.trim())) {
    console.log(`repasse: mensagem da equipe sem informação pra ${clienteChat} — nada enviado`)
    return
  }
  const r = await sendText(clienteChat, texto)
  if (r.ok) {
    console.log(`repasse: a equipe respondeu o aviso e a Sophia mandou pra ${clienteChat}`)
    await sendText(destinoEquipe, `✅ Mandei pra ${nome}:\n\n${texto}`)
  } else {
    console.error(`repasse: não entregue a ${clienteChat}:`, JSON.stringify(r.data).slice(0, 200))
    await sendText(destinoEquipe, `⚠️ Não consegui mandar pra ${nome}: o WhatsApp só deixa escrever até 24 h depois da última mensagem do cliente. Responda pelo app, na conversa do cliente.`)
  }
}
async function avisoEmTexto(phoneId: string, destino: string, texto: string, chatCliente?: string): Promise<boolean> {
  if (!janelaEquipeAberta(phoneId)) return false
  const r = await sendText(destino, texto)
  if (r.ok && chatCliente) lembrarAvisoDoCliente(wamidDe(r.data), chatCliente)
  if (!r.ok) console.error('aviso-equipe: texto recusado, indo de modelo:', JSON.stringify(r.data).slice(0, 200))
  return r.ok
}
// Aviso que foi de modelo: guardado pra sair em texto quando a equipe escrever.
function guardarAvisoEmModelo(phoneId: string, texto: string, chatId?: string): void {
  const lista = (avisosEmModelo.get(phoneId) ?? []).filter((a) => Date.now() - a.at < 24 * 60 * 60 * 1000)
  lista.push({ texto, at: Date.now(), chatId })
  avisosEmModelo.set(phoneId, lista.slice(-10))
  salvarEspera()
}
// A equipe escreveu pra este número (qualquer coisa, até "ok"): abre a janela
// e reenvia em texto os avisos que chegaram ilegíveis. A Sophia não responde.
const confirmouJanelaEm = new Map<string, number>()
async function equipeEscreveu(phoneId: string): Promise<void> {
  equipeEscreveuEm.set(phoneId, Date.now())
  const pendentes = (avisosEmModelo.get(phoneId) ?? []).filter((a) => Date.now() - a.at < 24 * 60 * 60 * 1000)
  avisosEmModelo.delete(phoneId)
  salvarEspera()
  const destino = chatKey(EQUIPE_WHATSAPP, phoneId)
  console.log(`aviso-equipe: a equipe escreveu — avisos em texto pelas próximas 23 h (${pendentes.length} pra reenviar)`)
  if (pendentes.length) {
    // 01/01 16:40: os 4 avisos voltaram juntos numa mensagem só, e a resposta
    // da equipe a ela não achava o cliente. Agora cada aviso sai sozinho e
    // fica ligado ao cliente dele, pra equipe poder responder o aviso.
    for (const a of pendentes) {
      if (a.chatId && mesmoNumeroBR(splitChat(a.chatId).to, EQUIPE_WHATSAPP)) continue
      const r = await sendText(destino, a.texto)
      if (r.ok && a.chatId) lembrarAvisoDoCliente(wamidDe(r.data), a.chatId)
    }
    confirmouJanelaEm.set(phoneId, Date.now())
    return
  }
  if (Date.now() - (confirmouJanelaEm.get(phoneId) ?? 0) < 12 * 60 * 60 * 1000) return
  confirmouJanelaEm.set(phoneId, Date.now())
  await sendText(destino, '✅ Pronto! Pelas próximas 23 horas os avisos da Sophia chegam aqui em texto.')
}

function salvarEspera(): void {
  try {
    writeFileSync(`${ESPERA_FILE}.tmp`, JSON.stringify({
        pendencias: Object.fromEntries(pendencias),
        pedidos: Object.fromEntries(pedidoEsperandoFicha),
        equipeEscreveuEm: Object.fromEntries(equipeEscreveuEm),
        avisosEmModelo: Object.fromEntries(avisosEmModelo),
      }))
    renameSync(`${ESPERA_FILE}.tmp`, ESPERA_FILE)
  } catch (err) {
    console.error('aviso-equipe: não consegui salvar os avisos em espera:', err)
  }
}
const ARTE_GENERICA = 'criação de arte (cliente não tem a arte)'
const ARTE_RE = /\barte\b/i

// 13/12: o cliente tocou "Ainda não tenho" e a Sophia respondeu "já avisei" sem
// chamar a equipe — o aviso do pedido fechado saiu sem a arte. Quando a última
// pergunta foi sobre a arte e ele diz que não tem, o relay anota sozinho.
// "vocês fazem" e "precisa criar" soltos pegavam "vocês fazem entrega em
// Contagem?" e "não precisa criar, já tenho" como cliente sem arte.
const SEM_ARTE = /^\s*(ainda )?n[aã]o( tenho)?( ainda| n[aã]o)?\s*[.!]?\s*$|\barte (por|a) (criar|fazer)\b|\bsem (a )?arte\b|^\s*ainda n[aã]o tenho\b|n[aã]o tenho (a |nenhuma )?arte|(?<!n[aã]o )precis(o|a)(mos)? (criar|fazer)|voc[eê]s (criam|fazem|podem fazer|podem criar) (a |uma )?arte|(criar|fazer) (a|uma) arte/i
function registrarSemArte(chatId: string, texto: string, seq: number, pushName?: string): boolean {
  if (!SEM_ARTE.test(texto)) return false
  const ultimaSaida = log.filter((e) => e.chatId === chatId && e.direction === 'out' && (e.seq ?? 0) < seq).pop()
  if (!ultimaSaida || !ARTE_RE.test(ultimaSaida.text) || !ultimaSaida.text.includes('?')) return false
  anotarPendencia(chatId, ARTE_GENERICA, pushName)
  return true
}

// Linhas que o próprio relay põe acima dos botões de fechar (13/12): a arte que
// a equipe ainda vai orçar e as férias coletivas. Antes elas dependiam da
// Sophia lembrar, e no teste o fechamento saiu só com "total R$ 289,70".
function avisosAntesDeFechar(chatId: string): string[] {
  const linhas: string[] = []
  if ((pendencias.get(chatId)?.itens ?? []).some((i) => ARTE_RE.test(i))) {
    linhas.push('🎨 A criação da arte é à parte: a equipe te passa o valor e o prazo dela por aqui.')
  }
  const recesso = linhaRecessoCliente()
  const seisHoras = Date.now() - 6 * 60 * 60 * 1000
  const jaFalouDeFerias = log.some((e) => e.chatId === chatId && e.direction === 'out' && e.timestamp > seisHoras && /f[ée]rias/i.test(e.text))
  if (recesso && !jaFalouDeFerias) linhas.push(recesso)
  return linhas
}

function anotarPendencia(chatId: string, motivo: string, pushName?: string, max = 70): void {
  const atual = pendencias.get(chatId)
  const itens = atual?.itens ?? []
  const curto = motivo.replace(/\s+/g, ' ').trim().slice(0, max)
  // A anotação genérica do relay ("criação de arte") dá lugar à da Sophia,
  // que diz o produto e a quantidade — uma linha só sobre a arte no aviso.
  const generica = itens.indexOf(ARTE_GENERICA)
  if (generica >= 0 && curto !== ARTE_GENERICA && ARTE_RE.test(curto)) itens.splice(generica, 1)
  const jaTemArte = curto === ARTE_GENERICA && itens.some((i) => ARTE_RE.test(i))
  if (curto && !jaTemArte && !itens.includes(curto)) itens.push(curto)
  pendencias.set(chatId, { itens, pushName: pushName ?? atual?.pushName, desde: Date.now() })
  salvarEspera()
  console.log(`aviso-equipe: pendência anotada pra ${chatId} (vai no aviso do pedido): ${curto}`)
}

function tirarPendencias(chatId: string): string[] {
  const p = pendencias.get(chatId)
  if (!p) return []
  pendencias.delete(chatId)
  salvarEspera()
  return p.itens
}

// Roda a cada minuto. O cliente que some sem fechar: depois de
// PENDENCIAS_ESPERA_MS sem escrever, as pendências vão num aviso só, com o
// orçamento. O pedido fechado que esperava a ficha de cadastro sai sozinho
// quando passa ESPERA_FICHA_MS.
function verificarAvisosEmEspera(): void {
  const agora = Date.now()
  for (const [chatId, p] of [...pendencias]) {
    if (pedidoEsperandoFicha.has(chatId)) continue
    let ultimoCliente = 0
    for (let i = log.length - 1; i >= 0; i--) {
      const e = log[i]
      if (e.chatId === chatId && e.direction === 'in') {
        ultimoCliente = e.timestamp
        break
      }
    }
    if (agora - Math.max(p.desde, ultimoCliente) < PENDENCIAS_ESPERA_MS) continue
    const itens = tirarPendencias(chatId)
    if (!itens.length) continue
    const orc = pendingOrder.get(chatId) ?? valorDaConversa(chatId)
    const pedidoTxt = orc ? `${orc.produto ?? 'orçamento'} · ${brl(orc.valor)}` : 'sem valor fechado'
    void avisarEquipe(chatId, p.pushName, `📋 Orçamento em aberto: ${pedidoTxt} | pendente: ${itens.join('; ')}`, 'pendencias')
  }
  for (const [chatId, e] of [...pedidoEsperandoFicha]) {
    if (agora < e.ate) continue
    pedidoEsperandoFicha.delete(chatId)
    salvarEspera()
    console.log(`aviso-equipe: ficha de cadastro não veio em ${ESPERA_FICHA_MS / 60000} min — pedido vai sem ela (chatId=${chatId})`)
    void avisarEquipe(chatId, e.pushName, e.motivo, 'pedido-fechado')
  }
}

function agendarLembreteEquipe(chatId: string, tipo: 'pedido' | 'atendimento'): void {
  if (LEMBRETE_EQUIPE_MS <= 0) return
  if (EQUIPE_WHATSAPP && mesmoNumeroBR(splitChat(chatId).to, EQUIPE_WHATSAPP)) return
  const anterior = lembretesEquipe.get(chatId)
  if (anterior) clearTimeout(anterior)
  const desde = Date.now()
  const timer = setTimeout(() => {
    lembretesEquipe.delete(chatId)
    void enviarLembreteEquipe(chatId, tipo, desde)
  }, LEMBRETE_EQUIPE_MS)
  timer.unref?.()
  lembretesEquipe.set(chatId, timer)
}

async function enviarLembreteEquipe(chatId: string, tipo: 'pedido' | 'atendimento', desde: number): Promise<void> {
  const equipeRespondeu = log.some((e) => e.chatId === chatId && e.direction === 'out' && e.origem === 'eco' && e.timestamp >= desde)
  if (equipeRespondeu || sophiaPausada(chatId) || emSombra(chatId)) return
  // O cliente já recebeu o botão pro WhatsApp do atendente: "te respondem por
  // aqui" contradiria o que a Sophia acabou de dizer.
  if ((linkAtendenteEm.get(chatId) ?? 0) >= desde) return
  const nome = nomeDoCliente(chatId)
  const oi = nome ? `${nome}, ` : ''
  const texto = !horarioDeAtendimento()
    ? emRecesso()
      ? `${oi}estamos em férias coletivas e a equipe volta ${proximaAbertura()}. Já deixei tudo anotado e eles te respondem por aqui assim que voltarem.${plantaoRecesso(chatId)} 🙂`
      : `${oi}nossa equipe atende de segunda a sexta, das 8h30 às 18h30, e volta ${proximaAbertura()}. Já deixei tudo anotado e eles te respondem por aqui. 🙂`
    : tipo === 'pedido'
      ? `${oi}seu pedido já está com a equipe — eles te chamam por aqui pra combinar pagamento e arte. Qualquer dúvida, é só me falar. 🙂`
      : `${oi}ainda estou vendo isso com a equipe, já já te dou um retorno por aqui. Se quiser adiantar, pode me mandar a arte ou qualquer detalhe. 🙂`
  const r = await sendText(chatId, texto)
  if (r.ok) console.log(`lembrete-equipe: ${chatId} sem resposta da equipe em ${Math.round(LEMBRETE_EQUIPE_MS / 60000)} min — cliente avisado`)
  else console.error('lembrete-equipe: falhou:', r.data)
}
const modeloStatus = new Map<string, { status: string; motivo?: string; at: number; ate?: number }>()
const MODELO_RECHECK_MS = 10 * 60 * 1000

if (EQUIPE_WHATSAPP) console.log(`aviso-equipe: ativo para ${EQUIPE_WHATSAPP} (modelo "${EQUIPE_MODELO}")`)

async function graphWaba(
  waba: string,
  path: string,
  init?: { method: 'POST'; body: Record<string, unknown> },
): Promise<{ ok: boolean; status: number; data: unknown }> {
  try {
    const sep = path.includes('?') ? '&' : '?'
    const res = await fetch(`${GRAPH}/${waba}${path}${sep}appsecret_proof=${appsecretProof(ACCESS_TOKEN)}`, {
      method: init?.method ?? 'GET',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ACCESS_TOKEN}` },
      body: init ? JSON.stringify(init.body) : undefined,
      signal: AbortSignal.timeout(WA_TIMEOUT_MS),
    })
    const text = await res.text()
    let data: unknown = text
    try {
      data = text ? JSON.parse(text) : {}
    } catch {
      data = { error: 'resposta não-JSON da API', body: text.slice(0, 300) }
    }
    return { ok: res.ok, status: res.status, data }
  } catch (err) {
    return { ok: false, status: 503, data: { error: String(err) } }
  }
}

// Status of the alert template in a WABA ("APPROVED", "PENDING", "REJECTED"…),
// creating it when it does not exist yet. Cached, rechecked every few minutes
// while it is not approved.
interface ModeloAviso {
  nome: string
  texto: string
  exemplo: string[]
}
const MODELO_AVISO_V1: ModeloAviso = {
  nome: EQUIPE_MODELO,
  texto: EQUIPE_MODELO_TEXTO,
  exemplo: ['Maria Silva', '(31) 99999-0000', '1000 cartões de visita · R$ 198,00', 'https://wa.me/5531999990000'],
}
// 13/12: "quero que ela monte os relatórios mais organizados". A template
// parameter cannot hold a line break, so the old alert put the whole order in
// one line ("Pedido: ✅ PEDIDO FECHADO: … · R$ … | pendente: …"). This one has
// a line per part. Until Meta approves it, the old one keeps going out.
const MODELO_AVISO_V2: ModeloAviso = {
  nome: env('EQUIPE_MODELO_V2') || 'aviso_equipe_v2',
  texto:
    'Aviso da Sophia: {{1}}\n\n' +
    '👤 Cliente: {{2}}\n📞 Telefone: {{3}}\n\n' +
    '🧾 Pedido: {{4}}\n💳 Pagamento: {{5}}\n📌 Pendências: {{6}}\n\n' +
    'Responder ao cliente: {{7}}\n\n' +
    // A Meta recusa modelo que começa ou termina com variável (erro 2388299).
    'Aviso automático da Sophia.',
  exemplo: ['Pedido fechado ✅', 'Maria Silva', '(31) 99999-0000', '1000 cartões de visita · R$ 198,00', 'Pix', 'criação de arte', 'https://wa.me/5531999990000'],
}

// 14/12 (pedido do dono): aviso de cadastro organizado, uma linha por dado,
// com a temperatura do cliente. Etiqueta do WhatsApp Business não dá para pôr
// pela API, então a temperatura vai no próprio aviso. Até a Meta aprovar este
// modelo, o aviso de cadastro sai pelo modelo antigo, já com a temperatura.
const MODELO_AVISO_CADASTRO: ModeloAviso = {
  nome: env('EQUIPE_MODELO_CADASTRO') || 'aviso_cadastro',
  texto:
    'Ficha de cadastro recebida 📋\n\n' +
    'Temperatura: {{1}}\n\n' +
    '👤 Nome: {{2}}\n🏢 Empresa: {{3}}\n🪪 CPF/CNPJ: {{4}}\n📞 Telefone: {{5}}\n✉️ E-mail: {{6}}\n📍 Endereço: {{7}}\n\n' +
    '🧾 O que o cliente quer: {{8}}\n📝 Observações: {{9}}\n\n' +
    'Responder ao cliente: {{10}}\n\n' +
    'Aviso automático da Sophia para a equipe da Quick Gráfica.',
  exemplo: [
    '🔥 Quente: fechou o pedido',
    'Maria Silva',
    'Silva Doces',
    '12345678900',
    '(31) 99999-0000',
    'maria@exemplo.com',
    'Rua das Flores, 100, Centro, Belo Horizonte, CEP 30100000',
    '1000 cartões de visita · R$ 198,00',
    'Retira na loja',
    'https://wa.me/5531999990000',
  ],
}
// Último pedido fechado de cada conversa: o cadastro chega depois do fechamento,
// quando o orçamento em aberto já foi apagado.
const ultimoPedidoFechado = new Map<string, { texto: string; at: number }>()
// "Super urgente": quer fechar e precisa de um dia para o outro (pedido do dono).
const PRAZO_SUPER_URGENTE =
  /urgente|\bhoje\b|amanh[aã]|pra ontem|para ontem|um dia (pro|para o|pra o) outro|o quanto antes|com pressa|correria/i
function temperaturaDoCliente(chatId: string): string {
  const desde = Date.now() - NOVA_CONVERSA_GAP_MS
  const fechou = (recentlyClosed.get(chatId) ?? 0) >= desde
  const orcou = pendingOrder.has(chatId)
  const urgente = log.some(
    (e) =>
      e.chatId === chatId &&
      e.direction === 'in' &&
      e.timestamp >= desde &&
      !/^\[(atrasada|repetida)\]/.test(e.text) &&
      PRAZO_SUPER_URGENTE.test(e.text),
  )
  if ((fechou || orcou) && urgente) return '🚨 Super urgente: quer fechar e precisa pra já, responda rápido'
  if (fechou) return '🔥 Quente: fechou o pedido'
  if (orcou) return '🌤 Morno: pediu orçamento e ainda não fechou'
  return '❄️ Frio: mandou o cadastro sem orçamento na conversa'
}

async function statusModeloAviso(waba: string, forcar = false, def: ModeloAviso = MODELO_AVISO_V1): Promise<{ status: string; motivo?: string }> {
  if (!waba) return { status: 'SEM_WABA', motivo: 'conta do WhatsApp (WABA) ainda desconhecida' }
  const chaveCache = def === MODELO_AVISO_V1 ? waba : `${waba}|${def.nome}`
  const cache = modeloStatus.get(chaveCache)
  if (!forcar && cache && (cache.status === 'APPROVED' || (cache.ate ? Date.now() < cache.ate : Date.now() - cache.at < MODELO_RECHECK_MS))) return cache

  const guardar = (status: string, motivo?: string) => {
    modeloStatus.set(chaveCache, { status, motivo, at: Date.now() })
    return { status, motivo }
  }
  const lista = await graphWaba(waba, `/message_templates?name=${encodeURIComponent(def.nome)}&fields=name,status,language,rejected_reason`)
  if (!lista.ok) {
    console.error('aviso-equipe: não consegui consultar o modelo:', JSON.stringify(lista.data).slice(0, 400))
    return guardar('ERRO', 'falha ao consultar os modelos da conta')
  }
  const achado = ((lista.data as { data?: Array<{ name: string; status: string; language: string; rejected_reason?: string }> }).data ?? []).find(
    (t) => t.name === def.nome && t.language === 'pt_BR',
  )
  if (achado) return guardar(achado.status, achado.rejected_reason && achado.rejected_reason !== 'NONE' ? achado.rejected_reason : undefined)

  const criado = await graphWaba(waba, '/message_templates', {
    method: 'POST',
    body: {
      name: def.nome,
      language: 'pt_BR',
      category: 'UTILITY',
      components: [{ type: 'BODY', text: def.texto, example: { body_text: [def.exemplo] } }],
    },
  })
  if (!criado.ok) {
    console.error('aviso-equipe: Meta recusou criar o modelo:', JSON.stringify(criado.data).slice(0, 400))
    // 14/12: "tente em 4 semanas" — a recusa voltava a cada aviso. Recusa que
    // não é passageira só é tentada de novo no dia seguinte.
    const passageira = (criado.data as { error?: { is_transient?: boolean } })?.error?.is_transient !== false
    const r = guardar('ERRO', 'a Meta recusou criar o modelo (veja os logs)')
    if (!passageira) modeloStatus.set(chaveCache, { ...modeloStatus.get(chaveCache)!, ate: Date.now() + 24 * 60 * 60 * 1000 })
    return r
  }
  const status = (criado.data as { status?: string }).status ?? 'PENDING'
  console.log(`aviso-equipe: modelo "${def.nome}" criado na conta ${waba} — status ${status}`)
  return guardar(status)
}

// --- Ficha de cadastro (WhatsApp Flow), 14/12 ---
// Asked by the owner: at the end of the first closed order, a customer whose
// registration is missing or incomplete gets a native WhatsApp form (nome,
// empresa, CPF/CNPJ, telefone, e-mail, endereço, CEP). The relay creates and
// publishes the Flow in the WhatsApp account itself, like the team template.
// The form is static (no endpoint): the answers come back in the webhook as
// an nfm_reply. No model call anywhere in this path.
// v2 (14/12): a published Flow can't be edited, so the new fields came with
// a new name. v1 stays in the account, unused.
const FICHA_FLOW_NOME = 'quick_ficha_cadastro_v2'
const FICHA_REENVIO_MS = 30 * 24 * 60 * 60 * 1000
const FICHA_FLOW_JSON = {
  version: '6.0',
  screens: [
    {
      id: 'CADASTRO',
      title: 'Ficha de cadastro',
      terminal: true,
      success: true,
      data: {
        nome: { type: 'string', __example__: 'Maria Souza' },
        telefone: { type: 'string', __example__: '31999990000' },
      },
      layout: {
        type: 'SingleColumnLayout',
        children: [
          { type: 'TextBody', text: 'Preencha seus dados pra agilizar seus pedidos com a Quick Gráfica.' },
          { type: 'TextInput', name: 'nome', label: 'Nome completo', 'input-type': 'text', required: true, 'init-value': '${data.nome}' },
          { type: 'TextInput', name: 'empresa', label: 'Empresa (se tiver)', 'input-type': 'text', required: false },
          { type: 'TextInput', name: 'documento', label: 'CPF ou CNPJ', 'input-type': 'text', required: true, 'helper-text': 'Só os números' },
          { type: 'TextInput', name: 'telefone', label: 'Telefone', 'input-type': 'phone', required: true, 'init-value': '${data.telefone}' },
          { type: 'TextInput', name: 'email', label: 'E-mail', 'input-type': 'email', required: true },
          { type: 'TextInput', name: 'rua', label: 'Rua', 'input-type': 'text', required: true },
          { type: 'TextInput', name: 'numero', label: 'Número', 'input-type': 'text', required: true, 'helper-text': 'Com o complemento, se tiver' },
          { type: 'TextInput', name: 'bairro', label: 'Bairro', 'input-type': 'text', required: true },
          { type: 'TextInput', name: 'cidade', label: 'Cidade', 'input-type': 'text', required: true },
          { type: 'TextInput', name: 'cep', label: 'CEP', 'input-type': 'text', required: true, 'helper-text': 'Só os números' },
          { type: 'TextArea', name: 'observacoes', label: 'Observações', required: false, 'helper-text': 'Opcional' },
          {
            type: 'Footer',
            label: 'Enviar ficha',
            'on-click-action': {
              name: 'complete',
              payload: {
                nome: '${form.nome}',
                empresa: '${form.empresa}',
                documento: '${form.documento}',
                telefone: '${form.telefone}',
                email: '${form.email}',
                rua: '${form.rua}',
                numero: '${form.numero}',
                bairro: '${form.bairro}',
                cidade: '${form.cidade}',
                cep: '${form.cep}',
                observacoes: '${form.observacoes}',
              },
            },
          },
        ],
      },
    },
  ],
}
// 24/12 (#957ae6, 4442): o id do fluxo era guardado um só pra todas as contas.
// Depois de um reinício em que a primeira ficha saiu pelo 0011, o 4442 mandou
// o fluxo da outra conta e a Meta recusou (131009). Agora é um por conta, como
// na ficha da arte.
const fichaCadastroPorConta = new Map<string, { id: string; status: string; at: number }>()

async function garantirFichaCadastro(waba: string): Promise<{ id: string; status: string } | undefined> {
  const salvo = fichaCadastroPorConta.get(waba)
  if (salvo && (salvo.status === 'PUBLISHED' || Date.now() - salvo.at < 10 * 60 * 1000)) return salvo.id ? salvo : undefined
  let fichaFlow: { id: string; status: string; at: number }
  const lista = await graphWaba(waba, '/flows?fields=id,name,status')
  if (!lista.ok) {
    console.error('ficha: não consegui consultar os fluxos da conta:', JSON.stringify(lista.data).slice(0, 400))
    return undefined
  }
  const achado = ((lista.data as { data?: Array<{ id: string; name: string; status: string }> }).data ?? []).find((f) => f.name === FICHA_FLOW_NOME)
  if (achado) {
    if (achado.status === 'DRAFT') {
      const pub = await graphWaba(achado.id, '/publish', { method: 'POST', body: {} })
      if (pub.ok) achado.status = 'PUBLISHED'
      else console.error('ficha: Meta recusou publicar a ficha:', JSON.stringify(pub.data).slice(0, 400))
    }
    fichaFlow = { id: achado.id, status: achado.status, at: Date.now() }
    fichaCadastroPorConta.set(waba, fichaFlow)
    console.log(`ficha: fluxo "${FICHA_FLOW_NOME}" na conta ${waba} — status ${achado.status}`)
    return fichaFlow
  }
  const criado = await graphWaba(waba, '/flows', {
    method: 'POST',
    body: { name: FICHA_FLOW_NOME, categories: ['SIGN_UP'], flow_json: JSON.stringify(FICHA_FLOW_JSON), publish: true },
  })
  if (!criado.ok) {
    console.error('ficha: Meta recusou criar a ficha:', JSON.stringify(criado.data).slice(0, 600))
    fichaCadastroPorConta.set(waba, { id: '', status: 'ERRO', at: Date.now() })
    return undefined
  }
  const d = criado.data as { id?: string; validation_errors?: unknown[] }
  if (d.validation_errors?.length) console.error('ficha: avisos da Meta ao criar:', JSON.stringify(d.validation_errors).slice(0, 600))
  fichaFlow = { id: d.id ?? '', status: d.validation_errors?.length ? 'DRAFT' : 'PUBLISHED', at: Date.now() }
  fichaCadastroPorConta.set(waba, fichaFlow)
  console.log(`ficha: fluxo "${FICHA_FLOW_NOME}" criado na conta ${waba} — ${fichaFlow.status}`)
  return fichaFlow
}

// After an order closes: send the form once (again only after 30 days) to a
// customer whose registration is missing or incomplete.
function fichaPendente(chatId: string): boolean {
  const cliente = clientes[chatId]
  if (!cliente || fichaCompleta(cliente.ficha)) return false
  return !(cliente.fichaEnviadaEm && (cliente.fichaEnviadaV ?? 'quick_ficha_cadastro_v1') === FICHA_FLOW_NOME && Date.now() - cliente.fichaEnviadaEm < FICHA_REENVIO_MS)
}

// 15/12 (pedido do dono): a ficha vai sempre que o cliente escolhe motoboy ou
// Correios (a equipe precisa do endereço pra orçar a entrega e o prazo) e
// sempre que ele fecha o pedido, mesmo com cadastro. Uma vez por conversa.
function fichaNestaConversa(chatId: string): boolean {
  const enviada = clientes[chatId]?.fichaEnviadaEm
  return !!enviada && Date.now() - enviada < NOVA_CONVERSA_GAP_MS
}
// Sent in this conversation and not filled in yet.
function fichaAguardando(chatId: string): boolean {
  const c = clientes[chatId]
  return fichaNestaConversa(chatId) && !(c?.ficha && c.ficha.em >= (c.fichaEnviadaEm ?? 0))
}

type ModoFicha = 'auto' | 'pedido' | 'entrega' | 'fechamento'

async function talvezEnviarFicha(chatId: string, modoOuPedido: ModoFicha | boolean = 'auto'): Promise<boolean> {
  const modo: ModoFicha = modoOuPedido === true ? 'pedido' : modoOuPedido === false ? 'auto' : modoOuPedido
  const aPedido = modo !== 'auto'
  const cliente = clientes[chatId] ?? (aPedido ? tocarCliente(chatId) : undefined)
  if (!cliente || (modo === 'auto' && !fichaPendente(chatId))) return false
  if ((modo === 'entrega' || modo === 'fechamento') && fichaNestaConversa(chatId)) return false
  const waba = wabaPorNumero.get(splitChat(chatId).phoneId) || WABA_ID
  const flow = waba ? await garantirFichaCadastro(waba) : undefined
  if (!flow?.id || flow.status !== 'PUBLISHED') {
    console.error(`ficha: não enviada (fluxo ${flow?.status ?? 'indisponível'}) chatId=${chatId}`)
    return false
  }
  const texto = modo === 'entrega'
    ? 'Pra calcular a entrega e o prazo, a gente precisa do seu endereço. Preenche a ficha abaixo, é rapidinho 🙂'
    : modo === 'fechamento'
    ? 'Pra finalizar o pedido, preenche a ficha abaixo com os seus dados, é rapidinho 🙂'
    : aPedido
    ? fichaCompleta(cliente.ficha)
      ? 'Seu cadastro já está completo com a gente 🙂 Se quiser atualizar algum dado, é só preencher a ficha abaixo.'
      : 'Claro! Segue a ficha de cadastro, é rapidinho 🙂'
    : cliente.ficha
      ? 'Pra agilizar os próximos pedidos, falta completar alguns dados do seu cadastro. É rapidinho 🙂'
      : 'Vi que você ainda não tem cadastro com a gente. Segue a ficha pra agilizar o processo 🙂'
  const msgBody: Record<string, unknown> = {
    messaging_product: 'whatsapp',
    to: chatId,
    type: 'interactive',
    interactive: {
      type: 'flow',
      body: { text: texto },
      action: {
        name: 'flow',
        parameters: {
          flow_message_version: '3',
          flow_id: flow.id,
          flow_token: `cadastro|${Date.now()}`,
          flow_cta: 'Preencher ficha',
          flow_action: 'navigate',
          flow_action_payload: {
            screen: 'CADASTRO',
            data: { nome: cliente.ficha?.nome || cliente.nome || '', telefone: cliente.ficha?.telefone || splitChat(chatId).to },
          },
        },
      },
    },
  }
  const r = await waApi('/messages', msgBody)
  if (r.ok) {
    cliente.fichaEnviadaEm = Date.now()
    cliente.fichaEnviadaV = FICHA_FLOW_NOME
    saveClientes()
    // 15/12 12h36: sem o id, o eco desta mensagem parecia a equipe respondendo
    // pelo app e pausou a Sophia logo antes do cliente escolher o pagamento.
    const wamid = (r.data as { messages?: Array<{ id: string }> }).messages?.[0]?.id
    logMessage({ direction: 'out', chatId, text: `${texto}\n[Preencher ficha]`, timestamp: Date.now(), wamid })
    console.log(`ficha: enviada (chatId=${chatId})`)
    return true
  }
  console.error('ficha: Meta recusou enviar a ficha:', JSON.stringify(r.data).slice(0, 400))
  // Fluxo que a Meta não aceita mais: na próxima, procura de novo nesta conta.
  if (/131009|flow_id/.test(JSON.stringify(r.data))) fichaCadastroPorConta.delete(waba)
  return false
}

async function receberFicha(chatId: string, responseJson: string | undefined, replyTo?: string, pushName?: string): Promise<void> {
  const esperavaPedido = pedidoEsperandoFicha.has(chatId)
  await receberFichaInterno(chatId, responseJson, replyTo, pushName)
  if (!esperavaPedido) await freteDepoisDaFicha(chatId, pushName)
}

// 21/12: the customer chose Correios, the form came back with the CEP and the
// order is still open — Sophia quotes the freight now and goes on to the
// summary, instead of leaving the delivery "sob consulta".
async function freteDepoisDaFicha(chatId: string, pushName?: string): Promise<void> {
  if (await motoboyDepoisDaFicha(chatId, pushName)) return
  const correios = escolheuCorreios.get(chatId)
  if (!FRENET_TOKEN || !correios || Date.now() - correios > NOVA_CONVERSA_GAP_MS) return
  // Closed after choosing Correios: the freight already went to the team in
  // the order alert, as before.
  if ((recentlyClosed.get(chatId) ?? 0) > correios) return
  const cep = (clientes[chatId]?.ficha?.cep ?? '').replace(/\D/g, '')
  if (cep.length !== 8) return
  escolheuCorreios.delete(chatId)
  const cotado = freteCotado.get(chatId)
  if (cotado && cotado.cep === cep && cotado.at > correios) return
  const nota = `[sistema: o cliente preencheu a ficha; CEP de entrega ${cep.slice(0, 5)}-${cep.slice(5)}. Calcule o frete com calcular_frete e siga o pedido.]`
  const seq = logMessage({ direction: 'in', chatId, text: '📦 Ficha recebida — calcular o frete', timestamp: Date.now() })
  console.log(`frete: ficha com CEP depois de Correios — calculando (chatId=${chatId})`)
  await handleWithAI(chatId, '', nota, seq, pushName)
}

// 21/12: the same for Motoboy/Uber — the form came back with the address and
// the order is still open, so Sophia quotes the ride now.
async function motoboyDepoisDaFicha(chatId: string, pushName?: string): Promise<boolean> {
  const quando = escolheuMotoboy.get(chatId)
  if (!UBER_ATIVO || !quando || Date.now() - quando > NOVA_CONVERSA_GAP_MS) return false
  if ((recentlyClosed.get(chatId) ?? 0) > quando) return false
  const ficha = clientes[chatId]?.ficha
  const cep = (ficha?.cep ?? '').replace(/\D/g, '')
  if (cep.length !== 8 || !(ficha?.rua || ficha?.endereco)) return false
  escolheuMotoboy.delete(chatId)
  const cotado = motoboyCotado.get(chatId)
  if (cotado && cotado.cep === cep && cotado.at > quando) return true
  const nota = `[sistema: o cliente preencheu a ficha; endereço de entrega ${ficha?.endereco}, CEP ${cep.slice(0, 5)}-${cep.slice(5)}. Calcule o motoboy com calcular_motoboy (sem campos) e siga o pedido.]`
  const seq = logMessage({ direction: 'in', chatId, text: '🛵 Ficha recebida — calcular o motoboy', timestamp: Date.now() })
  console.log(`uber: ficha com endereço depois de Motoboy/Uber — calculando (chatId=${chatId})`)
  await handleWithAI(chatId, '', nota, seq, pushName)
  return true
}

async function receberFichaInterno(chatId: string, responseJson: string | undefined, replyTo?: string, pushName?: string): Promise<void> {
  let dados: Record<string, unknown> = {}
  try {
    dados = JSON.parse(responseJson ?? '{}') as Record<string, unknown>
  } catch {
    console.error(`ficha: resposta ilegível (chatId=${chatId})`)
  }
  const ficha = lerFicha({ ...dados, em: Date.now() })
  const cliente = clientes[chatId] ?? tocarCliente(chatId, pushName)
  if (!ficha) {
    await sendText(chatId, 'Não consegui ler a sua ficha 😕 Pode me mandar os dados por aqui mesmo?', replyTo)
    return
  }
  cliente.ficha = ficha
  if (ficha.nome) cliente.nome = ficha.nome
  saveClientes()
  console.log(`ficha: recebida — ${fichaCompleta(ficha) ? 'completa' : 'incompleta'} (chatId=${chatId})`)
  if (semResumo(chatId)) {
    // A resposta do formulário não aparece legível no app da equipe: os dados
    // vão escritos na conversa, que é onde a equipe lê neste número.
    const linhas = [
      `Nome: ${ficha.nome}`,
      ficha.empresa ? `Empresa: ${ficha.empresa}` : '',
      ficha.documento ? `CPF/CNPJ: ${ficha.documento}` : '',
      ficha.telefone ? `Telefone: ${ficha.telefone}` : '',
      ficha.email ? `E-mail: ${ficha.email}` : '',
      ficha.endereco ? `Endereço: ${ficha.endereco}${ficha.cep ? `, CEP ${ficha.cep}` : ''}` : '',
      ficha.observacoes ? `Obs.: ${ficha.observacoes}` : '',
    ].filter(Boolean)
    await sendText(chatId, `Recebi sua ficha, obrigada! 🙂 Confere se está tudo certo:\n\n${linhas.join('\n')}`, replyTo)
  } else await sendText(chatId, 'Recebi sua ficha, obrigada! 🙂 Seu cadastro já está com a nossa equipe.', replyTo)
  const temperatura = temperaturaDoCliente(chatId)
  console.log(`ficha: temperatura — ${temperatura.split(':')[0]} (chatId=${chatId})`)
  const esperando = pedidoEsperandoFicha.get(chatId)
  if (esperando) {
    pedidoEsperandoFicha.delete(chatId)
    salvarEspera()
    avisoPedidoEnviado.set(chatId, esperando.motivo)
    const doPedido = esperando.motivo.replace(/^✅\s*PEDIDO FECHADO:?\s*/i, '')
    if (await avisarCadastro(chatId, ficha, temperatura, `Pedido fechado: ${doPedido}`)) {
      agendarLembreteEquipe(chatId, 'pedido')
      await enviarLinkAposAviso(chatId, 'pedido', pushName)
      return
    }
    const cadastro = [`cadastro: ${ficha.nome}`, ficha.empresa, ficha.documento, ficha.email, `${ficha.endereco} CEP ${ficha.cep}`].filter(Boolean).join(', ')
    const motivo = esperando.motivo.includes(' | pendente: ') ? `${esperando.motivo}; ${cadastro}` : `${esperando.motivo} | pendente: ${cadastro}`
    void avisarEquipe(chatId, pushName, motivo, 'pedido-fechado')
    return
  }
  if (await avisarCadastro(chatId, ficha, temperatura)) return
  const partes = [
    `📋 FICHA DE CADASTRO: ${ficha.nome}`,
    temperatura,
    ficha.empresa ? `empresa ${ficha.empresa}` : '',
    `CPF/CNPJ ${ficha.documento}`,
    `tel ${ficha.telefone}`,
    `e-mail ${ficha.email}`,
    `${ficha.endereco}, CEP ${ficha.cep}`,
    ficha.observacoes ? `obs: ${ficha.observacoes}` : '',
  ].filter(Boolean)
  void avisarEquipe(chatId, pushName, partes.join(' · '), 'cadastro')
}

// Sends the registration notice through its own template, a line per field.
// Returns false while the template is not approved, so the caller falls back
// to the old one-line notice.
async function avisarCadastro(chatId: string, ficha: NonNullable<ReturnType<typeof lerFicha>>, temperatura: string, pedidoFechado?: string): Promise<boolean> {
  if (!EQUIPE_WHATSAPP) return true
  // 23/12: no número sem resumo, o aviso vai pelo caminho comum (avisarEquipe), que manda ao número da equipe.
  if (semResumo(chatId)) return false
  const { to, phoneId } = splitChat(chatId)
  const waba = wabaPorNumero.get(phoneId) || WABA_ID
  const st = await statusModeloAviso(waba, false, MODELO_AVISO_CADASTRO)
  if (st.status !== 'APPROVED') {
    console.log(`aviso-cadastro: modelo "${MODELO_AVISO_CADASTRO.nome}" ainda não aprovado (${st.status}) — vai pelo aviso antigo`)
    return false
  }
  const fechado = ultimoPedidoFechado.get(chatId)
  const aberto = pendingOrder.get(chatId)
  const quer = pedidoFechado
    ? pedidoFechado
    : fechado && Date.now() - fechado.at < NOVA_CONVERSA_GAP_MS
      ? `Pedido fechado: ${fechado.texto}`
      : aberto
        ? `Orçamento: ${aberto.produto ?? 'orçamento'} · ${brl(aberto.valor)}`
        : 'sem orçamento na conversa'
  const textoCadastro =
    `🔔 *${pedidoFechado ? 'Pedido fechado ✅ com cadastro' : 'Ficha de cadastro recebida 📋'}*\n\n🌡️ ${temperatura}\n\n👤 Nome: ${ficha.nome}\n🏢 Empresa: ${ficha.empresa || '-'}\n🪪 CPF/CNPJ: ${ficha.documento}\n📞 Telefone: ${ficha.telefone}\n✉️ E-mail: ${ficha.email}\n📍 Endereço: ${ficha.endereco}, CEP ${ficha.cep}\n\n🧾 ${quer}\n📝 Observações: ${ficha.observacoes || '-'}\n\nResponder: https://wa.me/${to}`
  if (await avisoEmTexto(phoneId, chatKey(EQUIPE_WHATSAPP, phoneId), textoCadastro)) {
    console.log(`aviso-cadastro: avisado ${EQUIPE_WHATSAPP} sobre ${chatId} (texto, janela aberta)`)
    return true
  }
  const valores = [
    temperatura,
    ficha.nome,
    ficha.empresa || '-',
    ficha.documento,
    ficha.telefone,
    ficha.email,
    `${ficha.endereco}, CEP ${ficha.cep}`,
    quer,
    ficha.observacoes || '-',
    `https://wa.me/${to}`,
  ].map(paramModelo)
  const r = await waApi('/messages', {
    messaging_product: 'whatsapp',
    to: chatKey(EQUIPE_WHATSAPP, phoneId),
    type: 'template',
    template: {
      name: MODELO_AVISO_CADASTRO.nome,
      language: { code: 'pt_BR' },
      components: [{ type: 'body', parameters: valores.map((text) => ({ type: 'text', text })) }],
    },
  })
  if (r.ok) {
    console.log(`aviso-cadastro: avisado ${EQUIPE_WHATSAPP} sobre ${chatId}`)
    guardarAvisoEmModelo(phoneId, textoCadastro, chatId)
    return true
  }
  console.error('aviso-cadastro: modelo recusado, indo pelo aviso antigo:', JSON.stringify(r.data).slice(0, 300))
  return false
}

// --- Ficha da arte (14/12) ---
// Asked by the owner: when the customer has no art, a form with what the
// designer needs (details, business, colours, and whether there is a
// reference, photos or a logo). The images themselves are asked for in the
// chat right after, since a picture inside a form is much harder to receive.
// Off until the owner says yes to publishing the form on Meta.
const FICHA_ARTE_ATIVA = true
const FICHA_ARTE_NOME = 'quick_ficha_arte_v1'
const simNao = (sim: string, nao: string) => [
  { id: 'sim', title: sim },
  { id: 'nao', title: nao },
]
const FICHA_ARTE_JSON = {
  version: '6.0',
  screens: [
    {
      id: 'ARTE',
      title: 'Ficha da sua arte',
      terminal: true,
      success: true,
      layout: {
        type: 'SingleColumnLayout',
        children: [
          { type: 'TextBody', text: 'Conta pra gente como você quer a sua arte. As imagens você manda logo depois, aqui na conversa.' },
          { type: 'TextSubheading', text: 'Descreva aqui detalhes sobre a criação da sua arte' },
          { type: 'TextArea', name: 'descricao', label: 'Detalhes da arte', required: true },
          { type: 'TextSubheading', text: 'Qual o ramo da empresa ou atividade pessoal?' },
          { type: 'TextInput', name: 'ramo', label: 'Ramo ou atividade', 'input-type': 'text', required: true },
          { type: 'TextSubheading', text: 'Quais são as suas cores de preferência?' },
          { type: 'TextInput', name: 'cores', label: 'Cores', 'input-type': 'text', required: false },
          { type: 'TextSubheading', text: 'Existe alguma referência ou imagem que possa ajudar?' },
          { type: 'RadioButtonsGroup', name: 'referencia', label: 'Referência', required: true, 'data-source': simNao('Sim, vou enviar', 'Não tenho') },
          { type: 'TextSubheading', text: 'Sua arte tem fotos ou imagens que você possa nos enviar?' },
          { type: 'RadioButtonsGroup', name: 'fotos', label: 'Fotos ou imagens', required: true, 'data-source': simNao('Sim, vou enviar', 'Não tem') },
          { type: 'TextSubheading', text: 'Sua arte tem logotipo?' },
          { type: 'RadioButtonsGroup', name: 'logotipo', label: 'Logotipo', required: true, 'data-source': simNao('Sim, vou enviar', 'Não tenho') },
          {
            type: 'Footer',
            label: 'Enviar ficha',
            'on-click-action': {
              name: 'complete',
              payload: {
                descricao: '${form.descricao}',
                ramo: '${form.ramo}',
                cores: '${form.cores}',
                referencia: '${form.referencia}',
                fotos: '${form.fotos}',
                logotipo: '${form.logotipo}',
              },
            },
          },
        ],
      },
    },
  ],
}
const fichaArtePorConta = new Map<string, { id: string; status: string; at: number }>()
const fichaArteEnviada = new Map<string, number>()

async function garantirFichaArte(waba: string): Promise<{ id: string; status: string } | undefined> {
  const salvo = fichaArtePorConta.get(waba)
  if (salvo && (salvo.status === 'PUBLISHED' || Date.now() - salvo.at < 10 * 60 * 1000)) return salvo.id ? salvo : undefined
  const lista = await graphWaba(waba, '/flows?fields=id,name,status')
  if (!lista.ok) {
    console.error('ficha-arte: não consegui consultar os fluxos da conta:', JSON.stringify(lista.data).slice(0, 400))
    return undefined
  }
  const achado = ((lista.data as { data?: Array<{ id: string; name: string; status: string }> }).data ?? []).find((f) => f.name === FICHA_ARTE_NOME)
  if (achado) {
    if (achado.status === 'DRAFT') {
      const pub = await graphWaba(achado.id, '/publish', { method: 'POST', body: {} })
      if (pub.ok) achado.status = 'PUBLISHED'
      else console.error('ficha-arte: Meta recusou publicar a ficha:', JSON.stringify(pub.data).slice(0, 400))
    }
    const f = { id: achado.id, status: achado.status, at: Date.now() }
    fichaArtePorConta.set(waba, f)
    console.log(`ficha-arte: fluxo "${FICHA_ARTE_NOME}" na conta ${waba} — ${f.status}`)
    return f
  }
  const criado = await graphWaba(waba, '/flows', {
    method: 'POST',
    body: { name: FICHA_ARTE_NOME, categories: ['OTHER'], flow_json: JSON.stringify(FICHA_ARTE_JSON), publish: true },
  })
  if (!criado.ok) {
    console.error('ficha-arte: Meta recusou criar a ficha:', JSON.stringify(criado.data).slice(0, 600))
    fichaArtePorConta.set(waba, { id: '', status: 'ERRO', at: Date.now() })
    return undefined
  }
  const d = criado.data as { id?: string; validation_errors?: unknown[] }
  if (d.validation_errors?.length) console.error('ficha-arte: avisos da Meta ao criar:', JSON.stringify(d.validation_errors).slice(0, 600))
  const f = { id: d.id ?? '', status: d.validation_errors?.length ? 'DRAFT' : 'PUBLISHED', at: Date.now() }
  fichaArtePorConta.set(waba, f)
  console.log(`ficha-arte: fluxo "${FICHA_ARTE_NOME}" criado na conta ${waba} — ${f.status}`)
  return f
}

// Sent once per conversation, right after the customer says there is no art.
async function enviarFichaArte(chatId: string): Promise<boolean> {
  if (!FICHA_ARTE_ATIVA) return false
  if (Date.now() - (fichaArteEnviada.get(chatId) ?? 0) < NOVA_CONVERSA_GAP_MS) return false
  const waba = wabaPorNumero.get(splitChat(chatId).phoneId) || WABA_ID
  const flow = waba ? await garantirFichaArte(waba) : undefined
  if (!flow?.id || flow.status !== 'PUBLISHED') {
    console.error(`ficha-arte: não enviada (fluxo ${flow?.status ?? 'indisponível'}) chatId=${chatId}`)
    return false
  }
  const texto = 'Sem problema, a nossa equipe cria a arte pra você! 🎨 Preencha esta ficha rapidinho pra gente saber como você quer:'
  const r = await waApi('/messages', {
    messaging_product: 'whatsapp',
    to: chatId,
    type: 'interactive',
    interactive: {
      type: 'flow',
      body: { text: texto },
      action: {
        name: 'flow',
        parameters: {
          flow_message_version: '3',
          flow_id: flow.id,
          flow_token: `arte|${Date.now()}`,
          flow_cta: 'Preencher ficha',
          flow_action: 'navigate',
          flow_action_payload: { screen: 'ARTE' },
        },
      },
    },
  })
  if (!r.ok) {
    console.error('ficha-arte: Meta recusou enviar a ficha:', JSON.stringify(r.data).slice(0, 400))
    return false
  }
  fichaArteEnviada.set(chatId, Date.now())
  const wamid = (r.data as { messages?: Array<{ id: string }> }).messages?.[0]?.id
  logMessage({ direction: 'out', chatId, text: `${texto}\n[Preencher ficha da arte]`, timestamp: Date.now(), wamid })
  console.log(`ficha-arte: enviada (chatId=${chatId})`)
  return true
}

async function receberFichaArte(chatId: string, responseJson: string | undefined, replyTo?: string, pushName?: string): Promise<void> {
  let d: Record<string, unknown> = {}
  try {
    d = JSON.parse(responseJson ?? '{}') as Record<string, unknown>
  } catch {
    console.error(`ficha-arte: resposta ilegível (chatId=${chatId})`)
  }
  const txt = (k: string): string => (typeof d[k] === 'string' ? (d[k] as string).replace(/\s+/g, ' ').trim().slice(0, 400) : '')
  const sim = (k: string): boolean => txt(k) === 'sim'
  const enviar = [sim('referencia') && 'a referência', sim('fotos') && 'as fotos', sim('logotipo') && 'o logotipo'].filter(Boolean) as string[]
  console.log(`ficha-arte: recebida (chatId=${chatId})`)
  const lista = enviar.length > 1 ? `${enviar.slice(0, -1).join(', ')} e ${enviar[enviar.length - 1]}` : enviar[0]
  await sendText(
    chatId,
    lista ? `Recebi a ficha da sua arte, obrigada! 🙂 Agora pode me mandar aqui ${lista}.` : 'Recebi a ficha da sua arte, obrigada! 🙂 A equipe já está com tudo.',
    replyTo,
  )
  const partes = [
    '🎨 BRIEFING DE ARTE',
    txt('descricao') && `detalhes: ${txt('descricao')}`,
    txt('ramo') && `ramo: ${txt('ramo')}`,
    txt('cores') && `cores: ${txt('cores')}`,
    `referência: ${sim('referencia') ? 'vai enviar' : 'não tem'}`,
    `fotos: ${sim('fotos') ? 'vai enviar' : 'não tem'}`,
    `logotipo: ${sim('logotipo') ? 'vai enviar' : 'não tem'}`,
  ].filter(Boolean)
  // 14/12: vai junto no aviso do pedido, não num aviso à parte.
  anotarPendencia(chatId, partes.slice(1).join(', ').replace(/^detalhes: /, 'arte: '), pushName, 160)
}

// A template parameter cannot carry line breaks, tabs or long runs of spaces.
function paramModelo(s: string): string {
  return s.replace(/[\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim().slice(0, 200) || '-'
}

function telefoneLegivel(numero: string): string {
  const m = numero.match(/^55(\d{2})(\d{4,5})(\d{4})$/)
  return m ? `(${m[1]}) ${m[2]}-${m[3]}` : `+${numero}`
}

// `motivo` comes from the assistant's chamar_equipe (a typed request, or a
// promise that "a equipe confirma"); the button sends none. A request for a
// different sector is a new alert, the same one inside 30 minutes is not.
// 15/12 (pedido do dono): o relatório continua indo pro 0011, e logo depois o
// cliente recebe o agradecimento com o botão que abre o WhatsApp do atendente,
// já com uma mensagem pronta dizendo que a Sophia passou o pedido. Assim o
// atendente acha o relatório pelo número de quem chamou. Uma vez por conversa.
async function avisarEquipe(
  chatId: string,
  pushName?: string,
  motivo?: string,
  setor?: string,
  opcoes: { semLink?: boolean } = {},
): Promise<void> {
  // 15/12: o que ficou anotado na conversa vai junto quando o cliente pede o
  // atendente, num relatório só (o pedido fechado já junta por conta própria).
  if (setor !== 'pendencias' && setor !== 'cadastro' && setor !== 'atualizacao' && setor !== 'pedido-fechado' && motivo !== 'Teste do aviso') {
    const pend = tirarPendencias(chatId)
    if (pend.length) motivo = `${motivo ?? 'Cliente pediu atendimento'} | pendente: ${pend.join('; ')}`
  }
  const foi = await enviarAvisoEquipe(chatId, pushName, motivo, setor)
  if (!foi || opcoes.semLink || motivo === 'Teste do aviso') return
  // Orçamento em aberto: o cliente não fechou. Ficha sem pedido: a venda ainda
  // está acontecendo. Atualização: o cliente já recebeu o botão no fechamento.
  if (setor === 'pendencias' || setor === 'cadastro' || setor === 'atualizacao') return
  await enviarLinkAposAviso(chatId, setor === 'pedido-fechado' ? 'pedido' : setor === 'acompanhar' ? 'acompanhar' : 'atendimento', pushName)
}
async function enviarAvisoEquipe(chatId: string, pushName?: string, motivo?: string, setor?: string): Promise<boolean> {
  if (!EQUIPE_WHATSAPP) return false
  // 01/01: a conversa do próprio número da equipe virou "Quick Atende 2" num aviso.
  if (mesmoNumeroBR(splitChat(chatId).to, EQUIPE_WHATSAPP)) return false
  // 28/11 13:49: a second order closed 3 minutes after the first one and its
  // alert was swallowed as "já avisado" — same chat, same sector. The subject
  // is part of the key now: the same request inside 30 minutes is still
  // skipped, a different one (another order, another value) goes out.
  const assunto = (motivo ?? '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/\s+/g, ' ').trim().slice(0, 80)
  const chaveAviso = [chatId, setor?.toLowerCase() ?? '', assunto].join('|')
  const antes = ultimoAviso.get(chaveAviso)
  if (antes && Date.now() - antes < AVISO_INTERVALO_MS) {
    console.log(`aviso-equipe: ${chatId} já avisado há pouco — não repeti`)
    return false
  }
  ultimoAviso.set(chaveAviso, Date.now())
  if (setor === 'pedido-fechado' && motivo) avisoPedidoEnviado.set(chatId, motivo)
  // A registration form needs no reply from the team, so no reminder.
  // 14/12: a proposta de um fornecedor recebeu "ainda estou vendo isso com a
  // equipe" 10 minutos depois. Lembrete só pra quem é cliente esperando.
  if (setor !== 'cadastro' && setor !== 'pendencias' && !/parceri|fornec|compras|comercial/i.test(`${setor ?? ''} ${motivo ?? ''}`))
    agendarLembreteEquipe(chatId, setor === 'pedido-fechado' ? 'pedido' : 'atendimento')
  if (semResumo(chatId)) {
    // 23/12 (pedido do dono): a conversa segue no app deste número, mas
    // aprovações, pedidos novos, dúvidas e acompanhamento também vão para o
    // número da equipe, saindo do outro número da Sophia (o 4442), por Direct Send.
    const de = [...NUMEROS_ATIVOS].find((n) => !NUMEROS_SEM_RESUMO.has(n))
    if (de && EQUIPE_WHATSAPP) {
      const { to } = splitChat(chatId)
      const partes = partesDoAviso(motivo, setor, pendingOrder.get(chatId))
      const nome = clientes[chatId]?.nome || pushName || 'não informado'
      const texto =
        `🔔 *${partes.titulo}*\n\n👤 Cliente: ${nome}\n📞 Telefone: ${telefoneLegivel(to)}\n\n🧾 Pedido: ${partes.pedido}\n💳 Pagamento: ${partes.pagamento}\n📌 Pendências: ${partes.pendencias}\n\n` +
        'Responda na própria conversa do cliente, pelo app do WhatsApp Business.'
      const r = await enviarDirectSend(chatKey(EQUIPE_WHATSAPP, de), texto, 'qg_aviso_equipe', `aviso à equipe · ${setor || 'atendimento'}`, false)
      if (r.ok) lembrarAvisoDoCliente(r.wamid, chatId)
      console.log(`aviso-equipe: ${chatId} — número sem resumo; ${r.ok ? `aviso enviado a ${EQUIPE_WHATSAPP}` : `aviso não foi (${r.motivo})`} (${setor || 'atendimento'})`)
    }
    return true
  }

  const { to, phoneId } = splitChat(chatId)
  const nome = clientes[chatId]?.nome || pushName || 'não informado'
  const pedido = pendingOrder.get(chatId)
  const params = [
    nome,
    telefoneLegivel(to),
    [motivo, pedido ? `${pedido.produto ?? 'orçamento'} · ${brl(pedido.valor)}` : motivo ? '' : 'sem orçamento fechado']
      .filter(Boolean)
      .join(' · '),
    `https://wa.me/${to}`,
  ].map(paramModelo)
  // Sent from the same number the customer is talking to.
  const destino = chatKey(EQUIPE_WHATSAPP, phoneId)

  const waba = wabaPorNumero.get(phoneId) || WABA_ID
  const partes = partesDoAviso(motivo, setor, pedido)
  const texto =
    `🔔 *${partes.titulo}*\n\n👤 Cliente: ${params[0]}\n📞 Telefone: ${params[1]}\n\n🧾 Pedido: ${partes.pedido}\n💳 Pagamento: ${partes.pagamento}\n📌 Pendências: ${partes.pendencias}\n\nResponder: ${params[3]}`
  if (await avisoEmTexto(phoneId, destino, texto, chatId)) {
    console.log(`aviso-equipe: avisado ${EQUIPE_WHATSAPP} sobre ${chatId} (texto, janela aberta)`)
    return true
  }
  const v2 = await statusModeloAviso(waba, false, MODELO_AVISO_V2)
  const enviarModelo = (nomeModelo: string, valores: string[]) =>
    waApi('/messages', {
      messaging_product: 'whatsapp',
      to: destino,
      type: 'template',
      template: {
        name: nomeModelo,
        language: { code: 'pt_BR' },
        components: [{ type: 'body', parameters: valores.map((text) => ({ type: 'text', text })) }],
      },
    })
  if (v2.status === 'APPROVED') {
    const r = await enviarModelo(
      MODELO_AVISO_V2.nome,
      [partes.titulo, params[0], params[1], partes.pedido, partes.pagamento, partes.pendencias, params[3]].map(paramModelo),
    )
    if (r.ok) {
      lembrarAvisoDoCliente(wamidDe(r.data), chatId)
      console.log(`aviso-equipe: avisado ${EQUIPE_WHATSAPP} sobre ${chatId} (modelo novo)`)
      guardarAvisoEmModelo(phoneId, texto, chatId)
      return true
    }
    console.error('aviso-equipe: modelo novo recusado, indo do antigo:', JSON.stringify(r.data).slice(0, 300))
  }
  const modelo = await statusModeloAviso(waba)
  if (modelo.status === 'APPROVED') {
    const r = await enviarModelo(EQUIPE_MODELO, params)
    if (r.ok) {
      lembrarAvisoDoCliente(wamidDe(r.data), chatId)
      console.log(`aviso-equipe: avisado ${EQUIPE_WHATSAPP} sobre ${chatId} (modelo)`)
      guardarAvisoEmModelo(phoneId, texto, chatId)
      return true
    }
  } else {
    console.log(`aviso-equipe: modelo "${EQUIPE_MODELO}" ainda não aprovado (${modelo.status}${modelo.motivo ? `: ${modelo.motivo}` : ''}) — tentando texto livre`)
  }

  const r = await sendText(destino, texto)
  if (r.ok) lembrarAvisoDoCliente(wamidDe(r.data), chatId)
  if (r.ok) console.log(`aviso-equipe: avisado ${EQUIPE_WHATSAPP} sobre ${chatId} (texto livre)`)
  else
    console.error(
      `aviso-equipe: NÃO entregue a ${EQUIPE_WHATSAPP} — sem modelo aprovado e a equipe não escreveu para este número nas últimas 24h`,
    )
  return r.ok
}

// Splits what the alert carries into the lines of the new template. The
// closed-order alert comes as "✅ PEDIDO FECHADO: <itens> · R$ X | pendente:
// pagamento: pix; criação de arte"; chamar_equipe as "[setor] motivo".
function partesDoAviso(
  motivo: string | undefined,
  setor: string | undefined,
  pedido: { valor: number; produto?: string } | undefined,
): { titulo: string; pedido: string; pagamento: string; pendencias: string } {
  let m = (motivo ?? '').trim()
  let pend: string[] = []
  const corte = m.indexOf(' | pendente: ')
  if (corte >= 0) {
    pend = m.slice(corte + 13).split(/;\s*/).filter(Boolean)
    m = m.slice(0, corte).trim()
  }
  const pg = pend.find((p) => /^pagamento:/i.test(p))
  pend = pend.filter((p) => p !== pg)
  const pagamento = pg ? pg.replace(/^pagamento:\s*/i, '') : '-'
  let titulo = 'Cliente pediu atendimento'
  if (/^✅\s*PEDIDO FECHADO/i.test(m)) {
    titulo = 'Pedido fechado ✅'
    m = m.replace(/^✅\s*PEDIDO FECHADO:?\s*/i, '').replace(/^\(valor na conversa\)$/i, 'valor na conversa')
  } else if (/^📋\s*Or[cç]amento em aberto/i.test(m)) {
    titulo = 'Orçamento em aberto (cliente não fechou) 📋'
    m = m.replace(/^📋\s*Or[cç]amento em aberto:?\s*/i, '')
  } else if (/^📋/.test(m)) {
    titulo = 'Ficha de cadastro recebida 📋'
    m = m.replace(/^📋\s*FICHA DE CADASTRO:?\s*/i, '')
  } else if (/^📦/.test(m)) {
    titulo = 'Cliente quer acompanhar um pedido 📦'
    m = m.replace(/^📦\s*(Acompanhar pedido:?)?\s*/i, '')
  } else if (/prazo urgente/i.test(m)) {
    titulo = 'Prazo urgente ⏰'
  } else if (/insatisfeito/i.test(m)) {
    titulo = 'Cliente insatisfeito ⚠️'
  } else if (setor) {
    titulo = `Atendimento: ${setor}`
  }
  m = m.replace(/^\[[^\]]+\]\s*/, '')
  const doOrcamento = pedido ? `${pedido.produto ?? 'orçamento'} · ${brl(pedido.valor)}` : ''
  const textoPedido = [m, doOrcamento && !m.includes(brl(pedido!.valor)) ? doOrcamento : ''].filter(Boolean).join(' · ') || 'sem orçamento fechado'
  return { titulo, pedido: textoPedido, pagamento, pendencias: pend.length ? pend.join('; ') : 'nenhuma' }
}

// The attendant's WhatsApp as a button that opens the chat there (asked on
// 13/12). WhatsApp sends one link button per message, with no reply buttons
// beside it. Falls back to plain text with the link when refused.
// 15/12 (pedido do dono): "Falar com atendente" leva direto pro WhatsApp do
// atendente, e a Sophia só agradece. Quem pede logo no começo, sem conversa
// nenhuma, não gera aviso pra equipe; quem já montou alguma coisa gera o
// relatório, como antes.
const PEDIU_ATENDENTE = /^(oi|ol[aá]|bom dia|boa tarde|boa noite)?[\s,!.]*(eu )?(quero|queria|gostaria de|preciso|posso|pode me passar|me passa|me transfere|tem como)?\s*(falar|conversar|ser atendid[oa])?\s*(com|pra|pro|para|por)?\s*(um|uma|o|a|algum|alguma)?\s*(atendente|humano|pessoa|algu[eé]m da equipe|vendedor|vendedora)[\s?!.]*$/i
function teveConversa(chatId: string): boolean {
  const ini = inicioDaConversa(chatId, Number.MAX_SAFE_INTEGER)
  return log.some(
    (e) =>
      e.chatId === chatId &&
      e.direction === 'in' &&
      e.timestamp >= ini &&
      !ehSaudacao(e.text) &&
      !PEDIU_ATENDENTE.test(e.text.trim()) &&
      !/^(\[menu\] (Falar com atendente|Montar pedido agora|Acompanhar pedido)|🙋|🛒)/.test(e.text.trim()),
  )
}
async function mandarParaAtendente(chatId: string, replyTo?: string, pushName?: string): Promise<void> {
  if (semResumo(chatId)) {
    logMessage({ direction: 'in', chatId, text: '🙋 Cliente pediu para falar com a equipe', timestamp: Date.now() })
    const quando = horarioDeAtendimento()
      ? 'alguém da nossa equipe continua com você aqui mesmo, nesta conversa'
      : `${emRecesso() ? 'estamos em férias coletivas, e' : 'agora estamos fora do horário, e'} alguém da nossa equipe te responde aqui mesmo ${proximaAbertura()}`
    await sendText(chatId, `Claro! Já deixei tudo anotado e ${quando}. Se quiser adiantar, pode deixar sua dúvida escrita. 🙂`, replyTo)
    agendarLembreteEquipe(chatId, 'atendimento')
    console.log(`atendente: ${chatId} pediu a equipe — número sem resumo, segue no mesmo chat`)
    return
  }
  const comConversa = teveConversa(chatId)
  if (comConversa) {
    // Já teve conversa: o relatório vai pro 0011 e o cliente recebe o botão
    // dizendo que o atendente já está com tudo.
    logMessage({ direction: 'in', chatId, text: '🙋 Cliente pediu para falar com a equipe', timestamp: Date.now() })
    linkAtendenteEm.delete(chatId)
    const foiAviso = await enviarAvisoEquipe(chatId, pushName)
    if (foiAviso) {
      await enviarLinkAposAviso(chatId, 'atendimento', pushName, replyTo)
      if ((linkAtendenteEm.get(chatId) ?? 0) > 0) return
    }
    // Aviso ou botão não saiu: cai no caminho de sempre abaixo.
  }
  const dentro = horarioDeAtendimento()
  const foi = await enviarBotaoAtendente(
    chatId,
    dentro
      ? 'Prontinho! É só tocar no botão abaixo que você vai direto pro WhatsApp do nosso atendente. Obrigada por falar comigo, e se precisar de qualquer coisa, é só me chamar aqui. 😊'
      : `Prontinho! É só tocar no botão abaixo que você vai direto pro WhatsApp do nosso atendente. ${emRecesso() ? 'Estamos em férias coletivas, e ele' : 'Agora estamos fora do horário, e ele'} responde ${proximaAbertura()}.${plantaoRecesso(chatId)} Obrigada por falar comigo, e se precisar de qualquer coisa, é só me chamar aqui. 😊`,
    replyTo,
  )
  if (foi) linkAtendenteEm.set(chatId, Date.now())
  if (!foi) {
    const quando = dentro
      ? 'alguém te responde por aqui mesmo'
      : `${emRecesso() ? 'estamos em férias coletivas, e' : 'agora estamos fora do horário, e'} eles te respondem por aqui ${proximaAbertura()}`
    await sendText(chatId, `Claro! Já avisei a equipe e ${quando}. Se quiser adiantar, pode deixar sua dúvida escrita que eles já leem junto. 🙂`, replyTo)
  }
  logMessage({ direction: 'in', chatId, text: '🙋 Cliente pediu para falar com a equipe', timestamp: Date.now() })
  // Sem link (o aviso é o único jeito de a equipe saber) ou com conversa: avisa.
  if (!foi) await avisarEquipe(chatId, pushName, undefined, undefined, { semLink: true })
  else if (comConversa) console.log(`atendente: ${chatId} — botão direto depois de o aviso falhar`)
  else console.log(`atendente: ${chatId} pediu no começo da conversa — foi direto pro link, sem aviso pra equipe`)
}

type TipoLink = 'pedido' | 'acompanhar' | 'atendimento'
// Conversas em que a Sophia está respondendo agora: o botão espera a resposta
// dela terminar, pra não chegar no meio do resumo do fechamento.
const respondendo = new Set<string>()
const linkPendente = new Map<string, { tipo: TipoLink; pushName?: string }>()
const linkAtendenteEm = new Map<string, number>()
// Números sem resumo: quando o cliente já ouviu que a equipe segue no mesmo chat.
const avisoAquiEm = new Map<string, number>()
// 15/12 (pedido do dono): a mesma frase em todo botão do atendente.
const MENSAGEM_PRO_ATENDENTE = 'Oi! Vim pela Sophia, da Quick Gráfica, e estou precisando da sua ajuda.'
function mensagemProAtendente(_tipo: TipoLink, _pushName?: string): string {
  return MENSAGEM_PRO_ATENDENTE
}
async function enviarLinkAposAviso(chatId: string, tipo: TipoLink, pushName?: string, replyTo?: string): Promise<void> {
  if (respondendo.has(chatId)) {
    const antes = linkPendente.get(chatId)
    if (!antes || tipo === 'pedido') linkPendente.set(chatId, { tipo, pushName })
    return
  }
  const ini = inicioDaConversa(chatId, Number.MAX_SAFE_INTEGER)
  if ((linkAtendenteEm.get(chatId) ?? 0) >= ini) {
    console.log(`atendente: ${chatId} já recebeu o botão nesta conversa — não repeti`)
    return
  }
  // 15/12: mais curta, em linhas separadas, e o obrigada só no fim.
  const fora = horarioDeAtendimento() ? '' : ` ${emRecesso() ? 'Estamos em férias coletivas, e a equipe' : 'Agora estamos fora do horário, e a equipe'} responde ${proximaAbertura()}.${plantaoRecesso(chatId)}`
  if (semResumo(chatId)) {
    // Sem botão pra outro WhatsApp: a equipe continua aqui mesmo.
    if ((avisoAquiEm.get(chatId) ?? 0) >= ini) return
    // 22/12 (lona antiderrapante, 0011): a Sophia já tinha dito "alguém continua
    // o atendimento por aqui mesmo" e a despedida automática saiu logo depois.
    const ultimaDela = log.filter((e) => e.chatId === chatId && e.direction === 'out').pop()
    if (ultimaDela && Date.now() - ultimaDela.timestamp < 2 * 60_000 && /equipe/i.test(ultimaDela.text) && /(por aqui|aqui mesmo|nesta conversa|neste chat|continua|segue)/i.test(ultimaDela.text)) {
      avisoAquiEm.set(chatId, Date.now())
      console.log(`atendente: ${chatId} — a Sophia já disse que a equipe segue aqui, despedida automática não saiu`)
      return
    }
    // 22/12 (teste do dono, panfleto no cartão): saíram duas despedidas com
    // obrigada, e nenhuma dizia que o link do cartão vem depois do ok da equipe.
    const jaAgradeceu = !!ultimaDela && Date.now() - ultimaDela.timestamp < 2 * 60_000 && /obrigad/i.test(ultimaDela.text)
    const linkVem =
      tipo === 'pedido' &&
      Object.values(asaas.cobrancas).some((c) => c.chatId === chatId && c.estado === 'perguntada' && !c.teste && Date.now() - c.at < 10 * 60_000)
    const abreAqui =
      tipo === 'pedido'
        ? `${jaAgradeceu ? '' : 'Parabéns pelo pedido! 🎉\n'}Já deixei tudo anotado pro nosso atendimento.${linkVem ? ' O link de pagamento chega aqui nesta conversa assim que a equipe confirmar.' : ''}`
        : tipo === 'acompanhar'
          ? 'Perfeito! Já deixei anotado que você quer saber do seu pedido.'
          : 'Perfeito! Já deixei anotado o que a gente conversou.'
    const r = await sendText(
      chatId,
      `${abreAqui}${fora}\n\nAlguém da nossa equipe continua com você aqui mesmo, nesta conversa. Se precisar de mais alguma coisa, estou à disposição.${jaAgradeceu ? '' : '\n\nMuito obrigada! 😊'}`,
      replyTo,
    )
    if (r.ok) {
      avisoAquiEm.set(chatId, Date.now())
      console.log(`atendente: ${chatId} avisado que a equipe segue no mesmo chat (${tipo})`)
    }
    return
  }
  const abre =
    tipo === 'pedido'
      ? `Parabéns pelo pedido! 🎉\nJá encaminhei tudo pro nosso atendimento.${fora}`
      : tipo === 'acompanhar'
        ? `Perfeito! Já avisei o nosso atendimento que você quer saber do seu pedido.${fora}`
        : `Perfeito! Já encaminhei o que a gente conversou pro nosso atendimento.${fora}`
  const acompanhar =
    tipo === 'acompanhar'
      ? 'Pra acompanhar com a nossa atendente, é só tocar no botão abaixo.'
      : tipo === 'pedido'
        ? 'Se quiser acompanhar o seu pedido com a nossa atendente, é só tocar no botão abaixo.'
        : 'Pra falar direto com a nossa atendente, é só tocar no botão abaixo.'
  const foi = await enviarBotaoAtendente(
    chatId,
    `${abre}\n\n${acompanhar} Se precisar de mais alguma coisa, estou à disposição.\n\nMuito obrigada! 😊`,
    replyTo,
    mensagemProAtendente(tipo, pushName),
  )
  if (foi) {
    linkAtendenteEm.set(chatId, Date.now())
    console.log(`atendente: ${chatId} recebeu o botão depois do aviso (${tipo})`)
  }
}
async function enviarLinkPendente(chatId: string): Promise<void> {
  const p = linkPendente.get(chatId)
  if (!p) return
  linkPendente.delete(chatId)
  await enviarLinkAposAviso(chatId, p.tipo, p.pushName)
}

async function enviarBotaoAtendente(chatId: string, texto: string, replyTo?: string, mensagem?: string): Promise<boolean> {
  if (!ATENDENTE_WHATSAPP || semResumo(chatId)) return false
  const url = `https://wa.me/${ATENDENTE_WHATSAPP}?text=${encodeURIComponent(mensagem ?? MENSAGEM_PRO_ATENDENTE)}`
  const body: Record<string, unknown> = {
    messaging_product: 'whatsapp',
    to: chatId,
    type: 'interactive',
    interactive: {
      type: 'cta_url',
      body: { text: clampBody(texto) },
      action: { name: 'cta_url', parameters: { display_text: 'Falar com atendente', url } },
    },
  }
  if (replyTo) body.context = { message_id: replyTo }
  const r = await waApi('/messages', body)
  if (r.ok) {
    const wamid = (r.data as { messages?: Array<{ id: string }> }).messages?.[0]?.id
    logMessage({ direction: 'out', chatId, text: `${texto}\n[botão: Falar com atendente → WhatsApp do atendente]`, timestamp: Date.now(), wamid })
    return true
  }
  console.error('atendente: botão de link recusado, indo de texto:', JSON.stringify(r.data).slice(0, 300))
  const t = await sendText(chatId, `${texto}\n\nÉ só tocar aqui pra falar com o atendente: ${url}`, replyTo)
  return t.ok
}

// "Não quero mais", "desisti", "cancela o pedido" — não pega "vou pensar"
// (que tem a regra do desconto) nem "cancela o verniz" (é ajuste).
const DESISTIU = /n[aã]o quero mais(?!\s+(o|a|os|as|um|uma|de|do|da)\b)|desist|deixa (pra|para) l[aá]|cancel(a|ar|e) (o |meu |esse |este )?(pedido|or[cç]amento)|n[aã]o vou (mais )?(querer|fechar|fazer)|fica (pra|para) (a )?(pr[oó]xima|outra)/i
// Irritação de verdade, não pergunta curiosa ("você é robô?").
const avisoIrritacao = new Map<string, number>()
const FRUSTRACAO = /j[aá] (te )?(falei|disse|respondi|expliquei|mandei)|voc[eê] n[aã]o (entende|entendeu)|n[aã]o (est[aá]|t[aá]) entendendo|que demora|demorando (muito|demais)|absurdo|p[eé]ssimo|horr[ií]vel|rid[ií]culo|palha[cç]ada|desrespeito/i

// --- Retomada de orçamento parado (pedido em 03/12) ---
// Passou orçamento e o cliente sumiu: RETOMADA_HORAS depois da última mensagem
// dele, ainda dentro das 24 h em que o WhatsApp deixa mandar mensagem livre,
// a Sophia manda uma vez "conseguiu ver o orçamento?" com os botões de
// fechar. Sem IA, custo zero. Só das 8h às 20h. RETOMADA_HORAS=0 desliga.
const RETOMADA_HORAS = env('RETOMADA_HORAS') === '' ? 20 : Number(env('RETOMADA_HORAS'))
const RETOMADA_MARCA = 'conseguiu ver o orçamento'
const JANELA_LIVRE_MS = 23.5 * 60 * 60 * 1000
const retomadasTentadas = new Set<string>()
const RETOMADA_DESCONTO = env('RETOMADA_DESCONTO') !== '0'

// --- Primeiro toque, 14/12 (pedido do dono) ---
// O cliente recebeu o resumo com o total (ou a pergunta de pagamento, ou os
// botões de fechar) e parou de responder: LEMBRETE_RAPIDO_MIN minutos depois,
// uma vez, "ficou alguma dúvida?" com os botões de fechar. Texto fixo, sem
// IA. Só das 8h às 20h; fora disso fica a retomada do dia seguinte.
// LEMBRETE_RAPIDO_MIN=0 desliga.
const LEMBRETE_RAPIDO_MIN = env('LEMBRETE_RAPIDO_MIN') === '' ? 15 : Number(env('LEMBRETE_RAPIDO_MIN'))
const RAPIDO_MARCA = 'ficou alguma dúvida no orçamento'
const ESPERANDO_FECHAR = /total:?\s*\*?\s*R\$\s*\d|como (voc[eê] )?prefere pagar|\[✅ Fechar pedido\]/i

async function verificarLembreteRapido(): Promise<void> {
  if (!(LEMBRETE_RAPIDO_MIN > 0)) return
  const agora = Date.now()
  const { minutos } = partesBrasilia(new Date(agora))
  if (minutos < 8 * 60 || minutos >= 20 * 60) return
  const espera = LEMBRETE_RAPIDO_MIN * 60 * 1000
  const ultimaPorChat = new Map<string, number>()
  for (let i = log.length - 1; i >= 0 && agora - log[i].timestamp < 3 * 60 * 60 * 1000; i--) {
    if (!ultimaPorChat.has(log[i].chatId)) ultimaPorChat.set(log[i].chatId, i)
  }
  for (const [chatId, idx] of ultimaPorChat) {
    const ultima = log[idx]
    // A última mensagem é da Sophia, esperando o cliente fechar, e faz entre
    // LEMBRETE_RAPIDO_MIN e uma hora (depois de um deploy longo, não chama).
    if (ultima.direction !== 'out' || ultima.origem || !ESPERANDO_FECHAR.test(ultima.text)) continue
    const parado = agora - ultima.timestamp
    if (parado < espera || parado > espera + 60 * 60 * 1000) continue
    const { phoneId, to } = splitChat(chatId)
    if (phoneId && phoneId !== PHONE_NUMBER_ID && !NUMEROS_ATIVOS.has(phoneId)) continue
    if ((EQUIPE_WHATSAPP && mesmoNumeroBR(to, EQUIPE_WHATSAPP)) || emSombra(chatId) || sophiaPausada(chatId) || fechouAgora(chatId) || negociacaoPix.has(chatId)) continue
    const fechou = recentlyClosed.get(chatId)
    if (fechou && fechou > ultima.timestamp - 60 * 60 * 1000) continue
    // Uma vez por conversa: nada de chamar de novo se já chamou depois da
    // última mensagem dele, ou se ele desistiu.
    let ultimoIn = -1
    for (let i = idx; i >= 0; i--) if (log[i].chatId === chatId && log[i].direction === 'in') { ultimoIn = i; break }
    if (ultimoIn < 0 || DESISTIU.test(log[ultimoIn].text)) continue
    // 23-25/12: a retomada das 20 h termina com os botões de fechar, e 15 min
    // depois o lembrete rápido via nela um orçamento parado e mandava outra.
    if (log.slice(ultimoIn).some((e) => e.chatId === chatId && (e.origem === 'eco' || e.text.toLowerCase().includes(RAPIDO_MARCA) || e.text.toLowerCase().includes(RETOMADA_MARCA)))) continue
    const nome = nomeDoCliente(chatId)
    const r = await offersOrderButtons(chatId, `${nome ? `${nome}, f` : 'F'}icou alguma dúvida no orçamento? Se estiver tudo certo, já posso fechar seu pedido. 🙂`)
    if (r.ok) console.log(`lembrete-rapido: ${chatId} parado há ${Math.round(parado / 60000)} min — mensagem enviada`)
    else console.error(`lembrete-rapido: ${chatId} falhou:`, JSON.stringify(r.data).slice(0, 200))
  }
}

// Um R$ que não está numa linha de entrega (retirada, taxa, frete, motoboy,
// Correios), ou o total do resumo.
const LINHA_ENTREGA = /retir|shopping|oiapoque|taxa|frete|entrega|motoboy|uber|correios|sedex|\bpac\b|jadlog|total express|envio/i
function temValorDeProduto(texto: string): boolean {
  if (/total:?\s*\*?\s*R\$\s*\d/i.test(texto)) return true
  return texto.split(/\n|⏎|(?<=[.!?])\s+/).some((l) => /R\$\s*\d/.test(l) && !LINHA_ENTREGA.test(l))
}

async function verificarRetomadas(): Promise<void> {
  if (!(RETOMADA_HORAS > 0)) return
  const agora = Date.now()
  const { minutos } = partesBrasilia(new Date(agora))
  if (minutos < 8 * 60 || minutos >= 20 * 60) return
  const porChat = new Map<string, LogEntry[]>()
  for (const e of log) {
    if (agora - e.timestamp > 2 * 24 * 60 * 60 * 1000) continue
    const lista = porChat.get(e.chatId)
    if (lista) lista.push(e)
    else porChat.set(e.chatId, [e])
  }
  for (const [chatId, entradas] of porChat) {
    const { phoneId, to } = splitChat(chatId)
    if (phoneId && phoneId !== PHONE_NUMBER_ID && !NUMEROS_ATIVOS.has(phoneId)) continue
    if ((EQUIPE_WHATSAPP && mesmoNumeroBR(to, EQUIPE_WHATSAPP)) || emSombra(chatId) || sophiaPausada(chatId) || fechouAgora(chatId)) continue
    let i = entradas.length - 1
    while (i >= 0 && entradas[i].direction !== 'in') i--
    if (i < 0) continue
    const tIn = entradas[i].timestamp
    const parado = agora - tIn
    if (parado < RETOMADA_HORAS * 60 * 60 * 1000 || parado > JANELA_LIVRE_MS) continue
    const chave = `${chatId}|${tIn}`
    if (retomadasTentadas.has(chave)) continue
    const depois = entradas.slice(i + 1)
    // 24/12 (canvas do Renato): o único R$ da conversa era a taxa de retirada
    // no shopping, e a retomada disse "o orçamento que te passei". Agora só
    // conta um valor que não seja de entrega.
    if (!depois.some((e) => e.direction === 'out' && !e.origem && temValorDeProduto(e.text))) continue
    if (depois.some((e) => e.origem === 'eco' || e.text.toLowerCase().includes(RETOMADA_MARCA))) continue
    if (entradas.some((e) => e.direction === 'in' && (e.text.includes('Fechar pedido') || DESISTIU.test(e.text)))) continue
    retomadasTentadas.add(chave)
    const nome = nomeDoCliente(chatId)
    // 14/12 (pedido do dono): o segundo toque já leva o desconto no Pix, pela
    // mesma negociação de quando o cliente diz "vou pensar" (4%, depois 5%).
    // RETOMADA_DESCONTO=0 tira o desconto e deixa só a pergunta.
    // O resumo com o total, depois da última mensagem dele (resumoDaConversa
    // só olha as últimas 6 h, e aqui já passaram ~20).
    let resumo: { total: number } | undefined
    for (const e of [...depois].reverse()) {
      const m = e.direction === 'out' ? e.text.match(/total:?\s*\*?\s*R\$\s*([\d.]+,\d{2})/i) : null
      if (m) {
        const total = toNumber(m[1])
        if (Number.isFinite(total) && total > 0) resumo = { total }
        break
      }
    }
    if (RETOMADA_DESCONTO && resumo && !negociacaoPix.has(chatId)) {
      negociacaoPix.set(chatId, { nivel: 1, total: resumo.total, at: Date.now() })
      const valor = arredondar(resumo.total * 0.96)
      const r = await sendButtons(
        chatId,
        `${nome ? `${nome}, c` : 'C'}onseguiu ver o orçamento que te passei? Fechando hoje no Pix, consigo *4% de desconto*: o total fica *${brl(valor)}*. Posso fechar pra você? 🙂`,
        [
          { id: 'wiz|pix|ok', title: 'Sim, fechar no Pix' },
          { id: 'wiz|pix|mais', title: 'Consegue melhorar?' },
          { id: 'wiz|human', title: 'Falar com atendente' },
        ],
      )
      if (r.ok) console.log(`retomada: ${chatId} parado há ${Math.round(parado / 3600000)} h — mensagem com 4% no Pix enviada`)
      else console.error(`retomada: ${chatId} falhou:`, JSON.stringify(r.data).slice(0, 200))
      continue
    }
    const r = await offersOrderButtons(chatId, `${nome ? `${nome}, c` : 'C'}onseguiu ver o orçamento que te passei? Posso seguir com o pedido?`)
    if (r.ok) console.log(`retomada: ${chatId} parado há ${Math.round(parado / 3600000)} h — mensagem enviada`)
    else console.error(`retomada: ${chatId} falhou:`, JSON.stringify(r.data).slice(0, 200))
  }
}

async function handleWizardTap(chatId: string, id: string, replyTo?: string, pushName?: string, titulo?: string): Promise<void> {
  try {
    if (id === 'wiz|outro') {
      await sendText(chatId, 'Claro! Me conta o que você precisa que eu já vejo pra você. 🙂', replyTo)
      return
    }
    if (id === 'wiz|pix|ok' || id === 'wiz|pix|mais') {
      logMessage({ direction: 'in', chatId, text: id === 'wiz|pix|ok' ? '[botão] Aceitou o desconto no Pix' : '[botão] Pediu um desconto maior', timestamp: Date.now() })
      const feito = id === 'wiz|pix|ok' ? await aceitarDescontoPix(chatId, replyTo) : await insistiuDescontoPix(chatId, replyTo, pushName)
      if (!feito) await sendText(chatId, 'Esse desconto já foi combinado por aqui. 🙂 Se quiser, é só me dizer como prefere seguir.', replyTo)
      return
    }
    // 13/12: the three buttons under the opening greeting.
    if (id === 'wiz|montar') {
      logMessage({ direction: 'in', chatId, text: '🛒 Cliente tocou em "Montar pedido agora"', timestamp: Date.now() })
      novoItemEm.set(chatId, Date.now())
      await perguntarProduto(chatId, semPedidos() ? 'Claro! De qual produto você quer ver os valores?' : 'Ótimo! O que você quer fazer?', replyTo)
      return
    }
    if (id === 'wiz|acompanhar') {
      logMessage({ direction: 'in', chatId, text: '📦 Cliente tocou em "Acompanhar pedido"', timestamp: Date.now() })
      if (consultaLiberada(chatId) && (await responderSituacao(chatId, '', replyTo))) return
      acompanhandoPedido.set(chatId, Date.now())
      await sendText(chatId, 'Claro! Me passa o número do pedido, que eu já vejo como ele está. 🙂', replyTo)
      return
    }
    // Asking for a human and being told "tell me, I'll help you here" is the
    // one answer this button must never give. It says the request reached a
    // person, and flags the conversation so the team finds it in /dashboard.
    if (id === 'wiz|human') {
      await mandarParaAtendente(chatId, replyTo, pushName)
      return
    }

    // Closing used to end here with a canned line, which meant the delivery
    // question — and the four real pickup/shipping options — never got asked,
    // and the assistant never saw that the order closed. Now the tap goes
    // through the assistant like any other message, so it can finish the
    // conversation properly.
    // 03/12: terceiro botão do fechamento. Mudar quantidade, tirar um item,
    // trocar o prazo — a Sophia pergunta o quê e refaz só o que mudou.
    if (id === 'wiz|ajustar') {
      const seq = logMessage({ direction: 'in', chatId, text: '✏️ Cliente tocou em "Ajustar pedido"', timestamp: Date.now() })
      await handleWithAI(chatId, replyTo ?? '', '[o cliente tocou no botão "✏️ Ajustar pedido"] Quero ajustar o pedido.', seq, pushName)
      return
    }
    if (id === 'wiz|close' && semPedidos() && !fechouAgora(chatId)) {
      logMessage({ direction: 'in', chatId, text: '✅ Cliente tocou em "Fechar pedido" (sem pedidos: férias)', timestamp: Date.now() })
      await sendText(chatId, textoSemFechar(), replyTo)
      return
    }
    if (id === 'wiz|close') {
      const ts = Date.now()
      if (fechouAgora(chatId)) {
        await sendText(chatId, 'Esse pedido já está registrado com a equipe. 👍 Precisa de mais alguma coisa?', replyTo)
        return
      }
      recentlyClosed.set(chatId, ts)
      disseNadaMaisEm.delete(chatId)
      // Fire Purchase to Meta CAPI with the total of the quote the buttons
      // were offered for. Without a value Meta discards the event (and flags
      // the dataset in Events Manager), so no value means no event.
      const cliente = clientes[chatId]
      // Closed from the buttons sent by the relay itself (no oferecer_fechamento,
      // so no value recorded): the last "R$ X" Sophia sent is the order total.
      const pedido = pendingOrder.get(chatId) ?? valorDaConversa(chatId)
      pendingOrder.delete(chatId)
      if (pedido && Date.now() - pedido.at < PENDING_OPTIONS_TTL_MS) {
        sendCapiEvent('Purchase', {
          phone: chatId,
          ctwaClid: cliente?.ctwaClid,
          value: pedido.valor,
          contentName: pedido.produto,
          dedupKey: `${cliente?.ctwaClid}|${pedido.at}`,
        })
      } else {
        console.error(`capi: Purchase não enviado — sem valor do orçamento para chatId=${chatId}`)
      }
      // The team learns about a closed order from the relay itself, not from
      // the model remembering to call chamar_equipe: on 15/10 the only alert
      // after a close said "confirmar o valor do Roll Up", a leftover from
      // earlier in the chat. Own key, so an earlier "falar com equipe" alert
      // inside the 30-minute window does not swallow this one.
      const pend = tirarPendencias(chatId)
      const pgto = pagamentoEscolhido.get(chatId)
      pagamentoEscolhido.delete(chatId)
      if (pgto) pend.unshift(`pagamento: ${pgto}`)
      // 22/12: Pix ou cartão no chat → a equipe decide se manda o link do Asaas.
      const tipoAsaas = tipoCobranca(pgto)
      if (ASAAS_API_KEY && tipoAsaas && pedido && Date.now() - pedido.at < PENDING_OPTIONS_TTL_MS)
        void perguntarLinkAsaas(chatId, pedido.valor, pedido.produto, tipoAsaas, pushName).catch((err) => console.error('asaas: pergunta do link falhou:', err))
      const resumoPedido = (pedido ? `✅ PEDIDO FECHADO: ${pedido.produto ?? 'orçamento'} · ${brl(pedido.valor)}` : '✅ PEDIDO FECHADO (valor na conversa)') + (pend.length ? ` | pendente: ${pend.join('; ')}` : '')
      if (pedido) ultimoPedidoFechado.set(chatId, { texto: `${pedido.produto ?? 'orçamento'} · ${brl(pedido.valor)}`, at: Date.now() })
      // 14/12 (pedido do dono): um aviso só, completo. Se a ficha de cadastro
      // vai pro cliente, o pedido espera ela voltar (até ESPERA_FICHA_MS) e
      // sai junto com os dados dele.
      const jaFoi = fichaNestaConversa(chatId)
      const aguardando = fichaAguardando(chatId)
      const vaiFicha = !jaFoi || aguardando
      if (vaiFicha) {
        pedidoEsperandoFicha.set(chatId, { motivo: resumoPedido, pushName, ate: Date.now() + ESPERA_FICHA_MS })
        salvarEspera()
        console.log(`aviso-equipe: pedido fechado esperando a ficha de cadastro (chatId=${chatId})`)
      } else void avisarEquipe(chatId, pushName, resumoPedido, 'pedido-fechado')
      const seq = logMessage({ direction: 'in', chatId, text: '⭐ Cliente tocou em "Fechar pedido"', timestamp: ts })
      await handleWithAI(
        chatId,
        replyTo ?? '',
        '[o cliente tocou no botão "✅ Fechar pedido"] Quero fechar esse pedido.',
        seq,
        pushName,
      )
      itensDoPedido.delete(chatId)
      novoItemEm.delete(chatId)
      negociacaoPix.delete(chatId)
      inicioItemEm.delete(chatId)
      const fichaFoi = jaFoi ? false : await talvezEnviarFicha(chatId, 'fechamento')
      const segurado = pedidoEsperandoFicha.get(chatId)
      if (vaiFicha && !fichaFoi && !aguardando && segurado) {
        pedidoEsperandoFicha.delete(chatId)
        salvarEspera()
        void avisarEquipe(chatId, pushName, segurado.motivo, 'pedido-fechado')
      }
      return
    }
    if (id.startsWith('wiz|opt|')) {
      // Customer tapped one of the AI's own buttons/list (from `mostrar_opcoes`).
      // Resolve it back to full text and continue the AI flow as if they'd typed it —
      // this is what lets the AI ask one question at a time (tamanho → papel → ...).
      // Format: wiz|opt|<setId>|<index>. The old format (wiz|opt|<index>) is
      // still accepted so buttons already in customers' histories keep working,
      // but only against the current option set.
      const parts = id.split('|')
      const setId = parts.length >= 4 ? parts[2] : ''
      const raw = parts[parts.length - 1]
      // Number('') is 0 and Number('0x1') is 1, so a malformed id like "wiz|opt|"
      // would silently select the first option.
      const i = /^\d+$/.test(raw) ? Number(raw) : -1
      const stored = pendingOptions.get(chatId)
      const currentSet = pendingSetId.get(chatId) ?? ''
      // Fails CLOSED: anything that isn't provably the current question is
      // treated as stale. An id with no set marker is from a build before those
      // existed, so it cannot be matched against anything — and resolving it
      // positionally is exactly the bug this replaced, where a tap on an old
      // question silently picked whatever now sits at that index.
      const stale = setId === '' || currentSet === '' || setId !== currentSet
      const value = stale || i < 0 ? undefined : stored?.[i]
      // 15/12: the option history lives in memory, so a tap on a button sent
      // before a restart came back as "Essa era a resposta de uma pergunta
      // anterior" (a customer's "Motoboy/Uber" was lost that way). The button's
      // own title still says what they chose, so it stands in for the history.
      const anterior =
        (stale && i >= 0 && setId ? historicoOpcoes.get(chatId)?.get(setId)?.[i] : undefined) ??
        (stale && titulo?.trim() ? titulo.trim() : undefined)
      if (!value && anterior) {
        const seqAnt = logMessage({ direction: 'in', chatId, text: anterior, timestamp: Date.now() })
        await handleWithAI(chatId, replyTo ?? '', `[o cliente tocou numa opção de uma pergunta anterior — trate como mudança de escolha] ${anterior}`, seqAnt, pushName)
        return
      }
      if (!value) {
        await sendText(
          chatId,
          stale
            ? 'Essa era a resposta de uma pergunta anterior. 🙂 Pode me dizer com suas palavras o que você prefere?'
            : 'Essa opção já expirou — pode me dizer de novo o que você precisa? 🙂',
          replyTo,
        )
        return
      }
      pendingOptions.delete(chatId)
      pendingOptionsAt.delete(chatId)
      pendingSetId.delete(chatId)
      const ts = Date.now()
      const seq = logMessage({ direction: 'in', chatId, text: value, timestamp: ts })
      await handleWithAI(chatId, replyTo ?? '', value, seq, pushName)
      return
    }

    // An id this build doesn't know — almost always a button from an older
    // version still sitting in the customer's WhatsApp history (the
    // category-browsing menu that used to live here). It matched the `wiz|`
    // prefix upstream, so it never reaches the AI, and without this it produced
    // total silence: the customer taps and nothing whatsoever happens.
    console.error(`wizard: id desconhecido "${id}" — respondendo com fallback`)
    await sendText(
      chatId,
      'Esse botão é de uma conversa antiga e não vale mais. 🙂 Me conta o que você precisa que eu vejo pra você agora.',
      replyTo,
    )
  } catch (err) {
    console.error('wizard: handling failed:', err)
    // Even a thrown error must not end in silence.
    await sendText(chatId, 'Tive um probleminha aqui. 😕 Pode me dizer o que você precisa?', replyTo).catch(() => {})
  }
}

// After the AI quotes a price (its reply mentions "R$"), offer follow-up buttons so
// the customer can close, ask about something else, or ask for a human.
// The body text rotates. It used to be one hardcoded line sent identically
// every time, immediately after the assistant's own closing question — so the
// customer read two confirmation questions back to back, the second one always
// word for word the same, which is the robotic tell the instructions spend a
// whole section trying to avoid.
const CLOSE_PROMPTS = [
  'Posso fechar o pedido?',
  'Então fechamos assim?',
  'Posso seguir com o pedido?',
]
let closePromptIdx = 0

// The close buttons come after one last "precisa de mais alguma coisa?" (asked
// by 09/11): a quote used to arrive with "✅ Fechar pedido" already under it,
// which read as pushing the customer to close before they had said they were
// done. Since that question already covers "another product", the buttons are
// just close or talk to the team.
function textoSemFechar(): string {
  return (
    `Como estamos em férias coletivas, não estamos pegando pedidos novos agora. A produção volta no dia ${voltaDosPedidos()}, ` +
    'e aí é só me chamar que a gente fecha. Quer ver o valor de mais algum produto?'
  )
}
function offersOrderButtons(chatId: string, pergunta?: string): Promise<{ ok: boolean; status: number; data: unknown }> {
  if (semPedidos()) {
    // 21/12: o cliente disse "Não" ao "Quer ver o valor de mais algum produto?"
    // e recebeu o mesmo aviso de novo, palavra por palavra. Se o aviso já foi
    // nesta conversa há pouco, agora é só a despedida.
    const jaAvisou = log.some(
      (e) =>
        e.chatId === chatId &&
        e.direction === 'out' &&
        Date.now() - e.timestamp < 60 * 60 * 1000 &&
        e.text.includes('não estamos pegando pedidos novos agora'),
    )
    if (jaAvisou) {
      console.log(`fechamento: sem pedidos (férias) — aviso já dado, só a despedida (chatId=${chatId})`)
      return sendText(chatId, `Combinado! Quando a produção voltar, no dia ${voltaDosPedidos()}, é só me chamar aqui. Boas festas! 😊`)
    }
    console.log(`fechamento: sem pedidos (férias) — no lugar dos botões, o aviso (chatId=${chatId})`)
    return sendText(chatId, textoSemFechar())
  }
  const pergFinal = pergunta?.trim() || CLOSE_PROMPTS[closePromptIdx++ % CLOSE_PROMPTS.length]
  const avisos = avisosAntesDeFechar(chatId)
  const body = avisos.length ? `${avisos.join('\n')}\n\n${pergFinal}` : pergFinal
  return sendButtons(chatId, body, [
    { id: 'wiz|close', title: '✅ Fechar pedido' },
    { id: 'wiz|ajustar', title: '✏️ Ajustar pedido' },
    { id: 'wiz|human', title: 'Falar com atendente' },
  ])
}

// The intro written next to mostrar_opcoes, minus its last question when that
// question is the one the options already carry.
function tirarPerguntaRepetida(intro: string, pergunta: string): string {
  const norm = (t: string) => chaveTitulo(t).replace(/[^a-z0-9 ]/g, '').trim()
  const q = ultimaPergunta(intro)
  if (!pergunta.trim()) return intro
  // 13/12 20h35: "Quantos você precisa? Quanto mais, menor o preço." sat over
  // a list asking "Quantos bottons 44mm você precisa?" — the question was not
  // the last sentence. The options carry the question, so none stays above.
  if (!q.endsWith('?')) {
    const semPerguntas = intro
      .split('\n')
      .map((l) => l.replace(/(^|[.!?]\s+)[^.!?\n]*\?\s*/g, '$1').trim())
      .join('\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim()
    return semPerguntas
  }
  // Any closing question goes, not only a near-identical one: on 28/11 15:48
  // "Qual modelo você prefere?" sat above a carousel asking "Qual tipo de
  // panfleto você prefere?", and "você retira no escritório ou prefere outra
  // opção?" above the delivery list. The options carry their own question.
  void norm
  const i = intro.lastIndexOf(q)
  return i >= 0 ? intro.slice(0, i).trim() : intro
}

// The questions every order goes through have fixed answers, so they always
// go out as buttons or a list — asked for on 28/11 ("sempre que der, botões e
// listas pra marcar"). This catches the ones Sophia wrote as plain text (the
// smaller model does that more often), with no extra model call.
const pagamentoEscolhido = new Map<string, string>()
let chatAtual = ''
const ESCOLHA_PAGAMENTO = /^(vou pagar (no |pelo |com )?)?(pix|cart[aã]o|pelo site|site|boleto|dinheiro)\b/i

function perguntaPadrao(texto: string): { intro: string; pergunta: string; opcoes: Array<{ titulo: string; descricao?: string; valor: string }> } | null {
  const q = ultimaPergunta(texto)
  if (!q.endsWith('?')) return null
  const i = texto.lastIndexOf(q)
  const intro = i >= 0 ? texto.slice(0, i).trim() : ''
  const op = (t: string, valor = t, descricao?: string) => ({ titulo: t, valor, descricao })
  // Asked on 28/11: once the order is summed up, the payment methods come
  // first ("quais as formas de pagamento e qual ele quer"), then "mais alguma
  // coisa?". Only on a summary with a price, and once per order.
  if (PERGUNTA_MAIS_ALGO.test(q) && chatAtual && !pagamentoEscolhido.has(chatAtual) && /R\$\s*\d/.test(intro)) {
    return {
      intro,
      pergunta: 'Trabalhamos com Pix, cartão (link de pagamento) ou pelo site. Como você prefere pagar?',
      opcoes: [op('Pix', 'Vou pagar no Pix'), op('Cartão (link)', 'Vou pagar no cartão, pelo link de pagamento'), op('Pelo site', 'Vou pagar pelo site')],
    }
  }
  if (PERGUNTA_MAIS_ALGO.test(q)) {
    return { intro, pergunta: q, opcoes: [op('Não, só isso'), op('Quero mais um item', 'Quero incluir mais um item no pedido')] }
  }
  if (/tem (a |sua )?arte|arte (j[aá] )?(est[aá] )?pront|arte pronta/i.test(q)) {
    return { intro, pergunta: q, opcoes: [op('Sim, já tenho', 'Sim, a arte já está pronta'), op('Ainda não tenho', 'Ainda não tenho a arte')] }
  }
  // Asked on 13/12: "pra quando você precisa?" goes with options too — the
  // product's normal deadline first, then no rush, urgent and another date.
  // Not when the same question also asks the quantity or the size.
  if (/pra quando|para quando|qual (o |seria o )?prazo|quando (voc[eê] )?precisa/i.test(q) && !/quant|tamanho|medida|modelo|tipo/i.test(q)) {
    const dias = texto.match(/\d+\s*(?:a|-|–)\s*\d+\s*dias?\s*[úu]teis|\d+\s*dias?\s*[úu]teis/i)?.[0]
    return {
      intro,
      pergunta: q,
      opcoes: [
        op('Prazo normal', `Pode ser no prazo normal${dias ? ` (${dias})` : ''}`, dias ? `Pronto em ${dias}` : 'No prazo de produção do produto'),
        op('Sem pressa', 'Não tenho pressa', 'Pode ser depois do prazo normal'),
        op('É urgente', 'É urgente, preciso antes do prazo normal', 'Preciso antes do prazo normal'),
        op('Outra data', 'Tenho uma data, vou te dizer o dia', 'Vou dizer o dia'),
      ],
    }
  }
  if (/receber|entrega|retira/i.test(q) && !/R\$/.test(q)) {
    return {
      intro,
      pergunta: q,
      opcoes: [
        op('Retirar no escrit.', 'Retirar no escritório', 'Rua São Fidélis, 701, Nova Vista, BH'),
        op('Shopping Oiapoque', 'Retirar no Shopping Oiapoque', 'Shopping Oiapoque, Centro, BH — R$ 10,00'),
        op('Motoboy/Uber', 'Entrega por Motoboy/Uber', 'Valor sob consulta'),
        op('Correios', 'Envio pelos Correios', 'Valor sob consulta'),
      ],
    }
  }
  if (/pagar|pagamento/i.test(q) && /prefere|como|qual|forma|quer/i.test(q)) {
    return { intro, pergunta: q, opcoes: [op('Pix'), op('Cartão (link)', 'Cartão, pelo link de pagamento'), op('Pelo site')] }
  }
  return null
}

async function enviarComPerguntaPadrao(chatId: string, texto: string, replyTo?: string): Promise<boolean> {
  chatAtual = chatId
  const p = perguntaPadrao(texto)
  chatAtual = ''
  if (!p) return false
  // 13/12 22h50: "Quantos adesivos? Me manda o número." + "E pra quando…?"
  // viravam duas perguntas na mesma vez, e o cliente respondeu as duas,
  // embolando o resto. Uma pergunta por mensagem: se o texto de cima já
  // pergunta algo, vai só ele, e a pergunta padrão fica pra próxima vez.
  if (p.intro.includes('?')) {
    console.log(`ai: duas perguntas na mesma resposta — mandando só a primeira, sem "${p.pergunta.slice(0, 40)}" (chatId=${chatId})`)
    const sent = await sendText(chatId, p.intro.trim(), replyTo)
    if (!sent.ok) console.error('ai: send failed:', sent.data)
    return true
  }
  console.log(`ai: pergunta padrão virou botões sem nova chamada: "${p.pergunta.slice(0, 50)}" (chatId=${chatId})`)
  // 14/12: desde outubro a Meta cobra cada mensagem depois das 1.000 do mês.
  // O texto de cima e a pergunta com os botões vão na mesma mensagem (o corpo
  // dela aceita até 1.024 caracteres); só um texto maior vai separado.
  const intro = semEnfeite(p.intro)
  if (intro && intro.length + p.pergunta.length + 2 <= 1000) {
    await sendAiOptions(chatId, { pergunta: `${intro}\n\n${p.pergunta}`, opcoes: p.opcoes }, replyTo)
    return true
  }
  if (intro) {
    const sent = await sendText(chatId, intro, replyTo)
    if (!sent.ok) console.error('ai: send failed:', sent.data)
  }
  await sendAiOptions(chatId, { pergunta: p.pergunta, opcoes: p.opcoes }, replyTo)
  return true
}

// A short line with nothing in it ("Pra credencial PVC, o tamanho muda o
// valor.", "Falta só o acabamento do furo:") sent above every question doubled
// the bubbles in the 28/11 16:33 test. Kept only when it carries something:
// a number (price, deadline, quantity) or more than a passing remark.
function semEnfeite(intro: string): string {
  const t = (intro ?? '').trim()
  if (!t) return ''
  if (t.length < 90 && !/\d|R\$/.test(t)) return ''
  return t
}

// Customer already answered "nada mais" after a quote (28/11: a delivery
// change made Sophia ask "precisa de mais alguma coisa?" a second time, and a
// third one after the close tap).
const disseNadaMaisEm = new Map<string, number>()
const NADA_MAIS_VALE_MS = 60 * 60 * 1000

// "Precisa de mais alguma coisa?" and its variations, as the last question of
// a message.
const PERGUNTA_MAIS_ALGO = /mais alguma coisa|mais algum (item|produto)|algo mais|precisa de mais|falta(r)? (mais )?(alguma coisa|algo)|mais (algo|nada)/i
const PERGUNTA_MAIS_ALGO_PADRAO = 'Precisa de mais alguma coisa?'

function ultimaPergunta(texto: string): string {
  const ultima = texto.split('\n').map((l) => l.replace(/\*/g, '').trim()).filter((l) => l && !l.startsWith('[')).pop() ?? ''
  const corte = Math.max(ultima.lastIndexOf('. '), ultima.lastIndexOf('! '))
  return (corte >= 0 ? ultima.slice(corte + 2) : ultima).trim()
}

function terminaPerguntandoMaisAlgo(texto: string): boolean {
  // Sent as buttons under another wording ("Qual você prefere?" over "Não, só
  // isso / Quero mais um item"), 28/11 17:19 — it was asked three times.
  if (/\[N[aã]o, s[oó] isso\]/.test(texto)) return true
  const q = ultimaPergunta(texto)
  return q.endsWith('?') && PERGUNTA_MAIS_ALGO.test(q)
}

// The last thing sent before message `seq` was a quote (it has a price) that
// ended asking whether they need anything else — and no order closed since.
function perguntouMaisAlgoAposOrcamento(chatId: string, seq: number): boolean {
  const fechado = recentlyClosed.get(chatId)
  if (fechado && fechouAgora(chatId)) return false
  const saidas = log.filter((e) => e.chatId === chatId && e.direction === 'out' && (e.seq ?? 0) < seq).slice(-2)
  const ultima = saidas[saidas.length - 1]
  if (!ultima || !terminaPerguntandoMaisAlgo(ultima.text)) return false
  // A price the team still has to confirm (big order, urgent deadline) is not
  // one to close on: then "não, só isso" goes to Sophia, not to the buttons.
  return (
    saidas.some((e) => /R\$\s*\d/.test(e.text)) &&
    !saidas.some((e) => /equipe[^.\n]{0,60}confirm|confirm[^.\n]{0,60}equipe/i.test(e.text))
  )
}

// "Não", "só isso", "é só", "nada não, obrigado" in reply to that question.
const NADA_MAIS = /^(n[aã]o|n|nada|s[oó] isso|[eé] s[oó]( isso)?|por enquanto( [eé])? s[oó]( isso)?|por enquanto n[aã]o|t[aá] bom( assim)?|s[oó]|mais nada|tudo certo|era s[oó] isso)(?=$|[\s!.,👍🙏])/i
const NADA_MAIS_RESTO = /^(\s+(n[aã]o|nada|s[oó]|isso|mesmo|obrigad[oa]|valeu|brigad[oa]|por enquanto|assim|mais|t[aá]|bom|era|[eé]|pode|fechar|fecha|tudo|certo))*[\s!.,👍🙏]*$/i
function respondeuNadaMais(chatId: string, texto: string, seq: number): boolean {
  const t = texto.trim().toLowerCase().replace(/,/g, ' ')
  if (!t || t.length > 40 || t.includes('?')) return false
  const m = t.match(NADA_MAIS)
  if (!m || !NADA_MAIS_RESTO.test(t.slice(m[0].length))) return false
  const sim = perguntouMaisAlgoAposOrcamento(chatId, seq)
  if (sim) disseNadaMaisEm.set(chatId, Date.now())
  return sim
}

// --- Carrossel de modelos (pedido em 28/11) ---
// "Panfleto" has three models on the site (Promocional, Tradicional, Premium),
// each shown with a photo. When Sophia asks which model, the options go out as
// a WhatsApp carousel: one card per model, its photo, a short line and an
// "Escolher" button. The tap comes back as a normal wiz|opt| id, so the rest of
// the flow (formato → cores → quantidade) is the one that already exists.
// Interactive carousels are a service message (inside the 24h window): no
// template, no approval, no charge from Meta.
const GRAPH_CARROSSEL = 'https://graph.facebook.com/v23.0'
const IMPRIMA_PRINCIPAL = 'https://upload.imprimastore.net/file/storage1-files-imprimastore/quickgrafica/produtos/principal/'
const imagemCache = new Map<string, string | null>()
const IMAGEM_PADRAO_CARROSSEL = 'https://www.quickgrafica.com.br/uploads/1593301149.png'

function chaveTitulo(s: string): string {
  return s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s+/g, ' ').trim()
}

// The API sends ~75 fields per product and the photo is one of them; which one
// is not part of the fields this file types. Any field holding a JPG/PNG link
// (or a bare "<pasta>/<arquivo>.jpg" of the shop's CDN) counts, the main photo
// ("produtos/principal") first. WhatsApp does not take WebP in a card.
// The API's own photo field (seen in the 28/11 log: img_principal). The shop
// keeps two kinds of file there: new uploads as "<pasta>/<arquivo>" on the
// Imprimastore CDN, and older ones as a bare file name under the site's
// /uploads/produtos/ (checked: that path serves the JPG). The CDN copy is
// asked for as JPEG, since a card does not take WebP.
function imagemPrincipal(p: ApiProduct): string | undefined {
  const raw = (p as unknown as Record<string, unknown>).img_principal
  const v = typeof raw === 'string' ? raw.trim() : Array.isArray(raw) && typeof raw[0] === 'string' ? String(raw[0]).trim() : ''
  if (!v) return undefined
  if (/^https?:\/\//i.test(v)) return v
  const caminho = v.replace(/^\/+/, '')
  if (/^\d+\/[^/\s]+\.(jpe?g|png|webp)$/i.test(caminho)) {
    return `https://upload.imprimastore.net/cdn-cgi/image/width=600,format=jpeg/file/storage1-files-imprimastore/quickgrafica/produtos/principal/${caminho}`
  }
  if (/^[^/\s]+\.(jpe?g|png)$/i.test(caminho)) return `https://www.quickgrafica.com.br/uploads/produtos/${caminho}`
  if (/produtos\/principal\/.+\.(jpe?g|png|webp)$/i.test(caminho)) {
    return `https://upload.imprimastore.net/cdn-cgi/image/width=600,format=jpeg/file/storage1-files-imprimastore/${caminho.replace(/^.*?(quickgrafica\/produtos)/, '$1')}`
  }
  console.log(`carrossel: img_principal em formato desconhecido: ${v.slice(0, 120)}`)
  return undefined
}

function imagemNosCampos(p: ApiProduct): string | undefined {
  const principal = imagemPrincipal(p)
  if (principal) return principal
  const achados: string[] = []
  const visitar = (v: unknown, prof: number): void => {
    if (prof > 3 || achados.length > 8) return
    if (typeof v === 'string') {
      const t = v.trim()
      if (/^https?:\/\/\S+\.(jpe?g|png)(\?\S*)?$/i.test(t)) achados.push(t)
      else if (/^\d+\/[\w.-]+\.(jpe?g|png)$/i.test(t)) achados.push(IMPRIMA_PRINCIPAL + t)
      return
    }
    if (Array.isArray(v)) for (const x of v) visitar(x, prof + 1)
    else if (v && typeof v === 'object') for (const x of Object.values(v)) visitar(x, prof + 1)
  }
  visitar(p, 0)
  // 28/11 15:12: two card models came with the photo of a Pix plaque. The
  // photo whose file name carries the product's own name wins.
  const slug = slugTitulo(p.titulo)
  return achados.find((u) => u.toLowerCase().includes(slug)) ?? achados.find((u) => /produtos\/principal/i.test(u)) ?? achados[0]
}

function slugTitulo(t: string): string {
  return chaveTitulo(t).replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')
}

// Fallback: the product page itself, whose first "produtos/principal" image is
// the product photo the site shows.
async function imagemDaPagina(p: ApiProduct): Promise<string | undefined> {
  const u = typeof p.url === 'string' ? p.url.trim() : ''
  if (!u) return undefined
  const url = /^https?:\/\//i.test(u) ? u : `https://www.quickgrafica.com.br/produto/${u.replace(/^\/?(produto\/)?/, '')}`
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(5000) })
    if (!res.ok) return undefined
    const html = await res.text()
    // The page also shows other products (related, featured): only a photo
    // named after this product counts; none → the carousel uses the logo.
    const slug = slugTitulo(p.titulo)
    const todas = html.match(/https:\/\/(?:upload\.imprimastore\.net\/[^"'\s)]*produtos\/principal|www\.quickgrafica\.com\.br\/uploads\/produtos(?:\/mini)?)\/[^"'\s)]+\.(?:jpe?g|png)/gi) ?? []
    return todas.find((u) => u.toLowerCase().includes(slug))
  } catch {
    return undefined
  }
}

// 02/12: o img_principal de alguns cadastros é foto de outro produto (Wind
// Banner com foto de lacre de segurança, Porta Banner com quadro em canvas).
// A foto só vale se o nome do arquivo tem alguma palavra própria do título.
const PALAVRAS_GENERICAS = new Set(['cartao', 'visita', 'papel', 'personalizado', 'personalizada', 'personalizados', 'com', 'para'])
function fotoCombina(url: string, titulo: string): boolean {
  const arquivo = (url.split('/').pop() ?? '').toLowerCase()
  const palavras = slugTitulo(titulo).split('-').filter((w) => w.length >= 3 && !/\d/.test(w) && !PALAVRAS_GENERICAS.has(w))
  return palavras.length === 0 || palavras.some((w) => arquivo.includes(w))
}

// The catalog product a carousel card stands for (its normalised title), found
// the same way imagemDoProduto looks for the photo. undefined = no product by
// that name (an option or a made-up title, not a model).
function produtoDoCard(titulo: string): string | undefined {
  const chave = chaveTitulo(titulo)
  if (!chave) return undefined
  const titulos = CATALOG_ENTRIES.filter((e) => e.api).map((e) => chaveTitulo(e.api!.titulo))
  return titulos.find((t) => t === chave) ?? titulos.find((t) => t.includes(chave))
}

// 13/12: Express, Holográfico and Verniz Localizado went with the shop logo.
// Their photos are named after old product names ("pequena-tiragem",
// "papeis-especiais"), so the name check above refused them. A photo is
// refused only when its file name is clearly ANOTHER product of the catalog
// (all of that product's own words in it, none of this one's): Cartão
// Fidelidade on Verniz Localizado, Lacre de Segurança on Wind Banner.
const PALAVRAS_DE_ESPEC = new Set(['colorido', 'frente', 'verso', 'brilho', 'fosca', 'fosco', 'laminacao', 'couche', 'revestimento', 'total', 'verniz', 'impressao', 'cores', 'cantos'])
function palavrasProprias(titulo: string): string[] {
  return slugTitulo(titulo).split('-').filter((w) => w.length >= 4 && !/\d/.test(w) && !PALAVRAS_GENERICAS.has(w) && w !== 'cartao' && w !== 'visita')
}
function fotoDeOutroProduto(url: string, titulo: string): string | undefined {
  const arquivo = (url.split('/').pop() ?? '').toLowerCase()
  const minhas = palavrasProprias(titulo)
  if (minhas.some((w) => arquivo.includes(w))) return undefined
  const proprio = chaveTitulo(titulo)
  for (const e of CATALOG_ENTRIES) {
    if (!e.api || chaveTitulo(e.api.titulo) === proprio) continue
    const delas = palavrasProprias(e.api.titulo).filter((w) => !PALAVRAS_DE_ESPEC.has(w))
    if (delas.length && delas.every((w) => arquivo.includes(w))) return e.api.titulo
  }
  return undefined
}

// 15/12: "Folha Adesivo Personalizado" is "Adesivo Personalizado" on the site,
// so the catalog lookup found no photo and the customer got only buttons. The
// owner wants a picture whenever a product is chosen: these products use the
// photo of their own page on the site.
const FOTOS_FIXAS: Record<string, string> = {
  [chaveTitulo('Folha Adesivo Personalizado')]:
    'https://upload.imprimastore.net/cdn-cgi/image/width=600/file/storage1-files-imprimastore/quickgrafica/produtos/principal/1761620400/1198167687-adesivo-por-folha-2020.jpg',
}

async function imagemDoProduto(titulo: string): Promise<string | undefined> {
  const chave = chaveTitulo(titulo)
  if (!chave) return undefined
  if (FOTOS_FIXAS[chave]) return FOTOS_FIXAS[chave]
  if (imagemCache.has(chave)) return imagemCache.get(chave) ?? undefined
  const comApi = CATALOG_ENTRIES.filter((e) => e.api)
  let lista = comApi.filter((e) => chaveTitulo(e.api!.titulo) === chave)
  if (!lista.length) lista = comApi.filter((e) => chaveTitulo(e.api!.titulo).includes(chave)).slice(0, 5)
  if (!lista.length) return undefined // catalog not loaded yet, or a title Sophia made up: no cache
  let img: string | undefined
  for (const e of lista) {
    const achada = imagemNosCampos(e.api!)
    if (achada && fotoCombina(achada, titulo)) { img = achada; break }
    const outro = achada ? fotoDeOutroProduto(achada, titulo) : undefined
    if (achada && !outro) { img = achada; console.log(`carrossel: foto aceita para "${titulo}" (nome antigo do produto): ${achada.split('/').pop()}`); break }
    if (achada) console.log(`carrossel: foto recusada para "${titulo}" (é de "${outro}"): ${achada.split('/').pop()}`)
  }
  if (!img) for (const e of lista.slice(0, 2)) if ((img = await imagemDaPagina(e.api!))) break
  if (img) img = img.replace(/\/cdn-cgi\/image\/width=\d+\//, '/cdn-cgi/image/width=600/')
  if (img) console.log(`carrossel: foto de "${titulo}": ${img.split('/').pop()}`)
  else console.log(`carrossel: sem foto para "${titulo}" — campos da API: ${Object.keys(lista[0].api!).join(',').slice(0, 600)}`)
  if (img) imagemCache.set(chave, img)
  return img
}

async function sendCarousel(
  to: string,
  body: string,
  cards: Array<{ imagem: string; texto: string; id: string }>,
  replyTo?: string,
): Promise<{ ok: boolean; status: number; data: unknown }> {
  const msgBody: Record<string, unknown> = {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to,
    type: 'interactive',
    interactive: {
      type: 'carousel',
      body: { text: clampBody(body) },
      action: {
        cards: cards.slice(0, 10).map((c, i) => ({
          card_index: i,
          type: 'cta_url',
          header: { type: 'image', image: { link: c.imagem } },
          body: { text: cortarNaPalavra(c.texto, 160) },
          action: { buttons: [{ type: 'quick_reply', quick_reply: { id: c.id, title: 'Escolher' } }] },
        })),
      },
    },
  }
  if (replyTo) msgBody.context = { message_id: replyTo }
  const result = await waApi('/messages', msgBody, GRAPH_CARROSSEL)
  if (result.ok) {
    const wamid = (result.data as { messages?: Array<{ id: string }> }).messages?.[0]?.id
    const summary = `${body}\n${cards.map((c) => `[🖼️ ${c.texto.split('\n')[0].replace(/\*/g, '')}]`).join(' ')}`
    logMessage({ direction: 'out', chatId: to, text: summary, timestamp: Date.now(), wamid })
  }
  return result
}

// The photo of the one product he already named, with its name as caption.
async function enviarFotoProduto(chatId: string, titulo: string, replyTo?: string): Promise<boolean> {
  try {
    const url = await imagemDoProduto(titulo)
    if (!url) {
      console.log(`foto-produto: "${titulo}" sem foto no site — seguindo sem foto`)
      return false
    }
    const body: Record<string, unknown> = {
      messaging_product: 'whatsapp',
      to: chatId,
      type: 'image',
      image: { link: url, caption: `*${titulo.slice(0, 120)}*` },
    }
    if (replyTo) body.context = { message_id: replyTo }
    const result = await waApi('/messages', body)
    if (!result.ok) {
      console.error('foto-produto: envio falhou:', JSON.stringify(result.data).slice(0, 300))
      return false
    }
    const wamid = (result.data as { messages?: Array<{ id: string }> }).messages?.[0]?.id
    logMessage({ direction: 'out', chatId, text: `[foto] ${titulo}`, timestamp: Date.now(), wamid })
    console.log(`foto-produto: foto de "${titulo}" enviada no lugar do carrossel (chatId=${chatId})`)
    return true
  } catch (err) {
    console.error('foto-produto: erro:', err)
    return false
  }
}

// A WhatsApp list holds 10 rows. On 28/11 the canvas frame has more sizes than
// that and the customer saw only some of them ("tem que passar mais
// completo"). Up to 20 options now go as two lists of the same question; a tap
// on either resolves through the same option set.
async function enviarListas(
  chatId: string,
  pergunta: string,
  opcoes: Array<{ titulo: string; descricao?: string }>,
  setId: string,
  replyTo?: string,
): Promise<{ ok: boolean; status: number; data: unknown }> {
  const meio = Math.ceil(opcoes.length / 2)
  const partes = opcoes.length > 10 ? [opcoes.slice(0, meio), opcoes.slice(meio)] : [opcoes]
  let res: { ok: boolean; status: number; data: unknown } = { ok: false, status: 0, data: null }
  for (let p = 0; p < partes.length; p++) {
    const base = p === 0 ? 0 : partes[0].length
    res = await sendList(
      chatId,
      {
        body: partes.length > 1 ? (p === 0 ? pergunta : 'Mais opções:') : pergunta,
        buttonText: partes.length > 1 ? `Ver opções ${base + 1}-${base + partes[p].length}` : 'Ver opções',
        sections: [
          {
            title: 'Opções',
            rows: partes[p].map((o, i) => ({ id: `wiz|opt|${setId}|${base + i}`, title: o.titulo, description: o.descricao })),
          },
        ],
      },
      p === 0 ? replyTo : undefined,
    )
    if (!res.ok) break
  }
  return res
}

// Executes the AI's `mostrar_opcoes` tool call: sends the question as buttons (≤3
// options) or a list (4-10), and remembers the full "valor" text behind each one so
// a tap can be resolved back to it (see the `wiz|opt|` branch in handleWizardTap).
async function sendAiOptions(
  chatId: string,
  input: unknown,
  replyTo?: string,
): Promise<void> {
  const data = input as { pergunta?: unknown; opcoes?: unknown }
  const pergunta = typeof data.pergunta === 'string' && data.pergunta.trim()
    ? data.pergunta
    : 'Qual dessas opções você prefere?'
  const rawOpcoes = Array.isArray(data.opcoes) ? data.opcoes : []
  const opcoes = rawOpcoes
    .map((o) => {
      // The schema asks for objects, but a model can emit plain strings
      // (["10x15cm", "20x30cm"]). Those used to be filtered out entirely,
      // leaving zero options and a turn that sent the customer nothing at all.
      if (typeof o === 'string') {
        const t = o.trim()
        return t ? { titulo: t, descricao: undefined as string | undefined, valor: t, produto: undefined as string | undefined } : null
      }
      if (typeof o !== 'object' || o === null) return null
      const obj = o as { titulo?: unknown; descricao?: unknown; valor?: unknown; produto?: unknown }
      const titulo = typeof obj.titulo === 'string' && obj.titulo.trim() ? obj.titulo.trim() : ''
      const valor = typeof obj.valor === 'string' && obj.valor.trim() ? obj.valor.trim() : titulo
      if (!titulo && !valor) return null
      return {
        titulo: titulo || valor,
        descricao: typeof obj.descricao === 'string' && obj.descricao.trim() ? obj.descricao.trim() : undefined,
        valor: valor || titulo,
        produto: typeof obj.produto === 'string' && obj.produto.trim() ? obj.produto.trim() : undefined,
      }
    })
    .filter((o): o is { titulo: string; descricao: string | undefined; valor: string; produto: string | undefined } => o !== null)
    .slice(0, 20)

  // Kept for the carousel cards, where a one-line "what it is for" sits under
  // the photo the way the site shows it.
  const descricoesDoModelo = opcoes.map((o) => o.descricao)

  // Product options go out as bare titles (asked for on 17/11): a description
  // like "Uso seco, o mais em conta" or "+R$ 3,00 por folha" comes back inside
  // the customer's tap and reads as noise. Only the delivery list keeps its
  // descriptions — the address and the pickup fee are the information there.
  const ehEntrega = opcoes.some((o) => /retirar no escrit|shopping oiapoque|motoboy|correios/i.test(o.titulo))
  // Except when the description is the size or the sheet count (28/11:
  // envelope types went out without their sizes, blocks without "50 folhas").
  const descricaoUtil = (d?: string) => !!d && !/R\$|\+\s*\d/.test(d) && /\d+\s*x\s*\d+|\d+\s*(cm|mm|g|folhas?|fls|p[aá]ginas?|vias?)\b/i.test(d)
  // The deadline list (13/12) keeps them too: "Pronto em 2 a 3 dias úteis".
  const ehPrazo = opcoes.some((o) => /^prazo normal$/i.test(o.titulo))
  // 13/12: the quantity list shows the price of each line, like the site
  // ("250 a 499un · R$ 2,50 cada"); the exact number is asked after the tap.
  const ehQuantidade = opcoes.filter((o) => /^\d[\d.]*\s*(a|-|até)\s*\d|^\d[\d.]*\s*(un\w*)?\s*(ou mais)?$|ou mais/i.test(o.titulo)).length >= Math.max(2, opcoes.length - 1)
  // 21/12: the freight options from calcular_frete keep "R$ 23,40 · 5 dias
  // úteis" — the price and the days are the whole choice there.
  const ehFrete = opcoes.length >= 2 && opcoes.every((o) => /R\$\s*\d/.test(o.descricao ?? '') && /dias?\b|dia\(s\)/i.test(o.descricao ?? ''))
  if (!ehEntrega && !ehPrazo && !ehQuantidade && !ehFrete) for (const o of opcoes) if (!descricaoUtil(o.descricao)) o.descricao = undefined

  // 13/12 20h35: he asked for "botton 44mm" and got a carousel with 44 and
  // 58mm. When the model is already chosen, only its photo goes, then the
  // question.
  const fotoProduto = typeof (data as { foto_produto?: unknown }).foto_produto === 'string' ? ((data as { foto_produto?: string }).foto_produto ?? '').trim() : ''
  if (fotoProduto && !opcoes.some((o) => o.produto)) await enviarFotoProduto(chatId, fotoProduto, replyTo)

  // Asking a question with no options at all would end the turn in silence,
  // since the model is told to write nothing else after calling this tool.
  // Send the question as plain text so the conversation still moves.
  if (opcoes.length === 0) {
    console.error('sendAiOptions: mostrar_opcoes veio sem opções utilizáveis, enviando só a pergunta:', JSON.stringify(input)?.slice(0, 500))
    await sendText(chatId, pergunta, replyTo)
    return
  }

  // Identifies THIS question, so a tap on a previous one is detectable.
  // Base36 and short, because WhatsApp caps a button id at 256 characters.
  const setId = (++optionSetSeq).toString(36)
  pendingOptions.set(chatId, opcoes.map((o) => o.valor))
  pendingOptionsAt.set(chatId, Date.now())
  pendingSetId.set(chatId, setId)
  guardarOpcoes(chatId, setId, opcoes.map((o) => o.valor))

  // Models with a photo each → carousel. All or nothing: WhatsApp wants an image
  // on every card, so one model without a photo sends the usual buttons/list.
  // 13/12: "Logo colorido" / "Logo P&B" went as a carousel, but they are the
  // colour option of ONE product (Papel Seda Personalizado, one photo): the
  // first card got the product photo (black logos) and the second, matching
  // no product, the shop logo in colour — it read as swapped photos. A card
  // that is not its own product in the catalog means this is an option, not
  // a choice of models: buttons/list instead.
  const chavesCards = opcoes.map((o) => (o.produto ? produtoDoCard(o.produto) : undefined))
  const modelosDistintos = chavesCards.every(Boolean) && new Set(chavesCards).size === opcoes.length
  if (opcoes.every((o) => o.produto) && !modelosDistintos) {
    console.log(`carrossel: opções do mesmo produto ou sem cadastro (${opcoes.map((o) => o.produto).join(' | ').slice(0, 200)}) — indo de botões/lista`)
  }
  if (opcoes.length >= 2 && opcoes.length <= 10 && modelosDistintos) {
    // A mesma foto em dois cards (Caneca Mágica = Caneca Alça Colorida) é
    // erro de cadastro: só o primeiro fica com ela, o outro vai com o logo.
    const vistas = new Set<string>()
    const achadas = (await Promise.all(opcoes.map((o) => imagemDoProduto(o.produto!)))).map((u) =>
      u && !vistas.has(u) ? (vistas.add(u), u) : undefined,
    )
    // A model without a photo used to cancel the whole carousel (WhatsApp
    // wants an image on every card). The shop's own logo stands in for it, as
    // long as most models do have their photo.
    const comFoto = achadas.filter(Boolean).length
    // 13/12: Banner/Wind Banner/Porta Banner had 1 photo out of 3 and the
    // carousel fell back to buttons. One real photo is enough now: the logo
    // covers the rest.
    const imagens = comFoto >= 1 ? achadas.map((u) => u ?? IMAGEM_PADRAO_CARROSSEL) : achadas
    if (imagens.every(Boolean)) {
      const carrossel = await sendCarousel(
        chatId,
        pergunta,
        opcoes.map((o, i) => ({
          imagem: imagens[i]!,
          texto: descricoesDoModelo[i] ? `*${o.titulo}*\n${descricoesDoModelo[i]}` : `*${o.titulo}*`,
          id: `wiz|opt|${setId}|${i}`,
        })),
        replyTo,
      )
      if (carrossel.ok) {
        console.log(`carrossel: ${opcoes.length} modelos enviados (chatId=${chatId})`)
        return
      }
      console.error('carrossel: recusado, indo de botões/lista:', JSON.stringify(carrossel.data).slice(0, 300))
    }
  }

  const result =
    opcoes.length <= 3
      ? await sendButtons(
          chatId,
          pergunta,
          opcoes.map((o, i) => ({ id: `wiz|opt|${setId}|${i}`, title: o.titulo })),
          replyTo,
        )
      : await enviarListas(chatId, pergunta, opcoes, setId, replyTo)

  // If WhatsApp refuses the interactive message for any reason, the customer
  // would otherwise receive nothing at all. Fall back to the same question as
  // plain text so the conversation always continues.
  if (!result.ok) {
    console.error('sendAiOptions: interactive message rejected, falling back to text:', JSON.stringify(result.data))
    pendingOptions.delete(chatId)
    pendingOptionsAt.delete(chatId)
    pendingSetId.delete(chatId)
    const lista = opcoes
      .map((o, i) => `${i + 1}. ${o.titulo}${o.descricao ? ` — ${o.descricao}` : ''}`)
      .join('\n')
    await sendText(chatId, `${pergunta}\n\n${lista}\n\nÉ só me dizer qual você prefere. 🙂`, replyTo)
  }
}

// --- AI auto-reply ---
//
// Runs in-process, right when a message arrives — no separate always-on
// worker needed, so it wakes together with the relay on Railway's free plan
// (an idle worker with nothing hitting its own HTTP port would never wake up).

// History sent with each reply: the current conversation only, at least
// HISTORY_LIMIT entries and fewer than HISTORY_LIMIT + HISTORY_STEP.
//
// It used to be "the last 20 entries" of everything ever logged for the chat.
// That window moved one entry on every message, so the history never started
// the same way twice and could not be read from the cache: in the 09/11 test
// every single reply re-wrote the whole history at the cache-write price
// (cache_read stuck at the system prompt's 18,386 tokens, 14 times out of 14).
// Now the start only moves every HISTORY_STEP entries, so in between each reply
// reads the history from the cache and writes only what is new. And a chat that
// went quiet for NOVA_CONVERSA_GAP_MS starts over: last month's conversation
// (the customer notes carry what matters from it) is no longer re-sent on every
// message of today's one.
const HISTORY_LIMIT = 20
const HISTORY_STEP = 10

// Serializes handling per chat so two messages arriving close together don't
// race each other's conversation history / replies. Returns the promise so
// the webhook handler can await it — on Railway's free plan the container
// can go back to sleep as soon as the HTTP response is sent, so any work
// left running in the background after that point may never finish.
const chatQueues = new Map<string, Promise<void>>()

// These per-chat maps would otherwise keep one entry per customer for the whole
// life of the process. Each entry is small, but the relay is meant to run for
// months without a restart, so they are swept on every message instead.
const PENDING_OPTIONS_TTL_MS = 6 * 60 * 60 * 1000
const MAX_TRACKED_CHATS = 5000

function pruneChatState(): void {
  const now = Date.now()
  for (const [chat, ts] of recentlyClosed) {
    if (now - ts > CLOSE_COOLDOWN_MS) recentlyClosed.delete(chat)
  }
  for (const [chat, o] of pendingOrder) {
    if (now - o.at > PENDING_OPTIONS_TTL_MS) pendingOrder.delete(chat)
  }
  for (const [chat, ts] of pendingOptionsAt) {
    if (now - ts > PENDING_OPTIONS_TTL_MS) {
      pendingOptionsAt.delete(chat)
      pendingOptions.delete(chat)
      pendingSetId.delete(chat)
    }
  }
  // Hard ceiling in case something keeps entries fresh forever: Map preserves
  // insertion order, so the oldest keys come out first.
  for (const map of [pendingOptions, pendingOptionsAt, pendingSetId, recentlyClosed, pendingOrder] as Array<Map<string, unknown>>) {
    while (map.size > MAX_TRACKED_CHATS) {
      const oldest = map.keys().next()
      if (oldest.done) break
      map.delete(oldest.value)
    }
  }
}

function enqueueForChat(chatId: string, task: () => Promise<void>): Promise<void> {
  pruneChatState()
  const prev = chatQueues.get(chatId) ?? Promise.resolve()
  const next: Promise<void> = prev
    .then(task)
    .catch((err) => console.error('ai: task failed:', err))
    .finally(() => {
      // Drop the entry once this chat's queue has drained, so the map only
      // ever holds conversations that are actively being handled.
      if (chatQueues.get(chatId) === next) chatQueues.delete(chatId)
    })
  chatQueues.set(chatId, next)
  return next
}

// --- Message bursts: wait a few seconds before answering, in case the customer
// is still typing ---
//
// People texting on a phone routinely split one thought across 2-4 messages
// sent seconds apart ("100 adesivos" / "redondo" / "6x6cm"). Answering the
// first one immediately means answering a fragment — the assistant asks for
// information that's already on its way, which reads as not paying attention
// and rushes the conversation instead of letting the customer finish. This
// holds each new message for a short quiet period; if nothing else arrives
// from the same chat before it elapses, everything buffered is sent to the
// assistant as a single turn. A hard cap keeps a very chatty customer from
// pushing the wait out indefinitely.
interface Burst {
  texts: string[]
  firstSeq: number
  lastWamid: string
  pushName?: string
  startedAt: number
  timer: ReturnType<typeof setTimeout>
  finish: () => void
}
const bursts = new Map<string, Burst>()
const BURST_QUIET_MS = 5000
const BURST_MAX_MS = 20000
// 22/12: duas fotos (Rosa) e um PDF + PNG (Catarina) chegaram de 5 a 8 s uma
// da outra e cada uma teve resposta própria (lista e despedida em dobro).
// Depois de foto ou arquivo, a espera é maior.
const BURST_QUIET_MIDIA_MS = 10000
const EH_MIDIA = /^\[(imagem|documento|v[ií]deo|figurinha|sticker)\]/i

function fireBurst(chatId: string): void {
  const burst = bursts.get(chatId)
  if (!burst) return
  bursts.delete(chatId)
  const combined = burst.texts.join('\n')
  enqueueForChat(chatId, () => handleWithAI(chatId, burst.lastWamid, combined, burst.firstSeq, burst.pushName))
    .catch((err) => console.error('burst: handling failed:', err))
    .finally(burst.finish)
}

// --- Fotos e PDFs do cliente para a IA ---
//
// Until 10/2026 the model only got "[imagem]" / "[documento] x.pdf" and the
// instructions told it to ask the customer to describe the file in words. Now
// the webhook keeps the media id per chat, and the next AI turn downloads it
// from the Graph API and attaches it. Limits keep the cost predictable: a
// photo is ~1.5k input tokens; a PDF costs per page, so long PDFs are not
// sent — the model is told to hand them to the team instead.
interface MidiaPendente {
  mediaId: string
  mimeType?: string
  filename?: string
  chegou: number
}
const midiasPendentes = new Map<string, MidiaPendente[]>()
const MIDIA_MAX_POR_TURNO = 3
const MIDIA_VALIDADE_MS = 10 * 60 * 1000
// The API caps an image at 5 MB; base64 grows it by a third.
const IMAGEM_MAX_BYTES = 3_700_000
const PDF_MAX_BYTES = 10 * 1024 * 1024
const PDF_MAX_PAGINAS = 5
const TIPOS_IMAGEM = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp'])

function guardarMidia(chatId: string, m: Omit<MidiaPendente, 'chegou'>): void {
  const lista = (midiasPendentes.get(chatId) ?? []).filter((x) => Date.now() - x.chegou < MIDIA_VALIDADE_MS)
  lista.push({ ...m, chegou: Date.now() })
  midiasPendentes.set(chatId, lista.slice(-MIDIA_MAX_POR_TURNO))
}

async function baixarMidia(mediaId: string, maxBytes: number): Promise<{ dados: Buffer; mime: string } | { erro: string }> {
  try {
    const metaRes = await fetch(`${GRAPH}/${mediaId}?appsecret_proof=${appsecretProof(ACCESS_TOKEN)}`, {
      headers: { Authorization: `Bearer ${ACCESS_TOKEN}` },
      signal: AbortSignal.timeout(WA_TIMEOUT_MS),
    })
    const meta = (await metaRes.json()) as { url?: string; mime_type?: string; file_size?: number }
    if (!metaRes.ok || !meta.url) return { erro: `consulta da mídia falhou (${metaRes.status})` }
    if (meta.file_size && meta.file_size > maxBytes) return { erro: 'grande' }
    const res = await fetch(meta.url, { headers: { Authorization: `Bearer ${ACCESS_TOKEN}` }, signal: AbortSignal.timeout(WA_TIMEOUT_MS) })
    if (!res.ok) return { erro: `download falhou (${res.status})` }
    const dados = Buffer.from(await res.arrayBuffer())
    if (dados.length > maxBytes) return { erro: 'grande' }
    return { dados, mime: (meta.mime_type ?? '').split(';')[0].trim().toLowerCase() }
  } catch (err) {
    return { erro: String(err) }
  }
}

// 22/12 (pedido do dono): a Sophia passa a entender áudio. A IA dela não
// ouve áudio, então o áudio do cliente é transcrito pela OpenAI (gpt-transcribe)
// e entra na conversa como texto, seguindo o fluxo normal. Sem OPENAI_API_KEY no
// Railway, ou se a transcrição falhar, fica como antes ("[áudio]").
const OPENAI_API_KEY = env('OPENAI_API_KEY')
const TRANSCRICAO_MODELO = env('OPENAI_TRANSCRICAO_MODELO') || 'gpt-transcribe'
const AUDIO_MAX_BYTES = 20 * 1024 * 1024
const AUDIO_TIMEOUT_MS = 30_000
if (OPENAI_API_KEY) console.log(`audio: transcrição ligada (${TRANSCRICAO_MODELO})`)
else console.log('audio: sem OPENAI_API_KEY — áudio fica sem transcrição')
const EXTENSAO_AUDIO: Record<string, string> = {
  'audio/ogg': 'ogg', 'audio/opus': 'ogg', 'audio/mpeg': 'mp3', 'audio/mp3': 'mp3', 'audio/mp4': 'm4a',
  'audio/m4a': 'm4a', 'audio/x-m4a': 'm4a', 'audio/aac': 'm4a', 'audio/amr': 'amr', 'audio/wav': 'wav',
  'audio/x-wav': 'wav', 'audio/webm': 'webm', 'audio/flac': 'flac',
}
async function transcreverAudio(chatId: string, mediaId?: string): Promise<string | undefined> {
  if (!OPENAI_API_KEY || !mediaId) return undefined
  const inicio = Date.now()
  const r = await baixarMidia(mediaId, AUDIO_MAX_BYTES)
  if ('erro' in r) {
    console.error(`audio: ${chatId} download: ${r.erro}`)
    return undefined
  }
  const ext = EXTENSAO_AUDIO[r.mime] ?? 'ogg'
  try {
    const form = new FormData()
    form.append('file', new Blob([new Uint8Array(r.dados)], { type: r.mime || 'audio/ogg' }), `audio.${ext}`)
    form.append('model', TRANSCRICAO_MODELO)
    form.append('languages[]', 'pt')
    form.append('prompt', 'Cliente de uma gráfica no WhatsApp pedindo orçamento: cartão de visita, panfleto, banner, adesivo, lona, tatuagem temporária, quantidades e medidas em centímetros.')
    const res = await fetch('https://api.openai.com/v1/audio/transcriptions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${OPENAI_API_KEY}` },
      body: form,
      signal: AbortSignal.timeout(AUDIO_TIMEOUT_MS),
    })
    const corpo = (await res.json().catch(() => ({}))) as { text?: string; error?: { message?: string } }
    if (!res.ok) {
      console.error(`audio: ${chatId} transcrição falhou (${res.status}): ${corpo.error?.message?.slice(0, 200) ?? ''}`)
      return undefined
    }
    const texto = (corpo.text ?? '').replace(/\s+/g, ' ').trim()
    console.log(`audio: ${chatId} ${Math.round(r.dados.length / 1024)} KB transcrito em ${Date.now() - inicio} ms (${texto.length} caracteres)`)
    return texto || undefined
  } catch (err) {
    console.error(`audio: ${chatId} transcrição falhou: ${String(err).slice(0, 200)}`)
    return undefined
  }
}

// Page count without a PDF library: page objects are "/Type /Page" (the page
// tree root is "/Pages"). PDFs with compressed object streams hide them, so
// 0 means "unknown" — those still go, bounded by PDF_MAX_BYTES.
function paginasPdf(dados: Buffer): number {
  return dados.toString('latin1').match(/\/Type\s*\/Page(?![a-zA-Z])/g)?.length ?? 0
}

function temMidiaPendente(chatId: string): boolean {
  return (midiasPendentes.get(chatId) ?? []).some((x) => Date.now() - x.chegou < MIDIA_VALIDADE_MS)
}

async function blocosDeMidia(chatId: string): Promise<{ blocos: Anthropic.Messages.ContentBlockParam[]; avisos: string[] }> {
  const lista = (midiasPendentes.get(chatId) ?? []).filter((x) => Date.now() - x.chegou < MIDIA_VALIDADE_MS)
  midiasPendentes.delete(chatId)
  const blocos: Anthropic.Messages.ContentBlockParam[] = []
  const avisos: string[] = []
  for (const m of lista) {
    const tipo = (m.mimeType ?? '').split(';')[0].trim().toLowerCase()
    const nome = m.filename ? ` "${m.filename}"` : ''
    const ehPdf = tipo === 'application/pdf'
    if (!ehPdf && !TIPOS_IMAGEM.has(tipo)) {
      avisos.push(`[o cliente mandou um arquivo${nome} (${tipo || 'tipo desconhecido'}) que você não consegue abrir — diga que a equipe vai olhar o arquivo]`)
      continue
    }
    const r = await baixarMidia(m.mediaId, ehPdf ? PDF_MAX_BYTES : IMAGEM_MAX_BYTES)
    if ('erro' in r) {
      if (r.erro !== 'grande') console.error(`midia: ${chatId} ${m.mediaId}: ${r.erro}`)
      avisos.push(
        r.erro === 'grande'
          ? `[o cliente mandou ${ehPdf ? 'um PDF' : 'uma imagem'}${nome} grande demais para você abrir — diga que a equipe vai conferir o arquivo]`
          : `[o cliente mandou ${ehPdf ? 'um PDF' : 'uma imagem'}${nome} que não carregou — peça para ele mandar de novo ou descrever]`,
      )
      continue
    }
    if (ehPdf) {
      const paginas = paginasPdf(r.dados)
      if (paginas > PDF_MAX_PAGINAS) {
        avisos.push(`[o cliente mandou um PDF${nome} de ${paginas} páginas — longo demais para você abrir; diga que a equipe vai conferir o arquivo]`)
        continue
      }
      blocos.push({ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: r.dados.toString('base64') } })
      avisos.push(`[PDF${nome} anexado acima]`)
      console.log(`midia: ${chatId} PDF${nome} ${Math.round(r.dados.length / 1024)} KB, ${paginas || '?'} pág. enviado à IA`)
    } else {
      const mime = TIPOS_IMAGEM.has(r.mime) ? r.mime : tipo
      blocos.push({
        type: 'image',
        source: { type: 'base64', media_type: mime as 'image/jpeg' | 'image/png' | 'image/gif' | 'image/webp', data: r.dados.toString('base64') },
      })
      avisos.push(`[imagem${nome} anexada acima${m.filename ? ' — veio como arquivo, sem compressão do WhatsApp' : ' — veio como foto, comprimida pelo WhatsApp'}]`)
      console.log(`midia: ${chatId} imagem${nome} ${Math.round(r.dados.length / 1024)} KB enviada à IA`)
    }
  }
  return { blocos, avisos }
}

// Queues one raw incoming message for the debounced burst instead of calling
// handleWithAI directly. Returns a promise that resolves once the whole burst
// (this message and anything that lands right after it) has been answered —
// the webhook handler awaits it just like it awaited handleWithAI before.
function scheduleBurst(chatId: string, wamid: string, text: string, seq: number, pushName?: string): Promise<void> {
  const existing = bursts.get(chatId)
  if (existing) {
    existing.texts.push(text)
    existing.lastWamid = wamid
    if (pushName) existing.pushName = pushName
    clearTimeout(existing.timer)
    const elapsed = Date.now() - existing.startedAt
    const quieto = existing.texts.some((t) => EH_MIDIA.test(t)) ? BURST_QUIET_MIDIA_MS : BURST_QUIET_MS
    const wait = Math.max(0, Math.min(quieto, BURST_MAX_MS - elapsed))
    existing.timer = setTimeout(() => fireBurst(chatId), wait)
    return new Promise((resolve) => {
      const prevFinish = existing.finish
      existing.finish = () => {
        prevFinish()
        resolve()
      }
    })
  }
  return new Promise((resolve) => {
    const burst: Burst = {
      texts: [text],
      firstSeq: seq,
      lastWamid: wamid,
      pushName,
      startedAt: Date.now(),
      timer: setTimeout(() => fireBurst(chatId), EH_MIDIA.test(text) ? BURST_QUIET_MIDIA_MS : BURST_QUIET_MS),
      finish: resolve,
    }
    bursts.set(chatId, burst)
  })
}

// Avoids double-replying if Meta retries a webhook delivery (e.g. because our
// response took a while while the AI was thinking).
const naoSuportadaRespondida = new Map<string, number>()
const NAO_SUPORTADA_SILENCIO_MS = 15 * 60 * 1000
const processedForAI = new Set<string>()
const MAX_PROCESSED_FOR_AI = 5000

// `beforeSeq` is the sequence number of the message being answered: everything
// written before it is history, everything after is this turn. This used to
// compare timestamps, which broke in two ways — two messages arriving in the
// same millisecond made the second one blind to the first, and a reply logged
// after the next message was stamped dropped out of that message's history.
function buildHistory(chatId: string, beforeSeq: number): Anthropic.Messages.MessageParam[] {
  let entries = log.filter((e) => e.chatId === chatId && (e.seq ?? 0) < beforeSeq)
  // Start of the current conversation: right after the last long silence.
  for (let i = entries.length - 1; i > 0; i--) {
    if (entries[i].timestamp - entries[i - 1].timestamp > NOVA_CONVERSA_GAP_MS) {
      entries = entries.slice(i)
      break
    }
  }
  // Drop old entries in blocks of HISTORY_STEP, never one at a time (see above).
  if (entries.length > HISTORY_LIMIT) {
    const corte = Math.floor((entries.length - HISTORY_LIMIT) / HISTORY_STEP) * HISTORY_STEP
    entries = entries.slice(corte)
  }
  const collapsed: Anthropic.Messages.MessageParam[] = []
  for (const e of entries) {
    const role: 'user' | 'assistant' = e.direction === 'in' ? 'user' : 'assistant'
    const last = collapsed[collapsed.length - 1]
    if (last && last.role === role && typeof last.content === 'string') {
      last.content = `${last.content}\n${e.text}`
    } else {
      collapsed.push({ role, content: e.text })
    }
  }
  while (collapsed.length && collapsed[0].role !== 'user') collapsed.shift()
  return collapsed
}

// Marks a cache breakpoint on the last content block of the last message,
// without mutating the array the tool-round loop keeps appending to.
//
// Before this, a hard turn (a search, then a sheet calculation, then a
// confirmation search — now reachable up to MAX_TOOL_ROUNDS=6 times) resent
// the entire growing message list from scratch, uncached, on every single
// round: round 1 pays for the history; round 2 pays for the history AGAIN
// plus round 1's tool call; round 3 pays for all of that again plus round
// 2's — full price, every round, on content that hadn't changed since the
// last call. That's quadratic cost on exactly the turns that already take
// the most rounds to answer. Calling this on `messages` right before each
// `messages.create` and passing its result instead of `messages` itself
// fixes that: each round's result only differs from the previous one by the
// two entries just pushed (the model's tool call and its result), so from
// round 2 onward everything before that is a cache hit instead of a full
// re-read. `messages` itself is left untouched so the loop's own bookkeeping
// (push per round) doesn't have to know this exists.
function withCacheBreakpoint(msgs: Anthropic.Messages.MessageParam[]): Anthropic.Messages.MessageParam[] {
  if (msgs.length === 0) return msgs
  const last = msgs[msgs.length - 1]
  const content: Anthropic.Messages.ContentBlockParam[] =
    typeof last.content === 'string' ? [{ type: 'text', text: last.content }] : [...last.content]
  if (content.length === 0) return msgs
  const lastBlock = { ...content[content.length - 1], cache_control: { type: 'ephemeral' as const } }
  content[content.length - 1] = lastBlock as Anthropic.Messages.ContentBlockParam
  return [...msgs.slice(0, -1), { ...last, content }]
}

// Caps how many search-then-answer round trips a single reply can take —
// just a safety net against the model looping, not a normal-case limit. Raised
// from 4 after a real production case (customer disputed a sheet-fit
// calculation) hit the cap twice in one conversation: buscar_catalogo +
// calcular_folha_adesivo + a couple of confirmation searches genuinely needs
// more than 4 rounds sometimes, and hitting the cap means the customer gets
// the generic "me embolei" apology instead of an answer.
const MAX_TOOL_ROUNDS = 6

// messages.create with the AI_THINKING setting. The SDK's types predate
// "between_tools", hence the cast. A 400 that names thinking switches it off
// for good (logged) and retries once, so a setting the API stops accepting
// costs one slow reply instead of "me embolei" on every message.
async function criarResposta(
  params: Anthropic.Messages.MessageCreateParamsNonStreaming,
): Promise<Anthropic.Messages.Message> {
  if (!AI_THINKING) return anthropic.messages.create(params)
  try {
    return await anthropic.messages.create({ ...params, thinking: { type: AI_THINKING } } as unknown as Anthropic.Messages.MessageCreateParamsNonStreaming)
  } catch (err) {
    const e = err as { status?: number; message?: string }
    if (e?.status !== 400 || !/thinking/i.test(String(e?.message ?? ''))) throw err
    console.error(`ai: thinking "${AI_THINKING}" recusado pela API — desligado: ${e.message}`)
    AI_THINKING = undefined
    return anthropic.messages.create(params)
  }
}

function textOf(content: Anthropic.Messages.ContentBlock[]): string {
  return content
    .filter((b): b is Anthropic.Messages.TextBlock => b.type === 'text')
    .map((b) => b.text)
    .join('\n')
    .trim()
}

// Runs a tool the model asked for and returns the text that goes back to it as
// the tool result. Only the tools that feed information back come through here —
// `mostrar_opcoes` and `oferecer_fechamento` end the turn instead.
async function runAiTool(tu: Anthropic.Messages.ToolUseBlock, chatId: string, pushName?: string): Promise<string> {
  // A throw in here would abort the whole turn and give the customer the
  // generic "technical problem" line. Returning the error as a tool result
  // instead lets the model recover inside the same conversation.
  try {
    const input = (tu.input ?? {}) as Record<string, unknown>
    if (tu.name === 'calcular_folha_adesivo') {
      const material = typeof input.material === 'string' && input.material.trim() ? input.material : undefined
      let produto = typeof input.produto === 'string' && input.produto.trim() ? input.produto : undefined
      // 25/12 (#72e778): metalizado com tinta branca cotado certo (R$ 29,90), e
      // depois do "Não, só isso" a Sophia chamou de novo sem o produto, "corrigiu"
      // pra papel adesivo e perguntou o material. O produto próprio da conversa
      // vale até o cliente escolher outro material.
      const salvo = produtoFolhaPorChat.get(chatId)
      if (produto && sheetVariantFor(produto, material)) produtoFolhaPorChat.set(chatId, { produto, at: Date.now() })
      else if (!produto && !material && salvo && Date.now() - salvo.at < NOVA_CONVERSA_GAP_MS) {
        produto = salvo.produto
        console.log(`folha: mantive "${salvo.produto}" no recálculo sem produto (chatId=${chatId})`)
      } else if (material && !produto) produtoFolhaPorChat.delete(chatId)
      return quoteSheetStickers(Number(input.largura_cm), Number(input.altura_cm), Number(input.quantidade), material, produto)
    }
    if (tu.name === 'calcular_adesivo_dtf') {
      return quoteDtfUv(Number(input.largura_cm), Number(input.altura_cm), Number(input.quantidade))
    }
    if (tu.name === 'calcular_cartela_tatuagem') {
      return quoteTattooCartela(
        Number(input.largura_cm),
        Number(input.altura_cm),
        Number(input.quantidade),
        typeof input.tamanho_cartela === 'string' && input.tamanho_cartela.trim() ? input.tamanho_cartela : undefined,
      )
    }
    if (tu.name === 'chamar_equipe') {
      const setor = typeof input.setor === 'string' ? input.setor.trim().slice(0, 40) : ''
      const motivo = typeof input.motivo === 'string' ? input.motivo.trim().slice(0, 150) : ''
      if (!EQUIPE_WHATSAPP) return 'Aviso automático desligado (EQUIPE_WHATSAPP vazio). Diga que a equipe vai ver a conversa e responder por aqui.'
      // 28/11 16:35: art, freight and the closed order were three separate
      // alerts for one order. Art and freight are to-dos of the quote: they go
      // together in the close alert (or in one alert after 15 minutes if the
      // customer does not close). A person, a sector, a rush deadline or
      // anything else still goes out at once.
      // 14/12 (pedido do dono): um aviso só, completo, no fim. A Sophia diz se
      // o cliente precisa da equipe pra seguir ("agora") ou se é algo que a
      // equipe confirma depois ("no_pedido"); sem isso, vale a regra antiga.
      const quando = input.quando === 'agora' || input.quando === 'no_pedido' ? input.quando : ''
      // 15/12 16h: "É urgente / amanhã" foi pro 0011 na hora, e o cliente
      // recebeu o agradecimento no meio do pedido. Agora o relay só deixa
      // sair na hora quando o cliente pediu gente, reclamou, cancelou ou disse
      // que é só isso; o resto fica pro relatório do fim.
      const ultimaDoCliente = semFraseDoAnuncio(mensagensDoCliente(chatId).slice(-1)[0] ?? '')
      const pedeAgora = AVISO_IMEDIATO.test(motivo) || AVISO_IMEDIATO.test(ultimaDoCliente) || FIM_DO_PEDIDO.test(ultimaDoCliente)
      const adiar = !pedeAgora && (quando === 'agora' || !!setor)
      if (adiar) console.log(`aviso-equipe: ${chatId} — "${motivo.slice(0, 60)}" fica pro relatório do fim (cliente não pediu atendente)`)
      const praDepois = adiar || (quando ? quando === 'no_pedido' && !setor : !setor && !AVISO_IMEDIATO.test(motivo))
      // Logo depois de fechar, o que a Sophia anota vai no aviso do pedido que
      // ainda espera a ficha — ou fica de fora, se o aviso já saiu completo.
      const fechouHa = Date.now() - (recentlyClosed.get(chatId) ?? 0)
      if (praDepois && fechouHa < 30 * 60 * 1000) {
        const segurado = pedidoEsperandoFicha.get(chatId)
        if (segurado) {
          const curto = motivo.replace(/\s+/g, ' ').trim().slice(0, 70)
          segurado.motivo = segurado.motivo.includes(' | pendente: ') ? `${segurado.motivo}; ${curto}` : `${segurado.motivo} | pendente: ${curto}`
          salvarEspera()
          return 'Anotado no pedido que vai pra equipe. Diga ao cliente numa frase que a equipe confirma isso por aqui mesmo.'
        }
        // Já estava no aviso que saiu (a Sophia repetindo a arte ou o frete na
        // resposta do fechamento): não repete. Assunto novo depois de fechar
        // (trocou a entrega, por exemplo) vai como atualização do pedido.
        const enviado = avisoPedidoEnviado.get(chatId) ?? ''
        const assuntos = [ARTE_RE, /frete|motoboy|uber|correios|entrega|envio/i, /prazo|urgente|hoje|amanh/i, /boleto|parcel|50\s*%/i]
        if (assuntos.some((re) => re.test(motivo) && re.test(enviado))) {
          console.log(`aviso-equipe: ${chatId} acabou de fechar — "${motivo.slice(0, 60)}" já foi no aviso do pedido`)
          return 'Isso já foi junto no pedido que a equipe recebeu. Diga numa frase que eles confirmam por aqui mesmo.'
        }
        void avisarEquipe(chatId, pushName, `Atualização do pedido fechado: ${motivo}`, 'atualizacao')
        return 'Equipe avisada da mudança no pedido. Diga ao cliente numa frase que eles confirmam por aqui mesmo.'
      }
      if (praDepois) {
        anotarPendencia(chatId, motivo, pushName)
        return 'Anotado pra equipe (vai junto no aviso do pedido). Diga ao cliente numa frase que a equipe confirma isso por aqui mesmo.'
      }
      // 13/12 20h38: "Obrigado" right after closing sent a third alert in 35
      // seconds, repeating the order. Inside 30 minutes of a close, with an
      // alert already out in the last 10, only something new goes.
      {
        const fechou = recentlyClosed.get(chatId)
        let ultimo = 0
        for (const [k, t] of ultimoAviso) if (k.startsWith(`${chatId}|`) && t > ultimo) ultimo = t
        const novo = /cadastro|cancel|reclama|urgente|atendente|falar com|troca|erro|errad|mud(a|ou|ar)|alter/i.test(motivo) || !!setor
        if (fechou && Date.now() - fechou < 30 * 60 * 1000 && Date.now() - ultimo < 10 * 60 * 1000 && !novo) {
          console.log(`aviso-equipe: ${chatId} acabou de fechar e a equipe já foi avisada — não repeti`)
          return 'A equipe já recebeu o pedido completo há pouco. Diga numa frase que eles já estão com tudo e respondem por aqui.'
        }
      }
      // 15/12 15h30: dois avisos em 7 segundos e a pergunta do cliente
      // ("Antes de fechar o pedido…") ficou sem resposta.
      {
        let ultimo = 0
        for (const [k, t] of ultimoAviso) if (k.startsWith(`${chatId}|`) && t > ultimo) ultimo = t
        if (Date.now() - ultimo < 3 * 60 * 1000 && !/reclama|cancel/i.test(`${motivo} ${ultimaDoCliente}`)) {
          console.log(`aviso-equipe: ${chatId} avisado há menos de 3 min — não repeti`)
          return 'A equipe acabou de receber tudo desta conversa. Não chame de novo: responda direto o que o cliente acabou de dizer.'
        }
      }
      void avisarEquipe(chatId, pushName, [setor && `[${setor}]`, motivo].filter(Boolean).join(' ') || undefined, setor)
      if (semResumo(chatId))
        return `Anotado pra equipe${setor ? ` (setor: ${setor})` : ''}. Diga ao cliente numa frase curta que já passou pra equipe e que alguém continua com ele aqui mesmo, nesta conversa. Não agradeça: logo depois da sua resposta o sistema manda o agradecimento.`
      return `Equipe avisada${setor ? ` (setor: ${setor})` : ''}. Diga ao cliente numa frase curta que já passou pra equipe. Não diga que respondem por aqui nem agradeça: logo depois da sua resposta o sistema manda o agradecimento com o botão pra ele falar direto com o atendente.`
    }
    if (tu.name === 'buscar_catalogo') {
      const qtd = Number(input.quantidade)
      return searchCatalog(typeof input.termo === 'string' ? input.termo : '', Number.isFinite(qtd) && qtd > 0 ? qtd : undefined)
    }
    if (tu.name === 'comparar_precos') {
      return compararPrecos(
        typeof input.produto === 'string' ? input.produto : '',
        Number(input.largura_cm),
        Number(input.altura_cm),
        Number(input.quantidade),
      )
    }
    if (tu.name === 'calcular_revista_folha') {
      return calcularRevistaFolha(
        Number(input.largura_cm),
        Number(input.altura_cm),
        Number(input.paginas),
        Number(input.quantidade),
        Number(input.gramas_miolo) || 115,
        Number(input.gramas_capa) || undefined,
        typeof input.cores === 'string' ? input.cores : '4x4',
      )
    }
    if (tu.name === 'calcular_metro_quadrado') {
      return calcularMetroQuadrado(
        typeof input.produto === 'string' ? input.produto : '',
        Number(input.largura_cm),
        Number(input.altura_cm),
        Number(input.quantidade) || 1,
        Array.isArray(input.opcoes) ? input.opcoes.filter((o: unknown): o is string => typeof o === 'string') : [],
      )
    }
    if (tu.name === 'salvar_nota_cliente') {
      return salvarNotaCliente(chatId, typeof input.nota === 'string' ? input.nota : '')
    }
    if (tu.name === 'calcular_motoboy') {
      const texto = await cotarMotoboy(input as EnderecoMotoboy, clientes[chatId]?.ficha)
      if (texto.startsWith('MOTOBOY CALCULADO')) motoboyCotado.set(chatId, { cep: enderecoParaMotoboy(input as EnderecoMotoboy, clientes[chatId]?.ficha).cep ?? '', at: Date.now() })
      return texto
    }
    if (tu.name === 'calcular_frete') {
      const cep = typeof input.cep === 'string' || typeof input.cep === 'number' ? String(input.cep) : ''
      const texto = await cotarFrete(cep, Number(input.valor_pedido), Array.isArray(input.itens) ? (input.itens as ItemFrete[]) : [])
      if (texto.startsWith('FRETE CALCULADO')) freteCotado.set(chatId, { cep: cep.replace(/\D/g, ''), at: Date.now() })
      return texto
    }
    // Unknown tool name: say so plainly rather than silently running a search
    // with an empty term, which returns noise the model then quotes.
    console.error(`runAiTool: ferramenta desconhecida "${tu.name}"`)
    return `Ferramenta "${tu.name}" não existe. Use buscar_catalogo para consultar produtos e preços.`
  } catch (err) {
    console.error(`runAiTool: ${tu.name} falhou:`, err)
    return 'A consulta falhou por um erro interno. Não invente preço nem características: peça desculpas ao cliente e diga que a equipe confirma essa informação.'
  }
}

// The instructions say every choice goes in buttons/lists, but when it is the
// customer who asks ("valor do papel seda?", "quais tamanhos tem?") the model
// kept answering with the whole price table and "qual tamanho e quantidade?"
// in text — seen in tests on 30/09 even after the rule was spelled out. This
// spots a reply that ends by asking the customer to pick, so the model gets
// one chance to resend it through mostrar_opcoes before it goes out.
const PALAVRA_DE_ESCOLHA =
  /\b(quantidade|quantas|unidades|tamanhos?|formatos?|pap[eé]is|papel|materia(l|is)|cor(es)?|impress[ãa]o|acabamentos?|linhas?|modelos?|op[çc](ão|ões)|vers(ão|ões)|prefere|gramatura)\b/i
function pedeEscolhaEmTexto(text: string): boolean {
  const linhas = text.split('\n').map((l) => l.trim()).filter(Boolean)
  const ultima = linhas[linhas.length - 1] ?? ''
  if (!ultima.includes('?')) return false
  // Closing and wrap-up questions have their own path (oferecer_fechamento).
  if (/fech(o|amos|ar)\b|seguir com (esse|o) pedido|ajustar algo|mais alguma coisa|posso (te )?ajudar/i.test(ultima)) return false
  const itens = linhas.filter((l) => /^([•\-*]|\d+[.)])\s/.test(l)).length
  if (itens >= 2 && PALAVRA_DE_ESCOLHA.test(text)) return true
  if (/\bou\b/i.test(ultima) && PALAVRA_DE_ESCOLHA.test(ultima)) return true
  if (/\bqua(l|is) (voc[êe] )?prefere\b|\bqual dess[ae]s?\b|\bqual del[ae]s\b/i.test(ultima) && PALAVRA_DE_ESCOLHA.test(text)) return true
  return /\b(quantas unidades|qual (tamanho|cor|papel|material|acabamento|linha|modelo|quantidade|impress[ãa]o))\b/i.test(ultima)
}

const CONSULTA_REPETIDA =
  '[Aviso do sistema] Você já fez exatamente esta consulta nesta resposta, e o resultado é o mesmo que já recebeu — ele não muda. ' +
  'Não consulte de novo: responda ao cliente agora com o que já tem. Se dois números não fecham entre si, não escolha um: ' +
  'diga que a equipe confirma o valor antes de fechar.'

// The quote the model writes ends with its own closing question ("Fecho assim
// ou quer ajustar algo?") and the close buttons then arrived with a second one
// ("Fechamos assim?") — two confirmation questions back to back on every quote.
// A button message needs a body text anyway, so the model's question becomes
// that body instead of being asked twice.
// The order total in a quote the model wrote: the value after "total", or
// the only R$ value in the text. Anything else is ambiguous and left out.
function valorDoOrcamento(texto: string): number | undefined {
  const num = (s: string) => Number(s.replace(/\./g, '').replace(',', '.'))
  const total = texto.match(/total[^R\n]{0,25}R\$\s*([\d.]+,\d{2})/i)
  if (total) return num(total[1])
  const todos = [...texto.matchAll(/R\$\s*([\d.]+,\d{2})/g)]
  return todos.length === 1 ? num(todos[0][1]) : undefined
}

// "Sim", "ok", "fecha assim" right after a quote that asked "Fecho assim?" is
// the same as tapping "Fechar pedido". On 18/10 a "Fecha assim" by text got a
// new "Posso seguir com esse pedido?" and the customer had to tap anyway.
const APROVACAO = /^(sim|ok|okay|pode( ser| fechar| seguir| mandar)?|fecha(do|r| assim| sim)?|isso( mesmo)?|beleza|blz|perfeito|bora|vamos( fechar)?|quero|confirm(o|ado)|show|top|certo|combinado|👍)\b/i
// Only a pure approval counts. On 09/11 "Quero colorido frente e verso", sent
// after "Fecho assim ou quer ajustar algo?", was an adjustment, but it starts
// with "quero" and was taken as "Fechar pedido": the team got the order and the
// customer never got the new quote. Whatever follows the approval word has to
// be filler ("quero sim", "pode fechar", "fecha assim então") or it goes to Sophia.
const APROVACAO_RESTO = /^(\s+(sim|assim|pode|fechar|fecha|seguir|mandar|ent[aã]o|mesmo|isso|esse|este|obrigad[oa]|por favor|pfv|pf|ok|certo|vamos|bora|pedido))*[\s!.,👍🙏]*$/i
function aprovouPorTexto(chatId: string, texto: string, seq: number): boolean {
  const t = texto.trim().toLowerCase()
  if (!t || t.length > 40 || t.includes('?')) return false
  const m = t.match(APROVACAO)
  if (!m || !APROVACAO_RESTO.test(t.slice(m[0].length))) return false
  const fechado = recentlyClosed.get(chatId)
  if (fechado && fechouAgora(chatId)) return false
  const saidas = log.filter((e) => e.chatId === chatId && e.direction === 'out' && (e.seq ?? 0) < seq).slice(-2)
  const ultima = saidas[saidas.length - 1]
  // Last line of what was sent, skipping the "[button]" line a button message logs.
  const pergunta = ultima?.text.split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('[')).pop() ?? ''
  if (!pergunta.endsWith('?') || !PERGUNTA_DE_FECHAMENTO.test(pergunta)) return false
  return saidas.some((e) => /R\$\s*\d/.test(e.text)) && !saidas.some((e) => /equipe[^.\n]{0,60}confirm|confirm[^.\n]{0,60}equipe/i.test(e.text))
}

function valorDaConversa(chatId: string): { valor: number; produto?: string; at: number } | undefined {
  const saidas = log.filter((e) => e.chatId === chatId && e.direction === 'out').slice(-6).reverse()
  for (const e of saidas) {
    const todos = [...e.text.matchAll(/R\$\s*([\d.]+,\d{2})/g)]
    if (!todos.length) continue
    const valor = toNumber(todos[todos.length - 1][1])
    if (Number.isFinite(valor) && valor > 0) return { valor, at: Date.now() }
  }
  return undefined
}

// 28/11 14:41: "Ok" to the payment answer, and Sophia said the order was
// "encaminhado" — no close, no alert. A bare yes after payment talk, with a
// quote in the conversation, now gets the close buttons.
function okDepoisDoPagamento(chatId: string, texto: string, seq: number): boolean {
  const t = texto.trim().toLowerCase()
  if (!/^(ok|okay|sim|beleza|blz|certo|combinado|perfeito|pode ser|show|t[aá] bom|entendi)[\s!.,👍🙏]*$/.test(t)) return false
  const fechado = recentlyClosed.get(chatId)
  if (fechado && fechouAgora(chatId)) return false
  const saidas = log.filter((e) => e.chatId === chatId && e.direction === 'out' && (e.seq ?? 0) < seq).slice(-4)
  const ultima = saidas[saidas.length - 1]
  // "cartão" alone is the product (business cards): 28/11 15:15 a "Sim" to
  // "é o desenho completo do cartão?" got the close buttons.
  const PAGTO = /\bpix\b|pagamento|pagar|cart[aã]o de cr[eé]dito|link de pagamento/i
  if (!ultima || !PAGTO.test(ultima.text)) return false
  // "...desde que o pagamento e a arte sejam aprovados. Você já tem a arte?"
  // mentions payment too: a "sim" there answers the art question.
  const q = ultimaPergunta(ultima.text)
  if (q.endsWith('?') && !(PAGTO.test(q) || /fech/i.test(q))) return false
  return saidas.some((e) => /R\$\s*\d/.test(e.text))
}

// "Fechar o pedido", "pode fechar", "quero fechar" typed after a quote. The
// customer is explicit here, so a "a equipe confirma" in the quote does not
// block it (28/11 13:48: a payment answer said the team confirms installments,
// and the typed close went to the model, which closed without the alert).
function pediuParaFechar(chatId: string, texto: string, seq: number): boolean {
  const t = texto.trim()
  if (!/^(quero |pode |vamos |pode sim,? )?(fechar|fecha|fechamos|fechado)\b[\s!.,👍]*(o pedido|assim|esse pedido)?[\s!.,👍]*$/i.test(t)) return false
  const fechado = recentlyClosed.get(chatId)
  if (fechado && fechouAgora(chatId)) return false
  const saidas = log.filter((e) => e.chatId === chatId && e.direction === 'out' && (e.seq ?? 0) < seq).slice(-4)
  return saidas.some((e) => /R\$\s*\d/.test(e.text))
}

const PERGUNTA_DE_FECHAMENTO = /fech(o|e|amos|ar)\b|seguir com (esse|o) pedido|seguimos|ajustar algo|posso seguir/i
function separarFechamento(text: string): { corpo: string; pergunta?: string } {
  const linhas = text.split('\n')
  let i = linhas.length - 1
  while (i >= 0 && !linhas[i].trim()) i--
  if (i < 0) return { corpo: text }
  const ultima = linhas[i].trim()
  if (!ultima.endsWith('?')) return { corpo: text }
  // The question can be a line of its own or the tail of the last paragraph
  // ("...sai R$ 84,00. Fecho assim ou quer ajustar algo?").
  const corte = Math.max(ultima.lastIndexOf('. '), ultima.lastIndexOf('! '), ultima.lastIndexOf('* '))
  const pergunta = (corte >= 0 ? ultima.slice(corte + 2) : ultima).trim()
  const antes = corte >= 0 ? ultima.slice(0, corte + 1).trim() : ''
  if (pergunta.length > 120 || !PERGUNTA_DE_FECHAMENTO.test(pergunta)) return { corpo: text }
  const corpo = [...linhas.slice(0, i), antes].join('\n').trim()
  // A quote that is nothing but the question keeps it, or no quote would go out.
  if (!corpo) return { corpo: text }
  return { corpo, pergunta: pergunta.replace(/\*/g, '') }
}

// "[40x60cm] [60x90cm] [70x100cm]" — options written as bracketed text, the
// model imitating buttons. On 04/10 the banner sizes went out like this and the
// customer answered "Modo botão". pedeEscolhaEmTexto() misses it (no question
// mark on that line), and asking the model to redo it costs a whole extra call,
// so the brackets are turned into a real list right here.
function opcoesEntreColchetes(text: string): { intro: string; pergunta?: string; opcoes: string[] } | null {
  const linhas = text.split('\n').map((l) => l.trim())
  const naoVazias = linhas.map((l, idx) => ({ l, idx })).filter((x) => x.l)
  if (!naoVazias.length) return null
  const ehColchetes = (l: string) => /^(\[[^\[\]]{1,24}\]\s*){2,10}$/.test(l)
  const ult = naoVazias[naoVazias.length - 1]
  const pen = naoVazias[naoVazias.length - 2]
  let alvo = ult
  let pergunta: string | undefined
  if (!ehColchetes(ult.l)) {
    // The brackets may be followed by the question itself ("Qual tamanho?").
    if (!pen || !ehColchetes(pen.l) || !ult.l.endsWith('?') || ult.l.length > 100) return null
    alvo = pen
    pergunta = ult.l
  }
  const opcoes = [...alvo.l.matchAll(/\[([^\[\]]{1,24})\]/g)].map((m) => m[1].trim()).filter(Boolean)
  if (opcoes.length < 2 || new Set(opcoes.map((o) => o.toLowerCase())).size !== opcoes.length) return null
  return { intro: linhas.slice(0, alvo.idx).join('\n').trim(), pergunta, opcoes }
}

// "Qual papel você prefere?" after a bulleted or numbered list — the most common
// shape of a choice written as text. pedeEscolhaEmTexto() catches it and the
// model used to be called again just to resend the same list as buttons (8
// times on 04/10, one extra call each). When every item fits a button title,
// the list is turned into real options here, with no extra call. Anything that
// does not fit cleanly (long titles, repeated items, text after the question)
// returns null and the text goes out as written.
const MARCADOR_LISTA = /^(?:[•\-*–]|\d{1,2}[.)]|\d️?⃣|🔟)\s*/u
function opcoesEmLista(text: string): { intro: string; pergunta: string; opcoes: Array<{ titulo: string; descricao?: string; valor: string }> } | null {
  const linhas = text.split('\n').map((l) => l.trim())
  let fim = linhas.length - 1
  while (fim >= 0 && !linhas[fim]) fim--
  if (fim < 1) return null
  const pergunta = linhas[fim].replace(/\*/g, '').trim()
  if (!pergunta.endsWith('?') || pergunta.length > 120 || MARCADOR_LISTA.test(pergunta)) return null
  let i = fim - 1
  while (i >= 0 && !linhas[i]) i--
  const itens: string[] = []
  while (i >= 0 && linhas[i] && MARCADOR_LISTA.test(linhas[i])) {
    itens.unshift(linhas[i])
    i--
  }
  if (itens.length < 2 || itens.length > 10) return null
  const opcoes = []
  for (const bruto of itens) {
    const limpo = bruto.replace(MARCADOR_LISTA, '').replace(/\*/g, '').trim()
    if (!limpo) return null
    const corte = limpo.match(/\s+[—–-]\s+|:\s+|\s+\(/)
    let titulo = limpo
    let descricao: string | undefined
    if (corte && corte.index !== undefined && corte.index > 0) {
      titulo = limpo.slice(0, corte.index).trim()
      descricao = limpo.slice(corte.index + corte[0].length).replace(/\)$/, '').trim() || undefined
    }
    if (titulo.length > 20) return null
    opcoes.push({ titulo, descricao: descricao?.slice(0, 72), valor: limpo })
  }
  if (new Set(opcoes.map((o) => o.titulo.toLowerCase())).size !== opcoes.length) return null
  // Up to 3 options go out as buttons, which show only the title: when the
  // items carry details (prices, explanations), keep the list in the text
  // above the buttons so nothing the model wrote is lost.
  const comDetalhe = opcoes.length <= 3 && opcoes.some((o) => o.descricao)
  return { intro: linhas.slice(0, comDetalhe ? fim : i + 1).join('\n').trim(), pergunta, opcoes }
}

// 13/12 22h50: "Como você quer receber o pedido?" seguida de "• Retirar no
// escrit. / • Shopping Oiapoque / • Motoboy/Uber / • Correios" saiu como texto
// — a pergunta vinha antes da lista, e só o formato "lista e depois pergunta"
// virava botões. Este é o outro formato: a pergunta e, no fim, os itens.
function opcoesDepoisDaPergunta(text: string): { intro: string; pergunta: string; opcoes: Array<{ titulo: string; descricao?: string; valor: string }> } | null {
  const linhas = text.split('\n').map((l) => l.trim())
  let i = linhas.length - 1
  while (i >= 0 && !linhas[i]) i--
  const itens: string[] = []
  while (i >= 0 && linhas[i] && MARCADOR_LISTA.test(linhas[i])) {
    itens.unshift(linhas[i])
    i--
  }
  if (itens.length < 2 || itens.length > 10) return null
  while (i >= 0 && !linhas[i]) i--
  if (i < 0) return null
  const ultimaAntes = linhas[i].replace(/\*/g, '').trim()
  const q = ultimaAntes.lastIndexOf('?')
  if (q < 0 || ultimaAntes.length - q > 3) return null
  const corte = Math.max(ultimaAntes.lastIndexOf('. ', q), ultimaAntes.lastIndexOf('! ', q))
  const pergunta = (corte >= 0 ? ultimaAntes.slice(corte + 2) : ultimaAntes).trim()
  if (pergunta.length > 120) return null
  const limite = itens.length <= 3 ? 20 : 24
  const opcoes: Array<{ titulo: string; descricao?: string; valor: string }> = []
  for (const bruto of itens) {
    const limpo = bruto.replace(MARCADOR_LISTA, '').replace(/\*/g, '').trim()
    if (!limpo) return null
    const c = limpo.match(/\s+[—–-]\s+|:\s+|\s+\(/)
    let titulo = limpo
    let descricao: string | undefined
    if (c && c.index !== undefined && c.index > 0) {
      titulo = limpo.slice(0, c.index).trim()
      descricao = limpo.slice(c.index + c[0].length).replace(/\)$/, '').trim() || undefined
    }
    if (titulo.length > limite) return null
    opcoes.push({ titulo, descricao: descricao?.slice(0, 72), valor: limpo })
  }
  if (new Set(opcoes.map((o) => o.titulo.toLowerCase())).size !== opcoes.length) return null
  const antes = [...linhas.slice(0, i), corte >= 0 ? ultimaAntes.slice(0, corte + 1) : ''].join('\n').trim()
  return { intro: antes, pergunta, opcoes }
}

// "Qual você prefere: 80x200cm ou 100x200cm?" — the options inside the closing
// question itself. Only the unambiguous shape is split: a colon (or "entre")
// followed by short items joined by commas and "ou". Everything before the
// question is kept as written, so an explanation is never lost.
function opcoesNaPergunta(text: string): { intro: string; pergunta: string; opcoes: Array<{ titulo: string; valor: string }> } | null {
  const linhas = text.split('\n').map((l) => l.trim())
  let fim = linhas.length - 1
  while (fim >= 0 && !linhas[fim]) fim--
  if (fim < 0) return null
  const ultima = linhas[fim].replace(/\*/g, '').trim()
  // The question may close a paragraph: "...fica R$ 359. Qual prefere: A ou B?"
  const corte = Math.max(ultima.lastIndexOf('. '), ultima.lastIndexOf('! '))
  const pergunta = (corte >= 0 ? ultima.slice(corte + 2) : ultima).trim()
  if (!pergunta.endsWith('?')) return null
  const m = pergunta.match(/(?::|\bentre)\s+(.+)\?$/i)
  if (!m) return null
  const partes = m[1]
    .split(/\s*,\s*|\s+ou\s+/i)
    .map((x) => x.replace(/^(o|a|os|as|um|uma)\s+/i, '').trim())
    .filter(Boolean)
  if (partes.length < 2 || partes.length > 10 || partes.some((x) => x.length > 20)) return null
  if (new Set(partes.map((x) => x.toLowerCase())).size !== partes.length) return null
  const intro = [...linhas.slice(0, fim), corte >= 0 ? ultima.slice(0, corte + 1) : ''].join('\n').trim()
  return { intro, pergunta, opcoes: partes.map((x) => ({ titulo: x, valor: x })) }
}

// A reply cut by the output limit ends mid-sentence: on 04/10 a quote went out
// ending in "Ou" and the customer had to ask "Ou?" six minutes later. Drop the
// dangling fragment so what goes out is at least whole.
function semFraseCortada(text: string): string {
  const linhas = text.split('\n')
  while (linhas.length > 1) {
    const ultima = linhas[linhas.length - 1].trim()
    if (ultima && /[.!?…:*)\]\d]$/.test(ultima)) break
    linhas.pop()
  }
  return linhas.join('\n').trim()
}

// "Oi", "olá, tudo bem?", "bom dia!", "boa tarde Sophia" — a greeting and
// nothing else. Anything with a request in it ("oi, quero banner") is not one.
const SAUDACAO = /^(oi+e?|ol[aá]+|opa|e a[ií]|eai|hey|hello|hi|bom dia|boa tarde|boa noite|tudo bem|td bem|tudo bom|como vai|sophia|quick|gr[aá]fica|pes+oal|amig[oa]|moc[ao])$/
// The whole message must be the ad's generic text; "vi o anúncio do banner,
// quanto custa?" names a product and goes on as usual.
const MENSAGEM_PADRAO_ANUNCIO = /^(?=.*(anuncio|interesse|informac))(ola|oi|bom dia|boa tarde|boa noite)?[\s!,.]*(?=\S)((vi (seu|o) anuncio|tenho interesse)[\s,.!]*(e )?)?(((gostaria|queria|quero)( de)? )?(saber )?mais informac(ao|oes)( sobre (os produtos|o produto|isso|esse produto|o anuncio))?)?[\s!.]*$/

function ehSaudacao(texto: string): boolean {
  const partes = normalize(texto)
    .replace(/[^a-z\s]/g, ' ')
    .split(/\s+/)
    .filter(Boolean)
  if (!partes.length || partes.length > 8) return false
  // 22/12 (Thales): "Ola bom diaa" não foi visto como cumprimento e foi pra IA,
  // que cumprimentou de novo. Letra repetida ("diaa", "boaa") vale igual.
  return soCumprimentos(partes) || soCumprimentos(partes.map((w) => w.replace(/(.)\1+/g, '$1')))
}
function soCumprimentos(partes: string[]): boolean {
  // Greedy left-to-right: every word must belong to some greeting phrase.
  let i = 0
  while (i < partes.length) {
    const tres = partes.slice(i, i + 3).join(' ')
    const dois = partes.slice(i, i + 2).join(' ')
    if (SAUDACAO.test(tres)) i += 3
    else if (SAUDACAO.test(dois)) i += 2
    else if (SAUDACAO.test(partes[i])) i += 1
    else return false
  }
  return true
}

// 15/12 (pedido do dono): perfil salvo como "Secretária", nome de empresa ou
// abreviação recebia "Boa tarde, Secretária". Isso não é nome de pessoa.
const NAO_E_NOME = new Set(
  ('secretaria secretario recepcao recepcionista comercial financeiro vendas venda atendimento contato contatos sac suporte ' +
    'administrativo administracao adm compras marketing rh escritorio empresa loja lojas grafica papelaria distribuidora ' +
    'mercado supermercado padaria acougue farmacia drogaria clinica consultorio odonto laboratorio academia studio estudio ' +
    'salao barbearia oficina auto construtora imobiliaria advocacia contabilidade escola colegio creche igreja paroquia ' +
    'ministerio associacao instituto fundacao prefeitura buffet restaurante lanchonete pizzaria hamburgueria doceria doces ' +
    'bolos confeitaria cafe cafeteria bar distribuidor moda boutique pet petshop eventos festas decoracao personalizados ' +
    'cliente gerente diretor diretora diretoria coordenacao coordenador coordenadora supervisor supervisora dono dona ' +
    'dr dra doutor doutora prof profa professor professora pastor pastora tio tia vendedor vendedora representante ' +
    'comprador compradora assistente gestor gestora ceo grupo ltda eireli mei cia')
    .split(' '),
)
const MARCA_DE_EMPRESA = /\b(ltda|eireli|mei|s\/?a|cia|com[eé]rcio|ind[uú]stria|servi[cç]os|solu[cç][oõ]es|group|store|shop)\b|[&@\d]/i
function primeiroNome(nome?: string): string {
  const cheio = (nome ?? '').trim()
  const n = cheio.split(/\s+/)[0] ?? ''
  // Profile names like "~", "Loja 123" or emoji-only are not a name to greet.
  if (!/^[A-Za-zÀ-ÿ]{2,}$/.test(n)) return ''
  if (NAO_E_NOME.has(normalize(n))) return ''
  if (MARCA_DE_EMPRESA.test(cheio)) return ''
  // Abreviação: "JR", "MJ", "ABC Brindes".
  if (n.length <= 3 && n === n.toUpperCase()) return ''
  return n.charAt(0).toUpperCase() + n.slice(1).toLowerCase()
}
// O nome pra chamar o cliente: o que ele disse, o da ficha, o do perfil.
function nomeDoCliente(chatId: string, pushName?: string): string {
  const c = clientes[chatId]
  return primeiroNome(c?.nomeDito) || primeiroNome(c?.ficha?.nome) || primeiroNome(c?.nome || pushName)
}
// A Sophia perguntou o nome (saudação sem nome) e o cliente respondeu.
const PERGUNTOU_NOME = /com quem eu falo|como posso te chamar|qual (é )?o seu nome|qual seu nome/i
function nomeRespondido(texto: string): string {
  const t = texto.trim().replace(/[.!😊🙂]+$/u, '')
  const m = /^(?:(?:oi|ol[aá]|bom dia|boa tarde|boa noite|tudo bem|tudo [oó]timo)(?:,? e (?:voc[eê]|vc))?[,!?]?\s+)*(meu nome [eé]|me chamo|aqui [eé](?: a| o)?|sou(?: a| o)?|[eé](?: a| o)?|pode me chamar de)?\s*([A-Za-zÀ-ÿ]{2,}(?:\s+[A-Za-zÀ-ÿ]{2,}){0,3})$/i.exec(t)
  if (!m) return ''
  const nome = m[2]
  // Sem "meu nome é"/"sou": só uma resposta curta que não seja frase comum.
  if (!m[1] && (nome.split(/\s+/).length > 3 || nome.split(/\s+/).some((w) => NAO_E_RESPOSTA_DE_NOME.has(normalize(w))))) return ''
  return primeiroNome(nome) ? nome : ''
}
const NAO_E_RESPOSTA_DE_NOME = new Set(
  ('sim nao ok okay obrigado obrigada valeu quero queria preciso gostaria tenho pode posso um uma uns umas o a os as ' +
    'banner cartao cartoes adesivo adesivos panfleto panfletos orcamento valor preco tudo bem bom boa oi ola beleza certo ' +
    'isso saber fazer ver mais quanto qual como onde quando favor por para pra pro me meu minha voce vc')
    .split(' '),
)

// Carrossel de abertura sem chamar a IA. As famílias mais pedidas têm os
// modelos fixos (títulos exatos da busca, os mesmos de instrucoes.md), então
// a primeira pergunta sai daqui, de graça, e a conversa segue no Haiku.
// Só quando o cliente não disse modelo, tamanho nem quantidade (sem dígitos).
// 14/12: families with many models first get one question that narrows the
// carousel (asked by the owner): cartão and panfleto pick a price range here,
// with no model call. Banner, botton and small families go straight to the
// carousel, since customers do not know the banner names apart.
type GrupoTriagem = {
  titulo: string
  descricao?: string
  valor: string
  modelos: string[]
  pergunta?: string
  // Um produto só: manda a foto dele e segue como um modelo tocado no carrossel.
  produto?: string
  // Legenda diferente pra um modelo dentro deste grupo.
  descricoes?: Record<string, string>
}
const CARROSSEL_ABERTURA: Array<{
  re: RegExp
  pergunta: string
  opcoes: Array<{ titulo: string; produto: string; descricao: string }>
  triagem?: { pergunta: string; grupos: GrupoTriagem[] }
}> = [
  {
    re: /panflet|flyer|folheto/i,
    pergunta: 'Qual tipo de panfleto você prefere?',
    opcoes: [
      { titulo: 'Promocional', produto: 'Panfletos, Flyers e Folhetos - Promocional', descricao: 'O mais em conta, pra distribuir' },
      { titulo: 'Tradicional', produto: 'Panfletos, Flyers e Folhetos - Tradicional', descricao: 'Papel um pouco mais firme' },
      { titulo: 'Premium', produto: 'Panfletos, Flyers e Folhetos - Premium', descricao: 'Encorpado, pra impressionar' },
      { titulo: 'Premium com Verniz', produto: 'Panfleto Premium - Verniz Localizado', descricao: 'Fosco 170g, brilho só em partes da arte' },
      { titulo: 'Folder 1 Dobra 90g', produto: 'Folder 1 Dobra - Promocional', descricao: 'Papel 90g, dobra ao meio' },
      { titulo: 'Folder 1 Dobra 115g', produto: 'Folder 1 Dobra - Tradicional', descricao: 'Papel 115g, dobra ao meio' },
      { titulo: 'Folder 2 Dobras 90g', produto: 'Folder 2 Dobras - Promocional', descricao: 'Papel 90g, duas dobras' },
      { titulo: 'Folder 2 Dobras 115g', produto: 'Folder 2 Dobras - Tradicional', descricao: 'Papel 115g, duas dobras' },
    ],
    // 15/12 (pedido do dono): os cinco tipos de uma vez, como no site, com o
    // papel de legenda. Premium segue passo a passo (PASSOS_PANFLETO); com
    // dobra mostra os folders e também o Promocional e o Tradicional, que têm
    // dobra como acabamento.
    triagem: {
      pergunta: 'Qual panfleto você procura?',
      grupos: [
        {
          titulo: 'Promocional',
          descricao: 'Couchê 90g',
          valor: 'Quero o panfleto Promocional, couchê 90g',
          modelos: [],
          produto: 'Panfletos, Flyers e Folhetos - Promocional',
        },
        {
          titulo: 'Tradicional',
          descricao: 'Couchê 115g',
          valor: 'Quero o panfleto Tradicional, couchê 115g',
          modelos: [],
          produto: 'Panfletos, Flyers e Folhetos - Tradicional',
        },
        { titulo: 'Premium', descricao: 'Couchê 150g ou 170g', valor: 'Quero um panfleto mais nobre', modelos: [] },
        {
          titulo: 'Com verniz localizado',
          descricao: 'Couchê fosco 170g',
          valor: 'Quero o panfleto com verniz localizado, couchê fosco 170g',
          modelos: [],
          produto: 'Panfleto Premium - Verniz Localizado',
        },
        {
          titulo: 'Com dobra',
          descricao: 'Couchê 90g e 115g',
          valor: 'Quero um panfleto com dobra',
          modelos: ['Promocional', 'Tradicional', 'Folder 1 Dobra 90g', 'Folder 1 Dobra 115g', 'Folder 2 Dobras 90g', 'Folder 2 Dobras 115g'],
          descricoes: {
            Promocional: 'Couchê 90g, com dobra no acabamento',
            Tradicional: 'Couchê 115g, com dobra no acabamento',
          },
          pergunta:
            'Com dobra temos o folder pronto, com 1 ou 2 dobras, e também o Promocional (90g) e o Tradicional (115g) com a dobra no acabamento. Se quiser um papel mais nobre com dobra, é só me dizer. Qual você prefere?',
        },
      ],
    },
  },
  {
    re: /\bbanner|\bbaner/i,
    pergunta: 'Qual modelo de banner você precisa?',
    opcoes: [
      { titulo: 'Banner', produto: 'Banner', descricao: 'Com bastão e cordinha' },
      { titulo: 'Lona / Backdrop', produto: 'Backdrop / Lona', descricao: 'Painel de evento, com ilhós' },
      { titulo: 'Roll Up', produto: 'Roll Up - 80x200cm', descricao: 'Retrátil, pra feira e evento' },
      { titulo: 'Wind Banner', produto: 'Wind Banner', descricao: 'Pra calçada e fachada' },
      { titulo: 'Faixa', produto: 'Faixa Personalizada', descricao: 'Comprida, pra fachada' },
    ],
  },
  {
    re: /cart(a|ã|o|õ)(o|e)s? de visita/i,
    pergunta: 'Qual modelo de cartão você prefere?',
    opcoes: [
      { titulo: 'Promocional', produto: 'Cartão de visita Promocional', descricao: 'O mais em conta' },
      { titulo: 'Premium', produto: 'Cartão de visita Premium', descricao: 'Laminação fosca, toque aveludado' },
      { titulo: 'Verniz Localizado', produto: 'Cartão de visita Verniz Localizado', descricao: 'Brilho só em partes da arte' },
      { titulo: 'Hot Stamping', produto: 'Cartão de visita Hot Stamping', descricao: 'Detalhe dourado ou prata' },
      { titulo: 'PVC', produto: 'Cartão de visita de PVC', descricao: 'Transparente, diferente' },
      { titulo: 'Express', produto: 'Cartão de visita Express', descricao: 'Pronto em 2 a 3 dias' },
      { titulo: 'Kraft', produto: 'Cartão de visita Papel Kraft', descricao: 'Visual rústico' },
      { titulo: 'Reciclato', produto: 'Cartão de visita Papel Reciclato', descricao: 'Sustentável' },
      { titulo: 'Holográfico', produto: 'Cartão de visita Holográfico', descricao: 'Efeito furta-cor' },
      // O Duplo saiu daqui em 30/12 (pedido do dono): sob consulta, só quando o
      // cliente pede ou descreve. Veja pedeCartaoDuplo em carrosselDeAbertura.
    ],
    triagem: {
      pergunta: 'Você prefere um cartão mais em conta ou mais sofisticado?',
      grupos: [
        { titulo: 'Mais em conta', valor: 'Quero um cartão de visita mais em conta', modelos: ['Promocional', 'Express'] },
        { titulo: 'Mais sofisticado', valor: 'Quero um cartão de visita mais sofisticado', modelos: ['Premium', 'Verniz Localizado', 'Hot Stamping'] },
        { titulo: 'Papel especial', valor: 'Quero um cartão de visita em papel especial', modelos: ['Kraft', 'Reciclato', 'PVC', 'Holográfico'] },
      ],
    },
  },
]

// Adesivo has too many products for one carousel: the use comes first, and
// the answer goes to the model, which already maps use → material and sends
// only the models that fit.
const TRIAGEM_ADESIVO = {
  re: /adesivo|sticker/i,
  ja: /papel|vinil|transparent|metaliz|hologr|recort|hotstamp|dourad|vitrine|piso|parede|jatead|blockout|perfurad|lacre|r[oó]tulo|etiqueta|redond|quadrad|cartela|folha|dtf|carro/i,
  pergunta: 'Pra que você vai usar o adesivo?',
  opcoes: [
    { titulo: 'Embalagem/produto', descricao: 'Lugar seco, sem contato com água', valor: 'Vou usar o adesivo em embalagem ou produto, em lugar seco' },
    { titulo: 'Vai molhar', descricao: 'Geladeira, área externa', valor: 'O adesivo vai ter contato com água ou umidade' },
    { titulo: 'Algo que se destaque', descricao: 'Metalizado, transparente, dourado', valor: 'Quero um adesivo que se destaque, com brilho ou efeito' },
    { titulo: 'Recortado, sem fundo', descricao: 'Só a arte em vinil, recortada', valor: 'Quero adesivo recortado em vinil, sem fundo (Adesivo Metro Quadrado - Plotter de Recorte)' },
    { titulo: 'Copo ou garrafa', descricao: 'Vinil à prova d\'água ou DTF UV', valor: 'O adesivo é pra copo ou garrafa' },
    { titulo: 'Roupa ou tecido (DTF)', descricao: 'DTF Têxtil, aplicado com calor', valor: 'Quero adesivo DTF Têxtil pra roupa ou tecido' },
    { titulo: 'Vitrine ou vidro', valor: 'O adesivo é pra vitrine ou vidro' },
    { titulo: 'Parede ou chão', valor: 'O adesivo é pra parede ou chão' },
    { titulo: 'Carro ou área grande', valor: 'O adesivo é pra carro ou área grande' },
    { titulo: 'Ainda não sei', descricao: 'Me ajuda a escolher', valor: 'Ainda não sei qual adesivo, me ajuda a escolher' },
  ],
}
// 13/12: quase todo adesivo sai da Folha Adesivo Personalizado — o formato
// vem do corte/meio-corte (redondo, quadrado, no contorno), e o material sai
// do uso. Essas respostas da pergunta de filtro mostram a foto da folha e a
// lista de materiais sem chamar a IA; vitrine, parede/chão e carro seguem
// com a IA, que tem produto próprio pra cada um.
const FOLHA_ADESIVO = 'Folha Adesivo Personalizado'
const MATERIAIS_FOLHA: Record<string, { titulo: string; descricao: string }> = {
  pb: { titulo: 'Papel adesivo brilho', descricao: 'O mais em conta, pra lugar seco' },
  pf: { titulo: 'Papel adesivo fosco', descricao: 'Sem reflexo, pra lugar seco' },
  co: { titulo: 'Couchê adesivo', descricao: 'Semibrilho, ótimo pra rótulo e etiqueta' },
  vb: { titulo: 'Vinil brilho', descricao: 'Resiste à água e dura mais' },
  vf: { titulo: 'Vinil fosco', descricao: 'Resiste à água, sem reflexo' },
  vt: { titulo: 'Vinil transparente', descricao: 'Sem fundo, aparece o que está atrás' },
  vm: { titulo: 'Vinil metalizado', descricao: 'Efeito prata que chama atenção' },
}
const usoAdesivo = (titulo: string): string => TRIAGEM_ADESIVO.opcoes.find((o) => o.titulo === titulo)!.valor
// 15/12: pra copo, a maioria escolhe o vinil (à prova d'água, mais em conta e
// pronto mais rápido). O DTF UV vem por último, como a opção de alto padrão.
const USO_COPO = usoAdesivo('Copo ou garrafa')
const DTF_UV_COPO = {
  titulo: 'DTF UV (alto relevo)',
  descricao: 'Com verniz e relevo, dura mais, custo maior',
  valor: 'Quero adesivo DTF UV pro copo ou garrafa',
}
const MATERIAIS_POR_USO: Record<string, string[]> = {
  [usoAdesivo('Embalagem/produto')]: ['pb', 'pf', 'co'],
  [usoAdesivo('Vai molhar')]: ['vb', 'vf', 'vt'],
  [USO_COPO]: ['vb', 'vf', 'vt', 'vm'],
  [usoAdesivo('Ainda não sei')]: ['pb', 'pf', 'co', 'vb', 'vf', 'vt', 'vm'],
}
// Cliente que já chega dizendo "adesivo pra copo" pula a pergunta do uso.
const ADESIVO_COPO_RE = /\bcopos?\b|garrafa|squeeze|caneca|tumbler|garrafinha/i
// 14/12: nem todo adesivo é a folha. "Algo que se destaque" mostra os
// produtos próprios em carrossel (metalizado e transparente com tinta branca,
// hotstamping); recorte e DTF seguem pra IA com o produto já nomeado.
const ADESIVO_DESTAQUE = {
  valor: TRIAGEM_ADESIVO.opcoes[2].valor,
  pergunta: 'Esses são os adesivos que mais chamam atenção. Qual combina com você?',
  opcoes: [
    { titulo: 'Metalizado', descricao: 'Vinil prata com tinta branca, corte no formato', produto: 'Adesivo Metalizado com Tinta Branca' },
    { titulo: 'Transparente', descricao: 'Sem fundo, com tinta branca, corte no formato', produto: 'Adesivo Transparente com Tinta Branca' },
    { titulo: 'Dourado ou prateado', descricao: 'Transparente com hotstamping ouro ou prata', produto: 'Adesivo Transparente com Hotstamping' },
  ],
}
function materiaisDaFolha(texto: string): Array<{ titulo: string; descricao: string; valor: string }> | undefined {
  const chaves = MATERIAIS_POR_USO[texto.trim()]
  if (!chaves) return undefined
  const materiais = chaves.map((k) => ({
    ...MATERIAIS_FOLHA[k],
    valor: `Adesivo na ${FOLHA_ADESIVO}, material ${MATERIAIS_FOLHA[k].titulo.toLowerCase()}`,
  }))
  return texto.trim() === USO_COPO ? [...materiais, DTF_UV_COPO] : materiais
}
function triagemAdesivo(texto: string): boolean {
  return !/\d/.test(texto) && TRIAGEM_ADESIVO.re.test(texto) && !TRIAGEM_ADESIVO.ja.test(texto)
}
function grupoDeProdutoUnico(texto: string): GrupoTriagem | undefined {
  const t = texto.trim()
  for (const fam of CARROSSEL_ABERTURA) {
    const g = fam.triagem?.grupos.find((x) => x.produto && x.valor === t)
    if (g) return g
  }
  return undefined
}
function respostaDeTriagem(texto: string): { pergunta: string; opcoes: Array<{ titulo: string; produto: string; descricao: string }> } | undefined {
  const t = texto.trim()
  for (const fam of CARROSSEL_ABERTURA) {
    const g = fam.triagem?.grupos.find((x) => x.valor === t)
    if (g)
      return {
        pergunta: g.pergunta ?? fam.pergunta,
        opcoes: fam.opcoes.filter((o) => g.modelos.includes(o.titulo)).map((o) => ({ ...o, descricao: g.descricoes?.[o.titulo] ?? o.descricao })),
      }
  }
  return undefined
}

function carrosselDeAbertura(texto: string): (typeof CARROSSEL_ABERTURA)[number] | undefined {
  if (/\d/.test(texto)) return undefined
  // Pediu o cartão duplo, que não está na lista → a IA segue com a ficha dele.
  if (pedeCartaoDuplo(texto)) return undefined
  const fam = CARROSSEL_ABERTURA.find((f) => f.re.test(texto))
  if (!fam) return undefined
  // Já disse o modelo ("panfleto promocional") → a IA segue direto pro produto.
  const t = normalize(texto)
  if (fam.opcoes.some((o) => o.titulo !== 'Banner' && t.includes(normalize(o.titulo)))) return undefined
  // A flyer with the finish already said (verniz, nobre, dobra) skips the
  // first question: PASSO_PANFLETO or the model takes it from there.
  if (fam.re.source.startsWith('panflet') && /verniz|nobre|caprich|sofistic|premium|dobra|folder|couch|fosco/.test(t)) return undefined
  return fam
}

// "Mais nobre" (asked on 14/12): the paper first, 150g or 170g fosco, then
// the finish that goes with it. Each step is a tap, no model call. The last
// tap ("folha") asks the deadline, like a model tapped in the carousel.
const PANFLETO_PREMIUM = 'Panfletos, Flyers e Folhetos - Premium'
const PASSOS_PANFLETO: Record<string, { foto?: string; pergunta: string; opcoes: Array<{ titulo: string; descricao?: string; valor: string }> }> = {
  'Quero um panfleto mais nobre': {
    foto: PANFLETO_PREMIUM,
    pergunta: 'No Premium temos dois papéis: o *couchê 150g* e o *couchê fosco 170g*, mais encorpado. Qual você prefere?',
    opcoes: [
      { titulo: 'Couchê 150g', descricao: 'Encorpado, com brilho natural', valor: 'Panfleto mais nobre, couchê 150g' },
      { titulo: 'Couchê fosco 170g', descricao: 'Mais encorpado, fosco', valor: 'Panfleto mais nobre, couchê fosco 170g' },
    ],
  },
  'Panfleto mais nobre, couchê 150g': {
    pergunta: 'Quer verniz brilho na frente e no verso? Deixa o acabamento ainda mais nobre.',
    opcoes: [
      { titulo: 'Com verniz brilho', descricao: 'Frente e verso', valor: 'Panfleto couchê 150g com verniz brilho frente e verso' },
      { titulo: 'Sem verniz', valor: `${PANFLETO_PREMIUM} — couchê 150g, sem verniz` },
    ],
  },
  'Panfleto mais nobre, couchê fosco 170g': {
    pergunta: 'Quer verniz localizado? O brilho fica só em partes da arte, como o logo.',
    opcoes: [
      { titulo: 'Verniz localizado', descricao: 'Brilho só em partes da arte', valor: 'Panfleto Premium - Verniz Localizado' },
      { titulo: 'Sem verniz', valor: `${PANFLETO_PREMIUM} — couchê fosco 170g, sem verniz` },
    ],
  },
}
const PANFLETO_FOLHAS = new Set([
  'Panfleto couchê 150g com verniz brilho frente e verso',
  `${PANFLETO_PREMIUM} — couchê 150g, sem verniz`,
  `${PANFLETO_PREMIUM} — couchê fosco 170g, sem verniz`,
  'Panfleto Premium - Verniz Localizado',
])
// Typed at the start of an item: "panfleto com dobra"/"quero folder" opens
// the folder cards; "panfleto mais nobre/premium" opens the paper step.
function atalhoPanfleto(texto: string): 'dobra' | 'nobre' | undefined {
  const t = normalize(texto)
  if (/\d/.test(t) || /verniz/.test(t)) return undefined
  if (/\bfolder|panflet\w* (com )?dobra|com dobra/.test(t)) return 'dobra'
  if (/panflet|flyer|folheto/.test(t) && /nobre|caprich|sofistic|premium|encorpad/.test(t)) return 'nobre'
  return undefined
}

// --- Item novo, carrinho do pedido e acompanhamento (13/12) ---
//
// On 13/12 an order of stickers + a banner closed with the banner alone: the
// sticker quote had fallen out of the 20-message history and the model
// "corrected" the total without it. When the customer starts another item,
// the last quote is kept here and goes into every turn until the order
// closes. "Novo pedido"/"mais um item" also start the product question again
// with the carousel, from here, with no model call (on 13/12 the model called
// chamar_equipe on "Novo pedido" and wrote "já avisei a equipe").
const NOVO_ITEM = /novo pedido|mais um item|incluir mais|outro (item|produto)|adicionar (mais|outro)|mais (um|algum) produto/i
const PERGUNTA_PROXIMO_ITEM = /pr[oó]ximo item|que mais|qual (o )?(outro|pr[oó]ximo) produto|o que (mais )?voc[eê] (precisa|quer)/i
const NOVO_ITEM_TTL_MS = 20 * 60 * 1000
const novoItemEm = new Map<string, number>()
const acompanhandoPedido = new Map<string, number>()
const itensDoPedido = new Map<string, { itens: string[]; at: number }>()
const ofertarAtendente = new Set<string>()
const PALAVRAS_SO_ITEM_NOVO = new Set(
  'quero queria gostaria vou fazer um uma sim ok beleza por favor pfv tambem e o a eu preciso de mais no na pedido item novo incluir adicionar outro produto agora isso so entao vamos la bora'.split(' '),
)

// 13/12 20h31: an "Olá" 20 minutes after the last test was taken as the same
// conversation and got no buttons. A greeting after 10 quiet minutes, or after
// an order was closed, opens a new conversation.
function conversaParada(chatId: string, seq: number): boolean {
  let ultima: LogEntry | undefined
  for (let i = log.length - 1; i >= 0; i--) {
    const e = log[i]
    if (e.chatId === chatId && (e.seq ?? 0) < seq) {
      ultima = e
      break
    }
  }
  if (!ultima) return true
  if (Date.now() - ultima.timestamp > 10 * 60 * 1000) return true
  const fechou = recentlyClosed.get(chatId)
  return fechou !== undefined && fechou >= ultima.timestamp - 5 * 60 * 1000
}

function ultimaSaidaAntes(chatId: string, seq: number): LogEntry | undefined {
  return log.filter((e) => e.chatId === chatId && e.direction === 'out' && (e.seq ?? 0) < seq).pop()
}
function comecaItemNovo(chatId: string, userText: string, seq: number): boolean {
  if (NOVO_ITEM.test(userText)) return true
  const ultima = ultimaSaidaAntes(chatId, seq)
  if (!ultima) return false
  const q = ultimaPergunta(ultima.text)
  return PERGUNTA_PROXIMO_ITEM.test(q) || (PERGUNTA_MAIS_ALGO.test(q) && /R\$\s*\d/.test(ultima.text))
}
// "Quero mais um item", "Novo pedido": no product named yet.
function soPedeItemNovo(userText: string): boolean {
  if (!NOVO_ITEM.test(userText)) return false
  return normalize(userText)
    .replace(/[^a-z0-9 ]/g, ' ')
    .split(/\s+/)
    .filter(Boolean)
    .every((w) => PALAVRAS_SO_ITEM_NOVO.has(w))
}
function novoItemRecente(chatId: string): boolean {
  const t = novoItemEm.get(chatId)
  return !!t && Date.now() - t < NOVO_ITEM_TTL_MS
}
// Where the item being added started: price is now shown only in the final
// summary (14/12), so an item is kept from the customer's own answers.
const inicioItemEm = new Map<string, number>()
function guardarItemDoPedido(chatId: string, seq: number): void {
  const desde = Math.max(inicioItemEm.get(chatId) ?? 0, inicioDaConversa(chatId, seq))
  inicioItemEm.set(chatId, Date.now())
  const orc = log
    .filter((e) => e.chatId === chatId && e.direction === 'out' && (e.seq ?? 0) < seq && /R\$\s*\d/.test(e.text) && /resumo|valor|total|fica(m)?\b/i.test(e.text))
    .pop()
  if (!orc || orc.timestamp < desde) {
    const respostas = log
      .filter((e) => e.chatId === chatId && e.direction === 'in' && (e.seq ?? 0) < seq && e.timestamp >= desde)
      // Taps are choices too ("[menu] Promocional", "[menu] 1000 unidades").
      // Greetings and messages set aside as late or repeated are not: on
      // 14/12 a midnight "Oi" became an order item.
      .map((e) => e.text.trim().replace(/^\[(menu|botão)\]\s*/, ''))
      .filter((t) => t && !/^[\[🛒⭐🙋📦]/u.test(t) && !NOVO_ITEM.test(t) && !ehSaudacao(t))
      .filter((t, i, todas) => todas.indexOf(t) === i)
    if (respostas.length < 2) return
    const texto = `Item (escolhas do cliente, sem valor ainda): ${respostas.join(' · ')}`.slice(0, 500)
    const atual = itensDoPedido.get(chatId)
    const itens = atual && Date.now() - atual.at < NOVA_CONVERSA_GAP_MS ? atual.itens : []
    if (!itens.includes(texto)) itens.push(texto)
    itensDoPedido.set(chatId, { itens: itens.slice(-6), at: Date.now() })
    console.log(`pedido: ${itens.length} item(ns) guardado(s) pelas escolhas do cliente (chatId=${chatId})`)
    return
  }
  // A quote of an order that already closed is not part of the next one.
  if ((recentlyClosed.get(chatId) ?? 0) > orc.timestamp) return
  const texto = orc.text.replace(/\n{2,}/g, '\n').trim().slice(0, 500)
  const atual = itensDoPedido.get(chatId)
  let itens = atual && Date.now() - atual.at < NOVA_CONVERSA_GAP_MS ? atual.itens : []
  // A summary replaces what was kept only when it lists at least as many
  // priced items: on 14/12 a summary that left the flyers out replaced them,
  // and the order lost an item.
  if (/resumo do pedido/i.test(texto)) {
    const precos = texto.split('\n').filter((l) => /R\$\s*\d/.test(l) && !/total|entrega|frete|desconto/i.test(l)).length
    if (precos >= itens.length) itens = []
  }
  if (!itens.includes(texto)) itens.push(texto)
  itensDoPedido.set(chatId, { itens: itens.slice(-6), at: Date.now() })
  console.log(`pedido: ${itens.length} item(ns) guardado(s) pro resumo final (chatId=${chatId})`)
}
// Os itens guardados que não aparecem num resumo do pedido. Um item conta como
// presente quando alguma palavra de produto dele (que existe nos títulos do
// catálogo) está no resumo.
const PALAVRAS_FORA_RESUMO = new Set(['papel', 'couche', 'personalizado', 'personalizada', 'colorido', 'frente', 'verso', 'unidades', 'prazo', 'normal', 'fechado', 'aberto', 'tradicional', 'promocional', 'premium', 'padrao', 'quero', 'ainda', 'tenho', 'item', 'escolhas', 'cliente', 'valor', 'pronta', 'sim', 'nao'])
function itensForaDoResumo(chatId: string, texto: string): string[] {
  if (!/resumo do pedido/i.test(texto)) return []
  const c = itensDoPedido.get(chatId)
  if (!c || Date.now() - c.at > NOVA_CONVERSA_GAP_MS) return []
  const radical = (w: string) => w.slice(0, 6)
  const doCatalogo = new Set<string>()
  for (const e of CATALOG_ENTRIES) if (e.api?.titulo) for (const w of normalize(e.api.titulo).split(/[^a-z0-9]+/)) if (w.length >= 4) doCatalogo.add(radical(w))
  const noResumo = new Set(normalize(texto).split(/[^a-z0-9]+/).filter((w) => w.length >= 4).map(radical))
  const fora: string[] = []
  for (const item of c.itens) {
    if (/resumo do pedido/i.test(item)) continue
    const produto = [...new Set(normalize(item).split(/[^a-z0-9]+/).filter((w) => w.length >= 4 && !PALAVRAS_FORA_RESUMO.has(w)).map(radical))].filter((w) => doCatalogo.has(w))
    if (produto.length && !produto.some((w) => noResumo.has(w))) fora.push(item.replace(/^Item \(escolhas do cliente, sem valor ainda\):\s*/, '').slice(0, 200))
  }
  return fora
}

function itensDoPedidoContext(chatId: string): string | undefined {
  const c = itensDoPedido.get(chatId)
  if (!c || Date.now() - c.at > NOVA_CONVERSA_GAP_MS) return undefined
  return (
    'Itens já montados neste pedido — continuam no pedido mesmo que tenham saído do histórico. Não refaça nem tire nenhum: ' +
    'no resumo final liste todos, cada um com o seu valor (calcule o de quem ainda não tem), junto com o item novo, e some o total.\n' +
    c.itens.map((t, i) => `Item ${i + 1}: ${t}`).join('\n')
  )
}

async function perguntarProduto(chatId: string, pergunta: string, replyTo?: string): Promise<void> {
  await sendAiOptions(
    chatId,
    {
      pergunta,
      opcoes: [
        { titulo: 'Cartão de visita', valor: 'Cartão de visita' },
        { titulo: 'Panfleto', valor: 'Panfleto' },
        { titulo: 'Adesivo', valor: 'Adesivo' },
        { titulo: 'Banner', valor: 'Banner' },
        { titulo: 'Outro produto', valor: 'Quero um outro tipo de produto' },
      ],
    },
    replyTo,
  )
}

// Asked on 13/12: right after the product, the deadline — with a date that
// cannot be made, the customer gets the attendant at once.
const PRAZO_NA_CONVERSA = /\bhoje\b|amanh|depois de amanh|semana que vem|urgente|\bdia \d|\d{1,2}\/\d{1,2}|prazo|pressa/i
// 14/12 04h30: the deadline was asked three times in one order. What the
// customer said about it, once, is handed to the model so it is not asked
// again, for this item or the next ones.
function prazoCombinado(chatId: string, seq: number): string | undefined {
  const ini = inicioDaConversa(chatId, seq)
  const ditos = log.filter(
    (e) =>
      e.chatId === chatId &&
      e.direction === 'in' &&
      (e.seq ?? 0) <= seq &&
      e.timestamp >= ini &&
      !/^\[(atrasada|repetida)\]/.test(e.text) &&
      PRAZO_NA_CONVERSA.test(e.text),
  )
  if (!ditos.length) return undefined
  return ditos
    .slice(-2)
    .map((e) => e.text.replace(/^\[(menu|botão)\]\s*/, '').trim())
    .join(' · ')
    .slice(0, 200)
}
// 14/12 22h07: a "Prazo normal" from the test an hour earlier skipped the
// deadline question. Only what was said since this conversation began counts:
// the last greeting with buttons, the last closed order, or 6 hours ago.
// 28/12, pedido do dono: nas férias a Sophia mantém "a equipe responde dia
// 04/01", mas, quando o cliente disse que é urgente, avisa que vai ver se tem
// algum atendente disponível. Não promete que alguém responde antes.
// 29/12 (Giusepe): ele nunca escreveu "urgente". Disse que o evento era dia
// 7 de janeiro e perguntou se a equipe responde nas férias; a própria Sophia
// marcou o caso como urgente, mas a frase não saiu. Agora conta como urgente
// também: data até a primeira semana depois da volta, pergunta se alguém
// atende nas férias, ou a Sophia ter dito que marcou como urgente.
const MESES_PT: Record<string, number> = { janeiro: 1, dezembro: 12 }
function dataDoClienteAteAVolta(texto: string): boolean {
  if (!RECESSO_INICIO || !RECESSO_FIM) return false
  const t = texto.toLowerCase()
  let dia = 0
  let mes = 0
  const barra = t.match(/\b(\d{1,2})\s*\/\s*(\d{1,2})\b/)
  const porExtenso = t.match(/\bdia\s+(\d{1,2})(?:\s+de\s+([a-zç]+))?/)
  if (barra) {
    dia = Number(barra[1])
    mes = Number(barra[2])
  } else if (porExtenso) {
    dia = Number(porExtenso[1])
    mes = porExtenso[2] ? MESES_PT[porExtenso[2]] ?? 0 : dia >= 15 ? 12 : 1
  }
  if (!dia || dia > 31 || (mes !== 1 && mes !== 12)) return false
  const ano = mes === 12 ? RECESSO_INICIO.slice(0, 4) : RECESSO_FIM.slice(0, 4)
  const iso = `${ano}-${String(mes).padStart(2, '0')}-${String(dia).padStart(2, '0')}`
  const limite = new Date(`${RECESSO_FIM}T12:00:00-03:00`)
  limite.setDate(limite.getDate() + 7)
  return iso >= RECESSO_INICIO && iso <= limite.toISOString().slice(0, 10)
}
function urgenteNaConversa(chatId: string): boolean {
  const ini = inicioDaConversa(chatId, Number.MAX_SAFE_INTEGER)
  return log.some(
    (e) =>
      e.chatId === chatId &&
      e.timestamp >= ini &&
      (e.direction === 'in'
        ? /urgen|o mais r[aá]pido|quanto antes|pra ontem/i.test(e.text) ||
          /(respond|atend)\w*[^?]{0,40}(f[eé]rias|recesso)|(f[eé]rias|recesso)[^?]{0,40}(respond|atend)/i.test(e.text) ||
          dataDoClienteAteAVolta(e.text)
        : e.origem !== 'eco' && /marcad[oa] como urgente|pedido urgente|entendi, é urgente/i.test(e.text)),
  )
}
function plantaoRecesso(chatId: string): string {
  return emRecesso() && urgenteNaConversa(chatId) ? ' Como é urgente, vou ver se tem algum atendente disponível pra te responder antes.' : ''
}
// 29/12 (#16d130, 0011): a cliente tocou em "É urgente" e a Sophia, na
// própria resposta, disse que a equipe responde a partir de 04/01 sem a frase
// que o dono pediu em 28/12. A instrução sozinha não garante: quando a conversa
// é urgente e a resposta fala da equipe ou da volta, o relay põe a frase logo
// depois dessa menção, uma vez por conversa.
const FRASE_PLANTAO = 'Como é urgente e estamos em férias coletivas, vou ver se tem algum atendente disponível pra te responder antes.'
function comPlantaoDeUrgencia(chatId: string, texto: string): string {
  if (!texto || !emRecesso() || /atendente dispon[ií]vel/i.test(texto)) return texto
  if (!urgenteNaConversa(chatId)) return texto
  const ini = inicioDaConversa(chatId, Number.MAX_SAFE_INTEGER)
  if (log.some((e) => e.chatId === chatId && e.direction === 'out' && e.timestamp >= ini && /atendente dispon[ií]vel/i.test(e.text))) return texto
  const m = texto.match(/[^.!?\n]*(equipe|atendente)[^.!?\n]*[.!?]/i) ?? texto.match(/[^.!?\n]*0?4\/01[^.!?\n]*[.!?]/i)
  if (!m || m.index === undefined) return texto
  const fim = m.index + m[0].length
  console.log(`ferias: ${chatId} urgente — pus a frase de ver se tem atendente disponível`)
  const frase = /f[eé]rias coletivas/i.test(texto) ? 'Como é urgente, vou ver se tem algum atendente disponível pra te responder antes.' : FRASE_PLANTAO
  return `${texto.slice(0, fim)} ${frase}${texto.slice(fim)}`
}
function inicioDaConversa(chatId: string, seq: number): number {
  let ini = Math.max(Date.now() - NOVA_CONVERSA_GAP_MS, recentlyClosed.get(chatId) ?? 0)
  for (let i = log.length - 1; i >= 0; i--) {
    const e = log[i]
    if (e.chatId === chatId && e.direction === 'out' && (e.seq ?? 0) < seq && /Em que posso te ajudar/.test(e.text)) {
      ini = Math.max(ini, e.timestamp)
      break
    }
  }
  return ini
}
async function perguntarPrazo(chatId: string): Promise<void> {
  await sendAiOptions(chatId, {
    pergunta: 'Pra quando você precisa?',
    opcoes: [
      { titulo: 'Prazo normal', valor: 'Pode ser no prazo normal', descricao: 'No prazo de produção do produto' },
      { titulo: 'Sem pressa', valor: 'Não tenho pressa', descricao: 'Pode ser depois do prazo normal' },
      { titulo: 'É urgente', valor: 'É urgente, preciso antes do prazo normal', descricao: 'Preciso antes do prazo normal' },
      { titulo: 'Outra data', valor: 'Tenho uma data, vou te dizer o dia', descricao: 'Vou dizer o dia' },
    ],
  })
}

// --- Desconto no Pix com lógica de venda (14/12) ---
// Asked by the owner: no discount unless the customer asks (or says they will
// think about it). Then "vou conferir", 4%; if they push, 5%; if they push
// again, the attendant. All from here, no model call.
const negociacaoPix = new Map<string, { nivel: 1 | 2 | 3; total: number; at: number; aceito?: number }>()
const PEDIU_DESCONTO = /desconto|abatiment|abaix|fa(z|zer|ria) (um |por )?menos|melhor (pre[cç]o|valor)|mais barat|t[aá] (caro|salgado|alto)|muito caro|consegue melhorar|d[aá] (pra|para) melhorar|chorinho|melhora (o |esse )?(pre[cç]o|valor)/i
const VOU_PENSAR = /vou pensar|vou ver( e te|,? depois)|depois te (falo|aviso|retorno|chamo)|vou analisar/i
const ACEITE_PIX = /^(sim|ok|okay|pode|fechado|fecha|fechar|beleza|blz|aceito|me atende|atende|bora|show|perfeito|combinado|t[aá] [oó]timo|[oó]timo)\b/i
const INSISTE_PIX = /n[aã]o|caro|alto|salgado|melhor|consegue|desconto|abaix|mais (um|uma)/i
const pausa = (ms: number) => new Promise((r) => setTimeout(r, ms))
function arredondar(n: number): number {
  return Math.round(n * 100) / 100
}
// The last summary with a total sent in this conversation, after which no
// order closed.
// "Pelo site" (asked on 14/12): the customer gets the page of each product in
// the order, so the purchase is one tap away. The products come from what was
// tapped in the conversation (the carousel sends the exact product title) and,
// failing that, from the item titles in the summary. The size in the summary
// picks the right variant, since each size is its own page.
function urlDoProduto(p: ApiProduct): string | undefined {
  const u = typeof p.url === 'string' ? p.url.trim() : ''
  if (!u) return undefined
  const url = /^https?:\/\//i.test(u) ? u : `https://www.quickgrafica.com.br/produto/${u.replace(/^\/?(produto\/)?/, '')}`
  return /^https:\/\/(www\.)?quickgrafica\.com\.br\//i.test(url) ? url : undefined
}
function linksDoPedido(chatId: string, seq: number, resumo: string): Array<{ titulo: string; url: string }> {
  const ini = inicioDaConversa(chatId, seq)
  const comApi = CATALOG_ENTRIES.filter((e) => e.api && urlDoProduto(e.api))
  const titulos = [...new Set(comApi.map((e) => e.api!.titulo))]
  const escolhidos = new Set<string>()
  for (const e of log) {
    if (e.chatId !== chatId || e.direction !== 'in' || e.timestamp < ini || (e.seq ?? 0) > seq) continue
    const t = e.text.replace(/^\[(menu|botão)\]\s*/, '').split(' — ')[0].trim()
    if (titulos.includes(t)) escolhidos.add(t)
  }
  if (!escolhidos.size) {
    const palavras = (x: string): string[] =>
      normalize(x)
        .split(/[^a-z0-9]+/)
        .filter((w) => w.length >= 4 && !['flyers', 'folhetos', 'personalizado', 'personalizada'].includes(w))
    const itens = resumo.split('\n').filter((l) => /^\*[^*]+\*\s*$/.test(l.trim()) && !/resumo do pedido/i.test(l))
    for (const item of itens) {
      const pi = new Set(palavras(item))
      let melhor: { t: string; n: number } | undefined
      for (const t of titulos) {
        const pt = palavras(t)
        const n = pt.filter((w) => pi.has(w)).length
        if (n >= Math.min(2, pt.length) && n > 0 && (!melhor || n > melhor.n)) melhor = { t, n }
      }
      if (melhor) escolhidos.add(melhor.t)
    }
  }
  // 14/12 13h05: the flyer link pointed at the 4x0 variant while the customer
  // chose 4x4. Each item is matched against its own block of the summary:
  // size, colours, paper weight and varnish all count.
  const partes = resumo.split(/\n(?=\*?Item\s*\d)/i).filter((b) => /^\*?Item\s*\d/i.test(b.trim()))
  const blocos = partes.length ? partes : [resumo]
  // Word stems, so "Panfletos" in the title meets "Panfleto" in the summary.
  const palavrasDe = (x: string): string[] =>
    normalize(x).split(/[^a-z0-9]+/).filter((w) => w.length >= 4 && w !== 'item').map((w) => w.slice(0, 6))
  const blocoDe = (t: string): string => {
    const pt = palavrasDe(t)
    let melhor = { b: resumo, n: -1 }
    for (const b of blocos) {
      const pb = new Set(palavrasDe(b.split('\n')[0]))
      const n = pt.filter((w) => pb.has(w)).length
      if (n > melhor.n) melhor = { b, n }
    }
    return melhor.b
  }
  const links: Array<{ titulo: string; url: string }> = []
  for (const t of escolhidos) {
    const bloco = normalize(blocoDe(t))
    const medidas = [...bloco.matchAll(/(\d+(?:[.,]\d+)?)\s*x\s*(\d+(?:[.,]\d+)?)\s*(cm|mm|m)?/g)]
      .filter((m) => !/^[14]$/.test(m[1]) || m[3])
      .map((m) => `${m[1]}x${m[2]}`.replace(/,/g, '.'))
    const coresQuer = /p\s*&\s*b|preto e branco|4x1/.test(bloco)
      ? '4x1'
      : /frente e verso|4x4/.test(bloco)
        ? '4x4'
        : /so frente|apenas frente|4x0|frente colorid/.test(bloco)
          ? '4x0'
          : ''
    const gramas = bloco.match(/(\d{2,3})\s*g\b/)?.[1]
    const verniz = /verniz/.test(bloco) && !/sem verniz/.test(bloco)
    const candidatos = comApi.filter((e) => e.api!.titulo === t)
    let escolhido = candidatos[0]
    let melhorNota = -1
    for (const e of candidatos) {
      const a = e.api!
      const f = normalize(String(a.formato ?? '')).replace(/\s+/g, '').replace(/,/g, '.')
      const c = normalize(String(a.cores ?? ''))
      const mat = normalize(`${a.material ?? ''} ${a.revestimento ?? ''} ${a.acabamento ?? ''}`)
      let nota = 0
      if (medidas.some((m) => f.includes(m))) nota += 4
      if (coresQuer && c.includes(coresQuer)) nota += 2
      if (gramas && new RegExp(`\\b${gramas}\\s*g`).test(mat)) nota += 1
      if (verniz === (/verniz/.test(mat) && !/sem verniz/.test(mat))) nota += 1
      if (nota > melhorNota) {
        melhorNota = nota
        escolhido = e
      }
    }
    const url = escolhido && urlDoProduto(escolhido.api!)
    if (url && !links.some((l) => l.url === url)) links.push({ titulo: t, url })
  }
  return links.slice(0, 5)
}

function resumoDaConversa(chatId: string, seq: number): { total: number; at: number; texto: string } | undefined {
  const ini = inicioDaConversa(chatId, seq)
  for (let i = log.length - 1; i >= 0; i--) {
    const e = log[i]
    if (e.chatId !== chatId || e.direction !== 'out' || (e.seq ?? 0) >= seq || e.timestamp < ini) continue
    const m = e.text.match(/total:?\s*\*?\s*R\$\s*([\d.]+,\d{2})/i)
    if (!m) continue
    if ((recentlyClosed.get(chatId) ?? 0) > e.timestamp) return undefined
    const total = toNumber(m[1])
    return Number.isFinite(total) && total > 0 ? { total, at: e.timestamp, texto: e.text } : undefined
  }
  return undefined
}
async function oferecerDescontoPix(chatId: string, nivel: 1 | 2, total: number, replyTo?: string): Promise<void> {
  const pct = nivel === 1 ? 4 : 5
  const valor = arredondar(total * (1 - pct / 100))
  await sendText(chatId, nivel === 1 ? 'Vou conferir pra você 🙂' : 'Deixa eu ver mais uma vez aqui… 🙂', replyTo)
  await pausa(3500)
  const texto =
    nivel === 1
      ? `Consegui *4% de desconto* no Pix pra você: o total fica *${brl(valor)}*. Te atende?`
      : `Consegui chegar em *5%* no Pix: o total fica *${brl(valor)}*. Esse é o melhor valor que eu consigo. Fechamos?`
  const r = await sendButtons(chatId, texto, [
    { id: 'wiz|pix|ok', title: nivel === 1 ? 'Sim, me atende' : 'Sim, fechar' },
    { id: 'wiz|pix|mais', title: nivel === 1 ? 'Consegue melhorar?' : 'Ainda está alto' },
  ])
  if (!r.ok) await sendText(chatId, texto)
  console.log(`pix: desconto de ${pct}% oferecido sobre ${brl(total)} (chatId=${chatId})`)
}
async function aceitarDescontoPix(chatId: string, replyTo?: string): Promise<boolean> {
  const neg = negociacaoPix.get(chatId)
  if (!neg || neg.nivel > 2 || neg.aceito) return false
  const pct = neg.nivel === 1 ? 4 : 5
  const valor = arredondar(neg.total * (1 - pct / 100))
  neg.aceito = pct
  pagamentoEscolhido.set(chatId, `pix com ${pct}% de desconto (total ${brl(valor)})`)
  pendingOrder.set(chatId, { valor, at: Date.now() })
  console.log(`pix: cliente aceitou ${pct}% — total ${brl(valor)} (chatId=${chatId})`)
  const buttons = await offersOrderButtons(chatId, `Combinado: ${brl(valor)} no Pix, com ${pct}% de desconto. Posso fechar o pedido? 🙂`)
  if (!buttons.ok) await sendText(chatId, `Combinado: ${brl(valor)} no Pix, com ${pct}% de desconto. Posso fechar o pedido? É só me confirmar. 🙂`, replyTo)
  return true
}
async function insistiuDescontoPix(chatId: string, replyTo?: string, pushName?: string): Promise<boolean> {
  const neg = negociacaoPix.get(chatId)
  if (!neg || neg.aceito || neg.nivel > 2) return false
  neg.at = Date.now()
  if (neg.nivel === 1) {
    neg.nivel = 2
    await oferecerDescontoPix(chatId, 2, neg.total, replyTo)
    return true
  }
  neg.nivel = 3
  console.log(`pix: cliente quer mais que 5% — atendente (chatId=${chatId})`)
  const quando = horarioDeAtendimento() ? '' : ` ${emRecesso() ? 'Estamos em férias coletivas, e ele' : 'Agora estamos fora do horário, e ele'} responde ${proximaAbertura()}.${plantaoRecesso(chatId)}`
  await avisarEquipe(chatId, pushName, `💬 Cliente pediu desconto maior que 5% no Pix (total do pedido ${brl(neg.total)})`, undefined, { semLink: true })
  const foi = await enviarBotaoAtendente(
    chatId,
    `Entendi! Já passei seu pedido pro nosso atendente ver uma condição diferente dessa. Pra agilizar, é só tocar no botão abaixo e enviar a mensagem que já vai pronta.${quando} 🙂`,
    replyTo,
    `${mensagemProAtendente('pedido', pushName)} Queria ver uma condição melhor no Pix.`,
  )
  if (foi) linkAtendenteEm.set(chatId, Date.now())
  else await sendText(chatId, `Entendi! Já avisei o nosso atendente pra ver uma condição diferente dessa pra você.${quando} 🙂`, replyTo)
  return true
}
async function negociarPix(chatId: string, userText: string, seq: number, replyTo?: string, pushName?: string): Promise<boolean> {
  const t = userText.trim()
  if (!t || t.length > 160 || t.startsWith('[')) return false
  let neg = negociacaoPix.get(chatId)
  if (neg && Date.now() - neg.at > 2 * 60 * 60 * 1000) {
    negociacaoPix.delete(chatId)
    neg = undefined
  }
  if (neg && !neg.aceito && neg.nivel <= 2 && t.length <= 60) {
    if (ACEITE_PIX.test(t) && !INSISTE_PIX.test(t)) return aceitarDescontoPix(chatId, replyTo)
    if (INSISTE_PIX.test(t)) return insistiuDescontoPix(chatId, replyTo, pushName)
    return false
  }
  if (neg) return false
  if (!PEDIU_DESCONTO.test(t) && !VOU_PENSAR.test(t)) return false
  const resumo = resumoDaConversa(chatId, seq)
  if (!resumo || fechouAgora(chatId)) return false
  negociacaoPix.set(chatId, { nivel: 1, total: resumo.total, at: Date.now() })
  await oferecerDescontoPix(chatId, 1, resumo.total, replyTo)
  return true
}

// 21/12: Correios chosen in this conversation. When the form comes back with
// the CEP, Sophia quotes the freight right away (calcular_frete).
const escolheuCorreios = new Map<string, number>()
// Last freight quoted per chat, so a form filled after Sophia already quoted
// that same CEP does not quote it a second time.
const freteCotado = new Map<string, { cep: string; at: number }>()
// The same for Motoboy/Uber (21/12): chosen → the form comes back with the
// address → Sophia quotes the ride (calcular_motoboy).
const escolheuMotoboy = new Map<string, number>()
const motoboyCotado = new Map<string, { cep: string; at: number }>()

// Motoboy/Uber or Correios chosen (button or a short typed answer).
function escolheuEntrega(texto: string): boolean {
  // A tap on an older question arrives with a bracketed note in front.
  texto = texto.replace(/^\[o cliente tocou[^\]]*\]\s*/i, '')
  if (texto.length > 80) return false
  return texto.split('\n').some((l) => {
    const t = l.replace(/^\[menu\]\s*/i, '').trim()
    return /^(entrega por motoboy\/uber|motoboy\/uber|envio pelos correios|correios)$/i.test(t) ||
      /^(por |pelo |pelos |via |de )?(motoboy|uber|correios|sedex)\b.{0,20}$/i.test(t)
  })
}

// "Tem ficha pra preencher?", "quero me cadastrar", "atualizar meu cadastro":
// a ficha vai na hora, sem IA (14/12 21h45 a Sophia disse que não havia ficha).
const PEDIU_FICHA = /(tem|manda|me (manda|envia|passa)|envia|quero|pode mandar)\b.{0,25}\bficha\b(?!.{0,15}\barte)|\bficha (de|do|pra|para) (cadastro|preencher)|(fazer|atualizar|completar|preencher) (o |meu |um )?cadastro|me cadastrar/i
async function handleWithAI(chatId: string, wamid: string, userText: string, seq: number, pushName?: string): Promise<void> {
  if (userText.length <= 120 && PEDIU_FICHA.test(userText) && !/\barte\b/i.test(userText)) {
    if (await talvezEnviarFicha(chatId, true)) {
      console.log(`ficha: enviada a pedido do cliente (chatId=${chatId})`)
      return
    }
  }
  if (userText.length <= 80 && PEDIU_ATENDENTE.test(userText.trim())) {
    console.log(`atendente: pedido por escrito — link direto sem chamar a IA (chatId=${chatId})`)
    await mandarParaAtendente(chatId, wamid || undefined, pushName)
    return
  }
  ofertarAtendente.delete(chatId)
  respondendo.add(chatId)
  try {
    await handleWithAIInterno(chatId, wamid, userText, seq, pushName)
  } finally {
    respondendo.delete(chatId)
  }
  if (escolheuEntrega(userText) && /correios|sedex/i.test(userText) && !/R\$/.test(userText)) escolheuCorreios.set(chatId, Date.now())
  if (escolheuEntrega(userText) && /motoboy|uber/i.test(userText) && !/correios|sedex|R\$/i.test(userText)) escolheuMotoboy.set(chatId, Date.now())
  if (escolheuEntrega(userText) && /motoboy|uber|correios|sedex/i.test(userText) && !/R\$/.test(userText) && !fichaNestaConversa(chatId)) {
    if (await talvezEnviarFicha(chatId, 'entrega')) {
      console.log(`ficha: enviada pela entrega escolhida (chatId=${chatId})`)
    } else if (!clientes[chatId]?.ficha?.cep) {
      // 24/12 (#957ae6): a ficha não saiu e a Sophia ficou esperando por ela,
      // sem cotar o motoboy com o endereço que a cliente digitou.
      const pede = 'A ficha de endereço não abriu por aqui. Pode me mandar o seu endereço completo, com rua, número, bairro e CEP? Com ele eu já calculo a entrega 🙂'
      const r = await sendText(chatId, pede)
      if (r.ok) console.log(`ficha: não saiu, endereço pedido por texto (chatId=${chatId})`)
    }
  } else if (escolheuEntrega(userText) && (await talvezEnviarFicha(chatId, 'entrega'))) {
    console.log(`ficha: enviada pela entrega escolhida (chatId=${chatId})`)
  }
  // A deadline the shop can hardly make (chamar_equipe "prazo urgente"): the
  // attendant button goes right under Sophia's answer.
  ofertarAtendente.delete(chatId)
  await enviarLinkPendente(chatId)
}

// 13/12 22h50: o valor saiu três vezes antes do resumo ("fica R$ 25,80",
// "Valor confirmado… R$ 38,70"), contra a regra de dar o preço só no fim.
// Até o resumo (ou até o cliente perguntar o valor), a frase com R$ sai do
// texto; taxa de entrega e frete ficam, porque fazem parte da escolha.
const PEDIU_PRECO = /quanto|valor|pre[cç]o|custa|r\$|or[cç]amento|caro|barat/i
function semPrecoAntesDoResumo(chatId: string, texto: string, userText: string, vazioOk = false): string {
  if (!/R\$\s*\d/.test(texto)) return texto
  // Only the real summary carries prices. A bullet list with "R$ 256,00"
  // used to pass (14/12): the customer saw prices item by item.
  if (/resumo do pedido|💰\s*\*?total/i.test(texto)) return texto
  if (PEDIU_PRECO.test(userText) || pendingOrder.has(chatId) || negociacaoPix.has(chatId)) return texto
  // 22/12 (teste do dono): nas férias não tem resumo nem fechamento, e o preço
  // dos 100 adesivos sumiu ("esse é o valor de hoje", sem o número).
  if (semPedidos()) return texto
  // 15/12: duas clientes que pediram orçamento logo na primeira mensagem
  // ficaram sem o valor. Quem já pediu preço na conversa recebe o preço.
  if (mensagensDoCliente(chatId).some((t) => PEDIU_PRECO.test(t))) return texto
  let tirou = 0
  const linhas = texto.split('\n').map((linha) => {
    const t = linha.trim()
    if (!t || t.startsWith('[')) return linha
    if (/^(•|-|\d+[.)])/.test(t)) {
      // A list line keeps its option, without the price.
      if (!/R\$\s*\d/.test(t) || /entrega|frete|taxa|sedex|correios|motoboy/i.test(t)) return linha
      tirou++
      return linha
        .replace(/\s*[-–—:|]?\s*\(?\s*(a partir de|por|apenas|só)?\s*R\$\s*[\d.,]+(\s*(cada|\/\s*un\w*|por unidade|a unidade|un\.?))?\s*\)?/gi, '')
        .replace(/\s+$/, '')
    }
    const frases = t.split(/(?<=[.!?])\s+/)
    const ficam = frases.filter((f) => {
      const preco = /R\$\s*\d/.test(f) && !/entrega|frete|taxa|sedex|correios|motoboy/i.test(f)
      if (preco) tirou++
      return !preco
    })
    return ficam.join(' ')
  })
  if (!tirou) return texto
  const novo = linhas.join('\n').replace(/\n{3,}/g, '\n\n').trim()
  if (!novo) return vazioOk ? '' : texto
  console.log(`ai: valor antes do resumo tirado do texto (${tirou} frase${tirou > 1 ? 's' : ''}) (chatId=${chatId})`)
  return novo
}

// 15/12: em conversa de anúncio a Sophia se apresentava e a IA cumprimentava
// de novo logo depois ("Olá, Laila, tudo bem?"), e às vezes esse cumprimento
// tomava o lugar da pergunta do produto. Se a Sophia já falou nesta conversa,
// o cumprimento do começo da resposta sai.
const OUTRA_COISA = /^(outra coisa|outra necessidade|outra op[cç][aã]o|outra)$/i
const PERGUNTA_DIRETA = /\b(demora|quanto tempo|prazo|quantidade minima|menor quantidade|minimo|quanto custa|quanto (fica|sai)|qual (e )?(o )?(valor|preco))\b/
const SAUDACAO_INICIO = /^(ol[aá]+|oi+e?|bom dia|boa tarde|boa noite|e a[ií])(?=[\s,!.?])([^.!?\n]{0,60})[!?.]+\s*/i
const BOAS_VINDAS = /^que bom (que voc[eê] (chegou|veio|entrou|nos procurou)[^.!?\n]{0,40}|(te )?(ver|falar)[^.!?\n]{0,30})[!.]+\s*/i
function semSaudacaoRepetida(chatId: string, texto: string, seq: number): string {
  const ini = inicioDaConversa(chatId, seq)
  // 22/12 (Thales): a apresentação sai neste mesmo turno, com seq maior que a
  // mensagem do cliente, e o "Olá, Thales, tudo bem?" da IA passava. Qualquer
  // saída desta conversa conta (a fila do chat garante que é deste turno ou de antes).
  const jaFalou = log.some((e) => e.chatId === chatId && e.direction === 'out' && e.timestamp >= ini)
  if (!jaFalou) return texto
  let novo = texto.trimStart()
  const m = novo.match(SAUDACAO_INICIO)
  if (!m) return texto
  // Só cumprimento: "Olá, Laila, tudo bem?" ou "Oi, Laila!". "Boa tarde, qual
  // tamanho você precisa?" fica como está.
  const resto = normalize(m[2]).replace(/[^a-z\s]/g, ' ').trim()
  const palavras = resto ? resto.split(/\s+/) : []
  const soCumprimento =
    (/tudo (bem|bom|certo|otimo)|como (vai|voce esta)/.test(resto) && palavras.length <= 8) ||
    (palavras.length <= 2 && !m[0].includes('?'))
  if (!soCumprimento) return texto
  novo = novo.slice(m[0].length)
  novo = novo.replace(BOAS_VINDAS, '')
  novo = novo.trimStart()
  if (!novo) novo = 'Em que posso te ajudar hoje? 😊'
  else novo = novo.charAt(0).toUpperCase() + novo.slice(1)
  console.log(`ai: cumprimento repetido tirado da resposta (chatId=${chatId})`)
  return novo
}

// 22/12 (Rosa): "Aqui está o link do produto no site." e, na frase seguinte,
// "Não tenho o link específico desse produto". Frase que entrega um link que
// não está na mensagem sai.
const ENTREGA_LINK = /(^|[^a-zà-ú])(aqui est[aá]|segue|t[aá] aqui|vai abaixo|abaixo est[aá])(?![a-zà-ú])[^.!?\n]*\blink\b|\blink\b[^.!?\n]*\b(abaixo|a seguir)\b/i
function semLinkPrometido(chatId: string, texto: string): string {
  if (!texto || /https?:\/\//i.test(texto) || !/\blink\b/i.test(texto)) return texto
  const frases = texto.split(/(?<=[.!?])[ \t]+|\n/)
  const fica = frases.filter((f) => !ENTREGA_LINK.test(f))
  if (fica.length === frases.length || !fica.join('').trim()) return texto
  console.log(`ai: frase de link sem link tirada da resposta (chatId=${chatId})`)
  return texto
    .split('\n')
    .map((linha) => linha.split(/(?<=[.!?])[ \t]+/).filter((f) => !ENTREGA_LINK.test(f)).join(' '))
    .filter((linha, i, todas) => linha.trim() || (i > 0 && todas[i - 1].trim()))
    .join('\n')
    .trim()
}

// 15/12: o cliente disse que a arte "está em confecção" e, dois minutos
// depois, a Sophia perguntou de novo "Você já tem a arte pronta?". A resposta
// sobre a arte vale pra conversa toda.
const PERGUNTA_ARTE = /tem (a |sua )?arte|arte (j[aá] )?(est[aá] )?pront|arte pronta/i
function arteRespondida(chatId: string, seq: number): string | undefined {
  const ini = inicioDaConversa(chatId, seq)
  const doChat = log.filter((e) => e.chatId === chatId && (e.seq ?? 0) < seq && e.timestamp >= ini)
  for (let i = doChat.length - 1; i >= 0; i--) {
    const e = doChat[i]
    if (e.direction !== 'out' || !PERGUNTA_ARTE.test(e.text)) continue
    const resposta = doChat.slice(i + 1).find((x) => x.direction === 'in' && !/^\[(rea[cç][aã]o|localiza)/.test(x.text))
    if (resposta) return resposta.text.replace(/^\[menu\]\s*/i, '').trim()
  }
  return undefined
}
function semPerguntaDeArteRepetida(chatId: string, texto: string, seq: number): string {
  if (!PERGUNTA_ARTE.test(texto) || !arteRespondida(chatId, seq)) return texto
  const novo = texto
    .split('\n')
    .map((linha) => linha.split(/(?<=[.!?])\s+/).filter((f) => !(/\?\s*$/.test(f.trim()) && PERGUNTA_ARTE.test(f))).join(' '))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  if (novo === texto.trim() || !novo) return texto
  console.log(`ai: pergunta da arte já respondida tirada da resposta (chatId=${chatId})`)
  return novo
}

// One question per message (asked on 13/12). On 14/12 the backdrop came as
// "Qual tamanho? E quantas unidades?" in plain text, with no buttons. The
// second question waits for the answer to the first; a single question that
// asks size and quantity together keeps only the size.
function umaPerguntaSo(chatId: string, texto: string): string {
  if (/R\$\s*\d/.test(texto)) return texto
  const paragrafos = texto.split(/\n{2,}/)
  const ultimo = paragrafos[paragrafos.length - 1]
  if (/\n\s*(•|-|\d+[.)])/.test(ultimo)) return texto
  const frases = ultimo.split(/(?<=[?!.])\s+/)
  // "Tudo certo?", "Beleza?" are not questions that wait for an answer.
  const real = (f: string): boolean => /\?\s*$/.test(f) && f.trim().split(/\s+/).length > 2
  let novo = ultimo
  if (frases.filter(real).length >= 2) {
    const primeira = frases.findIndex(real)
    novo = frases.slice(0, primeira + 1).join(' ')
  }
  const tamanhoEQuantidade = /(tamanho|medida)[^?]{0,40}\b(e|,)\s*(a |qual a |quantas? )?(quantidade|unidades)|(quantidade|quantas unidades)[^?]{0,40}\b(e|,)\s*(o |qual o )?(tamanho|medida)/i
  if (tamanhoEQuantidade.test(novo)) novo = novo.replace(/[^.!?]*\?\s*$/, 'Qual tamanho você precisa?')
  if (novo === ultimo) return texto
  console.log(`ai: mais de uma pergunta na mensagem — ficou só a primeira (chatId=${chatId})`)
  return [...paragrafos.slice(0, -1), novo].join('\n\n')
}

// Quantity buttons (asked on 14/12). Panfleto, folder, cartão, pasta and
// envelope sell only the quantities on the site: no "Outra quantidade".
// Everything else (botton, adesivo, caneca...) shows usual round quantities,
// 10, 25, 50, 100, 150, 200, and "Outra quantidade" last — never ranges like
// "1 a 99".
const QTD_FIXA = /panflet|flyer|folheto|folder|cart(a|ã)o(oes|ões)? de visita|cart(o|õ)es de visita|\bpasta|envelope/i
const QTD_PADRAO = [10, 25, 50, 100, 150, 200, 250, 500, 1000, 2000]
function ajustarOpcoesQuantidade(chatId: string, input: unknown): void {
  const data = input as { pergunta?: unknown; opcoes?: unknown }
  if (!Array.isArray(data?.opcoes) || typeof data.pergunta !== 'string') return
  if (!/quant|unidades|quantas/i.test(data.pergunta)) return
  const titulo = (o: unknown): string =>
    typeof o === 'string' ? o : o && typeof o === 'object' ? String((o as { titulo?: unknown }).titulo ?? (o as { valor?: unknown }).valor ?? '') : ''
  const recentes = log
    .filter((e) => e.chatId === chatId)
    .slice(-10)
    .map((e) => e.text)
    .join('\n')
  if (QTD_FIXA.test(recentes)) {
    const antes = data.opcoes.length
    const ficam = data.opcoes.filter((o) => !/^outr[ao]s?\b|personaliz/i.test(titulo(o).trim()))
    if (ficam.length && ficam.length < antes) {
      data.opcoes = ficam
      console.log(`ai: quantidade fixa do site — "Outra quantidade" tirada (chatId=${chatId})`)
    }
    // 14/12 16h21: the flyer came with only 200/500/1000. Show every quantity
    // the site sells for that model, as a list (up to 10).
    const pedidas = ficam
      .map((o) => Number((titulo(o).match(/\d[\d.]*/)?.[0] ?? '').replace(/\./g, '')))
      .filter((n) => n > 0)
    if (pedidas.length && pedidas.length < 10) {
      const rec = normalize(recentes)
      const candidatos = CATALOG_ENTRIES.filter((e) => QTD_FIXA.test(e.heading))
        .map((e) => {
          const qtds = faixasDoCorpo(e.body).filter((f) => !f.perUnit).map((f) => f.min)
          const fmt = normalize(e.body.match(/Formato:\s*([^|\n]+)/)?.[1] ?? '').replace(/cm/g, '').trim()
          const mat = normalize(e.body.match(/Material:\s*([^|\n]+)/)?.[1] ?? '').match(/\d{2,3}\s*g/)?.[0] ?? ''
          let nota = 0
          if (fmt && rec.includes(fmt.split(' ')[0])) nota += 2
          if (mat && rec.includes(mat.replace(/\s/g, ''))) nota += 1
          return { qtds, nota }
        })
        .filter((c) => c.qtds.length > pedidas.length && pedidas.every((n) => c.qtds.includes(n)))
        .sort((a, b) => b.nota - a.nota)
      const melhor = candidatos[0]
      const empate = candidatos.filter((c) => c.nota === melhor?.nota && c.qtds.join() !== melhor.qtds.join())
      if (melhor && melhor.nota > 0 && !empate.length) {
        const lista = melhor.qtds.slice(0, 10).map((n) => ({
          titulo: `${n.toLocaleString('pt-BR')} unidades`,
          valor: `${n.toLocaleString('pt-BR')} unidades`,
        }))
        data.opcoes = lista
        console.log(`ai: quantidade fixa — lista com as ${lista.length} quantidades do site (chatId=${chatId})`)
      }
    }
    return
  }
  const faixa = (t: string): boolean => /^\d[\d.]*\s*(a|-|–|até)\s*\d/i.test(t) || /ou mais|\+\s*$|acima de/i.test(t)
  const titulos = data.opcoes.map(titulo)
  if (!titulos.some(faixa)) return
  const minimo = Number((titulos[0].match(/\d[\d.]*/)?.[0] ?? '1').replace(/\./g, '')) || 1
  const qtds = QTD_PADRAO.filter((n) => n >= minimo).slice(0, 6)
  if (qtds.length < 3) return
  data.opcoes = [
    ...qtds.map((n) => ({ titulo: `${n.toLocaleString('pt-BR')} unidades`, valor: `${n.toLocaleString('pt-BR')} unidades` })),
    { titulo: 'Outra quantidade', valor: 'Quero outra quantidade' },
  ]
  console.log(`ai: faixas de quantidade viraram ${qtds.join(', ')} + outra (chatId=${chatId})`)
}

async function handleWithAIInterno(
  chatId: string,
  wamid: string,
  userText: string,
  seq: number,
  pushName?: string,
): Promise<void> {
  if (registrarSemArte(chatId, userText, seq, pushName)) await enviarFichaArte(chatId)
  {
    const antes = ultimaSaidaAntes(chatId, seq)
    const dito = antes && PERGUNTOU_NOME.test(antes.text) ? nomeRespondido(userText) : ''
    if (dito) {
      const c = clientes[chatId] ?? tocarCliente(chatId, pushName)
      c.nomeDito = dito
      saveClientes()
      console.log(`nome: cliente disse como quer ser chamado (chatId=${chatId})`)
    }
  }
  // Asked on 28/11: a new item is a new product, so Sonnet opens it again
  // (with the carousel) just like at the start of the conversation.
  if (/mais um item|incluir mais|outro (item|produto)|adicionar (mais|outro)|mais (um|algum) produto/i.test(userText)) {
    turnosSessao.set(chatId, { n: 0, at: Date.now() })
    console.log(`ai: item novo — abertura de novo com ${AI_MODEL_INICIO || AI_MODEL} (chatId=${chatId})`)
  }
  if (await negociarPix(chatId, userText, seq, wamid, pushName)) return
  {
    const m = userText.trim().match(ESCOLHA_PAGAMENTO)
    if (m) pagamentoEscolhido.set(chatId, m[3].toLowerCase())
    // 14/12: the summary already went out; with the payment picked, the close
    // buttons come next, with no model call and no summary sent again (22h07:
    // the repeated summary came out R$ 10,00 off).
    const resumo = m ? resumoDaConversa(chatId, seq) : undefined
    const ultima = ultimaSaidaAntes(chatId, seq)
    if (resumo && ultima && /pagar|pagamento/i.test(ultima.text) && !fechouAgora(chatId)) {
      pendingOrder.set(chatId, { valor: resumo.total, at: Date.now() })
      console.log(`ai: pagamento "${m![3]}" escolhido depois do resumo — botões de fechamento sem chamar a IA (chatId=${chatId})`)
      if (/site/i.test(m![3])) {
        const links = linksDoPedido(chatId, seq, resumo.texto)
        if (links.length) {
          console.log(`ai: pagamento pelo site — ${links.length} link(s) de produto enviados (chatId=${chatId})`)
          const texto =
            (links.length === 1 ? 'Aqui está o link do produto no site, é só abrir e comprar por lá:' : 'Aqui estão os links dos produtos no site, é só abrir e comprar por lá:') +
            '\n\n' +
            links.map((l) => `• *${l.titulo}*\n${l.url}`).join('\n\n')
          const r = await sendText(chatId, texto)
          if (!r.ok) console.error('ai: send failed:', r.data)
        } else {
          console.log(`ai: pagamento pelo site — nenhum produto do resumo achado no catálogo (chatId=${chatId})`)
        }
      }
      const buttons = await offersOrderButtons(chatId, 'Posso fechar o pedido? 🙂')
      if (!buttons.ok) await sendText(chatId, 'Posso fechar o pedido? É só me confirmar. 🙂')
      return
    }
  }
  if (aprovouPorTexto(chatId, userText, seq)) {
    console.log(`ai: "${userText.trim().slice(0, 30)}" depois do orçamento tratado como "Fechar pedido" (chatId=${chatId})`)
    await handleWizardTap(chatId, 'wiz|close', wamid, pushName)
    return
  }
  // "Não, só isso" to "precisa de mais alguma coisa?" after a quote: now the
  // close buttons — sent from here, no model call needed.
  // "Pode fechar" to that same question: done and closing — same as the tap.
  if (pediuParaFechar(chatId, userText, seq)) {
    console.log(`ai: "${userText.trim().slice(0, 30)}" depois de "mais alguma coisa?" tratado como "Fechar pedido" (chatId=${chatId})`)
    await handleWizardTap(chatId, 'wiz|close', wamid, pushName)
    return
  }
  if (okDepoisDoPagamento(chatId, userText, seq)) {
    // 28/11 16:23: "Quer que eu feche o pedido...?" → "Sim" got a second
    // "Posso fechar o pedido?" with buttons. When the question already was
    // the close, the yes closes.
    const ultima = log.filter((e) => e.chatId === chatId && e.direction === 'out' && (e.seq ?? 0) < seq).pop()
    if (ultima && /\bfech(o|e|amos|ar)\b/i.test(ultimaPergunta(ultima.text))) {
      console.log(`ai: "${userText.trim().slice(0, 30)}" respondendo "fecho o pedido?" — fechado como o botão (chatId=${chatId})`)
      await handleWizardTap(chatId, 'wiz|close', wamid, pushName)
      return
    }
    console.log(`ai: "${userText.trim().slice(0, 30)}" depois de falar de pagamento — botões de fechamento sem chamar a IA (chatId=${chatId})`)
    const buttons = await offersOrderButtons(chatId, 'Posso fechar o pedido? 🙂')
    if (!buttons.ok) await sendText(chatId, 'Posso fechar o pedido? É só me confirmar. 🙂')
    return
  }
  // 22/12 (teste do dono): nas férias, "Não, só isso" recebeu de novo "Quer mais
  // alguma coisa?". Sem pedido pra fechar, a resposta é a despedida. Com
  // anotação pra equipe pendente, segue pela IA, que manda o relatório.
  if (semPedidos() && !temMidiaPendente(chatId) && !(pendencias.get(chatId)?.itens.length)) {
    const ultima = ultimaSaidaAntes(chatId, seq)
    const t = userText.trim().toLowerCase().replace(/,/g, ' ')
    const m = t.match(NADA_MAIS)
    if (ultima && terminaPerguntandoMaisAlgo(ultima.text) && t.length <= 40 && !t.includes('?') && m && NADA_MAIS_RESTO.test(t.slice(m[0].length))) {
      console.log(`ai: "${userText.trim().slice(0, 30)}" nas férias — despedida sem chamar a IA (chatId=${chatId})`)
      const r = await sendText(chatId, `Combinado! Os pedidos voltam a partir de ${voltaDosPedidos()}, e é só me chamar aqui que a gente segue. Obrigada pelo contato e boas festas! 😊`)
      if (!r.ok) console.error('ai: send failed:', r.data)
      return
    }
  }
  if (respondeuNadaMais(chatId, userText, seq)) {
    console.log(`ai: "${userText.trim().slice(0, 30)}" depois de "mais alguma coisa?" — botões de fechamento sem chamar a IA (chatId=${chatId})`)
    const buttons = await offersOrderButtons(chatId)
    if (!buttons.ok) await sendText(chatId, 'Posso fechar o pedido? É só me confirmar. 🙂')
    return
  }
  // 22/12: código dos Correios ("Seu pedido AA123456785BR", da mensagem da
  // Frenet): responde com o link de rastreio, sem chamar a IA.
  const codigo = consultaLiberada(chatId) && !temMidiaPendente(chatId) ? codigoCorreios(userText) : ''
  if (codigo) {
    acompanhandoPedido.delete(chatId)
    const r = await sendButtons(chatId, `Esse é o código de rastreio dos Correios. 📦 Aqui você vê onde está o seu pacote:\n\n${linkCorreios(codigo)}`, [
      { id: 'wiz|human', title: 'Falar com atendente' },
    ])
    if (r.ok) {
      console.log(`pedidos: #${codigoDaConversa(chatId)} mandou um código dos Correios — respondido com o link`)
      return
    }
  }
  // 22/12: "meu pedido está pronto?", "cadê meu material?", "tem rastreio?" —
  // respondido com a situação do site, sem chamar a IA. No meio de um
  // orçamento, "meu pedido" é o que está sendo montado: segue com a Sophia.
  const montando = Math.max(pendingOrder.get(chatId)?.at ?? 0, itensDoPedido.get(chatId)?.at ?? 0)
  if (
    consultaLiberada(chatId) && !acompanhandoPedido.has(chatId) && !temMidiaPendente(chatId) &&
    // 22/12: "Fiz pedido pelo site, queria saber o status" logo depois de
    // fechar outro pedido no chat é o do site, não o que acabou de fechar.
    (Date.now() - montando > 60 * 60 * 1000 || /\b(pelo|no) site\b/i.test(userText)) && perguntaDeSituacao(userText)
  ) {
    if (await responderSituacao(chatId, userText)) return
    acompanhandoPedido.set(chatId, Date.now())
    if (!/\b\d{3,8}\b/.test(userText)) {
      await sendText(chatId, 'Não achei um pedido recente com este WhatsApp. Me passa o número do pedido, que eu vejo pra você? 🙂')
      return
    }
    // Número que não é deste WhatsApp: segue abaixo, para a equipe conferir.
  }
  // 13/12: the answer to "Acompanhar pedido" goes to the team, no model call.
  {
    const desde = acompanhandoPedido.get(chatId)
    if (desde !== undefined) {
      acompanhandoPedido.delete(chatId)
      if (Date.now() - desde < 30 * 60 * 1000 && !temMidiaPendente(chatId)) {
        // 14/12: the status comes from the site when the order is this chat's.
        if (consultaLiberada(chatId) && /\d{3,8}/.test(userText) && (await responderSituacao(chatId, userText))) return
        const antes = linkAtendenteEm.get(chatId) ?? 0
        await avisarEquipe(chatId, pushName, `📦 Acompanhar pedido: ${userText.trim().slice(0, 100)}`, 'acompanhar')
        if ((linkAtendenteEm.get(chatId) ?? 0) === antes) {
          const quando = horarioDeAtendimento() ? 'já já te respondem por aqui' : `te respondem por aqui ${proximaAbertura()}`
          await sendText(chatId, `Prontinho! Passei pra equipe e ${quando} com a situação do seu pedido. 🙂`)
        }
        return
      }
    }
  }
  // 13/12 20h36: "250 a 499un" tapped in the quantity list was priced as 250.
  // A range gets "quantas exatamente?" first, with no model call.
  {
    const faixa = userText.trim().match(/^(\d[\d.]*)\s*(?:a|-|até)\s*(\d[\d.]*)(?!\s*(?:dias?|cm|m\b|mm|x))|^(\d[\d.]*)\s*(?:un\w*\s*)?ou mais\b/i)
    const antes = ultimaSaidaAntes(chatId, seq)
    if (faixa && antes && /quant/i.test(antes.text) && !temMidiaPendente(chatId)) {
      const de = faixa[1] ?? faixa[3]
      const ate = faixa[2]
      const texto = ate
        ? `Quantas unidades exatamente? Pode ser qualquer número de ${de} a ${ate}.`
        : `Quantas unidades exatamente? A partir de ${de}.`
      const sent = await sendText(chatId, texto)
      if (sent.ok) {
        console.log(`ai: faixa de quantidade — pergunta o número exato sem chamar a IA (chatId=${chatId})`)
        return
      }
    }
  }
  // 14/12 13h05: "Outro produto" opened a second list, whose "Outro" opened
  // the first list again. Right after a product list, "outro" asks the name.
  if (/^(quero um outro tipo de produto|outro produto|outro|outros)$/i.test(userText.trim())) {
    const antes = ultimaSaidaAntes(chatId, seq)
    if (antes && /pr[oó]ximo item|o que voc[eê] quer fazer|outro produto|qual produto|cart[aã]o de visita/i.test(antes.text)) {
      novoItemEm.set(chatId, Date.now())
      const sent = await sendText(
        chatId,
        'Qual produto você procura? Me conta o nome, por exemplo revista, caneca, botton, pasta, envelope, ímã ou quadro em canvas. 😊',
      )
      if (sent.ok) {
        console.log(`ai: "outro produto" — pede o nome sem nova lista (chatId=${chatId})`)
        return
      }
    }
  }
  // 15/12: "Outra coisa" numa lista de opções levou a "é pra presente, festa,
  // divulgação ou outra coisa?" — outra lista genérica, e o cliente sumiu.
  // Pede com as palavras dele.
  {
    const linhas = userText.split('\n').map((l) => l.replace(/^\[menu\]\s*/i, '').trim()).filter(Boolean)
    const antes = ultimaSaidaAntes(chatId, seq)
    if (linhas.length && linhas.every((l) => OUTRA_COISA.test(l)) && antes && /\[[^\]]+\]|\n\s*•/.test(antes.text)) {
      const sent = await sendText(chatId, 'Me conta com suas palavras o que você tem em mente, que eu vejo como a gente faz pra você. 😊')
      if (sent.ok) {
        console.log(`ai: "outra coisa" — pede com as palavras do cliente sem chamar a IA (chatId=${chatId})`)
        return
      }
    }
  }
  if (comecaItemNovo(chatId, userText, seq)) {
    guardarItemDoPedido(chatId, seq)
    novoItemEm.set(chatId, Date.now())
    if (soPedeItemNovo(userText)) {
      console.log(`ai: item novo sem produto — lista de produtos sem chamar a IA (chatId=${chatId})`)
      const nome = nomeDoCliente(chatId, pushName)
      await perguntarProduto(chatId, `Beleza${nome ? `, ${nome}` : ''}! Qual o próximo item?`)
      return
    }
  }
  // "É urgente" and "Outra data" need the day, and only the day: asked here,
  // so the model does not ask the whole deadline question again.
  if (/^(\[menu\]\s*)?(É urgente, preciso antes do prazo normal|Tenho uma data, vou te dizer o dia)$/i.test(userText.trim())) {
    console.log(`ai: prazo urgente/outra data — pergunta do dia sem chamar a IA (chatId=${chatId})`)
    await sendText(chatId, /urgente/i.test(userText) ? 'Entendi! Pra qual dia você precisa? 📅' : 'Pode me dizer o dia? 📅')
    return
  }
  // 15/12: um tipo de panfleto escolhido na lista (um produto só) recebe a
  // foto do produto e segue como um modelo tocado no carrossel.
  const grupoUnico = grupoDeProdutoUnico(userText)
  if (grupoUnico?.produto) {
    console.log(`ai: tipo escolhido na lista — foto de "${grupoUnico.produto}" sem chamar a IA (chatId=${chatId})`)
    turnosSessao.set(chatId, { n: AI_TURNOS_INICIO, at: Date.now() })
    await enviarFotoProduto(chatId, grupoUnico.produto)
  }
  // Tapped a model in the opening carousel: the deadline comes next (asked
  // on 13/12), unless it was already said or this item joins an order that
  // has one.
  if (
    (CARROSSEL_ABERTURA.some((f) => f.opcoes.some((o) => o.produto === userText.trim())) || PANFLETO_FOLHAS.has(userText.trim()) || !!grupoUnico) &&
    !itensDoPedidoContext(chatId) && !semPedidos() &&
    !log.some((e) => e.chatId === chatId && e.direction === 'in' && (e.seq ?? 0) < seq && e.timestamp >= inicioDaConversa(chatId, seq) && PRAZO_NA_CONVERSA.test(e.text))
  ) {
    console.log(`ai: modelo escolhido no carrossel — pergunta de prazo sem chamar a IA (chatId=${chatId})`)
    await perguntarPrazo(chatId)
    return
  }
  // A bare greeting that opens a conversation gets the greeting back, from
  // here — no model call. Asked for on 17/11: "Olá, Túlio, tudo bem? Em que
  // posso te ajudar hoje?", not a recap of last week's order. Skipped when the
  // customer came from an ad (Sophia opens with the ad's product) or sent a file.
  const apresentar = apresentarSophia.delete(chatId)
  const nomeCliente = nomeDoCliente(chatId, pushName)
  // 15/12: the ad's ready-made message ("Vi seu anúncio e gostaria de mais
  // informações") gets the same greeting with the three buttons.
  const abreAnuncio = MENSAGEM_PADRAO_ANUNCIO.test(normalize(userText).trim())
  if ((ehSaudacao(userText) || abreAnuncio) && (buildHistory(chatId, seq).length === 0 || conversaParada(chatId, seq)) && (!anuncioContext(chatId) || abreAnuncio) && !temMidiaPendente(chatId)) {
    const nome = nomeCliente
    const t = normalize(userText)
    const abre = /bom dia/.test(t) ? 'Bom dia' : /boa tarde/.test(t) ? 'Boa tarde' : /boa noite/.test(t) ? 'Boa noite' : 'Olá'
    // 15/12: sem o emoji de robô. Quem vem do anúncio (Google ou Meta) sem
    // dizer o produto recebe uma pergunta própria: que bom que viu, qual produto.
    const ola = `${abre}${nome ? `, ${nome}` : ''}, tudo bem?`
    const souSophia = apresentar ? ' Eu sou a Sophia, assistente virtual da Quick Gráfica.' : ''
    // 15/12: perfil sem nome de pessoa (empresa, profissão, abreviação):
    // a Sophia pergunta com quem fala, pra chamar pelo nome dali em diante.
    const comQuem = nome ? '' : ' Com quem eu falo?'
    const parado = semPedidos()
    const texto = parado
      ? `${ola}${abreAnuncio ? ' Que bom que você viu o nosso anúncio!' : ''}${souSophia}${comQuem}\n\n${avisoSemPedidos()}`
      : abreAnuncio
        ? `${ola} Que bom que você viu o nosso anúncio! 😊${souSophia}${comQuem} ${comQuem ? 'E qual' : 'Qual'} produto você está procurando? Assim eu já te ajudo com o orçamento.`
        : `${ola}${souSophia}${comQuem} ${comQuem ? 'E em' : 'Em'} que posso te ajudar hoje? 😊`
    console.log(`ai: saudação de início de conversa respondida sem chamar a IA (chatId=${chatId})`)
    // 13/12: the same greeting, with the ways to go on as buttons. 15/12:
    // WhatsApp keeps a link button in a message of its own, so "Falar com
    // atendente" comes right below and opens the attendant's WhatsApp in one tap.
    const comBotoes = await sendButtons(chatId, texto, [
      { id: 'wiz|montar', title: parado ? 'Ver valores' : 'Montar pedido agora' },
      { id: 'wiz|acompanhar', title: 'Acompanhar pedido' },
    ])
    if (!comBotoes.ok) {
      const sent = await sendText(chatId, texto)
      if (!sent.ok) console.error('ai: send failed:', sent.data)
    }
    // 17/12: o botão de atendente logo na saudação aparecia antes de o
    // cliente perguntar algo. Agora ele só vem quando o cliente pede ou a
    // Sophia chama a equipe.
    return
  }
  {
    const passo = PASSOS_PANFLETO[userText.trim()]
    if (passo) {
      console.log(`ai: panfleto mais nobre — passo "${userText.trim()}" sem chamar a IA (chatId=${chatId})`)
      turnosSessao.set(chatId, { n: AI_TURNOS_INICIO, at: Date.now() })
      if (passo.foto) await enviarFotoProduto(chatId, passo.foto)
      await sendAiOptions(chatId, { pergunta: passo.pergunta, opcoes: passo.opcoes })
      return
    }
  }
  {
    const tri = respostaDeTriagem(userText)
    if (tri && tri.opcoes.length >= 2) {
      console.log(`ai: resposta da pergunta de filtro — carrossel com ${tri.opcoes.length} modelos sem chamar a IA (chatId=${chatId})`)
      turnosSessao.set(chatId, { n: AI_TURNOS_INICIO, at: Date.now() })
      await sendAiOptions(chatId, { pergunta: tri.pergunta, opcoes: tri.opcoes.map((o) => ({ titulo: o.titulo, descricao: o.descricao, valor: o.produto, produto: o.produto })) })
      return
    }
  }
  if (userText.trim() === ADESIVO_DESTAQUE.valor) {
    console.log(`ai: adesivo que se destaca — carrossel com ${ADESIVO_DESTAQUE.opcoes.length} produtos sem chamar a IA (chatId=${chatId})`)
    turnosSessao.set(chatId, { n: AI_TURNOS_INICIO, at: Date.now() })
    await sendAiOptions(chatId, { pergunta: ADESIVO_DESTAQUE.pergunta, opcoes: ADESIVO_DESTAQUE.opcoes.map((o) => ({ titulo: o.titulo, descricao: o.descricao, valor: o.produto, produto: o.produto })) })
    return
  }
  {
    const pediuCopo =
      triagemAdesivo(userText) && ADESIVO_COPO_RE.test(userText) &&
      (buildHistory(chatId, seq).length <= 2 || novoItemRecente(chatId)) &&
      !anuncioContext(chatId) && !temMidiaPendente(chatId) && !PERGUNTA_DIRETA.test(normalize(userText))
    if (pediuCopo) novoItemEm.delete(chatId)
    const materiais = materiaisDaFolha(pediuCopo ? USO_COPO : userText)
    if (materiais) {
      const copo = pediuCopo || userText.trim() === USO_COPO
      console.log(`ai: adesivo pela ${FOLHA_ADESIVO}${copo ? ' (copo)' : ''} — foto e ${materiais.length} materiais sem chamar a IA (chatId=${chatId})`)
      turnosSessao.set(chatId, { n: AI_TURNOS_INICIO, at: Date.now() })
      if (pediuCopo && apresentar) {
        const r = await sendText(chatId, fraseApresentacao(nomeCliente))
        if (!r.ok) console.error('ai: send failed:', r.data)
      }
      await enviarFotoProduto(chatId, FOLHA_ADESIVO)
      await sendAiOptions(chatId, {
        pergunta: copo
          ? 'Pra copo, o mais pedido é o vinil: é à prova d\'água, mais em conta e fica pronto mais rápido. O DTF UV tem verniz e alto relevo, é mais durável, mas custa mais por ser um material de alto padrão. Qual você prefere?'
          : 'Pra esse uso, indico estes materiais. O formato (redondo, quadrado ou no contorno da arte) sai do corte, do jeito que você quiser. Qual material você prefere?',
        opcoes: materiais,
      })
      return
    }
  }
  {
    const abertura = carrosselDeAbertura(userText)
    const itemNovo = novoItemRecente(chatId)
    // 15/12: "demora quanto tempo e qual a menor quantidade?" recebeu a lista
    // de usos do adesivo, sem resposta. Pergunta direta vai pra IA responder.
    const perguntaDireta = PERGUNTA_DIRETA.test(normalize(userText))
    if (perguntaDireta && abertura) console.log(`ai: pergunta direta — sem filtro nem carrossel de abertura (chatId=${chatId})`)
    const inicioDeItem = (buildHistory(chatId, seq).length <= 2 || itemNovo) && !anuncioContext(chatId) && !temMidiaPendente(chatId) && !perguntaDireta
    const atalho = inicioDeItem ? atalhoPanfleto(userText) : undefined
    if (atalho) {
      novoItemEm.delete(chatId)
      turnosSessao.set(chatId, { n: AI_TURNOS_INICIO, at: Date.now() })
      if (apresentar) {
        const r = await sendText(chatId, fraseApresentacao(nomeCliente))
        if (!r.ok) console.error('ai: send failed:', r.data)
      }
      if (atalho === 'nobre') {
        const passo = PASSOS_PANFLETO['Quero um panfleto mais nobre']
        console.log(`ai: panfleto mais nobre pedido direto — passo do papel sem chamar a IA (chatId=${chatId})`)
        if (passo.foto) await enviarFotoProduto(chatId, passo.foto)
        await sendAiOptions(chatId, { pergunta: passo.pergunta, opcoes: passo.opcoes })
        return
      }
      const tri = respostaDeTriagem('Quero um panfleto com dobra')
      if (tri) {
        console.log(`ai: panfleto com dobra pedido direto — folders sem chamar a IA (chatId=${chatId})`)
        await sendAiOptions(chatId, { pergunta: tri.pergunta, opcoes: tri.opcoes.map((o) => ({ titulo: o.titulo, descricao: o.descricao, valor: o.produto, produto: o.produto })) })
        return
      }
    }
    if (inicioDeItem && (abertura?.triagem || triagemAdesivo(userText))) {
      novoItemEm.delete(chatId)
      const pergunta = abertura?.triagem?.pergunta ?? TRIAGEM_ADESIVO.pergunta
      const opcoes = abertura?.triagem
        ? abertura.triagem.grupos.map((g) => ({ titulo: g.titulo, descricao: g.descricao, valor: g.valor }))
        : TRIAGEM_ADESIVO.opcoes
      console.log(`ai: pergunta de filtro antes do carrossel sem chamar a IA — "${pergunta}" (chatId=${chatId})`)
      await sendAiOptions(chatId, { pergunta: apresentar ? `${fraseApresentacao(nomeCliente)}\n\n${pergunta}` : pergunta, opcoes })
      return
    }
    if (abertura && inicioDeItem) {
      novoItemEm.delete(chatId)
      console.log(`ai: carrossel de abertura sem chamar a IA — "${abertura.pergunta}" (chatId=${chatId})`)
      // A próxima resposta já vai no modelo principal (Haiku): a abertura,
      // que era o motivo do Sonnet, foi feita aqui.
      turnosSessao.set(chatId, { n: AI_TURNOS_INICIO, at: Date.now() })
      await sendAiOptions(chatId, {
        pergunta: apresentar ? `${fraseApresentacao(nomeCliente)}\n\n${abertura.pergunta}` : abertura.pergunta,
        opcoes: abertura.opcoes.map((o) => ({ titulo: o.titulo, descricao: o.descricao, valor: o.produto, produto: o.produto })),
      })
      return
    }
  }
  // 03/12: desistiu → as pendências e o lembrete pra equipe deste orçamento
  // saem (a Sophia pergunta o motivo, pelas instruções). Irritado → a equipe
  // é avisada na hora, sem esperar o cliente pedir.
  if (DESISTIU.test(userText)) {
    itensDoPedido.delete(chatId)
    novoItemEm.delete(chatId)
    const descartadas = tirarPendencias(chatId)
    const lembrete = lembretesEquipe.get(chatId)
    if (lembrete) {
      clearTimeout(lembrete)
      lembretesEquipe.delete(chatId)
    }
    console.log(`desistencia: ${chatId} — "${userText.trim().slice(0, 60)}"${descartadas.length ? ` (pendências descartadas: ${descartadas.join('; ')})` : ''}`)
  }
  const irritado = FRUSTRACAO.test(userText)
  if (irritado && Date.now() - (avisoIrritacao.get(chatId) ?? 0) > 30 * 60 * 1000) {
    avisoIrritacao.set(chatId, Date.now())
    console.log(`irritacao: ${chatId} — "${userText.trim().slice(0, 60)}" — equipe avisada`)
    void avisarEquipe(chatId, pushName, `⚠️ Cliente parece insatisfeito: "${userText.trim().slice(0, 80)}"`)
    agendarLembreteEquipe(chatId, 'atendimento')
  }
  if (apresentar) {
    const r = await sendText(chatId, fraseApresentacao(nomeCliente))
    if (!r.ok) console.error('ai: apresentação não enviada:', r.data)
  }
  try {
    // Photos and PDFs the customer sent in this burst go in as real image /
    // document blocks, so the model sees them. Only this turn: the history
    // keeps the "[imagem]" text line, and Sophia's own reply (which describes
    // what she saw) carries it forward — re-sending the file on every later
    // message would pay for it again each time.
    const midia = await blocosDeMidia(chatId)
    const textoCliente = [...midia.avisos, userText || '(mensagem vazia)'].join('\n')
    const messages: Anthropic.Messages.MessageParam[] = [
      ...buildHistory(chatId, seq),
      { role: 'user', content: midia.blocos.length ? [...midia.blocos, { type: 'text', text: textoCliente }] : textoCliente },
    ]

    // Adds the WhatsApp profile name (when we have one) as its own, uncached
    // system block — placed after the cached instructions/catalog blocks so it
    // varies per customer without invalidating that cache. Lets the assistant
    // greet by name without having to ask for it on every conversation.
    // Sonnet only opens conversations, which come spread out: a 1-hour cache
    // write (2x the price) would rarely be read back, the 5-minute one covers
    // the opening turns.
    const modelo = modeloDoTurno(chatId)
    const base = buildSystem(modelo === AI_MODEL_INICIO && modelo !== AI_MODEL ? '5m' : '1h')
    // Day only, never the time: this block sits before the conversation, and a
    // value that changed every minute would void the cached history each turn.
    const hoje = new Date().toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo', weekday: 'long', day: '2-digit', month: '2-digit', year: 'numeric' })
    const extras: Anthropic.Messages.TextBlockParam[] = [{ type: 'text', text: `Hoje é ${hoje} (horário de Brasília).` }]
    {
      const nome = nomeDoCliente(chatId, pushName)
      if (clientes[chatId]?.nomeDito && nome) {
        extras.push({ type: 'text', text: `Nome do cliente (ele mesmo disse): ${nome}. Chame por esse nome.` })
      } else if (nome) {
        extras.push({ type: 'text', text: `Nome do cliente (perfil do WhatsApp, pode não ser o nome que ele usa pra se apresentar): ${pushName}` })
      } else {
        extras.push({
          type: 'text',
          text: `O perfil do WhatsApp deste cliente não traz um nome de pessoa${pushName ? ' (é nome de empresa, profissão ou abreviação)' : ''}. Não chame o cliente pelo perfil. Se a conversa ainda não perguntou, pergunte uma vez, de forma natural, com quem você fala; quando ele disser, chame pelo nome.`,
        })
      }
    }
    const recesso = avisoRecesso()
    if (recesso) extras.push({ type: 'text', text: recesso })
    {
      const neg = negociacaoPix.get(chatId)
      if (neg?.aceito) extras.push({ type: 'text', text: `Desconto no Pix já combinado nesta conversa: ${neg.aceito}% sobre o total. Item novo entra com o mesmo desconto.` })
    }
    if (apresentar) extras.push({ type: 'text', text: 'Você acabou de se apresentar ao cliente: não se apresente nem cumprimente de novo.' })
    if (irritado) {
      extras.push({
        type: 'text',
        text: 'O cliente parece irritado e a equipe já foi avisada: reconheça em meia frase, diga que alguém da equipe já vai falar com ele e resolva o que ele pediu, sem enrolar.',
      })
    }
    const memoria = clienteContext(chatId)
    if (memoria) extras.push({ type: 'text', text: memoria })
    const anterior = conversaAnteriorContext(chatId, seq)
    if (anterior) extras.push({ type: 'text', text: anterior })
    const carrinho = itensDoPedidoContext(chatId)
    if (carrinho) extras.push({ type: 'text', text: carrinho })
    const prazo = prazoCombinado(chatId, seq)
    if (prazo) {
      extras.push({
        type: 'text',
        text: `Prazo já respondido pelo cliente nesta conversa: "${prazo}". Não pergunte o prazo de novo, nem para item novo; se ele disse que é urgente e ainda não deu o dia, pergunte só o dia.`,
      })
    }
    const arte = arteRespondida(chatId, seq)
    if (arte) {
      extras.push({
        type: 'text',
        text: `Arte já respondida pelo cliente nesta conversa: "${arte.slice(0, 120)}". Não pergunte da arte de novo.`,
      })
    }
    const anuncio = anuncioContext(chatId)
    if (anuncio) extras.push({ type: 'text', text: anuncio })
    const system = extras.length ? [...base, ...extras] : base

    let replyText = ''

    // Every reply used to go out quoting the customer's message — intro and
    // options both, so one short answer showed the same quote twice. A quote
    // only helps when the customer wrote again while this one was being
    // answered, and then once is enough.
    let jaCitou = false
    const citar = (): string | undefined => {
      if (jaCitou) return undefined
      const chegouOutra = log.some((e) => e.chatId === chatId && e.direction === 'in' && (e.seq ?? 0) > seq)
      if (!chegouOutra) return undefined
      jaCitou = true
      return wamid
    }

    // Two guards against the model going round in circles. On 04/10 a rule in
    // the instructions and a calculator result contradicted each other and the
    // model alternated between the same two calls until the round limit — the
    // customer got "me embolei" on every message, a plain "Oi" included, because
    // the unanswered request was still in the history. (1) An identical call in
    // the same turn is answered with "you already have this", not run again.
    // (2) The last round cannot call tools at all, so it always ends in text.
    const jaConsultou = new Set<string>()
    let refezResumo = false

    for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
      const ultima = round === MAX_TOOL_ROUNDS - 1
      const response = await criarResposta({
        model: modelo,
        // Sonnet 5 thinks by default at "high" effort, and the thinking counts
        // toward max_tokens: on 18/10 a five-round turn spent 1,000-2,000
        // output tokens per round on thinking the customer never sees, hit the
        // 2,048 cap and ended in "me embolei". "low" keeps short thinking for
        // the price maths and drops the rest; 4,096 leaves room for it.
        max_tokens: 4096,
        output_config: { effort: AI_EFFORT },
        system,
        tools: AI_TOOLS_ATIVAS,
        ...(ultima ? { tool_choice: { type: 'none' as const } } : {}),
        messages: withCacheBreakpoint(messages),
      })
      registrarUso(chatId, round, response.usage, modelo)
      const cortada = response.stop_reason === 'max_tokens'
      if (cortada) console.error(`ai: resposta cortada no limite de tokens de saída (chatId=${chatId}, rodada=${round + 1})`)

      const toolUses = response.content.filter(
        (b): b is Anthropic.Messages.ToolUseBlock => b.type === 'tool_use',
      )

      if (toolUses.length === 0) {
        replyText = cortada ? semFraseCortada(textOf(response.content)) : textOf(response.content)
        replyText = semPrecoAntesDoResumo(chatId, replyText, userText)
        replyText = semSaudacaoRepetida(chatId, replyText, seq)
        replyText = semPerguntaDeArteRepetida(chatId, replyText, seq)
        replyText = semLinkPrometido(chatId, replyText)
        replyText = comPlantaoDeUrgencia(chatId, replyText)
        // 14/12 21h43: os 1.000 folders sumiram do resumo (o Haiku não seguiu
        // a lista de itens guardados) e o pedido fechou só com o cartão. O
        // resumo que deixa de fora um item guardado volta pra ser refeito,
        // uma vez por mensagem.
        const faltando = !ultima && !refezResumo ? itensForaDoResumo(chatId, replyText) : []
        if (faltando.length) {
          refezResumo = true
          console.log(`ai: resumo sem ${faltando.length} item(ns) guardado(s) — refazendo (chatId=${chatId})`)
          messages.push({ role: 'assistant', content: response.content })
          messages.push({
            role: 'user',
            content: `[sistema] Esse resumo deixou de fora: ${faltando.join(' | ')}. Refaça o resumo do pedido com TODOS os itens, cada um com o seu valor (calcule o que ainda não tem), e some o total. Responda só com o resumo novo.`,
          })
          continue
        }
        const colchetes = opcoesEntreColchetes(replyText)
        if (colchetes) {
          console.log(`ai: opções entre colchetes viraram lista sem nova chamada (chatId=${chatId})`)
          // 13/12: "Precisa de mais alguma coisa?" no texto e "Qual você
          // prefere?" nos botões logo abaixo — duas perguntas pra mesma
          // escolha. Texto curto que já termina perguntando vira o corpo dos
          // botões, numa mensagem só.
          let { intro, pergunta } = colchetes
          if (!pergunta && intro.endsWith('?') && intro.length <= 900) {
            pergunta = intro
            intro = ''
          }
          // 14/12: "Anotado: 250 cartões…" e "Precisa de mais algum item?"
          // saíam em duas mensagens. Cabendo, vão numa só.
          if (intro && pergunta && intro.length + pergunta.length + 2 <= 1000) {
            pergunta = `${intro}\n\n${pergunta}`
            intro = ''
          }
          if (intro) {
            const sent = await sendText(chatId, intro, citar())
            if (!sent.ok) console.error('ai: send failed:', sent.data)
          }
          await sendAiOptions(
            chatId,
            { pergunta: pergunta ?? 'Qual você prefere?', opcoes: colchetes.opcoes.map((t) => ({ titulo: t, valor: t })) },
            citar(),
          )
          return
        }
        // A quote that ends in "Fecho assim?" without oferecer_fechamento used
        // to go out with no buttons (18/10), so "Fecha assim" by text then cost
        // another turn just to show them. Attach them here instead — except
        // when the text says the team still has to confirm the value.
        const fech = separarFechamento(replyText)
        if (fech.pergunta && fech.corpo !== replyText && /R\$\s*\d/.test(fech.corpo) && !/equipe[^.\n]{0,60}confirm|confirm[^.\n]{0,60}equipe/i.test(replyText)) {
          const valor = valorDoOrcamento(fech.corpo)
          if (valor) pendingOrder.set(chatId, { valor, at: Date.now() })
          // Buttons only once the customer said there is nothing else; until
          // then the closing question becomes that question.
          if (!perguntouMaisAlgoAposOrcamento(chatId, seq)) {
            console.log(`ai: orçamento com pergunta de fechamento — trocada por "mais alguma coisa?" (chatId=${chatId})`)
            if (await enviarComPerguntaPadrao(chatId, `${fech.corpo}\n\n${PERGUNTA_MAIS_ALGO_PADRAO}`, citar())) return
            const sent = await sendText(chatId, `${fech.corpo}\n\n${PERGUNTA_MAIS_ALGO_PADRAO}`, citar())
            if (!sent.ok) console.error('ai: send failed:', sent.data)
            return
          }
          console.log(`ai: orçamento com pergunta de fechamento — botões anexados sem nova chamada (chatId=${chatId})`)
          const sent = await sendText(chatId, fech.corpo, citar())
          if (!sent.ok) console.error('ai: send failed:', sent.data)
          const buttons = await offersOrderButtons(chatId, fech.pergunta)
          if (!buttons.ok) await sendText(chatId, fech.pergunta)
          return
        }
        // A quote that already ends in "precisa de mais alguma coisa?": keep
        // its value for the Purchase event the close buttons will send later.
        if (/R\$\s*\d/.test(replyText) && terminaPerguntandoMaisAlgo(replyText)) {
          const valor = valorDoOrcamento(replyText)
          if (valor) pendingOrder.set(chatId, { valor, at: Date.now() })
        }
        replyText = umaPerguntaSo(chatId, replyText)
        const escolha = pedeEscolhaEmTexto(replyText)
        const lista = (escolha ? (opcoesEmLista(replyText) ?? opcoesNaPergunta(replyText)) : null) ?? opcoesDepoisDaPergunta(replyText)
        if (!lista && (await enviarComPerguntaPadrao(chatId, replyText, citar()))) return
        if (lista) {
          console.log(`ai: lista em texto virou botões sem nova chamada (chatId=${chatId})`)
          if (semEnfeite(lista.intro)) {
            const sent = await sendText(chatId, lista.intro, citar())
            if (!sent.ok) console.error('ai: send failed:', sent.data)
          }
          await sendAiOptions(chatId, { pergunta: lista.pergunta, opcoes: lista.opcoes }, citar())
          return
        }
        // A choice that cannot be split into buttons goes out as written. Asking
        // the model to redo it as buttons (COBRAR_BOTOES, until 15/10) cost a
        // whole extra call and, worse, its "só uma frase curta" rule threw away
        // the answer itself: on 15/10 a customer asked the difference between
        // two roll ups and got only "Qual você prefere?".
        if (escolha) console.log(`ai: escolha em texto sem opções separáveis — enviada como texto (chatId=${chatId})`)
        break
      }

      // `mostrar_opcoes` sends its own WhatsApp message (buttons/list) and ends the
      // turn — the customer needs to tap before we continue, so stop here instead
      // of looping back to the model.
      const showOptions = toolUses.find((tu) => tu.name === 'mostrar_opcoes')
      if (showOptions) {
        // Any text written alongside the options used to be thrown away, which
        // silently deleted exactly the consultative part — the "for your case
        // I'd go with X, because..." that makes the choice easier. Send it
        // first, then the options.
        // On 28/11 the text ended in "Como você prefere receber?" and the
        // options carried the same question, so it went out twice in a row.
        const pOpc = (showOptions.input as { pergunta?: unknown })?.pergunta
        // "Qual você prefere?" over "Não, só isso / Quero mais um item" (28/11
        // 17:50): the real question was the last line of the text above.
        const textoAntes = semLinkPrometido(chatId, textOf(response.content))
        const qTexto = ultimaPergunta(textoAntes)
        if (typeof pOpc === 'string' && /^(qual|o que) (voc[eê] )?(prefere|escolhe)\??$/i.test(pOpc.trim()) && qTexto.endsWith('?')) {
          ;(showOptions.input as { pergunta?: string }).pergunta = qTexto
        }
        // 14/12 13h05: "fica R$ 1.048,00" went out here, above the art
        // question, long before the summary.
        const intro = semEnfeite(semPrecoAntesDoResumo(chatId, tirarPerguntaRepetida(textoAntes, typeof pOpc === 'string' ? pOpc : ''), userText, true))
        if (intro) {
          const sent = await sendText(chatId, intro, citar())
          if (!sent.ok) console.error('ai: send failed:', sent.data)
        }
        ajustarOpcoesQuantidade(chatId, showOptions.input)
        await sendAiOptions(chatId, showOptions.input, citar())
        return
      }

      // `oferecer_fechamento` is the model saying "the quote is done and I'm not
      // waiting on an answer" — send whatever text came with it, then the close
      // buttons. This replaced an automatic "reply mentions R$" trigger, which
      // fired even when the reply ended in a question and talked over it.
      const offerClose = toolUses.find((tu) => tu.name === 'oferecer_fechamento')
      if (offerClose) {
        const oi = (offerClose.input ?? {}) as { valor_total?: unknown; produto?: unknown }
        const valor = toNumber(oi.valor_total)
        if (Number.isFinite(valor) && valor > 0) {
          pendingOrder.set(chatId, {
            valor: Math.round(valor * 100) / 100,
            produto: typeof oi.produto === 'string' ? oi.produto.slice(0, 120) : undefined,
            at: Date.now(),
          })
          // A complete quote with a price is a qualified lead — the step
          // between "started a chat" and "closed the order".
          sendCapiEvent('QualifiedLead', {
            phone: chatId,
            ctwaClid: clientes[chatId]?.ctwaClid,
            value: Math.round(valor * 100) / 100,
            contentName: typeof oi.produto === 'string' ? oi.produto.slice(0, 120) : undefined,
            dedupKey: `${clientes[chatId]?.ctwaClid}|${Math.round(valor * 100)}`,
          })
        } else {
          console.error(`ai: oferecer_fechamento sem valor_total válido (chatId=${chatId}): ${JSON.stringify(oi.valor_total)}`)
        }
        const { corpo, pergunta } = separarFechamento(semLinkPrometido(chatId, textOf(response.content)))
        // The order just closed (this is the turn after the "Fechar pedido"
        // tap, or right after it): no new buttons and no "mais alguma coisa?".
        if (fechouAgora(chatId)) {
          console.log(`ai: oferecer_fechamento logo após fechar — só o texto (chatId=${chatId})`)
          const sent = await sendText(
            chatId,
            corpo || 'Pedido fechado! ✅ Já avisei a equipe, que segue com você por aqui pro pagamento e a produção.',
            citar(),
          )
          if (!sent.ok) console.error('ai: send failed:', sent.data)
          return
        }
        // Called right at the quote: ask "mais alguma coisa?" first; the
        // buttons come when the customer says that's all (respondeuNadaMais).
        // Asked once: if they already said "nada mais" (and only, say, the
        // delivery changed since), the buttons go straight out.
        const jaDisse = disseNadaMaisEm.get(chatId)
        // 28/11 13:22 and 15:04: asked again and again. Whatever the customer
        // said back to "precisa de mais alguma coisa?" (and Sophia then
        // offering to close), the question was already asked — it is never
        // asked twice in a row.
        const ultimaSaida = log.filter((e) => e.chatId === chatId && e.direction === 'out' && (e.seq ?? 0) < seq).pop()
        const acabouDePerguntar = !!ultimaSaida && terminaPerguntandoMaisAlgo(ultimaSaida.text)
        if (acabouDePerguntar) disseNadaMaisEm.set(chatId, Date.now())
        if (!acabouDePerguntar && !perguntouMaisAlgoAposOrcamento(chatId, seq) && !(jaDisse && Date.now() - jaDisse < NADA_MAIS_VALE_MS)) {
          console.log(`ai: oferecer_fechamento antes de "mais alguma coisa?" — perguntado primeiro, botões depois (chatId=${chatId})`)
          const texto = !corpo ? PERGUNTA_MAIS_ALGO_PADRAO : terminaPerguntandoMaisAlgo(corpo) ? corpo : `${corpo}\n\n${PERGUNTA_MAIS_ALGO_PADRAO}`
          if (await enviarComPerguntaPadrao(chatId, texto, citar())) return
          const sent = await sendText(chatId, texto, citar())
          if (!sent.ok) console.error('ai: send failed:', sent.data)
          return
        }
        if (corpo) {
          const sent = await sendText(chatId, corpo, citar())
          if (!sent.ok) console.error('ai: send failed:', sent.data)
        }
        disseNadaMaisEm.set(chatId, Date.now())
        const buttons = await offersOrderButtons(chatId, pergunta)
        // The quote itself already went out above, so this is not silence — but
        // without the buttons the customer has no obvious way to say yes.
        if (!buttons.ok) {
          console.error('ai: botões de fechamento recusados:', JSON.stringify(buttons.data))
          await sendText(chatId, 'Quer que eu siga com esse pedido? É só me confirmar. 🙂')
        }
        return
      }

      // Text written next to a lookup never reaches the customer — it is the
      // model thinking aloud, billed as output. On 04/10 single rounds ran to
      // 1,200-2,000 output tokens for a two-line answer. Logged so the effect of
      // the "ferramenta primeiro, sem narrar" rule in instrucoes.md is visible.
      const narrado = textOf(response.content)
      if (narrado) {
        console.log(`ai: ${narrado.length} caracteres escritos junto de ferramenta, não enviados (chatId=${chatId}, rodada=${round + 1})`)
      }

      messages.push({ role: 'assistant', content: response.content })
      messages.push({
        role: 'user',
        content: await Promise.all(toolUses.map(async (tu) => {
          const chave = `${tu.name}:${JSON.stringify(tu.input ?? {})}`
          // Saving a note twice is harmless; everything else is a lookup whose
          // answer cannot change inside one turn.
          if (jaConsultou.has(chave) && tu.name !== 'salvar_nota_cliente') {
            console.error(`ai: chamada repetida de ${tu.name} na mesma resposta (chatId=${chatId}, rodada=${round + 1})`)
            return {
              type: 'tool_result' as const,
              tool_use_id: tu.id,
              content: CONSULTA_REPETIDA,
            }
          }
          jaConsultou.add(chave)
          return {
            type: 'tool_result' as const,
            tool_use_id: tu.id,
            content: await runAiTool(tu, chatId, pushName),
          }
        })),
      })
      if (round === MAX_TOOL_ROUNDS - 2) {
        console.error(`ai: ${MAX_TOOL_ROUNDS - 1} rodadas de ferramenta sem resposta — a próxima sai só em texto (chatId=${chatId})`)
      }
    }

    // Running out of tool rounds used to end in silence — the loop finished
    // with no text and this returned without sending anything. The customer
    // simply never heard back, with nothing in the logs to show why. Four
    // searches in one turn is unusual but reachable (search → retry with
    // another term → sheet calculation → confirmation search), and silence is
    // the worst possible answer.
    if (!replyText) {
      console.error(`ai: sem resposta após ${MAX_TOOL_ROUNDS} rodadas de ferramenta, chatId=${chatId}`)
      await sendText(
        chatId,
        'Desculpa, me embolei aqui procurando isso pra você. 😅 Pode me dizer de novo o que precisa, com o nome do produto se souber?',
        wamid,
      )
      return
    }

    // No automatic close buttons here: the model asks for them with
    // `oferecer_fechamento` when the conversation is actually at that point.
    const result = await sendText(chatId, replyText, citar())
    if (!result.ok) console.error('ai: send failed:', result.data)
  } catch (err) {
    console.error('ai: handling failed:', err)
    // 28/11 14:04: the Anthropic credit ran out and every customer got "pode
    // mandar de novo?" — which can never work. Credit or key trouble does not
    // fix itself: the team is told at once and the customer is told a person
    // answers. (Dedup in avisarEquipe keeps it to one alert per chat.)
    const e = err as { status?: number; message?: string }
    const semIA = e?.status === 401 || e?.status === 403 || /credit balance|billing|api key|authentication/i.test(String(e?.message ?? ''))
    if (semIA) {
      void avisarEquipe(chatId, pushName, '⚠️ A IA está fora do ar (crédito ou chave da Anthropic). Responda este cliente manualmente.', 'ia-fora')
      await sendText(chatId, 'Já chamei alguém da equipe pra te atender — eles te respondem por aqui em instantes. 🙂', wamid).catch(() => {})
      return
    }
    // An exception used to be swallowed here too, leaving the customer waiting
    // on a reply that was never coming.
    await sendText(
      chatId,
      'Tive um probleminha técnico agora. 😕 Pode mandar sua mensagem de novo? Se continuar, me avisa que eu chamo a equipe.',
      wamid,
    ).catch(() => {})
  }
}

// --- Webhook payload parsing ---

interface WaMessage {
  id: string
  from: string
  timestamp: string
  type: string
  text?: { body: string }
  image?: { id: string; mime_type: string; caption?: string }
  document?: { id: string; mime_type: string; filename?: string; caption?: string }
  audio?: { id: string; mime_type: string }
  video?: { id: string; mime_type: string; caption?: string }
  voice?: { id: string; mime_type: string }
  sticker?: { id: string; mime_type: string }
  reaction?: { message_id: string; emoji: string }
  location?: { latitude: number; longitude: number }
  // A tap on a quick-reply button of a template or product card (not one of
  // our interactive buttons, which arrive as 'interactive').
  button?: { text?: string; payload?: string }
  interactive?: {
    type: string
    button_reply?: { id: string; title: string }
    list_reply?: { id: string; title: string; description?: string }
    nfm_reply?: { name?: string; body?: string; response_json?: string }
  }
  // Message this one replies to (swipe-to-reply): Meta sends its id here.
  context?: { id?: string; from?: string }
  // Referral data from Click-to-WhatsApp ads
  referral?: WaReferral & { source_id?: string }
}

// A message the business sent from the WhatsApp Business app, on a number that
// is on the app and on the API at the same time ("coexistence").
interface WaEcho {
  id: string
  from?: string
  to: string
  timestamp?: string
  type: string
  text?: { body: string }
  image?: { caption?: string }
  document?: { filename?: string; caption?: string }
  video?: { caption?: string }
  interactive?: { body?: { text?: string } }
}

interface WaChangeValue {
  metadata?: { phone_number_id: string }
  contacts?: Array<{ profile: { name: string }; wa_id: string }>
  messages?: WaMessage[]
  message_echoes?: WaEcho[]
}

interface WaWebhookPayload {
  object: string
  entry?: Array<{
    id?: string
    changes?: Array<{
      field?: string
      value?: WaChangeValue & { standby?: WaChangeValue }
    }>
  }>
}

function textoEco(e: WaEcho): string {
  switch (e.type) {
    case 'text':
      return e.text?.body ?? ''
    case 'image':
      return e.image?.caption ? `[imagem] ${e.image.caption}` : '[imagem]'
    case 'document':
      return `[documento] ${e.document?.filename ?? ''} ${e.document?.caption ?? ''}`.trim()
    case 'video':
      return e.video?.caption ? `[vídeo] ${e.video.caption}` : '[vídeo]'
    case 'interactive':
      return e.interactive?.body?.text ?? '[mensagem interativa]'
    default:
      return `[${e.type}]`
  }
}

// Echoes of what the business sent from the app (a person, or Meta's agent).
// Logged as real outgoing messages — that is what the customer saw — and, on a
// live number, they pause Sophia in that chat (see PAUSA_HUMANO_MS).
function registrarEcos(phoneId: string, echoes: WaEcho[], pausar = true): void {
  for (const e of echoes) {
    if (!e?.to || !e.id) continue
    const chatId = chatKey(e.to, phoneId)
    // Meta can redeliver a webhook; the same echo must not be logged twice.
    if (log.some((x) => x.wamid === e.id)) continue
    const texto = textoEco(e).trim()
    if (!texto) continue
    // 22/12 (pedido do dono): a equipe manda só "---" no chat pelo app para
    // devolver a conversa à Sophia. Não pausa, não entra no histórico (a IA não
    // vê o "---") e tira a pausa e as esperas desse chat. Um "---" atrasado (mais de
    // 10 min, reentrega da Meta) é ignorado.
    if (e.type === 'text' && SINAL_RETOMAR.test(texto)) {
      const tsSinal = Number(e.timestamp) * 1000
      if (tsSinal > 0 && Date.now() - tsSinal > 10 * 60_000) continue
      if (sinaisRetomar.has(e.id)) continue
      sinaisRetomar.add(e.id)
      if (sinaisRetomar.size > 500) sinaisRetomar.delete(sinaisRetomar.values().next().value as string)
      retomarSophia(chatId)
      continue
    }
    logMessage({ direction: 'out', chatId, text: texto, timestamp: Date.now(), wamid: e.id, origem: 'eco' })
    const lembrete = lembretesEquipe.get(chatId)
    if (lembrete) {
      clearTimeout(lembrete)
      lembretesEquipe.delete(chatId)
    }
    // Replies from Meta's agent (standby) are not a person taking over: they
    // must not silence Sophia once the agent hands the conversation to us.
    // An echo that Meta held back for a while (a backlog after the webhook
    // came back) is not someone answering now: it must not silence Sophia.
    const tsEco = Number(e.timestamp) * 1000
    const ecoAntigo = tsEco > 0 && Date.now() - tsEco > 10 * 60_000
    if (pausar && !ecoAntigo && !emSombra(chatId) && PAUSA_HUMANO_MS > 0) {
      const primeira = !sophiaPausada(chatId)
      pausaHumano.set(chatId, Date.now() + PAUSA_HUMANO_MS)
      // The team answered: the wait for them starts over from the customer's next message.
      const espera = esperaEquipe.get(chatId)
      if (espera) {
        clearTimeout(espera)
        esperaEquipe.delete(chatId)
      }
      if (primeira) console.log(`humano: equipe respondeu pelo app em ${chatId} — Sophia pausada nesse chat`)
    }
  }
}

// On 14/12 Meta delivered a backlog when the webhook came back: an "Oi" sent
// at midnight arrived at 04h30 in the middle of an order and became an item,
// and several messages came twice, each one answered, so Sophia repeated her
// questions. A message is set aside when (1) a newer one from the same chat
// was already seen and this one is more than a minute older and arrived late,
// (2) it is a late greeting in a chat that is already talking, or (3) the same
// text or tap came again within 20 seconds.
const ultimoMsgTs = new Map<string, number>()
const ultimaEntrada = new Map<string, { texto: string; at: number }>()
function mensagemVelhaOuRepetida(chatId: string, wamid: string, tipo: string, texto: string, metaTs: number): string | undefined {
  const agora = Date.now()
  if (Number.isFinite(metaTs) && metaTs > 0) {
    const ultimo = ultimoMsgTs.get(chatId) ?? 0
    if (metaTs > ultimo) ultimoMsgTs.set(chatId, metaTs)
    const atraso = agora - metaTs
    if (atraso > 2 * 60_000 && ultimo - metaTs > 60_000) return 'atrasada'
    if (atraso > 10 * 60_000 && ehSaudacao(texto.replace(/^\[[^\]]*\]\s*/, ''))) {
      const conversaAtiva = log.some((e) => e.chatId === chatId && e.wamid !== wamid && (e.timestamp ?? 0) > agora - 30 * 60_000)
      if (conversaAtiva) return 'atrasada'
    }
  }
  if (tipo !== 'text' && tipo !== 'interactive' && tipo !== 'button') return undefined
  const norm = normalize(texto).replace(/\s+/g, ' ').trim()
  if (!norm) return undefined
  const quando = Number.isFinite(metaTs) && metaTs > 0 ? metaTs : agora
  const anterior = ultimaEntrada.get(chatId)
  ultimaEntrada.set(chatId, { texto: norm, at: quando })
  if (anterior && anterior.texto === norm && Math.abs(quando - anterior.at) < 20_000) return 'repetida'
  if (ultimaEntrada.size > 5000) {
    const velha = ultimaEntrada.keys().next().value
    if (velha) {
      ultimaEntrada.delete(velha)
      ultimoMsgTs.delete(velha)
    }
  }
  return undefined
}

function parseMessages(payload: WaWebhookPayload): Promise<void>[] {
  const pending: Promise<void>[] = []

  for (const entry of payload.entry ?? []) {
    for (const change of entry.changes ?? []) {
      // When Meta's own agent (Meta Business Agent) holds a conversation, the
      // customer's messages and the agent's replies reach us on the "standby"
      // field instead of "messages" — observe only: the agent owns the thread,
      // and any message we send would take it away from it (Meta's handover
      // protocol). Both payload shapes are accepted: the objects directly in
      // value, or nested under value.standby.
      const raw = change.value
      const nested = raw?.standby
      const value = raw && nested ? { ...raw, ...nested, metadata: nested.metadata ?? raw.metadata } : raw
      const emStandby = change.field === 'standby' || !!nested
      if (change.field === 'messaging_handovers') {
        console.log(`handover: ${JSON.stringify(raw).slice(0, 400)}`)
        continue
      }
      lerWebhookDirectSend(entry.id, change.field, raw)
      const phoneId = value?.metadata?.phone_number_id
      if (!value?.messages && !value?.message_echoes) {
        // Everything we don't act on is still described in the logs (field and
        // shape only — no message content), so a new kind of delivery, like the
        // way Meta's agent reports its own replies, can be recognised and handled.
        const v = (raw ?? {}) as Record<string, unknown>
        const soStatus = Object.keys(v).every((k) => ['messaging_product', 'metadata', 'statuses', 'contacts'].includes(k))
        if (!soStatus) {
          const forma = (o: unknown): string =>
            o && typeof o === 'object' && !Array.isArray(o)
              ? `{${Object.keys(o as Record<string, unknown>).join(',')}}`
              : Array.isArray(o)
                ? `[${o.length}]`
                : typeof o
          const chaves = Object.entries(v).map(([k, x]) => `${k}:${forma(x)}`).join(' ')
          console.log(`webhook: campo "${change.field ?? '?'}" (número ${phoneId ?? '?'}) não tratado — ${chaves}`)
        } else if (emStandby) {
          console.log(`webhook: standby só com status (número ${phoneId ?? '?'})`)
        }
        continue
      }
      // A mismatch here silently drops every message while /health still says
      // ok — the exact shape of "the bot stopped answering" with nothing in the
      // logs. One character wrong in the Railway variable is enough, so say so.
      if (!numeroConhecido(phoneId)) {
        console.error(
          `webhook: mensagem ignorada — phone_number_id "${phoneId}" não é o WHATSAPP_PHONE_NUMBER_ID ` +
            `"${PHONE_NUMBER_ID}" nem está em WHATSAPP_NUMEROS_SOMBRA / WHATSAPP_NUMEROS_ATIVOS`,
        )
        continue
      }
      const numero = phoneId as string
      if (numero !== PHONE_NUMBER_ID) {
        console.log(
          `webhook: número ${numero} campo "${change.field ?? '?'}"${emStandby ? ' (standby)' : ''} — ` +
            `${value.messages?.length ?? 0} msg, ${value.message_echoes?.length ?? 0} eco`,
        )
      }
      if (entry.id) {
        wabaPorNumero.set(numero, entry.id)
        if (numero === PHONE_NUMBER_ID && entry.id !== WABA_ID) WABA_ID = entry.id
        // Creates the "Falar com equipe" template ahead of the first tap, so
        // Meta's approval is usually done by the time someone needs it.
        if (EQUIPE_WHATSAPP && !modeloStatus.has(entry.id)) void statusModeloAviso(entry.id)
      }
      // Echoes are replies, so they are logged after the messages of the same
      // delivery — otherwise a reply could land in the history before the
      // question it answers.
      const ecos = Array.isArray(value.message_echoes) ? value.message_echoes : []
      if (!Array.isArray(value.messages)) {
        registrarEcos(numero, ecos, !emStandby)
        continue
      }

      const pushName = value.contacts?.[0]?.profile?.name ?? ''

      for (const msg of value.messages) {
        // "Pode mandar" / "Não mandar" (link do Asaas): só do número da equipe.
        if (ASAAS_API_KEY && NUMERO_ASAAS && mesmoNumeroBR(msg.from, NUMERO_ASAAS)) {
          const resp = lerRespostaLink(msg.button?.payload ?? msg.interactive?.button_reply?.id ?? '')
          if (resp) {
            if (!processedForAI.has(msg.id)) {
              processedForAI.add(msg.id)
              void responderLinkAsaas(resp, numero).catch((err) => console.error('asaas: resposta da equipe falhou:', err))
            }
            continue
          }
        }
        // "Pode cobrar" / "Não cobrar": só vale vindo do número da equipe.
        if (NUMERO_CONFIRMA && mesmoNumeroBR(msg.from, NUMERO_CONFIRMA)) {
          const resp = lerRespostaCobranca(msg.button?.payload ?? msg.interactive?.button_reply?.id ?? msg.text?.body ?? '')
          if (resp) {
            if (!processedForAI.has(msg.id)) {
              processedForAI.add(msg.id)
              void responderCobranca(resp, numero).catch((err) => console.error('cobrança: falhou:', err))
            }
            continue
          }
        }
        // 01/01 (#7e58bd): o WhatsApp mandou o número da equipe sem o 9
        // (553184479625), a comparação exata falhou e a Sophia respondeu a equipe
        // como se fosse cliente. Mesma comparação que o Asaas já usa.
        if (EQUIPE_WHATSAPP && mesmoNumeroBR(msg.from, EQUIPE_WHATSAPP)) {
          void equipeEscreveu(numero).catch((err) => console.error('aviso-equipe: reenvio em texto:', err))
          const corpo = msg.type === 'text' ? (msg.text?.body ?? '').trim() : ''
          if (corpo && corpo !== '---' && !processedForAI.has(msg.id)) {
            processedForAI.add(msg.id)
            const alvo = clienteDoAvisoRespondido(msg.context?.id)
            if (alvo.chatId) {
              const cliente = alvo.chatId
              void repassarDaEquipe(cliente, corpo, numero).catch((err) => console.error('repasse: falhou:', err))
            } else if ((alvo.motivo === 'varios' || alvo.motivo === 'citado-desconhecido') && Date.now() - dicaRepasseEm > 30 * 60 * 1000) {
              dicaRepasseEm = Date.now()
              console.log(`repasse: mensagem da equipe sem cliente certo (${alvo.motivo}) — pedi pra responder o aviso`)
              void sendText(
                chatKey(EQUIPE_WHATSAPP, numero),
                alvo.motivo === 'citado-desconhecido'
                  ? 'Não sei de qual cliente é esse aviso (é de antes de eu guardar isso), então não mandei nada. Responda um aviso mais novo do cliente ou responda pelo app, na conversa dele. Se for outra coisa, pode ignorar esta mensagem.'
                  : 'Pra eu mandar ao cliente, responda (arraste pro lado) o aviso dele e escreva a informação. Se for outra coisa, pode ignorar esta mensagem.',
              )
            }
          }
          continue
        }
        if (NAO_RESPONDER.has(msg.from)) {
          console.log(`webhook: mensagem de ${telefoneLegivel(msg.from)} no ${numero} — na lista de não responder, ignorada`)
          continue
        }
        // Outro número da própria Sophia (ex.: o resumo do 4442 chegando no
        // 0011): a equipe lê no app, a Sophia não responde.
        if (numerosProprios.has(msg.from) || (msg.type === 'text' && /Aviso automático da Sophia\.?\s*$/.test(msg.text?.body ?? ''))) {
          console.log(`webhook: mensagem de um número da própria Sophia (${telefoneLegivel(msg.from)}) no ${numero} — ignorada`)
          continue
        }
        // Every chat-scoped thing below (log, history, customer notes, pending
        // buttons, bursts) uses this key; only the primary number keeps the
        // bare customer number.
        const chatId = chatKey(msg.from, numero)
        const base = { wamid: msg.id, from: chatId, pushName, type: msg.type }
        let logText = `(${msg.type})`
        let audioId: string | undefined

        switch (msg.type) {
          case 'text':
            enqueue({ ...base, text: msg.text?.body })
            logText = msg.text?.body ?? logText
            break
          case 'image':
            enqueue({ ...base, text: msg.image?.caption, mediaId: msg.image?.id, mimeType: msg.image?.mime_type })
            if (msg.image?.id) guardarMidia(chatId, { mediaId: msg.image.id, mimeType: msg.image.mime_type })
            logText = msg.image?.caption ? `[imagem] ${msg.image.caption}` : '[imagem]'
            break
          case 'document':
            enqueue({ ...base, text: msg.document?.caption, mediaId: msg.document?.id, mimeType: msg.document?.mime_type, filename: msg.document?.filename })
            if (msg.document?.id) guardarMidia(chatId, { mediaId: msg.document.id, mimeType: msg.document.mime_type, filename: msg.document.filename })
            logText = `[documento] ${msg.document?.filename ?? ''}`.trim()
            break
          case 'audio':
            enqueue({ ...base, mediaId: msg.audio?.id, mimeType: msg.audio?.mime_type })
            logText = '[áudio]'
            audioId = msg.audio?.id
            break
          case 'video':
            enqueue({ ...base, text: msg.video?.caption, mediaId: msg.video?.id, mimeType: msg.video?.mime_type })
            logText = msg.video?.caption ? `[vídeo] ${msg.video.caption}` : '[vídeo]'
            break
          case 'voice':
            enqueue({ ...base, mediaId: msg.voice?.id, mimeType: msg.voice?.mime_type })
            logText = '[mensagem de voz]'
            audioId = msg.voice?.id
            break
          case 'sticker':
            enqueue({ ...base, mediaId: msg.sticker?.id, mimeType: msg.sticker?.mime_type })
            logText = '[figurinha]'
            break
          case 'reaction':
            enqueue({ ...base, reactionEmoji: msg.reaction?.emoji, reactionTargetWamid: msg.reaction?.message_id })
            logText = `[reação] ${msg.reaction?.emoji ?? ''}`.trim()
            break
          case 'location':
            enqueue({ ...base, latitude: msg.location?.latitude, longitude: msg.location?.longitude })
            logText = '[localização]'
            break
          case 'interactive': {
            const reply = msg.interactive?.button_reply ?? msg.interactive?.list_reply
            enqueue({ ...base, text: reply?.title })
            logText =
              msg.interactive?.type === 'nfm_reply'
                ? /"flow_token"\s*:\s*"arte\|/.test(msg.interactive.nfm_reply?.response_json ?? '')
                  ? '[ficha da arte preenchida]'
                  : '[ficha de cadastro preenchida]'
                : reply?.title
                  ? `[menu] ${reply.title}`
                  : '[menu]'
            break
          }
          case 'button': {
            // Seen live: "Tenho interesse" on a product card arrived as
            // "(button)" and Sophia answered "o clique não chegou completo".
            const t = msg.button?.text || msg.button?.payload
            enqueue({ ...base, text: t })
            logText = t ? `[botão] ${t}` : '[botão]'
            break
          }
          default:
            enqueue({ ...base, text: `(unsupported type: ${msg.type})` })
        }

        const ts = Date.now()
        // Late or repeated deliveries (see mensagemVelhaOuRepetida) are logged
        // with a mark, so the history and the order items know to skip them.
        const descartar = msg.type === 'reaction' ? undefined : mensagemVelhaOuRepetida(chatId, msg.id, msg.type, logText, Number(msg.timestamp) * 1000)
        if (descartar) logText = `[${descartar}] ${logText}`
        const seq = logMessage({ direction: 'in', chatId, pushName, text: logText, timestamp: ts, wamid: msg.id })
        if (msg.type !== 'reaction') tocarCliente(chatId, pushName, msg.referral?.ctwa_clid, msg.referral)

        // Meta's agent owns this conversation (standby): on a live number Sophia
        // only watches. On a shadow number she still works out her answer for
        // /sombra — waApi never sends it, so the agent keeps control.
        if (emStandby && !emSombra(chatId)) continue

        // Someone from the team is handling this chat from the phone (see
        // registrarEcos): the message is logged above, but Sophia stays quiet.
        if (sophiaPausada(chatId)) {
          console.log(`humano: ${chatId} em atendimento pela equipe — Sophia não respondeu`)
          if (msg.type !== 'reaction') esperarEquipeDepoisDoCliente(chatId, pushName)
          continue
        }

        // Skip auto-replying to plain reactions (a 👍 on an old message doesn't need a reply),
        // and skip messages we've already handled (Meta retried the webhook delivery).
        if (msg.type !== 'reaction' && !processedForAI.has(msg.id)) {
          processedForAI.add(msg.id)
          if (processedForAI.size > MAX_PROCESSED_FOR_AI) {
            const oldest = processedForAI.values().next().value
            if (oldest) processedForAI.delete(oldest)
          }
          if (descartar) {
            console.log(`entrada: mensagem ${descartar} em ${chatId} — Sophia não respondeu de novo`)
            continue
          }
          // 28/12 (#42f809): 12 mensagens que o WhatsApp não entrega pra API
          // ("unsupported") viraram 11 respostas quase iguais em 2 minutos.
          // A Sophia responde a primeira e fica quieta nas seguintes por 15 min.
          if (logText.startsWith('(unsupported')) {
            const antes = naoSuportadaRespondida.get(chatId)
            if (antes && Date.now() - antes < NAO_SUPORTADA_SILENCIO_MS) {
              console.log(`entrada: mais uma mensagem não suportada em ${chatId} — Sophia já pediu pra escrever, não respondeu de novo`)
              continue
            }
            naoSuportadaRespondida.set(chatId, Date.now())
          }

          if (msg.type === 'button' && msg.button?.payload?.startsWith('wiz|')) {
            // A carousel card's "Escolher" tap, if WhatsApp delivers it in the
            // template-button shape instead of as an interactive reply.
            const payload = msg.button.payload
            pending.push(enqueueForChat(chatId, () => handleWizardTap(chatId, payload, msg.id, pushName)))
          } else if (msg.type === 'interactive') {
            // Tap on an order-closing button or one of the AI's own mostrar_opcoes
            // buttons/list — handled deterministically, no AI call needed. Taps
            // are discrete, unambiguous actions, so they skip the burst wait
            // that plain text goes through below.
            const wizId = msg.interactive?.button_reply?.id ?? msg.interactive?.list_reply?.id
            if (wizId?.startsWith('wiz|')) {
              const tituloToque = msg.interactive?.button_reply?.title ?? msg.interactive?.list_reply?.title
              pending.push(enqueueForChat(chatId, () => handleWizardTap(chatId, wizId, msg.id, pushName, tituloToque)))
            } else if (msg.interactive?.type === 'nfm_reply' && /"flow_token"\s*:\s*"arte\|/.test(msg.interactive.nfm_reply?.response_json ?? '')) {
              const resposta = msg.interactive.nfm_reply?.response_json
              pending.push(enqueueForChat(chatId, () => receberFichaArte(chatId, resposta, msg.id, pushName)))
            } else if (msg.interactive?.type === 'nfm_reply' && /"flow_token"\s*:\s*"cadastro\|/.test(msg.interactive.nfm_reply?.response_json ?? '')) {
              const resposta = msg.interactive.nfm_reply?.response_json
              pending.push(enqueueForChat(chatId, () => receberFicha(chatId, resposta, msg.id, pushName)))
            } else {
              // Any other interactive reply — a WhatsApp Flow (nfm_reply), or a
              // subtype Meta adds later. This used to be dropped on the floor,
              // so the customer tapped something and nothing at all happened.
              // Send it to the assistant as text instead.
              console.error(`webhook: interactive sem id wiz| (tipo "${msg.interactive?.type}") — tratando como texto`)
              pending.push(enqueueForChat(chatId, () => handleWithAI(chatId, msg.id, logText, seq, pushName)))
            }
          } else {
            // Plain text/media: hold briefly in case more is coming from the same
            // chat (see scheduleBurst) instead of answering a possible fragment.
            // 22/12: áudio é transcrito antes e entra na rajada como texto.
            if (audioId && OPENAI_API_KEY && !descartar) {
              const id = audioId
              pending.push(
                transcreverAudio(chatId, id).then((falado) => {
                  const texto = falado ? `[áudio] ${falado}` : logText
                  if (falado) trocarTextoDoLog(chatId, seq, texto)
                  return scheduleBurst(chatId, msg.id, texto, seq, pushName)
                }),
              )
            } else {
              pending.push(scheduleBurst(chatId, msg.id, logText, seq, pushName))
            }
          }
        }
      }
      registrarEcos(numero, ecos, !emStandby)
    }
  }

  return pending
}

// --- Hono app ---

const app = new Hono()

// Global error handler
app.onError((err, c) => {
  console.error('unhandled error:', err)
  return c.json({ error: 'internal' }, 500)
})

// --- Meta-facing routes (no relay auth) ---

// Webhook verification handshake
app.get('/webhook', (c) => {
  const mode = c.req.query('hub.mode')
  const token = c.req.query('hub.verify_token')
  const challenge = c.req.query('hub.challenge')

  if (mode === 'subscribe' && token === VERIFY_TOKEN) {
    return c.text(challenge ?? '', 200)
  }
  return c.text('Forbidden', 403)
})

// Receive inbound messages
app.post('/webhook', async (c) => {
  const rawBody = await c.req.text()

  if (!verifySignature(rawBody, c.req.header('x-hub-signature-256'))) {
    // Still return 200 — logging the rejection is enough.
    // Returning 4xx would cause Meta to retry with the same bad signature.
    console.error('webhook: invalid signature')
    return c.text('ok', 200)
  }

  try {
    const payload = JSON.parse(rawBody) as WaWebhookPayload
    // Respond to Meta right away instead of waiting for the AI reply. The
    // actual reply goes out through its own WhatsApp API call (sendText/
    // sendButtons), never through this response body, so Meta gets nothing
    // by waiting for it — and waiting can backfire: a burst wait (up to
    // BURST_QUIET_MS/BURST_MAX_MS) plus several tool rounds can add up to
    // more than Meta's own webhook timeout, and when that happens Meta
    // re-delivers the SAME message. That's not hypothetical — it happened in
    // a real test on 2026-09-13 (chatId 553175550007, seq 57/58): the
    // customer's message was logged twice, ~23s apart, with the identical
    // wamid, right as that turn was grinding through a long tool-call loop.
    // The redelivery is deduped by `processedForAI` so it doesn't trigger a
    // second AI reply, but there's no upside to keeping the connection open
    // that long. This used to be intentional — blocking here so the reply
    // work wouldn't be cut off if Railway put the container to sleep right
    // after the handler returned — but that only matters if Railway's
    // Serverless/App-Sleeping is turned on for this service, and it isn't
    // (checked the service config: no serverless setting is set). If that
    // ever changes, this needs to go back to awaiting the replies.
    parseMessages(payload).forEach((p) =>
      p.catch((err) => console.error('webhook: background handling failed:', err)),
    )
  } catch (err) {
    console.error('webhook: parse error:', err)
  }

  return c.text('ok', 200)
})

// Health check
app.get('/health', (c) => {
  return c.json({ ok: true, queue_size: queue.length, uptime: Math.floor((Date.now() - START) / 1000) })
})

// --- Public pages required by Meta for app review (Privacy Policy & Data Deletion) ---

const PRIVACY_HTML = `<!doctype html>
<html lang="pt-br">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Política de Privacidade — Quick Gráfica</title>
<style>
  body{font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;max-width:760px;margin:2rem auto;padding:0 1rem;line-height:1.6;color:#222}
  h1{border-bottom:2px solid #e63946;padding-bottom:.5rem}
  h2{margin-top:2rem;color:#111}
  a{color:#e63946}
  small{color:#666}
  ul{padding-left:1.2rem}
</style>
</head>
<body>
<h1>Política de Privacidade</h1>
<p><small>Última atualização: 23 de setembro de 2026</small></p>

<p>A <strong>Quick Gráfica</strong> ("nós") respeita a privacidade dos seus clientes e trata dados pessoais conforme a Lei Geral de Proteção de Dados (LGPD — Lei nº 13.709/2018) e as políticas da Meta/WhatsApp.</p>

<h2>1. Dados que coletamos</h2>
<ul>
  <li><strong>Identificação de contato:</strong> nome exibido no WhatsApp e número de telefone.</li>
  <li><strong>Conteúdo da conversa:</strong> mensagens (texto, áudio, imagem, documento) enviadas voluntariamente pelo cliente para o atendimento comercial.</li>
  <li><strong>Dados de pedido:</strong> especificações do produto solicitado, endereço de entrega, forma de pagamento (quando informados pelo cliente).</li>
  <li><strong>Dados técnicos:</strong> horários das mensagens e identificadores da API do WhatsApp para operação do atendimento.</li>
</ul>

<h2>2. Finalidade</h2>
<p>Os dados são usados exclusivamente para:</p>
<ul>
  <li>Atender solicitações de orçamento, pedidos e suporte;</li>
  <li>Enviar propostas, confirmações e informações do pedido;</li>
  <li>Emitir nota fiscal e documentos comerciais;</li>
  <li>Melhorar a qualidade do atendimento por meio de análise agregada.</li>
</ul>

<h2>3. Compartilhamento com terceiros</h2>
<p>Para operar o atendimento, utilizamos serviços de:</p>
<ul>
  <li><strong>Meta Platforms / WhatsApp Business API</strong> — transporte e processamento das mensagens;</li>
  <li><strong>Provedores de IA (OpenAI e Anthropic)</strong> — processamento das mensagens para geração de respostas;</li>
  <li><strong>Railway</strong> — hospedagem do servidor de atendimento;</li>
  <li><strong>Google Sheets</strong> — registro interno de pedidos e histórico.</li>
</ul>
<p>Não vendemos, alugamos ou cedemos seus dados a terceiros para fins de marketing.</p>

<h2>4. Retenção</h2>
<p>Mensagens e dados de contato são mantidos pelo tempo necessário ao atendimento e cumprimento de obrigações legais (fiscais e comerciais), tipicamente por até 5 anos, após o que são eliminados ou anonimizados.</p>

<h2>5. Seus direitos (LGPD)</h2>
<p>Você pode, a qualquer momento, solicitar:</p>
<ul>
  <li>Confirmação da existência de tratamento dos seus dados;</li>
  <li>Acesso aos dados;</li>
  <li>Correção de dados incompletos, inexatos ou desatualizados;</li>
  <li>Anonimização, bloqueio ou eliminação de dados desnecessários ou excessivos;</li>
  <li>Portabilidade;</li>
  <li>Eliminação dos dados tratados com base no consentimento;</li>
  <li>Revogação do consentimento.</li>
</ul>

<h2>6. Como exercer seus direitos ou excluir seus dados</h2>
<p>Envie sua solicitação para <a href="mailto:contato@quickgrafica.com.br">contato@quickgrafica.com.br</a> ou pelo WhatsApp comercial. Para instruções detalhadas de exclusão, consulte a página de <a href="/data-deletion">Exclusão de Dados</a>.</p>

<h2>7. Segurança</h2>
<p>Adotamos medidas técnicas e administrativas razoáveis para proteger os dados contra acesso não autorizado, destruição, perda ou alteração acidental.</p>

<h2>8. Alterações</h2>
<p>Esta política pode ser atualizada. A data no topo indica a versão vigente.</p>

<h2>9. Contato</h2>
<p><strong>Quick Gráfica</strong><br>
E-mail: <a href="mailto:contato@quickgrafica.com.br">contato@quickgrafica.com.br</a><br>
Site: <a href="https://quickgrafica.com.br">quickgrafica.com.br</a></p>
</body>
</html>`

const DATA_DELETION_HTML = `<!doctype html>
<html lang="pt-br">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Exclusão de Dados — Quick Gráfica</title>
<style>
  body{font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;max-width:760px;margin:2rem auto;padding:0 1rem;line-height:1.6;color:#222}
  h1{border-bottom:2px solid #e63946;padding-bottom:.5rem}
  h2{margin-top:2rem;color:#111}
  a{color:#e63946}
  small{color:#666}
  ol{padding-left:1.2rem}
  .box{background:#f7f7f7;border-left:4px solid #e63946;padding:1rem;margin:1.5rem 0}
</style>
</head>
<body>
<h1>Solicitação de Exclusão de Dados</h1>
<p><small>Última atualização: 23 de setembro de 2026</small></p>

<p>Nos termos da Lei Geral de Proteção de Dados (LGPD) e das políticas da Meta, você tem o direito de solicitar a exclusão dos seus dados pessoais mantidos pela <strong>Quick Gráfica</strong>.</p>

<h2>Como solicitar</h2>
<ol>
  <li>Envie um e-mail para <a href="mailto:contato@quickgrafica.com.br?subject=Solicita%C3%A7%C3%A3o%20de%20exclus%C3%A3o%20de%20dados">contato@quickgrafica.com.br</a> com o assunto <em>"Solicitação de exclusão de dados"</em>.</li>
  <li>No corpo da mensagem, informe:
    <ul>
      <li>Nome completo</li>
      <li>Número de WhatsApp/telefone utilizado no atendimento</li>
      <li>E-mail de contato (para retorno)</li>
    </ul>
  </li>
  <li>Alternativamente, envie a solicitação diretamente pelo WhatsApp comercial da Quick Gráfica.</li>
</ol>

<div class="box">
<strong>Prazo:</strong> processamos a exclusão em até 15 dias corridos e enviamos confirmação por e-mail ou WhatsApp.
</div>

<h2>O que será excluído</h2>
<ul>
  <li>Histórico de mensagens do WhatsApp associado ao seu número;</li>
  <li>Dados de contato (nome, telefone, e-mail);</li>
  <li>Registros de atendimento e preferências.</li>
</ul>

<h2>O que pode ser retido</h2>
<p>Podemos reter, exclusivamente pelo tempo legal exigido, dados vinculados a obrigações fiscais e contábeis (notas fiscais, pedidos faturados) conforme legislação brasileira. Esses dados são mantidos com acesso restrito e não são utilizados para nenhum outro fim.</p>

<h2>Contato</h2>
<p><strong>Quick Gráfica</strong><br>
E-mail: <a href="mailto:contato@quickgrafica.com.br">contato@quickgrafica.com.br</a><br>
Site: <a href="https://quickgrafica.com.br">quickgrafica.com.br</a></p>
</body>
</html>`

const TERMS_HTML = `<!doctype html>
<html lang="pt-br">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Termos de Serviço — Quick Gráfica</title>
<style>
  body{font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;max-width:760px;margin:2rem auto;padding:0 1rem;line-height:1.6;color:#222}
  h1{border-bottom:2px solid #e63946;padding-bottom:.5rem}
  h2{margin-top:2rem;color:#111}
  a{color:#e63946}
  small{color:#666}
  ul{padding-left:1.2rem}
</style>
</head>
<body>
<h1>Termos de Serviço</h1>
<p><small>Última atualização: 24 de setembro de 2026</small></p>

<p>Estes Termos regulam o atendimento comercial e a compra de produtos gráficos oferecidos pela <strong>Quick Gráfica</strong> ("nós") por meio de canais digitais, incluindo o atendimento automatizado via WhatsApp ("Sophia").</p>

<h2>1. Sobre o serviço</h2>
<p>A Quick Gráfica oferece orçamento, personalização e produção de itens gráficos (banners, cartões, adesivos e produtos correlatos). O atendimento inicial pode ser realizado por um assistente virtual, que auxilia na cotação, esclarecimento de dúvidas e encaminhamento do pedido para produção.</p>

<h2>2. Pedidos e pagamento</h2>
<ul>
  <li>Orçamentos são estimativas e podem variar conforme especificações finais do pedido (dimensões, material, quantidade e prazo).</li>
  <li>A confirmação do pedido ocorre após aprovação do orçamento e, quando aplicável, confirmação do pagamento.</li>
  <li>Prazos de produção e entrega são informados no momento do orçamento e podem variar conforme a demanda.</li>
</ul>

<h2>3. Cancelamentos e trocas</h2>
<p>Pedidos personalizados, por sua natureza sob encomenda, seguem as exceções previstas no Código de Defesa do Consumidor para produtos fabricados sob medida. Problemas de qualidade ou divergência em relação ao pedido aprovado devem ser reportados o quanto antes pelo canal de atendimento.</p>

<h2>4. Uso do atendimento automatizado</h2>
<p>O assistente virtual (Sophia) é uma ferramenta de apoio para agilizar cotações e dúvidas frequentes. Casos que exijam atenção humana podem ser encaminhados a um atendente da Quick Gráfica.</p>

<h2>5. Propriedade intelectual</h2>
<p>Artes e materiais enviados pelo cliente para impressão são de responsabilidade do próprio cliente quanto a direitos autorais e de uso de imagem. A Quick Gráfica não se responsabiliza por violações de direitos de terceiros em conteúdos fornecidos pelo cliente.</p>

<h2>6. Privacidade</h2>
<p>O tratamento de dados pessoais é regido pela nossa <a href="/privacy">Política de Privacidade</a>.</p>

<h2>7. Alterações</h2>
<p>Estes Termos podem ser atualizados periodicamente. A data no topo indica a versão vigente.</p>

<h2>8. Contato</h2>
<p><strong>Quick Gráfica</strong><br>
E-mail: <a href="mailto:contato@quickgrafica.com.br">contato@quickgrafica.com.br</a><br>
Site: <a href="https://quickgrafica.com.br">quickgrafica.com.br</a></p>
</body>
</html>`

app.get('/privacy', (c) => c.html(PRIVACY_HTML))
app.get('/privacidade', (c) => c.html(PRIVACY_HTML))
app.get('/data-deletion', (c) => c.html(DATA_DELETION_HTML))
app.get('/exclusao-dados', (c) => c.html(DATA_DELETION_HTML))
app.get('/terms', (c) => c.html(TERMS_HTML))
app.get('/termos', (c) => c.html(TERMS_HTML))

// --- Auth middleware for local-facing routes ---

app.use('/poll', async (c, next) => {
  if (c.req.header('x-relay-secret') !== RELAY_SECRET) return c.json({ error: 'unauthorized' }, 401)
  await next()
})
app.use('/send', async (c, next) => {
  if (c.req.header('x-relay-secret') !== RELAY_SECRET) return c.json({ error: 'unauthorized' }, 401)
  await next()
})
app.use('/send-media', async (c, next) => {
  if (c.req.header('x-relay-secret') !== RELAY_SECRET) return c.json({ error: 'unauthorized' }, 401)
  await next()
})
app.use('/react', async (c, next) => {
  if (c.req.header('x-relay-secret') !== RELAY_SECRET) return c.json({ error: 'unauthorized' }, 401)
  await next()
})
app.use('/mark-read', async (c, next) => {
  if (c.req.header('x-relay-secret') !== RELAY_SECRET) return c.json({ error: 'unauthorized' }, 401)
  await next()
})

// --- Local MCP server-facing routes ---

// Poll for new messages
app.get('/poll', (c) => {
  const since = Number(c.req.query('since') ?? '0') || 0
  const messages = queue.filter((m) => m.id > since)
  const cursor = messages.length > 0 ? messages[messages.length - 1].id : since
  return c.json({ messages, cursor })
})

// Send text message
app.post('/send', async (c) => {
  const { to, text, reply_to } = await c.req.json<{ to: string; text: string; reply_to?: string }>()
  if (emSombra(to)) return c.json({ error: 'número em modo sombra' }, 409)

  const result = await sendText(to, text, reply_to)
  if (!result.ok) return c.json({ error: result.data }, httpStatus(result.status))

  const wamid = (result.data as { messages?: Array<{ id: string }> }).messages?.[0]?.id
  return c.json({ wamid })
})

// Send media message
app.post('/send-media', async (c) => {
  const { to, type, url, caption, filename, reply_to } = await c.req.json<{
    to: string
    type: 'image' | 'document' | 'audio' | 'video'
    url: string
    caption?: string
    filename?: string
    reply_to?: string
  }>()
  if (emSombra(to)) return c.json({ error: 'número em modo sombra' }, 409)

  const mediaObj: Record<string, unknown> = { link: url }
  if (caption) mediaObj.caption = caption
  if (filename && type === 'document') mediaObj.filename = filename

  const body: Record<string, unknown> = {
    messaging_product: 'whatsapp',
    to,
    type,
    [type]: mediaObj,
  }
  if (reply_to) body.context = { message_id: reply_to }

  const result = await waApi('/messages', body)
  if (!result.ok) return c.json({ error: result.data }, httpStatus(result.status))

  const wamid = (result.data as { messages?: Array<{ id: string }> }).messages?.[0]?.id
  logMessage({ direction: 'out', chatId: to, text: caption ? `[${type}] ${caption}` : `[${type}]`, timestamp: Date.now(), wamid })
  return c.json({ wamid })
})

// Send reaction
app.post('/react', async (c) => {
  const { to, wamid, emoji } = await c.req.json<{ to: string; wamid: string; emoji: string }>()
  if (emSombra(to)) return c.json({ error: 'número em modo sombra' }, 409)

  const result = await waApi('/messages', {
    messaging_product: 'whatsapp',
    to,
    type: 'reaction',
    reaction: { message_id: wamid, emoji },
  })
  if (!result.ok) return c.json({ error: result.data }, httpStatus(result.status))

  const sentId = (result.data as { messages?: Array<{ id: string }> }).messages?.[0]?.id
  return c.json({ wamid: sentId })
})

// Send read receipt
app.post('/mark-read', async (c) => {
  const { wamid } = await c.req.json<{ wamid: string }>()

  const result = await waApi('/messages', {
    messaging_product: 'whatsapp',
    status: 'read',
    message_id: wamid,
  })
  if (!result.ok) return c.json({ error: result.data }, httpStatus(result.status))
  return c.json({ ok: true })
})

// --- Conversation dashboard (read-only, token-protected) ---

// Returns the conversation log as JSON, newest last. The full log can be
// large (up to MAX_LOG entries) — big enough that a naive fetch of it truncates
// before reaching the newest entries at the end, which is exactly what you'd
// want when checking "did my test message just now go through". `limit`
// (default 50) returns only the last N entries, an optional `chatId` scopes to
// one conversation, and an optional `offset` pages through a long
// conversation from the start (0-indexed into the filtered list) instead of
// always anchoring to the end — needed because a single busy chat can still be
// too big for one fetch to see in full.
app.get('/log', (c) => {
  if (c.req.query('token') !== DASHBOARD_TOKEN) return c.json({ error: 'unauthorized' }, 401)
  const chatId = c.req.query('chatId')
  const limitParam = Number(c.req.query('limit'))
  const limit = Number.isFinite(limitParam) && limitParam > 0 ? Math.min(limitParam, MAX_LOG) : 50
  const filtered = chatId ? log.filter((e) => e.chatId === chatId) : log
  const offsetParam = Number(c.req.query('offset'))
  const hasOffset = Number.isFinite(offsetParam) && offsetParam >= 0
  const offset = hasOffset ? offsetParam : Math.max(0, filtered.length - limit)
  const page = filtered.slice(offset, offset + limit)
  return c.json({ total: filtered.length, offset, mostrando: page.length, log: page })
})

// Daily token totals from registrarUso — the numbers behind "why is this
// costing so much". `dias` defaults to the last 14; pass ?dias=N for more
// (capped at what's actually kept, see MAX_DIAS_USO). `mediaRodadasPorTurno`
// is `chamadas / turnos` for that day: close to 1 means most customer
// messages get answered in a single API call; anything well above that means
// a lot of turns are burning multiple tool rounds (searches, calculations,
// retries), which is the single biggest cost multiplier in this system.
function custoDoDia(d: UsoDia): { custoReais?: number; custoPorConversaReais?: number; porModeloReais?: Record<string, number> } {
  if (!d.porModelo) return {}
  const porModeloReais: Record<string, number> = {}
  let total = 0
  for (const [modelo, u] of Object.entries(d.porModelo)) {
    const p = PRECO_MODELO[modelo]
    if (!p) continue
    const usd = (u.input * p.input + u.output * p.output + u.cacheWrite5m * p.write5m + u.cacheWrite1h * p.write1h + u.cacheRead * p.read) / 1e6
    porModeloReais[modelo] = Math.round(usd * DOLAR_REAIS * 100) / 100
    total += usd * DOLAR_REAIS
  }
  return {
    custoReais: Math.round(total * 100) / 100,
    custoPorConversaReais: d.conversas ? Math.round((total / d.conversas) * 100) / 100 : undefined,
    porModeloReais,
  }
}

app.get('/custo', (c) => {
  if (c.req.query('token') !== DASHBOARD_TOKEN) return c.json({ error: 'unauthorized' }, 401)
  const diasParam = Number(c.req.query('dias'))
  const nDias = Number.isFinite(diasParam) && diasParam > 0 ? Math.min(diasParam, MAX_DIAS_USO) : 14
  const dias = Object.keys(uso)
    .sort()
    .slice(-nDias)
    .map((dia) => {
      const d = uso[dia]
      return {
        dia,
        turnos: d.turnos,
        chamadas: d.chamadas,
        mediaRodadasPorTurno: d.turnos > 0 ? Number((d.chamadas / d.turnos).toFixed(2)) : 0,
        inputTokens: d.inputTokens,
        outputTokens: d.outputTokens,
        cacheWriteTokens: d.cacheWriteTokens,
        cacheReadTokens: d.cacheReadTokens,
        ...custoDoDia(d),
      }
    })
  return c.json({ dolar: DOLAR_REAIS, dias })
})

// --- Quick Gráfica product API: shape probe ---
//
// Step one of replacing the static catalog snapshot. The sandbox this was
// written in can't reach the API, and guessing a JSON shape means writing a
// parser against an imaginary contract. So this endpoint calls the API from the
// server that CAN reach it and reports back what actually came: status, the
// top-level keys, how many products, and one sample product with its fields.
// The real importer gets written against that. Reads credentials from the
// environment — the token never goes near the repository, and is never echoed
// back in the response.
app.get('/api-check', async (c) => {
  if (c.req.query('token') !== DASHBOARD_TOKEN) return c.json({ error: 'unauthorized' }, 401)

  const url = process.env.QUICK_API_URL
  const apiToken = process.env.QUICK_API_TOKEN
  if (!url || !apiToken) {
    return c.json({
      erro: 'Faltam variáveis de ambiente no Railway.',
      necessarias: {
        QUICK_API_URL: url ? 'ok' : 'FALTANDO — ex: https://www.quickgrafica.com.br/api-v1/produtos',
        QUICK_API_TOKEN: apiToken ? 'ok' : 'FALTANDO — o Bearer token, sem a palavra "Bearer"',
      },
    })
  }

  // Optional extra query string to append (e.g. extra=pagina%3D2), so the API's
  // pagination and filters can be explored without a redeploy for each guess.
  // Only query params are accepted — the host always stays the configured one.
  const extra = c.req.query('extra')
  const target = extra ? url + (url.includes('?') ? '&' : '?') + extra : url

  try {
    const res = await fetch(target, {
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiToken}` },
    })
    const raw = await res.text()

    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      return c.json({
        status: res.status,
        aviso: 'A resposta não é JSON. Primeiros 800 caracteres:',
        amostra: raw.slice(0, 800),
      })
    }

    // Find the array of products wherever it happens to live.
    let list: unknown[] | null = Array.isArray(parsed) ? parsed : null
    let listaEm = list ? '(raiz)' : ''
    if (!list && parsed && typeof parsed === 'object') {
      for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
        if (Array.isArray(v)) {
          list = v
          listaEm = k
          break
        }
      }
    }

    const root = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {}
    const sample = list?.[0]
    // `campo` narrows the answer to one field of the sample product, so a big
    // response can be read a piece at a time instead of overflowing.
    const campo = c.req.query('campo')
    if (campo && sample && typeof sample === 'object') {
      return c.json({ campo, valor: (sample as Record<string, unknown>)[campo] ?? null })
    }
    return c.json({
      urlChamada: target,
      status: res.status,
      chavesNoTopo: Object.keys(root).length ? Object.keys(root) : '(a raiz é uma lista)',
      listaEm,
      quantidadeNestaPagina: list?.length ?? 0,
      // Everything at the root that isn't the product list — usually where the
      // pagination lives.
      metaDados: Object.fromEntries(Object.entries(root).filter(([k]) => k !== listaEm)),
      camposDeUmProduto: sample && typeof sample === 'object' ? Object.keys(sample as object) : null,
      primeirosTitulos: (list ?? []).slice(0, 5).map((p) => (p as Record<string, unknown>)?.titulo ?? null),
    })
  } catch (err) {
    return c.json({ erro: 'A chamada falhou', detalhe: String(err) })
  }
})

// Every product whose price table fails a sanity check, with the id the shop's
// own admin uses. Built so a price error found here can be located and fixed at
// the source instead of being described in prose — and re-run afterwards to
// confirm the list got shorter.
//
// ?familia=adesivo narrows to matching product names.
app.get('/precos-suspeitos', (c) => {
  if (c.req.query('token') !== DASHBOARD_TOKEN) return c.json({ error: 'unauthorized' }, 401)

  const familia = normalize(c.req.query('familia') ?? '')
  const itens: Array<Record<string, unknown>> = []

  for (const e of CATALOG_ENTRIES) {
    if (familia && !normalize(e.heading).includes(familia) && !normalize(e.body).includes(familia)) continue

    const tiers = e.api ? priceTiers(e.api) : tiersFromText(e.body)
    const aviso = tierWarning(tiers)
    if (!aviso) continue

    const campo = (nome: string) => {
      const m = e.body.match(new RegExp(`${nome}:\\s*([^|\\n]+)`))
      return m ? m[1].trim() : null
    }
    itens.push({
      id: e.api?.id ?? null,
      pai: e.api?.pai ?? null,
      produto: e.heading,
      formato: e.api?.formato ?? campo('Formato'),
      material: e.api?.material ?? campo('Material'),
      cores: e.api?.cores ?? campo('Cores/Impressão'),
      precoAtual: tiers.map(tierLabel).join('; '),
      problema: aviso.replace('⚠️ PREÇO SUSPEITO: ', '').split('. NÃO dê valor')[0],
    })
  }

  return c.json({
    fonte: catalogSource,
    filtro: c.req.query('familia') ?? '(todos)',
    encontrados: itens.length,
    deUmTotalDe: CATALOG_ENTRIES.length,
    itens,
  })
})

// Registrations that are the same product twice with different prices — the
// list to clean up in the shop's admin. Until one of each pair is removed or
// renamed there, the assistant refuses to quote either (⚠️ PREÇO EM CONFLITO).
// ?familia=cartao narrows to matching product names.
app.get('/duplicados', (c) => {
  if (c.req.query('token') !== DASHBOARD_TOKEN) return c.json({ error: 'unauthorized' }, 401)

  const familia = normalize(c.req.query('familia') ?? '')
  const grupos: Array<Record<string, unknown>> = []
  for (const twins of API_TWINS.values()) {
    if (twins.length < 2) continue
    if (new Set(twins.map(apiPriceText)).size < 2) continue
    const p = twins[0]
    if (familia && !normalize(p.titulo).includes(familia)) continue
    grupos.push({
      produto: p.titulo,
      formato: p.formato ?? null,
      material: p.material ?? null,
      revestimento: p.revestimento ?? null,
      cores: p.cores ?? null,
      acabamento: p.acabamento ?? null,
      extras: p.extras ?? null,
      cadastros: twins.map((t) => ({
        id: t.id,
        titulo: t.titulo,
        prazo: t.prazo ?? null,
        preco: apiPriceText(t) || '(sem preço)',
        visivel: t.visivel ?? null,
        url: t.url ?? null,
      })),
    })
  }

  return c.json({
    fonte: catalogSource,
    filtro: c.req.query('familia') ?? '(todos)',
    gruposEmConflito: grupos.length,
    ocultosIgnorados: hiddenSkipped,
    deUmTotalDe: CATALOG_ENTRIES.length,
    grupos,
  })
})

// Every product whose pricing comes from `regras` (m²-based, migrated off the
// old fixed tiers) — shows exactly what text Sophia sees for each one, so a
// gap in the site's own data (e.g. no base m² value) is visible here instead
// of only showing up as a customer complaint later.
// ?familia=banner narrows to matching product names.
app.get('/regras-m2', (c) => {
  if (c.req.query('token') !== DASHBOARD_TOKEN) return c.json({ error: 'unauthorized' }, 401)

  const familia = normalize(c.req.query('familia') ?? '')
  const itens: Array<Record<string, unknown>> = []

  for (const e of CATALOG_ENTRIES) {
    if (!e.api) continue
    const regras = priceRules(e.api)
    if (!regras) continue
    if (familia && !normalize(e.heading).includes(familia) && !normalize(e.body).includes(familia)) continue

    itens.push({
      id: e.api.id ?? null,
      produto: e.heading,
      formato: e.api.formato ?? null,
      regrasBrutas: e.api.preco,
      regrasTextoParaSophia: regras,
    })
  }

  return c.json({
    filtro: c.req.query('familia') ?? '(todos)',
    encontrados: itens.length,
    itens,
  })
})

// Every catalog entry matching a name, exactly as the assistant receives it:
// title, size, material, price. For checking how a product family (all the
// Banner sizes, say) is actually registered before changing how it is searched.
// ?familia=banner  (required — the full catalog is too big to be useful here)
app.get('/produtos', (c) => {
  if (c.req.query('token') !== DASHBOARD_TOKEN) return c.json({ error: 'unauthorized' }, 401)
  // ?busca=banner 90x120 → the exact text buscar_catalogo hands the assistant.
  const busca = c.req.query('busca')
  if (busca) return c.text(searchCatalog(busca))
  // ?comparar=panfleto&l=10&a=15&q=1000 → what comparar_precos returns.
  const comparar = c.req.query('comparar')
  if (comparar) {
    return c.text(
      compararPrecos(comparar, Number(c.req.query('l')), Number(c.req.query('a')), Number(c.req.query('q'))),
    )
  }
  const familia = normalize(c.req.query('familia') ?? '')
  if (!familia) return c.json({ erro: 'informe ?familia=... (ex: banner) ou ?busca=...' }, 400)
  // ?familia=m2 lists every product priced by area.
  const match = (e: CatalogEntry) =>
    familia === 'm2' ? !!e.api && m2Config(e.api) !== null : normalize(e.heading).includes(familia)
  const itens = CATALOG_ENTRIES.filter(match).map((e) => ({
    id: e.api?.id ?? null,
    pai: e.api?.pai ?? null,
    titulo: e.heading,
    categoria: `${e.category} / ${e.subcategory}`,
    formato: e.api?.formato ?? null,
    material: e.api?.material ?? null,
    acabamento: e.api?.acabamento ?? null,
    preco: e.api ? priceTiers(e.api).map(tierLabel).join('; ') || priceRules(e.api) || '(sem preço)' : '(snapshot)',
    visivel: e.api?.visivel ?? null,
    mostrar: e.api?.mostrar ?? null,
    arquivado: e.api?.arquivado ?? null,
    url: e.api?.url ?? null,
    temOpcoes: e.api ? asArray<ApiVariation>(e.api.variacoes).length > 0 : null,
  }))
  return c.json({ filtro: familia, encontrados: itens.length, itens })
})

// Everything the sheet-sticker calculator can see, in one place. This exists
// because the calculator once failed in production with a message that said
// only "não consegui ler a tabela", and diagnosing it from the outside meant
// guessing at the API's shape. Now the answer is one request.
// 21/12: checks the freight quote from outside, and shows whether the site's
// products carry their own weight and size (fields the relay does not read
// yet). ?produto=cartao de visita&q=1000&l=9&a=5&cep=30140000[&valor=120]
app.get('/frete-check', async (c) => {
  if (c.req.query('token') !== DASHBOARD_TOKEN) return c.json({ error: 'unauthorized' }, 401)
  const produto = c.req.query('produto') ?? ''
  const item: ItemFrete = {
    produto,
    quantidade: Number(c.req.query('q')) || 1,
    largura_cm: Number(c.req.query('l')),
    altura_cm: Number(c.req.query('a')),
    gramatura: Number(c.req.query('g')) || undefined,
    formato: c.req.query('formato') || undefined,
  }
  const familia = normalize(produto).split(' ').slice(0, 2).join(' ')
  const camposDoSite = CATALOG_ENTRIES.filter((e) => e.api && familia && normalize(e.heading).includes(familia))
    .slice(0, 5)
    .map((e) => ({
      titulo: e.heading,
      campos: Object.fromEntries(
        Object.entries(e.api as unknown as Record<string, unknown>).filter(([k]) => /peso|altura|largura|comprimento|profund|dimens|frete|embal/i.test(k)),
      ),
    }))
  const cep = c.req.query('cep') ?? ''
  return c.json({
    frenet: FRENET_TOKEN ? 'token ok' : 'FRENET_TOKEN faltando',
    origem: FRENET_CEP_ORIGEM,
    pacote: (() => { const s = pacoteDoSite({ ...item, formato: c.req.query('formato') }); return s === 'm2' ? estimarPacote(item) : s })(),
    cotacao: cep ? (await cotarFrete(cep, Number(c.req.query('valor')) || 0, [item])).split('\n') : 'informe &cep=',
    campos_do_site: camposDoSite,
  })
})

app.get('/folha-check', (c) => {
  if (c.req.query('token') !== DASHBOARD_TOKEN) return c.json({ error: 'unauthorized' }, 401)

  const e = sheetEntry()
  const tiers = sheetTiers()
  const materiais = sheetMaterials()
  const exemplo = quoteSheetStickers(5, 5, 100, materiais[0]?.name)

  return c.json({
    produtoEncontrado: e?.heading ?? null,
    origemDoProduto: e ? (e.api ? 'API ao vivo' : 'snapshot (catalogo.md)') : null,
    precoNaApi: e?.api ? (e.api.preco ?? null) : '(não é entrada da API)',
    faixasDePreco: tiers.map((t) => ({
      de: t.min,
      ate: t.max === Number.MAX_SAFE_INTEGER ? 'em diante' : t.max,
      porFolha: brl(t.price),
    })),
    origemDasFaixas: sheetTiersSource,
    materiais: materiais.map((m) => ({ nome: m.name, acrescimo: brl(m.extra) })),
    exemplo100Adesivos5x5: exemplo,
    // The two sheet products with a table of their own, and the same request
    // made through the material field (must give the same answer).
    exemploTintaBranca100Adesivos5x5: quoteSheetStickers(5, 5, 100, undefined, 'tinta branca'),
    exemploHotstamping100Adesivos5x5: quoteSheetStickers(5, 5, 100, undefined, 'hotstamping'),
    exemploTintaBrancaPeloMaterial: quoteSheetStickers(5, 5, 100, 'Vinil Adesivo Transparente Brilho + Tinta Branca'),
    exemploMetalizadoTintaBranca100Adesivos5x5: quoteSheetStickers(5, 5, 100, undefined, 'metalizado tinta branca'),
    exemploPedidoGrande5000Vinil5x5: quoteSheetStickers(5, 5, 5000, 'Vinil Adesivo Brilho'),
  })
})

// Where the catalog currently comes from, and a way to force a reload after
// prices change on the site instead of waiting for the next refresh.
app.get('/catalogo-status', async (c) => {
  if (c.req.query('token') !== DASHBOARD_TOKEN) return c.json({ error: 'unauthorized' }, 401)

  if (c.req.query('recarregar') === '1') {
    // &forcar=1 accepts a load even if it came back much smaller than the last
    // good one — the manual override for a real, large catalog reduction.
    const r = await refreshCatalogFromApi(c.req.query('forcar') === '1')
    return c.json({
      recarregou: r.ok,
      erro: r.erro ?? null,
      fonte: catalogSource,
      produtos: CATALOG_ENTRIES.length,
    })
  }

  const exemplo = CATALOG_ENTRIES.find((e) => normalize(e.heading).includes('cartao de visita promocional'))
  return c.json({
    fonte: catalogSource,
    produtos: CATALOG_ENTRIES.length,
    carregadoEm: catalogLoadedAt ? new Date(catalogLoadedAt).toISOString() : null,
    ultimoErro: catalogLastError || null,
    formatosInesperados: shapeNotes,
    exemplo: exemplo ? describeEntry(exemplo).trim() : null,
  })
})

// --- Shadow comparison (/sombra) ---
//
// For every chat on a shadow number: what the customer wrote, what they really
// got back (echoes from the app — the Meta agent or the team) and what Sophia
// would have answered, in order. That side-by-side is what decides whether a
// number goes live with Sophia.

interface SombraItem {
  quem: 'cliente' | 'enviado' | 'sophia'
  texto: string
  timestamp: number
}

function conversasSombra(chatFiltro?: string): Array<{ chatId: string; nome?: string; ultima: number; itens: SombraItem[] }> {
  const porChat = new Map<string, { nome?: string; itens: SombraItem[] }>()
  const pegar = (chatId: string) => {
    let c = porChat.get(chatId)
    if (!c) porChat.set(chatId, (c = { itens: [] }))
    return c
  }
  for (const e of log) {
    if (!emSombra(e.chatId) || (chatFiltro && e.chatId !== chatFiltro)) continue
    // Sophia's own suggestions come from `sombra` below (with buttons spelled out).
    if (e.origem === 'sombra') continue
    const c = pegar(e.chatId)
    if (e.pushName) c.nome = e.pushName
    c.itens.push({ quem: e.direction === 'in' ? 'cliente' : 'enviado', texto: e.text, timestamp: e.timestamp })
  }
  for (const s of sombra) {
    if (chatFiltro && s.chatId !== chatFiltro) continue
    pegar(s.chatId).itens.push({ quem: 'sophia', texto: s.texto, timestamp: s.timestamp })
  }
  return [...porChat.entries()]
    .map(([chatId, c]) => {
      c.itens.sort((a, b) => a.timestamp - b.timestamp)
      return { chatId, nome: c.nome, ultima: c.itens[c.itens.length - 1]?.timestamp ?? 0, itens: c.itens }
    })
    .sort((a, b) => b.ultima - a.ultima)
}

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch] as string)
}

// Subscribes this app to a WhatsApp Business Account's webhooks, so messages
// to that account's numbers reach the relay. Done from here because the app
// requires appsecret_proof on every Graph call — which Meta's Graph API
// Explorer cannot send — and this server already signs its calls. The access
// token stays on the server; nothing secret is returned.
//   /waba-apps?token=...&waba=ID               → which apps are subscribed
//   /waba-apps?token=...&waba=ID&inscrever=1   → subscribe this app (also
//   accepted as a plain link, so it can be done from a phone's browser)
async function wabaSubscribedApps(waba: string, method: 'GET' | 'POST'): Promise<{ status: number; data: unknown }> {
  try {
    const res = await fetch(`${GRAPH}/${waba}/subscribed_apps?appsecret_proof=${appsecretProof(ACCESS_TOKEN)}`, {
      method,
      headers: { Authorization: `Bearer ${ACCESS_TOKEN}` },
      signal: AbortSignal.timeout(WA_TIMEOUT_MS),
    })
    const text = await res.text()
    let data: unknown = text
    try {
      data = JSON.parse(text)
    } catch {}
    return { status: res.status, data }
  } catch (err) {
    return { status: 503, data: { error: String(err) } }
  }
}

app.on(['GET', 'POST'], '/waba-apps', async (c) => {
  if (c.req.query('token') !== DASHBOARD_TOKEN) return c.json({ error: 'unauthorized' }, 401)
  const waba = c.req.query('waba') ?? ''
  if (!/^\d{5,25}$/.test(waba)) return c.json({ error: 'informe ?waba=<id da conta do WhatsApp>' }, 400)
  const inscrever = c.req.method === 'POST' || c.req.query('inscrever') === '1'
  const r = await wabaSubscribedApps(waba, inscrever ? 'POST' : 'GET')
  return c.json({ waba, httpStatus: r.status, resposta: r.data }, r.status >= 200 && r.status < 300 ? 200 : 502)
})

app.get('/sombra.json', (c) => {
  if (c.req.query('token') !== DASHBOARD_TOKEN) return c.json({ error: 'unauthorized' }, 401)
  return c.json({ numeros: [...NUMEROS_SOMBRA], conversas: conversasSombra(c.req.query('chatId') || undefined) })
})

app.get('/sombra', (c) => {
  if (c.req.query('token') !== DASHBOARD_TOKEN) return c.text('Forbidden — adicione ?token=SEU_TOKEN na URL.', 401)
  const conversas = conversasSombra().slice(0, 60)
  const total = (q: SombraItem['quem']) => conversas.reduce((n, cv) => n + cv.itens.filter((i) => i.quem === q).length, 0)
  const hora = (t: number) =>
    new Date(t).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })
  const rotulo = { cliente: 'Cliente', enviado: 'Enviado pelo número (Meta ou equipe)', sophia: 'Sophia responderia' }
  const avisos: string[] = []
  if (!NUMEROS_SOMBRA.size) avisos.push('Nenhum número em modo sombra. Configure WHATSAPP_NUMEROS_SOMBRA no Railway.')
  else if (!conversas.length) avisos.push('Nenhuma mensagem chegou ainda dos números em sombra. Confira se o app está inscrito na conta do WhatsApp desse número.')
  else if (total('cliente') > 0 && total('enviado') === 0)
    avisos.push('A Meta não repassa o texto das respostas do agente dela (só avisa que foram entregues). Compare as sugestões da Sophia com a conversa no celular. Respostas digitadas pela equipe no app aparecem aqui em verde.')
  const blocos = conversas
    .map((cv) => {
      const { to } = splitChat(cv.chatId)
      const itens = cv.itens
        .map(
          (i) =>
            `<div class="msg ${i.quem}"><div class="meta">${rotulo[i.quem]} · ${hora(i.timestamp)}</div><div class="txt">${esc(i.texto)}</div></div>`,
        )
        .join('')
      return `<section><h2>${esc(cv.nome ?? '')} <span>+${esc(to)}</span></h2>${itens}</section>`
    })
    .join('')
  return c.html(`<!doctype html>
<html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="refresh" content="60"><title>Sophia em sombra</title>
<style>
:root{--bg:#f4f5f7;--card:#fff;--ink:#1d2330;--mut:#667085;--cli:#eef1f5;--env:#e7f6ec;--env-b:#2e7d4f;--sop:#f1ebfb;--sop-b:#6b3fb5;--warn:#fff4e5}
@media (prefers-color-scheme:dark){:root{--bg:#12151c;--card:#1b1f29;--ink:#e6e8ee;--mut:#98a2b3;--cli:#252b37;--env:#173323;--env-b:#6fd19b;--sop:#2a2140;--sop-b:#b99bf0;--warn:#3a2a12}}
body{margin:0;background:var(--bg);color:var(--ink);font:15px/1.45 system-ui,sans-serif}
main{max-width:860px;margin:0 auto;padding:16px}
h1{font-size:20px;margin:4px 0 2px}.sub{color:var(--mut);margin:0 0 14px}
.stats{display:flex;gap:8px;flex-wrap:wrap;margin-bottom:14px}.stats div{background:var(--card);border-radius:10px;padding:8px 12px}
.stats b{display:block;font-size:18px}.aviso{background:var(--warn);border-radius:10px;padding:10px 12px;margin-bottom:12px}
section{background:var(--card);border-radius:12px;padding:12px 14px;margin-bottom:14px}
h2{font-size:15px;margin:0 0 10px}h2 span{color:var(--mut);font-weight:400}
.msg{border-radius:10px;padding:8px 10px;margin:6px 0;white-space:pre-wrap;word-wrap:break-word}
.meta{font-size:12px;color:var(--mut);margin-bottom:2px}
.cliente{background:var(--cli)}.enviado{background:var(--env);border-left:3px solid var(--env-b);margin-left:24px}
.sophia{background:var(--sop);border-left:3px solid var(--sop-b);margin-left:24px}
</style></head><body><main>
<h1>Sophia em modo sombra</h1>
<p class="sub">Números: ${esc([...NUMEROS_SOMBRA].join(', ') || '—')}. Nada do que está em roxo foi enviado ao cliente. Atualiza sozinho a cada minuto.</p>
<div class="stats"><div><b>${conversas.length}</b>conversas</div><div><b>${total('cliente')}</b>mensagens de clientes</div><div><b>${total('enviado')}</b>respostas enviadas</div><div><b>${total('sophia')}</b>sugestões da Sophia</div></div>
${avisos.map((a) => `<div class="aviso">${esc(a)}</div>`).join('')}
${blocos}
</main></body></html>`)
})

// The review queue: conversations with something worth a human's eyes, and why.
app.get('/revisao', (c) => {
  if (c.req.query('token') !== DASHBOARD_TOKEN) return c.json({ error: 'unauthorized' }, 401)
  return c.json({ items: reviewConversations(log) })
})

// Status of the "Falar com equipe" alert: which number receives it and whether
// Meta approved the template on each of our numbers. ?teste=1 sends a test
// alert from the given number (default: the first active one).
app.get('/aviso-equipe', async (c) => {
  if (c.req.query('token') !== DASHBOARD_TOKEN) return c.json({ error: 'unauthorized' }, 401)
  if (!EQUIPE_WHATSAPP) return c.json({ ativo: false, comoAtivar: 'defina EQUIPE_WHATSAPP no Railway (só números, com 55 e DDD)' })
  const numeros = [PHONE_NUMBER_ID, ...NUMEROS_ATIVOS]
  const modelos: Record<string, unknown> = {}
  for (const n of numeros) {
    const waba = wabaPorNumero.get(n) || WABA_ID
    modelos[n] = { waba: waba || null, ...(await statusModeloAviso(waba, true)) }
  }
  let teste: string | undefined
  if (c.req.query('teste') === '1') {
    const de = c.req.query('numero') || [...NUMEROS_ATIVOS][0] || PHONE_NUMBER_ID
    const chat = chatKey(EQUIPE_WHATSAPP, de)
    ultimoAviso.delete(chat)
    await avisarEquipe(chat, 'Teste do aviso')
    teste = `aviso de teste disparado a partir do número ${de} — veja os logs ("aviso-equipe:")`
  }
  return c.json({ ativo: true, equipe: EQUIPE_WHATSAPP, modelo: EQUIPE_MODELO, modelos, teste })
})

// Situação do Direct Send: modo, bloqueios e últimos eventos. &teste=1 manda os
// avisos de exemplo entre os números da própria gráfica (nunca a um cliente);
// &pedido=<nº> manda à equipe o aviso de um pedido real (só no modo teste).
app.get('/direct-send', async (c) => {
  if (c.req.query('token') !== DASHBOARD_TOKEN) return c.json({ error: 'unauthorized' }, 401)
  const teste = c.req.query('teste') === '1' ? await testarDirectSend() : undefined
  const num = (c.req.query('pedido') ?? '').replace(/\D/g, '')
  const pedido = num ? await testarAvisoDoPedido(num).catch((err) => `falhou: ${(err as Error).message}`) : undefined
  return c.json({
    avisosDePedido: AVISOS_PEDIDO || 'desligado',
    bloqueios: directSend.bloqueios,
    eventos: [...directSend.eventos].reverse(),
    teste,
    pedido,
  })
})

// 22/12: webhook do Asaas. Responde 200 logo e processa depois; o mesmo evento
// pode chegar mais de uma vez, então o id dele é guardado.
app.post('/asaas/webhook', async (c) => {
  if (!ASAAS_WEBHOOK_TOKEN || !tokenConfere(c.req.header('asaas-access-token'), ASAAS_WEBHOOK_TOKEN)) return c.json({ error: 'unauthorized' }, 401)
  const body: unknown = await c.req.json().catch(() => null)
  const ev = lerEvento(body)
  if (!ev || asaas.eventos.includes(ev.id)) return c.json({ ok: true })
  asaas.eventos.push(ev.id)
  salvarAsaas()
  if (ehPago(ev.evento) && ev.link) void asaasPago(ev).catch((err) => console.error('asaas: aviso de pago falhou:', err))
  return c.json({ ok: true })
})
// Situação do Asaas: /asaas?token=<DASHBOARD_TOKEN>. Com &teste=1 (&valor=10),
// só no sandbox, manda a pergunta do link para o número de teste
// (&forma=cartao para o link de cartão).
app.get('/asaas', async (c) => {
  if (c.req.query('token') !== DASHBOARD_TOKEN) return c.json({ error: 'unauthorized' }, 401)
  let chave = 'sem ASAAS_API_KEY'
  if (ASAAS_API_KEY) {
    const r = await asaasApi('GET', '/paymentLinks?limit=1')
    chave = r.ok ? 'aceita' : `recusada (HTTP ${r.status}) ${erroAsaas(r.data)}`.trim()
  }
  let teste: string | undefined
  if (c.req.query('teste') === '1') {
    const de = deAsaas()
    const valor = Math.min(Math.max(Number(c.req.query('valor')) || 10, 5), 1000)
    // &forma=cartao testa o link de cartão de crédito; sem ele, Pix.
    const forma = /^cart/i.test(c.req.query('forma') ?? '') ? 'CREDIT_CARD' : 'PIX'
    teste = !ASAAS_TESTE
      ? 'o teste só roda no sandbox'
      : !ASAAS_API_KEY || !de || !NUMERO_ASAAS
        ? 'faltam a chave ou o número de teste'
        : (await perguntarLinkAsaas(chatKey(NUMERO_ASAAS, de), valor, 'Teste do Asaas', forma, undefined, true))
          ? `pergunta do link de ${brl(valor)} (${forma === 'PIX' ? 'Pix' : 'cartão'}) enviada ao número de teste`
          : 'a pergunta não foi enviada (veja os logs)'
  }
  return c.json({
    ambiente: ASAAS_AMBIENTE,
    chave,
    webhook: ASAAS_WEBHOOK_TOKEN ? 'com token' : 'sem ASAAS_WEBHOOK_TOKEN',
    teste,
    cobrancas: Object.entries(asaas.cobrancas)
      .sort((a, b) => b[1].at - a[1].at)
      .slice(0, 10)
      .map(([ref, v]) => ({ ref, estado: v.estado, valor: v.valor, tipo: v.tipo, at: new Date(v.at).toISOString(), teste: !!v.teste })),
  })
})

// Lets the dashboard reply to a customer as the business. Gated by the same
// DASHBOARD_TOKEN as the rest of the dashboard (not RELAY_SECRET) — anyone who
// can see the conversations can reply to them, and the two tokens stay
// independent in case DASHBOARD_TOKEN is ever set to something separate.
app.post('/dashboard-send', async (c) => {
  if (c.req.query('token') !== DASHBOARD_TOKEN) return c.json({ error: 'unauthorized' }, 401)

  const { to, text } = await c.req.json<{ to: string; text: string }>()
  if (!to || !text?.trim()) return c.json({ error: 'to e text são obrigatórios' }, 400)
  if (emSombra(to)) return c.json({ error: 'Esse número está em modo sombra: responda pelo app do WhatsApp.' }, 409)

  const result = await sendText(to, text.trim())
  if (!result.ok) return c.json({ error: result.data }, httpStatus(result.status))

  const wamid = (result.data as { messages?: Array<{ id: string }> }).messages?.[0]?.id
  return c.json({ wamid })
})

// Simple mobile-friendly page that polls /log and renders it as chat bubbles per contact.
app.get('/dashboard', (c) => {
  if (c.req.query('token') !== DASHBOARD_TOKEN) return c.text('Forbidden — adicione ?token=SEU_TOKEN na URL.', 401)
  const token = c.req.query('token')
  return c.html(`<!doctype html>
<html lang="pt-BR">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Conversas — Quick Gráfica</title>
<style>
  :root { color-scheme: light dark; }
  * { box-sizing: border-box; }
  body { margin: 0; font-family: -apple-system, system-ui, sans-serif; background: #eae6df; color: #111; }
  header { position: sticky; top: 0; background: #075e54; color: #fff; padding: 12px 16px; font-weight: 600; display: flex; justify-content: space-between; align-items: center; z-index: 10; }
  header .status { font-weight: 400; font-size: 12px; opacity: 0.85; }
  #layout { display: flex; height: calc(100vh - 48px); }
  #contacts { width: 260px; min-width: 200px; background: #fff; overflow-y: auto; border-right: 1px solid #ddd; }
  .contact { padding: 12px 14px; border-bottom: 1px solid #eee; cursor: pointer; }
  .contact:hover, .contact.active { background: #f0f0f0; }
  .contact .name { font-weight: 600; font-size: 14px; }
  .contact .preview { font-size: 12px; color: #666; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  #chat-panel { flex: 1; display: flex; flex-direction: column; min-width: 0; }
  #chat { flex: 1; overflow-y: auto; padding: 16px; }
  .bubble { max-width: 70%; padding: 8px 12px; border-radius: 8px; margin-bottom: 8px; font-size: 14px; line-height: 1.4; white-space: pre-wrap; word-break: break-word; }
  .bubble.in { background: #fff; margin-right: auto; }
  .bubble.out { background: #d9fdd3; margin-left: auto; }
  .bubble .meta { font-size: 10px; color: #888; margin-top: 4px; text-align: right; }
  #empty { padding: 40px; text-align: center; color: #888; }
  #composer { display: none; gap: 8px; padding: 10px; background: #f0f0f0; border-top: 1px solid #ddd; }
  #composer.visible { display: flex; }
  #msgInput { flex: 1; padding: 10px 12px; border-radius: 20px; border: 1px solid #ccc; font-size: 14px; font-family: inherit; outline: none; }
  #sendBtn { padding: 0 18px; border-radius: 20px; border: none; background: #075e54; color: #fff; font-size: 14px; cursor: pointer; }
  #sendBtn:disabled { opacity: 0.5; cursor: default; }
  #sendError { color: #c0392b; font-size: 12px; padding: 0 12px 8px; }
  header .tabs { display: flex; gap: 6px; }
  header button.tab { background: rgba(255,255,255,0.15); color: #fff; border: none; padding: 6px 12px; border-radius: 14px; font-size: 13px; font-family: inherit; cursor: pointer; }
  header button.tab.active { background: #fff; color: #075e54; font-weight: 600; }
  #review { flex: 1; overflow-y: auto; padding: 12px; display: none; }
  #review.visible { display: block; }
  #review .intro { font-size: 13px; color: #555; margin-bottom: 12px; line-height: 1.5; }
  .rev { background: #fff; border-radius: 8px; padding: 12px 14px; margin-bottom: 10px; cursor: pointer; border: 1px solid #ddd; }
  .rev:hover { border-color: #075e54; }
  .rev .top { display: flex; justify-content: space-between; gap: 10px; font-size: 13px; }
  .rev .who { font-weight: 600; }
  .rev .when { color: #888; font-size: 11px; white-space: nowrap; }
  .rev .flags { margin-top: 8px; display: flex; flex-wrap: wrap; gap: 6px; }
  .rev .flag { font-size: 11px; padding: 3px 8px; border-radius: 10px; background: #eee; color: #333; }
  .rev .flag.correcao, .rev .flag.sem_produto { background: #fdecea; color: #922b21; }
  .rev .flag.repeticao, .rev .flag.demora { background: #fef5e7; color: #9c640c; }
  .rev .flag.escalou, .rev .flag.humano { background: #eaf2f8; color: #1a5276; }
  .rev .quote { margin-top: 8px; font-size: 12px; color: #666; font-style: italic; border-left: 3px solid #ddd; padding-left: 8px; white-space: pre-wrap; word-break: break-word; }
  #review .none { text-align: center; color: #888; padding: 40px 20px; font-size: 14px; }
  @media (prefers-color-scheme: dark) {
    body { background: #0b141a; color: #eee; }
    #contacts { background: #111b21; border-color: #222; }
    .contact { border-color: #222; }
    .contact:hover, .contact.active { background: #1f2c33; }
    .contact .preview { color: #999; }
    .bubble.in { background: #1f2c33; }
    .bubble.out { background: #005c4b; }
    #composer { background: #111b21; border-color: #222; }
    #msgInput { background: #1f2c33; border-color: #333; color: #eee; }
    #review .intro { color: #aaa; }
    .rev { background: #111b21; border-color: #222; }
    .rev .flag { background: #1f2c33; color: #ddd; }
    .rev .flag.correcao, .rev .flag.sem_produto { background: #4a1f1a; color: #f5b7b1; }
    .rev .flag.repeticao, .rev .flag.demora { background: #4a3a15; color: #f7dc6f; }
    .rev .flag.escalou, .rev .flag.humano { background: #17334d; color: #aed6f1; }
    .rev .quote { color: #999; border-color: #333; }
  }
</style>
</head>
<body>
<header>
  <div class="tabs">
    <button class="tab active" id="tabConversas">Conversas</button>
    <button class="tab" id="tabRevisao">Revisão</button>
  </div>
  <span class="status" id="status">carregando…</span>
</header>
<div id="layout">
  <div id="contacts"></div>
  <div id="chat-panel">
    <div id="chat"><div id="empty">Selecione uma conversa</div></div>
    <div id="sendError"></div>
    <div id="composer">
      <input id="msgInput" type="text" placeholder="Digite uma mensagem..." autocomplete="off">
      <button id="sendBtn">Enviar</button>
    </div>
  </div>
  <div id="review"></div>
</div>
<script>
const TOKEN = ${JSON.stringify(token)};
let selected = null;
let lastLen = 0;
let tab = 'conversas';

async function tick() {
  try {
    const res = await fetch('/log?token=' + encodeURIComponent(TOKEN));
    if (!res.ok) { document.getElementById('status').textContent = 'erro de autenticação'; return; }
    const { log } = await res.json();
    document.getElementById('status').textContent = 'atualizado ' + new Date().toLocaleTimeString('pt-BR');
    render(log);
    if (tab === 'revisao') loadReview();
  } catch (e) {
    document.getElementById('status').textContent = 'sem conexão';
  }
}

function setTab(next) {
  tab = next;
  document.getElementById('tabConversas').classList.toggle('active', next === 'conversas');
  document.getElementById('tabRevisao').classList.toggle('active', next === 'revisao');
  document.getElementById('contacts').style.display = next === 'conversas' ? '' : 'none';
  document.getElementById('chat-panel').style.display = next === 'conversas' ? '' : 'none';
  document.getElementById('review').classList.toggle('visible', next === 'revisao');
  if (next === 'revisao') loadReview();
}

async function loadReview() {
  const el = document.getElementById('review');
  try {
    const res = await fetch('/revisao?token=' + encodeURIComponent(TOKEN));
    if (!res.ok) { el.innerHTML = '<div class="none">Erro ao carregar.</div>'; return; }
    const { items } = await res.json();
    renderReview(items);
  } catch (e) {
    el.innerHTML = '<div class="none">Sem conexão.</div>';
  }
}

function renderReview(items) {
  const el = document.getElementById('review');
  if (!items.length) {
    el.innerHTML = '<div class="none">Nenhuma conversa precisando de atenção. 👍</div>';
    return;
  }
  let html = '<div class="intro">Conversas que valem uma olhada — cada marca aponta um conhecimento que falta ou um erro pra corrigir. Toque para abrir a conversa.</div>';
  for (const it of items) {
    const when = new Date(it.lastAt).toLocaleString('pt-BR');
    const flags = it.flags.map(f => '<span class="flag ' + f.code + '">' + escapeHtml(f.label) + '</span>').join('');
    const quoted = it.flags.filter(f => f.detail).slice(0, 2)
      .map(f => '<div class="quote">' + escapeHtml(f.detail) + '</div>').join('');
    html += '<div class="rev" data-chat="' + escapeHtml(it.chatId) + '">' +
      '<div class="top"><span class="who">' + escapeHtml(it.name) + '</span><span class="when">' + when + '</span></div>' +
      '<div class="flags">' + flags + '</div>' + quoted + '</div>';
  }
  el.innerHTML = html;
  for (const card of el.querySelectorAll('.rev')) {
    card.onclick = () => {
      selected = card.getAttribute('data-chat');
      lastLen = 0;
      setTab('conversas');
      tick();
    };
  }
}

function render(log) {
  const byContact = {};
  for (const m of log) {
    if (!byContact[m.chatId]) byContact[m.chatId] = [];
    byContact[m.chatId].push(m);
  }
  const contacts = Object.keys(byContact).sort((a, b) => {
    const la = byContact[a][byContact[a].length - 1].timestamp;
    const lb = byContact[b][byContact[b].length - 1].timestamp;
    return lb - la;
  });

  if (!selected && contacts.length) selected = contacts[0];

  const contactsEl = document.getElementById('contacts');
  contactsEl.innerHTML = '';
  for (const id of contacts) {
    const msgs = byContact[id];
    const last = msgs[msgs.length - 1];
    const name = msgs.find(m => m.pushName)?.pushName || id;
    const div = document.createElement('div');
    div.className = 'contact' + (id === selected ? ' active' : '');
    div.innerHTML = '<div class="name">' + escapeHtml(name) + '</div><div class="preview">' + escapeHtml(last.text || '') + '</div>';
    div.onclick = () => { selected = id; lastLen = 0; document.getElementById('sendError').textContent = ''; render(log); };
    contactsEl.appendChild(div);
  }

  const composerEl = document.getElementById('composer');
  composerEl.classList.toggle('visible', !!selected);

  const chatEl = document.getElementById('chat');
  if (!selected) { chatEl.innerHTML = '<div id="empty">Nenhuma conversa ainda</div>'; return; }
  const msgs = byContact[selected] || [];
  if (msgs.length === lastLen) return; // avoid re-render/flicker when nothing changed for this contact
  lastLen = msgs.length;
  chatEl.innerHTML = '';
  for (const m of msgs) {
    const div = document.createElement('div');
    div.className = 'bubble ' + m.direction;
    const time = new Date(m.timestamp).toLocaleString('pt-BR');
    div.innerHTML = escapeHtml(m.text || '') + '<div class="meta">' + time + '</div>';
    chatEl.appendChild(div);
  }
  chatEl.scrollTop = chatEl.scrollHeight;
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
}

const msgInput = document.getElementById('msgInput');
const sendBtn = document.getElementById('sendBtn');
const sendErrorEl = document.getElementById('sendError');

async function sendMessage() {
  const text = msgInput.value.trim();
  if (!text || !selected) return;

  sendBtn.disabled = true;
  msgInput.disabled = true;
  sendErrorEl.textContent = '';

  try {
    const res = await fetch('/dashboard-send?token=' + encodeURIComponent(TOKEN), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ to: selected, text }),
    });
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      sendErrorEl.textContent = 'Falha ao enviar: ' + (body.error ? JSON.stringify(body.error) : res.status);
    } else {
      msgInput.value = '';
      lastLen = 0; // force the next tick to re-render this chat with the message we just sent
      tick();
    }
  } catch (e) {
    sendErrorEl.textContent = 'Sem conexão — tente de novo.';
  } finally {
    sendBtn.disabled = false;
    msgInput.disabled = false;
    msgInput.focus();
  }
}

sendBtn.onclick = sendMessage;
msgInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { e.preventDefault(); sendMessage(); }
});

document.getElementById('tabConversas').onclick = () => setTab('conversas');
document.getElementById('tabRevisao').onclick = () => setTab('revisao');

tick();
setInterval(tick, 4000);
</script>
</body>
</html>`)
})

// --- Start ---

// On Node 20+ an unhandled rejection terminates the process by default, which
// would take the bot offline over a single stray promise. Every known path is
// already covered, but a crash here is a silent outage for every customer at
// once, so it is logged and survived rather than trusted.
// A stray rejection is survivable: every await path here is guarded, so this
// only catches something nobody is waiting on, and killing the bot over it
// would be worse than logging it.
process.on('unhandledRejection', (reason) => {
  console.error('unhandledRejection (processo mantido de pé):', reason)
})

// An uncaught exception is NOT survivable, and staying up is the worse option.
// The stack unwound at an arbitrary point, so module state may be half-mutated;
// worse, if it escaped inside the webhook path the response never went out, Meta
// retries, and the message id is already in `processedForAI` — so the retry is
// skipped and the customer gets nothing, while /health still says ok. Exiting
// costs almost nothing: the conversation log is written after every message, so
// at most the in-flight one is lost, and Railway restarts in seconds.
process.on('uncaughtException', (err) => {
  console.error('uncaughtException — encerrando para o Railway reiniciar limpo:', err)
  try {
    writeFileSync(LOG_TMP, JSON.stringify(log))
    renameSync(LOG_TMP, LOG_FILE)
  } catch {}
  try {
    writeFileSync(CLIENTES_TMP, JSON.stringify(clientes))
    renameSync(CLIENTES_TMP, CLIENTES_FILE)
  } catch {}
  try {
    writeFileSync(USO_TMP, JSON.stringify(uso))
    renameSync(USO_TMP, USO_FILE)
  } catch {}
  process.exit(1)
})

// Railway sends SIGTERM on every redeploy. Flushing here means the conversation
// log is written once, cleanly, instead of being caught mid-write.
let shuttingDown = false
function shutdown(signal: string): void {
  if (shuttingDown) return
  shuttingDown = true
  console.log(`${signal} recebido, encerrando`)
  try {
    writeFileSync(LOG_TMP, JSON.stringify(log))
    renameSync(LOG_TMP, LOG_FILE)
  } catch (err) {
    console.error('log: falha ao salvar no encerramento:', err)
  }
  try {
    writeFileSync(CLIENTES_TMP, JSON.stringify(clientes))
    renameSync(CLIENTES_TMP, CLIENTES_FILE)
  } catch (err) {
    console.error('clientes: falha ao salvar no encerramento:', err)
  }
  try {
    writeFileSync(USO_TMP, JSON.stringify(uso))
    renameSync(USO_TMP, USO_FILE)
  } catch (err) {
    console.error('uso: falha ao salvar no encerramento:', err)
  }
  process.exit(0)
}
process.on('SIGTERM', () => shutdown('SIGTERM'))
process.on('SIGINT', () => shutdown('SIGINT'))

// 14/12: does the store's API, with the same token as the catalog, answer
// for orders? Logs only the HTTP status and the field names of one record —
// never a customer's data — so the order-status lookup can be planned.
// ── Pedidos do site (Imprimastore) ─────────────────────────────────────────
// 14/12: a situação fica em cada item (itens[].status), como número interno
// do site, que NÃO segue a ordem da lista do painel. Conferidos pelo usuário
// no painel, um pedido de exemplo por código (sonda de 14/12). Códigos fora
// desta tabela aparecem como "situação N": a Sophia não responde a consulta
// do cliente com eles (vai para a equipe). Nada de cliente vai para o log: só
// número do pedido e código da situação.
const SITUACOES_PEDIDO: Record<string, string> = {
  '0': 'Aguardando confirmação do pagamento',
  '2': 'Em produção',
  '3': 'Em impressão',
  '5': 'Disponível para retirada',
  '6': 'Material retirado',
  '7': 'Cancelado',
  '8': 'Cancelado pelo cliente',
  '9': 'Aguardando envio',
  '10': 'Em transporte',
  '11': 'Entregue',
  '13': 'Rejeitado',
  // 22/12, conferido pelo dono no pedido 14599.
  '17': 'Pedido realizado, aguardando aprovação',
}
// 22/12: avisos "pronto para retirada" e "saiu para entrega" por Direct Send.
// AVISOS_PEDIDO no Railway: vazio = desligado; "teste" = o aviso vai só para o
// número da equipe; "ligado" = vai para o cliente.
const AVISOS_PEDIDO = ((v) => (v === 'teste' || v === 'ligado' ? v : ''))(env('AVISOS_PEDIDO').toLowerCase())
// No modo teste, avisos, lembretes e perguntas de cobrança vão para
// AVISOS_TESTE_WHATSAPP (22/12, pedido do dono); sem ele, para a equipe.
const NUMERO_CONFIRMA = ((AVISOS_PEDIDO === 'teste' && env('AVISOS_TESTE_WHATSAPP').replace(/\D/g, '')) || EQUIPE_WHATSAPP)
if (env('AVISOS_PEDIDO') && !AVISOS_PEDIDO) console.error('AVISOS_PEDIDO inválido (use "teste" ou "ligado") — avisos desligados')
// 22/12: a Sophia responde "meu pedido está pronto?" com a situação do site.
// CONSULTA_PEDIDOS no Railway: vazio = desligado (vai para a equipe, como
// antes); "teste" = só para os telefones de PEDIDOS_TESTADORES, que podem
// consultar qualquer número de pedido; "ligado" = todos, cada um só o seu.
const CONSULTA_PEDIDOS = ((v) => (v === 'teste' || v === 'ligado' ? v : ''))(env('CONSULTA_PEDIDOS').toLowerCase())
const PEDIDOS_TESTADORES = env('PEDIDOS_TESTADORES').split(/[\s,;]+/).filter(Boolean)
if (CONSULTA_PEDIDOS) console.log(`pedidos: consulta pelo cliente em modo ${CONSULTA_PEDIDOS}${CONSULTA_PEDIDOS === 'teste' ? ` (${PEDIDOS_TESTADORES.length} telefone(s) de teste)` : ''}`)
function testadorDePedidos(chatId: string): boolean {
  return PEDIDOS_TESTADORES.some((t) => mesmoNumeroBR(t, splitChat(chatId).to))
}
function consultaLiberada(chatId: string): boolean {
  return CONSULTA_PEDIDOS === 'ligado' || (CONSULTA_PEDIDOS === 'teste' && testadorDePedidos(chatId))
}
const SIT_PRONTO = new Set(['5'])
const SIT_TRANSPORTE = new Set(['10'])
const SIT_FINALIZADO = new Set(['6', '11'])
const SIT_CANCELADO = new Set(['7', '8', '13'])
// Sobe quando a tabela muda: o próximo ciclo grava um novo ponto de partida
// em vez de tratar a correção como mudança de situação dos pedidos.
const VERSAO_SITUACOES = 3

interface PedidoSite { id: string; cliente: string; freteTipo: string; rastreio: string; codigos: string[]; data: number; arte: string[]; total: number }
type FasePedido = 'pronto' | 'transporte' | 'finalizado' | 'cancelado' | 'andamento'

function nomeSituacao(cod: string): string {
  return SITUACOES_PEDIDO[cod] ?? `situação ${cod}`
}
function fasePedido(p: PedidoSite): FasePedido {
  const ativos = p.codigos.filter((c) => !SIT_CANCELADO.has(c))
  if (!ativos.length) return 'cancelado'
  if (ativos.every((c) => SIT_FINALIZADO.has(c))) return 'finalizado'
  const emAndamento = ativos.some((c) => !SIT_FINALIZADO.has(c) && !SIT_PRONTO.has(c) && !SIT_TRANSPORTE.has(c))
  if (emAndamento) return 'andamento'
  if (ativos.some((c) => SIT_TRANSPORTE.has(c))) return 'transporte'
  return 'pronto'
}
function situacaoLegivel(p: PedidoSite): string {
  const nomes = [...new Set(p.codigos.map(nomeSituacao))]
  return nomes.join(' / ') || 'sem itens'
}

function raizApiSite(): string | null {
  const base = process.env.QUICK_API_URL
  if (!base || !process.env.QUICK_API_TOKEN) return null
  return base.replace(/\/produtos.*$/, '')
}
async function getApiSite(caminho: string): Promise<{ status: number; data: unknown }> {
  const raiz = raizApiSite()
  if (!raiz) return { status: 0, data: null }
  const res = await fetch(`${raiz}${caminho}`, {
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${process.env.QUICK_API_TOKEN}` },
    signal: AbortSignal.timeout(API_TIMEOUT_MS),
  })
  let data: unknown = null
  try { data = await res.json() } catch { data = null }
  return { status: res.status, data }
}
function lerPedidoSite(r: unknown): PedidoSite | null {
  if (!r || typeof r !== 'object') return null
  const o = r as Record<string, unknown>
  if (o.id === undefined || o.id === null) return null
  const itens = Array.isArray(o.itens) ? o.itens : []
  const codigos = itens
    .map((i) => (i && typeof i === 'object' ? (i as Record<string, unknown>).status : undefined))
    .filter((c) => c !== undefined && c !== null && c !== '')
    .map((c) => String(c))
  return {
    id: String(o.id),
    cliente: o.cliente === undefined || o.cliente === null ? '' : String(o.cliente),
    freteTipo: typeof o.frete_tipo === 'string' ? o.frete_tipo : '',
    rastreio: typeof o.frete_rastreio === 'string' ? o.frete_rastreio : '',
    codigos,
    total: Number(o.total) || 0,
    arte: itens.map((i) => String((i as Record<string, unknown> | null)?.arte_status ?? '?')),
    data: Date.parse(`${String(o.data ?? '').replace(' ', 'T')}-03:00`) || 0,
  }
}
// Os pedidos mais novos. A lista vem do mais antigo para o mais novo, e o
// total_paginas da API está errado (22/12: dizia 145, com a 145ª acabando no nº
// 7205, quando os pedidos novos já passavam do 14557). A última página é
// procurada de verdade, e a partir daí só se confere se apareceu outra.
let ultimaPaginaPedidos = 0
async function paginaDePedidos(pg: number): Promise<PedidoSite[]> {
  const r = await getApiSite(`/pedidos?pagina=${pg}`)
  if (r.status === 404) return [] // passou do fim
  if (r.status !== 200) throw new Error(`HTTP ${r.status}`)
  const regs = (r.data as { registros?: unknown[] } | null)?.registros
  return (Array.isArray(regs) ? regs : []).map(lerPedidoSite).filter((p): p is PedidoSite => !!p)
}
async function pedidosRecentes(qtd = 150): Promise<PedidoSite[]> {
  const maior = (l: PedidoSite[]) => Math.max(0, ...l.map((p) => Number(p.id) || 0))
  let lo = Math.max(1, ultimaPaginaPedidos)
  let topo = maior(await paginaDePedidos(lo))
  if (!topo && lo > 1) {
    lo = 1
    topo = maior(await paginaDePedidos(1))
  }
  // Existe página depois quando ela traz pedido mais novo que a anterior.
  let passo = 1
  let hi = 0
  while (!hi) {
    const m = maior(await paginaDePedidos(lo + passo))
    if (m > topo) {
      lo += passo
      topo = m
      passo *= 2
    } else hi = lo + passo
    if (lo > 100_000) throw new Error('lista de pedidos sem fim')
  }
  while (hi - lo > 1) {
    const meio = Math.floor((lo + hi) / 2)
    const m = maior(await paginaDePedidos(meio))
    if (m > topo) {
      lo = meio
      topo = m
    } else hi = meio
  }
  if (lo !== ultimaPaginaPedidos) console.log(`pedidos: última página é a ${lo}, mais novo nº ${topo}`)
  ultimaPaginaPedidos = lo
  const vistos = new Map<string, PedidoSite>()
  for (let pg = lo; pg > 0 && pg > lo - 5 && vistos.size < qtd; pg--) for (const p of await paginaDePedidos(pg)) vistos.set(p.id, p)
  return [...vistos.values()].sort((x, y) => Number(y.id) - Number(x.id)).slice(0, qtd)
}
async function pedidoPorNumero(num: string): Promise<PedidoSite | null> {
  const r = await getApiSite(`/pedido/${encodeURIComponent(num)}`)
  if (r.status !== 200) throw new Error(`HTTP ${r.status}`)
  const regs = (r.data as { registros?: unknown } | null)?.registros
  const p = lerPedidoSite(Array.isArray(regs) ? regs[0] : regs)
  return p?.id === num ? p : null
}

// Cadastro do cliente do pedido: para conferir de quem é o pedido e para onde
// vai o aviso. Só nomes de campos vão para o log. Fica na memória por um dia.
interface ClienteSite { telefones: string[]; telefone: string | null; nome?: string }
const clientesSite = new Map<string, { at: number; c: ClienteSite | null }>()
let camposClienteLogados = false
async function clienteDoSite(clienteId: string): Promise<ClienteSite | null> {
  if (!clienteId) return null
  const guardado = clientesSite.get(clienteId)
  if (guardado && Date.now() - guardado.at < 24 * 60 * 60 * 1000) return guardado.c
  try {
    const r = await getApiSite(`/cliente/${encodeURIComponent(clienteId)}`)
    if (r.status !== 200) throw new Error(`HTTP ${r.status}`)
    const regs = (r.data as { registros?: unknown } | null)?.registros
    const o = (Array.isArray(regs) ? regs[0] : regs) as Record<string, unknown> | undefined
    let c: ClienteSite | null = null
    // Só vale o cadastro com o mesmo id do pedido: outro seria a pessoa errada.
    if (o && typeof o === 'object' && String(o.id ?? '') === String(clienteId)) {
      if (!camposClienteLogados) console.log(`clientes-api: campos: ${Object.keys(o).join(',').slice(0, 500)}`)
      camposClienteLogados = true
      // Cadastro de empresa: "Oi, Comercial!" não é nome de gente.
      const empresa = String(o.cnpj ?? '').replace(/\D/g, '').length === 14
      const nome = !empresa && typeof o.nome === 'string' ? primeiroNome(o.nome) || undefined : undefined
      const telefones = [o.celular, o.telefone].map((t) => String(t ?? '').replace(/\D/g, '')).filter((t) => t.length >= 10)
      c = { telefones, telefone: telefones.find((t) => telefoneBR(t)) ?? telefones[0] ?? null, nome }
    }
    if (clientesSite.size > 2000) clientesSite.clear()
    clientesSite.set(clienteId, { at: Date.now(), c })
    return c
  } catch (err) {
    console.error('clientes-api: não consegui ler o cadastro:', (err as Error).message)
    return null
  }
}
function mesmoTelefone(a: string, b: string): boolean {
  const x = a.replace(/\D/g, '').slice(-8)
  const y = b.replace(/\D/g, '').slice(-8)
  return x.length === 8 && x === y
}

// ── Direct Send (22/12) ────────────────────────────────────────────────────
// Regras em direct-send.ts. Só avisos de pedido: promoção nunca sai por aqui.
const GRAPH_DIRECT_SEND = 'https://graph.facebook.com/v26.0'
const DIRECT_SEND_FILE = `${DATA_DIR}/direct-send.json`
interface EstadoDirectSend {
  // Por conta do WhatsApp (WABA): até quando não enviar.
  bloqueios: Record<string, { ate: number; motivo: string }>
  // Mensagens enviadas, para saber de qual pedido é a falha que chega depois.
  enviados: Record<string, { rotulo: string; at: number; avisar: boolean }>
  eventos: Array<{ at: string; texto: string }>
  testado?: number
  pedidoTestado?: string
}
let directSend: EstadoDirectSend = { bloqueios: {}, enviados: {}, eventos: [] }
try {
  directSend = { ...directSend, ...(JSON.parse(readFileSync(DIRECT_SEND_FILE, 'utf8')) as Partial<EstadoDirectSend>) }
} catch (err) {
  if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') console.error('direct-send: estado ilegível, começando vazio:', err)
}
function salvarDirectSend(): boolean {
  try {
    const ids = Object.keys(directSend.enviados).sort((a, b) => directSend.enviados[b].at - directSend.enviados[a].at)
    for (const id of ids.slice(300)) delete directSend.enviados[id]
    directSend.eventos = directSend.eventos.slice(-50)
    writeFileSync(`${DIRECT_SEND_FILE}.tmp`, JSON.stringify(directSend))
    renameSync(`${DIRECT_SEND_FILE}.tmp`, DIRECT_SEND_FILE)
    return true
  } catch (err) {
    console.error('direct-send: não salvei o estado:', err)
    return false
  }
}
function eventoDirectSend(texto: string, erro = false): void {
  const limpo = texto.slice(0, 400)
  ;(erro ? console.error : console.log)(`direct-send: ${limpo}`)
  directSend.eventos.push({ at: new Date().toISOString(), texto: limpo })
  salvarDirectSend()
}

async function enviarDirectSend(destino: string, texto: string, modelo: string | undefined, rotulo: string, avisar: boolean, botoes?: Array<{ id: string; title: string }>): Promise<{ ok: boolean; motivo?: string; wamid?: string }> {
  const { phoneId } = splitChat(destino)
  const waba = wabaPorNumero.get(phoneId) ?? (phoneId === PHONE_NUMBER_ID ? WABA_ID : '')
  const bloqueio = waba ? directSend.bloqueios[waba] : undefined
  if (bloqueio && Date.now() < bloqueio.ate) {
    eventoDirectSend(`${rotulo}: não enviado, conta ${waba} parada (${bloqueio.motivo})`, true)
    return { ok: false, motivo: 'envio parado por restrição da Meta' }
  }
  const r = await waApi('/messages', corpoDirectSend(destino, texto, modelo, botoes), GRAPH_DIRECT_SEND)
  if (r.ok) {
    const wamid = (r.data as { messages?: Array<{ id: string }> }).messages?.[0]?.id
    if (wamid) directSend.enviados[wamid] = { rotulo, at: Date.now(), avisar }
    eventoDirectSend(`${rotulo}: aceito pela Meta (número ${phoneId}${modelo ? `, modelo ${modelo}` : ''})`)
    return { ok: true, wamid }
  }
  const e = (r.data as { error?: { code?: number; message?: string; error_data?: { details?: string } } })?.error
  const detalhe = String(e?.error_data?.details ?? e?.message ?? `HTTP ${r.status}`)
  const ate = bloqueioPorErro(Number(e?.code) || 0, detalhe, Date.now())
  if (ate && waba) directSend.bloqueios[waba] = { ate, motivo: detalhe.slice(0, 200) }
  eventoDirectSend(`${rotulo}: recusado (número ${phoneId}, erro ${e?.code ?? r.status}): ${mascararDados(detalhe)}`, true)
  return { ok: false, motivo: detalhe }
}

// A Meta aceita o envio e só depois conta que falhou, ou que restringiu a
// conta: tudo isso chega pelo webhook.
function lerWebhookDirectSend(waba: string | undefined, campo: string | undefined, value: unknown): void {
  for (const f of falhasDeEnvio(value)) {
    const env = directSend.enviados[f.wamid]
    if (!env) {
      console.error(`envio: a Meta não entregou uma mensagem (erro ${f.codigo}): ${mascararDados(f.motivo).slice(0, 200)}`)
      void linkAsaasNaoEntregue(f.wamid, f.codigo)
      continue
    }
    delete directSend.enviados[f.wamid]
    const ate = bloqueioPorErro(f.codigo, f.motivo, Date.now())
    if (ate && waba) directSend.bloqueios[waba] = { ate, motivo: f.motivo.slice(0, 200) }
    eventoDirectSend(`${env.rotulo}: NÃO entregue (erro ${f.codigo}): ${mascararDados(f.motivo)}`, true)
    if (env.avisar) void avisoPedidoEquipe('Aviso de pedido não entregue ⚠️', env.rotulo, 'O WhatsApp não entregou o aviso ao cliente. Vale chamar por outro meio.')
  }
  if (campo === 'account_update') {
    const r = lerRestricao(value, Date.now())
    if (!r || !waba) return
    if (r.tipo === 'bloqueio') directSend.bloqueios[waba] = { ate: r.ate, motivo: r.motivo }
    else if (r.tipo === 'liberado') delete directSend.bloqueios[waba]
    eventoDirectSend(`conta ${waba}: ${r.tipo} da Meta (${r.motivo})`, r.tipo !== 'liberado')
  } else if (campo === 'template_correct_category_detection') {
    const v = value as { message_template_name?: string; correct_category?: string } | undefined
    eventoDirectSend(`a Meta classificou o modelo ${v?.message_template_name ?? '?'} como ${v?.correct_category ?? '?'} — revisar o texto`, true)
  }
}

// Recado à equipe sobre um aviso de pedido, pelo modelo de aviso já aprovado.
async function avisoPedidoEquipe(titulo: string, pedido: string, detalhe: string): Promise<void> {
  if (!EQUIPE_WHATSAPP) return
  // De um número que não seja o da própria equipe: ninguém manda para si mesmo.
  const de = [...NUMEROS_ATIVOS].find((n) => !NUMEROS_SEM_RESUMO.has(n)) ?? PHONE_NUMBER_ID
  const destino = chatKey(EQUIPE_WHATSAPP, de)
  if (await avisoEmTexto(de, destino, `*${titulo}*\n\n🧾 ${pedido}\n📌 ${detalhe}`)) return
  const waba = wabaPorNumero.get(de) || WABA_ID
  const v2 = waba ? await statusModeloAviso(waba, false, MODELO_AVISO_V2) : { status: 'sem-waba' }
  if (v2.status !== 'APPROVED') {
    console.error(`pedidos: recado à equipe não enviado — modelo ${v2.status}`)
    return
  }
  const r = await waApi('/messages', {
    messaging_product: 'whatsapp',
    to: destino,
    type: 'template',
    template: {
      name: MODELO_AVISO_V2.nome,
      language: { code: 'pt_BR' },
      components: [{ type: 'body', parameters: [titulo, '-', '-', pedido, '-', detalhe, '-'].map(paramModelo).map((text) => ({ type: 'text', text })) }],
    },
  })
  if (!r.ok) console.error('pedidos: recado à equipe recusado:', JSON.stringify(r.data).slice(0, 300))
}

// Conversa do cliente (o número da gráfica com quem ele falou por último), ou
// uma nova a partir do número oficial.
function conversaDoTelefone(bruto: string): { chatId: string; ultimaDele: number } | null {
  const tel = telefoneBR(bruto)
  const ddd = tel?.slice(2, 4)
  for (let i = log.length - 1; i >= 0; i--) {
    const e = log[i]
    if (e.direction !== 'in') continue
    const { to, phoneId } = splitChat(e.chatId)
    if (!NUMEROS_ATIVOS.has(phoneId) || !mesmoTelefone(to, bruto) || (ddd && to.slice(2, 4) !== ddd)) continue
    return { chatId: e.chatId, ultimaDele: e.timestamp }
  }
  const de = [...NUMEROS_ATIVOS].find((n) => NUMEROS_SEM_RESUMO.has(n)) ?? [...NUMEROS_ATIVOS][0]
  return tel && de ? { chatId: chatKey(tel, de), ultimaDele: 0 } : null
}

async function avisarPedido(p: PedidoSite, tipo: TipoAviso | 'lembrete' | 'pagamento'): Promise<boolean> {
  const rotulo = `Pedido nº ${p.id} · ${tipo === 'pronto' ? 'pronto para retirada' : tipo === 'lembrete' ? 'lembrete de retirada' : tipo === 'pagamento' ? 'lembrete de pagamento' : 'saiu para entrega'}`
  if (tipo !== 'lembrete' && tipo !== 'pagamento' && !sophiaAvisa(tipo, p.freteTipo)) {
    console.log(`pedidos: ${rotulo} — envio por ${p.freteTipo || '?'}, sem aviso da Sophia (a Frenet avisa)`)
    return false
  }
  const cliente = await clienteDoSite(p.cliente)
  const conversa = cliente?.telefone ? conversaDoTelefone(cliente.telefone) : null
  const nome = (conversa && nomeDoCliente(conversa.chatId)) || cliente?.nome
  const { texto, modelo } = tipo === 'lembrete' ? textoLembrete(p.id, nome) : tipo === 'pagamento' ? textoPagamento(p.id, nome) : textoAvisoPedido(tipo, p.id, nome, p.freteTipo, p.rastreio)
  if (AVISOS_PEDIDO !== 'ligado') {
    const de = [...NUMEROS_ATIVOS].find((n) => !NUMEROS_SEM_RESUMO.has(n))
    if (NUMERO_CONFIRMA && de) await enviarDirectSend(chatKey(NUMERO_CONFIRMA, de), texto, modelo, `teste · ${rotulo}`, false)
    console.log(`pedidos: ${rotulo} — teste, telefone ${conversa ? 'achado' : 'não achado'}`)
    return true
  }
  if (!conversa) {
    eventoDirectSend(`${rotulo}: sem celular no cadastro do site`, true)
    await avisoPedidoEquipe('Aviso de pedido não enviado ⚠️', rotulo, 'O cadastro do site não tem um celular válido. Vale avisar o cliente.')
    return true
  }
  const { chatId } = conversa
  const { to } = splitChat(chatId)
  if (NAO_RESPONDER.has(to) || numerosProprios.has(to)) return false
  // Dentro das 24 h o texto comum chega sem custo e sem modelo.
  if (Date.now() - conversa.ultimaDele < JANELA_LIVRE_MS) {
    const t = await sendText(chatId, texto)
    if (t.ok) console.log(`pedidos: ${rotulo} — cliente avisado por texto comum`)
    // Queda de rede: pode ter chegado. Não manda de novo por outro caminho.
    else if (t.status === 503) eventoDirectSend(`${rotulo}: sem resposta da Meta, não sei se chegou`, true)
    if (t.ok || t.status === 503) return true
  }
  const r = await enviarDirectSend(chatId, texto, modelo, rotulo, true)
  if (r.ok) logMessage({ direction: 'out', chatId, text: texto, timestamp: Date.now() })
  else await avisoPedidoEquipe('Aviso de pedido não enviado ⚠️', rotulo, 'O WhatsApp recusou o aviso. Vale avisar o cliente.')
  return true
}

// Exemplo de cada conta para OUTRO número da própria gráfica. A Sophia ignora
// mensagens dos próprios números, então nada responde. Nunca vai a cliente.
async function testarDirectSend(): Promise<Record<string, string>> {
  const saida: Record<string, string> = {}
  const telefones = new Map<string, string>()
  for (const id of NUMEROS_ATIVOS) {
    const r = await graphGet(`${id}?fields=display_phone_number`)
    const tel = String(r.data?.display_phone_number ?? '').replace(/\D/g, '')
    if (tel) telefones.set(id, tel)
  }
  for (const de of telefones.keys()) {
    const para = [...telefones].find(([id]) => id !== de)?.[1]
    if (!para) {
      saida[de] = 'sem outro número da gráfica para receber'
      continue
    }
    const { texto, modelo } = textoAvisoPedido('pronto', '0000', 'Teste')
    const r = await enviarDirectSend(chatKey(para, de), texto, modelo, `teste do número ${telefoneLegivel(telefones.get(de)!)}`, false)
    saida[de] = r.ok ? 'aceito pela Meta — confira se chegou' : `recusado: ${r.motivo}`
  }
  return saida
}
async function testarDirectSendUmaVez(): Promise<void> {
  if (directSend.testado || NUMEROS_ATIVOS.size < 2) return
  directSend.testado = Date.now()
  // Sem conseguir gravar que já testou, cada reinício mandaria de novo.
  if (!salvarDirectSend()) return
  await testarDirectSend()
}

// What was already seen and sent, so each notice goes once and a restart
// doesn't send them again.
interface EstadoPedido { fase: FasePedido; avisos: Partial<Record<TipoAviso, number>> }
const AVISOS_PEDIDOS_FILE = `${DATA_DIR}/avisos-pedidos.json`
let avisosPedidos: { base?: number; versao?: number; modo?: string; ultima?: number; menor?: number; pedidos: Record<string, EstadoPedido> } = { pedidos: {} }
try {
  avisosPedidos = JSON.parse(readFileSync(AVISOS_PEDIDOS_FILE, 'utf8'))
  if (!avisosPedidos.pedidos) avisosPedidos.pedidos = {}
} catch {
  avisosPedidos = { pedidos: {} }
}
function salvarAvisosPedidos(): void {
  try {
    const ids = Object.keys(avisosPedidos.pedidos).sort((x, y) => Number(y) - Number(x))
    for (const id of ids.slice(300)) delete avisosPedidos.pedidos[id]
    writeFileSync(`${AVISOS_PEDIDOS_FILE}.tmp`, JSON.stringify(avisosPedidos))
    renameSync(`${AVISOS_PEDIDOS_FILE}.tmp`, AVISOS_PEDIDOS_FILE)
  } catch (err) {
    console.error('pedidos: não salvei o estado dos avisos:', err)
  }
}

// Uma vez por início: em quantos pedidos enviados o código de rastreio está
// preenchido no site, por forma de entrega. Só contagem e forma de entrega.
let rastreiosContados = false
function contarRastreios(lista: PedidoSite[]): void {
  if (rastreiosContados) return
  rastreiosContados = true
  console.log(`arte: ${lista.slice(0, 30).map((p) => `nº ${p.id} [${p.codigos.join(',')}] arte ${p.arte.join(',')}`).join(' · ')}`)
  const por = new Map<string, { total: number; enviados: number; comCodigo: number }>()
  for (const p of lista) {
    const k = p.freteTipo.trim() || '(vazio)'
    const c = por.get(k) ?? { total: 0, enviados: 0, comCodigo: 0 }
    c.total++
    if (p.codigos.some((x) => x === '10' || x === '11')) c.enviados++
    if (p.rastreio.trim()) c.comCodigo++
    por.set(k, c)
  }
  console.log(`rastreio: ${[...por].sort((a, b) => b[1].total - a[1].total).map(([k, c]) => `${k}: ${c.total} pedidos, ${c.enviados} enviados/entregues, ${c.comCodigo} com código`).join(' · ')}`)
  const formatos = [...new Set(lista.map((p) => p.rastreio.trim()).filter(Boolean).map((r) => (/^https?:/i.test(r) ? 'link' : r.replace(/[A-Za-z]/g, 'A').replace(/\d/g, '9'))))].slice(0, 8)
  console.log(`rastreio: formatos ${formatos.join(' | ') || 'nenhum'}`)
}

let verificandoPedidos = false
async function verificarPedidos(): Promise<void> {
  if (!AVISOS_PEDIDO || verificandoPedidos || !raizApiSite()) return
  verificandoPedidos = true
  try {
    const lista = await pedidosRecentes()
    contarRastreios(lista)
    anotarSituacoes(lista)
    // Ligar, trocar de modo ou voltar depois de um mês parado grava um novo
    // ponto de partida: o que mudou antes não vira um monte de avisos velhos.
    const primeiraVez =
      !avisosPedidos.base ||
      avisosPedidos.versao !== VERSAO_SITUACOES ||
      avisosPedidos.modo !== AVISOS_PEDIDO ||
      Date.now() - (avisosPedidos.ultima ?? 0) > 30 * 24 * 60 * 60 * 1000
    avisosPedidos.ultima = Date.now()
    if (primeiraVez) {
      for (const p of lista) {
        const fase = fasePedido(p)
        avisosPedidos.pedidos[p.id] = { fase, avisos: avisosJaPassados(fase) }
      }
      avisosPedidos.base = Date.now()
      avisosPedidos.versao = VERSAO_SITUACOES
      avisosPedidos.modo = AVISOS_PEDIDO
      avisosPedidos.menor = Math.max(0, ...lista.map((p) => Number(p.id) || 0))
      salvarAvisosPedidos()
      const resumo = lista.slice(0, 12).map((p) => `nº ${p.id}: ${situacaoLegivel(p)}`).join(' · ')
      console.log(`pedidos: ponto de partida gravado com ${lista.length} pedidos — ${resumo}`)
      return
    }
    for (const p of lista) {
      const fase = fasePedido(p)
      const antes = avisosPedidos.pedidos[p.id]
      // Pedido antigo que só agora entrou na lista: não é novidade.
      if (!antes && Number(p.id) <= (avisosPedidos.menor ?? 0)) {
        avisosPedidos.pedidos[p.id] = { fase, avisos: avisosJaPassados(fase) }
        continue
      }
      const est: EstadoPedido = antes ?? { fase: 'andamento', avisos: {} }
      if (antes && antes.fase === fase) continue
      est.fase = fase
      avisosPedidos.pedidos[p.id] = est
      const tipo: TipoAviso | null = fase === 'pronto' || fase === 'transporte' ? fase : null
      // No teste o mesmo pedido pode ir e voltar de situação quantas vezes quiser.
      if (!tipo || (est.avisos[tipo] && AVISOS_PEDIDO === 'ligado')) continue
      // Marcado e salvo antes de enviar: se cair no meio, não repete.
      est.avisos[tipo] = Date.now()
      salvarAvisosPedidos()
      await avisarPedido(p, tipo)
    }
    salvarAvisosPedidos()
  } catch (err) {
    console.error('pedidos: não consegui ler os pedidos do site:', (err as Error).message)
  } finally {
    verificandoPedidos = false
  }
}
function horaDeVerificarPedidos(agora = new Date()): boolean {
  const { minutos } = partesBrasilia(agora)
  return diaUtil(agora) && minutos >= 8 * 60 + 30 && minutos < 18 * 60 + 30
}

// ── Resumo diário da equipe e lembrete de retirada (22/12) ─────────────────
// O site não diz desde quando o pedido está numa situação: a Sophia anota
// quando viu mudar. Para o que já estava assim na primeira leitura, vale a data
// do pedido (só no resumo; lembrete ao cliente, só do que ela viu ficar pronto).
const RESUMO_FILE = `${DATA_DIR}/resumo-pedidos.json`
const RESUMO_LIGADO = env('RESUMO_DIARIO') !== '0'
let resumoPedidos: { dia?: string; previa?: boolean; previaCobrancaPara?: string; pedidos: Record<string, { grupo: string; desde: number; visto: boolean; lembrado?: number; cobranca?: 'perguntada' | 'sim' | 'nao' }> } = { pedidos: {} }
try {
  const d = JSON.parse(readFileSync(RESUMO_FILE, 'utf8'))
  if (d?.pedidos) resumoPedidos = d
} catch (err) {
  if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') console.error('resumo: estado ilegível, começando vazio:', err)
}
function salvarResumo(): boolean {
  try {
    writeFileSync(`${RESUMO_FILE}.tmp`, JSON.stringify(resumoPedidos))
    renameSync(`${RESUMO_FILE}.tmp`, RESUMO_FILE)
    return true
  } catch (err) {
    console.error('resumo: não salvei o estado:', err)
    return false
  }
}
function anotarSituacoes(lista: PedidoSite[]): void {
  if (!lista.length) return
  const antes = resumoPedidos.pedidos
  const primeira = !Object.keys(antes).length
  const agora: typeof antes = {}
  for (const p of lista) {
    const grupo = grupoDoPedido(p.codigos, fasePedido(p))
    const a = antes[p.id]
    agora[p.id] = a && a.grupo === grupo ? a : { grupo, desde: a || !primeira ? Date.now() : p.data || Date.now(), visto: !!a || !primeira }
  }
  resumoPedidos.pedidos = agora
  salvarResumo()
}
async function enviarResumo(): Promise<boolean> {
  const de = [...NUMEROS_ATIVOS].find((n) => !NUMEROS_SEM_RESUMO.has(n))
  if (!EQUIPE_WHATSAPP || !de) return false
  const g: Record<'aprovacao' | 'producao' | 'pronto', string[]> = { aprovacao: [], producao: [], pronto: [] }
  const agora = Date.now()
  for (const [id, e] of Object.entries(resumoPedidos.pedidos).sort((x, y) => Number(y[0]) - Number(x[0]))) {
    if (e.grupo !== 'aprovacao' && e.grupo !== 'producao' && e.grupo !== 'pronto') continue
    const dias = diasUteis(e.desde, agora, diaUtil)
    if (dias >= (e.grupo === 'aprovacao' ? 2 : 3)) g[e.grupo].push(id)
  }
  const [, mes, dd] = partesBrasilia().dia.split('-')
  console.log(`resumo: ${g.aprovacao.length} aguardando aprovação, ${g.producao.length} em produção, ${g.pronto.length} prontos`)
  return (await enviarDirectSend(chatKey(EQUIPE_WHATSAPP, de), textoResumo(`${dd}/${mes}`, g), 'qg_resumo_diario_v2', 'resumo diário', false)).ok
}
// 22/12 (pedido do dono): alguns clientes pagam só o sinal ou por boleto. Antes
// de cobrar, a Sophia pergunta no número da equipe; sem o "Pode cobrar" de lá,
// nada vai para o cliente.
async function pedirCobranca(p: PedidoSite): Promise<boolean> {
  const de = [...NUMEROS_ATIVOS].find((n) => !NUMEROS_SEM_RESUMO.has(n))
  const e = resumoPedidos.pedidos[p.id]
  if (!NUMERO_CONFIRMA || !de || !e) return false
  e.cobranca = 'perguntada'
  if (!salvarResumo()) return false
  const cliente = await clienteDoSite(p.cliente)
  const texto =
    `Posso cobrar o pagamento do pedido nº ${p.id}?\n\n` +
    `Cliente: ${cliente?.nome ?? 'ver no painel'}\nValor: ${brl(p.total)}\nSituação: ${resumoSituacao(p.codigos.map(nomeSituacao))}\n\n` +
    'Se for boleto, sinal ou pagamento combinado, toque em Não cobrar.'
  const r = await enviarDirectSend(chatKey(NUMERO_CONFIRMA, de), texto, 'qg_confirma_cobranca', `Pedido nº ${p.id} · pergunta de cobrança`, false, [
    { id: `cob|sim|${p.id}`, title: 'Pode cobrar' },
    { id: `cob|nao|${p.id}`, title: 'Não cobrar' },
  ])
  return r.ok
}
async function responderCobranca(resp: { sim: boolean; pedido: string }, numero: string): Promise<void> {
  const destino = chatKey(NUMERO_CONFIRMA, numero)
  const e = resumoPedidos.pedidos[resp.pedido]
  if (e?.cobranca !== 'perguntada') {
    await sendText(destino, `Pedido nº ${resp.pedido}: ${e?.cobranca ? 'essa cobrança já foi respondida' : 'não há cobrança esperando resposta'}. Nada foi enviado ao cliente.`)
    return
  }
  // Marcado antes: dois toques não viram duas cobranças.
  e.cobranca = resp.sim ? 'sim' : 'nao'
  if (!salvarResumo()) return
  console.log(`cobrança: pedido nº ${resp.pedido} — equipe respondeu ${resp.sim ? 'pode cobrar' : 'não cobrar'}`)
  if (!resp.sim) {
    await sendText(destino, `Certo, não vou cobrar o pedido nº ${resp.pedido}.`)
    return
  }
  let p: PedidoSite | null = null
  try {
    p = await pedidoPorNumero(resp.pedido)
  } catch (err) {
    console.error('cobrança: não consegui reler o pedido:', (err as Error).message)
  }
  if (!p) {
    e.cobranca = 'perguntada'
    salvarResumo()
    await sendText(destino, `Não consegui conferir o pedido nº ${resp.pedido} no site agora, então não cobrei. Tente tocar de novo daqui a pouco.`)
    return
  }
  if (grupoDoPedido(p.codigos, fasePedido(p)) !== 'aprovacao') {
    await sendText(destino, `O pedido nº ${resp.pedido} já mudou para "${resumoSituacao(p.codigos.map(nomeSituacao))}", então não cobrei.`)
    return
  }
  const foi = await avisarPedido(p, 'pagamento')
  await sendText(
    destino,
    !foi
      ? `Não consegui enviar a cobrança do pedido nº ${resp.pedido}.`
      : AVISOS_PEDIDO === 'ligado'
        ? `Pronto, enviei o lembrete de pagamento do pedido nº ${resp.pedido} ao cliente.`
        : `Modo teste: o lembrete do pedido nº ${resp.pedido} veio para cá, e o cliente não recebeu nada.`,
  )
}

// --- Asaas: link de pagamento da Sophia (22/12, pedido do dono) ---
// Cliente fecha no chat escolhendo Pix ou cartão → a equipe recebe "Posso
// mandar o link?" → no "Pode mandar", a Sophia cria o link no Asaas e manda
// ao cliente → o webhook do Asaas avisa que pagou → a Sophia agradece o
// cliente e avisa a equipe. Só os links criados aqui contam: as cobranças do
// site (que também usam o Asaas) são ignoradas.
// ASAAS_API_KEY: chave da API. ASAAS_AMBIENTE: vazio = sandbox; "producao"
// usa a API de verdade. No sandbox, pergunta, link e avisos vão só para o
// número de teste (AVISOS_TESTE_WHATSAPP). ASAAS_WEBHOOK_TOKEN: o mesmo token
// cadastrado no webhook do painel do Asaas.
const ASAAS_API_KEY = env('ASAAS_API_KEY')
const ASAAS_AMBIENTE = lerAmbiente(env('ASAAS_AMBIENTE'))
const ASAAS_TESTE = ASAAS_AMBIENTE !== 'producao'
const ASAAS_WEBHOOK_TOKEN = env('ASAAS_WEBHOOK_TOKEN')
const NUMERO_ASAAS = (ASAAS_TESTE && env('AVISOS_TESTE_WHATSAPP').replace(/\D/g, '')) || EQUIPE_WHATSAPP
const ASAAS_FILE = `${DATA_DIR}/asaas.json`
interface CobrancaAsaas {
  chatId: string
  nome?: string
  valor: number
  produto?: string
  tipo: 'PIX' | 'CREDIT_CARD'
  estado: 'perguntada' | 'criando' | 'enviada' | 'paga' | 'nao'
  link?: string
  url?: string
  at: number
  pagoEm?: number
  teste?: boolean
  // Número da equipe que recebeu a pergunta (23/12: a troca de número deixava a
  // pergunta antiga sem resposta possível).
  para?: string
  // Mensagem do link ao cliente: a Meta aceita e só depois conta, pelo
  // webhook, se não entregou (31/12: erro 131047, cliente fora da janela de 24 h).
  wamidLink?: string
  equipe?: string
}
let asaas: { cobrancas: Record<string, CobrancaAsaas>; eventos: string[] } = { cobrancas: {}, eventos: [] }
try {
  if (existsSync(ASAAS_FILE)) asaas = { ...asaas, ...(JSON.parse(readFileSync(ASAAS_FILE, 'utf8')) as Partial<typeof asaas>) }
} catch (err) {
  console.error('asaas: não li o estado salvo:', err)
}
if (ASAAS_API_KEY) console.log(`asaas: ligado no ${ASAAS_TESTE ? 'sandbox (tudo vai para o número de teste)' : 'ambiente de produção'}${ASAAS_WEBHOOK_TOKEN ? '' : ' — sem ASAAS_WEBHOOK_TOKEN, o aviso de pago fica desligado'}`)
function salvarAsaas(): boolean {
  // 30 dias de cobranças bastam; o Asaas guarda o resto.
  const limite = Date.now() - 30 * 86400_000
  for (const [k, v] of Object.entries(asaas.cobrancas)) if (v.at < limite) delete asaas.cobrancas[k]
  asaas.eventos = asaas.eventos.slice(-500)
  try {
    writeFileSync(`${ASAAS_FILE}.tmp`, JSON.stringify(asaas))
    renameSync(`${ASAAS_FILE}.tmp`, ASAAS_FILE)
    return true
  } catch (err) {
    console.error('asaas: não salvei o estado:', err)
    return false
  }
}
async function asaasApi(metodo: 'GET' | 'POST' | 'PUT', caminho: string, corpo?: unknown): Promise<{ ok: boolean; status: number; data: unknown }> {
  try {
    const r = await fetch(`${baseAsaas(ASAAS_AMBIENTE)}${caminho}`, {
      method: metodo,
      headers: { access_token: ASAAS_API_KEY, 'Content-Type': 'application/json', 'User-Agent': 'quick-grafica-relay' },
      body: corpo === undefined ? undefined : JSON.stringify(corpo),
      signal: AbortSignal.timeout(15_000),
    })
    const data: unknown = await r.json().catch(() => null)
    return { ok: r.ok, status: r.status, data }
  } catch (err) {
    return { ok: false, status: 0, data: { erro: (err as Error).message } }
  }
}
function erroAsaas(data: unknown): string {
  const e = (data as { errors?: Array<{ description?: string }> } | null)?.errors?.[0]?.description
  return mascararDados(String(e ?? '')).slice(0, 160)
}
// O número de onde a Sophia fala com a equipe (o mesmo da pergunta de cobrança).
const deAsaas = (): string | undefined => [...NUMEROS_ATIVOS].find((n) => !NUMEROS_SEM_RESUMO.has(n))
const LINK_ASAAS = /^https:\/\/([a-z0-9-]+\.)*asaas\.com\/\S+$/

async function enviarPerguntaLink(ref: string, c: CobrancaAsaas): Promise<{ ok: boolean; motivo?: string }> {
  const de = deAsaas()
  if (!de || !NUMERO_ASAAS) return { ok: false, motivo: 'sem número' }
  const cliente = `${c.nome ?? 'sem nome'} (${telefoneLegivel(splitChat(c.chatId).to)})`
  const r = await enviarDirectSend(chatKey(NUMERO_ASAAS, de), textoPerguntaEquipe({ cliente, produto: c.produto, valor: brl(c.valor), tipo: c.tipo, teste: ASAAS_TESTE }), 'qg_confirma_link', `asaas ${ref} · pergunta do link`, false, [
    { id: `asl|sim|${ref}`, title: 'Pode mandar' },
    { id: `asl|nao|${ref}`, title: 'Não mandar' },
  ])
  if (r.ok) {
    c.para = NUMERO_ASAAS
    salvarAsaas()
  }
  return r
}
async function perguntarLinkAsaas(chatId: string, valor: number, produto: string | undefined, tipo: 'PIX' | 'CREDIT_CARD', pushName?: string, teste = false): Promise<boolean> {
  if (!ASAAS_API_KEY || !NUMERO_ASAAS || !deAsaas() || !(valor > 0)) return false
  const ref = randomBytes(5).toString('hex')
  const info = clientes[chatId]
  const nome = primeiroNome(info?.nomeDito ?? info?.nome ?? pushName) || undefined
  const c: CobrancaAsaas = { chatId, nome, valor: Math.round(valor * 100) / 100, produto, tipo, estado: 'perguntada', at: Date.now(), ...(teste ? { teste } : {}) }
  asaas.cobrancas[ref] = c
  if (!salvarAsaas()) return false
  const r = await enviarPerguntaLink(ref, c)
  console.log(`asaas: ${ref} — ${r.ok ? 'perguntei à equipe se mando o link' : `pergunta não foi (${r.motivo})`} (${brl(valor)}, chatId=${chatId})`)
  return r.ok
}
// 23/12: quando o número da equipe muda, as perguntas ainda sem resposta (das
// últimas 48 h) vão de novo para o número novo, uma vez só.
async function reenviarPerguntasAsaas(): Promise<void> {
  if (!ASAAS_API_KEY || !NUMERO_ASAAS) return
  for (const [ref, c] of Object.entries(asaas.cobrancas)) {
    if (c.estado !== 'perguntada' || c.teste || Date.now() - c.at > 48 * 3600_000 || c.para === NUMERO_ASAAS) continue
    const r = await enviarPerguntaLink(ref, c)
    console.log(`asaas: ${ref} — pergunta ${r.ok ? 'reenviada' : `não reenviada (${r.motivo})`} ao número da equipe atual (${brl(c.valor)})`)
  }
}
if (ASAAS_API_KEY) setTimeout(() => void reenviarPerguntasAsaas().catch((err) => console.error('asaas: reenvio falhou:', err)), 60_000)

async function responderLinkAsaas(resp: { sim: boolean; ref: string }, numero: string): Promise<void> {
  const destino = chatKey(NUMERO_ASAAS, numero)
  const c = asaas.cobrancas[resp.ref]
  if (!c || c.estado !== 'perguntada') {
    await sendText(destino, c ? 'Esse link já foi respondido. Nada novo foi enviado ao cliente.' : 'Não achei esse pedido de link. Nada foi enviado ao cliente.')
    return
  }
  if (!resp.sim) {
    c.estado = 'nao'
    salvarAsaas()
    console.log(`asaas: ${resp.ref} — equipe respondeu não mandar`)
    await sendText(destino, 'Certo, não mandei o link.')
    return
  }
  // Marcado antes: dois toques não viram dois links.
  c.estado = 'criando'
  if (!salvarAsaas()) return
  const r = await asaasApi('POST', '/paymentLinks', corpoLink({ ref: resp.ref, valor: c.valor, produto: c.produto, tipo: c.tipo }, Date.now()))
  const d = (r.data ?? {}) as { id?: unknown; url?: unknown }
  if (!r.ok || typeof d.id !== 'string' || typeof d.url !== 'string' || !LINK_ASAAS.test(d.url)) {
    c.estado = 'perguntada'
    salvarAsaas()
    console.error(`asaas: ${resp.ref} — link não criado (HTTP ${r.status}) ${erroAsaas(r.data)}`)
    await sendText(destino, `Não consegui criar o link no Asaas agora (erro ${r.status || 'de conexão'}). Nada foi enviado ao cliente. Pode tocar em Pode mandar de novo daqui a pouco.`)
    return
  }
  c.link = d.id
  c.url = d.url
  c.estado = 'enviada'
  salvarAsaas()
  console.log(`asaas: ${resp.ref} — link ${d.id} criado (${brl(c.valor)})`)
  const teste = ASAAS_TESTE || c.teste
  const env = await sendText(teste ? destino : c.chatId, textoLinkCliente({ nome: c.nome, valor: brl(c.valor), tipo: c.tipo, url: d.url, parcelas: parcelasMax(c.valor, c.tipo) }))
  if (!env.ok) {
    await sendText(destino, `Criei o link, mas não consegui mandar ao cliente pelo WhatsApp. Se quiser mandar à mão: ${d.url}`)
    return
  }
  c.wamidLink = (env.data as { messages?: Array<{ id: string }> } | null)?.messages?.[0]?.id
  c.equipe = destino
  salvarAsaas()
  await sendText(destino, teste ? 'Modo teste: o link do sandbox veio para cá, e o cliente não recebeu nada.' : 'Mandei o link de pagamento ao cliente. Se o WhatsApp não entregar, eu te aviso aqui com o link.')
}

// O WhatsApp aceitou o link e depois contou que não entregou: a equipe recebe o
// link para mandar à mão. Devolve true se a falha era de um link da Sophia.
async function linkAsaasNaoEntregue(wamid: string, codigo: number): Promise<boolean> {
  const ref = Object.keys(asaas.cobrancas).find((k) => asaas.cobrancas[k].wamidLink === wamid)
  if (!ref) return false
  const c = asaas.cobrancas[ref]
  c.wamidLink = undefined
  salvarAsaas()
  console.error(`asaas: ${ref} — o WhatsApp não entregou o link ao cliente (erro ${codigo})`)
  if (!c.equipe || !c.url) return true
  const motivo = codigo === 131047 ? 'O cliente não escreve há mais de 24 h, e o WhatsApp só deixa a Sophia escrever dentro desse prazo.' : `O WhatsApp recusou o envio (erro ${codigo}).`
  const quem = c.nome ? ` a ${c.nome}` : ''
  await sendText(c.equipe, `⚠️ O link de ${brl(c.valor)} não chegou${quem}. ${motivo}\n\nMande pelo app do WhatsApp, na conversa do cliente:\n${c.url}`)
  return true
}

async function asaasPago(ev: EventoAsaas): Promise<void> {
  const ref = Object.keys(asaas.cobrancas).find((k) => asaas.cobrancas[k].link === ev.link)
  if (!ref) {
    console.log(`asaas: ${ev.evento} de cobrança que não é da Sophia — ignorado`)
    return
  }
  const c = asaas.cobrancas[ref]
  if (c.estado === 'paga') return
  c.estado = 'paga'
  c.pagoEm = Date.now()
  salvarAsaas()
  const de = deAsaas()
  // No parcelado, cada parcela chega como um pagamento: o valor do evento é só
  // a parcela. O total do pedido é o que vale para o cliente e a equipe.
  const valor = brl(ev.valor !== undefined && ev.valor >= c.valor - 0.005 ? ev.valor : c.valor)
  const teste = ASAAS_TESTE || c.teste
  console.log(`asaas: ${ref} — pago (${valor}, ${ev.evento})`)
  const paraCliente = teste ? (de ? chatKey(NUMERO_ASAAS, de) : '') : c.chatId
  const r = paraCliente ? await sendText(paraCliente, textoPagoCliente({ nome: c.nome, valor })) : { ok: false }
  if (de && NUMERO_ASAAS) {
    const cliente = `${c.nome ?? 'sem nome'} (${telefoneLegivel(splitChat(c.chatId).to)})`
    await enviarDirectSend(
      chatKey(NUMERO_ASAAS, de),
      textoPagoEquipe({ cliente, produto: c.produto, valor, tipo: ev.tipo, teste: ASAAS_TESTE }) + (r.ok ? '' : '\n\nNão consegui avisar o cliente pelo WhatsApp.'),
      'qg_pagamento_confirmado',
      `asaas ${ref} · pago`,
      false,
    )
  }
  // Depois de pago, o link é desativado para ninguém pagar duas vezes. O
  // Asaas não deixa apagar link que já gerou cobrança (teste de 22/12).
  if (c.link) {
    const off = await asaasApi('PUT', `/paymentLinks/${encodeURIComponent(c.link)}`, { active: false })
    if (!off.ok) console.error(`asaas: ${ref} — não desativei o link (HTTP ${off.status}) ${erroAsaas(off.data)}`)
    else console.log(`asaas: ${ref} — link desativado depois do pagamento`)
  }
}
// Uma vez por pedido: retirada com 3 dias úteis, pagamento com 2. Pagamento só de
// pedido dos últimos 15 dias: cobrar pedido velho e abandonado incomoda à toa.
async function lembrarClientes(lista: PedidoSite[]): Promise<void> {
  if (!AVISOS_PEDIDO) return
  for (const p of lista) {
    const e = resumoPedidos.pedidos[p.id]
    if (!e || !e.visto || e.lembrado) continue
    const dias = diasUteis(e.desde, Date.now(), diaUtil)
    const retirada = e.grupo === 'pronto' && dias >= 3
    const pagamento = e.grupo === 'aprovacao' && dias >= 2 && Date.now() - p.data < 15 * 24 * 60 * 60 * 1000
    if (!retirada && !pagamento) continue
    e.lembrado = Date.now()
    if (!salvarResumo()) return
    if (retirada) await avisarPedido(p, 'lembrete')
    else await pedirCobranca(p)
  }
}
let resumindo = false
async function rotinaDaManha(): Promise<void> {
  const { dia, minutos } = partesBrasilia()
  const hora = diaUtil(new Date()) && minutos >= 8 * 60 + 30 && minutos < 12 * 60 && resumoPedidos.dia !== dia
  const previa = !resumoPedidos.previa || (AVISOS_PEDIDO === 'teste' && resumoPedidos.previaCobrancaPara !== NUMERO_CONFIRMA)
  if (!RESUMO_LIGADO || resumindo || !raizApiSite() || (!hora && !previa)) return
  resumindo = true
  try {
    const lista = await pedidosRecentes()
    anotarSituacoes(lista)
    // Marcado antes de enviar: um resumo por dia, mesmo se reiniciar no meio.
    const resumoAgora = hora || !resumoPedidos.previa
    const perguntar = AVISOS_PEDIDO === 'teste' && resumoPedidos.previaCobrancaPara !== NUMERO_CONFIRMA
    resumoPedidos.previa = true
    if (perguntar) resumoPedidos.previaCobrancaPara = NUMERO_CONFIRMA
    if (hora) resumoPedidos.dia = dia
    if (!salvarResumo()) return
    if (resumoAgora) await enviarResumo()
    // Uma pergunta de exemplo, para a equipe testar os botões (só no modo teste).
    const exemplo = perguntar ? lista.find((p) => resumoPedidos.pedidos[p.id]?.grupo === 'aprovacao' && !['sim', 'nao'].includes(resumoPedidos.pedidos[p.id].cobranca ?? '')) : undefined
    if (exemplo) await pedirCobranca(exemplo)
    if (hora) await lembrarClientes(lista)
  } catch (err) {
    console.error('resumo: falhou:', (err as Error).message)
  } finally {
    resumindo = false
  }
}

// ── "Meu pedido está pronto?" (22/12) ──────────────────────────────────────
// Só responde sobre pedido cujo cadastro tem este mesmo WhatsApp (DDD e
// número). Qualquer outro caso vai para a equipe, sem dizer se o número existe.
async function pedidoDoCliente(p: PedidoSite, chatId: string): Promise<boolean> {
  if (CONSULTA_PEDIDOS === 'teste' && testadorDePedidos(chatId)) return true
  const c = await clienteDoSite(p.cliente)
  return !!c?.telefones.some((t) => mesmoNumeroBR(t, splitChat(chatId).to))
}
let recentesGuardados: { at: number; lista: PedidoSite[] } | undefined
// A API não busca por telefone: lê o cadastro dos clientes dos 150 pedidos mais
// novos (guardado por um dia) e fica com os deste WhatsApp.
async function pedidosDesteWhatsApp(chatId: string): Promise<PedidoSite[]> {
  if (!recentesGuardados || Date.now() - recentesGuardados.at > 2 * 60 * 1000) recentesGuardados = { at: Date.now(), lista: await pedidosRecentes() }
  const { lista } = recentesGuardados
  const ids = [...new Set(lista.map((p) => p.cliente))]
  const meus = new Set<string>()
  const { to } = splitChat(chatId)
  const fila = [...ids]
  await Promise.all(
    Array.from({ length: 6 }, async () => {
      for (let id = fila.shift(); id !== undefined; id = fila.shift()) {
        const c = await clienteDoSite(id)
        if (c?.telefones.some((t) => mesmoNumeroBR(t, to))) meus.add(id)
      }
    }),
  )
  const deles = lista.filter((p) => meus.has(p.cliente))
  const abertos = deles.filter((p) => !['finalizado', 'cancelado'].includes(fasePedido(p)))
  return abertos.length ? abertos.slice(0, 3) : deles.slice(0, 1)
}
async function pedidoPeloNumero(num: string, chatId: string): Promise<PedidoSite | null> {
  const p = await pedidoPorNumero(num)
  if (p && (await pedidoDoCliente(p, chatId))) return p
  // O painel mostra dois números, "N° 22724" (item) e "Pedido: #14557".
  const r = await getApiSite(`/pedidos/item/${num}`)
  const regs = (r.data as { registros?: Array<{ pedido?: unknown }> } | null)?.registros
  const doItem = r.status === 200 && Array.isArray(regs) ? String(regs[0]?.pedido ?? '') : ''
  if (!/^\d+$/.test(doItem) || doItem === num) return null
  const q = await pedidoPorNumero(doItem)
  return q && (await pedidoDoCliente(q, chatId)) ? q : null
}
function textoSituacao(p: PedidoSite): string {
  const fase = fasePedido(p)
  const linhas = [`📦 *Pedido nº ${p.id}*`, resumoSituacao(p.codigos.filter((c) => p.codigos.length === 1 || !SIT_CANCELADO.has(c) || fase === 'cancelado').map(nomeSituacao))]
  const por = nomeEntrega(p.freteTipo)
  if (fase === 'pronto')
    linhas.push(emRecesso() ? `Estamos em recesso: a retirada volta ${proximaAbertura()}.` : 'Já pode retirar, de segunda a sexta, das 8h30 às 18h30.')
  else if (fase === 'transporte') linhas.push(`Saiu para entrega${por ? ` por ${por}` : ''}.`)
  else if (fase === 'andamento' && emRecesso()) linhas.push(`Estamos em recesso: a produção volta ${proximaAbertura().replace(/ às .*/, '')}.`)
  const rastreio = linhaRastreio(fase, p.freteTipo, p.rastreio)
  if (rastreio) linhas.push(rastreio)
  return linhas.join('\n')
}
async function responderSituacao(chatId: string, texto: string, replyTo?: string): Promise<boolean> {
  const quem = `#${codigoDaConversa(chatId)}`
  try {
    if (!raizApiSite()) return false
    const num = texto.match(/\b(\d{3,8})\b/)?.[1]
    const achados = num ? [await pedidoPeloNumero(num, chatId)].filter((p): p is PedidoSite => !!p) : await pedidosDesteWhatsApp(chatId)
    // Situação que ainda não tem nome aqui: quem responde é a equipe.
    const prontos = achados.filter((p) => p.codigos.length && p.codigos.every((c) => c in SITUACOES_PEDIDO))
    if (!prontos.length) {
      console.log(`pedidos: ${quem} perguntou${num ? ` do nº ${num}` : ''} — ${achados.length ? 'situação sem nome cadastrado' : 'nenhum pedido deste WhatsApp'}`)
      return false
    }
    const nome = nomeDoCliente(chatId)
    const r = await sendButtons(
      chatId,
      `Achei${nome ? `, ${nome}` : ''}! 🙂\n\n${prontos.map(textoSituacao).join('\n\n')}`,
      [{ id: 'wiz|human', title: 'Falar com atendente' }],
      replyTo,
    )
    console.log(`pedidos: ${quem} perguntou — respondido com ${prontos.map((p) => `nº ${p.id}`).join(', ')}`)
    return r.ok
  } catch (err) {
    console.error(`pedidos: consulta de ${quem} falhou:`, (err as Error).message)
    return false
  }
}

// O aviso de um pedido real, só para a equipe, sem esperar mudar de situação.
// Pela página /direct-send?pedido=<nº> ou, uma vez, por SONDA_PEDIDO no Railway.
async function testarAvisoDoPedido(num: string): Promise<string> {
  if (AVISOS_PEDIDO !== 'teste') return 'só funciona com AVISOS_PEDIDO=teste'
  const p = await pedidoPorNumero(num)
  if (!p) return `pedido nº ${num} não achado no site`
  const fase = fasePedido(p)
  const onde = `pedido nº ${num}: ${p.codigos.length} item(ns), ${p.codigos.map(nomeSituacao).join(' / ')}`
  console.log(`pedidos: ${onde}`)
  if (fase !== 'pronto' && fase !== 'transporte') return `${onde} — ainda não geraria aviso (todos os itens precisam estar prontos ou em transporte)`
  return (await avisarPedido(p, fase)) ? `${onde} — aviso enviado à equipe` : `${onde} — envio por ${p.freteTipo || '?'}: quem avisa é a Frenet`
}

// Sonda de 14/12: para cada código de situação que aparece nos pedidos mais
// novos, um pedido de exemplo, para o usuário conferir no painel qual nome
// cada código tem. Só número do pedido e código vão para o log.
async function sondarCodigosSituacao(paginas = 8): Promise<void> {
  if (!raizApiSite()) return
  try {
    const primeira = await getApiSite('/pedidos?pagina=1')
    if (primeira.status !== 200) throw new Error(`HTTP ${primeira.status}`)
    const d = (primeira.data ?? {}) as { paginacao?: { total_paginas?: unknown } }
    const total = Number(d.paginacao?.total_paginas) || 1
    const porCodigo = new Map<string, { exemplos: number[]; itens: number }>()
    let lidos = 0
    for (let pg = total; pg > Math.max(1, total - paginas); pg--) {
      const r = await getApiSite(`/pedidos?pagina=${pg}`)
      const dd = (r.data ?? {}) as { registros?: unknown[] }
      for (const reg of Array.isArray(dd.registros) ? dd.registros : []) {
        const p = lerPedidoSite(reg)
        if (!p) continue
        lidos++
        for (const c of p.codigos) {
          const e = porCodigo.get(c) ?? { exemplos: [], itens: 0 }
          e.itens++
          const id = Number(p.id)
          if (!e.exemplos.includes(id)) e.exemplos.push(id)
          porCodigo.set(c, e)
        }
      }
    }
    const linhas = [...porCodigo.entries()]
      .sort((a, b) => Number(a[0]) - Number(b[0]))
      .map(([c, e]) => {
        const ex = e.exemplos.sort((x, y) => y - x).slice(0, 3).join(', ')
        return `código ${c}${SITUACOES_PEDIDO[c] ? ` (${SITUACOES_PEDIDO[c]})` : ''} → pedidos nº ${ex} · ${e.itens} item(ns)`
      })
    console.log(`situações: ${lidos} pedidos lidos nas ${Math.min(paginas, total)} últimas páginas`)
    for (const l of linhas) console.log(`situações: ${l}`)
  } catch (err) {
    console.error('situações: não consegui ler os pedidos:', (err as Error).message)
  }
}

// 14/12: as mensagens pararam de chegar sem nenhum erro no app da Meta.
// Esta checagem descobre a conta do WhatsApp pelo próprio token, vê se o app
// continua inscrito nela e reinscreve se tiver caído. Também registra a
// situação do número principal. Roda ao iniciar e a cada 30 minutos.
async function graphGet(path: string): Promise<{ status: number; data: any }> {
  const sep = path.includes('?') ? '&' : '?'
  const res = await fetch(`${GRAPH}/${path}${sep}appsecret_proof=${appsecretProof(ACCESS_TOKEN)}`, {
    headers: { Authorization: `Bearer ${ACCESS_TOKEN}` },
    signal: AbortSignal.timeout(WA_TIMEOUT_MS),
  })
  let data: any = null
  try {
    data = await res.json()
  } catch {}
  return { status: res.status, data }
}

async function carregarNumerosProprios(): Promise<void> {
  for (const id of new Set([PHONE_NUMBER_ID, ...NUMEROS_ATIVOS, ...NUMEROS_SOMBRA, ...NUMEROS_SEM_RESUMO])) {
    if (!id) continue
    try {
      const r = await graphGet(`${id}?fields=display_phone_number`)
      const tel = String(r.data?.display_phone_number ?? '').replace(/\D/g, '')
      if (tel) numerosProprios.add(tel)
      else console.log(`números: não consegui ler o telefone de ${id} (${r.status})`)
    } catch (err) {
      console.error(`números: telefone de ${id}:`, (err as Error).message)
    }
  }
  console.log(`números: telefones da Sophia (mensagem deles é ignorada): ${[...numerosProprios].map(telefoneLegivel).join(', ') || 'nenhum'}`)
}

async function checarLigacaoMeta(): Promise<void> {
  try {
    const dbg = await graphGet(`debug_token?input_token=${encodeURIComponent(ACCESS_TOKEN)}`)
    const appId = String(dbg.data?.data?.app_id ?? '')
    const valido = dbg.data?.data?.is_valid
    const wabas = new Set<string>()
    for (const sc of dbg.data?.data?.granular_scopes ?? []) {
      if (String(sc?.scope ?? '').startsWith('whatsapp_business'))
        for (const id of sc?.target_ids ?? []) wabas.add(String(id))
    }
    if (WABA_ID) wabas.add(WABA_ID)
    for (const w of wabaPorNumero.values()) if (w) wabas.add(String(w))
    // Conta onde a ficha foi criada em 14/12 (vista nos registros).
    wabas.add('26191312660455761')
    // 21/12: conta do WhatsApp do 0011 (+55 31 7555-0011), dada pelo dono.
    // Aqui o QuickBot é inscrito nela, e as mensagens do 0011 passam a chegar.
    wabas.add('1367369301631433')
    // Contas da empresa dona do app, quando o token tem acesso a ela.
    const empresa = String(dbg.data?.data?.profile_id ?? '') || '224832968297436'
    for (const ed of ['owned_whatsapp_business_accounts', 'client_whatsapp_business_accounts']) {
      const r = await graphGet(`${empresa}/${ed}?fields=id&limit=25`)
      for (const w of r.data?.data ?? []) if (w?.id) wabas.add(String(w.id))
      if (r.status !== 200) console.log(`meta: ${ed} → ${r.status} ${r.data?.error?.message ?? ''}`)
    }
    console.log(`meta: token ${valido === false ? 'INVÁLIDO' : 'válido'} · app ${appId || '?'} · contas do WhatsApp: ${[...wabas].join(', ') || 'nenhuma'}`)
    if (!WABA_ID && wabas.size === 1) WABA_ID = [...wabas][0]
    for (const waba of wabas) {
      if (FICHA_ARTE_ATIVA) await garantirFichaArte(waba)
      void statusModeloAviso(waba, false, MODELO_AVISO_CADASTRO).then((r) =>
        console.log(`aviso-cadastro: modelo "${MODELO_AVISO_CADASTRO.nome}" na conta ${waba} — ${r.status}${r.motivo ? ` (${r.motivo})` : ''}`),
      )
      const r = await wabaSubscribedApps(waba, 'GET')
      const apps: any[] = (r.data as any)?.data ?? []
      const ids = apps.map((a) => String(a?.whatsapp_business_api_data?.id ?? a?.id ?? ''))
      const nomes = apps.map((a) => {
        const nome = String(a?.whatsapp_business_api_data?.name ?? a?.name ?? '?')
        const ov = a?.override_callback_uri ? ` → desvio para ${new URL(String(a.override_callback_uri)).host}` : ''
        return nome + ov
      })
      console.log(`meta: conta ${waba} · apps inscritos (${r.status}): ${nomes.join(', ') || 'nenhum'}`)
      const tel = await graphGet(`${waba}/phone_numbers?fields=id,status,webhook_configuration`)
      const nums = (tel.data?.data ?? []).map((n: any) => {
        if (n?.id) wabaPorNumero.set(String(n.id), waba)
        const wc = n.webhook_configuration ?? {}
        const destino = (u?: string) => { try { return u ? new URL(u).host : '' } catch { return '?' } }
        const hooks = Object.entries(wc).map(([k, v]) => `${k}=${destino(String(v))}`).join(' ')
        return `${n.id}${n.id === PHONE_NUMBER_ID ? ' (principal)' : ''} ${n.status ?? ''}${hooks ? ` [webhook ${hooks}]` : ''}`
      })
      console.log(`meta: conta ${waba} · números: ${nums.join(' · ') || `nenhum (${tel.status})`}`)
      if (r.status === 200 && appId && !ids.includes(appId)) {
        const sub = await wabaSubscribedApps(waba, 'POST')
        console.log(`meta: conta ${waba} · app não estava inscrito, reinscrevendo → ${sub.status} ${JSON.stringify(sub.data)}`)
      }
    }
    const num = await graphGet(`${PHONE_NUMBER_ID}?fields=status,quality_rating,name_status,code_verification_status,platform_type`)
    console.log(`meta: número principal (${num.status}) → ${JSON.stringify(num.data)}`)
  } catch (err) {
    console.error('meta: não consegui checar a ligação:', (err as Error).message)
  }
}

serve({ fetch: app.fetch, port: PORT }, (info) => {
  console.log(`whatsapp relay listening on :${info.port}`)
  if (EQUIPE_WHATSAPP && WABA_ID) void statusModeloAviso(WABA_ID)
  if (WABA_ID) void garantirFichaCadastro(WABA_ID)
  void checarLigacaoMeta()
  void carregarNumerosProprios()
  setInterval(() => void checarLigacaoMeta(), 30 * 60 * 1000)
  setTimeout(() => void testarUberNoInicio(), 20 * 1000)
  // Load the live catalog after the port is open, so a slow or failing API
  // never delays or blocks startup — the static snapshot answers until it
  // lands, and keeps answering if it never does.
  void refreshCatalogFromApi()
  setInterval(() => void refreshCatalogFromApi(), CATALOG_REFRESH_MS)
  setTimeout(() => void testarDirectSendUmaVez().catch((err) => console.error('direct-send: teste:', err)), 45 * 1000)
  const pedidoTeste = env('SONDA_PEDIDO').match(/\d+/)?.[0]
  if (pedidoTeste && directSend.pedidoTestado !== pedidoTeste) {
    directSend.pedidoTestado = pedidoTeste
    if (salvarDirectSend())
      setTimeout(() => void testarAvisoDoPedido(pedidoTeste).then((t) => console.log(`pedidos: teste → ${t}`)).catch((err) => console.error('pedidos: teste:', err)), 50 * 1000)
  }
  setTimeout(() => void rotinaDaManha(), 90 * 1000)
  setInterval(() => void rotinaDaManha(), 10 * 60 * 1000)
  if (AVISOS_PEDIDO) {
    // No teste só a equipe recebe: confere a cada 5 min, a qualquer hora, até
    // no recesso. Para cliente, de hora em hora e só no horário comercial.
    const teste = AVISOS_PEDIDO === 'teste'
    const ver = () => { if (teste || horaDeVerificarPedidos()) void verificarPedidos() }
    setTimeout(ver, 60 * 1000)
    setInterval(ver, (teste ? 5 : 60) * 60 * 1000)
  }
  setInterval(() => void verificarRetomadas().catch((err) => console.error('retomada:', err)), 10 * 60 * 1000)
  setInterval(() => {
    try {
      verificarAvisosEmEspera()
    } catch (err) {
      console.error('aviso-equipe: espera:', err)
    }
    void verificarLembreteRapido().catch((err) => console.error('lembrete-rapido:', err))
  }, 60 * 1000)
})
