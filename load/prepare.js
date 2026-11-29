// Preparação do teste de carga (HSP-PBI-083-TSK-03 #578). Roda depois do `npm run load:generate` (#577).
//   npm run load:prepare
// Lê prisma/load/output/users.json, cria um par de chaves RS256 só para o teste e assina um JWT por usuário.
// Grava em load/output/ (fora do git): jwt-public.pem (vai para a API de carga) e k6-data.json (lido pelo k6).
// O k6 não assina RS256; por isso os tokens saem prontos daqui, como o card pede ("tokens gerados antes").
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { exportSPKI, generateKeyPair, SignJWT } from 'jose';

const USERS = new URL('../prisma/load/output/users.json', import.meta.url);
const OUTPUT = new URL('./output/', import.meta.url);
// Mesmos iss e aud que a API confere (src/lib/jwt.js). Validade longa: cobre a preparação e uma execução de 10 min
const TOKEN_HOURS = 4;
// Status em que a conversa ainda aceita mensagem (src/conversations/conversation-policy.js)
const CLOSED_FOR_SENDING = ['completed', 'rejected', 'cancelled'];
// Pares Tutor, pet e Host compatíveis para o pedido de reserva: o bastante para variar sem montar todos
const MAX_COMBOS = 20000;

let users;
try {
    users = JSON.parse(readFileSync(USERS, 'utf8'));
} catch {
    console.error('Recusado: rode antes `npm run load:generate` (falta prisma/load/output/users.json).');
    process.exit(1);
}

const { publicKey, privateKey } = await generateKeyPair('RS256');
const sign = (authUserId) => new SignJWT({})
    .setProtectedHeader({ alg: 'RS256' })
    .setSubject(authUserId)
    .setIssuer('hospetse-auth-service')
    .setAudience('hospetse-backend')
    .setExpirationTime(`${TOKEN_HOURS}h`)
    .sign(privateKey);

const tutors = [];
for (const tutor of users.tutors) tutors.push({ token: await sign(tutor.authUserId), petIds: tutor.petIds });
const hosts = [];
for (const host of users.hosts) hosts.push({ token: await sign(host.authUserId), providerId: host.providerId });

// Pedido de reserva: pet que o Host aceita (espécie e porte; os Hosts da massa aceitam qualquer raça)
const combos = [];
for (let attempt = 0; combos.length < MAX_COMBOS && attempt < MAX_COMBOS * 20; attempt++) {
    const tutorIndex = Math.floor(Math.random() * users.tutors.length);
    const hostIndex = Math.floor(Math.random() * users.hosts.length);
    const pet = users.tutors[tutorIndex].pets[Math.floor(Math.random() * users.tutors[tutorIndex].pets.length)];
    const host = users.hosts[hostIndex];
    if (host.acceptedSpecies.includes(pet.petSpecies) && host.acceptedSizes.includes(pet.petSize)) {
        combos.push({ tutor: tutorIndex, petId: pet.id, serviceId: host.serviceId });
    }
}

const statusOf = new Map(users.reservations.map((reservation) => [reservation.id, reservation]));
// Só as conversas de uma reserva: a de antes da solicitação (sem reserva) ainda responde 404 na API (#548)
const contractConversations = users.conversations.filter((c) => c.reservation);
const data = {
    tutors,
    hosts,
    combos,
    // Aceite e recusa: cada uma é decidida uma vez; depois responde 409 (regra de negócio, esperado)
    requested: users.reservations.filter((r) => r.status === 'requested').map((r) => ({ id: r.id, host: r.host })),
    // Acompanhamento: qualquer contratação, lida pelo Tutor dela
    contracts: users.reservations.map((r) => ({ id: r.id, tutor: r.tutor })),
    // Histórico: conversa de reserva em qualquer status; envio: só as de contratação aberta
    conversations: contractConversations.map((c) => ({ id: c.id, tutor: statusOf.get(c.reservation).tutor })),
    openConversations: contractConversations
        .filter((c) => !CLOSED_FOR_SENDING.includes(statusOf.get(c.reservation).status))
        .map((c) => ({ id: c.id, tutor: statusOf.get(c.reservation).tutor })),
};

mkdirSync(OUTPUT, { recursive: true });
writeFileSync(new URL('jwt-public.pem', OUTPUT), await exportSPKI(publicKey));
writeFileSync(new URL('k6-data.json', OUTPUT), JSON.stringify(data));
console.log(Object.entries(data).map(([key, list]) => `${key}: ${list.length}`).join(', '));
console.log('Gerados load/output/jwt-public.pem e load/output/k6-data.json');
