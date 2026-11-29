## ADR-017: Arquitetura para 1 milhão de escritas e 2 milhões de leituras

**Status:** Proposto (27/11/2026, HSP-PBI-083-TSK-01 #576). Passa a Aceito depois da execução do teste de carga (HSP-PBI-083-TSK-04 #579), com os ajustes que o teste exigir. Complementa o ADR-004 (cache) e o ADR-007 (Railway).

### Contexto

O Regulamento ETI 2026, item 2.d, exige *"arquitetura e requisitos não funcionais bem definidos para um cenário de 1 milhão de requisições de escrita para cada 2 milhões de requisições de leitura"*.

**Interpretação da janela.** O regulamento dá o volume e a proporção, mas não a unidade de tempo. A interpretação adotada é de **1 dia**:

- A leitura literal "para cada" indica proporção e volume, não uma taxa.
- **Por segundo**, seriam 3 milhões de requisições por segundo, escala de grandes plataformas globais, com milhares de servidores. Não cabe em nenhum plano do Railway nem em orçamento de projeto acadêmico, e nenhum teste conseguiria comprovar.
- **Por dia**, o cenário corresponde a um marketplace regional com uso intenso. É exigente para a arquitetura atual, mensurável e verificável num teste de carga.

Os números estão no documento [RNFs de capacidade](rnf-capacidade.md):

- **RNF-DES-04:** pico de 347 req/s, sendo 116 escritas/s e 231 leituras/s.
- **RNF-DES-05:** p95 de leitura até 500 ms. A busca fica com o limite de até 3 s do RNF-DES-02.
- **RNF-DES-06:** p95 de escrita até 1 s.
- **RNF-DES-07:** erro abaixo de 1%.
- **RNF-CON-06:** volume do banco para 30 dias de cenário.

**Ponto de partida** (Railway, 27/11/2026):

- 1 réplica de cada serviço, na região `ams`, com até 8 vCPU e 8 GB de memória.
- PostgreSQL 18 com `max_connections = 500` e volume de 500 MB.
- A API conversa com o banco pela rede privada.
- Não há Redis, fila nem balanceador de carga.

O que já existe no código:

- **Escritas transacionais** com concorrência controlada (`updateMany` condicional e `SELECT ... FOR UPDATE`).
- **Idempotência** nas escritas que o cliente pode repetir.
- **`statement_timeout`** de 2 s nas consultas.

**Por que as escritas pesam.** Uma em cada 3 requisições grava no banco. Cache não resolve escrita: a escrita precisa ir para o PostgreSQL, numa transação, para não perder dado nem quebrar uma regra (vaga, decisão única, pagamento único). A capacidade de escrita depende de:

> escritas por segundo ≈ conexões disponíveis ÷ tempo que cada transação segura a conexão

Aumentar o banco (escala vertical) ajuda, mas é a última alavanca: antes dela vêm as que diminuem o custo de cada escrita e tiram trabalho do banco.

### Decisão

**Princípios**

1. **Escrita que precisa de confirmação é síncrona e transacional.** A solicitação, o aceite, o check-in, o pagamento e a mensagem respondem na hora se deram certo. Nada disso vai para uma fila.
2. **Efeito colateral é assíncrono.** O que pode acontecer segundos depois e depende de um serviço externo (push no celular, e-mail) sai da requisição, por outbox e fila.
3. **Toda escrita que o cliente pode repetir é idempotente.** Sob carga, o App e o gateway repetem requisições. Sem idempotência, cada repetição vira mais uma escrita e o sistema piora justamente quando está lento.
4. **Infraestrutura nova entra quando a medição mostra que precisa.** Cada componente abaixo tem o gatilho que o coloca em uso. O teste de carga (#578 e #579) fornece as medições.

**Estratégias para a escrita síncrona, na ordem de aplicação**

| # | Estratégia | O que faz | Situação |
| --- | --- | --- | --- |
| 1 | Custo por escrita | Transação curta, sem chamada externa dentro dela, condição dentro do próprio `UPDATE` para conferir e gravar numa ida ao banco, só os índices necessários | **Já aplicado** (`decide-host-reservation.service.js:53`, Stripe fora da transação) |
| 2 | Contenção | Controle otimista (`WHERE status = ...` e `count`) para quem perde a disputa sair rápido com 409. Trava pessimista só onde a regra exige (vaga do Host e pet), sempre na mesma ordem para não haver deadlock | **Já aplicado** |
| 3 | Conexões | Pool do Prisma com tamanho fixo e soma das réplicas abaixo do `max_connections` | **Falta:** `connection_limit` |
| 4 | Tirar as leituras do banco | Cache Redis nas leituras públicas e réplica de leitura do PostgreSQL, para o banco principal ficar com as escritas | **Falta:** entra pelo gatilho |
| 5 | Réplicas da API | Mais processos Node atrás do balanceador do Railway | **Falta:** depende do pub/sub do chat |
| 6 | Proteção | Rate limit com 429, timeout curto e idempotência para conter a tempestade de retentativas | **Parcial:** há timeout e idempotência, falta rate limit |
| 7 | Banco maior | Mais CPU e memória para o PostgreSQL | **Disponível:** o plano já permite até 8 vCPU e 8 GB |
| 8 | Particionar ou dividir o banco | Partição por data nas tabelas que só crescem; sharding | **Fora do escopo:** limite conhecido |

#### Componente a componente

**1. API stateless com réplicas**

- **Resolve:** o Node executa o JavaScript numa única thread por processo. Com 2 a 5 ms de CPU por requisição, um processo atende de 200 a 500 req/s, e o pico de 347 req/s fica perto desse limite. Réplicas dividem a carga (RNF-ARQ-01).
- **Hoje:** 1 réplica. A API não guarda sessão (JWT, ADR-006), com uma exceção: as salas do chat ficam na memória do processo (`src/conversations/chat-socket.js:19`).
- **Limite:** com 2 réplicas ou mais, uma mensagem enviada a uma réplica não chega a quem está conectado na outra.
- **Quando entra:** se a #579 medir a CPU da API acima de 70% no pico, ou o p95 acima da meta por causa da CPU. Antes, é preciso publicar as mensagens do chat no **Redis pub/sub**, para todas as réplicas entregarem. Isso é uma task nova, com código e testes próprios.

**2. Pool de conexões do Prisma**

- **Resolve:** cada requisição segura uma conexão enquanto conversa com o banco. No pico estimado, cerca de 3,5 conexões ficam ocupadas ao mesmo tempo.
- **Hoje:** a `DATABASE_URL` não define o `connection_limit`. O Prisma usa o padrão (número de CPUs × 2 + 1), que depende de quantas CPUs o container enxerga.
- **Decisão:** `connection_limit=10` por réplica, cerca de 3 vezes a necessidade estimada.
- **Limite:** réplicas × `connection_limit` ≤ 500, menos as conexões de administração.
- **Quando entra:** no ambiente do teste, já na #578. Em produção, como variável do Railway, com o responsável pela infraestrutura.

**3. PgBouncer**

- **Resolve:** com muitas réplicas, muitas conexões da API viram poucas conexões no PostgreSQL. O Railway oferece o PgBouncer para o PostgreSQL.
- **Hoje:** não usado.
- **Limite:** no modo de transação, recursos que dependem da sessão deixam de funcionar entre uma transação e outra. O código atual não depende deles.
- **Quando entra:** se réplicas × `connection_limit` se aproximar do `max_connections`. Não acontece no cenário por dia, mas acontece no cenário por hora.

**4. Cache Redis nas leituras públicas (ADR-004)**

- **Resolve:** a busca de prestadores e o detalhe do prestador somam cerca de 60% das leituras. São iguais para todos os usuários e mudam pouco. O cache tira essas consultas do banco e libera capacidade para as escritas.
- **Hoje:** não implementado. O ADR-004 e o C4 já preveem o Redis.
- **Decisão:**
  - Chave pelo filtro da busca e pelo id do prestador.
  - TTL curto (60 s) \[assunção\].
  - Invalidação na escrita do Host: perfil, agenda, bloqueio e aceite que ocupa vaga.
- **Limite:**
  - Dado defasado até o TTL vencer, ou até a invalidação.
  - Não ajuda as leituras por usuário (minhas contratações, acompanhamento, chat, notificações), que são diferentes para cada pessoa.
  - Mais um serviço para manter.
- **Quando entra:** se a #579 medir o p95 da busca ou do detalhe acima da meta, ou o banco acima de 70% de CPU no pico. É um ajuste previsto no card da #579.

**5. Índices nas leituras por usuário**

- **Resolve:** as leituras por usuário não se beneficiam do cache. A resposta é um índice que já devolve os dados na ordem pedida, junto com a paginação (`pageSize` até 50).
- **Hoje:**
  - 44 índices e restrições únicas no schema, incluindo os de contratações, conversas e mensagens (`[conversationId, sentAt, id]`).
  - A lista de notificações (#555) ordena por `createdAt` sem filtrar por `read`, e o índice `[userId, read, createdAt]` não atende bem essa ordem.
- **Decisão:** índice `[userId, createdAt]` em `notifications`. Cada índice novo só entra com uma consulta medida que precise dele, porque todo índice deixa as escritas mais lentas.
- **Quando entra:** na #579, com o `EXPLAIN ANALYZE` das leituras mais lentas do teste.

**6. Notificações e operações assíncronas**

- **Resolve:** o efeito colateral fica fora da escrita principal.
- **Hoje:** a notificação é gravada na mesma transação do evento, com chave única por destinatário (`event_key`, #554). É um INSERT barato, e o evento e a notificação existem juntos ou não existem.
- **Decisão:** a tabela `notifications` é o **outbox**. Quando houver push (fora da Sprint 8), um worker lê as notificações ainda não enviadas e envia. Se falhar, tenta de novo, sem mexer na escrita original.
  - Fila: **BullMQ**, aproveitando o Redis do cache.
  - Alternativa sem infraestrutura nova: **pg-boss**, sobre o PostgreSQL.
- **Limite:** consistência eventual. O push chega segundos depois da escrita.
- **Quando entra:** com a task de push.

**7. Idempotência nas escritas**

- **Resolve:** reenvio do App, do gateway ou do usuário não vira escrita nova.
- **Hoje:**
  - `Idempotency-Key` com `UNIQUE` na solicitação e no pagamento (RNF-CON-02).
  - `evt_` do Stripe registrado antes de processar o webhook.
  - `event_key` nas notificações (#554, em revisão).
  - `clientId` nas mensagens do chat (#557, em revisão; RNF-CON-04).
  - Decisões únicas por `updateMany` condicional.
- **Limite:** cada nova escrita que o cliente puder repetir precisa da própria chave.

**8. Rate limit**

- **Resolve:** protege o banco de um cliente com defeito ou de abuso. Responde 429 em vez de deixar o banco cair para todos.
- **Hoje:** não há.
- **Decisão:** limite por usuário autenticado, com o contador no Redis quando houver réplicas.
- **Limite:** o valor do limite precisa vir do uso real, para não barrar o uso legítimo.
- **Quando entra:** com o Redis. É task nova.

**9. Volume do banco**

- **Resolve:** guarda os dados gravados pelo cenário (RNF-CON-06).
- **Hoje:** 500 MB, com 119 MB em uso.
- **Limite:** com cerca de 1 KB por escrita \[assunção\], o cenário grava cerca de 1 GB por dia. **O volume atual não comporta 1 dia.** É o primeiro limite que estoura.
- **Decisão:** dimensionar o volume para 30 dias do cenário (~30 GB) com alerta em 80%, ou definir retenção para as tabelas que só crescem (mensagens e notificações). A escolha é da PO e do responsável pela infraestrutura, porque envolve custo.
- **Quando entra:** antes de qualquer uso real com esse volume. O tamanho por escrita é medido na #579.

#### Limites conhecidos

- **Trava por Host:** os aceites do mesmo Host correm em fila (RNF-CON-05). Com 20 ms por transação, cerca de 50 aceites por segundo por Host, muito acima do uso de um hotel.
- **Banco único:** todas as escritas vão para um único PostgreSQL. Acima de alguns milhares de escritas por segundo, seria preciso particionar tabelas ou dividir o banco. Fica fora do escopo.
- **Ambiente único no Railway:** não há ambiente de testes. O teste de carga roda localmente, com Docker e recursos menores que os de produção (1 vCPU e 1 GB para a API). Se passar com menos recursos, a produção tem margem.
- **Auth Service:** fora do cenário, porque os tokens são gerados antes do teste. Login em massa não foi dimensionado.

### Consequências

**Positivas**

- Cada componente tem o motivo, o limite e o gatilho que o coloca em uso. A arquitetura evolui por medição, não por suposição.
- As escritas que precisam de confirmação continuam síncronas e transacionais. Não há consistência eventual nas regras de negócio (vaga, decisão única, pagamento único).
- A idempotência já existente segura a principal causa de piora sob carga: as retentativas.
- O outbox (`notifications`) já está pronto para a entrega assíncrona, sem refazer os produtores.

**Negativas**

- Os números de tempo por transação, CPU por requisição e tamanho por escrita são estimativas até a #579 medir.
- As réplicas da API dependem de mudar o chat para Redis pub/sub, e enquanto isso o sistema roda com 1 réplica.
- O Redis, quando entrar, traz invalidação de cache e mais um serviço para operar.
- O volume do banco precisa crescer, ou ter retenção definida, e isso tem custo.

### Alternativas consideradas

- **Fila em todas as escritas:** absorve picos curtos, mas não aumenta a vazão do banco, porque o worker grava no mesmo PostgreSQL. As escritas passariam a responder "processando" (202), e o App teria de consultar o resultado depois. Isso traz consistência eventual nas regras de vaga e de decisão, e exige outbox para não perder eventos. Foi descartada para as escritas principais e mantida para os efeitos colaterais.
- **Só aumentar o banco:** é a alavanca mais simples, mas não resolve a CPU da API, a contenção nem as conexões, e tem teto. Fica como última estratégia.
- **Cache também nas leituras por usuário:** cada usuário vê dados diferentes, e os dados mudam a cada escrita. O ganho é baixo e a invalidação, complexa. Índices e paginação resolvem melhor.
- **Interpretar o cenário por segundo ou por hora:** por segundo é inviável, como explicado no contexto. Por hora, o pico seria de cerca de 8.300 req/s, e réplicas, PgBouncer e cache deixariam de ser opcionais. A arquitetura acima já indica como chegar lá, e só mudariam os gatilhos.
