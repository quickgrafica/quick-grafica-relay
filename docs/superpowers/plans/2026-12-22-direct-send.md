# Direct Send Implementation Plan

**Goal:** avisos de pedido por Direct Send. **Spec:** `docs/superpowers/specs/2026-12-22-direct-send-design.md`

**Architecture:** regras puras em `direct-send.ts` (testáveis); envio, estado e webhook em `relay.ts`.

- [x] Task 1: `direct-send.ts` + `direct-send.test.ts` (`npm test`): corpo do envio, textos, telefone, falhas, restrições.
- [x] Task 2: `relay.ts`: envio, estado em `direct-send.json`, leitura de `statuses`, `account_update` e `template_correct_category_detection`.
- [x] Task 3: `relay.ts`: `verificarPedidos` por modo, novo ponto de partida, sem feedback.
- [x] Task 4: página `/direct-send` e teste único no início entre os números da própria gráfica.

**Review Focus:** religar depois de semanas (nada antigo sai); deploy à noite (nada sai); telefone sem 9 ou sem 55; restrição sem data; falha que chega só pelo webhook.
