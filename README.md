# Gateway de LLM

Proxy em TypeScript que recebe pedidos no formato de chat completions da OpenAI e os encaminha para OpenAI, Anthropic, Gemini, Groq ou um provedor mock. No caminho entram cota, disjuntor, cache exato, cache semântico, guardrails e métricas de custo e latência.

Cota e disjuntor costumam ficar presos a um único aplicativo. Este repositório coloca essa proteção na frente de vários provedores, com observabilidade e um teste de carga reproduzível.

Dá para subir o projeto e ver o painel sem chave de provedor. O modelo `mock` responde localmente. O modelo `auto` percorre os provedores configurados e, sem chaves, termina no mock. O mock também fecha a cadeia de todo modelo em produção. Se todos os provedores reais falham, o cliente recebe HTTP 200 com o eco do prompt, e só o campo `model` e o cabeçalho `x-gateway-provider` mostram isso.

## O problema

Uma aplicação que chama um LLM direto fica presa a um fornecedor. Quando esse fornecedor falha, o pedido falha. O gasto só aparece na fatura, dias depois. A mesma pergunta paga de novo. Não há um lugar único para ver latência, custo, cache e o estado do disjuntor.

O gateway concentra isso numa API só.

## O que está no MVP

- `POST /v1/chat/completions` e `GET /v1/models`, no formato da OpenAI. Campos extras da resposta vão em `gateway` e nos cabeçalhos `x-gateway-*`. Clientes que só leem `choices` e `usage` continuam funcionando.
- Provedores: OpenAI, Anthropic, Gemini, Groq e mock. Sem a chave, o provedor é pulado e o fallback segue.
- Fallback automático por modelo. `gpt-4o-mini`, `claude-3-5-haiku`, `gemini-2.0-flash` e `llama-3.3-70b` têm uma cadeia. `auto` escolhe o primeiro provedor saudável. O cabeçalho `x-gateway-fallback: off` desliga a cadeia. Pela documentação dos provedores em 20/11/2026, o Claude 3.5 Haiku foi aposentado e o `gemini-2.0-flash` aparece como desligado. Confira os IDs antes de usar chave real.
- Disjuntor por provedor. Depois de falhas consecutivas (timeout, HTTP 429 e 5xx) o circuito abre, espera, deixa passar uma sonda e fecha se ela der certo. HTTP 401 não abre o circuito, porque chave inválida não é instabilidade, mas o fallback ainda tenta o próximo provedor. Há uma limitação conhecida: se a sonda em `half_open` recebe 400, 401, 403 ou 404, o circuito fica preso em `half_open` e o provedor é pulado até o processo reiniciar.
- Cota por chave de API: pedidos por minuto e orçamento diário em USD. A reserva usa nano-dólar inteiro (`INCRBY` no Redis) e devolve a diferença quando o custo real chega, ou o valor inteiro se todos os provedores falham.
- Cache exato (SHA-256 do modelo, da temperatura, de `max_tokens` e das mensagens) e cache semântico, ligado por padrão. A chave de API não entra nesse escopo. Por isso clientes com chaves diferentes compartilham as entradas, inclusive respostas geradas a partir do system prompt de outro cliente. O semântico usa vetores locais de unigramas e bigramas, sem rede e sem modelo neural. Ele reconhece paráfrases com o mesmo vocabulário, por exemplo uma mudança de ordem das palavras. Pelo mesmo motivo, confunde perguntas com as mesmas palavras e sentido diferente. "converta 100 reais para dolares" recebe a resposta de "converta 100 dolares para reais", com score 0,895. O vetor junta todas as mensagens, sem o papel de cada uma, então um system prompt longo em comum faz perguntas diferentes passarem do limiar. O limiar padrão é 0,82. Resposta que veio de fallback não entra no cache, para um mock não ficar grudado no lugar de um modelo pago.
- Guardrails, com os modos `off`, `redact` (padrão) e `block`:
  - tamanho máximo do pedido;
  - bloqueio por cinco regex literais de injeção, que deixam passar paráfrases e a versão com acento ("Ignore as instruções anteriores");
  - redação de email, de CPF válido com ponto ou hífen, de cartão com Luhn separado por espaço ou hífen e de segredo com prefixo `sk-` ou `rk-`. Passam sem redação o CPF separado por espaços, o cartão com ponto e as chaves da Groq, do Gemini e da AWS.
- Métricas de custo e latência. p50 e p95 usam nearest-rank (`ceil(p/100*n) - 1`) numa janela de até 4096 pedidos bem sucedidos. A latência de cada pedido é `performance.now()` no processo do gateway. `GET /metrics` expõe contadores e o histograma dessa janela. O painel em `/` lê `GET /v1/gateway/stats`.
- Traces OpenTelemetry no span `chat.completion` (modelo, provedor, tokens, cache, custo). A exportação OTLP só liga se `OTEL_EXPORTER_OTLP_ENDPOINT` estiver definido. Langfuse é opcional e, por padrão, não recebe o texto do pedido.
- Teste de carga com autocannon no provedor mock, testes com Vitest e GitHub Actions. O CI sobe Redis para um teste de integração do store. A suíte da API roda com o store em memória.

Streaming (`stream: true`), tools e `n` diferente de 1 respondem 400. Estão listados nos próximos passos.

## Arquitetura

```mermaid
flowchart LR
  cliente[Cliente no formato OpenAI]
  api["Fastify /v1/chat/completions"]
  cota[Chave, limite e orcamento]
  guard[Guardrails]
  cache[Cache exato e semantico]
  rota[Roteador e disjuntor]
  openai[OpenAI]
  anthropic[Anthropic]
  gemini[Gemini]
  groq[Groq]
  mock[Mock]
  obs[Metricas, painel e traces]
  store[(Redis ou memoria)]

  cliente --> api --> cota --> guard --> cache
  cache -->|acerto| obs
  cache -->|falha| rota
  rota --> openai --> obs
  rota --> anthropic --> obs
  rota --> gemini --> obs
  rota --> groq --> obs
  rota --> mock --> obs
  cache --> store
  cota --> store
```

O cache exato e a cota usam o store. Sem `REDIS_URL`, o store é a memória do processo. Com Redis, várias instâncias compartilham a chave exata e o gasto. O índice do cache semântico é carregado do store na subida, mas a busca por cosseno roda na memória da instância. O disjuntor também é local à instância.

O preço não é a fatura do provedor. `src/catalog.ts` guarda uma tabela de referência por 1 milhão de tokens (entrada e saída). Ela serve para estimar custo e a economia do cache. Os valores de partida foram listas públicas: gpt-4o-mini 0,15 e 0,60, Gemini 2.0 Flash 0,10 e 0,40, Claude 3.5 Haiku 0,80 e 4,00, Llama 3.3 70B na Groq 0,59 e 0,79. O mock usa 0,50 e 1,50 para o benchmark fechar a conta sem chave. Quando a tabela pública mudar, o ajuste é nesse arquivo.

## Como rodar

Requer Node.js 22 ou mais novo.

```bash
npm install
npm run dev
```

O servidor sobe em `http://localhost:8080`. A chave de demonstração, usada só localmente, é `sk-demo-lucas` (usuário `lucas`, teto de 5 USD por dia, 600 pedidos por minuto). O painel em `/` já vem com essa chave no campo. Troque `GATEWAY_KEYS` antes de qualquer exposição fora da sua máquina.

```bash
curl http://localhost:8080/v1/chat/completions \
  -H "Authorization: Bearer sk-demo-lucas" \
  -H "Content-Type: application/json" \
  -d '{"model":"mock","temperature":0,"messages":[{"role":"user","content":"explique em uma frase o que e um circuit breaker"}]}'
```

A segunda chamada igual devolve `x-gateway-cache: exact` e custo zero. Uma paráfrase com as mesmas palavras em outra ordem, por exemplo "em uma frase explique o que e um circuit breaker", devolve `x-gateway-cache: semantic`.

Modelo `auto` sem chaves de provedor responde pelo mock e lista as tentativas em `gateway.attempts`.

```bash
npm test
npm run typecheck
npm run load
```

`npm test` usa o store em memória. Se `REDIS_URL` estiver definido, um teste extra grava, incrementa e lista chaves nesse Redis. `npm run load` sobe o gateway na própria suíte, mede a carga mista e regrava `benchmark/latest.json`.

Docker, com Redis:

```bash
docker compose up --build
```

As variáveis estão em `.env.example`. No Compose, `NODE_ENV=production` e a chave de demonstração vêm no arquivo. Coloque as chaves reais no ambiente, não no git.

## Benchmark

Medido em 2026-11-20T02:37:20.880Z com `npm run load` numa VM de nuvem: Linux 6.12.113+, Node v22.23.4, 4 vCPU Intel Xeon, 16003 MB de RAM. Store em memória, sem Redis e sem chave de provedor. O arquivo completo é `benchmark/latest.json`. Outra execução produz outros tempos. Custo e composição se repetem, porque o mock é determinístico.

A carga tem 600 pedidos do modelo `mock`, temperatura 0 e `max_tokens` 128. O mock espera 30 ms fixos. A mistura, contada em `src/benchmark/workload.ts`, é:

- 240 (40%) repetem palavra por palavra um texto que já apareceu nesta mesma fase.
- 120 (20%) são a mesma pergunta com as palavras em outra ordem.
- 220 (36,7%) são perguntas inéditas, 12 delas de propósito parecidas no vocabulário com o conjunto quente, mas perguntando outra coisa.
- 20 (3,3%) são a primeira vez de cada pergunta do conjunto quente. Somadas às 220 inéditas, 40% dos pedidos são um texto que ainda não tinha sido visto naquela posição.

As 20 primeiras saem em série, dentro da janela. Sem isso não existe repetição. Os contadores não são zerados antes da rajada. A rajada dos outros 580 pedidos usa autocannon 9.0.0, 20 conexões e `sampleInt` de 50 ms. A fase sem cache manda a mesma sequência com `x-gateway-cache: off`. A fase com cache recomeça do zero, com o cache vazio. Não há aquecimento fora da contagem.

p50 e p95 do gateway são nearest-rank sobre as 600 amostras de `performance.now()` da fase inteira. O autocannon não publica p95. A latência de cliente abaixo cobre só a rajada de 580. A duração do autocannon fecha no tick de 50 ms, então pode passar até 50 ms do último byte.

O custo é o contador do gateway, no preço do mock (0,50 e 1,50 USD por 1 milhão de tokens). A economia contra a fase sem cache é a diferença dos dois totais. O contador `savedUsd` soma, em cada acerto, o preço da resposta que estava guardada. Os dois quase coincidem. A diferença de 0,000003 USD vem da paráfrase: a fase sem cache cobra os tokens da frase reordenada, e o acerto semântico credita os tokens do enunciado original.

Falso positivo semântico: a resposta veio do cache semântico e o texto devolvido não é a mesma pergunta. O mock ecoa o prompt que foi armazenado, então a comparação é direta. Paráfrase aceita o enunciado original ou a própria reordenação. Pergunta inédita não aceita texto nenhum. Houve 0 erros HTTP.

Antes da carga, o embedder local foi comparado com o limiar 0,82. A paráfrase mais fraca ficou em 0,875. A maior semelhança entre duas perguntas quentes diferentes ficou em 0,364. A pergunta inédita mais parecida com uma pergunta quente ficou em 0,542. Isso é checagem do vocabulário, não a taxa medida no tráfego.

| Fase | Acerto | p50 | p95 | Custo USD | Economia contra sem cache | Falso positivo semântico |
| --- | --- | --- | --- | --- | --- | --- |
| Sem cache | 0 de 600 (0%) | 30,24 ms | 31,87 ms | 0,017264 | 0 | 0 |
| Com cache | 360 de 600 (60%) | 0,29 ms | 31,02 ms | 0,006686 | 0,010578 | 0 de 120 acertos semânticos |

Os 360 acertos são 240 de 240 repetições exatas e 120 de 120 paráfrases. As 240 falhas são as 20 primeiras ocorrências e as 220 perguntas inéditas. Nesta execução, nenhuma delas recebeu resposta de outra pergunta.

Esse zero depende da concorrência. Há 18 pares de perguntas inéditas que passam de 0,82 entre si. Com 20 conexões e o mock de 30 ms, a primeira do par ainda não foi gravada quando a segunda chega. Com uma conexão só (`LOAD_CONNECTIONS=1`), a mesma carga dá 18 falsos positivos e acerto de 0,63, e o script termina com código 0. A checagem do vocabulário feita antes da carga compara as inéditas só com o conjunto quente, não entre si.

O p95 quase não muda (31,87 ms sem cache, 31,02 ms com cache) porque 40% dos pedidos ainda chamam o mock, e p95 olha a cauda. O p50 cai de 30,24 ms para 0,29 ms porque a metade mais rápida é acerto de cache. Com 3 casas, os p50 e p95 do gateway foram 30,245 ms e 31,874 ms sem cache, 0,294 ms e 31,019 ms com cache. Essas latências medem sobretudo os 30 ms do mock. O custo próprio do gateway, inclusive a busca semântica linear, não aparece nelas.

Cliente autocannon, só a rajada de 580 pedidos, como a ferramenta devolveu:

| Fase | Duração | Pedidos / duração | Média | p50 | p90 | p97,5 |
| --- | --- | --- | --- | --- | --- | --- |
| Sem cache | 0,96 s | 604,17 /s | 31,17 ms | 31 ms | 33 ms | 37 ms |
| Com cache | 0,45 s | 1288,89 /s | 12,38 ms | 1 ms | 31 ms | 33 ms |

A economia de 0,010578 USD é 61,27% do custo de 0,017264 USD da fase sem cache. O contador interno de economia no acerto registrou 0,010575 USD.

Os 60% de acerto e os 61,27% de economia são consequência da mistura montada (40% de repetições e 20% de reordenações). Eles não estimam a taxa de acerto nem a economia em tráfego real.

## O que precisa de chave ou conta

Sem nada disso, `mock`, o painel, a cota, o cache, o disjuntor e o benchmark funcionam.

| Variável | Para quê |
| --- | --- |
| `OPENAI_API_KEY` | Chamar `gpt-4o-mini` de verdade |
| `ANTHROPIC_API_KEY` | Chamar Claude |
| `GEMINI_API_KEY` | Chamar Gemini |
| `GROQ_API_KEY` | Chamar Llama na Groq |
| `LANGFUSE_PUBLIC_KEY` e `LANGFUSE_SECRET_KEY` | Enviar traços ao Langfuse. Sem as duas, nada é enviado |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | Exportar spans OTLP para um coletor |
| `REDIS_URL` | Compartilhar cache exato e cota entre processos. Sem ela, vale a memória local |
| `GATEWAY_KEYS` | Obrigatório com `NODE_ENV=production`. Fora isso, a chave de demonstração entra sozinha |

`LANGFUSE_SEND_CONTENT=true` inclui o texto do pedido no Langfuse. O padrão é false.

## Testes e CI

`npm test` cobre percentil, embedder, a mistura da carga (40% repetição, 20% paráfrase, 40% texto ainda não visto, com pergunta parecida abaixo do limiar), disjuntor, CPF e redação, mapeamento de mensagens da Anthropic e do Gemini, o corpo HTTP dos quatro provedores com `fetch` falso, e a API inteira via `app.inject`: autenticação, cache exato e semântico, fallback sem cachear a resposta de reserva, abertura do disjuntor, cota, guardrail e o painel.

O workflow `.github/workflows/ci.yml` roda `npm ci`, `typecheck`, `npm test` com Redis 7 e `npm run load:ci` (120 pedidos, mock de 5 ms). O `load:ci` não regrava o JSON do benchmark.

## Próximos passos

- Incluir a chave de API no escopo do cache e desligar o cache semântico por padrão.
- Fechar o `half_open` quando a sonda recebe 4xx e tirar o mock da cadeia de produção.
- Fazer o teste de carga falhar quando houver falso positivo semântico.
- Streaming no formato SSE da OpenAI.
- Embedder neural atrás da mesma interface `Embedder`, com OpenAI ou Gemini, para paráfrases que não compartilham as palavras.
- Disjuntor e índice semântico compartilhados entre réplicas.
- Avaliação offline de qualidade quando o fallback troca de modelo.
- Guardrails além de regex: classificador e política por chave.
- Publicar o painel do Langfuse com uma conta real e um coletor OTLP no Compose.
