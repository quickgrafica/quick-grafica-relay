import { test } from 'node:test'
import assert from 'node:assert/strict'
import { FICHA_SOB_CONSULTA, isSobConsulta, tirarPrecoSobConsulta } from './sob-consulta.js'

test('reconhece o Duplo com e sem código, acento ou espaço sobrando', () => {
  for (const t of [
    'Cartão de visita Duplo',
    'Cartão de visita Duplo (08JKYIOZ)',
    ' cartao de  visita DUPLO ',
  ]) {
    assert.equal(isSobConsulta(t), true, t)
  }
})

test('não pega os outros cartões nem valores que não são texto', () => {
  for (const t of [
    'Cartão de visita Promocional',
    'Cartão de visita Premium',
    'Cartão de visita Express',
    'Folder Duplo',
    '',
    undefined,
    null,
    42,
  ]) {
    assert.equal(isSobConsulta(t), false, String(t))
  }
})

test('tira o preço antigo do Duplo e mantém o resto da ficha', () => {
  const p = { titulo: 'Cartão de visita Duplo', formato: '18x5cm', preco: [{ qtde: 1000, preco_atual: 165 }] }
  const r = tirarPrecoSobConsulta(p)
  assert.equal(r.preco, undefined)
  assert.equal(r.formato, '18x5cm')
  assert.equal(p.preco.length, 1) // o original não é alterado
})

test('não mexe no preço dos outros produtos', () => {
  const p = { titulo: 'Cartão de visita Express', preco: [{ qtde: 100, preco_atual: 139.9 }] }
  assert.equal(tirarPrecoSobConsulta(p), p)
})

test('a ficha não traz nenhum valor em reais e manda anotar para a equipe', () => {
  assert.doesNotMatch(FICHA_SOB_CONSULTA, /R\$\s*\d/)
  assert.match(FICHA_SOB_CONSULTA, /chamar_equipe/)
})
