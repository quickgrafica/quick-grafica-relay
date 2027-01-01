import { test } from 'node:test'
import assert from 'node:assert/strict'
import { baseAsaas, corpoLink, ehPago, parcelasMax, textoLinkCliente, lerAmbiente, lerEvento, lerRespostaLink, tipoCobranca, tokenConfere } from './asaas.js'

test('sandbox é o padrão; produção só escrita', () => {
  assert.equal(lerAmbiente(''), 'sandbox')
  assert.equal(lerAmbiente('prod'), 'sandbox')
  assert.equal(lerAmbiente(' Producao '), 'producao')
  assert.equal(baseAsaas('sandbox'), 'https://api-sandbox.asaas.com/v3')
  assert.equal(baseAsaas('producao'), 'https://api.asaas.com/v3')
})

test('forma de pagamento escolhida vira tipo do Asaas', () => {
  assert.equal(tipoCobranca('pix'), 'PIX')
  assert.equal(tipoCobranca('pix com 4% de desconto (total R$ 95,00)'), 'PIX')
  assert.equal(tipoCobranca('cartão'), 'CREDIT_CARD')
  assert.equal(tipoCobranca('pelo site'), null)
  assert.equal(tipoCobranca('boleto'), null)
  assert.equal(tipoCobranca(undefined), null)
})

test('corpo do link: 7 dias, sem aviso do Asaas, cartão parcelado', () => {
  const agora = Date.UTC(2026, 11, 22, 2, 0) // 21/12 23h em Brasília
  const b = corpoLink({ ref: 'abc123def0', valor: 198.005, produto: '1000 cartões', tipo: 'CREDIT_CARD' }, agora)
  assert.equal(b.chargeType, 'INSTALLMENT')
  assert.equal(b.billingType, 'CREDIT_CARD')
  assert.equal(b.maxInstallmentCount, 3)
  assert.equal(b.value, 198.01)
  assert.equal(b.endDate, '2026-12-28')
  assert.equal(b.notificationEnabled, false)
  assert.equal(b.dueDateLimitDays, 3)
  assert.equal(b.externalReference, 'abc123def0')
  const pix = corpoLink({ ref: 'abc123def0', valor: 10, tipo: 'PIX' }, agora)
  assert.equal('maxInstallmentCount' in pix, false)
  assert.equal(pix.chargeType, 'DETACHED')
  const mil = corpoLink({ ref: 'abc123def0', valor: 1000, tipo: 'CREDIT_CARD' }, agora)
  assert.equal(mil.maxInstallmentCount, 6)
  assert.equal(mil.chargeType, 'INSTALLMENT')
  const pequeno = corpoLink({ ref: 'abc123def0', valor: 9.9, tipo: 'CREDIT_CARD' }, agora)
  assert.equal(pequeno.maxInstallmentCount, 1)
  assert.equal(pequeno.chargeType, 'DETACHED')
})

test('parcelas do cartão pelas faixas do dono', () => {
  assert.equal(parcelasMax(999.99, 'CREDIT_CARD'), 3)
  assert.equal(parcelasMax(1000, 'CREDIT_CARD'), 6)
  assert.equal(parcelasMax(12, 'CREDIT_CARD'), 2)
  assert.equal(parcelasMax(5000, 'PIX'), 1)
  assert.match(textoLinkCliente({ nome: 'Ana', valor: 'R$ 221,00', tipo: 'CREDIT_CARD', url: 'https://x', parcelas: 3 }), /cartão, em até 3x sem juros/)
  assert.match(textoLinkCliente({ valor: 'R$ 221,00', tipo: 'PIX', url: 'https://x', parcelas: 1 }), /\(Pix\)/)
})

test('evento do webhook', () => {
  const ev = lerEvento({ id: 'evt_1', event: 'PAYMENT_CONFIRMED', payment: { id: 'pay_1', paymentLink: 'lnk_1', value: 50, billingType: 'PIX' } })
  assert.deepEqual(ev, { id: 'evt_1', evento: 'PAYMENT_CONFIRMED', link: 'lnk_1', pagamento: 'pay_1', valor: 50, tipo: 'PIX' })
  assert.equal(lerEvento({ event: 'PAYMENT_CONFIRMED' }), null)
  assert.equal(lerEvento(null), null)
  assert.equal(lerEvento({ id: 'e', event: 'PAYMENT_CREATED', payment: {} })?.link, undefined)
  assert.ok(ehPago('PAYMENT_CONFIRMED'))
  assert.ok(ehPago('PAYMENT_RECEIVED'))
  assert.ok(!ehPago('PAYMENT_CREATED'))
  assert.ok(!ehPago('PAYMENT_OVERDUE'))
})

test('token do webhook', () => {
  assert.ok(tokenConfere('segredo-123', 'segredo-123'))
  assert.ok(!tokenConfere('segredo-124', 'segredo-123'))
  assert.ok(!tokenConfere(undefined, 'segredo-123'))
  assert.ok(!tokenConfere('', ''))
})

test('resposta da equipe só pelo botão', () => {
  assert.deepEqual(lerRespostaLink('asl|sim|abc123def0'), { sim: true, ref: 'abc123def0' })
  assert.deepEqual(lerRespostaLink('asl|nao|abc123def0'), { sim: false, ref: 'abc123def0' })
  assert.equal(lerRespostaLink('pode mandar'), null)
  assert.equal(lerRespostaLink('cob|sim|14599'), null)
})
