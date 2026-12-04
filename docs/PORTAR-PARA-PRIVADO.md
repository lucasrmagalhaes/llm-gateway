# O que portar para o repositório privado

Mudanças desta rodada que valem no original, da mais urgente para a menos. Cada item aponta o commit ou os arquivos de onde copiar.

## Correções de segurança e de comportamento

1. **Isolamento do cache por chave de API.** `src/cache/cache.ts` e a linha `tenantId` em `src/chat/handle-chat.ts`. Sem isso, um cliente recebe resposta gerada para outro. As entradas antigas no Redis ficam órfãs e expiram pelo TTL. Não precisa de migração.
2. **Cache semântico desligado por padrão e restrito à última pergunta.** Mesmo arquivo, função `semanticScope`. Quem depende do semântico ligado precisa definir `SEMANTIC_CACHE_ENABLED=true`.
3. **Disjuntor preso em `half_open`.** `recordInconclusive` em `src/routing/circuit-breaker.ts` e a chamada em `src/routing/router.ts`.
4. **Mock fora da reserva em produção.** `MOCK_FALLBACK_ENABLED` em `src/config.ts` e o filtro em `resolveChain`. Muda o comportamento: queda geral passa a responder 503.
5. **Chave do Gemini no cabeçalho.** `src/providers/gemini.ts`. Vale conferir se algum log do privado guardou URL com a chave e, se sim, trocar a chave.
6. **Validação de faixa da configuração** e **host padrão `127.0.0.1` fora de produção.** `src/config.ts`.
7. **Guardrails.** Regex novas em `src/guardrails/guardrails.ts`.
8. **`/metrics` válido para o Prometheus.** `src/metrics/metrics.ts`. Os nomes das séries de cache e do disjuntor mudaram. Se houver painel ou alerta no privado, ajuste as consultas.

## Funcionalidades novas

9. **Streaming SSE.** É a mudança maior e toca vários arquivos: `src/providers/sse.ts` (novo), o método `stream` em cada adaptador de `src/providers/`, `streamWithFallback` em `src/routing/router.ts`, `StreamRedactor` em `src/guardrails/guardrails.ts`, `handleChatStream` e `LiveStream` em `src/chat/handle-chat.ts` e o trecho de `stream` em `src/app.ts`. Porte junto com `test/streaming.test.ts`. No privado, valide primeiro contra um provedor real: os formatos de evento foram escritos a partir da documentação.
10. **Catálogo por arquivo.** `src/catalog.ts` e `GATEWAY_CATALOG_FILE`. O catálogo deixou de ser um módulo global e virou uma instância passada ao roteador.
11. **`max_completion_tokens` e papel `developer`.** Duas linhas em `src/app.ts`.
12. **Teste com o SDK oficial.** `test/sdk-compat.test.ts`, com `openai` como dependência de desenvolvimento.

## Semântica que mudou

- 400 e 422 do provedor voltam ao cliente como 400 `upstream_rejected`, em vez de 503.
- No modelo `auto`, pular provedor sem chave não conta como fallback. A resposta entra no cache sob o modelo `auto`.
- A reserva de orçamento usa o modelo mais caro da cadeia.
- `stream: true` deixou de responder 400.
- `handleChat` não recebe mais o campo `stream`; quem decide o caminho é a rota.
- Cliente que desconecta durante um stream gera um pedido com erro nas métricas e código `client_closed`.
- O cabeçalho `x-gateway-cache` só restringe. Ele não liga um cache que a configuração desligou.

## Medição

- **Avaliação do cache semântico:** `eval/`, `scripts/eval-semantic.ts`, `src/benchmark/semantic-eval.ts`. No privado, vale trocar os pares sintéticos por perguntas reais anonimizadas, mantendo os cinco tipos.
- **Benchmark que falha com falso positivo:** `scripts/load-test.ts` e o gerador de perguntas em `src/benchmark/workload.ts`.

## Ferramental

- `tsconfig.json` cobrindo testes e scripts, com `tsconfig.build.json` separado.
- Biome (`biome.json`), cobertura com piso (`vitest.config.ts`) e o workflow de CI.
- OpenTelemetry na linha 2.12 / 0.223, que zera o `npm audit`.
- Os testes novos, em especial `test/routing.test.ts` e o auxiliar `fakeUpstreams` em `test/helpers/app.ts`.

## Documentação

- **Gerador de exemplos:** `scripts/docs-examples.ts` e `test/docs-examples.test.ts`. No privado, troque os cenários pelos que importam lá. O mecanismo (pedidos reais, marcadores para o que varia, teste de sincronia) serve igual.
- **Teste de links e da tabela de erros:** `test/docs-links.test.ts`. Independe do conteúdo.
- **`docs/ARQUITETURA.md`, `docs/DECISOES.md` e `docs/API.md`:** descrevem o código, então valem para o privado depois de portados os itens acima. Revise as decisões 2, 12 e 15, que mencionam a falta de validação com chave real: no privado ela pode existir.
- **`hookTimeout` de 30 segundos** em `vitest.config.ts`.

## O que não portar

- `benchmark/latest.json` e `eval/results/`: rode de novo no ambiente do privado.
- O README, a auditoria e `docs/EXEMPLOS.md`: foram escritos, ou gerados, para o repositório público.
