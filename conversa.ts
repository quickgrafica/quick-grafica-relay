// Regras puras da conversa, separadas do relay.ts pra poderem ter teste.

// Depois desse silêncio, a próxima mensagem começa uma conversa nova.
export const NOVA_CONVERSA_GAP_MS = 6 * 60 * 60 * 1000

// Índice em `entries` (as mensagens antes da atual, em ordem de tempo) onde
// começa a conversa atual. Devolve entries.length quando a conversa atual
// começa agora, isto é, quando o silêncio até `agora` (o momento da mensagem
// que está sendo respondida) passou do limite.
export function inicioNasEntradas(entries: ReadonlyArray<{ timestamp: number }>, agora: number, gapMs = NOVA_CONVERSA_GAP_MS): number {
  if (!entries.length) return 0
  if (agora - entries[entries.length - 1].timestamp > gapMs) return entries.length
  for (let i = entries.length - 1; i > 0; i--) {
    if (entries[i].timestamp - entries[i - 1].timestamp > gapMs) return i
  }
  return 0
}

// Uma linha de entrega: retirada, taxa, frete, motoboy, Correios.
export const LINHA_ENTREGA = /retir|shopping|oiapoque|taxa|frete|entrega|motoboy|uber|correios|sedex|\bpac\b|jadlog|total express|envio/i

// "1.196,00" → 1196
function valorBr(s: string | undefined): number | undefined {
  if (!s) return undefined
  const v = Number(s.replace(/\./g, '').replace(',', '.'))
  return Number.isFinite(v) && v > 0 ? v : undefined
}

// O valor do pedido a partir das últimas saídas (mais recente primeiro):
// primeiro o "Total: R$" do resumo (de quem for); sem resumo, o último valor
// numa linha que não é de entrega, só nas falas da Sophia (sem `origem`).
export function valorDasSaidas(saidas: ReadonlyArray<{ text: string; origem?: string }>): number | undefined {
  for (const e of saidas) {
    const total = valorBr(e.text.match(/total:?\s*\*?\s*R\$\s*([\d.]+,\d{2})/i)?.[1])
    if (total) return total
  }
  for (const e of saidas) {
    if (e.origem) continue
    const linhas = e.text.split(/\n|⏎|(?<=[.!?])\s+/).filter((l) => /R\$\s*\d/.test(l) && !LINHA_ENTREGA.test(l))
    const valores = linhas.flatMap((l) => [...l.matchAll(/R\$\s*([\d.]+,\d{2})/g)].map((m) => m[1]))
    const valor = valorBr(valores[valores.length - 1])
    if (valor) return valor
  }
  return undefined
}
