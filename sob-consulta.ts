// Produtos que a loja passou para "Sob consulta" (30/12/2026, pedido do dono).
//
// Os preços antigos continuam guardados no cadastro da loja, então a Sophia não
// pode depender de a API parar de mandá-los: o preço é tirado aqui, na carga do
// catálogo. O produto continua no catálogo, mas ela só fala dele se o cliente
// pedir ou descrever algo assim; aí anota o orçamento para a equipe.
//
// O produto voltou a ter preço na loja → tire o nome desta lista.
// Escreva sem acento e em minúsculas.
const PRODUTOS_SOB_CONSULTA = new Set(['cartao de visita duplo'])

// O nome às vezes vem com o código no fim: "Cartão de visita Duplo (08JKYIOZ)".
export function isSobConsulta(titulo: unknown): boolean {
  if (typeof titulo !== 'string') return false
  const nome = titulo
    .replace(/\s*\([0-9A-Za-z]+\)\s*$/, '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  return PRODUTOS_SOB_CONSULTA.has(nome)
}

// Devolve o produto sem preço quando ele é sob consulta; os outros, intactos.
export function tirarPrecoSobConsulta<T extends { titulo?: unknown; preco?: unknown }>(p: T): T {
  return p && isSobConsulta(p.titulo) ? { ...p, preco: undefined } : p
}

// O que a ficha do produto diz à Sophia no lugar do preço. Fica na ficha, e não
// nas instruções, para só gastar tokens quando o cliente pede esse produto.
export const FICHA_SOB_CONSULTA =
  'SÓ FALE DESTE PRODUTO SE O CLIENTE PEDIU ou descreveu algo assim; senão, ignore esta ficha. ' +
  'PREÇO SOB CONSULTA: a gente faz, mas o valor é orçado pela equipe. NÃO dê, estime nem compare preço, nem repita valor que apareceu antes na conversa. ' +
  'Pergunte só o que faltar, uma coisa por vez (quantidade, papel, acabamento, cores e pra quando precisa), e chame `chamar_equipe` (quando="no_pedido", motivo: "orçamento sob consulta: <produto, quantidade, papel, acabamento, cores, prazo>"), dizendo numa frase que anotou e a equipe passa o valor. ' +
  'Se ele quiser preço na hora, ofereça outro modelo que tem preço na tabela.'

// O cliente está pedindo o cartão duplo, com esse nome ou descrevendo? Serve
// para a lista de modelos (que não mostra mais o Duplo) não aparecer para quem
// já disse que quer esse. "Dupla face" fica de fora: é frente e verso.
export function pedeCartaoDuplo(texto: string): boolean {
  const t = texto
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
  if (!/\bcart(ao|oes)\b/.test(t)) return false
  return /\bduplos?\b|\bdobra(s|do|dos|vel|veis|r)?\b|\bvinco\b|\bque (abre|abrem|dobra|dobram)\b|\b18\s*x\s*5\b/.test(t)
}
