# Requisitos não funcionais de capacidade

**Task:** HSP-PBI-083-TSK-01 (#576). **PBI:** #575 HSP-PBI-083.
**Status:** aprovada pela PO na #576 em 29/11/2026 (janela de 1 dia, pico de 10 vezes a média, metas no pico e ambiente local). Os RNFs entram na seção 4.5 do Documento de Requisitos (Revisão v2) na Wiki. O RNF-CON-06 foi aprovado como meta de arquitetura, sem ampliar o volume do Railway agora, e usa o consumo medido no teste de carga (seção 6.3).
**Arquitetura que atende a estes RNFs:** [ADR-017](adr-017-capacidade-1m-escritas-2m-leituras.md).

## 1. Origem

Regulamento ETI 2026, item 2.d:

> "Arquitetura e requisitos não funcionais bem definidos para um cenário de 1 milhão de requisições de escrita para cada 2 milhões de requisições de leitura."

O regulamento dá o volume e a proporção, mas não a janela de tempo. Sem janela, o volume não vira requisições por segundo, e a arquitetura não tem meta. Este documento fecha os números que faltam.

## 2. Premissas

| # | Premissa | Situação |
| --- | --- | --- |
| P1 | A janela do cenário é **1 dia**: 1M de escritas e 2M de leituras em 24 h | \[assunção\], decisão da PO |
| P2 | O pico é **10 vezes a média** do dia | \[assunção\], decisão da PO |
| P3 | Escrita é toda requisição que grava no banco (`POST`, `PATCH`, `DELETE` e o envio de mensagem pelo WebSocket). Leitura é todo `GET` e o histórico do chat | Definição |
| P4 | O teste de carga roda **fora do Railway**, num ambiente local com Docker e recursos menores que os de produção (seção 7) | \[assunção\], decisão da PO |
| P5 | O pagamento usa o gateway simulado (`FakePaymentGateway`), nunca o sandbox real do Stripe | Card da #578 |
| P6 | As rotas do Auth Service (login e refresh) ficam fora da conta. O token é gerado antes do teste | Card da #578 |

## 3. Requisitos propostos

Todos são da categoria **Desempenho (DES)**, menos o RNF-CON-06, que é de confiabilidade. Os IDs foram conferidos contra o Documento de Requisitos na Wiki em 27/11/2026: o último era o RNF-DES-03 e o último de confiabilidade era o RNF-CON-05.

| ID | Requisito | Prioridade | Origem |
| --- | --- | --- | --- |
| RNF-DES-04 | O back-end deve suportar **3 milhões de requisições por dia**, sendo 1 milhão de escritas e 2 milhões de leituras (proporção 1:2), com pico de **347 requisições por segundo** (116 escritas/s e 231 leituras/s) sustentado por pelo menos 10 minutos. | Must | Regulamento 2.d |
| RNF-DES-05 | No pico do RNF-DES-04, o **p95 das leituras** deve ficar em até **500 ms**, medido no servidor. A busca de prestadores segue o limite próprio de até 3 s (RNF-DES-02). | Must | Regulamento 2.d; HSP-PBI-083 |
| RNF-DES-06 | No pico do RNF-DES-04, o **p95 das escritas** deve ficar em até **1 s**, medido no servidor. | Must | Regulamento 2.d; proposta do card |
| RNF-DES-07 | No pico do RNF-DES-04, a **taxa de erro** deve ficar abaixo de **1%**. Conta como erro: resposta 5xx, timeout e falha de conexão. As respostas 4xx esperadas pela regra (409 de vaga, 400 de validação) não contam. | Must | Regulamento 2.d; proposta do card |
| RNF-CON-06 | O volume do banco do back-end deve comportar pelo menos **30 dias** do cenário do RNF-DES-04, com alerta quando o uso passar de **80%**. | Should | Cálculo da seção 6.3 |

### 3.1 Relação com os RNFs que já existem

| RNF existente | Relação |
| --- | --- |
| RNF-DES-01: mensagem do chat chega em até 2 s | Continua valendo. O RNF-DES-06 (p95 da escrita até 1 s) cobre a gravação da mensagem, e o restante do prazo fica para a entrega pelo WebSocket. |
| RNF-DES-02: a busca responde em até 3 s | Continua valendo, também sob carga: a regra do HSP-PBI-083 mantém os 3 s para a busca, que fica fora dos 500 ms do RNF-DES-05. |
| RNF-DES-03: notificação de incidente em até 1 min | Não muda. A notificação é gravada na mesma transação do evento, então está disponível assim que a escrita termina. |
| RNF-ARQ-01: API REST stateless | É o que permite rodar réplicas da API (ADR-017). A exceção atual são as salas do chat, na memória do processo. |
| RNF-CON-02: pagamento e solicitação idempotentes | Já atendido (`Idempotency-Key`). Evita que reenvios sob carga multipliquem as escritas. |
| RNF-CON-04: chat reenvia sem duplicar | Atendido no servidor pelo `clientId` da mensagem (#557, em revisão no PR 121). |
| RNF-CON-05: vaga conferida no envio e no aceite | É a origem da trava por Host no aceite. Vira limite conhecido (seção 6.4). |

## 4. Cálculo de capacidade

### 4.1 Média e pico

| | Por dia | Média (req/s) | Pico 10× (req/s) |
| --- | --- | --- | --- |
| Escritas | 1.000.000 | 11,6 | **116** |
| Leituras | 2.000.000 | 23,1 | **231** |
| **Total** | **3.000.000** | **34,7** | **347** |

Conta: 1.000.000 ÷ 86.400 s = 11,57 escritas/s; 2.000.000 ÷ 86.400 s = 23,15 leituras/s.

Para comparar: se a janela fosse 1 hora, a média seria de 833 req/s e o pico de 8.333 req/s, 24 vezes mais. Por isso a janela (P1) é a decisão que mais pesa.

### 4.2 Distribuição por operação \[assunção\]

Base para o script de carga da #578. As operações são as do card da #578, e os pesos seguem o uso esperado do App: o chat e a rotina são as escritas mais frequentes, e a busca é a leitura mais frequente.

| Escrita | Peso | No pico (req/s) | | Leitura | Peso | No pico (req/s) |
| --- | --- | --- | --- | --- | --- | --- |
| Enviar mensagem | 40% | 46 | | Busca de prestadores | 35% | 81 |
| Registrar rotina | 25% | 29 | | Detalhe do prestador | 25% | 58 |
| Criar solicitação | 15% | 17 | | Histórico do chat | 15% | 35 |
| Aceitar ou recusar | 15% | 17 | | Acompanhamento | 15% | 35 |
| Cadastrar pet | 5% | 6 | | Minhas contratações | 10% | 23 |

## 5. Limites do ambiente atual (Railway)

Levantado em 27/11/2026 pela CLI do Railway (projeto `hospetse-infra`, ambiente `production`), só com leitura.

| Item | Valor |
| --- | --- |
| Ambientes | 1 (`production`). Não existe ambiente de testes |
| Região | `ams`, para a API e o banco |
| Réplicas | 1 por serviço (`backend`, `auth-service`, `backend-service-db`, `auth-service-db`) |
| Limite por serviço | 8 vCPU e 8 GB de memória. O plano não foi confirmado pela CLI (o faturamento é do dono do workspace) |
| Conexão da API com o banco | Rede privada (`*.railway.internal:5432`), sem `connection_limit` na URL |
| PostgreSQL | 18.6, `max_connections = 500`, `shared_buffers = 128MB` |
| Volume do banco do back-end | 500 MB, com 119 MB em uso. Os dados ocupam 10 MB |
| Uso nos últimos 7 dias | Menos de 0,01 vCPU e cerca de 56 MB de memória na API |
| Timeout por consulta | `statement_timeout = 2000` ms em todas as consultas (`src/lib/prisma.js:8`) |

## 6. Onde o cenário aperta

As estimativas abaixo são de ordem de grandeza. O script da #578 mede os números reais, e esta seção é atualizada com eles.

### 6.1 Conexões com o banco

Cada requisição ocupa uma conexão do pool do Prisma enquanto conversa com o banco. Pela lei de Little:

> conexões ocupadas ≈ requisições por segundo × tempo que cada uma segura a conexão

| | No pico (req/s) | Tempo com a conexão \[assunção\] | Conexões ocupadas |
| --- | --- | --- | --- |
| Escritas | 116 | 20 ms (transação com 4 a 6 consultas) | 2,3 |
| Leituras | 231 | 5 ms (1 ou 2 consultas) | 1,2 |
| **Total** | | | **~3,5** |

- **Pool:** hoje a URL não define o `connection_limit`. O Prisma usa o padrão (número de CPUs × 2 + 1), que depende de quantas CPUs o container enxerga. A ADR-017 propõe fixar o `connection_limit` em 10 por réplica: cerca de 3 vezes a necessidade estimada no pico.
- **Postgres:** `max_connections = 500` dá folga para muitas réplicas. A conta é réplicas × `connection_limit` ≤ 500, menos as conexões de administração.

### 6.2 CPU da API

O Node roda o código JavaScript numa única thread por processo. Cada requisição gasta CPU com o JWT RS256, o JSON, a validação e a montagem das consultas do Prisma. Com 2 a 5 ms de CPU por requisição \[assunção\], um processo atende de 200 a 500 req/s. **O pico de 347 req/s fica perto do limite de uma réplica**: esse é o principal motivo das réplicas na ADR-017.

### 6.3 Crescimento do banco

Cada escrita grava em média 1 a 2 linhas, por exemplo a mensagem e a notificação dela, ou a solicitação e a notificação dela. Com os índices, isso dá **cerca de 1 KB por escrita** \[assunção\].

| | Valor |
| --- | --- |
| Por dia (1M de escritas) | ~1 GB |
| Espaço livre hoje | ~380 MB |
| 30 dias (RNF-CON-06) | ~30 GB |

**Medido no teste de carga (#579), aprovado pela PO na #576:** 614 a 706 bytes por escrita, ou seja, **cerca de 0,61 GB por dia**, uns **18 GB em 30 dias** e um volume de uns **23 GB** com o alerta em 80%. Esse valor substitui a estimativa de 1 KB por escrita da tabela acima.

**Plano de capacidade:** o volume do Railway (500 MB) não comporta o cenário completo hoje e não é ampliado agora (sem custo novo). Ele é ampliado quando o alerta de 80% disparar ou quando houver tráfego real, com a estimativa de custo. Também fica para avaliar uma política de retenção (arquivar mensagens e logs antigos) para reduzir o volume.

**É o primeiro limite que estoura:** o volume de 500 MB não aguenta nem 1 dia do cenário. O RNF-CON-06 deixa isso explícito. A ADR-017 traz as opções: aumentar o volume ou definir retenção para as tabelas que só crescem (mensagens e notificações). O tamanho real por escrita é medido na #578, comparando o `pg_total_relation_size` das tabelas antes e depois do teste.

### 6.4 Contenção por Host

O aceite trava a linha do Host (`SELECT ... FOR UPDATE`, `src/reservations/decide-host-reservation.service.js:63`) para que 2 aceites não ocupem a mesma última vaga (RNF-CON-05). Hosts diferentes correm em paralelo; os aceites do mesmo Host correm em fila. Com 20 ms por transação, um Host aceita até cerca de 50 solicitações por segundo, muito acima do uso real de um hotel. É um **limite conhecido**, não um gargalo do cenário.

## 7. Como verificar

Três tasks do HSP-PBI-083 provam estes RNFs:

| Task | O que faz | Responsável |
| --- | --- | --- |
| #577 (TSK-02) | Massa de dados fictícios com Faker, em ambiente isolado | Raul (concluída) |
| #578 (TSK-03) | Script k6 com a proporção 1:2 e os limites abaixo | Lucas |
| #579 (TSK-04) | Executa o teste, aplica ajustes, repete e publica o relatório na Wiki › Estratégia de Testes | Raul |

**Os números deste documento mudam com o resultado.** Os itens marcados como \[assunção\] são trocados pelos valores medidos na #579. Uma meta não atingida (AC-04 do HSP-PBI-083) termina de 2 formas, registradas aqui e na ADR-017: com um ajuste aplicado e o teste repetido, ou com uma limitação aceita pela PO.

O script k6 da #578 transforma estes RNFs em limites (thresholds). Se algum limite for ultrapassado, o teste falha.

| RNF | Threshold no k6 |
| --- | --- |
| RNF-DES-04 | Cenário `constant-arrival-rate` com 116 escritas/s e 231 leituras/s por 10 min |
| RNF-DES-05 | `http_req_duration{kind:read}`: `p(95)<500`; busca (`http_req_duration{op:search}`): `p(95)<3000` |
| RNF-DES-06 | `http_req_duration{kind:write}`: `p(95)<1000` |
| RNF-DES-07 | `http_req_failed`: `rate<0.01`, contando só 5xx, timeout e falha de conexão |
| RNF-CON-06 | Fora do k6: tamanho das tabelas antes e depois do teste, convertido em GB por dia |

**Ambiente do teste (P4):**
- API, PostgreSQL e Redis em Docker, com **1 vCPU e 1 GB para a API**, menos que os 8 vCPU e 8 GB do Railway.
- Banco descartável, criado só para o teste.
- Se o cenário passa com menos recursos, a produção tem margem. O relatório da #578 registra essa diferença.
- O teste não roda no Railway porque lá só existe o ambiente de produção (dados reais) e o uso de CPU, memória e rede é cobrado.

## 8. Decisões para a PO

| # | Decisão | Proposta |
| --- | --- | --- |
| D1 | Janela do cenário | 1 dia (P1) |
| D2 | Pico | 10 vezes a média (P2) |
| D3 | Metas de p95 e de erro | Leitura até 500 ms, escrita até 1 s, erro abaixo de 1% |
| D4 | Ambiente do teste de carga | Local, com Docker e recursos reduzidos (P4) |
| D5 | Crescimento do banco | 30 dias de cenário no volume, com alerta em 80% (RNF-CON-06) |
