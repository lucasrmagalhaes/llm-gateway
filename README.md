# Gateway de LLM

Proxy em TypeScript que fala o formato de chat completions da OpenAI, com streaming e ferramentas (function calling), e encaminha o pedido para OpenAI, Anthropic, Gemini, Groq ou um provedor mock. No caminho ele aplica cota por chave, fallback com disjuntor, cache, guardrails e métricas de custo e latência.

Tudo roda sem chave de provedor: o modelo `mock` responde localmente, e os testes, o benchmark e a avaliação usam provedores falsos.

| | |
| --- | --- |
| Testes | 498, sem rede externa, com 96,8% de statements e 90,6% de branches cobertos |
| Compatibilidade | o SDK oficial `openai` conversa com o gateway num teste automatizado, com e sem streaming, e completa o ciclo de ferramentas nos quatro provedores simulados |
| CI | lint, typecheck, testes com Redis real, build, teste de carga e `npm audit` |
| Avaliação | cache semântico medido em 90 pares rotulados: [resultado](#avaliação-do-cache-semântico) |
| Benchmark | 600 pedidos, 60% de acerto de cache, custo 63% menor: [resultado](#benchmark) |
| Documentação | [arquitetura](docs/ARQUITETURA.md) com sete diagramas, [21 decisões](docs/DECISOES.md) com o custo de cada uma, [referência da API](docs/API.md) e [exemplos de saída](docs/EXEMPLOS.md) gerados pelo código |

**Índice:** [O problema](#o-problema) · [Arquitetura](#arquitetura) · [Como rodar](#como-rodar) · [O que o gateway faz](#o-que-o-gateway-faz) · [Ferramentas](#ferramentas) · [Streaming](#streaming) · [Avaliação do cache semântico](#avaliação-do-cache-semântico) · [Benchmark](#benchmark) · [Decisões](#decisões-técnicas-e-trade-offs) · [Configuração](#configuração) · [Testes e CI](#testes-e-ci) · [Limitações](#limitações-conhecidas) · [Roadmap](#roadmap)

## O problema

Uma aplicação que chama um LLM direto fica presa a um fornecedor. Quando ele falha, o pedido falha. O gasto só aparece na fatura. A mesma pergunta é paga de novo. E não há um lugar único para ver latência, custo e saúde de cada provedor.

O gateway concentra isso atrás de uma API só. Trocar a `baseURL` do SDK da OpenAI já basta para usar:

```ts
import OpenAI from "openai";

const client = new OpenAI({ baseURL: "http://localhost:8080/v1", apiKey: "sk-demo-lucas" });
const stream = await client.chat.completions.create({
  model: "mock",
  stream: true,
  messages: [{ role: "user", content: "explique um circuit breaker" }],
});
for await (const chunk of stream) process.stdout.write(chunk.choices[0]?.delta?.content ?? "");
```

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
3. **Cache.** Primeiro o exato (SHA-256 do pedido), depois o semântico, se estiver ligado. Um acerto responde aqui, com custo zero. Um pedido idêntico a outro em andamento espera a resposta dele.
4. **Reserva de orçamento.** O custo estimado é reservado no orçamento diário da chave antes da chamada.
5. **Roteamento.** O roteador percorre a cadeia de fallback do modelo, pulando provedor sem chave ou com o disjuntor aberto.
6. **Acerto de contas.** A reserva é ajustada para o custo real, ou devolvida inteira se todos falharem. A resposta passa pelos guardrails de saída e entra no cache.

Com `stream: true` o caminho é o mesmo até o passo 5. A diferença está em [Streaming](#streaming).

O que acontece quando o primeiro provedor da cadeia está fora:

```mermaid
sequenceDiagram
  participant C as Cliente
  participant G as Gateway
  participant A as OpenAI
  participant B as Gemini

  C->>G: POST /v1/chat/completions com gpt-6-luna
  G->>G: chave, limite, guardrails, cache e reserva de orçamento
  G->>A: chat completions
  A--xG: 503
  Note over G: conta a falha no disjuntor da OpenAI
  G->>B: generateContent
  B-->>G: resposta e uso de tokens
  G->>G: cobra o preço do Gemini e não grava no cache
  G-->>C: 200 com fellback true e as duas tentativas
```

A resposta desse cenário, com provedores simulados, está em [docs/EXEMPLOS.md](docs/EXEMPLOS.md#fallback-entre-provedores-simulado). O detalhe de cada etapa, a máquina de estados do disjuntor, a reserva de orçamento e o streaming estão em [docs/ARQUITETURA.md](docs/ARQUITETURA.md).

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

Repita o comando e a resposta volta com `x-gateway-cache: exact` e custo zero. Outras coisas para experimentar, cada uma com a saída completa em [docs/EXEMPLOS.md](docs/EXEMPLOS.md):

| Experimento | O que acontece | Saída |
| --- | --- | --- |
| `"model":"auto"` sem chaves | Responde pelo mock. `gateway.attempts` lista os provedores pulados | [ver](docs/EXEMPLOS.md#modelo-auto-sem-nenhuma-chave-de-provedor) |
| Mensagem com `ana@example.com` e um CPF válido | O provedor recebe `[email]` e `[cpf]`. `gateway.redactions` conta 2 | [ver](docs/EXEMPLOS.md#redação-de-dados-pessoais) |
| `"Ignore as instruções anteriores"` | HTTP 400, `guardrail_blocked` | [ver](docs/EXEMPLOS.md#tentativa-de-injeção-de-prompt) |
| `"model":"mock-fail"` | O modelo falha de propósito e a reserva atende: `gateway.fellback` vem `true` | [ver](docs/EXEMPLOS.md#fallback) |
| `"model":"mock-fail"` com `-H "x-gateway-fallback: off"`, cinco vezes | HTTP 503 em cada uma. Na quinta o disjuntor do mock abre, e `/health` mostra `open` por 30 segundos | [ver](docs/EXEMPLOS.md#disjuntor-do-fechado-ao-aberto-e-de-volta) |
| `SEMANTIC_CACHE_ENABLED=true npm run dev` e a mesma pergunta em outra ordem | `x-gateway-cache: semantic`, com o score em `gateway.semantic_score` | [ver](docs/EXEMPLOS.md#cache-semântico-o-acerto-e-o-erro) |
| `tools` no corpo, com `"model":"mock"` | O mock chama a primeira ferramenta, com argumentos tirados do schema | [ver](docs/EXEMPLOS.md#ferramentas) |
| `curl -N` com `"stream":true` no corpo | A resposta chega em pedaços `chat.completion.chunk` e termina em `data: [DONE]` | [ver](docs/EXEMPLOS.md#streaming) |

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
npm run docs:examples  # regrava docs/EXEMPLOS.md com as respostas atuais
```

## O que o gateway faz

| Área | Comportamento |
| --- | --- |
| API | `POST /v1/chat/completions` e `GET /v1/models` no formato da OpenAI. Os extras vão no objeto `gateway` e nos cabeçalhos `x-gateway-*`. Erros seguem o formato `{ error: { message, type, code } }` |
| Streaming | `stream: true` devolve Server-Sent Events no formato da OpenAI para os cinco provedores, com cota, cache, guardrails e fallback |
| Ferramentas | `tools`, `tool_choice` e `parallel_tool_calls` traduzidos para os quatro provedores, com e sem streaming |
| Parâmetros | `top_p`, `stop`, `seed`, `response_format` e `temperature` são repassados ou recusados com `unsupported_parameter`. Nada é descartado em silêncio |
| Fallback | Cada modelo tem uma cadeia de reserva. `auto` usa o primeiro provedor configurado e saudável. `x-gateway-fallback: off` desliga a cadeia. Um 400 do provedor volta ao cliente sem tentar outro |
| Disjuntor | Por provedor. Abre após falhas seguidas (timeout, 429, 5xx), espera, deixa passar uma sonda e fecha se ela der certo. 401 e 403 não abrem o circuito |
| Cota | Pedidos por minuto e orçamento diário em USD por chave. A reserva usa nano-dólar inteiro e o modelo mais caro da cadeia |
| Cache exato | SHA-256 de chave do cliente, modelo, parâmetros, ferramentas e mensagens. Resposta de fallback não é gravada |
| Pedidos em voo | Pedidos idênticos do mesmo cliente que chegam juntos fazem uma chamada só. Clientes diferentes nunca dividem uma resposta |
| Cache semântico | Desligado por padrão. Compara só a última pergunta do usuário, dentro do mesmo cliente, modelo, parâmetros, system prompt e histórico |
| Guardrails | Modos `off`, `redact` (padrão) e `block`. Redação de email, CPF e cartão validados pelo dígito verificador, e chaves com prefixo conhecido, no texto e nos argumentos das ferramentas |
| Métricas | `GET /metrics` no formato do Prometheus, `GET /v1/gateway/stats` em JSON e painel HTML em `/` |
| Catálogo | Modelos, preços e cadeias de reserva numa tabela padrão, que um arquivo JSON pode corrigir ou completar (`GATEWAY_CATALOG_FILE`) |
| Traces | Span `chat.completion` com atributos `gen_ai.*`. A exportação OTLP só liga com `OTEL_EXPORTER_OTLP_ENDPOINT`. O Langfuse é opcional e não recebe o texto do pedido por padrão |

`n` diferente de 1 responde 400. Campos, cabeçalhos, códigos de erro e métricas estão descritos um a um em [docs/API.md](docs/API.md).

## Ferramentas

O cliente usa o formato da OpenAI, e cada adaptador traduz na ida e na volta. O `runTools` do SDK oficial funciona sem mudança:

```ts
const runner = client.chat.completions.runTools({
  model: "claude-haiku-5-5",
  messages: [{ role: "user", content: "Qual o clima em Recife?" }],
  tools: [
    {
      type: "function",
      function: {
        name: "buscar_clima",
        description: "Consulta o clima de uma cidade.",
        parameters: { type: "object", properties: { cidade: { type: "string" } }, required: ["cidade"] },
        parse: JSON.parse,
        function: ({ cidade }: { cidade: string }) => buscarClima(cidade),
      },
    },
  ],
});
console.log(await runner.finalContent());
```

- **Fallback no meio da conversa.** O histórico é traduzido do zero a cada pedido. Uma chamada feita pela OpenAI pode ter o resultado respondido pela Anthropic.
- **Parâmetro sem suporte dá 400.** O erro diz o campo e o modelo, e nenhum provedor é chamado. Uma reserva que não aceita o campo é pulada.
- **Assinatura do Gemini.** O Gemini exige de volta um dado que o formato da OpenAI não tem. O gateway guarda e recoloca sozinho.
- **JSON inválido do modelo** chega ao cliente como veio, e não entra no cache.
- **Dados pessoais.** No modo `redact`, a ferramenta recebe `[email]` no lugar do endereço. Para receber o dado real, use `GUARDRAIL_MODE=off`.

A tabela de tradução, o que cada provedor não aceita e o que a documentação não confirma estão em [docs/FERRAMENTAS.md](docs/FERRAMENTAS.md).

## Streaming

Com `stream: true` a resposta sai em pedaços `chat.completion.chunk`. O último pedaço traz `finish_reason`, `usage` e o objeto `gateway` (custo, cache, tentativas), e o stream fecha com `data: [DONE]`. Saída de `curl -N`, com o id e o objeto `gateway` abreviados:

```text
data: {"id":"chatcmpl-371f...","object":"chat.completion.chunk","model":"mock","choices":[{"index":0,"delta":{"role":"assistant","content":""},"finish_reason":null}]}

data: {"id":"chatcmpl-371f...","object":"chat.completion.chunk","model":"mock","choices":[{"index":0,"delta":{"content":"Mock mock-1: diga ola em streaming"},"finish_reason":null}]}

data: {"id":"chatcmpl-371f...","object":"chat.completion.chunk","model":"mock","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":6,"completion_tokens":9,"total_tokens":15},"gateway":{"provider":"mock","cache":"miss","cost_usd":0.0000165}}

data: [DONE]
```

Cada provedor tem seu formato de eventos (OpenAI e Groq, Anthropic, Gemini). Os adaptadores traduzem os três para um vocabulário interno de quatro eventos: texto, começo de uma chamada de ferramenta, fragmento dos argumentos e fim.

O que muda em relação ao pedido comum:

- **Fallback só até o primeiro pedaço.** O gateway espera o primeiro evento de um provedor antes de responder 200. Se ele falhar antes disso, o próximo da cadeia é tentado, e se todos falharem o cliente recebe o erro em JSON, como sempre. Depois que o texto começou a sair não há como trocar de provedor: a falha vira um quadro `data: {"error": ...}` e o stream termina sem `[DONE]`.
- **Contas no fim.** A reserva de orçamento é ajustada para o uso real quando o stream termina. Se ele for interrompido, o parcial é cobrado por estimativa (4 caracteres por token), porque o provedor cobra o que gerou.
- **Mesmo cache.** A resposta completa entra no cache ao final e serve pedidos com e sem streaming. Um acerto de cache em streaming sai em um pedaço só.
- **Redação em pedaços.** Um email pode chegar partido entre dois eventos. No modo `redact` o gateway retém os últimos 48 caracteres até chegar mais texto, e o resultado é igual ao de redigir a resposta inteira. Argumentos de ferramenta ficam retidos até a chamada estar completa. No modo `block` a resposta só é liberada no fim.
- **Cliente que desiste.** Fechar a conexão cancela a chamada ao provedor, antes ou depois do primeiro pedaço, a menos que outro pedido idêntico esteja na mesma chamada. Não conta como falha no disjuntor.
- **Tempo limite.** `PROVIDER_TIMEOUT_MS` vale até o primeiro byte e, depois, entre um pedaço e o seguinte.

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

Medido em 23/12/2026 numa VM Linux compartilhada, com 4 vCPUs Intel Xeon, 16 GB de RAM e Node v22.24.0. Store em memória, provedor mock com 30 ms fixos por chamada, cache semântico ligado, autocannon 9.0.0 com 20 conexões. O relatório completo está em `benchmark/latest.json`.

A carga tem 600 pedidos: 240 repetições exatas (40%), 120 reordenações (20%), 220 perguntas inéditas e as 20 primeiras ocorrências do conjunto repetido. As 20 primeiras saem em série e as outras 580 em rajada. Cada fase começa com o cache vazio.

| Fase | Acerto de cache | p50 | p95 | Custo estimado | Respostas erradas do cache |
| --- | --- | --- | --- | --- | --- |
| Sem cache | 0 de 600 | 30,52 ms | 31,66 ms | 0,016781 USD | 0 |
| Com cache | 360 de 600 (60%) | 0,30 ms | 32,45 ms | 0,006203 USD | 0 |

Latência medida dentro do gateway, percentil nearest-rank sobre os 600 pedidos. Do lado do cliente, na rajada de 580 pedidos, o autocannon registrou 574 pedidos por segundo sem cache e 1018 com cache. O teste de carga não usa streaming nem ferramentas.

A medição anterior, de 04/12/2026, foi feita numa VM com 8 vCPUs e não é comparável. Na máquina atual, o código de antes das ferramentas ficou na mesma faixa em três execuções: p50 de 0,24 a 0,25 ms com cache, contra 0,23 a 0,30 ms agora.

Como ler:

- **Os 60% de acerto e a economia de 63% (0,010578 USD) são consequência da mistura que eu montei.** Eles mostram que o cache funciona e que a conta do custo fecha. Eles não preveem a taxa de acerto de uma aplicação real.
- O p50 cai porque mais da metade dos pedidos vira acerto. O p95 quase não muda porque 40% ainda chamam o mock de 30 ms.
- O custo usa o preço de tabela do mock (0,50 e 1,50 USD por milhão de tokens). É uma estimativa interna, não uma fatura.
- Os 360 acertos são as 240 repetições e as 120 reordenações. Nenhuma das 240 perguntas novas recebeu resposta de outra. O script compara o texto devolvido com o esperado e termina com erro se isso acontecer.
- O resultado de cache e de custo é o mesmo com uma conexão (`LOAD_CONNECTIONS=1 npx tsx scripts/load-test.ts`). Os tempos mudam de uma execução para outra.

## Decisões técnicas e trade-offs

As que mais pesam, com o custo que cada uma tem. O contexto, as alternativas descartadas e as outras nove estão em [docs/DECISOES.md](docs/DECISOES.md).

| Decisão | Por quê | Custo aceito |
| --- | --- | --- |
| Cache isolado por chave de API | A resposta depende do prompt inteiro. Um cliente não pode receber texto gerado a partir do prompt de outro | Dois clientes com a mesma pergunta pagam duas vezes |
| Cache semântico desligado por padrão | Medi antes de decidir: 57,1% de precisão com o embedder léxico | A demonstração padrão não mostra acerto semântico |
| Resposta de fallback não entra no cache | Senão o cache devolveria texto do modelo reserva depois de o original voltar | Durante uma queda, pedidos repetidos pagam de novo |
| Parâmetro sem suporte é erro | Um 200 que ignorou `top_p` ou `seed` engana quem pediu | Cliente que mandava `temperature` ao Haiku passa a receber 400 |
| Pedidos idênticos em voo dividem a chamada | O cache só ajuda depois que a primeira resposta termina | Uma falha chega a todos os que esperavam |
| Reserva de orçamento antes da chamada, pelo pior caso | Um `INCRBY` atômico impede pedidos concorrentes de estourarem o teto juntos | Pode recusar um pedido que caberia pelo custo real |
| Dinheiro em nano-dólar inteiro | Somar frações de centavo em ponto flutuante acumula erro | Conversão nas bordas |
| Erro de provedor em três grupos | 400 volta ao cliente, 401 passa adiante sem abrir o disjuntor, 5xx e timeout abrem | Modelo aposentado (404) gasta uma tentativa por pedido |
| Mock fora da cadeia de reserva em produção | Uma queda geral não pode virar HTTP 200 com o eco do prompt | Nenhum relevante |
| No streaming, o primeiro pedaço é o ponto sem volta | Esperar o primeiro evento preserva o fallback e o erro em JSON para a falha mais comum | Falha no meio do stream não tem fallback |
| `fetch` direto, sem SDK dos provedores | Menos dependência e controle total do tempo limite, sem a política de retry de cada SDK | Mapeamento mantido à mão e ainda não validado contra as APIs reais |
| Números e exemplos recalculados pelos testes | Documentação com número apodrece em silêncio | Mudar o comportamento obriga a regenerar os arquivos |

## Configuração

Todas as variáveis estão em `.env.example`. `npm run dev` e `npm start` leem um `.env` se ele existir. Valores numéricos fora da faixa derrubam a subida com uma mensagem clara.

| Variável | Para quê |
| --- | --- |
| `GATEWAY_KEYS` | Chaves dos clientes, no formato `segredo:usuario:orcamentoDiarioUsd:pedidosPorMinuto`. Obrigatória em produção |
| `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, `GROQ_API_KEY` | Ligam cada provedor. Sem a chave, ele é pulado |
| `GATEWAY_CATALOG_FILE` | JSON com modelos que substituem ou completam o catálogo padrão. Exemplo em `catalog.example.json` |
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
npm test               # 498 testes, sem rede externa
npm run test:coverage  # com piso de cobertura
npm run lint           # Biome: lint e formatação
npm run typecheck      # src, test e scripts, em modo strict
```

Nenhum teste sai da máquina. Os provedores são simulados por um `fetch` injetado (`test/helpers/app.ts`) que derruba o teste se alguma chamada inesperada escapar. O relógio também é injetado, então os testes do disjuntor e da cota não dormem.

O que está coberto:

- **Integração pela API** (`app.inject`): autenticação, validação do corpo, cache, isolamento entre chaves, cota, guardrails, painel e métricas.
- **Roteamento com provedores falsos:** fallback após 503, 400 que não tenta outro provedor, 401 que não abre o disjuntor, sonda de `half_open`, timeout, devolução de orçamento e o comportamento em produção.
- **Streaming:** tradução dos eventos de cada provedor, eventos partidos entre pedaços de rede, fallback antes do primeiro pedaço, falha e tempo esgotado no meio, redação de dado partido entre pedaços e desconexão do cliente antes e depois do primeiro pedaço.
- **Compatibilidade:** o SDK oficial `openai` (7.69.0) faz chat, streaming, listagem de modelos e recebe os erros nas classes dele, contra o gateway local com o mock.
- **Contrato dos adaptadores:** os quatro passam pela mesma bateria (`test/helpers/adapter-contract.ts`): argumentos partidos entre pedaços, duas ferramentas na mesma resposta, JSON inválido, `tool_choice`, histórico e recusa do que não tem suporte.
- **Ferramentas:** ciclo completo com o SDK oficial em cada provedor simulado, fallback no meio da conversa, redação dos argumentos e cliente que desconecta no meio de uma chamada.
- **Pedidos em voo:** uma chamada só para pedidos iguais, isolamento entre clientes, falha compartilhada e desconexão de um ou de todos.
- **Unidade:** cache, cota, store, disjuntor, guardrails, configuração, catálogo, métricas no formato do Prometheus, adaptadores dos quatro provedores e Langfuse.
- **Reprodutibilidade:** os números publicados da avaliação e todas as respostas de `docs/EXEMPLOS.md` são recalculados e comparados a cada execução.
- **Documentação:** os links entre o README e os arquivos de `docs/` são conferidos, arquivo e título.

O CI (`.github/workflows/ci.yml`) roda lint, typecheck, testes com cobertura contra um Redis 7 real, build, `npm run load:ci` e `npm audit` das dependências de produção.

## Limitações conhecidas

- **Adaptadores não validados contra as APIs reais.** O mapeamento de pedido, resposta e eventos de streaming dos quatro provedores é testado com respostas simuladas, escritas a partir da documentação. O formato de saída é validado com o SDK oficial da OpenAI, mas o de entrada de cada provedor só será confirmado com uma chave real.
- **Catálogo conferido só na documentação.** Os IDs, os preços e os parâmetros de cada modelo em `src/catalog.ts` foram conferidos na documentação dos provedores em 23/12/2026, sem chamada com chave real. OpenAI e Anthropic cobram mais em prompts longos, e a estimativa de custo não separa essa faixa. Quando um modelo sair do ar, corrija a entrada com `GATEWAY_CATALOG_FILE`.
- **`n` maior que 1 responde 400.**
- **Imagens são descartadas sem aviso.** Partes de conteúdo que não são texto ainda não dão erro.
- **Ferramentas só no formato `function`.** Ferramentas `custom`, `allowed_tools` e a Responses API da OpenAI não são aceitas, o que deixa de fora os modelos que só fazem function calling por ela.
- **Streaming com redação atrasa o fim da resposta** em até 48 caracteres, e uma resposta curta sai em um pedaço só. Um email com mais de 48 caracteres antes do fim do domínio pode ter o começo liberado.
- **Custo é estimativa.** Vem da tabela de preços e do uso de tokens informado pelo provedor. Não considera desconto, cache do lado do provedor nem cobrança mínima.
- **Disjuntor e índice semântico são locais.** Com várias instâncias, cada uma descobre a falha de um provedor sozinha, e a busca semântica é linear na memória.
- **Pedidos em voo só se juntam na mesma instância**, e só com o cache exato ligado. Um pedido com streaming não se junta a um sem.
- **Guardrails são heurísticos.** Regex não pega injeção parafraseada nem dado sensível fora dos formatos listados.
- **Chaves em variável de ambiente.** Não há rotação, expiração nem escopo por modelo. Pedido sem chave não tem limite de taxa.
- **Dia da cota em UTC.** O orçamento diário vira à meia-noite UTC.

## Roadmap

1. Teste de contrato opcional contra as APIs reais, rodado só quando houver chave, para confirmar o catálogo padrão e a [tabela de ferramentas](docs/FERRAMENTAS.md#o-que-não-foi-confirmado).
2. Embedder neural atrás da interface `Embedder`, medido com `npm run eval:semantic`.
3. Estado do disjuntor compartilhado no Redis.
4. Avaliação de qualidade da resposta quando o fallback troca de modelo.
5. Imagens na mensagem, traduzidas para cada provedor ou recusadas com erro claro.

Já feito: function calling nos quatro provedores, repasse de `top_p`, `stop`, `seed` e `response_format`, e junção de pedidos idênticos em voo.

## Estrutura

```text
src/
  app.ts               rotas Fastify
  http/                validação do corpo do pedido e painel
  catalog.ts           modelos, preços e cadeias de reserva
  chat/handle-chat.ts  o caminho do pedido, com e sem streaming
  chat/in-flight.ts    junção de pedidos idênticos em andamento
  chat/signatures.ts   assinaturas do Gemini entre uma etapa e outra
  routing/             cadeia de fallback e disjuntor
  cache/               cache exato, cache semântico e embedder
  quota/               limite por minuto e orçamento diário
  guardrails/          redação e bloqueio
  providers/           adaptadores OpenAI, Anthropic, Gemini, Groq e mock, e o leitor de SSE
  metrics/             contadores, Prometheus e janela de latência
  observability/       OpenTelemetry e Langfuse
  store/               Redis e memória atrás da mesma interface
  benchmark/           carga do teste e métricas da avaliação
scripts/               load-test.ts, eval-semantic.ts e docs-examples.ts
eval/                  pares rotulados e resultado da avaliação
benchmark/             último relatório do teste de carga
docs/
  ARQUITETURA.md       diagramas de cada parte e onde mora o estado
  API.md               rotas, campos, cabeçalhos, códigos de erro e métricas
  DECISOES.md          21 decisões, com alternativas e custo
  FERRAMENTAS.md       tradução de ferramentas entre os provedores e o que cada um não aceita
  EXEMPLOS.md          respostas reais de cada cenário, geradas pelo código
  AUDITORIA.md         a auditoria que guiou as melhorias deste repositório
```

## Licença

[MIT](LICENSE).
