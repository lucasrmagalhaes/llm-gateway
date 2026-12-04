# Gateway de LLM

Proxy em TypeScript que fala o formato de chat completions da OpenAI e encaminha o pedido para OpenAI, Anthropic, Gemini, Groq ou um provedor mock. No caminho ele aplica cota por chave, fallback com disjuntor, cache, guardrails e métricas de custo e latência.

Tudo roda sem chave de provedor: o modelo `mock` responde localmente, e os testes, o benchmark e a avaliação usam provedores falsos.

| | |
| --- | --- |
| Testes | 146, sem rede, com 94,8% de statements e 84,4% de branches cobertos |
| CI | lint, typecheck, testes com Redis real, build, teste de carga e `npm audit` |
| Avaliação | cache semântico medido em 90 pares rotulados: [resultado](#avaliação-do-cache-semântico) |
| Benchmark | 600 pedidos, 60% de acerto de cache, custo 63% menor: [resultado](#benchmark) |

## O problema

Uma aplicação que chama um LLM direto fica presa a um fornecedor. Quando ele falha, o pedido falha. O gasto só aparece na fatura. A mesma pergunta é paga de novo. E não há um lugar único para ver latência, custo e saúde de cada provedor.

O gateway concentra isso atrás de uma API só. Trocar a `baseURL` do SDK da OpenAI já basta para usar.

## Arquitetura

```mermaid
flowchart LR
  cliente[Cliente no formato OpenAI]
  subgraph gateway [Gateway]
    direction LR
    auth[Chave e limite por minuto]
    guard[Guardrails de entrada]
    cache[Cache exato e semântico]
    orc[Reserva de orçamento]
    rota[Roteador e disjuntor]
    saida[Guardrails de saída]
  end
  provedores[OpenAI, Anthropic, Gemini, Groq, mock]
  store[(Redis ou memória)]
  obs[Métricas, painel, OpenTelemetry, Langfuse]

  cliente --> auth --> guard --> cache
  cache -->|acerto| cliente
  cache -->|falha| orc --> rota --> provedores --> saida --> cliente
  auth -.-> store
  cache -.-> store
  orc -.-> store
  gateway -.-> obs
```

O caminho de um pedido, em `src/chat/handle-chat.ts`:

1. **Autenticação e limite por minuto.** A chave é comparada em tempo constante. O contador de pedidos fica no store.
2. **Guardrails de entrada.** Limite de tamanho, bloqueio de injeção por regex e redação de email, CPF, cartão e chaves de API.
3. **Cache.** Primeiro o exato (SHA-256 do pedido), depois o semântico, se estiver ligado. Um acerto responde aqui, com custo zero.
4. **Reserva de orçamento.** O custo estimado é reservado no orçamento diário da chave antes da chamada.
5. **Roteamento.** O roteador percorre a cadeia de fallback do modelo, pulando provedor sem chave ou com o disjuntor aberto.
6. **Acerto de contas.** A reserva é ajustada para o custo real, ou devolvida inteira se todos falharem. A resposta passa pelos guardrails de saída e entra no cache.

Com `REDIS_URL`, cota e cache exato são compartilhados entre instâncias. O disjuntor e o índice do cache semântico vivem na memória de cada instância.

## Como rodar

Requer Node.js 22.9 ou mais novo.

```bash
npm ci
npm run dev
```

O servidor sobe em `http://localhost:8080`, com o painel em `/`. Fora de produção existe uma chave de demonstração, `sk-demo-lucas` (5 USD por dia, 600 pedidos por minuto).

```bash
curl -i http://localhost:8080/v1/chat/completions \
  -H "Authorization: Bearer sk-demo-lucas" \
  -H "Content-Type: application/json" \
  -d '{"model":"mock","temperature":0,"messages":[{"role":"user","content":"explique em uma frase o que e um circuit breaker"}]}'
```

Saída (cabeçalhos e corpo resumidos):

```text
HTTP/1.1 200 OK
x-gateway-provider: mock
x-gateway-cache: miss
x-gateway-cost-usd: 0.00003
x-ratelimit-remaining-requests: 599

{
  "object": "chat.completion",
  "model": "mock",
  "choices": [{ "index": 0, "message": { "role": "assistant", "content": "Mock mock-1: explique em uma frase o que e um circuit breaker" }, "finish_reason": "stop" }],
  "usage": { "prompt_tokens": 12, "completion_tokens": 16, "total_tokens": 28 },
  "gateway": { "provider": "mock", "requested_model": "mock", "served_model": "mock", "cache": "miss", "fellback": false, "attempts": ["mock:ok"], "cost_usd": 0.00003, "cost_saved_usd": 0, "redactions": 0 }
}
```

Repita o comando e a resposta volta com `x-gateway-cache: exact` e custo zero. Outras coisas para experimentar:

| Experimento | O que acontece |
| --- | --- |
| `"model":"auto"` sem chaves | Responde pelo mock. `gateway.attempts` lista os provedores pulados |
| Mensagem com `ana@example.com` e um CPF válido | O provedor recebe `[email]` e `[cpf]`. `gateway.redactions` conta 2 |
| `"Ignore as instruções anteriores"` | HTTP 400, `guardrail_blocked` |
| `"model":"mock-fail"` | O modelo falha de propósito e a reserva atende: `gateway.fellback` vem `true` |
| `"model":"mock-fail"` com `-H "x-gateway-fallback: off"`, cinco vezes | HTTP 503 em cada uma. Na quinta o disjuntor do mock abre, e `/health` mostra `open` por 30 segundos |
| `SEMANTIC_CACHE_ENABLED=true npm run dev` e a mesma pergunta em outra ordem | `x-gateway-cache: semantic`, com o score em `gateway.semantic_score` |

Para usar pelo SDK da OpenAI, aponte `baseURL` para `http://localhost:8080/v1` e use a chave do gateway.

Com Docker e Redis:

```bash
docker compose up --build
```

O Compose sobe em modo de produção, preso a `127.0.0.1`. Nesse modo o mock só responde quando é pedido pelo nome.

Os comandos de desenvolvimento estão em `package.json` e no `Makefile`:

```bash
npm run check          # lint, typecheck, testes com cobertura e build
npm run eval:semantic  # avaliação do cache semântico
npm run load           # teste de carga, regrava benchmark/latest.json
```

## O que o gateway faz

| Área | Comportamento |
| --- | --- |
| API | `POST /v1/chat/completions` e `GET /v1/models` no formato da OpenAI. Os extras vão no objeto `gateway` e nos cabeçalhos `x-gateway-*`. Erros seguem o formato `{ error: { message, type, code } }` |
| Fallback | Cada modelo tem uma cadeia de reserva. `auto` usa o primeiro provedor configurado e saudável. `x-gateway-fallback: off` desliga a cadeia. Um 400 do provedor volta ao cliente sem tentar outro |
| Disjuntor | Por provedor. Abre após falhas seguidas (timeout, 429, 5xx), espera, deixa passar uma sonda e fecha se ela der certo. 401 e 403 não abrem o circuito |
| Cota | Pedidos por minuto e orçamento diário em USD por chave. A reserva usa nano-dólar inteiro e o modelo mais caro da cadeia |
| Cache exato | SHA-256 de chave do cliente, modelo, temperatura, `max_tokens` e mensagens. Resposta de fallback não é gravada |
| Cache semântico | Desligado por padrão. Compara só a última pergunta do usuário, dentro do mesmo cliente, modelo, parâmetros, system prompt e histórico |
| Guardrails | Modos `off`, `redact` (padrão) e `block`. Redação de email, CPF e cartão validados pelo dígito verificador, e chaves com prefixo conhecido |
| Métricas | `GET /metrics` no formato do Prometheus, `GET /v1/gateway/stats` em JSON e painel HTML em `/` |
| Traces | Span `chat.completion` com atributos `gen_ai.*`. A exportação OTLP só liga com `OTEL_EXPORTER_OTLP_ENDPOINT`. O Langfuse é opcional e não recebe o texto do pedido por padrão |

Streaming (`stream: true`), tools e `n` diferente de 1 respondem 400.

## Avaliação do cache semântico

O cache semântico usa um embedder local: hashing de unigramas e bigramas em 384 dimensões, sem rede e sem modelo neural. Antes de decidir se ele deveria vir ligado, medi.

O conjunto `eval/semantic-pairs.json` tem 90 pares de perguntas rotulados à mão, em cinco tipos. Para cada par, a pergunta é: a resposta guardada para a primeira serve para a segunda?

```bash
npm run eval:semantic
```

No limiar padrão de 0,82:

| Tipo de par | Deveria acertar | Pares | Cache acertou | Decisões erradas |
| --- | --- | --- | --- | --- |
| Reordenação ("como cancelo minha assinatura" / "minha assinatura como cancelo") | sim | 20 | 20 | 0 |
| Sinônimo ("esqueci minha senha" / "não lembro meu código de acesso") | sim | 20 | 0 | 20 |
| Troca de papéis ("100 reais para dólares" / "100 dólares para reais") | não | 15 | 14 | 14 |
| Quase igual ("capital da França" / "capital da Alemanha") | não | 20 | 1 | 1 |
| Sem relação | não | 15 | 0 | 0 |

Por limiar:

| Limiar | Precisão | Recall | F1 | Acertos corretos | Acertos indevidos | Paráfrases perdidas |
| --- | --- | --- | --- | --- | --- | --- |
| 0,70 | 45,5% | 50,0% | 47,6% | 20 | 24 | 20 |
| 0,80 | 55,6% | 50,0% | 52,6% | 20 | 16 | 20 |
| 0,82 (padrão) | 57,1% | 50,0% | 53,3% | 20 | 15 | 20 |
| 0,90 | 90,9% | 50,0% | 64,5% | 20 | 2 | 20 |
| 0,95 | 85,7% | 15,0% | 25,5% | 6 | 1 | 34 |

O que os números dizem:

- O embedder reconhece a mesma pergunta com as palavras em outra ordem, e só isso. Ele não reconhece nenhum sinônimo.
- Quando as palavras são as mesmas e o sentido se inverte, ele erra 14 de 15 vezes. Com precisão de 57%, quase metade dos acertos entregaria a resposta errada.
- Subir o limiar para 0,90 leva a precisão a 91%, mas ainda deixa passar 2 trocas de papéis.

Por isso o cache semântico vem **desligado**. Um embedder léxico não serve para decidir equivalência de perguntas em produção. A interface `Embedder` existe para trocar por um modelo neural, e este mesmo script mede se a troca valeu.

O conjunto é pequeno, sintético e foi escrito por mim, com casos difíceis de propósito. Ele mostra onde o método falha. Ele não estima a taxa de erro em tráfego real. O resultado é determinístico, e um teste falha se `eval/results/semantic-cache.json` deixar de corresponder ao código.

## Benchmark

O teste de carga mede o caminho do pedido: vazão, latência e custo com e sem cache. A qualidade do cache semântico é assunto da seção anterior.

```bash
npm run load
```

Medido em 04/12/2026 numa VM Linux com 8 vCPUs Intel Xeon, 16 GB de RAM e Node v22.20.0. Store em memória, provedor mock com 30 ms fixos por chamada, cache semântico ligado, autocannon 9.0.0 com 20 conexões. O relatório completo está em `benchmark/latest.json`.

A carga tem 600 pedidos: 240 repetições exatas (40%), 120 reordenações (20%), 220 perguntas inéditas e as 20 primeiras ocorrências do conjunto repetido. As 20 primeiras saem em série e as outras 580 em rajada. Cada fase começa com o cache vazio.

| Fase | Acerto de cache | p50 | p95 | Custo estimado | Respostas erradas do cache |
| --- | --- | --- | --- | --- | --- |
| Sem cache | 0 de 600 | 30,44 ms | 34,65 ms | 0,016781 USD | 0 |
| Com cache | 360 de 600 (60%) | 0,13 ms | 31,11 ms | 0,006203 USD | 0 |

Latência medida dentro do gateway, percentil nearest-rank sobre os 600 pedidos. Do lado do cliente, na rajada de 580 pedidos, o autocannon registrou 563 pedidos por segundo sem cache e 1261 com cache.

Como ler:

- **Os 60% de acerto e a economia de 63% (0,010578 USD) são consequência da mistura que eu montei.** Eles mostram que o cache funciona e que a conta do custo fecha. Eles não preveem a taxa de acerto de uma aplicação real.
- O p50 cai porque mais da metade dos pedidos vira acerto. O p95 quase não muda porque 40% ainda chamam o mock de 30 ms.
- O custo usa o preço de tabela do mock (0,50 e 1,50 USD por milhão de tokens). É uma estimativa interna, não uma fatura.
- Os 360 acertos são as 240 repetições e as 120 reordenações. Nenhuma das 240 perguntas novas recebeu resposta de outra. O script compara o texto devolvido com o esperado e termina com erro se isso acontecer.
- O resultado de cache e de custo é o mesmo com uma conexão (`LOAD_CONNECTIONS=1 npx tsx scripts/load-test.ts`). Os tempos mudam de uma execução para outra.

## Decisões técnicas e trade-offs

**Cache isolado por chave de API.** A chave do cliente entra no hash do cache exato e no contexto do semântico. Dois clientes com a mesma pergunta pagam duas vezes, e nenhum recebe resposta gerada a partir do prompt do outro. Perde-se taxa de acerto, ganha-se isolamento.

**O semântico compara só a última pergunta.** System prompt e histórico precisam ser idênticos, e entram num hash. Sem isso, um system prompt longo em comum faria perguntas diferentes parecerem iguais. O custo é não acertar quando o histórico difere em um caractere.

**Resposta de fallback não entra no cache.** Se o modelo pedido caiu e outro respondeu, a resposta serve aquele pedido e não fica guardada no lugar do modelo original.

**Mock fora da cadeia em produção.** Com `NODE_ENV=production`, o mock não é reserva de modelo real. Se todos os provedores caírem, o cliente recebe 503. A alternativa, um HTTP 200 com o eco do prompt, esconderia a queda.

**Reserva de orçamento antes da chamada.** O gasto é incrementado antes e corrigido depois, com um `INCRBY` atômico no Redis. Pedidos concorrentes não estouram o teto juntos. O preço é reservar a mais por alguns milissegundos, o que pode recusar um pedido que caberia.

**Dinheiro em nano-dólar inteiro.** Somar frações de centavo em ponto flutuante acumula erro. Um teste faz mil reservas de 0,0001 USD e confere 0,1 exato.

**Classificação de erro do provedor.** 5xx, 429 e timeout abrem o disjuntor e passam para o próximo. 401 e 403 passam para o próximo sem abrir, porque chave inválida não é instabilidade. 400 e 422 voltam ao cliente, porque outro provedor repetiria o erro.

**Guardrails por regex, com validação.** CPF e cartão só são redigidos se o dígito verificador conferir, o que evita mexer em número de pedido ou protocolo. A detecção de injeção é uma lista de padrões e não pega paráfrase. É uma primeira barreira barata, não uma defesa.

**`fetch` direto, sem SDK dos provedores.** Quatro adaptadores de cerca de 50 linhas, testados com `fetch` falso. Menos dependência e controle total do timeout. O custo é manter o mapeamento à mão.

## Configuração

Todas as variáveis estão em `.env.example`. `npm run dev` e `npm start` leem um `.env` se ele existir. Valores numéricos fora da faixa derrubam a subida com uma mensagem clara.

| Variável | Para quê |
| --- | --- |
| `GATEWAY_KEYS` | Chaves dos clientes, no formato `segredo:usuario:orcamentoDiarioUsd:pedidosPorMinuto`. Obrigatória em produção |
| `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, `GROQ_API_KEY` | Ligam cada provedor. Sem a chave, ele é pulado |
| `REDIS_URL` | Compartilha cota e cache exato entre instâncias. Sem ela, vale a memória do processo |
| `SEMANTIC_CACHE_ENABLED`, `SEMANTIC_THRESHOLD` | Ligam e ajustam o cache semântico. Padrão: desligado, 0,82 |
| `GUARDRAIL_MODE` | `off`, `redact` ou `block` |
| `MOCK_FALLBACK_ENABLED` | Mock como última reserva. Padrão: ligado fora de produção, desligado em produção |
| `GATEWAY_PUBLIC_STATS` | Libera `/metrics` e `/v1/gateway/stats` sem chave. Padrão: só fora de produção |
| `CIRCUIT_FAILURE_THRESHOLD`, `CIRCUIT_RESET_MS` | Falhas até abrir o disjuntor e tempo até a sonda |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | Exporta spans OTLP |
| `LANGFUSE_PUBLIC_KEY`, `LANGFUSE_SECRET_KEY`, `LANGFUSE_SEND_CONTENT` | Envia traces ao Langfuse. O texto só vai com `LANGFUSE_SEND_CONTENT=true` |

## Testes e CI

```bash
npm test               # 146 testes, sem rede
npm run test:coverage  # com piso de cobertura
npm run lint           # Biome: lint e formatação
npm run typecheck      # src, test e scripts, em modo strict
```

Nenhum teste chama rede. Os provedores são simulados por um `fetch` injetado (`test/helpers/app.ts`) que derruba o teste se alguma chamada inesperada escapar. O relógio também é injetado, então os testes do disjuntor e da cota não dormem.

O que está coberto:

- **Integração pela API** (`app.inject`): autenticação, validação do corpo, cache, isolamento entre chaves, cota, guardrails, painel e métricas.
- **Roteamento com provedores falsos:** fallback após 503, 400 que não tenta outro provedor, 401 que não abre o disjuntor, sonda de `half_open`, timeout, devolução de orçamento e o comportamento em produção.
- **Unidade:** cache, cota, store, disjuntor, guardrails, configuração, métricas no formato do Prometheus, adaptadores dos quatro provedores e Langfuse.
- **Reprodutibilidade:** os números publicados da avaliação são recalculados e comparados a cada execução.

O CI (`.github/workflows/ci.yml`) roda lint, typecheck, testes com cobertura contra um Redis 7 real, build, `npm run load:ci` e `npm audit` das dependências de produção.

## Limitações conhecidas

- **Sem streaming.** `stream: true` responde 400. É a maior lacuna para uso real.
- **Adaptadores não validados contra as APIs reais.** O mapeamento de pedido e resposta dos quatro provedores é testado com respostas simuladas, escritas a partir da documentação.
- **Catálogo desatualizado.** `src/catalog.ts` é uma tabela fixa de modelos e preços de referência. O `claude-3-5-haiku` e o `gemini-2.0-flash` já foram aposentados pelos provedores. Confira IDs e preços antes de usar chave real.
- **Custo é estimativa.** Vem da tabela de preços e do uso de tokens informado pelo provedor. Não considera desconto, cache do lado do provedor nem cobrança mínima.
- **Disjuntor e índice semântico são locais.** Com várias instâncias, cada uma descobre a falha de um provedor sozinha, e a busca semântica é linear na memória.
- **Sem deduplicação de pedidos simultâneos.** Dois pedidos iguais que chegam juntos, com o cache vazio, chamam o provedor duas vezes.
- **Guardrails são heurísticos.** Regex não pega injeção parafraseada nem dado sensível fora dos formatos listados.
- **Chaves em variável de ambiente.** Não há rotação, expiração nem escopo por modelo. Pedido sem chave não tem limite de taxa.
- **Dia da cota em UTC.** O orçamento diário vira à meia-noite UTC.

## Roadmap

1. Streaming SSE no formato da OpenAI, com cota e cache acertados no fim do stream.
2. Catálogo de modelos em arquivo de configuração validado, com um teste de contrato opcional contra as APIs reais.
3. Embedder neural atrás da interface `Embedder`, medido com `npm run eval:semantic`.
4. Deduplicação de pedidos idênticos em voo.
5. Estado do disjuntor compartilhado no Redis.
6. Avaliação de qualidade da resposta quando o fallback troca de modelo.

## Estrutura

```text
src/
  app.ts               rotas Fastify e validação do corpo
  chat/handle-chat.ts  o caminho do pedido, de ponta a ponta
  routing/             cadeia de fallback e disjuntor
  cache/               cache exato, cache semântico e embedder
  quota/               limite por minuto e orçamento diário
  guardrails/          redação e bloqueio
  providers/           adaptadores OpenAI, Anthropic, Gemini, Groq e mock
  metrics/             contadores, Prometheus e janela de latência
  observability/       OpenTelemetry e Langfuse
  store/               Redis e memória atrás da mesma interface
  benchmark/           carga do teste e métricas da avaliação
scripts/               load-test.ts e eval-semantic.ts
eval/                  pares rotulados e resultado da avaliação
benchmark/             último relatório do teste de carga
docs/                  auditoria do repositório
```

## Licença

[MIT](LICENSE).
