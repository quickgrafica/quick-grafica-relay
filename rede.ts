// Falhas de rede em que o pedido nunca chegou à Meta, então mandar de novo não
// duplica a mensagem para o cliente.
//
// 22/12 12h43: quatro respostas para o mesmo cliente se perderam com
// "fetch failed" / AggregateError [ETIMEDOUT] dentro de internalConnectMultiple,
// ou seja, a conexão TCP nem abriu. A segunda tentativa (a4f1792) só cobria
// ECONNRESET e parecidos, e deixava esse caso de fora.
//
// O tempo esgotado do nosso AbortSignal (TimeoutError/AbortError) continua sem
// repetir: aí a Meta pode já ter recebido e o cliente veria a mensagem em dobro.

const CODIGOS_SEM_ENVIO = /^(ECONNRESET|ECONNREFUSED|EPIPE|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|UND_ERR_SOCKET|UND_ERR_CONNECT|UND_ERR_CONNECT_TIMEOUT)$/

export function redeCaiuAntesDeEnviar(err: unknown): boolean {
  const e = err as { name?: string; cause?: { name?: string; code?: string; syscall?: string; errors?: unknown[] } } | null
  const nome = e?.name ?? ''
  if (nome === 'TimeoutError' || nome === 'AbortError') return false
  const causa = e?.cause
  const codigo = String(causa?.code ?? '')
  if (CODIGOS_SEM_ENVIO.test(codigo)) return true
  // ETIMEDOUT só quando é a conexão que não abriu: o Node junta as tentativas de
  // IPv4/IPv6 num AggregateError, ou marca syscall "connect".
  if (codigo === 'ETIMEDOUT') {
    return causa?.name === 'AggregateError' || Array.isArray(causa?.errors) || causa?.syscall === 'connect'
  }
  return false
}
