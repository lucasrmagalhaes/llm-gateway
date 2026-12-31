# Referência da API

O que o gateway aceita e devolve, campo por campo. As respostas completas de cada caso estão em [EXEMPLOS.md](EXEMPLOS.md), geradas pelo próprio código.

- [Rotas](#rotas)
- [Corpo do pedido de chat](#corpo-do-pedido-de-chat)
- [Cabeçalhos do pedido](#cabeçalhos-do-pedido)
- [Resposta](#resposta)
- [Streaming](#streaming)
- [Erros](#erros)
- [Métricas](#métricas)

## Rotas

| Rota | Autenticação | O que faz |
| --- | --- | --- |
| `POST /v1/chat/completions` | chave | Chat no formato da OpenAI, com e sem streaming |
| `GET /v1/models` | chave | Modelos do catálogo, com a cadeia de reserva de cada um |
| `GET /v1/gateway/budget` | chave | Orçamento diário, gasto e saldo da chave usada |
| `GET /v1/gateway/stats` | chave, ou pública com `GATEWAY_PUBLIC_STATS=true` | Métricas em JSON, por provedor |
| `POST /v1/gateway/stats/reset` | chave | Zera as métricas em memória |
| `GET /metrics` | chave, ou pública com `GATEWAY_PUBLIC_STATS=true` | Métricas no formato de texto do Prometheus |
| `GET /health` | nenhuma | Store em uso e, por provedor, se há chave e o estado do disjuntor |
| `GET /` e `GET /dashboard` | nenhuma | Painel HTML que consulta `/v1/gateway/stats` |

A chave vai em `Authorization: Bearer <chave>`. As chaves são definidas em `GATEWAY_KEYS`. Fora de produção, sem essa variável, existe a chave de demonstração `sk-demo-lucas`.

`GATEWAY_PUBLIC_STATS` vem ligada fora de produção e desligada em produção.

## Corpo do pedido de chat

| Campo | Tipo | Regra |
| --- | --- | --- |
| `model` | texto | Obrigatório. Um id de `GET /v1/models`. O id `auto` escolhe o primeiro provedor configurado e saudável |
| `messages` | lista | Obrigatório. De 1 a 100 mensagens. No total, até 32 000 caracteres |
| `messages[].role` | texto | `system`, `developer`, `user` ou `assistant`. `developer` é tratado como `system` |
| `messages[].content` | texto ou lista de partes | Numa lista de partes, só o campo `text` de cada parte é usado. Mensagem sem texto é recusada |
| `temperature` | número | Opcional, de 0 a 2. Padrão 0 |
| `max_tokens` | inteiro | Opcional, de 1 a 8192. Padrão `DEFAULT_MAX_TOKENS` (256). Um modelo com `minOutputTokens` no catálogo recebe pelo menos esse valor: no `claude-sonnet-5-6`, 2048, porque o thinking conta no limite |
| `max_completion_tokens` | inteiro | Nome atual do mesmo limite. Se vierem os dois, vale este |
| `stream` | booleano | Opcional. `true` devolve Server-Sent Events |
| `n` | inteiro | Só 1 é aceito |
| `tools`, `functions` | qualquer | Recusados com 400 |

**Campos ignorados.** Qualquer outro campo do formato da OpenAI (`top_p`, `stop`, `response_format`, `seed`, `user` e os demais) é aceito e **não é repassado** ao provedor. O pedido não falha, mas o campo não tem efeito. Partes de conteúdo que não são texto, como imagens, também são descartadas.

## Cabeçalhos do pedido

| Cabeçalho | Valores | Efeito |
| --- | --- | --- |
| `x-gateway-fallback` | `off` | Só o modelo pedido é tentado. Não vale para `auto` |
| | lista de ids separados por vírgula | Acrescenta modelos ao fim da cadeia de reserva |
| `x-gateway-cache` | `off` | Não consulta nem grava cache |
| | `exact` | Só o cache exato |
| | `semantic` | Só o cache semântico |
| `x-request-id` | texto | Vira o id do pedido nos logs. Sem ele, o gateway gera um UUID |

O cabeçalho de cache só restringe. Ele não liga um cache que a configuração desligou.

## Resposta

O corpo segue o formato `chat.completion` da OpenAI, com um objeto a mais, `gateway`:

| Campo de `gateway` | Significado |
| --- | --- |
| `provider` | Provedor que gerou a resposta (no acerto de cache, o que a gerou originalmente) |
| `requested_model` | O `model` do pedido |
| `served_model` | Modelo do catálogo que atendeu. Também é o `model` da resposta |
| `upstream_model` | Identificador do modelo no provedor |
| `cache` | `miss`, `exact` ou `semantic` |
| `semantic_score` | Semelhança do acerto semântico, ou `null` |
| `fellback` | `true` se a resposta não veio de onde o cliente pediu |
| `attempts` | Uma entrada por modelo da cadeia, no formato `modelo:desfecho`. Desfechos: `ok`, `error`, `skipped_unconfigured`, `skipped_circuit_open` |
| `cost_usd` | Custo estimado cobrado da chave. Soma uma tentativa anterior que falhou, se o provedor informou os tokens que ela gastou. Zero em acerto de cache |
| `cost_saved_usd` | O que o acerto de cache evitou |
| `latency_ms` | Tempo dentro do gateway |
| `redactions` | Trechos redigidos pelos guardrails, na entrada e na saída |

Cabeçalhos da resposta:

| Cabeçalho | Significado |
| --- | --- |
| `x-gateway-provider` | Igual a `gateway.provider` |
| `x-gateway-cache` | Igual a `gateway.cache` |
| `x-gateway-cost-usd`, `x-gateway-cost-saved-usd`, `x-gateway-latency-ms` | Só no pedido sem streaming. No streaming esses valores só existem no fim e vêm no último pedaço |
| `x-ratelimit-limit-requests`, `x-ratelimit-remaining-requests` | Limite por minuto da chave e quanto resta neste minuto |

## Streaming

Com `stream: true` a resposta é `text/event-stream`. Cada evento é uma linha `data:` com um `chat.completion.chunk`:

1. Um pedaço com `delta.role` igual a `assistant`.
2. Zero ou mais pedaços com `delta.content`.
3. Um pedaço final com `delta` vazio, `finish_reason`, `usage` e o objeto `gateway`.
4. `data: [DONE]`.

Se o provedor falhar depois do primeiro pedaço, o stream traz um quadro `data: {"error": {...}}` com o código `upstream_stream_error` e termina **sem** `[DONE]`. Um cliente que não vê `[DONE]` deve tratar a resposta como incompleta. Falhas antes do primeiro pedaço voltam como erro HTTP comum, em JSON.

## Erros

Todo erro tem o corpo `{ "error": { "message", "type", "code" } }`. O SDK da OpenAI mapeia o status para as classes de erro dele.

| Status | `code` | `type` | Quando |
| --- | --- | --- | --- |
| 400 | `validation_error` | `invalid_request_error` | Corpo fora do formato: campo obrigatório ausente, tipo errado, valor fora da faixa |
| 400 | `empty_message` | `invalid_request_error` | Mensagem sem texto |
| 400 | `tools_unsupported` | `invalid_request_error` | O pedido traz `tools` ou `functions` |
| 400 | `n_unsupported` | `invalid_request_error` | `n` diferente de 1 |
| 400 | `unknown_model` | `invalid_request_error` | O `model` não está no catálogo |
| 400 | `fallback_required` | `invalid_request_error` | `x-gateway-fallback: off` com o modelo `auto` |
| 400 | `input_too_large` | `invalid_request_error` | As mensagens somam mais de 32 000 caracteres |
| 400 | `guardrail_blocked` | `invalid_request_error` | Tentativa de injeção, ou dado sensível no modo `block` |
| 400 | `upstream_rejected` | `invalid_request_error` | O provedor recusou o pedido com 400 ou 422. A mensagem dele vem junto |
| 401 | `missing_api_key` | `authentication_error` | Sem `Authorization: Bearer` |
| 401 | `invalid_api_key` | `authentication_error` | Chave desconhecida |
| 404 | `not_found` | `invalid_request_error` | Rota inexistente |
| 429 | `rpm_exceeded` | `rate_limit_error` | Passou do limite de pedidos por minuto da chave |
| 429 | `budget_exceeded` | `insufficient_quota` | O orçamento diário não comporta a reserva deste pedido |
| 499 | `client_closed` | `api_error` | O cliente fechou a conexão antes do primeiro pedaço do stream. Ninguém recebe esta resposta. O código existe para o pedido ser contado como erro nas métricas |
| 500 | `internal_error` | `api_error` | Erro inesperado. O detalhe fica no log, não na resposta |
| 503 | `providers_unavailable` | `api_error` | Nenhum provedor da cadeia atendeu: todos falharam, estavam sem chave ou com o disjuntor aberto |
| no stream | `upstream_stream_error` | `api_error` | Falha do provedor depois do primeiro pedaço. Vem como quadro do stream, com status 200 |

Um teste confere que todo código de erro usado em `src/` está nesta tabela.

Quem deve tentar de novo: 429 `rpm_exceeded` (no minuto seguinte) e 503. Os erros 400 e 401 e o 429 `budget_exceeded` não mudam com repetição.

## Métricas

`GET /metrics` expõe, no formato do Prometheus:

| Série | Tipo | Significado |
| --- | --- | --- |
| `llm_gateway_requests_total` | counter | Pedidos de chat que passaram da autenticação e da validação do corpo |
| `llm_gateway_errors_total` | counter | Pedidos que terminaram em erro, inclusive os recusados por cota ou guardrail e os streams interrompidos |
| `llm_gateway_cache_requests_total{result}` | counter | Pedidos por resultado do cache: `exact`, `semantic` ou `miss` |
| `llm_gateway_fallbacks_total` | counter | Pedidos atendidos por um modelo de reserva |
| `llm_gateway_quota_rejected_total` | counter | Pedidos recusados com 429 |
| `llm_gateway_guardrail_blocked_total` | counter | Pedidos bloqueados pelos guardrails |
| `llm_gateway_guardrail_redactions_total` | counter | Trechos redigidos |
| `llm_gateway_cost_usd_total` | counter | Custo estimado cobrado |
| `llm_gateway_cost_saved_usd_total` | counter | Custo estimado evitado pelo cache |
| `llm_gateway_provider_calls_total{provider}` | counter | Chamadas a cada provedor |
| `llm_gateway_provider_errors_total{provider}` | counter | Chamadas a cada provedor que falharam |
| `llm_gateway_latency_ms` | histogram | Latência dos pedidos bem sucedidos, com limites de 5 a 5000 ms |
| `llm_gateway_latency_window_ms{quantile}` | gauge | p50 e p95 sobre os últimos 4096 pedidos bem sucedidos |
| `llm_gateway_circuit_state{provider}` | gauge | 0 fechado, 1 meio aberto, 2 aberto |

Os contadores vivem na memória de cada instância e zeram quando o processo reinicia. Com várias instâncias, a soma é feita no Prometheus.

Consultas úteis como ponto de partida para alertas:

```promql
# Provedor com o disjuntor aberto
llm_gateway_circuit_state == 2

# Taxa de erro acima de 5% em cinco minutos
rate(llm_gateway_errors_total[5m]) / rate(llm_gateway_requests_total[5m]) > 0.05

# Fração dos pedidos atendida por reserva
rate(llm_gateway_fallbacks_total[5m]) / rate(llm_gateway_requests_total[5m])

# Gasto estimado por hora, em USD
increase(llm_gateway_cost_usd_total[1h])
```

As consultas são sugestões. Elas não foram testadas contra um Prometheus em execução. O formato da exposição é conferido por teste.

`GET /v1/gateway/stats` devolve os mesmos números em JSON, com p50 e p95 por provedor.

Com `OTEL_EXPORTER_OTLP_ENDPOINT` definido, o gateway também exporta traces e métricas OpenTelemetry por OTLP/HTTP, com as convenções GenAI: um span por pedido, um por tentativa de provedor, e métricas como `gen_ai.client.inference.duration`. Os nomes não repetem os desta tabela. Atributos, métricas e privacidade estão em [OBSERVABILIDADE.md](OBSERVABILIDADE.md).
