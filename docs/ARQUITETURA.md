# Arquitetura

Como o gateway é organizado por dentro, com um diagrama para cada parte que tem regra própria: o caminho do pedido, o roteamento, o disjuntor, o orçamento, o cache e o streaming. O [README](../README.md) dá a visão geral, [DECISOES.md](DECISOES.md) explica por que cada coisa é assim, e [EXEMPLOS.md](EXEMPLOS.md) mostra as respostas reais de cada cenário descrito aqui.

- [Componentes](#componentes)
- [Caminho de um pedido](#caminho-de-um-pedido)
- [Roteamento e classificação de erros](#roteamento-e-classificação-de-erros)
- [Disjuntor](#disjuntor)
- [Orçamento](#orçamento)
- [Cache](#cache)
- [Streaming](#streaming)
- [Onde mora o estado](#onde-mora-o-estado)
- [Pontos de extensão](#pontos-de-extensão)
- [Como isso é testado](#como-isso-é-testado)

## Componentes

```mermaid
flowchart TB
  subgraph http [Camada HTTP]
    app["app.ts e http/chat-request.ts: rotas, validação com zod, erros no formato OpenAI"]
  end
  subgraph nucleo [Caminho do pedido]
    chat["chat/handle-chat.ts: orquestra as etapas"]
    voo["chat/in-flight.ts: junta pedidos idênticos"]
    guard["guardrails: redação e bloqueio"]
    cache["cache: exato e semântico"]
    budget["quota/budget.ts: limite por minuto e orçamento diário"]
    router["routing/router.ts: cadeia de fallback"]
    breaker["routing/circuit-breaker.ts: um disjuntor por provedor"]
  end
  subgraph provedores [Adaptadores]
    openai["openai.ts, groq.ts e deepseek.ts"]
    anthropic["anthropic.ts"]
    gemini["gemini.ts"]
    mock["mock.ts"]
    sse["sse.ts: leitor de Server-Sent Events"]
  end
  subgraph apoio [Apoio]
    catalog["catalog.ts: modelos, preços e reservas"]
    store[("store: Redis ou memória")]
    metrics["metrics: contadores e histograma"]
    obs["observability: OpenTelemetry e Langfuse"]
  end

  app --> chat
  chat --> voo
  chat --> guard
  chat --> cache
  chat --> budget
  chat --> router
  router --> breaker
  router --> openai
  router --> anthropic
  router --> gemini
  router --> mock
  openai --> sse
  anthropic --> sse
  gemini --> sse
  chat --> metrics
  chat --> obs
  router --> catalog
  cache --> store
  budget --> store
```

O arquivo `src/app.ts` monta tudo isso numa função só, `buildApp`, que recebe o ambiente, o store, o `fetch` e o relógio como parâmetros. Não há singleton nem estado global: cada chamada de `buildApp` cria um gateway independente. É isso que permite aos testes subir dezenas de gateways com provedores falsos no mesmo processo.

| Módulo | Responsabilidade | Depende de |
| --- | --- | --- |
| `app.ts` | Rotas, tradução de erro para o formato da OpenAI, desconexão do cliente | tudo abaixo |
| `chat/handle-chat.ts` | A ordem das etapas, com e sem streaming, e o acerto de contas no fim | guardrails, cache, budget, router, metrics |
| `http/chat-request.ts` | Valida o corpo e o histórico de ferramentas, e recusa campo desconhecido | zod |
| `chat/in-flight.ts` | Junta pedidos idênticos e transmite um stream a vários clientes | nada |
| `chat/call-state.ts` | Guarda a assinatura do Gemini e o raciocínio da Anthropic de cada chamada, por cliente | store |
| `routing/router.ts` | Monta a cadeia de modelos e percorre até um atender | catalog, circuit-breaker, providers |
| `routing/circuit-breaker.ts` | Máquina de estados por provedor | relógio |
| `cache/cache.ts` | Chave do cache exato, escopo e busca do semântico | store, embedder |
| `quota/budget.ts` | Contador por minuto e gasto diário em nano-dólar | store, relógio |
| `guardrails/guardrails.ts` | Regex de redação e de injeção, e o redator de stream | nada |
| `providers/*.ts` | Traduz o pedido interno para cada API e a resposta de volta | `fetch` |
| `catalog.ts` | Tabela de modelos, preços e cadeias de reserva, com sobreposição por arquivo | zod |
| `metrics/metrics.ts` | Contadores, histograma e a janela usada no painel | nada |

## Caminho de um pedido

Pedido sem streaming, do início ao fim. As setas tracejadas são as respostas.

```mermaid
sequenceDiagram
  autonumber
  participant C as Cliente
  participant G as Gateway
  participant S as Store
  participant K as Cache
  participant R as Roteador
  participant P as Provedor

  C->>G: POST /v1/chat/completions
  G->>G: confere a chave e valida o corpo
  G->>S: INCRBY do contador do minuto
  S-->>G: pedidos neste minuto
  Note over G: acima do limite, responde 429 rpm_exceeded
  G->>G: guardrails de entrada
  Note over G: injeção ou texto grande demais, responde 400
  G->>K: procura pelo hash do pedido
  alt acerto de cache
    K-->>G: resposta guardada
    G-->>C: 200 com x-gateway-cache exact e custo zero
  else falha de cache
    K-->>G: nada
    G->>S: INCRBY da reserva no gasto do dia
    Note over G,S: se passar do orçamento, desfaz e responde 429 budget_exceeded
    G->>R: cadeia de modelos do pedido
    R->>P: chamada com tempo limite
    P-->>R: resposta e uso de tokens
    R-->>G: resultado, modelo que atendeu e tentativas
    G->>G: guardrails de saída
    G->>S: ajusta a reserva para o custo real
    G->>K: grava, se não foi fallback
    G-->>C: 200 com usage e o objeto gateway
  end
```

Pontos que o diagrama não mostra:

- **A ordem importa.** O limite por minuto vem antes dos guardrails para um cliente abusivo não gastar CPU com regex. Os guardrails vêm antes do cache para o texto redigido ser o que entra na chave e o que é guardado. O cache vem antes da reserva porque um acerto não custa nada.
- **Pedidos idênticos dividem o trecho entre o cache e a gravação.** O segundo pedido da mesma chave espera o resultado do primeiro e não faz reserva. O limite por minuto e os guardrails de entrada valem para cada um.
- **Parâmetro sem suporte** é conferido depois dos guardrails e antes do cache, contra o modelo pedido. A regra está em [FERRAMENTAS.md](FERRAMENTAS.md#parâmetro-sem-suporte).
- **Se o roteador falhar, a reserva é devolvida**, menos o que o provedor informou ter gasto antes de falhar, e o erro sobe para `app.ts`, que o traduz para JSON.
- **Métricas, spans e Langfuse** são registrados nos dois desfechos. O span do pedido nasce antes da leitura do corpo, e o roteador avisa a telemetria de cada tentativa, que vira um span filho. O envio ao Langfuse e aos collectors não bloqueia a resposta, e um erro nele não chega ao cliente. Detalhes em [OBSERVABILIDADE.md](OBSERVABILIDADE.md).

## Roteamento e classificação de erros

O roteador recebe uma cadeia de modelos. Para o modelo `gpt-6-luna` do catálogo padrão ela é `gpt-6-luna`, `gemini-3.5-flash-lite`, `gpt-oss-120b`, `claude-sonnet-5-6`, `deepseek-flash` e, fora de produção, `mock`. No modelo `auto` a `deepseek-flash` vem primeiro. O cabeçalho `x-gateway-fallback: off` reduz a cadeia ao modelo pedido, e uma lista de ids no mesmo cabeçalho acrescenta modelos ao fim.

```mermaid
flowchart TD
  inicio([Próximo modelo da cadeia]) --> aceita{Aceita os parâmetros?}
  aceita -- não --> pula0[Registra skipped_unsupported] --> inicio
  aceita -- sim --> conf{Provedor tem chave?}
  conf -- não --> pula1[Registra skipped_unconfigured] --> inicio
  conf -- sim --> circ{Disjuntor deixa passar?}
  circ -- não --> pula2[Registra skipped_circuit_open] --> inicio
  circ -- sim --> chama[Chama o provedor]
  chama --> ok{Respondeu?}
  ok -- sim --> sucesso([Fecha o disjuntor e devolve a resposta])
  ok -- não --> desistiu{Cliente desconectou?}
  desistiu -- sim --> c499([499 client_closed, sem contar falha])
  desistiu -- não --> tipo{Tipo do erro}
  tipo -- "400 ou 422" --> e400([400 upstream_rejected, sem tentar outro])
  tipo -- "401, 403 ou 404" --> semabrir[Não conta para o disjuntor] --> inicio
  tipo -- "408, 429, 5xx, rede ou tempo esgotado" --> conta[Conta falha no disjuntor] --> inicio
  inicio -- cadeia acabou --> e503([503 providers_unavailable])
```

A regra está em `classifyHttpStatus` (`src/errors.ts`) e em `runChain` (`src/routing/router.ts`):

| Resposta do provedor | Tenta o próximo? | Conta para o disjuntor? | Motivo |
| --- | --- | --- | --- |
| 400, 422 | não | não | O pedido está errado. Outro provedor repetiria o erro, e o cliente precisa saber |
| 400 com `failed_generation` (Groq) | sim | não | O modelo errou a chamada de ferramenta. O pedido está certo |
| 401, 403, 404 | sim | não | Chave ou modelo errado é problema de configuração, não de saúde do provedor |
| 408, 429, 5xx | sim | sim | Instabilidade ou limite do provedor |
| Erro de rede, tempo esgotado | sim | sim | Idem |
| Cliente fechou a conexão | não | não | Ninguém falhou |

Um pedido conta como **fallback** quando a resposta não veio de onde o cliente pediu. Para o modelo `auto`, pular provedor sem chave é o funcionamento normal: só conta se um candidato anterior falhou ou estava com o circuito aberto. Essa distinção decide o cache, porque resposta de fallback não é gravada.

## Disjuntor

Um por provedor, na memória da instância. Os parâmetros são `CIRCUIT_FAILURE_THRESHOLD` (padrão 5) e `CIRCUIT_RESET_MS` (padrão 30 000).

```mermaid
stateDiagram-v2
  [*] --> closed
  closed --> closed: sucesso zera a contagem
  closed --> open: falhas seguidas chegam ao limite
  open --> half_open: passou o tempo de espera
  half_open --> closed: a sonda deu certo
  half_open --> open: a sonda falhou
  half_open --> half_open: sonda inconclusiva, a próxima tenta
```

- Em `closed`, só falhas **seguidas** contam. Um sucesso zera.
- Em `open`, o provedor é pulado sem chamada de rede.
- Em `half_open`, um pedido por vez serve de sonda. Enquanto ela não volta, os outros pedidos pulam o provedor.
- **Sonda inconclusiva** é a que recebe 400, 401, 403 ou 404, ou cujo cliente desconectou. Ela não diz nada sobre a saúde do provedor, então a vaga de sonda é devolvida e o estado não muda. Sem esse caso o disjuntor ficava preso em `half_open` até o processo reiniciar. Era um defeito da versão original, e hoje há teste para ele.

A sequência completa, com as respostas de `/health` em cada estado, está em [EXEMPLOS.md](EXEMPLOS.md#disjuntor-do-fechado-ao-aberto-e-de-volta).

## Orçamento

O gasto diário de cada chave é um contador inteiro em nano-dólar (1 USD = 1 000 000 000). A reserva acontece antes da chamada, com uma operação atômica do store.

```mermaid
flowchart TD
  est["Estima o pior caso: tokens do prompt mais max_tokens, ao preço do modelo mais caro da cadeia"]
  est --> incr["INCRBY gasto do dia, mais a reserva"]
  incr --> cabe{Total passou do orçamento?}
  cabe -- sim --> desfaz["INCRBY com o valor negativo"] --> r429([429 budget_exceeded])
  cabe -- não --> chama[Chama o provedor]
  chama --> fim{Como terminou?}
  fim -- resposta completa --> ajusta["Ajusta para o custo real: tokens informados pelo provedor"]
  fim -- todos falharam --> devolve[Devolve a reserva inteira]
  fim -- stream interrompido --> parcial["Ajusta para o parcial estimado: 4 caracteres por token"]
```

Por que incrementar antes e conferir depois, em vez de ler, conferir e gravar: com `INCRBY` não existe janela entre a leitura e a escrita. Dois pedidos concorrentes que juntos estourariam o teto não passam os dois. O custo é que a reserva usa o pior caso, então uma chave perto do limite pode ter um pedido recusado que caberia pelo custo real.

A chave do contador inclui o dia em UTC (`spend:<id>:2026-12-04`) e expira em 48 horas. O limite por minuto usa a mesma técnica, com uma chave por minuto.

## Cache

```mermaid
flowchart LR
  subgraph exato [Cache exato]
    direction TB
    e1["chave do cliente"] --> h1
    e2["modelo, temperatura, max_tokens, ferramentas e demais parâmetros"] --> h1
    e3["todas as mensagens"] --> h1
    h1[["SHA-256"]] --> k1[("store: exact:hash")]
  end
  subgraph sem [Cache semântico]
    direction TB
    s1["chave do cliente"] --> h2
    s2["modelo, temperatura, max_tokens"] --> h2
    s3["system prompt e histórico"] --> h2
    h2[["SHA-256 do contexto"]] --> filtro["só compara entradas com o mesmo contexto"]
    s4["última pergunta do usuário"] --> emb[["embedding de 384 dimensões"]] --> cos["cosseno contra as entradas filtradas"]
    filtro --> cos --> lim{"score acima do limiar?"}
  end
```

- **Exato.** O hash cobre tudo que muda a resposta, mais a identidade do cliente. Vive no store, então é compartilhado entre instâncias quando há Redis.
- **Semântico.** Só a última pergunta é comparada por semelhança. O resto precisa ser idêntico e entra num hash de contexto. A busca é linear sobre um vetor na memória da instância, limitado a `SEMANTIC_MAX_ENTRIES`. As entradas também são gravadas no store e recarregadas na subida.
- **Com ferramentas, só o exato.** Duas perguntas parecidas pedem a mesma ferramenta com argumentos diferentes.
- **O que não é gravado:** resposta de fallback, stream interrompido, resposta barrada pelo provedor, chamada de ferramenta com JSON inválido e qualquer pedido com `x-gateway-cache: off`.
- **Guardrails vêm antes.** A chave é calculada sobre o texto já redigido, e é o texto redigido que fica guardado.

## Streaming

O ponto central é o primeiro pedaço. Antes dele, o gateway ainda não respondeu nada ao cliente e pode trocar de provedor ou devolver um erro em JSON. Depois dele, a resposta já é um 200 em andamento.

```mermaid
sequenceDiagram
  participant C as Cliente
  participant G as Gateway
  participant A as Provedor A
  participant B as Provedor B

  C->>G: POST com stream true
  G->>G: chave, limite, guardrails, cache e reserva
  G->>A: abre o stream
  A--xG: 503 antes de qualquer evento
  Note over G: conta a falha de A e passa para o próximo
  G->>B: abre o stream
  B-->>G: primeiro evento
  Note over G: ponto sem volta, só agora responde 200
  G-->>C: 200 text/event-stream e o primeiro pedaço
  loop cada evento de B
    B-->>G: delta
    G->>G: redator retém o fim do texto
    G-->>C: pedaço já redigido
  end
  alt B termina normalmente
    B-->>G: evento final com uso de tokens
    G->>G: ajusta a reserva, grava no cache, registra métricas
    G-->>C: último pedaço com usage e gateway, depois DONE
  else B falha no meio
    B--xG: conexão cai ou tempo esgotado
    G->>G: cobra o parcial por estimativa
    G-->>C: texto retido, depois um quadro error, sem DONE
  else cliente desconecta
    C--xG: fecha a conexão
    G->>B: cancela a chamada
    G->>G: cobra o parcial, sem contar falha para B
  end
```

Detalhes de implementação:

- **Vocabulário interno.** Cada adaptador traduz o formato do provedor para quatro eventos: `delta` (texto), `tool_start` (id e nome da chamada), `tool_arguments` (fragmento dos argumentos) e `done` (motivo de parada e uso). O resto do gateway não sabe de qual provedor o stream veio.
- **Leitor de SSE próprio** (`src/providers/sse.ts`), que remonta eventos partidos entre pedaços de rede e aplica `PROVIDER_TIMEOUT_MS` até o primeiro byte e entre um pedaço e o seguinte.
- **Redator de stream.** Um email ou CPF pode chegar partido entre dois eventos. O `StreamRedactor` retém os últimos 48 caracteres até chegar mais texto, e retém mais quando um padrão está casando até o fim do buffer. O resultado é igual ao de redigir o texto inteiro, e um teste confere isso partindo o mesmo texto em pedaços de oito tamanhos diferentes, de 1 a 1000 caracteres.
- **Argumentos de ferramenta.** Com a redação ligada, ficam retidos até o fim e saem inteiros, porque um dado partido entre fragmentos só pode ser trocado com o JSON completo.
- **Um stream, vários clientes.** A classe `LiveStream` lê o provedor por conta própria e publica os eventos já redigidos. Cada cliente lê do começo e monta os próprios quadros. Quando um sai, os outros continuam. Quando o último sai, a chamada ao provedor é cancelada.
- **Acerto de contas à prova de abandono.** Como a leitura não depende de nenhum cliente, a reserva é ajustada exatamente uma vez, no fim ou no cancelamento.

## Onde mora o estado

| Estado | Onde fica | Compartilhado entre instâncias com Redis? | Sobrevive a reinício? |
| --- | --- | --- | --- |
| Contador de pedidos por minuto | store | sim | com Redis |
| Gasto diário por chave | store | sim | com Redis |
| Cache exato | store | sim | com Redis |
| Entradas do cache semântico | store, com índice em memória | parcialmente: cada instância carrega na subida e depois só vê o que ela mesma gravou | com Redis |
| Assinaturas do Gemini e raciocínio da Anthropic | store, por até 24 horas | sim | com Redis |
| Pedidos em voo | memória | não | não |
| Disjuntores | memória | não | não |
| Métricas e histograma | memória | não | não |
| Catálogo | memória, lido na subida | cada instância lê o mesmo arquivo | sim, é configuração |

Consequência prática para quem roda mais de uma instância: cota e cache exato se comportam como um sistema só, e cada instância descobre sozinha que um provedor caiu. Compartilhar o disjuntor está no roadmap.

## Pontos de extensão

| Para | Implemente ou edite | Tamanho do trabalho |
| --- | --- | --- |
| Novo modelo de um provedor já suportado | Uma entrada no arquivo de `GATEWAY_CATALOG_FILE` | Sem código |
| Novo provedor compatível com a API da OpenAI | `groq.ts` e `deepseek.ts` são o modelo: poucas linhas reaproveitando `openai-format.ts` | Pequeno |
| Novo provedor com API própria | A interface `Provider` de `src/types.ts`: `isConfigured`, `unsupported`, `ignored`, `complete` e `stream` | Um arquivo de até 310 linhas. `describeAdapterContract`, de `test/helpers/adapter-contract.ts`, traz os testes que ele precisa passar |
| Embedder neural | A interface `Embedder` de `src/cache/embeddings.ts`: `dimensions` e `embed` | Hoje `embed` é síncrono. Um modelo remoto exige torná-lo assíncrono |
| Outro armazenamento | A interface `Store` de `src/store/store.ts`: `get`, `set`, `incrBy`, `keys`, `close` | Pequeno |

## Como isso é testado

Cada fronteira com o mundo externo é um parâmetro de `buildApp`:

| Fronteira | Em produção | Nos testes |
| --- | --- | --- |
| Rede dos provedores | `fetch` global | `fakeUpstreams` de `test/helpers/app.ts`, que derruba o teste se um host não previsto for chamado |
| Tempo | `Date.now` | Relógio controlado pelo teste, para o disjuntor e a cota não dormirem |
| Armazenamento | Redis ou memória | Memória. O teste do Redis roda no CI contra um Redis real |
| Ambiente | `process.env` | Objeto explícito. Variável da máquina não vaza para o teste |

Quase todos os testes falam com o gateway por `app.inject`, sem abrir porta. As exceções abrem uma porta em `127.0.0.1`: o teste com o SDK oficial da OpenAI, que precisa de um servidor HTTP, e os de desconexão do cliente, que precisam de um socket para fechar.
