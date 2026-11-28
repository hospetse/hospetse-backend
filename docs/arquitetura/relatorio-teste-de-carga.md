# Relatório do teste de carga (1M de escritas e 2M de leituras)

**Task:** HSP-PBI-083-TSK-04 (#579). **PBI:** #575 HSP-PBI-083.
**Destino:** Wiki › Estratégia de Testes.
**Metas:** `docs/arquitetura/rnf-capacidade.md` (RNF-DES-04 a 07 e RNF-CON-06, PR 124). **Arquitetura:** ADR-017.
**Script:** `load/carga.js` (#578, PR 125). Como rodar: README, seção "Teste de carga".

## 1. Resumo

O cenário do regulamento foi executado na taxa de pico por 10 minutos: **116 escritas/s e 231 leituras/s, 347 req/s no total**.

**Todas as metas foram atingidas**, com a API limitada a 1 vCPU e 1 GB, menos que os 8 vCPU e 8 GB do Railway.

| Meta | Resultado (execução oficial) | Situação |
| --- | --- | --- |
| RNF-DES-04: 347 req/s no pico por 10 min, proporção 1:2 | 347,0 iterações/s; 208.202 no total, 0 descartadas | Atingida |
| RNF-DES-05: p95 de leitura até 500 ms | 4,2 ms | Atingida |
| RNF-DES-05 / DES-02: p95 da busca até 3 s | 10,1 ms | Atingida |
| RNF-DES-06: p95 de escrita até 1 s | 8,4 ms (HTTP) e 5 ms (mensagem pelo WebSocket) | Atingida |
| RNF-DES-07: erro abaixo de 1% | 0,001% (2 em 171.004 HTTP; 0 em 37.198 mensagens) | Atingida |
| RNF-CON-06: volume do banco para 30 dias | 0,61 GB por dia contra um volume de 500 MB | **Não atendida no Railway atual**: ação na seção 6 |

## 2. Ambiente

| Item | Valor |
| --- | --- |
| Máquina | Apple M1 Pro, 8 núcleos, 16 GB, ligada na tomada |
| Execução | Docker local (`load/docker-compose.yml`), isolado da produção e sem o Stripe real |
| API | Imagem do `Dockerfile`, **1 vCPU e 1 GB**, 1 réplica, Node 22 |
| Banco | PostgreSQL 16, banco `hospetse_load` descartável |
| k6 | 1.0.0, no mesmo Docker |
| Massa de dados (#577) | 5.000 Tutores, 10.000 pets, 500 Hosts, 30.000 reservas, 5.000 conversas (2.500 de reserva) e ~30.000 mensagens |
| Tokens | Assinados antes do teste com uma chave só do teste (`npm run load:prepare`) |

**Operações e pesos** (rnf-capacidade.md, seção 4.2):
- **Escrita:** mensagem por WebSocket (40), solicitação (15), aceite ou recusa (15) e cadastro de pet (5).
- **Leitura:** busca (35), detalhe do Host (25), histórico do chat (15), acompanhamento (15) e minhas contratações (10).
- **Registrar rotina** ficou de fora porque a rota ainda não existe (#539).

## 3. Execuções

| | Execução 1 | Execução 2 (oficial) |
| --- | --- | --- |
| Data | 28/11/2026, 17:57 | 28/11/2026, 18:13 |
| Duração da carga | 10 min, **com 30 s de sono do Mac no meio** | 10m00,0s |
| Saída do k6 | 0 | 0 |
| Iterações | 208.202 | 208.202 |
| p95 leitura / busca / escrita / mensagem | 4,4 / 10,9 / 8,8 / 5 ms | 4,2 / 10,1 / 8,4 / 5 ms |
| Falhas | 1 HTTP | 2 HTTP |
| CPU da API (mediana / máx.) | 82% / 106% | 81% / 101% |
| CPU do banco (mediana / máx.) | 66% / 116% | 65% / 105% |
| Memória da API (máx.) | 100 MB | 91 MB |
| Crescimento do banco | 49,0 MB, 706 bytes por escrita | 42,6 MB, 614 bytes por escrita |

**Execução 1:** o Mac entrou em sono por inatividade, na bateria (`pmset -g log`: "Entering Sleep state due to 'Idle Sleep'" às 18:03:07 e "Wake" às 18:03:37). As requisições em andamento ficaram paradas cerca de 27,5 s, o que distorce o máximo, e uma decisão falhou. As metas de p95 e de erro não foram afetadas, mas ela fica só como observação.

**Execução 2:** com o Mac na tomada e `caffeinate -dimsu` para impedir o sono. É a execução oficial.

As evidências estão em `docs/arquitetura/carga/`:
- `execucao-N-resumo.json`: o resumo do k6 (`--summary-export`).
- `execucao-N-resultado.txt`: o relatório final do k6.

## 4. Extrapolação para o volume diário

- **O cenário diário (RNF-DES-04)** dá uma média de **34,7 req/s**. O teste rodou 10 vezes isso (o pico) por 10 minutos, ou seja, 208.202 iterações, cerca de 7% do volume de um dia inteiro concentrado em 10 minutos.
- **CPU:** no pico, a API trabalhou a ~81% de 1 núcleo. Na média do dia, a carga é 10 vezes menor, e a estimativa é de uns 8% de CPU. É uma proporção linear, não medida.
- **Banco:** com 614 a 706 bytes por escrita medidos, **1 milhão de escritas por dia grava 0,61 a 0,71 GB por dia**. Isso substitui a estimativa de ~1 GB por dia (1 KB por escrita) do rnf-capacidade.md.

## 5. Gargalos e o que foi feito

### 5.1 Conexão reaproveitada derrubada pelo servidor (ajuste aplicado)

**O que aconteceu:** as 2 falhas da execução 2 foram `connection reset by peer`, ambas em POST:
- 21:15:18 UTC, `POST /api/v1/me/pets`;
- 21:17:11 UTC, `POST …/reservations/{id}/accept`.

A API não registrou nenhum erro nesse período.

**Causa:**
- O Node fecha conexões paradas depois de **5 s** (`keepAliveTimeout` padrão, conferido no container).
- O cliente reaproveita a conexão e, às vezes, manda a requisição no mesmo instante em que o servidor a fecha.
- O cliente do k6 repete sozinho um GET que cai assim, mas não um POST. Por isso só POST falhou.

**Ação:** `index.js` passou a usar `keepAliveTimeout = 65000` e `headersTimeout = 66000`. O servidor deixa a conexão parada aberta por mais tempo que o proxy do Railway e os clientes, e quem fecha é o cliente.
- **Conferido:** a resposta agora traz `Keep-Alive: timeout=65`; antes era `timeout=5`.
- **Pico de 1 min depois do ajuste:** 0 falhas em 17.098 requisições.

Como essa falha é rara (2 em 171 mil), só uma nova execução de 10 minutos confirma o efeito.

### 5.2 CPU da API perto do limite de 1 processo (limitação aceita, com evolução decidida)

**O que aconteceu:** a CPU da API ficou com mediana de 81% (máximo de 101%) de 1 núcleo. O gatilho da ADR-017 para réplicas é 70%, então **ele foi atingido**.

O Node executa o código numa única thread. Por isso, 1 processo usa na prática cerca de 1 núcleo, mesmo no Railway com 8 vCPU.

**Situação:** todas as metas foram cumpridas, e a folga de CPU no pico é de ~20%.

**Ação decidida:**
- **Redis** (ADR-004, já aceita), em task futura:
  - **pub/sub do chat**, que libera as réplicas da API. Hoje as salas ficam na memória do processo (`src/conversations/chat-socket.js:19`);
  - **cache da busca e do detalhe**, para cumprir a ADR-004, ainda que as leituras de hoje (p95 de 4 a 10 ms) não precisem.
- **Réplicas da API** no Railway, depois do pub/sub.

### 5.3 Volume do banco (ação com o responsável pela infraestrutura e a PO)

O volume do banco do back-end no Railway tem **500 MB**, e o cenário grava 0,61 a 0,71 GB por dia. Ele **não aguenta 1 dia** do cenário.

O RNF-CON-06 pede 30 dias, ou seja, **~20 GB**. As opções são aumentar o volume (tem custo) ou definir retenção para as tabelas que só crescem (mensagens e notificações).

### 5.4 O que não foi gargalo

| Componente | Medição | Conclusão |
| --- | --- | --- |
| Escritas síncronas (transação e idempotência) | p95 de 8,4 ms | Não precisa de fila nas escritas principais |
| Leituras | p95 de 4,2 ms, busca com 10,1 ms | Cache não é necessário pelo desempenho |
| Conexões com o banco | 1 réplica, longe do `max_connections = 500` | Não precisa de PgBouncer |
| Banco (CPU) | Mediana de 65% | Tem folga; o pico chegou a 105% em amostras curtas |

## 6. Limitações aceitas e próximos passos

| Item | Decisão |
| --- | --- |
| Redis (pub/sub do chat e cache) | Implementar em task futura (seção 5.2) |
| Fila (BullMQ ou pg-boss) | Não precisa agora. Fica como evolução para push e e-mail; o outbox (`notifications`, #554) já está pronto |
| Volume do banco | Aumentar ou definir retenção, com o responsável pelo Railway e a PO (seção 5.3) |
| Registrar rotina | Entra no script quando a rota existir (#539) |
| Ambiente | O teste roda numa máquina de desenvolvimento, e o k6 divide a CPU com a API e o banco. É preciso máquina livre, na tomada e sem sono |
| Nova execução de 10 min | Para confirmar o ajuste do keep-alive (seção 5.1) |
| rnf-capacidade.md | Trocar as estimativas pelos valores medidos: 614 a 706 bytes por escrita e CPU de 81% no pico, depois do merge do PR 124 |
