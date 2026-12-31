# Observabilidade

O gateway tem três saídas de observabilidade, todas desligadas por padrão:

- **Traces OpenTelemetry**, com as convenções semânticas GenAI: um span para o pedido e um span filho por tentativa de provedor.
- **Métricas OpenTelemetry**, as da convenção GenAI mais as do gateway (custo, cache, fallback, disjuntor), exportadas por OTLP/HTTP.
- **Langfuse**, pela API de ingestão (como antes) ou por OTLP.

O `GET /metrics` no formato do Prometheus e o `GET /v1/gateway/stats` continuam iguais e não dependem de nada disto.

Sem nenhum destino configurado, o gateway funciona como antes da observabilidade: o SDK do OpenTelemetry não é importado, nenhum hook é registrado na rota, nenhum span ou medida é criado e nenhuma conexão é aberta. Um teste confere isso com provedores globais em memória.

Ligada, a telemetria também não muda o pedido. Um destino fora do ar só gera avisos no stderr. Um erro dentro dela, como o de um SDK com defeito, vira o aviso `falha na observabilidade` no log, e a resposta, o fallback e o disjuntor ficam como seriam sem ela. Os testes conferem os dois casos.

**Índice:** [Como ligar](#como-ligar) · [Variáveis](#variáveis) · [Traces](#traces) · [Métricas](#métricas) · [Langfuse](#langfuse) · [Privacidade](#privacidade) · [Exemplo local com Docker](#exemplo-local-com-docker) · [Limitações](#limitações)

## Como ligar

Para um OpenTelemetry Collector (ou qualquer destino OTLP/HTTP, como Jaeger, Grafana Alloy ou um SaaS):

```bash
OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4318 npm run dev
```

Traces vão para `http://localhost:4318/v1/traces` e métricas para `http://localhost:4318/v1/metrics`, em OTLP/HTTP com JSON. Credenciais do destino vão em `OTEL_EXPORTER_OTLP_HEADERS`, como em qualquer SDK do OpenTelemetry.

Para o Langfuse por OTLP, pelo caminho que a documentação atual do Langfuse recomenda:

```bash
LANGFUSE_SECRET_KEY=sk-lf-... LANGFUSE_PROJECT_ID=<id do projeto> npm run dev
```

O id do projeto é o trecho depois de `/project/` no endereço do projeto no Langfuse. Com ele, o envio usa Bearer com a chave secreta e o cabeçalho `langfuse-project-id`, e a chave pública não é necessária. Fora do Langfuse Cloud, defina também `LANGFUSE_BASE_URL`. O que foi conferido dessa autenticação está em [Langfuse](#langfuse).

Os dois podem ficar ligados juntos. Cada destino tem o próprio processador em lote e a própria regra de conteúdo.

**Outro SDK no mesmo processo.** Os provedores do OpenTelemetry que o gateway monta são só dele e não viram os globais do processo. Com outro SDK já registrado, como a instrumentação automática carregada por `--import` ou injetada pelo OpenTelemetry Operator, o gateway avisa na subida e manda os spans e as métricas dele só aos destinos acima, cada um com a sua regra de conteúdo. O SDK externo não recebe nada do gateway, e os spans dele (de HTTP, por exemplo) não viram pais dos spans do gateway. Para ver os dois juntos, aponte os dois para o mesmo collector. A exceção é o logger de diagnóstico do OpenTelemetry (`diag`), por onde o SDK escreve, por exemplo, as falhas de exportação. Ele é um só no processo, porque a API não tem outro. Com a telemetria ligada, o do gateway, que escreve no stderr no nível de `OTEL_LOG_LEVEL`, toma o lugar do logger do outro SDK, e a API do OpenTelemetry avisa da troca nos dois loggers. Quando a telemetria do gateway desliga, no fim do processo ou numa falha ao ligar, o logger é desligado, e o do outro SDK não volta. Um teste confere as duas coisas.

**Falha ao ligar.** Se o SDK falhar ao ligar, a telemetria fica desligada com um aviso no log e o gateway sobe normalmente. Os testes conferem os dois casos.

Para ver tudo funcionando sem configurar nada, use o [exemplo local com Docker](#exemplo-local-com-docker).

## Variáveis

| Variável | Padrão | Para quê |
| --- | --- | --- |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | vazio | Base OTLP/HTTP. O gateway acrescenta `/v1/traces` e `/v1/metrics` |
| `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` | vazio | URL completa dos traces. Tem prioridade sobre a base |
| `OTEL_EXPORTER_OTLP_METRICS_ENDPOINT` | vazio | URL completa das métricas. Tem prioridade sobre a base |
| `OTEL_EXPORTER_OTLP_HEADERS` | vazio | Cabeçalhos do collector, como `authorization=Bearer ...`. Também valem as variantes `_TRACES_` e `_METRICS_`. Não vão para o Langfuse |
| `OTEL_SERVICE_NAME` | `llm-gateway` | `service.name` do resource |
| `OTEL_RESOURCE_ATTRIBUTES` | vazio | Atributos extras do resource, como `deployment.environment.name=staging`. Têm a palavra final |
| `OTEL_METRIC_EXPORT_INTERVAL` | `60000` | Intervalo de exportação das métricas, em milissegundos. Inteiro decimal a partir de 100. Outro valor, como `1e4`, vira aviso na subida e vale o padrão |
| `OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE` | `cumulative` | `delta` para destinos que preferem delta |
| `OTEL_TRACES_EXPORTER`, `OTEL_METRICS_EXPORTER` | `otlp` | `none` desliga o sinal |
| `OTEL_SDK_DISABLED` | `false` | `true` desliga tudo que passa pelo SDK, inclusive o Langfuse por OTLP. Com o Langfuse configurado nesse caminho, o gateway avisa na subida. A API de ingestão não passa pelo SDK e continua |
| `OTEL_TRACES_SAMPLER`, `OTEL_TRACES_SAMPLER_ARG` | `parentbased_always_on` | Amostragem. Veja [propagação](#propagação-e-amostragem) |
| `OTEL_INSTRUMENTATION_GENAI_CAPTURE_CONTENT` | `NO_CONTENT` | `SPAN_ONLY` ou `SPAN_AND_EVENT` gravam prompt e resposta, já redigidos, nos spans do collector |
| `OTEL_LOG_LEVEL` | `warn` | Log interno do SDK no stderr, como falhas de exportação. `none` silencia. Cuidado: em `debug`, `verbose` ou `all`, o SDK imprime os spans inteiros, com `user.id` e, com a captura ligada, prompt e resposta. Só para depuração local, e o gateway avisa na subida |
| `LANGFUSE_SECRET_KEY` | vazio | Chave secreta (`sk-lf-...`). Sem ela, nada vai ao Langfuse |
| `LANGFUSE_PROJECT_ID` | vazio | Id do projeto. Com ele, o OTLP usa Bearer com a chave secreta e `langfuse-project-id`, o caminho recomendado, e o `auto` escolhe `otlp`. Necessário no self-hosted v4, que não aceita traces pela ingestão |
| `LANGFUSE_PUBLIC_KEY` | vazio | Chave pública (`pk-lf-...`). Só a API de ingestão e o OTLP sem id do projeto (Basic) precisam dela |
| `LANGFUSE_BASE_URL` | `https://cloud.langfuse.com` | Região do Langfuse Cloud ou endereço do self-hosted |
| `LANGFUSE_EXPORT` | `auto` | `otlp` usa o endpoint OpenTelemetry e `ingestion`, a API de ingestão. `auto` escolhe `otlp` no Langfuse Cloud ou com `LANGFUSE_PROJECT_ID`, e `ingestion` no self-hosted sem ele, com um aviso na subida. Veja [Langfuse](#langfuse) |
| `LANGFUSE_SEND_CONTENT` | `false` | `true` manda prompt e resposta, já redigidos, ao Langfuse |

As variáveis padrão do OpenTelemetry costumam valer para o ambiente inteiro (um operador do Kubernetes, por exemplo), então valor que o gateway não entende não impede a subida: o recurso fica desligado ou volta ao padrão, e um aviso sai no log. É o caso de URL inválida, `OTEL_TRACES_EXPORTER=zipkin`, `OTEL_EXPORTER_OTLP_PROTOCOL=grpc` (o gateway só fala OTLP/HTTP, na porta 4318) e `OTEL_INSTRUMENTATION_GENAI_CAPTURE_CONTENT=true` (a convenção só aceita os quatro valores acima; qualquer outro vale `NO_CONTENT`). `LANGFUSE_EXPORT` é do gateway e, com valor inválido, impede a subida, como as outras variáveis dele.

**Compatibilidade.** Até esta versão, `OTEL_EXPORTER_OTLP_ENDPOINT` era passado como estava ao exportador de traces, então só funcionava com a URL completa (`http://collector:4318/v1/traces`). Agora ele é a base, como na especificação do OpenTelemetry. Uma URL que termina em `/v1/traces` continua como antes: só os traces saem, para essa URL, e um aviso na subida explica como ligar as métricas (a base, sem `/v1/traces`, ou `OTEL_EXPORTER_OTLP_METRICS_ENDPOINT`).

## Traces

Cada `POST /v1/chat/completions` vira um trace como este:

```text
POST /v1/chat/completions            SERVER    o pedido inteiro, até o fim do stream
├── chat gpt-6-luna                  CLIENT    tentativa que falhou: error.type=503
└── chat gemini-3.5-flash-lite       CLIENT    tentativa que atendeu: tokens, custo, modelo da resposta
```

Os outros formatos:

- **Acerto de cache.** Um filho `chat {modelo pedido}` do tipo INTERNAL, com `gateway.cache=exact` ou `semantic` e sem `gen_ai.usage.*`, porque nenhum token foi gasto. A duração é a da consulta ao cache. A convenção GenAI v0.1.0 não tem atributo para resposta vinda de cache, então o tipo de acerto vai só no atributo do gateway, também nas [métricas](#métricas), sem nome inventado em `gen_ai.*`.
- **Pedido junto.** Quem pega carona na chamada de um pedido idêntico tem o próprio span, com `gateway.cache=coalesced` e custo zero, e sem filhos: a tentativa fica no trace de quem fez a chamada. Se quem fez a chamada sair antes do fim e outro cliente continuar, o span dele fecha com `error.type=client_closed` e o custo da resposta inteira, que foi cobrado da chave dele.
- **Modelo pulado por não aceitar um parâmetro.** Não tem span, só a métrica `llm_gateway.provider.attempts` com `gateway.attempt.outcome=skipped_unsupported`.
- **Disjuntor aberto.** Um filho de duração zero, INTERNAL, com `error.type=circuit_open` e `gateway.attempt.outcome=skipped_circuit_open`. O provedor não foi chamado.
- **Provedor sem chave.** Não vira span, porque é configuração e não acontecimento do pedido. Aparece em `gateway.attempts` e na métrica de tentativas.
- **Mock.** O provedor mock roda no processo, então a tentativa é INTERNAL e não tem `server.address`.
- **Streaming.** A tentativa vencedora e o pedido terminam com o fim do stream, não no primeiro pedaço. `gen_ai.response.time_to_first_chunk` mede o tempo até o primeiro pedaço do provedor.

### Span do pedido

Nome `POST /v1/chat/completions`, tipo SERVER, como na convenção HTTP. Nasce antes da leitura do corpo, então também cobre pedidos recusados na autenticação ou na validação e o cliente que fecha a conexão no meio do envio do corpo.

| Atributo | Exemplo | Quando |
| --- | --- | --- |
| `http.request.method`, `http.route`, `url.path`, `url.scheme` | `POST`, `/v1/chat/completions` | sempre |
| `http.response.status_code` | `200` | sempre |
| `server.address`, `server.port` | `localhost`, `8080` | sempre |
| `network.protocol.version`, `user_agent.original` | `1.1`, `openai/7.69.0` | quando existem |
| `gateway.request.id` | `x-request-id` ou um UUID | sempre. O mesmo id dos logs do Fastify |
| `gen_ai.operation.name`, `gen_ai.request.model` | `chat`, `auto` | pedido autenticado e válido. O modelo é o id do catálogo pedido |
| `user.id` | `lucas` | pedido autenticado. É o usuário da chave em `GATEWAY_KEYS` |
| `gateway.stream`, `gen_ai.request.stream` | `true` | pedido com `stream: true` |
| `gen_ai.provider.name` | `gcp.gemini` | atendido. Valor da convenção |
| `gen_ai.response.finish_reasons` | `["stop"]`, `["error"]` | atendido, ou `["error"]` no stream interrompido, como nas [tentativas](#spans-das-tentativas) |
| `gen_ai.response.time_to_first_chunk`, `gateway.stream.ttft_ms` | `0.42`, `420` | streaming, com as tentativas de fallback incluídas |
| `gateway.cache`, `gateway.fallback`, `gateway.attempts` | `miss`, `true`, `["gpt-6-luna:error", "gemini-3.5-flash-lite:ok"]` | atendido. `gateway.cache` é `exact` ou `semantic` na resposta do cache, e `coalesced` para quem dividiu a chamada de outro pedido |
| `gateway.cost_usd`, `gateway.cost_saved_usd`, `gateway.semantic_score`, `gateway.redactions` | | atendido |
| `gen_ai.system`, `gen_ai.response.model`, `gen_ai.usage.input_tokens`, `gen_ai.usage.output_tokens` | `gemini`, `gemini-3.5-flash-lite` | atendido. Vêm do span antigo, veja [compatibilidade](#compatibilidade-com-o-span-antigo) |
| `gateway.error.code` | `budget_exceeded`, `client_closed`, `upstream_stream_error` | erro com código do gateway, cliente que desistiu ou stream interrompido |
| `error.type` | `503`, `upstream_stream_error`, `client_closed` | erro do servidor, stream interrompido ou cliente que desistiu |

Status: 4xx deixa o status sem erro, como pede a convenção HTTP para o lado do servidor, e o motivo fica em `gateway.error.code`. 5xx e o provedor que interrompe o stream depois do primeiro pedaço marcam erro, com `error.type` e um evento `exception`. Sucesso fica sem status (UNSET). A descrição do status e o evento de exceção levam só um texto montado pelo gateway, com a classe do erro, o provedor e o código (`Erro do gateway: providers_unavailable.`, `Falha no provedor openai: 401.`), sem a mensagem original nem o stack. Veja [privacidade](#privacidade).

**Cliente que desiste.** Fechar a conexão não é falha do gateway, em nenhum momento do pedido. O span do pedido e o da tentativa cancelada ficam sem status de erro (UNSET), e o motivo vai sempre em `error.type=client_closed`, no span e em `http.server.request.duration`, e em `gateway.error.code=client_closed`. O `http.response.status_code` é o que o gateway chegou a decidir:

| Momento | `http.response.status_code` | Tentativa |
| --- | --- | --- |
| No envio do corpo, antes de o pedido chegar à rota | `499` | nenhuma |
| Streaming, antes do primeiro pedaço | `499` | `cancelled`, a que estava em andamento |
| Streaming, depois do primeiro pedaço, com a resposta já em 200 | `200` | `cancelled` |

O 499 é o código do nginx para o cliente que fecha a conexão antes da resposta, e não chega ao cliente. A convenção HTTP pede `http.response.status_code` só quando uma resposta foi enviada, e aqui o gateway se afasta dela de propósito: o 499 é o código que ele já documenta para esse caso (veja os [erros da API](API.md#erros)), e um painel por status continua vendo esses pedidos num grupo próprio, em vez de sem status. Para a leitura estrita da convenção, use `error.type=client_closed`. Sem streaming, o gateway não cancela a chamada ao provedor quando o cliente sai depois de mandar o corpo: os spans fecham quando o provedor responde, com o resultado dele.

**Quando o span termina.** Quando a resposta fica pronta, não quando o último byte sai. Sem streaming, o span e `http.server.request.duration` fecham antes da serialização e do envio do corpo. No streaming, fecham com o fim do stream do provedor, antes dos dois últimos quadros ao cliente (o pedaço com o uso e o `[DONE]`). A diferença costuma ser de milissegundos, mas a duração do gateway pode sair um pouco menor que a de um proxy na frente dele. Fechar no hook de resposta do Fastify mediria o envio também, mas esse hook não roda quando o cliente fecha a conexão no meio do stream, e o span ficaria sem fim, o mesmo problema do cliente que desiste no envio do corpo.

### Spans das tentativas

Nome `chat {modelo enviado ao provedor}`, tipo CLIENT para uma API remota. Um por chamada a provedor, inclusive as que falharam antes do fallback.

| Atributo | Exemplo | Quando |
| --- | --- | --- |
| `gen_ai.operation.name` | `chat` | sempre |
| `gen_ai.provider.name` | `openai`, `anthropic`, `gcp.gemini`, `groq`, `deepseek`, `mock` | sempre |
| `gen_ai.request.model` | `openai/gpt-oss-120b` | sempre. O modelo como vai ao provedor |
| `gen_ai.request.max_tokens`, `gen_ai.request.temperature` | `256`, `0` | o limite enviado, com o piso do modelo. A temperatura só quando o modelo aceita |
| `gen_ai.request.stream` | `true` | streaming |
| `server.address`, `server.port` | `api.openai.com`, `443` | provedor remoto |
| `gen_ai.response.model` | o modelo que o provedor devolveu | o provedor respondeu |
| `gen_ai.response.finish_reasons` | `["stop"]`, `["length"]`, `["error"]` | o motivo do provedor, ou `["error"]` quando a tentativa falhou ou foi cancelada antes dele |
| `gen_ai.usage.input_tokens`, `gen_ai.usage.output_tokens` | `10`, `5` | uso informado pelo provedor, ou a estimativa do gateway (4 caracteres por token) quando ele não informa os tokens de saída |
| `gateway.usage.output_tokens_estimated` | `true` | os tokens de saída são a estimativa do gateway. O custo sai dela, mas as métricas de uso não a contam |
| `gen_ai.response.time_to_first_chunk` | `0.31` | streaming |
| `gateway.model.id`, `gateway.cost_usd`, `user.id` | `gpt-oss-120b` | id do catálogo, custo pela tabela de preços, usuário da chave |
| `gateway.attempt.outcome` | `ok`, `error`, `cancelled`, `skipped_circuit_open` | sempre |
| `error.type` | `503`, `429`, `timeout`, `network_error`, `stream_error`, `client_closed`, `circuit_open` | a tentativa não terminou bem |

`error.type` traz o status HTTP do provedor quando houve resposta, e um nome curto quando não houve (`timeout`, `network_error`, `empty_response`, `stream_error` para um erro no meio do stream ou um evento que não é JSON). Cliente que fecha a conexão no meio do stream deixa a tentativa como `cancelled`, com `error.type=client_closed` e sem status de erro, como o [pedido](#span-do-pedido).

O `["error"]` em `gen_ai.response.finish_reasons` segue a convenção v0.1.0: quando o motivo de parada era esperado e não veio, porque a geração falhou, foi cancelada ou o stream acabou antes do evento final, o valor é `error`. A convenção também prevê `interrupted` para gerações interrompidas, sem dizer como isso difere do cancelamento, e o gateway não o usa. Quem precisa separar a falha do cliente que saiu tem `error.type` e `gateway.attempt.outcome`.

### Compatibilidade com o span antigo

O span único `chat.completion` virou o span do servidor `POST /v1/chat/completions`, com as tentativas como filhos. Para consultas e painéis que já existiam:

- **Atributos mantidos.** `gen_ai.operation.name`, `gen_ai.request.model`, `gen_ai.system`, `gen_ai.response.model`, `gen_ai.usage.input_tokens`, `gen_ai.usage.output_tokens`, `gateway.stream`, `gateway.stream.ttft_ms`, `gateway.cache`, `gateway.fallback`, `gateway.cost_usd` e `gateway.cost_saved_usd` continuam no span do pedido, com os mesmos valores. `gen_ai.system` tem o nome interno do provedor (`gemini`), e o nome atual da convenção está em `gen_ai.provider.name` (`gcp.gemini`). `gen_ai.response.model` tem o id do catálogo que atendeu, e o modelo devolvido pelo provedor está no span da tentativa.
- **Nome do span.** Consultas pelo nome `chat.completion` precisam passar a usar `POST /v1/chat/completions`. No Langfuse, o nome do trace continua `chat.completion`.
- **Status.** O sucesso deixou de ser OK e ficou UNSET, e os 4xx deixaram de ser erro, como pede a convenção HTTP.
- **Tokens contados duas vezes.** O span do pedido e o da tentativa vencedora têm `gen_ai.usage.*`. Para somar tokens, filtre os spans de tentativa (`gateway.attempt.outcome` presente) ou use as métricas, que contam uma vez.

### Propagação e amostragem

O span do pedido continua o trace de quem chamou pelo cabeçalho W3C `traceparent` (e `tracestate`). O gateway não repassa `traceparent` aos provedores: os ids do seu trace não vão para terceiros.

Com a amostragem padrão (`parentbased_always_on`), a decisão de amostragem de quem chama vale: um cliente que manda `traceparent` com a flag `00` deixa o pedido fora do trace. Para gravar tudo, mesmo quando o cliente não for de confiança, use `OTEL_TRACES_SAMPLER=always_on`. O trace continua o mesmo, só a decisão do cliente é ignorada.

## Métricas

Exportadas por OTLP/HTTP a cada `OTEL_METRIC_EXPORT_INTERVAL`. Os nomes da convenção GenAI são os da versão v0.1.0 do repositório `semantic-conventions-genai`, que trocou `gen_ai.client.operation.duration` e `gen_ai.client.token.usage` pelas métricas `gen_ai.client.inference.*`.

| Métrica | Tipo | Unidade | Atributos | O que mede |
| --- | --- | --- | --- | --- |
| `gen_ai.client.inference.duration` | histograma | s | operação, provedor, modelo pedido e da resposta, `server.*`, `error.type` e, só na resposta do cache, `gateway.cache` | Cada tentativa e cada resposta do cache. O modelo pedido é o enviado ao provedor, então a resposta do cache, que não chama nenhum, fica sem ele. Para separar as duas, filtre por `gateway.cache` |
| `gen_ai.client.inference.operation.input_tokens` | histograma | {token} | os mesmos | Tokens de entrada por operação. Zero em falha e em acerto de cache |
| `gen_ai.client.inference.operation.output_tokens` | histograma | {token} | os mesmos | Tokens de saída por operação, como o provedor informou. Zero quando ele não informa: a estimativa do gateway fica de fora, como pede a convenção |
| `gen_ai.client.inference.usage.input_tokens` | contador | {token} | os mesmos, sem `error.type`, como na convenção, e `gen_ai.token.modality=text` | Tokens de entrada informados, só quando há. Conta também os de uma tentativa que falhou ou foi cancelada depois de recebê-los |
| `gen_ai.client.inference.usage.output_tokens` | contador | {token} | os mesmos, sem `error.type`, e `gen_ai.token.modality=text` | Tokens de saída informados pelo provedor, sem a estimativa, também de tentativas que falharam depois de recebê-los |
| `gen_ai.client.inference.time_to_first_chunk` | histograma | s | os mesmos, sem `error.type`, como na convenção | Streaming: tempo até o primeiro pedaço de cada tentativa |
| `gen_ai.client.inference.time_per_output_chunk` | histograma | s | os mesmos, sem `error.type` | Streaming: intervalo entre pedaços depois do primeiro |
| `http.server.request.duration` | histograma | s | método, rota, status, `url.scheme`, `error.type` | Pedidos de chat, do começo do pedido até a resposta pronta, como o span do pedido (veja [quando ele termina](#span-do-pedido)) |
| `llm_gateway.request.cost` | contador | {USD} | provedor, `gateway.model.id` | Custo estimado, inclusive o parcial de streams interrompidos |
| `llm_gateway.cache.saved_cost` | contador | {USD} | `gateway.cache`, `gateway.model.id` | Custo evitado pelo cache |
| `llm_gateway.cache.lookups` | contador | {lookup} | `gateway.cache` (`exact`, `semantic`, `miss`) | Consultas ao cache |
| `llm_gateway.request.fallbacks` | contador | {request} | modelo pedido, `gateway.model.id` que atendeu | Pedidos atendidos por outro modelo |
| `llm_gateway.provider.attempts` | contador | {attempt} | provedor, `gateway.model.id`, `gateway.attempt.outcome`, `error.type` | Tentativas por resultado, inclusive as puladas |
| `llm_gateway.provider.circuit_state` | gauge | {state} | provedor | 0 fechado, 1 meio aberto, 2 aberto |

Os limites dos histogramas são os sugeridos pelas convenções (GenAI de 0,01 s a 60 s e de 1 a 67.108.864 tokens, HTTP de 5 ms a 10 s). Os nomes do gateway foram escolhidos para não repetir os do `GET /metrics` depois da conversão para o Prometheus: o collector transforma `llm_gateway.request.cost` em `llm_gateway_request_cost_total` e `gen_ai.client.inference.duration` em `gen_ai_client_inference_duration_seconds`, e as duas fontes podem conviver no mesmo Prometheus sem se misturar.

Exemplos de consulta no Prometheus do exemplo local:

```promql
# p95 da duração das chamadas, por provedor, sem as respostas do cache
histogram_quantile(0.95, sum by (le, gen_ai_provider_name) (rate(gen_ai_client_inference_duration_seconds_bucket{gateway_cache=""}[5m])))

# Tokens de saída por minuto, por modelo da resposta
sum by (gen_ai_response_model) (rate(gen_ai_client_inference_usage_output_tokens_total[1m])) * 60

# Tentativas que falharam, por tipo de erro
sum by (gen_ai_provider_name, error_type) (increase(llm_gateway_provider_attempts_total{gateway_attempt_outcome="error"}[15m]))
```

As consultas são pontos de partida, conferidas só contra a convenção de nomes do collector.

## Langfuse

Há dois caminhos, escolhidos por `LANGFUSE_EXPORT`:

| | `ingestion` | `otlp` |
| --- | --- | --- |
| Com `auto` (padrão) | no self-hosted sem `LANGFUSE_PROJECT_ID` | no Langfuse Cloud ou com `LANGFUSE_PROJECT_ID` |
| Endpoint | `POST /api/public/ingestion` | `POST /api/public/otel/v1/traces` |
| Autenticação | Basic com as duas chaves | Bearer com a chave secreta e `langfuse-project-id`, com `LANGFUSE_PROJECT_ID`. Sem ele, Basic com as duas chaves e um aviso na subida |
| O que chega | Um trace `chat.completion` e uma generation por pedido atendido | O trace inteiro: o pedido como span raiz e uma generation por tentativa, inclusive as que falharam, com uso, custo e modelo |
| Depende do SDK do OpenTelemetry | não | sim, carregado só nesse caso |

O Langfuse Cloud deixou de aceitar traces pela API de ingestão em 16/11/2026, então, no host do Cloud, o `auto` vai por OTLP. No self-hosted, o `auto` vai por OTLP só com `LANGFUSE_PROJECT_ID`. Sem ele, fica na ingestão, como antes, porque um self-hosted anterior à v3.22 não tem o endpoint OTLP.

**Self-hosted v4.** Segundo a documentação do Langfuse lida em 24/12/2026 (a página da API pública e o guia de atualização da v3 para a v4), o self-hosted v4 não aceita traces pela ingestão no modo de escrita padrão (`events_only`). O envio parece aceito, com HTTP 207, mas cada evento é recusado, nada chega, e o log do gateway não mostra falha. Por isso, quando o `auto` escolhe a ingestão, o gateway avisa na subida. Na v4, defina `LANGFUSE_PROJECT_ID`, e o envio vai por OTLP. Quem usa a ingestão de propósito, como num self-hosted anterior à v3.22, define `LANGFUSE_EXPORT=ingestion`, e o aviso some.

O gateway também avisa na subida quando nada vai chegar ao Langfuse: com as chaves que não bastam para o caminho escolhido, com `OTEL_SDK_DISABLED=true` no caminho por OTLP, que passa pelo SDK, e com `LANGFUSE_EXPORT=ingestion` no host do Cloud.

**Autenticação: o que foi conferido.** A documentação do Langfuse, lida em 24/12/2026 (as páginas da integração com OpenTelemetry, do começo com OpenTelemetry e da migração para a v4), diz que o endpoint OTLP autentica com a chave secreta como Bearer e o id do projeto no cabeçalho `langfuse-project-id`, e recomenda `x-langfuse-ingestion-version: 4`. É o que o gateway manda com `LANGFUSE_PROJECT_ID`. Essas páginas não citam a chave pública nem a autenticação Basic para o OTLP. A Basic com as duas chaves é o formato da API de ingestão, e o gateway a usa no OTLP só sem o id do projeto, com um aviso na subida e sem garantia de que o Langfuse a aceite. Nenhum dos dois caminhos foi testado contra um Langfuse em execução, Cloud ou self-hosted. Os testes conferem, com um collector falso em 127.0.0.1, a URL, os cabeçalhos e o corpo de cada envio.

**Sem trace duplicado.** Com `otlp`, o envio pela ingestão é desligado. Cada pedido chega por um caminho só.

**O que o Langfuse recebe por OTLP.** O span do pedido vai como observação do tipo span, com o nome de trace `chat.completion`, a tag `llm-gateway` e `user.id`, que o Langfuse usa como usuário do trace. Cada tentativa vai como generation, com `gen_ai.*` (modelo, uso) e o custo calculado pelo gateway em `langfuse.observation.cost_details`. O uso sai do span raiz antes do envio, porque o Langfuse soma o das generations. O ambiente vem de `deployment.environment.name` (o `NODE_ENV`, salvo `OTEL_RESOURCE_ATTRIBUTES`). O cabeçalho `x-langfuse-ingestion-version: 4` faz os dados aparecerem sem a espera de até 10 minutos.

**Por que um exportador próprio.** O exportador OTLP padrão do OpenTelemetry soma aos cabeçalhos os de `OTEL_EXPORTER_OTLP_HEADERS`, que costumam ter a credencial do collector. Com ele, essa credencial iria ao Langfuse. O gateway usa um exportador pequeno, por `fetch`, que manda só os cabeçalhos do Langfuse. Um teste confere com um collector falso que a credencial de um destino não chega ao outro. Como o padrão, ele tenta de novo, até duas vezes, quando o Langfuse responde 429, 502, 503 ou 504, e respeita `Retry-After`. Tudo cabe no prazo de 10 segundos do lote: uma espera maior desiste na hora, e um destino que não responde é cortado no prazo, sem segurar o desligamento do gateway.

## Privacidade

- **Nenhum texto de prompt ou resposta sai por padrão**, em nenhum destino.
- **Conteúdo só com opção explícita, por destino.** O collector recebe `gen_ai.input.messages` e `gen_ai.output.messages` só com `OTEL_INSTRUMENTATION_GENAI_CAPTURE_CONTENT=SPAN_ONLY` ou `SPAN_AND_EVENT`. O Langfuse, só com `LANGFUSE_SEND_CONTENT=true`. Uma opção não liga a outra: os spans guardam o texto quando algum destino pode recebê-lo, e o exportador de cada destino tira o texto antes de serializar quando ele não pode.
- **O texto gravado passa pelos guardrails.** A entrada é a mesma, já redigida, que vai ao provedor. A saída passa pela mesma inspeção que a resposta ao cliente: no modo `redact` sai redigida, no modo `block` sai a mensagem de bloqueio. Com `GUARDRAIL_MODE=off` não há redação, e o texto vai como foi escrito.
- **Sempre enviados quando a telemetria está ligada:** o usuário da chave (`user.id`, o nome definido em `GATEWAY_KEYS`), o modelo, o provedor, tokens, custo, o user agent e o id do pedido. Nunca enviados: a chave de API, os outros cabeçalhos, a query string e o IP do cliente.
- **Erros sem texto livre.** A mensagem de um provedor às vezes repete trecho do pedido ou da chave (a do 401 da OpenAI mostra um pedaço dela), e o status de um span vai a todos os destinos, sem a regra de conteúdo. Por isso o status e o evento de exceção dos spans levam só a descrição montada pelo gateway, com a classe do erro, o provedor e o código. O texto do provedor também não vai ao cliente: fica só no log do gateway, redigido mesmo com `GUARDRAIL_MODE=off`, inclusive as chaves configuradas no gateway, e ligado ao span por `gateway.request.id`. A redação não reconhece um trecho comum do prompt, então o log merece o mesmo cuidado que o conteúdo. A mensagem de um erro interno também fica só no log. Um evento de stream que não é JSON vira `stream_error` com uma mensagem do gateway, sem o trecho do evento.
- **Formato do conteúdo.** A convenção v0.1.0 pede `gen_ai.input.messages` estruturado, mas a API JavaScript 1.9 do OpenTelemetry só aceita atributos primitivos. O valor vai como string JSON no formato da convenção (`[{"role":"user","parts":[{"type":"text","content":"..."}]}]`), que é o que o Langfuse lê.

## Exemplo local com Docker

`docker-compose.observability.yml` acrescenta ao `docker-compose.yml` um OpenTelemetry Collector, o Jaeger para traces, o Prometheus para métricas e o Grafana com os dois como fontes. Tudo em memória, com as portas presas a 127.0.0.1. As configurações ficam em [observability/](../observability/otel-collector.yaml).

```bash
docker compose -f docker-compose.yml -f docker-compose.observability.yml up --build
# ou
make obs-up
```

| Onde | O quê |
| --- | --- |
| http://127.0.0.1:8080 | o gateway, com o painel |
| http://127.0.0.1:16686 | Jaeger: procure o serviço `llm-gateway` |
| http://127.0.0.1:9095 | Prometheus, com as métricas do collector e o `/metrics` nativo |
| http://127.0.0.1:3001 | Grafana, sem login, com Prometheus e Jaeger configurados |

O Prometheus e o Grafana ficam fora das portas de costume (9090 e 3000) porque o compose oficial do Langfuse usa as duas. Assim o exemplo e um Langfuse local rodam juntos.

Para ver um fallback no trace, chame um modelo real sem chave e com reserva, ou o `mock-fail`:

```bash
curl -s http://127.0.0.1:8080/v1/chat/completions \
  -H "Authorization: Bearer sk-demo-lucas" -H "Content-Type: application/json" \
  -d '{"model":"mock-fail","messages":[{"role":"user","content":"oi"}]}'
```

Para gravar o texto nos spans do exemplo, suba com `OTEL_INSTRUMENTATION_GENAI_CAPTURE_CONTENT=SPAN_ONLY`. Para o gateway fora do Docker, aponte `OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:4318` para o collector do exemplo.

**Langfuse local.** O Langfuse self-hosted precisa de Postgres, ClickHouse, Redis e armazenamento de objetos, então o exemplo não o inclui. Suba o [docker compose oficial do Langfuse](https://langfuse.com/self-hosting/deployment/docker-compose) (porta 3000), crie um projeto e as chaves, e suba o gateway com:

```bash
LANGFUSE_SECRET_KEY=sk-lf-... LANGFUSE_PROJECT_ID=<id do projeto> \
LANGFUSE_BASE_URL=http://host.docker.internal:3000 \
docker compose -f docker-compose.yml -f docker-compose.observability.yml up --build
```

Os arquivos do exemplo foram validados com `docker compose -f docker-compose.yml -f docker-compose.observability.yml config --quiet` e um parser YAML, e as imagens têm versão fixa. O exemplo não sobe no CI. Use o `--quiet` ao validar: sem ele, o comando imprime o compose com as variáveis do ambiente já expandidas, inclusive as chaves de provedor que o `docker-compose.yml` repassa ao gateway.

## Limitações

- **Só a rota de chat é instrumentada.** `/health`, `/metrics`, `/v1/models` e as outras rotas não geram span.
- **Sem span da chamada HTTP de baixo nível.** O span da tentativa cobre a chamada ao provedor. Não há instrumentação automática do `fetch`.
- **Conteúdo só em atributos de span.** Eventos de conteúdo (`EVENT_ONLY`) não existem: o valor gera um aviso e não grava nada.
- **Só OTLP/HTTP.** gRPC e outros exportadores não são suportados.
- **Métricas por instância.** Cada processo exporta as suas, e a soma é feita no destino.
- **Corpo JSON malformado.** O span do pedido existe (o hook de resposta o fecha), mas sem os atributos `gen_ai.*`. Esse pedido hoje responde 500 `internal_error`, um comportamento anterior a esta instrumentação.
