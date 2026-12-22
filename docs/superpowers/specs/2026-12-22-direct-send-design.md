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
