import { test } from 'node:test'
import assert from 'node:assert/strict'
import { avisosJaPassados, lerRespostaCobranca, textoPagamento, grupoDoPedido, textoResumo, textoLembrete, diasUteis, codigoCorreios, linhaRastreio, sophiaAvisa, mesmoNumeroBR, perguntaDeSituacao, resumoSituacao, nomeEntrega, corpoDirectSend, textoAvisoPedido, telefoneBR, falhasDeEnvio, lerRestricao, bloqueioPorErro } from './direct-send.js'

const AGORA = Date.UTC(2027, 0, 4, 12)
const DIA = 86_400_000

test('corpo: categoria utility e nome do modelo', () => {
  assert.deepEqual(corpoDirectSend('5531999990000', ' Oi ', 'qg_pedido_retirada'), {
    messaging_product: 'whatsapp', recipient_type: 'individual', to: '5531999990000', type: 'text',
    text: { body: 'Oi' }, category: 'utility', direct_send_config: { template_name: 'qg_pedido_retirada' },
  })
  assert.equal('direct_send_config' in corpoDirectSend('5531999990000', 'Oi'), false)
})
test('corpo: recusa vazio, mais de 1024 e nome inválido', () => {
  assert.throws(() => corpoDirectSend('55', '  '))
  assert.throws(() => corpoDirectSend('55', 'a'.repeat(1025)))
  assert.throws(() => corpoDirectSend('55', 'oi', 'Nome-Errado'))
})
test('texto: completo usa o modelo com nome; incompleto não', () => {
  const r = textoAvisoPedido('pronto', '7192', 'MARIA da Silva')
  assert.match(r.texto, /^Oi, Maria! Seu pedido nº 7192 já está disponível para retirada/)
  assert.equal(r.modelo, 'qg_pedido_retirada')
  const semNome = textoAvisoPedido('pronto', '7192')
  assert.match(semNome.texto, /^Oi! Seu pedido/)
  assert.equal(semNome.modelo, undefined)
  const e = textoAvisoPedido('transporte', '7178', 'Ana', 'Correios - PAC')
  assert.match(e.texto, /saiu para entrega por Correios \(PAC\)\./)
  assert.equal(e.modelo, 'qg_pedido_entrega')
  const semFrete = textoAvisoPedido('transporte', '7178', 'Ana', ' ')
  assert.match(semFrete.texto, /saiu para entrega\. /)
  assert.equal(semFrete.modelo, undefined)
})
test('telefone: formatos do cadastro', () => {
  assert.equal(telefoneBR('(31) 99999-0000'), '5531999990000')
  assert.equal(telefoneBR('031 99999-0000'), '5531999990000')
  assert.equal(telefoneBR('5531999990000'), '5531999990000')
  assert.equal(telefoneBR('553199990000'), '553199990000')
  assert.equal(telefoneBR('55 99999-0000'), '5555999990000') // DDD 55 (RS), não o código do país
  assert.equal(telefoneBR('(31) 3333-0000'), null) // fixo
  assert.equal(telefoneBR('99999-0000'), null)
})
test('falhas: só status failed', () => {
  assert.deepEqual(falhasDeEnvio({ statuses: [
    { id: 'a', status: 'delivered' },
    { id: 'b', status: 'failed', errors: [{ code: 135000, title: 'x' }] },
    { id: 'c', status: 'failed' },
  ] }), [{ wamid: 'b', codigo: 135000, motivo: 'x' }, { wamid: 'c', codigo: 0, motivo: 'sem detalhe' }])
  assert.deepEqual(falhasDeEnvio({}), [])
})
test('restrição: com data, sem data, permanente, aviso e liberação', () => {
  const v = (tipo: string, expiration?: unknown) => ({ event: 'ACCOUNT_RESTRICTION', violation_info: { violation_type: tipo },
    ...(expiration !== undefined ? { restriction_info: [{ restriction_type: 'RESTRICTED_DIRECT_SEND_UTILITY_TEMPLATES', expiration }] } : {}) })
  const p = 'DIRECT_SEND_UTILITY_CATEGORY_ABUSE_'
  assert.equal(lerRestricao(v(p + 'RATE_LIMIT', (AGORA + DIA) / 1000), AGORA)?.ate, AGORA + DIA)
  assert.equal(lerRestricao(v(p + 'STRIKE_1', 'nada'), AGORA)?.ate, AGORA + 7 * DIA)
  assert.equal(lerRestricao(v(p + 'STRIKE_2', String(AGORA + 30 * DIA)), AGORA)?.ate, AGORA + 30 * DIA)
  assert.equal(lerRestricao(v(p + 'OFFBOARD', 0), AGORA)?.ate, Number.MAX_SAFE_INTEGER)
  assert.deepEqual(lerRestricao(v(p + 'WARN'), AGORA), { tipo: 'aviso', motivo: p + 'WARN' })
  assert.equal(lerRestricao(v(p + 'UNBAN'), AGORA)?.tipo, 'liberado')
  assert.equal(lerRestricao(v(p + 'RATE_LIMIT_RECOVERY'), AGORA)?.tipo, 'liberado')
  assert.equal(lerRestricao({ event: 'VERIFIED_ACCOUNT' }, AGORA), null)
})
test('erro de envio: quais param a conta', () => {
  assert.equal(bloqueioPorErro(139200, '', AGORA), AGORA + DIA)
  assert.equal(bloqueioPorErro(131064, '', AGORA), AGORA + DIA)
  assert.equal(bloqueioPorErro(100, "requires Direct Send, which isn't enabled for this account", AGORA), AGORA + DIA)
  assert.equal(bloqueioPorErro(100, 'outro parâmetro', AGORA), undefined)
  assert.equal(bloqueioPorErro(132015, '', AGORA), undefined)
})
test('ponto de partida: pedido em produção ainda será avisado', () => {
  assert.deepEqual(avisosJaPassados('andamento'), {})
  assert.deepEqual(avisosJaPassados('pronto'), { pronto: 1 })
  assert.deepEqual(avisosJaPassados('transporte'), { pronto: 1, transporte: 1 })
  assert.deepEqual(avisosJaPassados('finalizado'), { pronto: 1, transporte: 1 })
})
test('entrega: nome que o cliente entende, ou nenhum', () => {
  assert.equal(nomeEntrega('Correios - SEDEX'), 'Correios (SEDEX)')
  assert.equal(nomeEntrega('Correios - PAC'), 'Correios (PAC)')
  assert.equal(nomeEntrega('Loggi - Loggi'), 'Loggi')
  assert.equal(nomeEntrega('J&T Express - J&T Standard'), 'J&T Express')
  assert.equal(nomeEntrega('Jadlog - Jadlog Package'), 'Jadlog')
  assert.equal(nomeEntrega('Motoboy'), 'motoboy')
  for (const x of ['Frete Grátis', 'Frete Personalizado', 'Retirada - Escritório', 'Shopping Oiapoque BH', '', undefined]) assert.equal(nomeEntrega(x), '')
  assert.match(textoAvisoPedido('transporte', '1', 'Ana', 'Frete Grátis').texto, /saiu para entrega\. /)
})
test('rastreio no aviso de entrega', () => {
  const a = textoAvisoPedido('transporte', '7178', 'Ana', 'Correios - SEDEX', ' AA123456789BR ')
  assert.match(a.texto, /saiu para entrega por Correios \(SEDEX\)\. O código de rastreio é AA123456789BR\. Qualquer/)
  assert.equal(a.modelo, 'qg_pedido_entrega_rastreio')
})
test('mesmo número: DDD conta, nono dígito não', () => {
  assert.equal(mesmoNumeroBR('(31) 99999-1111', '553199991111'), true)
  assert.equal(mesmoNumeroBR('3133330000', '553133330000'), true)
  assert.equal(mesmoNumeroBR('(11) 99999-1111', '553199991111'), false)
  assert.equal(mesmoNumeroBR('99999-1111', '553199991111'), false)
  assert.equal(mesmoNumeroBR('', ''), false)
})
test('pergunta de situação do pedido', () => {
  for (const t of ['Oi, meu pedido já está pronto?', 'cadê meu pedido', 'Qual o status do meu serviço?', 'bom dia! meu material ficou pronto?',
    'já foi enviado?', 'tem o código de rastreio?', 'como está meu pedido 14557', 'Meus cartões já chegaram?', 'posso buscar meu pedido?', 'quero acompanhar meu pedido',
    'Gostaria de saber sobre o andamento do pedido 14557', 'Status 14557', 'qual o status do 14557?', 'Fiz pedido pelo site, queria saber o status dele']) assert.equal(perguntaDeSituacao(t), true, t)
  for (const t of ['Quero fazer um pedido', 'quanto tempo demora pra ficar pronto?', 'qual o prazo do pedido?', 'meu pedido veio errado', 'meu pedido está atrasado, que absurdo',
    'quero cancelar meu pedido', 'quanto fica 1000 cartões?', 'a arte já está pronta', 'minha arte já está pronta', 'fechar meu pedido', 'pode enviar pra minha casa?', 'oi',
    'quero cartão de visita com rastreio de lote']) assert.equal(perguntaDeSituacao(t), false, t)
})
test('resumo da situação por item', () => {
  assert.equal(resumoSituacao(['Em produção']), 'Em produção')
  assert.equal(resumoSituacao(['Em produção', 'Em produção']), 'Em produção')
  assert.equal(resumoSituacao(['Disponível para retirada', 'Disponível para retirada', 'Em produção']), '2 itens: Disponível para retirada · 1 item: Em produção')
})
test('quem avisa: transportadora fica com a Frenet', () => {
  assert.equal(sophiaAvisa('transporte', 'Motoboy'), true)
  for (const f of ['Correios - SEDEX', 'Loggi - Loggi', 'J&T Express - J&T Standard', 'Jadlog - Jadlog Package', 'Frete Grátis', '']) assert.equal(sophiaAvisa('transporte', f), false, f)
  assert.equal(sophiaAvisa('pronto', 'Correios - SEDEX'), true)
  assert.equal(sophiaAvisa('pronto', 'Retirada - Escritório'), true)
  assert.equal(sophiaAvisa('pronto', 'Frete Grátis'), true)
})
test('código dos Correios na mensagem', () => {
  assert.equal(codigoCorreios('Seu pedido AA123456785BR'), 'AA123456785BR')
  assert.equal(codigoCorreios('aa 123 456 785 br'), 'AA123456785BR')
  assert.equal(codigoCorreios('pedido 14557'), '')
  assert.equal(codigoCorreios('AA123456785BR está atrasado'), '')
})
test('linha de rastreio', () => {
  assert.match(linhaRastreio('transporte', 'Correios - SEDEX', 'aa123456785br'), /AA123456785BR\nhttps:\/\/rastreio\.frenet\.com\.br\/COR\/AA123456785BR$/)
  assert.match(linhaRastreio('transporte', 'Loggi - Loggi', 'XYZ1'), /XYZ1/)
  assert.match(linhaRastreio('transporte', 'Loggi - Loggi', ''), /Frenet by Skydropx/)
  assert.equal(linhaRastreio('transporte', 'Motoboy', ''), '')
  assert.equal(linhaRastreio('finalizado', 'Correios - SEDEX', ''), '')
  assert.equal(linhaRastreio('andamento', 'Correios - SEDEX', 'AA123456785BR'), '')
})
test('grupo do pedido no resumo', () => {
  assert.equal(grupoDoPedido(['5', '2'], 'andamento'), 'producao')
  assert.equal(grupoDoPedido(['17', '2'], 'andamento'), 'producao')
  assert.equal(grupoDoPedido(['9'], 'andamento'), 'producao')
  assert.equal(grupoDoPedido(['17', '7'], 'andamento'), 'aprovacao')
  assert.equal(grupoDoPedido(['5', '7'], 'pronto'), 'pronto')
  assert.equal(grupoDoPedido(['11'], 'finalizado'), '')
  assert.equal(grupoDoPedido(['0'], 'andamento'), 'aprovacao')
})
test('dias úteis: não conta fim de semana nem recesso', () => {
  const util = (d: Date) => ![0, 6].includes(d.getUTCDay())
  const t = (s: string) => Date.parse(s + 'T15:00:00Z')
  assert.equal(diasUteis(t('2027-01-08'), t('2027-01-11'), util), 1) // sexta → segunda
  assert.equal(diasUteis(t('2027-01-04'), t('2027-01-07'), util), 3)
  assert.equal(diasUteis(t('2027-01-04'), t('2027-01-04'), util), 0)
})
test('resumo: estrutura fixa, corta lista longa e cabe no limite', () => {
  const muitos = Array.from({ length: 150 }, (_, i) => String(14600 - i))
  const x = textoResumo('04/01', { aprovacao: muitos, producao: ['14557'], pronto: [] })
  assert.ok(x.length <= 1024)
  assert.match(x, /\(150\): 14600, 14599,.* e mais 135/)
  assert.match(x, /\(1\): 14557\n/)
  assert.match(x, /\(0\): nenhum\n/)
})
test('lembrete de retirada', () => {
  assert.match(textoLembrete('7192', 'ANA').texto, /^Oi, Ana! .*nº 7192/)
  assert.equal(textoLembrete('7192', 'ANA').modelo, 'qg_lembrete_retirada')
  assert.equal(textoLembrete('7192').modelo, undefined)
})
test('lembrete de pagamento', () => {
  const x = textoPagamento('14599', 'ANA')
  assert.match(x.texto, /^Oi, Ana! .*pagamento do seu pedido nº 14599.*comprovante/)
  assert.equal(x.modelo, 'qg_pagamento_pendente')
  assert.equal(textoPagamento('1').modelo, undefined)
})
test('corpo com botões', () => {
  const c = corpoDirectSend('55', 'Posso?', 'qg_x', [{ id: 'cob|sim|1', title: 'Pode cobrar' }]) as any
  assert.equal(c.type, 'interactive')
  assert.equal(c.category, 'utility')
  assert.equal(c.text, undefined)
  assert.deepEqual(c.interactive, { type: 'button', body: { text: 'Posso?' }, action: { buttons: [{ type: 'reply', reply: { id: 'cob|sim|1', title: 'Pode cobrar' } }] } })
})
test('resposta da equipe sobre cobrança', () => {
  assert.deepEqual(lerRespostaCobranca('cob|sim|14599'), { sim: true, pedido: '14599' })
  assert.deepEqual(lerRespostaCobranca('cob|nao|14599'), { sim: false, pedido: '14599' })
  assert.deepEqual(lerRespostaCobranca('Pode cobrar 14599'), { sim: true, pedido: '14599' })
  assert.deepEqual(lerRespostaCobranca('não cobrar o pedido nº 14599'), { sim: false, pedido: '14599' })
  assert.deepEqual(lerRespostaCobranca('não pode cobrar 14599'), { sim: false, pedido: '14599' })
  for (const t of ['Pode cobrar', 'cobrar 14599 amanhã?', 'ok', '14599', 'Posso cobrar o pagamento do pedido nº 14599?']) assert.equal(lerRespostaCobranca(t), null, t)
})
