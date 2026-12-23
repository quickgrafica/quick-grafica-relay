import { test } from 'node:test'
import assert from 'node:assert/strict'
import { redeCaiuAntesDeEnviar } from './rede.js'

function falha(causa: unknown, nome = 'TypeError'): Error {
  const e = new TypeError('fetch failed', { cause: causa })
  e.name = nome
  return e
}

test('rede: conexão que não abriu (ETIMEDOUT do connect, como em 22/12) repete', () => {
  const agg = new AggregateError([new Error('a'), new Error('b')], '')
  ;(agg as unknown as { code: string }).code = 'ETIMEDOUT'
  assert.equal(redeCaiuAntesDeEnviar(falha(agg)), true)
  assert.equal(redeCaiuAntesDeEnviar(falha({ code: 'ETIMEDOUT', syscall: 'connect' })), true)
  assert.equal(redeCaiuAntesDeEnviar(falha({ code: 'UND_ERR_CONNECT_TIMEOUT' })), true)
})

test('rede: ECONNRESET e parecidos continuam repetindo', () => {
  for (const code of ['ECONNRESET', 'ECONNREFUSED', 'EPIPE', 'ENOTFOUND', 'EAI_AGAIN', 'UND_ERR_SOCKET']) {
    assert.equal(redeCaiuAntesDeEnviar(falha({ code })), true, code)
  }
})

test('rede: tempo esgotado e ETIMEDOUT na leitura não repetem (risco de mensagem em dobro)', () => {
  assert.equal(redeCaiuAntesDeEnviar(falha(undefined, 'TimeoutError')), false)
  assert.equal(redeCaiuAntesDeEnviar(falha(undefined, 'AbortError')), false)
  assert.equal(redeCaiuAntesDeEnviar(falha({ code: 'ETIMEDOUT', syscall: 'read' })), false)
  assert.equal(redeCaiuAntesDeEnviar(falha({ code: 'UND_ERR_HEADERS_TIMEOUT' })), false)
  assert.equal(redeCaiuAntesDeEnviar(new Error('x')), false)
  assert.equal(redeCaiuAntesDeEnviar(null), false)
})
