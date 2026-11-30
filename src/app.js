import express from 'express';
import cors from 'cors';
import { fileURLToPath } from 'node:url';
import { prisma } from './lib/prisma.js';
import { requireServiceToken } from './middlewares/service-token.js';
import { provisionUserController } from './users/internal-users.controller.js';
import { requireUser } from './middlewares/user-token.js';
import { adminMeController, meController } from './users/me.controller.js';
import {
    approveProviderController,
    getProviderValidationController,
    listProviderValidationsController,
    rejectProviderController,
} from './admin/provider-validations.controller.js';
import { getUserController, listUsersController } from './admin/users.controller.js';
import { tutorProfileController } from './tutors/tutor-profile.controller.js';
import { hostDetailsController } from './hosts/host-details.controller.js';
import { getCareProfileController, getHostProfileController, saveCareDraftController, saveHostDraftController, submitCareProfileController, submitHostProfileController } from './hosts/host-profile.controller.js';
import { addCareDocumentController, addCarePhotoController, addHostDocumentController, addHostPhotoController, careDocumentLinkController, hostDocumentLinkController } from './hosts/host-files.controller.js';
import { uploadFile } from './middlewares/upload-file.js';
import { searchHostsController } from './hosts/host-search.controller.js';
import { getCareAvailabilityController, saveCareAvailabilityController, searchCareProvidersController } from './providers/care-availability.controller.js';
import { careDetailsController } from './providers/care-details.controller.js';
import { createServiceRequestController, decideServiceRequestController, listReceivedServiceRequestsController,
    startServiceRequestController, finishServiceRequestController, getServiceRequestAccessController } from './providers/service-request.controller.js';
import { blockPeriodController, getAgendaController, unblockDayController } from './hosts/agenda.controller.js';
import { requireCanContract } from './middlewares/can-contract.js';
import { requireAdmin } from './middlewares/admin-only.js';
import { startContractController } from './contracts/contracts.controller.js';
import { createPetController, deletePetController, listPetsController, updatePetController } from './pets/pet.controller.js';
import { createReservationController } from './reservations/create-reservation.controller.js';
import { listHostReservationsController } from './reservations/list-host-reservations.controller.js';
import { createActivitiesController, listActivitiesController } from './reservations/activity.controller.js';
import { acceptHostReservationController, checkInHostReservationController, checkOutHostReservationController, rejectHostReservationController } from './reservations/decide-host-reservation.controller.js';
import { stripeWebhookController } from './payments/webhook.controller.js';
import { getContractPaymentController, payContractController } from './payments/contract-payment.controller.js';
import { listMessagesController, openConversationController } from './conversations/conversation.controller.js';
import { listMyContractsController } from './contracts/my-contracts.controller.js';
import { getContractTimelineController } from './contracts/timeline.controller.js';
import { listMyNotificationsController } from './notifications/notification.controller.js';
import { createReportController } from './reports/report.controller.js';
import { decideOccurrenceController, listOccurrencesController } from './admin/occurrences.controller.js';
import { reactivateUserController, revertPenaltyController } from './admin/penalties.controller.js';
import { approveRefundController, createRefundController, listRefundsController, rejectRefundController } from './refunds/refund.controller.js';
import { failPayoutController, getBalanceController, listMyPayoutsController, listPayoutsController, payPayoutController, requestPayoutController } from './payouts/payout.controller.js';

// Tempo máximo que /health/ready espera pela verificação do banco.
export const READY_TIMEOUT_MS = 2000;

const app = express();

// CORS (#516): só as origens do CORS_ORIGINS chamam o back-end pelo navegador. Antes do guard do /api/v1,
// porque o preflight não leva token
app.use(cors({ origin: process.env.CORS_ORIGINS?.split(',').map((origin) => origin.trim()) ?? [] }));

// Rotas públicas (inventário no docs/openapi.yaml): /health, /health/ready e a documentação em /docs, fora do /api/v1.

// Liveness: só confirma que o processo responde; não acessa o banco.
app.get('/health', (req, res)=>{
    res.status(200).json(
        { status: "Server is running"}
    );
    console.log("/health");
});

// Readiness: executa SELECT 1 com limite de READY_TIMEOUT_MS; nunca escreve.
app.get('/health/ready', async (req, res)=>{
    let timer;
    try {
        await Promise.race([
            prisma.$queryRaw`SELECT 1`,
            new Promise((_, reject) => {
                timer = setTimeout(() => reject(new Error('timeout')), READY_TIMEOUT_MS);
            }),
        ]);
        res.status(200).json({ status: 'ready', database: 'ok' });
    } catch {
        res.status(503).json({ status: 'not_ready', database: 'unavailable' });
    } finally {
        clearTimeout(timer);
    }
});

// Documentação da API (TSK-02 #501): página do Swagger UI e o contrato que ela lê.
const docsDir = fileURLToPath(new URL('../docs/', import.meta.url));
app.get('/docs', (req, res) => res.sendFile('index.html', { root: docsDir }));
app.get('/docs/openapi.yaml', (req, res) => res.type('text/yaml').sendFile('openapi.yaml', { root: docsDir }));

// Retorno do gateway (#528, ADR-016). Fora do /api/v1: quem chama é o Stripe, autenticado pela assinatura, não por JWT.
// express.raw, e não express.json: a assinatura confere o corpo exatamente como chegou.
app.post('/webhooks/stripe', express.raw({ type: 'application/json' }), stripeWebhookController);

// Protegido por padrão (TSK-04 #298): tudo sob /api/v1 exige autenticação antes de chegar na rota,
// então uma rota nova já nasce protegida. As internas usam o token de serviço do Auth; o resto, o JWT do usuário.
// Um middleware só decide o token: o regex casa /internal como as rotas do Express (sem diferenciar maiúsculas, com ou sem / no fim).
app.use('/api/v1', (req, res, next) =>
    (/^\/internal(\/|$)/i.test(req.path) ? requireServiceToken(req, res, next) : requireUser(req, res, next)));

// A decisão é do cuidador autenticado. A guarda de contratação abaixo é para o Tutor.
app.post('/api/v1/service-requests/:id/decision', express.json(), decideServiceRequestController);
app.patch('/api/v1/service-requests/:id/start', uploadFile('photo', 3), startServiceRequestController);
app.patch('/api/v1/service-requests/:id/finish', uploadFile('photo', 3), finishServiceRequestController);
app.get('/api/v1/service-requests/:id/access', getServiceRequestAccessController);

// Contratação protegida por padrão (TSK-05 #263): todo POST sob estes caminhos exige conta e perfil aptos.
// Só o POST: consultar ou cancelar o que já existe continua liberado para quem não pode mais contratar.
// A rotina diária (#539) fica fora: quem registra é o Host, que não contrata nada.
const CONTRACT_PATHS = ['/api/v1/reservations', '/api/v1/service-requests', '/api/v1/checkout'];
const isActivityPath = (path) => /^\/[^/]+\/activities\/?$/i.test(path);
app.use(CONTRACT_PATHS, (req, res, next) => (req.method === 'POST' && !isActivityPath(req.path) ? requireCanContract(req, res, next) : next()));

// Área administrativa protegida por padrão (HSP-PBI-007-TSK-04 #313): sem o papel, 403 em qualquer caminho sob /admin.
app.use('/api/v1/admin', requireAdmin);

// Confirma o papel para a Web depois do login (#313). Ordem: JWT do usuário → papel Administrador → controller.
app.get('/api/v1/admin/me', adminMeController);

// Fila e detalhe da validação de prestadores (#398). Ordem: JWT do usuário → papel Administrador → controller.
app.get('/api/v1/admin/provider-validations', listProviderValidationsController);
app.get('/api/v1/admin/provider-validations/:providerId', getProviderValidationController);
// Aprovação e reprovação (#404). Ordem: JWT do usuário → papel Administrador → (JSON, na reprovação) → controller.
app.post('/api/v1/admin/provider-validations/:providerId/approve', approveProviderController);
app.post('/api/v1/admin/provider-validations/:providerId/reject', express.json(), rejectProviderController);

// Consulta de usuários com filtros e detalhe (#580). Ordem: JWT do usuário → papel Administrador → controller.
app.get('/api/v1/admin/users', listUsersController);
app.get('/api/v1/admin/users/:id', getUserController);

// Fila de ocorrências e decisão (HSP-PBI-023-TSK-04 #414). Ordem: JWT do usuário → papel Administrador → (JSON, na decisão) → controller.
app.get('/api/v1/admin/occurrences', listOccurrencesController);
app.post('/api/v1/admin/occurrences/:id/decision', express.json(), decideOccurrenceController);
// Reversão de penalidade e reativação de conta inativa (HSP-PBI-023-TSK-06 #415). Ordem: JWT do usuário → papel Administrador → JSON → controller.
app.post('/api/v1/admin/penalties/:id/revert', express.json(), revertPenaltyController);
app.post('/api/v1/admin/users/:id/reactivate', express.json(), reactivateUserController);
// Fila de repasses e registro da transferência manual (HSP-PBI-074-TSK-02 #586). O comprovante vem com 4 campos de texto.
app.get('/api/v1/admin/payouts', listPayoutsController);
app.post('/api/v1/admin/payouts/:id/pay', uploadFile('document', 4), payPayoutController);
app.post('/api/v1/admin/payouts/:id/fail', express.json(), failPayoutController);
// Estorno integral e parcial com o Stripe (HSP-PBI-075-TSK-02 #590): o Administrador abre, analisa e aprova ou recusa
app.post('/api/v1/admin/reservations/:id/refunds', express.json(), createRefundController);
app.get('/api/v1/admin/refunds', listRefundsController);
app.post('/api/v1/admin/refunds/:id/approve', express.json(), approveRefundController);
app.post('/api/v1/admin/refunds/:id/reject', express.json(), rejectRefundController);

// Provisionamento do USER pelo Auth Server (TSK-01 #259). Ordem: token de serviço → leitura do JSON → controller.
app.put('/api/v1/internal/users/:authUserId', express.json(), provisionUserController);

// Estado do usuário e do perfil para o app (TSK-04 #262). Ordem: JWT do usuário → controller.
app.get('/api/v1/me', meController);

// Conclusão do perfil do Tutor (TSK-04 #275). Ordem: JWT do usuário → leitura do JSON → controller.
app.put('/api/v1/me/tutor-profile', express.json(), tutorProfileController);

// Busca de Hosts (HSP-PBI-030-TSK-01 #476). Antes de /hosts/:id: senão "search" cai no controller de detalhes (404).
app.get('/api/v1/hosts/search', searchHostsController);
app.get('/api/v1/providers/search', searchCareProvidersController);
app.get('/api/v1/providers/me/requests', listReceivedServiceRequestsController);
app.get('/api/v1/providers/:id', careDetailsController);
// Detalhes públicos do Host (HSP-PBI-031-TSK-01 #479). Ordem: JWT do usuário → controller (GET, sem body).
app.get('/api/v1/hosts/:id', hostDetailsController);

// Pets do Tutor (TSK-04 #369). Ordem: JWT do usuário → leitura do JSON → controller (exige ser Tutor).
app.post('/api/v1/me/pets', express.json(), createPetController);
app.get('/api/v1/me/pets', listPetsController);
app.put('/api/v1/me/pets/:id', express.json(), updatePetController);
app.delete('/api/v1/me/pets/:id', deletePetController);

// Solicitação de hospedagem (HSP-PBI-039-TSK-01 #494). Ordem: JWT do usuário → conta e perfil aptos → leitura do JSON → controller.
app.post('/api/v1/reservations', express.json(), createReservationController);
app.post('/api/v1/service-requests', express.json(), createServiceRequestController);
app.patch('/api/v1/reservations/:id/check-in', express.json(), checkInHostReservationController);
app.patch('/api/v1/reservations/:id/check-out', express.json(), checkOutHostReservationController);
// Rotina diária da hospedagem (HSP-PBI-050-TSK-01 #539). Ordem: JWT do usuário → (JSON, no registro) → controller.
app.post('/api/v1/reservations/:id/activities', express.json(), createActivitiesController);
app.get('/api/v1/reservations/:id/activities', listActivitiesController);

// Pagamento da contratação (HSP-PBI-067-TSK-01 #530). Ordem: JWT do usuário → conta e perfil aptos → JSON → controller.
app.post('/api/v1/contracts/:id/payment', requireCanContract, express.json(), payContractController);
// Comprovante do pagamento (#530). Consultar continua liberado para quem não pode mais contratar: só o JWT do usuário.
app.get('/api/v1/contracts/:id/payment', getContractPaymentController);

// Conversa da contratação (HSP-PBI-055-TSK-02 #548). Ordem: JWT do usuário → controller (Tutor ou Host da contratação).
app.post('/api/v1/contracts/:id/conversation', openConversationController);
app.get('/api/v1/conversations/:id/messages', listMessagesController);

// Minhas contratações (HSP-PBI-046-TSK-01 #533). Ordem: JWT do usuário → controller (só o Tutor, só as dele).
app.get('/api/v1/me/contracts', listMyContractsController);

// Acompanhamento da contratação (HSP-PBI-052-TSK-01 #542). Ordem: JWT do usuário → controller (só o Tutor da contratação).
app.get('/api/v1/contracts/:id/timeline', getContractTimelineController);

// Notificações do usuário (HSP-PBI-064-TSK-02 #555). Ordem: JWT do usuário → controller (só as do próprio usuário).
app.get('/api/v1/me/notifications', listMyNotificationsController);

// Denúncia de usuário ou conteúdo (HSP-PBI-023-TSK-03 #581). Ordem: JWT do usuário → leitura do JSON → controller (qualquer usuário).
app.post('/api/v1/reports', express.json(), createReportController);

// Solicitações recebidas pelo Host (HSP-PBI-041-TSK-01 #485). Ordem: JWT do usuário → controller (exige ser Host).
app.get('/api/v1/me/host/reservations', listHostReservationsController);

// Decisão do Host sobre a solicitação (HSP-PBI-042-TSK-01 #491). Ordem: JWT do usuário → (JSON, na recusa) → controller (exige ser Host).
app.post('/api/v1/me/host/reservations/:id/accept', acceptHostReservationController);
app.post('/api/v1/me/host/reservations/:id/reject', express.json(), rejectHostReservationController);

// Cadastro do Host (HSP-PBI-008-TSK-05 #325). Ordem: JWT do usuário → (JSON no PUT) → controller. O dono vem só do JWT.
app.put('/api/v1/me/provider', express.json(), saveCareDraftController);
app.get('/api/v1/me/provider', getCareProfileController);
app.post('/api/v1/me/provider/submit', express.json(), submitCareProfileController);
app.post('/api/v1/me/provider/documents', uploadFile('document'), addCareDocumentController);
app.post('/api/v1/me/provider/photos', uploadFile('photo'), addCarePhotoController);
app.get('/api/v1/me/provider/documents/:id', careDocumentLinkController);
app.get('/api/v1/me/provider/availability', getCareAvailabilityController);
// Saldo e solicitação de repasse do prestador (#586): hospedagem, visita e passeio
app.get('/api/v1/me/provider/balance', getBalanceController);
app.post('/api/v1/me/provider/payouts', express.json(), requestPayoutController);
app.get('/api/v1/me/provider/payouts', listMyPayoutsController);
app.put('/api/v1/me/provider/availability', express.json(), saveCareAvailabilityController);

app.put('/api/v1/me/host', express.json(), saveHostDraftController);
app.get('/api/v1/me/host', getHostProfileController);
app.post('/api/v1/me/host/submit', submitHostProfileController);

// Arquivos do cadastro do Host (#325). Ordem: JWT do usuário → leitura do arquivo (no POST) → controller. O dono vem só do JWT.
app.post('/api/v1/me/host/documents', uploadFile('document'), addHostDocumentController);
app.post('/api/v1/me/host/photos', uploadFile('photo'), addHostPhotoController);
app.get('/api/v1/me/host/documents/:id', hostDocumentLinkController);

// Agenda do Host (HSP-PBI-036-TSK-01 #482). Ordem: JWT do usuário → (JSON no POST) → controller (exige ser Host).
app.get('/api/v1/me/host/agenda', getAgendaController);
app.post('/api/v1/me/host/agenda/blocks', express.json(), blockPeriodController);
app.delete('/api/v1/me/host/agenda/blocks/:id', unblockDayController);

// Contratação (TSK-05 #263). Ordem: JWT do usuário → conta e perfil aptos → controller (provisório, responde 501).
app.post('/api/v1/checkout', startContractController);

// Rota inexistente fora do /api/v1 (dentro dele, sem token, o 401 vem antes): JSON em vez da página HTML do Express.
app.use((req, res) => {
    res.status(404).json({ code: 'NOT_FOUND', message: 'Rota não encontrada' });
});

// Erro que escapou de uma rota ou middleware (ex.: banco fora do ar no requireUser, JSON malformado).
// Sem isso, o Express responde a página HTML padrão, que fora de produção traz o stack trace.
// eslint-disable-next-line no-unused-vars -- o Express só reconhece o tratador de erro pelos 4 parâmetros
app.use((error, req, res, next) => {
    if (error.type === 'entity.parse.failed') {
        return res.status(400).json({ code: 'VALIDATION_ERROR', message: 'JSON inválido' });
    }
    if (error.status >= 400 && error.status < 500) {
        return res.status(error.status).json({ code: 'BAD_REQUEST', message: 'Requisição inválida' });
    }
    console.log(error.message); // só a mensagem: nada de token ou dado pessoal no log
    return res.status(500).json({ code: 'INTERNAL_ERROR', message: 'Erro inesperado' });
});

export default app;
