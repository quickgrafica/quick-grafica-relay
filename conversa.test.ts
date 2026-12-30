import { test } from 'node:test'
import assert from 'node:assert/strict'
import { inicioNasEntradas, valorDasSaidas } from './conversa.js'

const H = 60 * 60 * 1000
const em = (...horas: number[]) => horas.map((h) => ({ timestamp: h * H }))

test('primeira mensagem depois de 6 h: a conversa atual começa agora', () => {
  // conversa A (0-1 h), conversa B (30-31 h); a cliente volta às 60 h
  const entradas = em(0, 1, 30, 31)
  assert.equal(inicioNasEntradas(entradas, 60 * H), 4) // histórico vazio
  // e a "conversa anterior" é a B (índices 2-3), não a A
  const ini = inicioNasEntradas(entradas, 60 * H)
  const anteriores = entradas.slice(0, ini)
  assert.equal(inicioNasEntradas(anteriores, anteriores[anteriores.length - 1].timestamp), 2)
})

test('segunda mensagem da conversa nova: começa na primeira dela', () => {
  assert.equal(inicioNasEntradas(em(0, 1, 30, 31, 60), 60.1 * H), 4)
})

test('conversa sem silêncio longo: tudo é conversa atual', () => {
  assert.equal(inicioNasEntradas(em(0, 1, 2), 3 * H), 0)
  assert.equal(inicioNasEntradas([], 3 * H), 0)
})

test('valor do pedido: o Total do resumo ganha da taxa de entrega', () => {
  const saidas = [
    { text: 'Como você prefere receber? ⏎ • Shopping Oiapoque — Centro, BH — R$ 10,00' },
    { text: '*Resumo do pedido* ⏎ • Valor: R$ 1.196,00 ⏎ 💰 Total: *R$ 1.196,00* + entrega a confirmar' },
  ]
  assert.equal(valorDasSaidas(saidas), 1196)
})

test('valor do pedido: sem resumo, ignora linha de entrega e fala da equipe', () => {
  const saidas = [
    { text: 'Falta R$14,55', origem: 'eco' },
    { text: 'Shopping Oiapoque — R$ 10,00' },
    { text: 'Os 2 adesivos ficam R$ 110,40. A taxa do shopping é R$ 10,00.' },
  ]
  assert.equal(valorDasSaidas(saidas), 110.4)
})

test('valor do pedido: nada de produto, nada de valor', () => {
  assert.equal(valorDasSaidas([{ text: 'Shopping Oiapoque — R$ 10,00' }, { text: 'Oi! Tudo bem?' }]), undefined)
})
