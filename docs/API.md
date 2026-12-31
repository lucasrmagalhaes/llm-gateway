# Referência da API

O que o gateway aceita e devolve, campo por campo. As respostas completas de cada caso estão em [EXEMPLOS.md](EXEMPLOS.md), geradas pelo próprio código.

- [Rotas](#rotas)
- [Corpo do pedido de chat](#corpo-do-pedido-de-chat)
- [Ferramentas](#ferramentas)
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

A chave vai em `Authorization: Bearer <chave>`. As chaves são definidas em `GATEWAY_KEYS`, com o orçamento e os pedidos por minuto em decimal. Fora de produção, sem essa variável, existe a chave de demonstração `sk-demo-lucas`.

`GATEWAY_PUBLIC_STATS` vem ligada fora de produção e desligada em produção.

## Corpo do pedido de chat

| Campo | Tipo | Regra |
| --- | --- | --- |
| `model` | texto | Obrigatório. Um id de `GET /v1/models`. O id `auto` escolhe o primeiro provedor configurado e saudável |
| `messages` | lista | Obrigatório. De 1 a 100 mensagens. No total, até `MAX_INPUT_CHARS` caracteres (32 000 por padrão), contando também as definições de `tools` e de `response_format` |
| `messages[].role` | texto | `system`, `developer`, `user`, `assistant` ou `tool`. `developer` é tratado como `system` |
| `messages[].content` | texto ou lista de partes | Numa lista, só partes `type: "text"` são aceitas. Imagem, áudio e arquivo dão 400 `unsupported_parameter`. Mensagem sem texto é recusada, exceto `tool` e `assistant` com `tool_calls` |
| `messages[].tool_calls` | lista | Só em `assistant`. As chamadas que o modelo fez, como vieram na resposta |
| `messages[].tool_call_id` | texto | Obrigatório em `tool`. O `id` da chamada respondida |
| `temperature` | número | Opcional, de 0 a 2. Padrão 0. Um modelo que não usa o campo atende sem ele, e a resposta avisa em `gateway.ignored_parameters` |
| `max_tokens` | inteiro | Opcional, de 1 a 8192. Padrão `DEFAULT_MAX_TOKENS` (256). Um modelo com `minOutputTokens` no catálogo recebe pelo menos esse valor: no `claude-sonnet-5-6`, 2048, porque o thinking conta no limite |
| `max_completion_tokens` | inteiro | Nome atual do mesmo limite. Se vierem os dois, vale este |
| `stream` | booleano | Opcional. `true` devolve Server-Sent Events |
| `n` | inteiro | Só 1 é aceito |
| `tools` | lista | Opcional. De 1 a 128 ferramentas `type: "function"`, com nomes diferentes. Nome com letras, dígitos, `_` e `-`, até 64 caracteres |
| `tool_choice` | texto ou objeto | Só com `tools`. `auto`, `none`, `required` ou `{"type":"function","function":{"name":"..."}}` |
| `parallel_tool_calls` | booleano | Só com `tools`. `false` limita a uma chamada por resposta |
| `response_format` | objeto | `text`, `json_object` ou `json_schema` |
| `top_p` | número | De 0 a 1. Como `temperature`, um modelo que não usa o campo atende sem ele e avisa |
| `stop` | texto ou lista | Até 4 sequências |
| `seed` | inteiro | Igual a `top_p` |
| `user`, `stream_options` | texto, objeto | Aceitos sem efeito. O uso de tokens já vem sempre no último pedaço do stream |

**Nada é descartado em silêncio.** Um campo que o modelo pedido não aceita dá 400 `unsupported_parameter`, com o nome do campo e do modelo, sem chamar o provedor. A lista por provedor está em [FERRAMENTAS.md](FERRAMENTAS.md#o-que-cada-provedor-não-aceita). Um modelo de reserva que não aceita o campo é pulado, e `auto` usa o primeiro que aceita tudo. Se nenhum provedor com chave aceita, `auto` e um modelo sem chave também dão 400, mesmo com o mock na cadeia. Sem chave nenhuma, vale o que o mock aceita.

A exceção são os parâmetros de amostragem, `temperature`, `top_p` e `seed`, com qualquer valor: o modelo que não os usa atende sem eles, e a resposta diz quais em `gateway.ignored_parameters`, como `["temperature","top_p"]`, e no cabeçalho `x-gateway-ignored-parameters`. Quem depende do valor deve conferir esse campo, porque o gateway não recusa o pedido.

Um campo que o gateway não conhece também dá 400. Campos `null` e os valores que não mudam nada (`n: 1`, `frequency_penalty: 0`, `presence_penalty: 0`, `logprobs: false`, `store: false`) são aceitos.

## Ferramentas

O ciclo é o da OpenAI, igual para os cinco provedores:

1. O pedido leva `tools`. A resposta vem com `finish_reason: "tool_calls"` e `message.tool_calls`. `content` é `null` se o modelo não escreveu texto.
2. O cliente executa cada chamada e manda a conversa de novo, com a mensagem do assistente e uma mensagem `role: "tool"` para cada `tool_call_id`.
3. O modelo responde com texto ou pede outra ferramenta.

- **Histórico.** Cada chamada precisa de um resultado logo depois dela, e não há resultado sem chamada. Fora disso, a resposta é 400 `invalid_tool_history`.
- **Argumentos.** `function.arguments` é texto e pode não ser JSON válido, porque quem escreve é o modelo. O gateway entrega como veio e não guarda essa resposta no cache.
- **Dados pessoais.** As descrições e os schemas de `tools` e de `response_format`, `stop` e os ids das chamadas passam pelos mesmos guardrails das mensagens, inclusive a busca por injeção. Os nomes de ferramenta não passam. Num schema, só as descrições são redigidas: um dado sensível em `enum`, `const`, `pattern`, `default` ou num nome de propriedade dá 400 `guardrail_blocked` com o caminho do campo. Com `GUARDRAIL_MODE=redact`, a ferramenta recebe `[email]` no lugar do endereço. No modo `block`, uma chamada com dado sensível é retida e a resposta termina com `content_filter`.
- **Cache.** Ferramentas, `tool_choice` e os outros parâmetros entram na chave do cache exato. O semântico não é usado com `tools`.

A tradução para cada provedor está em [FERRAMENTAS.md](FERRAMENTAS.md), e um exemplo completo em [EXEMPLOS.md](EXEMPLOS.md#ferramentas).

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

**Pedidos idênticos ao mesmo tempo.** Dois pedidos da mesma chave de API que o cache exato trataria como iguais, com as mesmas reservas e o mesmo `stream`, dividem uma chamada ao provedor. O segundo recebe a mesma resposta, ou o mesmo erro, com `cache: "coalesced"`. Ele conta no limite por minuto e não gasta orçamento. `x-gateway-cache: off` e `semantic` desligam isso no pedido.

## Resposta

O corpo segue o formato `chat.completion` da OpenAI, com um objeto a mais, `gateway`:

| Campo de `gateway` | Significado |
| --- | --- |
| `provider` | Provedor que gerou a resposta (no acerto de cache, o que a gerou originalmente) |
| `requested_model` | O `model` do pedido |
| `served_model` | Modelo do catálogo que atendeu. Também é o `model` da resposta |
| `upstream_model` | Identificador do modelo no provedor |
| `cache` | `miss`, `exact`, `semantic` ou `coalesced`. O último é a resposta de um pedido idêntico que já estava em andamento |
| `semantic_score` | Semelhança do acerto semântico, ou `null` |
| `fellback` | `true` se a resposta não veio de onde o cliente pediu |
| `attempts` | Uma entrada por modelo da cadeia, no formato `modelo:desfecho`. Desfechos: `ok`, `error`, `skipped_unconfigured`, `skipped_circuit_open`, `skipped_unsupported` |
| `ignored_parameters` | Parâmetros do pedido que o modelo que atendeu não usou. Podem ser `temperature`, `top_p` e `seed`. Ausente quando não há nenhum |
| `cost_usd` | Custo estimado cobrado da chave. Soma uma tentativa anterior que falhou, se o provedor informou os tokens que ela gastou. Zero em acerto de cache e em `coalesced` |
| `cost_saved_usd` | O que o cache, ou a chamada dividida, evitou |
| `latency_ms` | Tempo dentro do gateway |
| `redactions` | Trechos redigidos pelos guardrails, na entrada e na saída |

Cabeçalhos da resposta:

| Cabeçalho | Significado |
| --- | --- |
| `x-gateway-provider` | Igual a `gateway.provider` |
| `x-gateway-cache` | Igual a `gateway.cache` |
| `x-gateway-ignored-parameters` | Igual a `gateway.ignored_parameters`, separado por vírgula. Vem também no streaming, antes do primeiro pedaço |
| `x-gateway-cost-usd`, `x-gateway-cost-saved-usd`, `x-gateway-latency-ms` | Só no pedido sem streaming. No streaming esses valores só existem no fim e vêm no último pedaço |
| `x-ratelimit-limit-requests`, `x-ratelimit-remaining-requests` | Limite por minuto da chave e quanto resta neste minuto |

## Streaming

Com `stream: true` a resposta é `text/event-stream`. Cada evento é uma linha `data:` com um `chat.completion.chunk`:

1. Um pedaço com `delta.role` igual a `assistant`.
2. Zero ou mais pedaços com `delta.content` ou `delta.tool_calls`. O primeiro de cada chamada traz `index`, `id` e `function.name`. Os seguintes, com o mesmo `index`, trazem fragmentos de `function.arguments` para juntar. Com a redação ligada, cada chamada sai inteira num pedaço só, depois do texto.
3. Um pedaço final com `delta` vazio, `finish_reason`, `usage` e o objeto `gateway`.
4. `data: [DONE]`.

Se o provedor falhar depois do primeiro pedaço, ou encerrar o stream sem dizer o motivo de parada, o stream traz um quadro `data: {"error": {...}}` com o código `upstream_stream_error` e termina **sem** `[DONE]`. Um cliente que não vê `[DONE]` deve tratar a resposta como incompleta, e ela não entra no cache. Falhas antes do primeiro pedaço voltam como erro HTTP comum, em JSON.

## Erros

Todo erro tem o corpo `{ "error": { "message", "type", "code" } }`. O SDK da OpenAI mapeia o status para as classes de erro dele.

| Status | `code` | `type` | Quando |
| --- | --- | --- | --- |
| 400 | `validation_error` | `invalid_request_error` | Corpo fora do formato: campo obrigatório ausente, tipo errado, valor fora da faixa, schema com mais de 100 níveis |
| 400 | `invalid_json` | `invalid_request_error` | O corpo não é JSON, está vazio ou tem a chave `__proto__`, que o servidor recusa em qualquer nível |
| 400 | `empty_message` | `invalid_request_error` | Mensagem sem texto |
| 400 | `unsupported_parameter` | `invalid_request_error` | O modelo pedido, ou o gateway, não aceita um campo do pedido ou um tipo de conteúdo, como imagem |
| 400 | `invalid_tool_history` | `invalid_request_error` | Chamada de ferramenta sem resultado, ou resultado sem chamada |
| 400 | `n_unsupported` | `invalid_request_error` | `n` diferente de 1 |
| 400 | `unknown_model` | `invalid_request_error` | O `model` não está no catálogo |
| 400 | `fallback_required` | `invalid_request_error` | `x-gateway-fallback: off` com o modelo `auto` |
| 400 | `input_too_large` | `invalid_request_error` | As mensagens e as definições de ferramenta e de formato somam mais de `MAX_INPUT_CHARS` caracteres (32 000 por padrão) |
| 400 | `guardrail_blocked` | `invalid_request_error` | Tentativa de injeção, dado sensível no modo `block`, ou dado sensível num campo de schema que não pode ser redigido |
| 400 | `upstream_rejected` | `invalid_request_error` | O provedor recusou o pedido com 400 ou 422. A resposta diz o provedor e o status, e o motivo fica no log do gateway |
| 401 | `missing_api_key` | `authentication_error` | Sem `Authorization: Bearer` |
| 401 | `invalid_api_key` | `authentication_error` | Chave desconhecida |
| 404 | `not_found` | `invalid_request_error` | Rota inexistente |
| 413 | `body_too_large` | `invalid_request_error` | O corpo passa de 1 MB |
| 415 | `unsupported_media_type` | `invalid_request_error` | O `content-type` não é `application/json`, ou não veio. Inclui `text/plain`, o padrão do `fetch` com um texto, e o formulário, o padrão do `curl -d` |
| 429 | `rpm_exceeded` | `rate_limit_error` | Passou do limite de pedidos por minuto da chave |
| 429 | `budget_exceeded` | `insufficient_quota` | O orçamento diário não comporta a reserva deste pedido |
| 499 | `client_closed` | `api_error` | O cliente fechou a conexão antes do primeiro pedaço do stream. Ninguém recebe esta resposta. O código existe para o pedido ser contado como erro nas métricas |
| 500 | `internal_error` | `api_error` | Erro inesperado. O detalhe fica no log, não na resposta |
| 503 | `providers_unavailable` | `api_error` | Nenhum provedor da cadeia atendeu: todos falharam, estavam sem chave ou com o disjuntor aberto |
| no stream | `upstream_stream_error` | `api_error` | Falha do provedor depois do primeiro pedaço. Vem como quadro do stream, com status 200 |

Um teste confere que todo código de erro usado em `src/` está nesta tabela.

Quem deve tentar de novo: 429 `rpm_exceeded` (no minuto seguinte) e 503. Os erros 400 e 401 e o 429 `budget_exceeded` não mudam com repetição.

**O texto do provedor não vai ao cliente.** Ele pode repetir trecho do pedido ou da chave do gateway. A resposta traz só o provedor e o status, com os mesmos códigos HTTP. O texto fica no log do gateway, em `detail`, redigido e com até 500 caracteres. As chaves configuradas no gateway, com 8 caracteres ou mais, também saem redigidas, qualquer que seja o formato. Há uma linha de nível `warn` por tentativa que falhou. Para achar a linha de um pedido, mande `x-request-id`: ele aparece no log como `reqId`.

## Métricas

`GET /metrics` expõe, no formato do Prometheus:

| Série | Tipo | Significado |
| --- | --- | --- |
| `llm_gateway_requests_total` | counter | Pedidos de chat que passaram da autenticação e da validação do corpo |
| `llm_gateway_errors_total` | counter | Pedidos que terminaram em erro, inclusive os recusados por cota ou guardrail e os streams interrompidos |
| `llm_gateway_cache_requests_total{result}` | counter | Pedidos por resultado do cache: `exact`, `semantic`, `coalesced` ou `miss` |
| `llm_gateway_fallbacks_total` | counter | Pedidos atendidos por um modelo de reserva |
| `llm_gateway_quota_rejected_total` | counter | Pedidos recusados com 429 |
| `llm_gateway_guardrail_blocked_total` | counter | Pedidos bloqueados pelos guardrails |
| `llm_gateway_guardrail_redactions_total` | counter | Trechos redigidos |
| `llm_gateway_cost_usd_total` | counter | Custo estimado cobrado |
| `llm_gateway_cost_saved_usd_total` | counter | Custo estimado evitado pelo cache e pelas chamadas divididas |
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
