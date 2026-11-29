// Teste de carga do HSP-PBI-083 (HSP-PBI-083-TSK-03 #578): 1 escrita para cada 2 leituras, na taxa de pico.
// Metas e taxa: docs/arquitetura/rnf-capacidade.md (RNF-DES-04 a 07). Como rodar: README, seção "Teste de carga".
// Se uma meta for ultrapassada, o k6 termina com código 99 (threshold) e o teste falha.
/* global __ENV, open */ // globais do k6
import http from 'k6/http';
import { check } from 'k6';
import { SharedArray } from 'k6/data';
import { Rate, Trend } from 'k6/metrics';
import { WebSocket } from 'k6/experimental/websockets'; // k6 1.0.0 (imagem fixada no docker-compose)

// Nunca contra produção: só a API de carga local (docker compose) ou a máquina de quem roda
const ALLOWED_HOSTS = ['localhost', '127.0.0.1', 'api'];
const BASE_URL = __ENV.BASE_URL || 'http://api:3000';
const host = BASE_URL.replace(/^https?:\/\//, '').split(/[:/]/)[0];
if (!/^http:\/\//.test(BASE_URL) || !ALLOWED_HOSTS.includes(host)) {
    throw new Error(`Recusado: BASE_URL precisa ser http em ${ALLOWED_HOSTS.join(', ')} (veio ${BASE_URL}).`);
}
const WS_URL = BASE_URL.replace(/^http/, 'ws') + '/ws';

// Taxa de pico do RNF-DES-04 (116 escritas/s e 231 leituras/s por 10 min). SCALE reduz para o teste rápido do script
const SCALE = Number(__ENV.SCALE || 1);
const DURATION = __ENV.DURATION || '10m';
const WRITE_RATE = Math.max(1, Math.round(116 * SCALE));
const READ_RATE = Math.max(1, Math.round(231 * SCALE));
// Metas (ms). Sobrescrever só para provar que o teste falha quando uma meta é ultrapassada
const READ_P95 = Number(__ENV.READ_P95 || 500);
const SEARCH_P95 = Number(__ENV.SEARCH_P95 || 3000);
const WRITE_P95 = Number(__ENV.WRITE_P95 || 1000);

const DATA = '/data/k6-data.json';
const load = (key) => new SharedArray(key, () => JSON.parse(open(DATA))[key]);
const tutors = load('tutors');
const hosts = load('hosts');
const combos = load('combos');
const requested = load('requested');
const contracts = load('contracts');
const conversations = load('conversations');
const openConversations = load('openConversations');
// As mesmas cidades da massa (prisma/load/generate.js)
const CITIES = ['São Paulo', 'Campinas', 'Rio de Janeiro', 'Belo Horizonte', 'Curitiba', 'Maringá', 'Porto Alegre', 'Florianópolis', 'Salvador', 'Recife'];

// Mensagem pelo WebSocket: do envio até a confirmação gravada voltar (RNF-DES-06 vale para ela também)
const wsSend = new Trend('ws_send_duration', true);
const wsFailed = new Rate('ws_failed');

export const options = {
    // 1 VU pré-alocado por requisição/s: criar VU no meio do teste atrasa o início e o k6 descarta a iteração
    scenarios: {
        writes: { executor: 'constant-arrival-rate', exec: 'writes', rate: WRITE_RATE, timeUnit: '1s', duration: DURATION, preAllocatedVUs: WRITE_RATE, maxVUs: 600 },
        reads: { executor: 'constant-arrival-rate', exec: 'reads', rate: READ_RATE, timeUnit: '1s', duration: DURATION, preAllocatedVUs: READ_RATE, maxVUs: 600 },
    },
    thresholds: {
        // RNF-DES-05: leituras até 500 ms; a busca tem o limite próprio de 3 s (RNF-DES-02)
        'http_req_duration{kind:read}': [`p(95)<${READ_P95}`],
        'http_req_duration{kind:search}': [`p(95)<${SEARCH_P95}`],
        // RNF-DES-06: escritas até 1 s, inclusive a mensagem do chat
        'http_req_duration{kind:write}': [`p(95)<${WRITE_P95}`],
        ws_send_duration: [`p(95)<${WRITE_P95}`],
        // RNF-DES-07: erro abaixo de 1%. 4xx da regra de negócio (vaga, já decidida, pet não aceito) são esperados
        http_req_failed: ['rate<0.01'],
        ws_failed: ['rate<0.01'],
        // A proporção 1:2 precisa ter sido entregue: o k6 descarta iteração quando faltam VUs
        dropped_iterations: ['count<1'],
    },
};

const pick = (list) => list[Math.floor(Math.random() * list.length)];
const auth = (token) => ({ Authorization: `Bearer ${token}` });
// Respostas esperadas por operação: o resto conta em http_req_failed
const expect = (...statuses) => http.expectedStatuses(...statuses);
const uuid = () => 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = Math.random() * 16 | 0;
    return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
});
const isoDay = (offset) => new Date(Date.now() + offset * 86400000).toISOString().slice(0, 10);

// Pesos do rnf-capacidade.md (seção 4.2). "Registrar rotina" (25%) fica de fora até a rota existir (#539);
// o peso dela é dividido entre as outras escritas na mesma proporção.
const WRITES = [
    [40, sendMessage],
    [15, createReservation],
    [15, decideReservation],
    [5, createPet],
];
const READS = [
    [35, searchHosts],
    [25, hostDetails],
    [15, chatHistory],
    [15, timeline],
    [10, myContracts],
];

function weighted(table) {
    const total = table.reduce((sum, [weight]) => sum + weight, 0);
    let roll = Math.random() * total;
    for (const [weight, operation] of table) {
        roll -= weight;
        if (roll < 0) return operation;
    }
    return table[table.length - 1][1];
}

export function writes() {
    weighted(WRITES)();
}

export function reads() {
    weighted(READS)();
}

function createReservation() {
    const combo = pick(combos);
    const start = 30 + Math.floor(Math.random() * 60);
    const res = http.post(`${BASE_URL}/api/v1/reservations`, JSON.stringify({
        serviceId: combo.serviceId, petId: combo.petId, startDate: isoDay(start), endDate: isoDay(start + 1 + Math.floor(Math.random() * 4)),
    }), {
        headers: { ...auth(tutors[combo.tutor].token), 'Content-Type': 'application/json', 'Idempotency-Key': uuid() },
        tags: { kind: 'write', op: 'create_reservation' },
        // 409: sem vaga, período bloqueado ou pet já hospedado no período
        responseCallback: expect(201, 409),
    });
    check(res, { 'solicitação: 201 ou 409': (r) => r.status === 201 || r.status === 409 });
}

function decideReservation() {
    const reservation = pick(requested);
    const accept = Math.random() < 0.7;
    const url = `${BASE_URL}/api/v1/me/host/reservations/${reservation.id}/${accept ? 'accept' : 'reject'}`;
    const res = http.post(url, accept ? null : JSON.stringify({ reason: 'Sem vaga no período' }), {
        headers: { ...auth(hosts[reservation.host].token), 'Content-Type': 'application/json' },
        tags: { kind: 'write', op: accept ? 'accept' : 'reject' },
        // 409: já decidida, sem vaga ou pet já hospedado. Cada solicitação da massa só é decidida uma vez
        responseCallback: expect(200, 409),
    });
    check(res, { 'decisão: 200 ou 409': (r) => r.status === 200 || r.status === 409 });
}

function createPet() {
    const res = http.post(`${BASE_URL}/api/v1/me/pets`, JSON.stringify({
        name: `Pet ${Math.floor(Math.random() * 100000)}`, species: Math.random() < 0.6 ? 'dog' : 'cat', size: pick(['small', 'medium', 'large']),
    }), {
        headers: { ...auth(pick(tutors).token), 'Content-Type': 'application/json' },
        tags: { kind: 'write', op: 'create_pet' },
        responseCallback: expect(201),
    });
    check(res, { 'pet: 201': (r) => r.status === 201 });
}

// Uma conexão por iteração: entra na sala, envia com clientId e espera a confirmação já gravada
function sendMessage() {
    const conversation = pick(openConversations);
    const clientId = uuid();
    const ws = new WebSocket(WS_URL, null, { headers: auth(tutors[conversation.tutor].token), tags: { kind: 'write', op: 'send_message' } });
    let sentAt;
    let done = false;
    let timer;
    // reason entra no log da falha, para separar timeout, erro do servidor e conexão
    const finish = (ok, reason) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        wsFailed.add(!ok);
        if (!ok) console.warn(`ws falhou: ${reason}`);
        ws.close();
    };
    ws.onopen = () => ws.send(JSON.stringify({ type: 'join', conversationId: conversation.id }));
    ws.onmessage = (event) => {
        const message = JSON.parse(event.data);
        if (message.type === 'joined') {
            sentAt = Date.now();
            ws.send(JSON.stringify({ type: 'send', conversationId: conversation.id, text: 'Tudo certo com o pet?', clientId }));
        } else if (message.type === 'message' && message.clientId === clientId) {
            wsSend.add(Date.now() - sentAt, { kind: 'write', op: 'send_message' });
            finish(true);
        } else if (message.type === 'error') {
            // A recusa de uma solicitação durante o teste encerra a conversa dela: regra de negócio, como o 409 no HTTP
            finish(message.code === 'CONVERSATION_CLOSED', message.code);
        }
    };
    ws.onerror = (event) => finish(false, `conexão: ${event.error ?? 'erro'}`);
    // Sem resposta em 5 s: conta como falha (o p95 da escrita é 1 s)
    timer = setTimeout(() => finish(false, 'timeout de 5 s'), 5000);
}

function get(path, token, tags) {
    const res = http.get(`${BASE_URL}${path}`, { headers: token ? auth(token) : {}, tags, responseCallback: expect(200) });
    check(res, { [`${tags.op}: 200`]: (r) => r.status === 200 });
}

function searchHosts() {
    get(`/api/v1/hosts/search?city=${encodeURIComponent(pick(CITIES))}`, pick(tutors).token, { kind: 'search', op: 'search' });
}

function hostDetails() {
    get(`/api/v1/hosts/${pick(hosts).providerId}`, pick(tutors).token, { kind: 'read', op: 'host_details' });
}

function chatHistory() {
    const conversation = pick(conversations);
    get(`/api/v1/conversations/${conversation.id}/messages`, tutors[conversation.tutor].token, { kind: 'read', op: 'chat_history' });
}

function timeline() {
    const contract = pick(contracts);
    get(`/api/v1/contracts/${contract.id}/timeline`, tutors[contract.tutor].token, { kind: 'read', op: 'timeline' });
}

function myContracts() {
    get('/api/v1/me/contracts', pick(tutors).token, { kind: 'read', op: 'my_contracts' });
}
