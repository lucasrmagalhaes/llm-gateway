# Auditoria do repositório

Leitura feita nesta ordem: README, estrutura, testes, CI, código e a honestidade dos números. Data: 04/12/2026.

## Linha de base

Antes de qualquer mudança, numa máquina limpa com Node 22:

| Comando             | Resultado                                                                        |
| ------------------- | -------------------------------------------------------------------------------- |
| `npm ci`            | instala; `npm audit` aponta 9 avisos moderados, todos na cadeia do OpenTelemetry |
| `npm run typecheck` | passa, mas só cobre `src/`                                                       |
| `npm test`          | 29 testes passam, 1 pulado (Redis, sem `REDIS_URL`)                              |
| `npm run load:ci`   | passa                                                                            |

Não encontrei segredo, `.env`, dado pessoal sensível nem dado de empresa no repositório. A chave `sk-demo-lucas` é um placeholder de demonstração, recusado em produção.

## O que já está bom

- Código pequeno, legível, com injeção de dependência (`fetch`, relógio e store falsos nos testes).
- Dinheiro em nano-dólar inteiro, comparação de chave em tempo constante, conteúdo fora do Langfuse por padrão.
- README que não esconde limites e publica o método do benchmark.

## Problemas, por ordem de impacto

O README atual confessa vários defeitos em vez de corrigi-los. Para quem lê, defeito conhecido e barato de corrigir pesa mais do que funcionalidade ausente.

### P0. Correção e segurança

1. **Cache compartilhado entre chaves de API.** A chave do cliente não entra no escopo do cache. Um cliente recebe a resposta gerada para o prompt de outro. É vazamento entre inquilinos.
2. **Cache semântico ignora o papel das mensagens.** O vetor junta system, histórico e pergunta. Um system prompt longo em comum faz perguntas diferentes passarem do limiar. E vem ligado por padrão, apesar de o embedder ser léxico e confundir "reais para dólares" com "dólares para reais".
3. **Disjuntor preso em `half_open`.** Se a sonda recebe 400, 401, 403 ou 404, ninguém libera a sonda e o provedor fica fora até o processo reiniciar.
4. **Mock fecha a cadeia de fallback em produção.** Com todos os provedores reais fora, o cliente recebe HTTP 200 com o eco do prompt.
5. **Chave do Gemini na query string.** Aparece em log de proxy e em mensagem de erro. A API aceita o cabeçalho `x-goog-api-key`.
6. **Guardrails com buracos listados no próprio README.** Injeção com acento passa, CPF com espaço passa, cartão com ponto passa, chaves da Groq, do Google e da AWS passam.
7. **Configuração numérica sem faixa.** `PORT=-1`, `SEMANTIC_THRESHOLD=7` ou `CIRCUIT_FAILURE_THRESHOLD=0.5` são aceitos.

### P1. Honestidade das medições

8. **O benchmark só dá zero falso positivo por causa de uma corrida.** Com uma conexão, a mesma carga dá 18 falsos positivos e o script ainda termina com código 0. As perguntas "inéditas" saem de um molde só e colidem entre si.
9. **Não há avaliação da qualidade do cache semântico.** O teste de carga mede vazão e custo. Falta um conjunto rotulado com precisão e recall por limiar, que é o número que justifica (ou não) ligar o recurso.
10. **`/metrics` declara contadores como `gauge`** e publica um histograma calculado sobre uma janela deslizante, que pode diminuir. Um Prometheus real rejeita ou interpreta errado.

### P2. Engenharia

11. **Typecheck não cobre `test/` nem `scripts/`.**
12. **Sem lint, sem formatador, sem cobertura medida.**
13. **Testes não exercitam o caminho com provedor real falso de ponta a ponta** (falha da OpenAI, fallback para o Gemini, disjuntor, cota devolvida). Faltam testes de cota, store, métricas e configuração.
14. **Dependências do OpenTelemetry com aviso de segurança.**
15. **CI sem lint, sem build, sem cobertura, sem permissões mínimas.**
16. **Faltam LICENSE, CONTRIBUTING, Makefile e devcontainer.**

### P3. Apresentação

17. **README longo e defensivo.** A seção de benchmark tem mais texto de ressalva do que resultado. Depois das correções acima, a maior parte das ressalvas some.

## Plano de execução

Na ordem: itens 1 a 7, depois 8 a 10, depois 11 a 16, e por fim o README com os números refeitos.

## Fora do escopo desta rodada

- **Streaming SSE.** É a maior lacuna funcional para um gateway. Fazer direito envolve traduzir três formatos de evento, decidir o que acontece com cache, cota e fallback depois do primeiro byte, e validar contra as APIs reais. Sem chave para validar, prefiro deixar no roadmap a publicar algo não verificado.
- **Catálogo de modelos e preços.** O README avisa que dois IDs foram aposentados. Atualizar IDs e preços exige conferir a documentação de cada provedor e uma chamada real. Fica como pendência.
- **Embedder neural.** Depende de modelo ou API externos. A interface `Embedder` já permite a troca.

## Resultado

Estado ao fim da rodada, na branch `melhoria/fable-portfolio`:

| Comando | Resultado |
| --- | --- |
| `npm run lint` | passa (Biome, 58 arquivos) |
| `npm run typecheck` | passa, cobrindo `src/`, `test/` e `scripts/` |
| `npm run test:coverage` | 146 testes passam, 1 pulado (Redis). 94,8% de statements, 84,4% de branches |
| `npm run build` | passa |
| `npm run load:ci` | passa, zero resposta errada do cache |
| `npm audit` | 0 vulnerabilidades |

| Item | Situação |
| --- | --- |
| 1. Cache compartilhado entre chaves | Corrigido. A chave entra no escopo do exato e do semântico |
| 2. Semântico ignora papéis e vem ligado | Corrigido. Compara só a última pergunta, exige contexto idêntico e vem desligado |
| 3. Disjuntor preso em `half_open` | Corrigido, com teste de integração |
| 4. Mock na cadeia de produção | Corrigido. `MOCK_FALLBACK_ENABLED` é falso em produção |
| 5. Chave do Gemini na URL | Corrigido. Vai no cabeçalho `x-goog-api-key` |
| 6. Buracos dos guardrails | Corrigidos os listados. Continua sendo regex |
| 7. Configuração sem faixa | Corrigido |
| 8. Benchmark dependia de corrida | Corrigido. Dá zero com 1 e com 20 conexões, e falha se houver falso positivo |
| 9. Sem avaliação do semântico | Feito. `npm run eval:semantic`, 90 pares, precisão de 57,1% e recall de 50,0% no limiar padrão |
| 10. `/metrics` inválido | Corrigido |
| 11 a 13. Typecheck, lint, cobertura, testes | Feito. De 29 para 146 testes |
| 14. Avisos do OpenTelemetry | Corrigido com a linha 2.12 |
| 15. CI | Ampliado. Validado só por execução local dos mesmos comandos |
| 16. LICENSE, CONTRIBUTING, Makefile, devcontainer | Adicionados |
| 17. README | Reescrito |

Além da lista: 400 do provedor passou a voltar como 400 em vez de 503, o modelo `auto` deixou de marcar como fallback o pulo de provedor sem chave (e por isso voltou a ser cacheado), a reserva de orçamento usa o modelo mais caro da cadeia, o servidor escuta em `127.0.0.1` fora de produção e os scripts leem o `.env`.

## Segunda rodada

Depois de revisar a primeira rodada, ataquei as duas maiores lacunas que tinham ficado fora do escopo.

| Item | O que foi feito |
| --- | --- |
| Streaming SSE | `stream: true` funciona para os cinco provedores, com cota, cache, guardrails e fallback até o primeiro pedaço. Detalhes na seção Streaming do README |
| Compatibilidade | Teste automatizado com o SDK oficial `openai` 7.69.0 contra o gateway local: chat, streaming, modelos e classes de erro |
| Catálogo fixo no código | `GATEWAY_CATALOG_FILE` aceita um JSON validado que corrige ou completa a tabela padrão |
| Clientes atuais da OpenAI | `max_completion_tokens` e o papel `developer` são aceitos |
| Benchmark | Refeito no código atual: mesmos 60% de acerto e zero resposta errada |

Defeitos que a própria revisão encontrou e corrigiu, todos com teste:

- O redator de stream redigia cedo demais um dado ainda incompleto ("ana@example.co" antes de chegar o "m").
- O texto retido pelo redator era perdido quando o provedor falhava no meio do stream.
- Se o cliente desconectasse antes do primeiro pedaço, a reserva de orçamento ficava presa e o gateway ainda tentava o provedor seguinte.

Estado ao fim da segunda rodada: 181 testes passam (1 pulado, Redis), 95,3% de statements e 84,1% de branches, `npm run check` e `npm run load:ci` com saída 0, `npm audit` sem avisos.

### Revisão final em clone limpo

Clonei a branch num diretório vazio e segui o README do zero: `npm ci` (0 vulnerabilidades), `npm run check` (181 testes, saída 0), `npm run eval:semantic`, `npm run load:ci` (60% de acerto, zero resposta errada) e os exemplos de `curl` contra `npm run dev` sem chave de provedor: resposta 200, repetição servida pelo cache exato, `stream: true` em SSE, modelo `auto` caindo no mock, painel e `/metrics` no ar. Nada divergiu do que o README afirma.

## Terceira rodada: documentação

Reli o repositório como quem chega pelo link do currículo e tem dez minutos. O README afirmava muita coisa certa, mas quase tudo em prosa: um diagrama só, saídas resumidas à mão e decisões em parágrafos. Faltava mostrar.

| Item | O que foi feito |
| --- | --- |
| Exemplos de saída | `docs/EXEMPLOS.md` é gerado por `npm run docs:examples`: o script sobe o gateway em memória, faz os pedidos de 17 cenários e grava as 26 respostas mostradas. Um teste falha se o arquivo divergir do código |
| Arquitetura | `docs/ARQUITETURA.md`, com sete diagramas mermaid: componentes, sequência do pedido, fluxo do roteamento, estados do disjuntor, reserva de orçamento, chaves do cache e sequência do streaming |
| Decisões | `docs/DECISOES.md`, com 17 decisões no formato contexto, decisão, alternativa descartada e custo |
| Referência | `docs/API.md`: rotas, campos, cabeçalhos, 18 códigos de erro e 14 séries de métricas |
| README | Índice, diagrama de sequência do fallback, tabela de experimentos com link para a saída real de cada um, decisões em tabela com o custo de cada uma |
| Documentação que não apodrece | Três testes novos: os exemplos são regenerados e comparados, os links entre documentos são conferidos (arquivo e título) e todo código de erro de `src/` precisa estar na tabela da API |

O que escrever a documentação revelou:

- **Parâmetros ignorados em silêncio.** `top_p`, `stop`, `response_format` e os demais campos do formato da OpenAI são aceitos e não chegam ao provedor. Não estava declarado em lugar nenhum. Agora está nas limitações, na referência da API e no roadmap. Não corrigi: repassar esses campos a quatro APIs sem poder validar contra nenhuma seria trocar uma limitação declarada por um comportamento não verificado.
- **Um teste instável sob carga.** O `beforeAll` do teste com o SDK oficial estourou os 10 segundos padrão numa execução com a máquina sobrecarregada. O tempo limite dos hooks subiu para 30 segundos.
- **Dois erros meus no roteiro dos exemplos**, que só apareceram porque a saída é real: o disjuntor não abria (um sucesso no meio zerava a contagem de falhas) e a falha "no meio do stream" acontecia antes do primeiro pedaço. Os dois eram erros do roteiro, não do gateway, e o texto que eu teria escrito à mão estaria errado.

Os diagramas foram conferidos com o parser do mermaid 11 (`mermaid.parse`), fora do repositório. Não foram renderizados no GitHub.

Estado ao fim da terceira rodada: 192 testes passam (1 pulado, Redis), 95,3% de statements e 84,3% de branches, `npm run check` e `npm run load:ci` com saída 0, `npm audit` sem avisos.

## Pendências

- **Não validado nesta máquina:** Dockerfile, Compose e devcontainer (sem Docker), `Makefile` (sem `make`), o teste do store Redis (sem Redis) e o workflow do GitHub Actions. Foram revisados por leitura.
- **Adaptadores sem validação real.** O streaming e o caminho comum dos quatro provedores foram testados só com respostas simuladas. O primeiro uso com chave real pode revelar diferença de formato.
- **Catálogo padrão** continua com IDs e preços antigos. Agora dá para corrigir por arquivo, mas a tabela embutida não foi atualizada, porque não há como conferir sem chamada real. *Atualização de 23/12/2026: resolvido pela documentação dos provedores, ver a seção seguinte.*
- **Tools, embedder neural e deduplicação de pedidos em voo** seguem no roadmap.
- **Máquina compartilhada.** O benchmark rodou numa VM com outros jobs pesados em paralelo. Custo e acerto de cache são determinísticos. As latências variam entre execuções.
- **Nota sobre o ambiente:** o shell da máquina de auditoria tinha uma `GEMINI_API_KEY` definida. Um teste manual de `npm run dev` com o modelo `auto` fez uma chamada real ao Gemini, que respondeu com erro e caiu no mock. Nenhum número publicado depende disso: testes, benchmark e avaliação rodam com ambiente explícito e sem chave. A chave não está no repositório.

## Revisão de 23/12/2026: catálogo padrão

Dos quatro modelos reais do catálogo, três já tinham saído do ar (`gemini-2.0-flash`, `claude-3-5-haiku` e `llama-3.3-70b-versatile`), e o `gpt-4o-mini` sai em 14/01/2027. Com chave real, o gateway padrão ficaria sem nenhum modelo.

Trocar só o ID não bastava, porque os modelos novos recusam campos que o gateway sempre mandava:

| Antes | Agora | O que mudou no pedido ao provedor |
|---|---|---|
| `gpt-4o-mini` | `gpt-6-luna` | `max_completion_tokens` no lugar de `max_tokens`, e `reasoning_effort: none`, porque com raciocínio ligado o modelo recusa `temperature` |
| `claude-3-5-haiku` | `claude-haiku-5-5` | Sem `temperature`, que o modelo recusa fora do padrão, e `thinking` desligado, porque ele conta no limite de saída |
| `gemini-2.0-flash` | `gemini-3.5-flash-lite` | Nada |
| `llama-3.3-70b` | `gpt-oss-120b` | `reasoning_effort: low` |

O catálogo ganhou dois campos opcionais, `acceptsTemperature` e `upstreamParams`, que também valem em `GATEWAY_CATALOG_FILE`. Os IDs antigos agora voltam 400 `unknown_model`.

**Não verificado:** nenhuma chamada com chave real foi feita. Os testes conferem o corpo enviado a cada provedor contra a documentação.

## Revisão de 24/12/2026: Claude 5.6

O modelo Anthropic padrão passou de `claude-haiku-5-5` para `claude-sonnet-5-6` (US$ 2 / US$ 10 por milhão de tokens), conferido na documentação da Anthropic, sem chamada real. A linha do haiku na tabela acima fica como registro da revisão anterior.

| Antes | Agora | O que mudou no pedido ao provedor |
|---|---|---|
| `claude-haiku-5-5`, `thinking: disabled` | `claude-sonnet-5-6`, `thinking: adaptive` e `output_config.effort: low` | O thinking não desliga nos modelos 5.6: `disabled`, `between_tools` e `budget_tokens` dão 400. `temperature`, `top_p` e `top_k` continuam fora. `max_tokens` tem piso de 2048 (`minOutputTokens`), porque o thinking conta no limite e o padrão de 256 poderia não sobrar para o texto |

Além do catálogo:

- O adaptador Anthropic lê o texto pelo tipo do bloco (`type === "text"`). A resposta pode abrir com blocos `thinking`. No streaming ele guarda o tipo de cada bloco pelo `index` de `content_block_start` e só emite os deltas de blocos `text`.
- Para os modelos `claude-opus-5-6` e `claude-sonnet-5-6`, o adaptador limpa o corpo antes de enviar: tira `temperature`, `top_p` e `top_k` e troca qualquer `thinking` que não seja `adaptive` por `{"type": "adaptive"}`. Vale também para entradas de `GATEWAY_CATALOG_FILE`. O cliente não tinha caminho para mandar `thinking` (campos desconhecidos do corpo não são repassados), mas mandava `temperature`, que agora é descartada nesses modelos mesmo se a entrada do catálogo esquecer `acceptsTemperature: false`.
- Nesses modelos, um turno `assistant` no fim (prefill) dá 400, e um 400 para a cadeia de fallback. O adaptador acrescenta um turno `user` com `.` quando o diálogo termina em `assistant`.
- O `claude-haiku-5-5` segue como alternativa em `catalog.haiku.example.json`.

**Não verificado:** nenhuma chamada com chave real. Os testes usam respostas simuladas.

**Avaliações e benchmark:** nenhum resultado versionado em `eval/` ou `benchmark/` depende do modelo Anthropic. Eles rodam com o mock, sem chave, e não foram regravados.
