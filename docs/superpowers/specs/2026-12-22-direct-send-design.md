# Direct Send nos avisos de pedido

Aprovado pelo dono em 22/12/2026.

**Por quê:** avisar o cliente que o pedido está pronto ou saiu para entrega, mesmo mais de 24 h depois da última mensagem dele, sem criar e aprovar modelo.

**Regras**
- Só dois avisos: `qg_pedido_retirada` e `qg_pedido_entrega`. Promoção, desconto e pedido de avaliação nunca vão por Direct Send.
- Cliente escreveu há menos de 23,5 h: texto comum. Senão: Direct Send (`category: utility`).
- Sem nome ou sem forma de entrega o texto muda; então vai sem `template_name`, para não misturar textos no mesmo modelo.
- Cada aviso uma vez só, em dia útil, das 8h30 às 18h30. Sem reenvio automático: falha é avisada à equipe.
- Restrição da Meta para os envios da conta (WABA) até o fim da restrição.
- Ligar (ou religar) grava um novo ponto de partida: mudança antiga não vira aviso.
- `AVISOS_PEDIDO` no Railway: vazio = desligado, `teste` = só equipe (a cada 5 min, a qualquer hora, inclusive no recesso, e repetindo o mesmo pedido), `ligado` = clientes (de hora em hora, em horário comercial).
- "Acompanhar pedido" (resposta de situação ao cliente) continua em espera; avisos à equipe não mudam.

**Abordagens:** modelos fixos aprovados à mão (funciona, mas cada texto novo espera aprovação); Direct Send sem nome (menos controle); **Direct Send com nome fixo (escolhida)**, que permite acompanhar cada aviso.

## Consulta de situação pelo cliente (22/12)
- "Meu pedido está pronto?", rastreio ou o botão "Acompanhar pedido": responde com a situação do site, sem chamar a IA. Procura pelo WhatsApp do cliente nos 150 pedidos mais novos; se não achar, pede o número (do pedido ou do item).
- Só fala de pedido cujo cadastro tem o mesmo DDD e número do WhatsApp. Outro caso vai para a equipe, sem dizer se o pedido existe.
- `CONSULTA_PEDIDOS`: vazio, `teste` (só `PEDIDOS_TESTADORES`, que consultam qualquer pedido) ou `ligado`.
- Rastreio: lido do campo do pedido no site (`frete_rastreio`). A lista de envios da Frenet exige token de parceiro.

## Divisão com a Frenet (22/12)
- A Frenet avisa pelo WhatsApp dela os envios por transportadora; a Sophia avisa retirada e motoboy. Frete Grátis e Personalizado não geram aviso de envio.
- Código dos Correios na mensagem: responde com o link `rastreio.frenet.com.br/COR/<código>`.
- Pedido em transporte sem código no site: diz que o link chega pela Frenet by Skydropx.

## Resumo diário e lembrete de retirada (22/12)
- Dia útil, a partir das 8h30: um resumo no número da equipe com aprovação (mais de 1 dia útil), produção/envio e prontos sem retirada (3 dias úteis ou mais). `RESUMO_DIARIO=0` desliga.
- Lembrete ao cliente: uma vez, 3 dias úteis depois de a Sophia ver o pedido ficar pronto. Segue o modo de `AVISOS_PEDIDO`.
- Lembrete de pagamento: códigos 0 e 17 (os dois são pagamento pendente), uma vez, com 2 dias úteis, só pedido dos últimos 15 dias. Segue `AVISOS_PEDIDO`.
- Cobrança só com autorização: a Sophia pergunta no número da equipe ("Pode cobrar" / "Não cobrar", ou "pode cobrar 14599" em texto), relê o pedido no site e só então escreve ao cliente. Sem resposta, não cobra.
- Arte: `arte_status` 0 não significa arte faltando (a equipe não anexa a que chega por WhatsApp ou e-mail). Não cobrar o cliente por esse campo.
